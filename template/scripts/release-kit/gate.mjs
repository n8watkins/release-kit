// The gate before a release is public: the exact release commit gets a clean
// install and every check the Release workflow runs, before its tag is pushed.
//
// A pushed tag can't be taken back, so a tag whose Release run fails is a
// version with no release. The checks a person runs first don't prevent that:
// their node_modules, system libraries, folders and npm version aren't the
// runner's (ten tags in five repos had no release for exactly those reasons).
//
//   on GitHub   the release commit is pushed to a release/vX.Y.Z branch, and the
//               Release workflow runs on it the way it will on the tag, on the
//               same runner, without publishing. It needs the workflow to run
//               on those branches (apply writes that) and gh to be signed in.
//   here        otherwise: a fresh clone in a temporary folder, npm ci,
//               release:check and release:artifacts. It catches a broken install
//               and a missing dependency, not what only the runner lacks.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { MAX_OUTPUT, git, repoUrl } from './git.mjs'

const WORKFLOW = '.github/workflows/release.yml'
const say = (text) => console.log(`release: ${text}`)
const sleep = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000)
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const firstLine = (error) => (error.stderr?.trim() || error.message).split('\n')[0]

/** The branch the release commit is checked on, which a release pull request then uses too. */
export const gateBranch = (tag) => `release/${tag}`

/** True when the repo's Release workflow also runs on release/vX.Y.Z branches. */
export function runsOnReleaseBranches(workflow) {
  const push = /^ {2}push:\n((?: {4}.*\n| *\n| *#.*\n)*)/m.exec(`${workflow}\n`)?.[1] ?? ''
  return /^[^#\n]*["'[ ]release\/v/m.test(push)
}

/** Why the release commit can't be checked on GitHub, or null when it can. */
function notOnGitHub(slug) {
  if (!slug) return 'origin is not on GitHub'
  if (!existsSync(WORKFLOW)) return `there is no ${WORKFLOW}`
  if (!runsOnReleaseBranches(readFileSync(WORKFLOW, 'utf8'))) return `${WORKFLOW} doesn't run on release/v* branches (npx release-kit apply . adds that to the kit's own; see RELEASING.md for a workflow of your own)`
  try {
    gh('api', `repos/${slug}`, '--jq', '.full_name')
    return null
  } catch (error) {
    return error.code === 'ENOENT' ? 'the gh CLI is not installed' : `gh can't read ${slug} (${firstLine(error)})`
  }
}

/** The step a run failed in, in words, or '' when GitHub doesn't say. */
function failedStep(slug, id) {
  try {
    const jobs = JSON.parse(gh('api', `repos/${slug}/actions/runs/${id}/jobs?per_page=100`)).jobs
    const job = jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')
    const step = job?.steps?.find((s) => s.conclusion === 'failure' || s.conclusion === 'cancelled')
    return job ? ` in "${job.name}"${step ? `, step "${step.name}"` : ''}` : ''
  } catch {
    return ''
  }
}

/** Pushes the release commit to its release/vX.Y.Z branch. Returns null, or why it couldn't. */
function pushGateBranch(tag, sha) {
  const branch = gateBranch(tag)
  try {
    git('push', 'origin', `${sha}:refs/heads/${branch}`)
    return null
  } catch (error) {
    return `could not push ${branch} to have the release commit checked (is it left over from an interrupted release? then delete it: git push origin --delete ${branch}): ${error.stderr?.trim() || error.message}`
  }
}

/** Waits for the Release workflow's run on the release commit. Returns null when it passed, else why it didn't. */
function onGitHub({ slug, tag, sha, timeoutMinutes }) {
  const branch = gateBranch(tag)
  const poll = Number(process.env.RELEASE_KIT_PR_POLL ?? 10)
  const grace = Number(process.env.RELEASE_KIT_GATE_GRACE ?? 180)
  say(`GitHub is checking the release commit on ${branch} (a clean install and every release check), up to ${timeoutMinutes} minutes; ${tag} is pushed only if it passes`)
  const started = Date.now()
  let run
  let told = false
  for (;;) {
    const waited = (Date.now() - started) / 1000
    try {
      const runs = JSON.parse(gh('api', `repos/${slug}/actions/runs?head_sha=${sha}&event=push&branch=${encodeURIComponent(branch)}&per_page=100`)).workflow_runs ?? []
      run = runs.filter((r) => String(r.path).split('@')[0] === WORKFLOW).sort((a, b) => b.id - a.id)[0] ?? run
    } catch (error) {
      console.error(`release: could not read the Release run (${firstLine(error)}); trying again`)
    }
    if (run && !told) {
      told = true
      say(run.html_url)
    }
    if (run?.status === 'completed') {
      if (run.conclusion === 'success') return null
      if (run.conclusion === 'skipped') return `the Release workflow skipped the release commit, so nothing checked it, and it would publish nothing for the tag either (is .release.json "repository" this repo?): ${run.html_url}`
      return `the Release workflow failed on the release commit${failedStep(slug, run.id)} (${run.conclusion}): ${run.html_url}`
    }
    if (!run && waited > grace) return `no Release run started for the release commit within ${Math.round(grace)} seconds, so none would start for the tag: check that GitHub Actions and the Release workflow are enabled in ${slug}`
    if (waited > timeoutMinutes * 60) {
      if (run) {
        try {
          gh('api', '-X', 'POST', `repos/${slug}/actions/runs/${run.id}/cancel`)
        } catch {}
      }
      return `the Release workflow didn't finish checking the release commit within ${timeoutMinutes} minutes (--pr-timeout <minutes> waits longer): ${run?.html_url ?? slug}`
    }
    sleep(poll)
  }
}

/** The Node major version the Release workflow uses: .release.json "node", else .nvmrc or .node-version, else 22. */
function workflowNode(config) {
  const files = ['.nvmrc', '.node-version'].filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8'))
  return [config.node, ...files].map((v) => /^\s*v?(\d+)/.exec(String(v ?? ''))?.[1]).find(Boolean) ?? '22'
}

/**
 * The environment for the clean clone: nothing of this checkout may leak in.
 * npm run puts this repo's node_modules/.bin on PATH and its paths in npm_*
 * variables, which would hide a missing dependency; GIT_* would point git back here.
 */
function cleanEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_(?!AUTHOR_|COMMITTER_|CONFIG_)|npm_|INIT_CWD$|NODE_ENV$|NODE_PATH$|RELEASE_KIT_RELEASE$)/i.test(name)))
  env.PATH = (env.PATH ?? '').split(delimiter).filter((dir) => !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)).join(delimiter)
  env.CI = 'true'
  return env
}

/** Checks the release commit in a fresh clone on this machine. Returns null when it passed, else why it didn't. */
function inCleanClone({ sha }) {
  const dir = mkdtempSync(join(tmpdir(), 'release-kit-gate-'))
  const env = cleanEnv()
  const step = (command, args) => spawnSync(command, args, { cwd: dir, env, stdio: 'inherit' }).status === 0
  try {
    if (!step('git', ['clone', '--quiet', git('rev-parse', '--show-toplevel'), '.']) || !step('git', ['checkout', '--quiet', '--detach', sha])) return 'could not make a clean clone of the release commit'
    try {
      step('git', ['remote', 'set-url', 'origin', git('config', '--get', 'remote.origin.url')])
    } catch {}
    if (!step('npm', ['ci'])) return 'npm ci failed in a clean clone of the release commit'
    if (!step('npm', ['run', 'release:check'])) return 'release:check failed in a clean clone of the release commit, after a clean npm ci'
    if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts?.['release:artifacts'] && !step('npm', ['run', 'release:artifacts'])) return 'release:artifacts failed in a clean clone of the release commit'
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

/**
 * Checks the release commit `sha` before `tag` is pushed. Returns
 * { problem, pushed }: problem is null when it passed, else why it didn't;
 * pushed says whether this run made the release/vX.Y.Z branch (one that was
 * there before is somebody's, and stays).
 */
export function checkReleaseCommit({ tag, sha, config = {}, timeoutMinutes = 30 }) {
  const slug = repoUrl()?.replace('https://github.com/', '')
  const why = notOnGitHub(slug)
  if (!why) {
    const stopped = pushGateBranch(tag, sha)
    return stopped ? { problem: stopped, pushed: false } : { problem: onGitHub({ slug, tag, sha, timeoutMinutes }), pushed: true }
  }
  say(`checking the release commit in a clean clone on this machine, not on GitHub: ${why}`)
  const [here, there] = [process.versions.node.split('.')[0], workflowNode(config)]
  if (here !== there) console.error(`release: warning: this machine runs Node ${here} and the Release workflow Node ${there}, so npm ci can pass here and fail there`)
  return { problem: inCleanClone({ sha }), pushed: false }
}

/** Deletes the release/vX.Y.Z branch from origin, when it is there. */
export function dropGateBranch(tag) {
  try {
    git('push', 'origin', '--delete', gateBranch(tag))
  } catch {}
}
