#!/usr/bin/env node
// Applies the release kit to a repo (or updates it to this kit version).
//
//   node apply.mjs <path/to/repo> [options]
//
//   --level <release|light>
//                        how much of the kit the repo runs. release (what a repo
//                        that never chose has): versioned releases, for apps,
//                        extensions, command-line tools and libraries. light: only
//                        the commit check, the secret scan and dependency updates,
//                        for websites and experiments; it takes the release and
//                        security scan files the kit wrote away again, and going back to
//                        release restores them
//   --kit-ref <ref>      the release-kit tag or commit to pin (default vX.Y.Z of this kit)
//   --repository <owner/repo>
//                        the upstream repo, the only one whose Release
//                        workflow runs (default: .release.json
//                        "repository", else the upstream or origin remote)
//   --visibility <public|private>
//                        whether the repo is public or private (default: what gh
//                        says, else .release.json "visibility"); a private repo
//                        skips work that costs runner minutes
//   --force              replace workflows with the same name the kit didn't write
//   --json               print the report as JSON (the files added, changed and
//                        removed, what was done, and the notes)
//   --check              a dry run that writes nothing: print each file apply would
//                        add, change or remove, and exit 1 when any differs (0 when
//                        the repo has what this kit version writes); with --json,
//                        the same report as JSON
//
// release-kit is a dev dependency pinned to a tag: the hooks and npm run release
// run it from node_modules, the workflows call the kit's at the same tag, and
// Dependabot opens an update pull request when the kit releases.
//
// The choices are saved in .release.json, so re-running with no options keeps
// them. The kit's own files (the workflows that start with "# release-kit", the
// hooks, RELEASING.md) are overwritten on every run, so re-running upgrades a
// repo; the notes name each one that had changes of the repo's own. A file the
// kit no longer needs is deleted only when it is exactly what some version of
// the kit wrote (known-files.mjs); one the repo changed stays, and the notes say
// so. package.json scripts and agent instructions are merged, never replaced.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { entryIn, entryLabel, entryProblem, readVersion, versionFilesProblems } from './template/scripts/release-kit/versions.mjs'
import { LEVELS, VISIBILITIES, detectRules, detectVisibility, levelOf } from './template/scripts/release-kit/settings.mjs'
import { unchangedFromKit } from './template/scripts/release-kit/known-files.mjs'
import { checkArgs } from './template/scripts/release-kit/cli.mjs'
import { autoMergePolicy } from './template/scripts/release-kit/automerge.mjs'
import { DEFAULT_IGNORE_MAJORS, dependabotPolicy, ignoredNames, ignoreMajorLines, ignoresMajor } from './template/scripts/release-kit/dependabot.mjs'

const KIT = dirname(fileURLToPath(import.meta.url))
const kitPackage = JSON.parse(readFileSync(join(KIT, 'package.json'), 'utf8'))
const KIT_VERSION = kitPackage.version
const KIT_REPO = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(kitPackage.repository?.url ?? '')?.[1] ?? 'n8watkins/release-kit'
const TEMPLATE = join(KIT, 'template')
const REUSABLE = join(KIT, 'reusable')
const MARKER = 'release-kit'
// The push trigger of commits.yml: main and master, plus the branches releases
// are cut from (.release.json "branches"), so release commits get checked too.
const BRANCHES_LINE = /^( {4}branches: )\[main, master\]$/m
// The fork guard on the Release job: only the upstream repo publishes.
const FORK_GUARD_LINE = /^( {4})if: .* # release-kit: fork guard$/m
const SLUG = /^[\w.-]+\/[\w.-]+$/
// The Direct push alarm's release branches.
const ALARM_BRANCHES_LINE = /^( {6}branches: )"[^"\n]*"( # release-kit: branches)$/m
// The security scan's pull request setting.
const SECURITY_LINE = /^( {6}pull-requests: )\S+( # release-kit: security on pull requests)$/m
// Whether a pull request is checked by its title alone (.release.json "squashOnly").
const SQUASH_LINE = /^( {6}squash-only: )\S+( # release-kit: squash only)$/m
// When the auto-merge workflow looks again at update pull requests that wait (UTC, daily).
const AUTO_MERGE_SCHEDULE = '37 7 * * *'
const NPMRC_NOTE ='# release-kit: npm 12 installs git dependencies (the kit is one) only when allowed.'

const argv = process.argv.slice(2)
// Options from before 3.0.0 say what became of them instead of "unknown option".
const RETIRED = {
  train: 'the release train is retired: a release is cut by hand, with npm run release -- --push',
  schedule: 'the release train is retired, so there is no schedule',
  'train-checks': 'the release train is retired: npm run release -- --push has GitHub check the release commit before it is tagged',
  'no-train': 'the release train is retired: a plain apply removes its workflow and its setting',
  package: 'the kit always installs as a dev dependency now: leave the option out',
  reusable: 'the reusable mode is retired: a plain apply installs the kit as a dev dependency',
  vendored: 'the vendored mode is retired: a plain apply installs the kit as a dev dependency',
}
for (const [name, why] of Object.entries(RETIRED)) {
  if (!argv.includes(`--${name}`)) continue
  console.error(`apply: --${name}: ${why} (docs/UPGRADES.md in release-kit)`)
  process.exit(1)
}
// An unknown option (--dry-run for --check, say) stops here instead of
// applying the kit for real.
checkArgs(argv, {
  name: 'apply',
  url: import.meta.url,
  flags: ['force', 'json', 'check'],
  values: ['level', 'kit-ref', 'repository', 'visibility'],
  positionals: 1,
})
const has = (name) => argv.includes(`--${name}`)
function valueOf(name) {
  const at = argv.indexOf(`--${name}`)
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) usage(`--${name} needs a value`)
  return value
}
function usage(problem) {
  if (problem) console.error(`apply: ${problem}`)
  console.error('usage: node apply.mjs <path/to/repo> [--level release|light] [--kit-ref <ref>] [--repository <owner/repo>] [--visibility public|private] [--force] [--json] [--check]')
  process.exit(1)
}

const valued = new Set(['--level', '--kit-ref', '--repository', '--visibility'])
const repo = argv.find((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1]))
if (!repo || !existsSync(join(repo, 'package.json'))) usage('the repo needs a package.json')
const force = has('force')
const levelFlag = valueOf('level')
if (levelFlag !== undefined && !LEVELS.includes(levelFlag)) usage(`--level takes release or light, not "${levelFlag}"`)
const kitRef = valueOf('kit-ref') ?? `v${KIT_VERSION}`
if (!/^[\w./-]+$/.test(kitRef)) usage(`"${kitRef}" is not a tag, branch or commit`)
const repositoryFlag = valueOf('repository')
if (repositoryFlag !== undefined && !SLUG.test(repositoryFlag)) usage(`--repository takes owner/repo, not "${repositoryFlag}"`)
const visibilityFlag = valueOf('visibility')
if (visibilityFlag !== undefined && !VISIBILITIES.includes(visibilityFlag)) usage(`--visibility takes public or private, not "${visibilityFlag}"`)

const done = []
const skipped = []
// --check: a dry run. Every write goes to `pending` instead of the disk, and
// every read of the repo sees it, so the run decides exactly what a real one
// would, and the result is compared with the disk at the end.
const dryRun = has('check')
// Path -> { content, mode } (mode: the permissions apply sets, if any), or null when removed.
const pending = new Map()
// What each file held before apply first touched it (null: it didn't exist),
// so --json can say exactly which files were added, changed and removed.
const before = new Map()
function record(p) {
  if (before.has(p)) return
  const target = join(repo, p)
  before.set(p, existsSync(target) ? readFileSync(target) : null)
}
const exists = (p) => (pending.has(p) ? pending.get(p) !== null : existsSync(join(repo, p)))
const read = (p) => (pending.get(p)?.content.toString('utf8') ?? readFileSync(join(repo, p), 'utf8'))
/** Writes a repo file (with `mode`, its permissions, when given), or in a dry run records it. */
function write(p, content, mode) {
  if (dryRun) {
    pending.set(p, { content: Buffer.from(content), mode })
    return
  }
  record(p)
  mkdirSync(dirname(join(repo, p)), { recursive: true })
  writeFileSync(join(repo, p), content)
  if (mode !== undefined) chmodSync(join(repo, p), mode)
}
function remove(p) {
  if (dryRun) {
    pending.set(p, null)
    return
  }
  record(p)
  rmSync(join(repo, p))
}
/** The file names in a repo folder, as apply has left it so far. */
function list(dir) {
  const names = new Set(existsSync(join(repo, dir)) ? readdirSync(join(repo, dir)) : [])
  for (const [p, file] of pending) if (dirname(p) === dir) file === null ? names.delete(basename(p)) : names.add(basename(p))
  return [...names].sort()
}

// 0. The repo's choices, saved in .release.json.
const hadConfig = exists('.release.json')
const config = hadConfig ? JSON.parse(read('.release.json')) : {}
// Settings from before 3.0.0: the kit has one way to install, a dev dependency,
// and no release train.
const { workflows: oldMode, train: oldTrain } = config
for (const key of ['workflows', 'train']) delete config[key]
if (['reusable', 'vendored'].includes(oldMode)) done.push(`.release.json: the ${oldMode} mode is retired, so the repo moves to the dev dependency`)
if (oldTrain !== undefined) done.push('.release.json: the release train is retired, so its setting is gone (cut releases with npm run release -- --push)')
// How much of the kit the repo runs; a repo that never chose has releases.
if (config.level !== undefined && !LEVELS.includes(config.level)) skipped.push(`.release.json "level" must be release or light, not ${JSON.stringify(config.level)}: using release`)
const wasLight = config.level === 'light'
config.level = levelFlag ?? levelOf(config)
const light = config.level === 'light'
// The upstream repo: the only one whose Release job runs, so a fork that pushes
// a tag publishes nothing. Saved, so a rerun in
// a fork's clone still names the upstream.
if (repositoryFlag) config.repository = repositoryFlag
else if (typeof config.repository !== 'string' || !SLUG.test(config.repository)) {
  delete config.repository
  const found = upstreamRepository()
  if (found) config.repository = found
  else skipped.push('could not tell which GitHub repo this is (no upstream or origin remote on github.com): the Release workflow skips forks instead; rerun with --repository owner/repo to name it')
}
// Public or private: --visibility, else what gh says now, else what was saved.
// Unknown, the repo runs with the public defaults (more checks, never fewer).
if (visibilityFlag) config.visibility = visibilityFlag
else {
  const found = detectVisibility(config.repository)
  if (found && config.visibility && found !== config.visibility) done.push(`.release.json visibility: ${config.visibility} -> ${found} (GitHub says so)`)
  if (found) config.visibility = found
  else if (!VISIBILITIES.includes(config.visibility)) {
    delete config.visibility
    skipped.push(`could not tell whether ${config.repository ?? 'the repo'} is public or private (gh isn't installed or signed in, or no GitHub repo): rerun with --visibility private or --visibility public; until then it gets the public defaults`)
  }
}
const forkGuard = config.repository ? `github.repository == '${config.repository}'` : '${{ !github.event.repository.fork }}'
// What GitHub's rules already do, read with gh and saved like the visibility, so
// a run that can't ask (CI, offline) decides the same way.
const rules = detectRules(config.repository, (Array.isArray(config.branches) ? config.branches : []).filter((b) => typeof b === 'string' && b))
if (rules.branchRules !== null) config.branchRules = rules.branchRules
else if (typeof config.branchRules !== 'boolean') delete config.branchRules
// "squashOnly": true checks a pull request by its title alone. A choice stays:
// one in .release.json, or one made by hand in commits.yml before apply knew the key.
if (typeof config.squashOnly !== 'boolean') {
  delete config.squashOnly
  const commits = '.github/workflows/commits.yml'
  if (exists(commits) && /^ {6}squash-only: true\b/m.test(read(commits))) config.squashOnly = true
  else if (rules.squashOnly) config.squashOnly = true
}
if (config.squashOnly && rules.squashOnly === false) skipped.push('.release.json "squashOnly" is true, so a pull request is checked by its title alone, but GitHub also lets this repo merge or rebase, which puts the unchecked commits on the branch: allow only squash merges (Settings, General, Pull Requests), or set "squashOnly": false')
const pushBranches = [...new Set(['main', 'master', ...(Array.isArray(config.branches) ? config.branches : []).filter((b) => typeof b === 'string' && b)])]
// A branch name as a YAML flow item and a GitHub branch filter: plain when it
// can be, else single-quoted with the filter's pattern characters escaped.
const branchFilter = (b) => /^[\w./-]+$/.test(b) ? b : `'${b.replace(/[*?+[\]!\\]/g, '\\$&').replaceAll("'", "''")}'`

// Files that also carry the version, detected on the first run (a repo without
// releases needs none; one that starts releasing gets them then).
if (!light && (!hadConfig || (wasLight && config.versionFiles === undefined))) {
  // A Tauri app keeps it in tauri.conf.json, Cargo.toml and Cargo.lock too;
  // one in a subfolder (app/) has its own package.json and lock there as well.
  const tauri = ['src-tauri', 'app/src-tauri'].flatMap((dir) => ['tauri.conf.json', 'Cargo.toml', 'Cargo.lock'].map((f) => `${dir}/${f}`))
  // A browser extension's manifest.json, at the root or in the folder it is
  // loaded from; a website's web-app manifest (no manifest_version) isn't one.
  const manifests = ['manifest.json', 'src/manifest.json', 'public/manifest.json', 'extension/manifest.json']
  // A Python project's pyproject.toml ([project] version), and its uv.lock.
  const python = ['pyproject.toml', 'uv.lock']
  const candidates = [...manifests, ...tauri, 'app/package.json', 'app/package-lock.json', ...python]
  config.versionFiles = candidates.filter(carriesVersion)
  done.push(`.release.json (versionFiles: ${config.versionFiles.join(', ') || 'none'})`)
  function carriesVersion(p) {
    // A subfolder's package files count only beside a Tauri app there.
    if (p.startsWith('app/package') && !existsSync(join(repo, 'app/src-tauri/tauri.conf.json'))) return false
    // A uv.lock beside a pyproject.toml that carries the version is listed
    // whenever it is there, so a release bumps both; one apply can't read
    // gets its own warning below instead of being left out.
    if (p === 'uv.lock') return existsSync(join(repo, p)) && carriesVersion('pyproject.toml')
    try {
      if (manifests.includes(p) && !('manifest_version' in JSON.parse(read(p)))) return false
      return typeof readVersion(join(repo, p)) === 'string'
    } catch {
      return false
    }
  }
}
if (!light) config.versionFiles ??= []
// Every entry must be well formed, and every version file must say what
// package.json says, or the first release or tag check fails.
for (const problem of light ? [] : versionFilesProblems(config.versionFiles, repo)) skipped.push(`.release.json versionFiles: ${problem}`)
const pkgVersion = JSON.parse(read('package.json')).version
for (const entry of !light && Array.isArray(config.versionFiles) ? config.versionFiles : []) {
  if (entryProblem(entry)) continue
  let found
  try {
    found = readVersion(entryIn(repo, entry))
  } catch (error) {
    skipped.push(error.message.replaceAll(join(repo, '/'), ''))
    continue
  }
  if (found !== pkgVersion) skipped.push(`${entryLabel(entry)} has version ${found} but package.json has ${pkgVersion}: make them match before the first release, or the tag check fails`)
}
const { versionFiles, ...choices } = config
// Written only when a setting changes: a repo's formatter may lay the file out its own way.
const settings = { versionFiles, ...choices }
if (!hadConfig || JSON.stringify(JSON.parse(read('.release.json'))) !== JSON.stringify(settings)) write('.release.json', `${JSON.stringify(settings, null, 2)}\n`)

// 1. Kit-owned files.
// Every workflow the kit has ever written starts with a "# release-kit" comment.
// A repo's own workflow that only mentions the kit (one that runs npx
// release-kit in a build, say) is the repo's, and stays.
const ownedByKit = (path) => exists(path) && read(path).startsWith(`# ${MARKER}`)
function writeWorkflow(path, content) {
  if (exists(path) && !ownedByKit(path) && !force) {
    skipped.push(`${path} exists and isn't from the kit (rerun with --force to replace it)`)
    return
  }
  noteOverwrite(path, content)
  write(path, content)
  done.push(path)
}
/** Says so when an upgrade replaces the repo's own changes to a kit file; git has them. */
function noteOverwrite(path, content) {
  if (!exists(path) || read(path) === content || unchangedFromKit(basename(path), read(path)) !== false) return
  // The squash-only choice older callers took by hand is in .release.json now.
  const asShipped = `    # Uncomment when the repo allows only squash merges: a pull request is then
    # checked by its title, not by the commits inside it (a squash merge drops them).
    # with:
    #   squash-only: true`
  if (unchangedFromKit(basename(path), read(path).replace(/^(?: {4}#.*\n)* {4}with:\n {6}squash-only: true.*$/m, asShipped))) return
  skipped.push(`${path} had changes of the repo's own, which this version replaced: look at git diff -- ${path} and bring back what you need (a workflow without the "# release-kit" first line is the repo's, and apply leaves it alone)`)
}
/**
 * Deletes a file the kit wrote and the repo doesn't need any more, or, when it
 * isn't exactly what the kit wrote, leaves it and says so. `lost`: what stops
 * running, said either way, so no check goes away silently.
 */
function retire(path, lost) {
  if (!exists(path)) return
  if (path.endsWith('.yml') && !ownedByKit(path)) {
    skipped.push(`${path} is the repo's own, so it stays, but ${lost}: delete it by hand if it has no use`)
  } else if (!unchangedFromKit(basename(path), read(path))) {
    skipped.push(`${path} has changes of the repo's own, so it stays, but ${lost}: delete it by hand if it has no use`)
  } else {
    remove(path)
    done.push(`${path} removed: ${lost}`)
  }
}

// The commit-msg hook: the kit from node_modules, skipped
// (with a note) until npm install has run; CI checks every commit either way.
const PACKAGE_HOOK = `# release-kit: reject commit messages that aren't Conventional Commits.
kit="$(git rev-parse --show-toplevel)/node_modules/.bin/release-kit"
if [ ! -x "$kit" ]; then
  echo "release-kit: not installed yet (npm install), so the commit message isn't checked here" >&2
  exit 0
fi
exec "$kit" commit-msg "$1"
`
// The pre-push guard: the kit from node_modules. Before npm
// install it still blocks the obvious (a push to main or master, a moved or
// deleted v* tag), without the release flow's exception.
const PACKAGE_PRE_PUSH = `# release-kit: pre-push guard. Blocks pushing straight to, force pushing or
# deleting the protected branches, and moving or deleting a release tag
# (release-kit pre-push; RELEASE_KIT_ALLOW_DIRECT_PUSH=1 overrides, logged).
kit="$(git rev-parse --show-toplevel)/node_modules/.bin/release-kit"
if [ -x "$kit" ]; then exec "$kit" pre-push "$@"; fi
[ "\${GITHUB_ACTIONS:-}" = true ] && exit 0
[ "\${RELEASE_KIT_ALLOW_DIRECT_PUSH:-}" = 1 ] && exit 0
blocked=
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$remote_ref" in
    refs/heads/main|refs/heads/master) blocked="$blocked $remote_ref" ;;
    refs/tags/v*) case "$remote_sha" in *[!0]*) blocked="$blocked $remote_ref" ;; esac ;;
  esac
done
if [ -n "$blocked" ]; then
  echo "release-kit: push blocked ($blocked): the kit isn't installed yet, so the pre-push guard can't check it. Run npm install, or push a branch and open a pull request." >&2
  exit 1
fi
`
const HOOKS = { 'commit-msg': PACKAGE_HOOK, 'pre-push': PACKAGE_PRE_PUSH }
const HOOK_LINES = {
  'commit-msg': 'npx --no-install release-kit commit-msg "$1"',
  'pre-push': 'npx --no-install release-kit pre-push "$@"',
}
// A hook file the kit may write: missing, or one it wrote before.
const kitHook = (path) => !exists(path) || /^(#!.*\n)?# release-kit/.test(read(path))
const usesHusky = existsSync(join(repo, '.husky'))
const pkg = JSON.parse(read('package.json'))
// package.json is written back with the indentation it has (four spaces, a
// tab), so apply changes only what it means to and a rerun finds no drift.
const pkgIndent = /^([ \t]+)"/m.exec(read('package.json'))?.[1] ?? '  '
const hookManager = usesHusky ? null : otherHooks()

/** A caller of the kit's workflow, with what this repo sets filled in. */
function caller(name) {
  const extra = pushBranches.filter((b) => !['main', 'master'].includes(b))
  return readFileSync(join(REUSABLE, name), 'utf8')
    .replaceAll('KIT_REPO', KIT_REPO)
    .replaceAll('@KIT_REF', /^[0-9a-f]{40}$/.test(kitRef) ? `@${kitRef} # release-kit ${KIT_VERSION}` : `@${kitRef}`)
    .replace(FORK_GUARD_LINE, `$1if: ${forkGuard} # release-kit: fork guard`)
    .replace(BRANCHES_LINE, `$1[${pushBranches.map(branchFilter).join(', ')}]`)
    .replace(ALARM_BRANCHES_LINE, `$1${JSON.stringify(extra.join(','))}$2`)
    .replace(SECURITY_LINE, `$1${typeof config.security?.onPullRequest === 'boolean' ? config.security.onPullRequest : 'auto'}$2`)
    .replace(SQUASH_LINE, `$1${config.squashOnly === true}$2`)
}
const WORKFLOWS = '.github/workflows'
writeWorkflow(`${WORKFLOWS}/commits.yml`, caller('commits.yml'))
retire(`${WORKFLOWS}/release-train.yml`, 'the release train is retired, so nothing releases on a schedule (npm run release -- --push does, by hand)')
if (light) {
  retire(`${WORKFLOWS}/release.yml`, 'the light level has no releases, so a pushed vX.Y.Z tag publishes nothing')
  retire(`${WORKFLOWS}/security.yml`, 'the light level has no weekly OSV scan (Dependabot alerts still report known vulnerabilities, but not malicious packages)')
  retire('RELEASING.md', 'the light level has no releases, and the commit rules are in the agent instructions')
} else {
  writeWorkflow(`${WORKFLOWS}/release.yml`, caller('release.yml'))
  writeWorkflow(`${WORKFLOWS}/security.yml`, caller('security.yml'))
  const releasing = readFileSync(join(TEMPLATE, 'RELEASING.md'), 'utf8')
  noteOverwrite('RELEASING.md', releasing)
  write('RELEASING.md', releasing)
  done.push('RELEASING.md')
}
// The Direct push alarm is for a repo whose branch rules let a direct push
// through. Unknown counts as that: more checks, never fewer.
if (config.branchRules === true) {
  retire(`${WORKFLOWS}/direct-push.yml`, "GitHub's branch rules already refuse direct pushes here, so the Direct push alarm has nothing to report")
} else writeWorkflow(`${WORKFLOWS}/direct-push.yml`, caller('direct-push.yml'))

for (const name of Object.keys(HOOKS)) {
  // A husky repo gets the hook in .husky/ instead (below); a repo with
  // another hook manager wires it in itself.
  if (usesHusky || hookManager) break
  const path = `.githooks/${name}`
  if (!kitHook(path)) {
    skipped.push(`${path} is the repo's own, so the kit's ${name} hook is not installed: add  ${HOOK_LINES[name]}  to it`)
    continue
  }
  write(path, `#!/bin/sh\n${HOOKS[name]}`, 0o755)
  done.push(path)
}
if (exists('scripts/release-kit')) skipped.push("scripts/release-kit/ holds the scripts an older install mode copied; the kit runs from node_modules now, so delete the folder once nothing of the repo's own is in it")
done.push(`workflows call ${KIT_REPO}@${kitRef}`)

// The repo's own workflows that call one of the kit's (a ci.yml calling
// changes.yml, say) move to the same version, as Dependabot's kit update would:
// otherwise verify flags them after every update that apply makes. Only the version tag changes; a pin to a commit SHA stays.
if (/^v\d+\.\d+\.\d+$/.test(kitRef)) {
  const pin = new RegExp(`(${KIT_REPO.replace(/[.]/g, '\\.')}/\\.github/workflows/[\\w.-]+\\.ya?ml)@v\\d+\\.\\d+\\.\\d+\\b`, 'g')
  for (const name of list('.github/workflows')) {
    const path = `.github/workflows/${name}`
    if (!/\.ya?ml$/.test(name) || ownedByKit(path)) continue
    const text = read(path)
    const next = text.replace(pin, `$1@${kitRef}`)
    if (next === text) continue
    write(path, next)
    done.push(`${path}: calls the kit at ${kitRef}`)
  }
}

// Update pull requests merge on their own once CI passes (docs/AUTO_MERGE.md):
// through GitHub's auto-merge where the branch requires checks, else (a private
// repo on GitHub Free) through the merge-when-green fallback.
if (config.autoMerge !== false) writeAutoMerge()
for (const problem of autoMergePolicy(config.autoMerge).problems) skipped.push(`.release.json ${problem}`)

// The workflows use npm ci and npm caching, which need npm's lock file.
const otherLock = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'].find(exists)
if (!light && !exists('package-lock.json')) {
  skipped.push(otherLock
    ? `${otherLock} but no package-lock.json: the workflows install with npm ci, so the Release workflow fails at setup in a ${otherLock.split(/[-.]/)[0]} repo`
    : 'no package-lock.json: run npm install and commit it, or the Release workflow fails at setup')
}

// 2. package.json scripts.
pkg.scripts ??= {}
const scripts = pkg.scripts
const RELEASE = 'release-kit release'
const KIT_RELEASES = [RELEASE, 'node scripts/release-kit/release.mjs']
if (light) {
  if (KIT_RELEASES.includes(scripts.release)) {
    delete scripts.release
    done.push('package.json scripts: release removed (the light level has no releases)')
  }
} else if (scripts.release && !KIT_RELEASES.includes(scripts.release) && !force) {
  skipped.push(`package.json already has a "release" script (${scripts.release}); left alone, so npm run release won't run the kit (rerun with --force to replace it)`)
} else {
  scripts.release = RELEASE
}
// release:check stays in a light repo that has it: CI or a person may run it.
if (!light && !scripts['release:check']) {
  const checks = ['lint', scripts.typecheck ? 'typecheck' : 'type-check', 'test', 'build'].filter((s) => scripts[s])
  scripts['release:check'] = checks.length ? checks.map((s) => (s === 'test' ? 'npm test' : `npm run ${s}`)).join(' && ') : 'echo "release:check: define lint/test/build checks" && exit 1'
  done.push(`release:check = ${scripts['release:check']}`)
}
// release:check also warns when the kit is behind its newest release.
const CHECK = 'release-kit check'
if (!light && !scripts['release:check'].includes(CHECK)) scripts['release:check'] = `${CHECK} && ${scripts['release:check']}`
pkg.devDependencies ??= {}
const spec = `github:${KIT_REPO}#${kitRef}`
if (pkg.devDependencies['release-kit'] !== spec) {
  pkg.devDependencies['release-kit'] = spec
  pkg.devDependencies = Object.fromEntries(Object.entries(pkg.devDependencies).sort(([a], [b]) => a.localeCompare(b)))
  done.push(`devDependencies: release-kit ${spec} (run npm install to update the lock)`)
}
writeDependabot(dependabotPolicy(config.dependabot))
writeNpmrc()
if (usesHusky) {
  for (const name of ['commit-msg', 'pre-push']) {
    const path = `.husky/${name}`
    // commit-msg was always the kit's in a husky repo; a pre-push may be the repo's own.
    if (name === 'pre-push' && !kitHook(path)) {
      skipped.push(`${path} is the repo's own, so the kit's pre-push guard is not installed: add  ${HOOK_LINES[name]}  as its first line`)
      continue
    }
    write(path, HOOKS[name], 0o755)
    done.push(`${path} (the repo uses husky)`)
  }
} else if (hookManager) {
  // Pointing core.hooksPath at .githooks would switch the repo's own hooks off.
  skipped.push(`${hookManager}, so the kit's hooks are not installed: add  ${HOOK_LINES['commit-msg']}  to the commit-msg hook there (the CI check runs either way), and  ${HOOK_LINES['pre-push']}  to the pre-push hook (the pre-push guard)`)
} else {
  const hook = 'git config core.hooksPath .githooks || true'
  if (!scripts.prepare) scripts.prepare = hook
  else if (!scripts.prepare.includes('core.hooksPath')) scripts.prepare = `${scripts.prepare} && (${hook})`
  // A dry run changes nothing, git config included.
  if (!dryRun) {
    try {
      execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', '.githooks'])
    } catch {
      skipped.push('could not set core.hooksPath now; it is set on the next npm install')
    }
  }
  done.push('package.json scripts: prepare (turns on .githooks)')
}
write('package.json', `${JSON.stringify(pkg, null, pkgIndent)}\n`)
if (!light) done.push('package.json scripts: release, release:check')

/**
 * The auto-merge workflow: it calls the kit's policy on pull_request (GitHub
 * auto-merge, where the branch requires checks) and, as the merge-when-green
 * fallback, whenever one of the repo's pull request workflows finishes (listed
 * by name under workflow_run).
 */
function autoMergeWorkflow(workflowNames, ref) {
  return `# release-kit: merge update pull requests once CI passes (docs/AUTO_MERGE.md in
# release-kit). A release-kit update or a Dependabot patch or minor update
# merges on its own, and a major update waits for a person. Where the branch
# requires checks, GitHub's auto-merge merges it once they pass (allow auto-merge
# on the repo: npx release-kit protect does); where it can't (a private repo on
# GitHub Free), the merge-when-green fallback merges it once every check on it
# has passed. workflow_run lists every workflow that runs on pull requests, so
# the one that finishes last still triggers a look; rerun npx release-kit
# apply . after adding one. A Dependabot minor update waits a few days first,
# and some packages always wait for a person (.release.json "autoMerge"); the
# daily schedule looks again, so one that has waited long enough merges
# without a new push. "autoMerge": false in .release.json turns it all off.
name: Auto-merge

on:
  pull_request:
  workflow_run:
    workflows: [${workflowNames.map((n) => JSON.stringify(n)).join(', ')}]
    types: [completed]
  schedule:
    - cron: "${AUTO_MERGE_SCHEDULE}" # release-kit: look again at waiting update pull requests
  workflow_dispatch:

permissions:
  contents: read

jobs:
  auto-merge:
    # Only update pull requests, so other pull requests cost no runner time.
    if: >-
      (github.event_name == 'pull_request' && github.event.pull_request.user.login == 'dependabot[bot]')
      || (github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success'
          && github.event.workflow_run.actor.login == 'dependabot[bot]')
      || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    permissions:
      contents: write # merge the pull request
      pull-requests: write # turn on auto-merge
      checks: read # merge when green: read the checks on the pull request
      statuses: read
    uses: ${KIT_REPO}/.github/workflows/auto-merge.yml@${ref}
`
}

function writeAutoMerge() {
  const names = []
  for (const file of list('.github/workflows')) {
    if (!/\.ya?ml$/.test(file) || file === 'auto-merge.yml') continue
    const text = read(`.github/workflows/${file}`)
    const name = /^name:\s*["']?(.+?)["']?\s*$/m.exec(text)?.[1]
    // A pull_request trigger, in the on: block (at any indentation: two
    // spaces or four) or an inline on: list.
    if (name && (/^ +pull_request(_target)?:/m.test(text) || /^on:.*\bpull_request\b/m.test(text))) names.push(name)
  }
  writeWorkflow('.github/workflows/auto-merge.yml', autoMergeWorkflow(names, /^[0-9a-f]{40}$/.test(kitRef) ? `${kitRef} # release-kit ${KIT_VERSION}` : kitRef))
}

/**
 * Dependabot keeps the kit current, the dev dependency (npm) and
 * the workflow pins (github-actions), and keeps every other dependency current
 * too, with security updates. A repo with its own dependabot.yml keeps it; it
 * needs both ecosystems listed, nothing ignoring release-kit, and no allow
 * list (which would block security updates).
 */
function writeDependabot({ ignoreMajors, problems }) {
  const path = '.github/dependabot.yml'
  for (const problem of problems) skipped.push(`.release.json ${problem}`)
  // Major updates of these packages are ignored in the weekly npm entry
  // (docs/UPGRADES.md); the kit's default list is DEFAULT_IGNORE_MAJORS in dependabot.mjs.
  const majorsNote = ignoreMajors.length
    ? `#
# Major updates of ${ignoreMajors.join(', ')} are ignored, because the repo can't take them
# yet.${ignoreMajors.includes('typescript') ? ` For typescript: lint tooling (typescript-eslint) does not support
# TypeScript 7, so its pull request could never be merged. Minor and patch
# updates still arrive, and an ignore applies to security updates of that
# package too. To take a package's majors again, list it under "allowMajors" in
# .release.json "dependabot", like { "allowMajors": ["typescript"] }, and rerun
# npx release-kit apply .` : ` Minor and patch updates still arrive, and an ignore applies to
# security updates of that package too. To take a package's majors again, take
# it out of "ignoreMajors" in .release.json "dependabot" and rerun
# npx release-kit apply .`}
`
    : ''
  const majorIgnores = ignoreMajors.map(ignoreMajorLines).join('')
  const ours = `# release-kit: Dependabot for this repo, written by npx release-kit apply.
#
# Two entries per ecosystem, both for the repo root:
#
# 1. The kit. A new kit release arrives as one update PR (the dev dependency and
#    the workflow pins), daily. One multi-ecosystem group, so the npm and
#    github-actions updates land together: separate PRs would leave package.json
#    and the workflows on different kit versions. An entry in a multi-ecosystem
#    group updates only what its patterns name, so it covers the kit alone.
#    No cooldown for the kit: Dependabot's default 3-day cooldown skips the newest
#    tags, and for a git dependency it then proposes the newest older tag, even
#    one below the installed version (a downgrade).
# 2. Everything else, weekly: patch and minor updates in one PR per ecosystem,
#    which the kit's auto-merge merges once CI passes, and major updates in
#    another, which waits for a person. A cooldown (3 days, and 7 for an npm
#    major) lets a bad release be pulled before it reaches the repo. These
#    entries ignore the kit, which the first ones update.
${majorsNote}#
# Security updates use neither allow nor groups here, so Dependabot opens one for
# any vulnerable dependency, direct or transitive, as soon as an alert appears
# (no cooldown). Don't add an allow list: Dependabot applies it to security
# updates too, and a dependency it leaves out gets none ("all versions were
# ignored").
version: 2
multi-ecosystem-groups:
  release-kit:
    schedule:
      interval: daily
    # On the group: Dependabot rejects commit-message on an update in a group.
    commit-message:
      prefix: build
      include: scope
updates:
  - package-ecosystem: npm
    directory: /
    patterns: ["release-kit"]
    multi-ecosystem-group: release-kit
    cooldown:
      exclude: ["release-kit"]
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    ignore:
      - dependency-name: release-kit
${majorIgnores}    cooldown:
      default-days: 3
      semver-major-days: 7
    commit-message:
      prefix: build
      include: scope
    groups:
      npm-minor-patch:
        update-types: [minor, patch]
      npm-major:
        update-types: [major]
  - package-ecosystem: github-actions
    directory: /
    patterns: ["${KIT_REPO}*"]
    multi-ecosystem-group: release-kit
    cooldown:
      exclude: ["${KIT_REPO}*"]
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    ignore:
      - dependency-name: ${KIT_REPO}*
    # Days per semver level are npm-only: Dependabot rejects them for github-actions.
    cooldown:
      default-days: 3
    commit-message:
      prefix: build
      include: scope
    groups:
      actions-minor-patch:
        update-types: [minor, patch]
      actions-major:
        update-types: [major]
`
  if (exists(path)) {
    const current = read(path)
    // The kit's own file (any version of it) is the kit's to upgrade.
    if (current.startsWith('# release-kit:')) {
      if (current !== ours) {
        // An ignore someone added here by hand would go without a word: it belongs in .release.json.
        const lost = ignoredNames(current).filter((name) => !ignoredNames(ours).includes(name) && !DEFAULT_IGNORE_MAJORS.includes(name))
        if (lost.length) skipped.push(`${path} ignored updates of ${lost.join(', ')}, and this version doesn't: to keep ignoring major updates, list ${lost.length === 1 ? 'it' : 'them'} in .release.json as "dependabot": { "ignoreMajors": ${JSON.stringify(lost)} } and rerun npx release-kit apply .`)
        write(path, ours)
        done.push(`${path} (one grouped PR per kit release, weekly grouped updates and security updates for every other dependency)`)
      }
      return
    }
    // An entry per ecosystem for the repo root, where the dev dependency and the workflows are.
    const entries = current.split(/\n(?=\s*-\s*package-ecosystem:)/)
    const atRoot = (ecosystem) =>
      entries.some((e) => new RegExp(`package-ecosystem:\\s*["']?${ecosystem}["']?`).test(e) && /directory:\s*["']?\/["']?\s*(\n|$)/.test(e))
    const missing = ['npm', 'github-actions'].filter((e) => !atRoot(e))
    if (missing.length) skipped.push(`${path} has no ${missing.join(' or ')} entry for directory "/": add one so kit releases arrive as update PRs`)
    else if (/release-kit/.test(current)) skipped.push(`${path} mentions release-kit: make sure it doesn't ignore it`)
    if (allowList(current)) skipped.push(`${path} is the repo's own and has an allow list: Dependabot applies it to security updates too, so a vulnerable dependency it leaves out gets no security update ("all versions were ignored"). Drop allow, and use ignore or groups to limit version updates`)
    if (!/cooldown:[\s\S]*exclude:[^\n]*release-kit/.test(current)) skipped.push(`${path} is the repo's own and doesn't exclude release-kit from Dependabot's default 3-day cooldown, which can propose a downgrade to an older kit tag: add cooldown: exclude: ["release-kit"] to the npm entry and ["${KIT_REPO}*"] to the github-actions entry`)
    for (const name of ignoreMajors) {
      if (!ignoresMajor(current, name)) skipped.push(`${path} is the repo's own and doesn't ignore major updates of ${name}, which the repo can't take yet (the lint tooling doesn't support it): add to the npm entry ignore: - dependency-name: ${name}, update-types: ["version-update:semver-major"] (minor and patch updates still arrive)`)
    }
    if (!/multi-ecosystem-group:\s*["']?release-kit/.test(current)) skipped.push(`${path} is the repo's own, so kit releases arrive as separate npm and github-actions PRs: group them with a "release-kit" multi-ecosystem group (see README, "How upgrades reach your repos")`)
    return
  }
  write(path, ours)
  done.push(path)
}

/**
 * Whether a dependabot.yml has an allow list on any entry. Dependabot applies
 * allow to security updates too, so a dependency the list leaves out gets no
 * security update ("all versions were ignored").
 */
function allowList(text) {
  return /^[ \t]+-?[ \t]*allow:/m.test(text)
}

/**
 * npm 12 refuses git dependencies unless .npmrc allows them
 * (EALLOWGIT), and the kit is one. "root" is the narrowest setting that works:
 * git dependencies listed in this package.json, and none pulled in by others.
 * Older npm versions accept the setting too.
 */
function writeNpmrc() {
  const path = '.npmrc'
  const current = exists(path) ? read(path) : ''
  const setting = /^[ \t]*allow-git[ \t]*=[ \t]*(\S*)[ \t]*$/m.exec(current)
  if (setting && ['root', 'all'].includes(setting[1])) return
  const line = `${NPMRC_NOTE}\nallow-git=root\n`
  if (setting) {
    write(path, current.replace(setting[0], 'allow-git=root'))
    done.push(`${path}: allow-git=${setting[1] || '(empty)'} -> root (npm 12 installs the kit only from an allowed git dependency)`)
  } else {
    write(path, current ? `${current.replace(/\n*$/, '\n')}${line}` : line)
    done.push(`${path}: allow-git=root (npm 12 installs git dependencies, like the kit, only when allowed)`)
  }
}

/**
 * owner/repo on GitHub: the "upstream" remote when there is one (a fork's
 * clone), else "origin", else package.json "repository"; or undefined.
 */
function upstreamRepository() {
  const slug = (url) => /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url ?? '')?.[1]
  for (const remote of ['upstream', 'origin']) {
    try {
      const found = slug(execFileSync('git', ['-C', repo, 'remote', 'get-url', remote], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
      if (found) return found
    } catch {}
  }
  const field = JSON.parse(read('package.json')).repository
  return slug(typeof field === 'string' ? field.replace(/^github:/, 'https://github.com/') : field?.url)
}

/** What already manages this repo's git hooks (other than the kit or husky), or null. */
function otherHooks() {
  const managers = { 'lefthook.yml': 'lefthook', '.lefthook.yml': 'lefthook', 'lefthook.yaml': 'lefthook', '.pre-commit-config.yaml': 'pre-commit', '.simple-git-hooks.json': 'simple-git-hooks', '.simple-git-hooks.js': 'simple-git-hooks', '.simple-git-hooks.cjs': 'simple-git-hooks' }
  const config = Object.keys(managers).find((p) => existsSync(join(repo, p)))
  if (config) return `the repo uses ${managers[config]} (${config})`
  if (pkg['simple-git-hooks'] || pkg.lefthook) return `the repo uses ${pkg.lefthook ? 'lefthook' : 'simple-git-hooks'} (package.json)`
  let hooksPath = ''
  try {
    hooksPath = execFileSync('git', ['-C', repo, 'config', '--local', 'core.hooksPath'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {}
  if (hooksPath && hooksPath.replace(/\/$/, '') !== '.githooks') return `core.hooksPath is already ${hooksPath}`
  // A prepare script that points core.hooksPath at the repo's own folder would
  // switch .githooks off again on the next npm install.
  const prepared = /core\.hooksPath\s+["']?([^\s"'|&;)]+)/.exec(pkg.scripts?.prepare ?? '')?.[1]
  if (prepared && !['.githooks', '.husky'].includes(prepared.replace(/\/$/, ''))) return `the prepare script sets core.hooksPath to ${prepared}`
  // Already the kit's own .githooks: nothing else to look for.
  if (hooksPath) return null
  try {
    const gitDir = execFileSync('git', ['-C', repo, 'rev-parse', '--git-path', 'hooks'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const hooks = readdirSync(resolve(repo, gitDir)).filter((name) => !name.endsWith('.sample'))
    if (hooks.length) return `.git/hooks has its own hooks (${hooks.join(', ')})`
  } catch {}
  return null
}

// 3. Agent instructions.
const snippet = readFileSync(join(TEMPLATE, light ? 'AGENTS.light.md' : 'AGENTS.release.md'), 'utf8')
const agentFiles = ['AGENTS.md', 'CLAUDE.md'].filter(exists)
for (const p of agentFiles.length ? agentFiles : ['AGENTS.md']) {
  const current = exists(p) ? read(p) : '# Agent instructions\n'
  const start = current.indexOf(`<!-- ${MARKER} -->`)
  const end = current.indexOf(`<!-- /${MARKER} -->`)
  const close = `<!-- /${MARKER} -->`
  // The same rules with other blank lines (a Markdown formatter adds one
  // after the heading) are up to date: rewriting them would only fight the
  // formatter, and check would report drift after every commit.
  const lines = (text) => text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd()).filter(Boolean).join('\n')
  if (start !== -1 && end !== -1 && lines(current.slice(start, end + close.length)) === lines(snippet)) {
    done.push(`${p}: ${light ? 'commit rules' : 'commit and release rules'}`)
    continue
  }
  const next = start !== -1 && end !== -1
    ? `${current.slice(0, start)}${snippet.trim()}${current.slice(end + close.length)}`
    : `${current.trimEnd()}\n${snippet}`
  write(p, next)
  done.push(`${p}: ${light ? 'commit rules' : 'commit and release rules'}`)
}

/**
 * The files added, changed and removed: by this run, or in a dry run, the ones
 * a real run would touch. A dry run also counts a file whose content is right
 * but whose executable bit isn't, since a real run would change it.
 */
function fileChanges() {
  const files = { added: [], changed: [], removed: [] }
  const onDisk = (p) => (existsSync(join(repo, p)) ? readFileSync(join(repo, p)) : null)
  const executable = (mode) => (mode & 0o111) !== 0
  for (const p of [...(dryRun ? pending : before).keys()].sort()) {
    const [old, now] = dryRun ? [onDisk(p), pending.get(p)?.content ?? null] : [before.get(p), onDisk(p)]
    const mode = dryRun ? pending.get(p)?.mode : undefined
    if (old === null && now !== null) files.added.push(p)
    else if (old !== null && now === null) files.removed.push(p)
    else if (old !== null && (!old.equals(now) || (mode !== undefined && executable(mode) !== executable(statSync(join(repo, p)).mode)))) files.changed.push(p)
  }
  return files
}

if (has('json') || dryRun) {
  const files = fileChanges()
  const differs = Object.values(files).some((paths) => paths.length)
  if (has('json')) console.log(JSON.stringify({ version: KIT_VERSION, kitRef, repo, repository: config.repository ?? null, level: config.level, check: dryRun, files, done, notes: skipped }, null, 2))
  else if (!differs) console.log(`release-kit v${KIT_VERSION}: ${repo} has every file apply writes, up to date`)
  else {
    const count = files.added.length + files.changed.length + files.removed.length
    console.log(`release-kit v${KIT_VERSION} adds or changes ${count} file${count === 1 ? '' : 's'}; run npx release-kit apply .`)
    for (const [kind, paths] of Object.entries(files)) for (const p of paths) console.log(`  ${kind.padEnd(8)}${p}`)
  }
  process.exit(dryRun && differs ? 1 : 0)
}
console.log(`release-kit ${KIT_VERSION} applied to ${repo} (${config.level} level)\n`)
for (const line of done) console.log(`  + ${line}`)
for (const line of skipped) console.log(`  ! ${line}`)
const steps = [
  `npm install (in ${repo}), then review the diff (git -C ${repo} diff) and commit it: chore: adopt release-kit ${KIT_VERSION}`,
  ...(light ? [] : [
    'Preview the first release: npm run release -- --dry-run',
    'Cut it: npm run release -- --push (it shows the release and asks before it writes, and GitHub checks the release commit before it is tagged)',
  ]),
  `A squash merge commits the pull request title, which the Commit messages check now checks too.
     Make the title (and the description, where Release-note: and BREAKING CHANGE: lines go) the squash default, in ${repo}:
     gh api -X PATCH repos/{owner}/{repo} -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY`,
]
console.log(`\nNext:\n${steps.map((step, i) => `  ${i + 1}. ${step}`).join('\n')}`)
