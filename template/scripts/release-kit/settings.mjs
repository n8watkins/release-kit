// Per-repo settings that depend on whether the repo is public or private
// (.release.json "visibility", which apply detects with gh).
//
// Standard runners are free in public repos and billed per minute, rounded up
// per job, in private ones, so a private repo skips work that costs minutes
// without protecting anything. Every default can be overridden in .release.json:
//
//   "security": { "onPullRequest": true }   scan lock-file pull requests too
//   "attest": true                           artifact attestations (roadmap item 2)
//
// It also reads the two GitHub settings apply saves the same way: "branchRules"
// (branch rules already refuse direct pushes, so the alarm isn't needed) and
// "squashOnly" (a pull request is checked by its title alone).
import { execFileSync } from 'node:child_process'
import { MAX_OUTPUT } from './git.mjs'

export const VISIBILITIES = ['public', 'private']

/**
 * How much of the kit a repo runs (.release.json "level"):
 *   release  versioned releases: apps, extensions, command-line tools, libraries
 *   light    no releases: the commit check, the secret scan and dependency
 *            updates only, for websites and experiments
 * A repo that says nothing is at "release", as every repo was before 3.0.0.
 */
export const LEVELS = ['release', 'light']
export const levelOf = (config = {}) => (config.level === 'light' ? 'light' : 'release')

/** "public", "private", or null when .release.json doesn't say. */
export function visibilityOf(config = {}) {
  return VISIBILITIES.includes(config.visibility) ? config.visibility : null
}

/**
 * The settings a repo runs with: its own choices, else the defaults for its
 * visibility. A repo whose visibility is unknown gets the public defaults,
 * which run more, never less.
 *   security.onPullRequest  the OSV scan on pull requests that change a lock file
 *                           (private: weekly only; Dependabot alerts cover the rest)
 *   attest                  artifact attestations, which private repos can only
 *                           have on GitHub Enterprise Cloud
 */
export function settings(config = {}) {
  const visibility = visibilityOf(config)
  const isPrivate = visibility === 'private'
  const own = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  return {
    visibility,
    security: { onPullRequest: own(config.security?.onPullRequest, !isPrivate) },
    attest: own(config.attest, !isPrivate),
  }
}

/**
 * The repo's visibility on GitHub with the gh CLI: "public" or "private"
 * ("internal" counts as private: it is billed like one), or null when gh
 * can't tell (not installed, signed out, offline, no such repo).
 */
export function detectVisibility(repo, { timeout = 15_000 } = {}) {
  if (!repo || process.env.RELEASE_KIT_OFFLINE) return null
  try {
    const out = execFileSync('gh', ['repo', 'view', repo, '--json', 'visibility', '--jq', '.visibility'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase()
    if (out === 'public') return 'public'
    if (out === 'private' || out === 'internal') return 'private'
  } catch {}
  return null
}

/** One gh API answer: { ok: value }, { missing } for a 404, { unavailable } when the plan has no such feature, or { unknown }. */
function ask(path, timeout) {
  try {
    return { ok: JSON.parse(execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github+json', path], { encoding: 'utf8', timeout, maxBuffer: MAX_OUTPUT, stdio: ['ignore', 'pipe', 'pipe'] })) }
  } catch (error) {
    const said = `${error.stderr ?? ''}${error.stdout ?? ''}`
    if (/Upgrade to GitHub Pro|make this repository public/i.test(said)) return { unavailable: true }
    if (/Branch not protected/i.test(said)) return { missing: true }
    return { unknown: true }
  }
}

/** A bypass that lets someone push straight to the branch ("pull_request" only lets them merge a red pull request). */
const pushesPast = (actor) => actor.bypass_mode !== 'pull_request'

/**
 * Whether GitHub itself refuses a direct push to `branch`, whoever pushes:
 * true, false, or null when it can't tell. True takes a pull_request rule in an
 * active ruleset that nobody may bypass by pushing (admins and deploy keys
 * included), or classic protection that requires a pull request of admins too.
 * GitHub shows a ruleset's bypass list only to people who may edit it; without
 * it the answer is null, never a guess.
 */
function blocksDirectPushes(repo, branch, rules, timeout) {
  if (rules.unknown) return null
  let unsure = false
  for (const id of new Set((rules.ok ?? []).filter((r) => r.type === 'pull_request').map((r) => r.ruleset_id))) {
    const set = ask(`repos/${repo}/rulesets/${id}`, timeout)
    if (!Array.isArray(set.ok?.bypass_actors)) unsure = true
    else if (!set.ok.bypass_actors.some(pushesPast)) return true
  }
  const classic = ask(`repos/${repo}/branches/${encodeURIComponent(branch)}/protection`, timeout)
  if (classic.unknown) return null
  const reviews = classic.ok?.required_pull_request_reviews
  const allowed = reviews?.bypass_pull_request_allowances ?? {}
  if (reviews && classic.ok.enforce_admins?.enabled && !Object.values(allowed).some((list) => list?.length)) return true
  return unsure ? null : false
}

/**
 * What GitHub's rules say about the default branch and `branches`:
 *   branchRules  every one of them refuses direct pushes (true, false, or null: can't tell)
 *   squashOnly   every one of them takes only squash merges, by the repo's
 *                settings and its rules together (the same three answers)
 * Reads only. All null offline, without gh, or for a repo gh can't see.
 */
export function detectRules(repo, branches = [], { timeout = 15_000 } = {}) {
  const none = { branchRules: null, squashOnly: null }
  if (!repo || process.env.RELEASE_KIT_OFFLINE) return none
  const info = ask(`repos/${repo}`, timeout).ok
  if (!info?.default_branch) return none
  const all = [...new Set([info.default_branch, ...branches])].map((name) => ({ name, rules: ask(`repos/${repo}/rules/branches/${encodeURIComponent(name)}`, timeout) }))
  const blocked = all.map(({ name, rules }) => blocksDirectPushes(repo, name, rules, timeout))
  // GitHub shows these settings only to people with push access.
  const settings = { merge: info.allow_merge_commit, squash: info.allow_squash_merge, rebase: info.allow_rebase_merge }
  const visible = Object.values(settings).every((v) => typeof v === 'boolean')
  const methods = all.map(({ rules }) => {
    if (!visible || rules.unknown) return null
    const limits = (rules.ok ?? []).filter((r) => r.type === 'pull_request' && Array.isArray(r.parameters?.allowed_merge_methods)).map((r) => r.parameters.allowed_merge_methods)
    return Object.keys(settings).filter((m) => settings[m] && limits.every((list) => list.includes(m)))
  })
  const every = (answers) => (answers.includes(false) ? false : answers.includes(null) ? null : true)
  return { branchRules: every(blocked), squashOnly: every(methods.map((m) => m && m.join() === 'squash')) }
}
