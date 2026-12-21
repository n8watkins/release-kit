// Upgrading an adopter to 3.0.0, and the two levels: what apply takes away, what
// it leaves because the repo changed it, and that it never drops a check without
// saying so.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KIT, KIT_VERSION, SCRIPTS, attempt, makeRepo, run, tmp } from './helpers.mjs'
import { hashOf, unchangedFromKit } from '../template/scripts/release-kit/known-files.mjs'

const apply = (repo, ...args) => run(KIT, 'node', ['apply.mjs', repo, ...args])
const fixture = (name) => readFileSync(join(KIT, 'test/fixtures', name), 'utf8')
const WORKFLOWS = '.github/workflows'

/** Paths into a repo: read, write, exists, and its .release.json. */
function files(repo) {
  const at = (path) => join(repo, path)
  return {
    has: (path) => existsSync(at(path)),
    text: (path) => readFileSync(at(path), 'utf8'),
    put: (path, text) => {
      mkdirSync(join(at(path), '..'), { recursive: true })
      writeFileSync(at(path), text)
    },
    config: () => JSON.parse(readFileSync(at('.release.json'), 'utf8')),
    workflows: () => readdirSync(at(WORKFLOWS)).sort(),
  }
}

/** A repo as kit 2.12.1 left it: the train on, package mode saved. */
function trained(name, config = {}) {
  const repo = makeRepo(tmp(name))
  const f = files(repo)
  f.put('.release.json', JSON.stringify({ versionFiles: [], workflows: 'package', train: { schedule: '0 16 * * 1', checks: ['ci.yml'] }, repository: 'o/r', visibility: 'public', ...config }))
  f.put(`${WORKFLOWS}/release-train.yml`, fixture('release-train.yml'))
  f.put(`${WORKFLOWS}/commits.yml`, fixture('commits.yml'))
  return { repo, ...f }
}

test('an upgrade removes a retired train the kit wrote, with its settings, and says what stops', () => {
  const { repo, has, config } = trained('train-kit')
  const out = apply(repo)
  assert.ok(!has(`${WORKFLOWS}/release-train.yml`))
  assert.match(out, /release-train\.yml removed: the release train is retired, so nothing releases on a schedule/)
  assert.match(out, /the release train is retired, so its setting is gone/)
  assert.deepEqual(config(), { versionFiles: [], repository: 'o/r', visibility: 'public', level: 'release' })
  // Every check the repo had is still there, and a second run changes nothing.
  for (const name of ['commits.yml', 'release.yml', 'security.yml', 'direct-push.yml', 'auto-merge.yml']) assert.ok(has(`${WORKFLOWS}/${name}`), name)
  assert.equal(attempt(KIT, 'node', ['apply.mjs', repo, '--check']).status, 0)
})

test('the train\'s own settings (its schedule, the repo name, line endings) do not count as a change', () => {
  const { repo, put, has } = trained('train-schedule')
  put(`${WORKFLOWS}/release-train.yml`, fixture('release-train.yml').replace('0 16 * * 1', '30 9 * * FRI').replaceAll('o/r', 'acme/app').replaceAll('v2.12.1', 'v2.8.1').replaceAll('\n', '\r\n'))
  apply(repo)
  assert.ok(!has(`${WORKFLOWS}/release-train.yml`))
})

test('a train workflow the repo changed is never deleted, and is named', () => {
  const { repo, put, text } = trained('train-changed')
  const changed = `${fixture('release-train.yml')}  notify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo released\n`
  put(`${WORKFLOWS}/release-train.yml`, changed)
  assert.match(apply(repo), /! \.github\/workflows\/release-train\.yml has changes of the repo's own, so it stays, but the release train is retired/)
  assert.equal(text(`${WORKFLOWS}/release-train.yml`), changed)
  // Not even with --force, which replaces files but deletes none of the repo's.
  apply(repo, '--force')
  assert.equal(text(`${WORKFLOWS}/release-train.yml`), changed)
})

test('the light level keeps the commit check, the secret scan and dependency updates, and takes the release parts away', () => {
  const repo = makeRepo(tmp('light'), { scripts: { lint: 'echo lint' } })
  const { has, text, config, workflows } = files(repo)
  apply(repo, '--repository', 'o/r', '--visibility', 'public')
  assert.deepEqual(workflows(), ['auto-merge.yml', 'commits.yml', 'direct-push.yml', 'release.yml', 'security.yml'])

  const out = apply(repo, '--level', 'light')
  assert.match(out, /\(light level\)/)
  assert.deepEqual(workflows(), ['auto-merge.yml', 'commits.yml', 'direct-push.yml'])
  assert.ok(!has('RELEASING.md'))
  for (const said of [/release\.yml removed: the light level has no releases/, /security\.yml removed: the light level has no weekly OSV scan/, /RELEASING\.md removed/, /scripts: release removed/]) assert.match(out, said)
  assert.doesNotMatch(out, /npm run release/)
  // The secret scan is a job of the commit check, and both hooks stay.
  assert.match(readFileSync(join(KIT, WORKFLOWS, 'commits.yml'), 'utf8'), /gitleaks/)
  assert.ok(has('.githooks/commit-msg') && has('.githooks/pre-push') && has('.github/dependabot.yml'))
  const pkg = JSON.parse(text('package.json'))
  assert.equal(pkg.scripts.release, undefined)
  // release:check may be what CI runs, so it stays.
  assert.equal(pkg.scripts['release:check'], 'release-kit check && npm run lint')
  assert.equal(config().level, 'light')
  const agents = text('AGENTS.md')
  assert.match(agents, /This repo cuts no versioned releases/)
  assert.doesNotMatch(agents, /RELEASING\.md|npm run release/)
  assert.equal(agents.match(/<!-- release-kit -->/g).length, 1)

  // An upgrade with no option stays light, and the auto-merge list names only what runs.
  apply(repo)
  assert.equal(attempt(KIT, 'node', ['apply.mjs', repo, '--check']).status, 0)
  assert.match(text(`${WORKFLOWS}/auto-merge.yml`), /workflows: \["Commit messages"\]/)

  // A release there is refused before anything is written.
  run(repo, 'git', ['add', '-A'])
  run(repo, 'git', ['commit', '-q', '--no-verify', '-m', 'chore: go light'])
  const refused = attempt(repo, 'node', [join(SCRIPTS, 'release.mjs'), '--whole-history', '--yes'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /light level .* has no releases; npx release-kit apply \. --level release brings them back/)

  // And back again: everything returns.
  apply(repo, '--level', 'release')
  assert.deepEqual(workflows(), ['auto-merge.yml', 'commits.yml', 'direct-push.yml', 'release.yml', 'security.yml'])
  assert.ok(has('RELEASING.md'))
  assert.equal(JSON.parse(text('package.json')).scripts.release, 'release-kit release')
  assert.match(text('AGENTS.md'), /npm run release/)
})

test('going light deletes nothing the repo wrote or changed', () => {
  const repo = makeRepo(tmp('light-own'), { scripts: { release: 'semantic-release' } })
  const { put, text } = files(repo)
  apply(repo)
  const own = 'name: Release\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx release-kit notes\n'
  const security = `${text(`${WORKFLOWS}/security.yml`)}# our note\n`
  const releasing = `${text('RELEASING.md')}\n## Our store listing\n`
  put(`${WORKFLOWS}/release.yml`, own)
  put(`${WORKFLOWS}/security.yml`, security)
  put('RELEASING.md', releasing)
  const out = apply(repo, '--level', 'light')
  assert.match(out, /! \.github\/workflows\/release\.yml is the repo's own, so it stays/)
  assert.match(out, /! \.github\/workflows\/security\.yml has changes of the repo's own, so it stays/)
  assert.match(out, /! RELEASING\.md has changes of the repo's own, so it stays/)
  assert.equal(text(`${WORKFLOWS}/release.yml`), own)
  assert.equal(text(`${WORKFLOWS}/security.yml`), security)
  assert.equal(text('RELEASING.md'), releasing)
  assert.equal(JSON.parse(text('package.json')).scripts.release, 'semantic-release')
})

test('a repo that starts light has no version files to keep, and finds them when it starts releasing', () => {
  const repo = makeRepo(tmp('light-first'))
  const { put, config } = files(repo)
  put('manifest.json', JSON.stringify({ manifest_version: 3, version: '1.0.0' }))
  apply(repo, '--level', 'light')
  assert.deepEqual(config(), { level: 'light' })
  apply(repo, '--level', 'release')
  assert.deepEqual(config(), { versionFiles: ['manifest.json'], level: 'release' })
})

test('an upgrade that replaces the repo\'s own changes to a kit file says which', () => {
  const repo = makeRepo(tmp('overwrite'))
  const { put, text } = files(repo)
  apply(repo)
  put('RELEASING.md', `${text('RELEASING.md')}\nOur own section.\n`)
  assert.match(apply(repo), /! RELEASING\.md had changes of the repo's own, which this version replaced: look at git diff -- RELEASING\.md/)
  assert.doesNotMatch(apply(repo), /had changes of the repo's own/)
})

// The Direct push alarm: what GitHub's rules say decides, and unknown keeps it.
const PR_RULE = { type: 'pull_request', ruleset_id: 1, parameters: { allowed_merge_methods: ['merge', 'squash', 'rebase'] } }
function fakeGh({ rules = [], bypass = [], classic = null, merge = [true, true, true], fail = false }) {
  const bin = tmp('levels-gh')
  const answers = {
    'repos/o/r': { default_branch: 'main', allow_merge_commit: merge[0], allow_squash_merge: merge[1], allow_rebase_merge: merge[2] },
    'repos/o/r/rules/branches/main': rules,
    'repos/o/r/rulesets/1': bypass === null ? {} : { bypass_actors: bypass },
    ...(classic ? { 'repos/o/r/branches/main/protection': classic } : {}),
  }
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'repo') { console.log('PUBLIC'); process.exit(0) }
const answer = ${JSON.stringify(answers)}[args.at(-1)]
if (${fail} || args.some((a) => /^(-X|--method|-f|-F|--input)$/.test(a))) { console.error('gh: HTTP 500'); process.exit(1) }
if (answer === undefined) { console.error('gh: Branch not protected (HTTP 404)'); process.exit(1) }
console.log(JSON.stringify(answer))
`, { mode: 0o755 })
  return { PATH: `${bin}:${process.env.PATH}`, RELEASE_KIT_OFFLINE: '' }
}

test('the alarm goes only where GitHub refuses a direct push from everyone, and stays when that is unknown', () => {
  const cases = [
    ['a pull request rule nobody bypasses', { rules: [PR_RULE] }, true],
    ['admins may only merge past it', { rules: [PR_RULE], bypass: [{ actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }] }, true],
    ['classic protection that binds admins', { classic: { required_pull_request_reviews: {}, enforce_admins: { enabled: true } } }, true],
    ['no rules', {}, false],
    ['required checks only', { rules: [{ type: 'required_status_checks', ruleset_id: 1 }] }, false],
    ['a deploy key (the old train\'s) may push past it', { rules: [PR_RULE], bypass: [{ actor_type: 'DeployKey', bypass_mode: 'always' }] }, false],
    ['classic protection that lets admins through', { classic: { required_pull_request_reviews: {}, enforce_admins: { enabled: false } } }, false],
    ['a bypass list gh may not see', { rules: [PR_RULE], bypass: null }, undefined],
    ['gh fails', { fail: true }, undefined],
  ]
  for (const [name, state, blocked] of cases) {
    const repo = makeRepo(tmp('alarm'))
    const { has, config } = files(repo)
    apply(repo, '--repository', 'o/r', '--visibility', 'public')
    assert.ok(has(`${WORKFLOWS}/direct-push.yml`), 'offline: unknown, so written')
    const out = run(KIT, 'node', ['apply.mjs', repo], fakeGh(state))
    assert.equal(config().branchRules, blocked, name)
    assert.equal(has(`${WORKFLOWS}/direct-push.yml`), blocked !== true, name)
    if (blocked) assert.match(out, /direct-push\.yml removed: GitHub's branch rules already refuse direct pushes here/, name)
  }
})

test('the answer is saved for a run that cannot ask, and the alarm returns when the rules go', () => {
  const repo = makeRepo(tmp('alarm-back'))
  const { has, put, text } = files(repo)
  apply(repo, '--repository', 'o/r', '--visibility', 'public')
  const alarm = text(`${WORKFLOWS}/direct-push.yml`)
  run(KIT, 'node', ['apply.mjs', repo], fakeGh({ rules: [PR_RULE] }))
  // CI and an offline clone find no drift.
  assert.equal(attempt(KIT, 'node', ['apply.mjs', repo, '--check']).status, 0)
  // A changed alarm stays, whatever the rules say.
  put(`${WORKFLOWS}/direct-push.yml`, `${alarm}# ours\n`)
  assert.match(run(KIT, 'node', ['apply.mjs', repo], fakeGh({ rules: [PR_RULE] })), /direct-push\.yml has changes of the repo's own, so it stays/)
  assert.ok(has(`${WORKFLOWS}/direct-push.yml`))
  run(KIT, 'node', ['apply.mjs', repo], fakeGh({}))
  assert.equal(text(`${WORKFLOWS}/direct-push.yml`), alarm)
})

test('squash only: set from GitHub, a choice made by hand survives the upgrade, and a mismatch is said', () => {
  const line = (text) => /^ {6}squash-only: (\S+)/m.exec(text)[1]
  // GitHub allows only squash merges.
  const detected = trained('squash-detected')
  run(KIT, 'node', ['apply.mjs', detected.repo], fakeGh({ merge: [false, true, false] }))
  assert.equal(detected.config().squashOnly, true)
  assert.equal(line(detected.text(`${WORKFLOWS}/commits.yml`)), 'true')
  // Or a ruleset does.
  const ruled = trained('squash-ruled')
  run(KIT, 'node', ['apply.mjs', ruled.repo], fakeGh({ rules: [{ ...PR_RULE, parameters: { allowed_merge_methods: ['squash'] } }] }))
  assert.equal(ruled.config().squashOnly, true)
  // Neither: every commit is still checked.
  const all = trained('squash-off')
  run(KIT, 'node', ['apply.mjs', all.repo], fakeGh({}))
  assert.equal(all.config().squashOnly, undefined)
  assert.equal(line(all.text(`${WORKFLOWS}/commits.yml`)), 'false')

  // scribe and traybay: uncommented by hand in a 2.12.1 caller.
  const hand = trained('squash-hand')
  hand.put(`${WORKFLOWS}/commits.yml`, fixture('commits.yml').replace(/^ {4}# Uncomment[\s\S]*$/m, "    # This repo allows only squash merges: a pull request is checked by its title,\n    # not by the commits inside it (a squash merge drops them).\n    with:\n      squash-only: true\n"))
  assert.match(hand.text(`${WORKFLOWS}/commits.yml`), /^ {6}squash-only: true$/m)
  const out = run(KIT, 'node', ['apply.mjs', hand.repo], fakeGh({}))
  assert.equal(hand.config().squashOnly, true)
  assert.equal(line(hand.text(`${WORKFLOWS}/commits.yml`)), 'true')
  assert.match(out, /"squashOnly" is true, .* but GitHub also lets this repo merge or rebase/)
  assert.doesNotMatch(out, /commits\.yml had changes/)
  // An explicit false wins over what GitHub says.
  hand.put('.release.json', JSON.stringify({ ...hand.config(), squashOnly: false }))
  run(KIT, 'node', ['apply.mjs', hand.repo], fakeGh({ merge: [false, true, false] }))
  assert.equal(line(hand.text(`${WORKFLOWS}/commits.yml`)), 'false')
})

test('options and settings from before 3.0.0 explain themselves', () => {
  const repo = makeRepo(tmp('retired'))
  const { has, config, put } = files(repo)
  for (const [option, said] of [['--train', /release train is retired: a release is cut by hand/], ['--schedule', /there is no schedule/], ['--train-checks', /checks? the release commit before it is tagged/], ['--no-train', /a plain apply removes its workflow/], ['--package', /leave the option out/], ['--reusable', /reusable mode is retired/], ['--vendored', /vendored mode is retired/]]) {
    const result = attempt(KIT, 'node', ['apply.mjs', repo, option])
    assert.equal(result.status, 1, option)
    assert.match(result.stderr, said, option)
    assert.ok(!has('.release.json'), `${option} wrote nothing`)
  }
  assert.match(attempt(KIT, 'node', ['apply.mjs', repo, '--level', 'medium']).stderr, /--level takes release or light, not "medium"/)
  // A repo that copied the scripts moves to the dev dependency; its folder is left for a person.
  put('.release.json', JSON.stringify({ versionFiles: [], workflows: 'vendored' }))
  put('scripts/release-kit/release.mjs', '// a copy\n')
  put('package.json', JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { release: 'node scripts/release-kit/release.mjs' } }))
  const out = apply(repo)
  assert.match(out, /the vendored mode is retired, so the repo moves to the dev dependency/)
  assert.match(out, /! scripts\/release-kit\/ holds the scripts an older install mode copied/)
  assert.ok(has('scripts/release-kit/release.mjs'))
  assert.equal(config().workflows, undefined)
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.release, 'release-kit release')
  assert.equal(pkg.devDependencies['release-kit'], `github:n8watkins/release-kit#v${KIT_VERSION}`)
})

test('known-files.json lists every file apply writes as this version writes it, so a later version can take it away', () => {
  for (const name of readdirSync(join(KIT, 'reusable'))) {
    assert.equal(unchangedFromKit(name, readFileSync(join(KIT, 'reusable', name), 'utf8')), true, `${name}: run node scripts/known-files.mjs`)
  }
  assert.equal(unchangedFromKit('RELEASING.md', readFileSync(join(KIT, 'template/RELEASING.md'), 'utf8')), true, 'RELEASING.md: run node scripts/known-files.mjs')
  for (const name of ['release-train.yml', 'commits.yml']) assert.equal(unchangedFromKit(name, fixture(name)), true, `${name} from 2.12.1`)
  // A one-word change is a change, and a file the list doesn't cover is unknown.
  assert.equal(unchangedFromKit('commits.yml', fixture('commits.yml').replace('opened', 'opened, labeled')), false)
  assert.equal(unchangedFromKit('ci.yml', 'name: CI\n'), null)
  assert.equal(hashOf('a: 1\r\n'), hashOf('a: 1\n'))
})
