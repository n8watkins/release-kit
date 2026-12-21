// The release gate: npm run release -- --push has the exact release commit
// installed cleanly and checked before its tag is public. origin is a bare repo
// reached as git@github.com:o/r.git through a fake ssh, and a fake gh plays the
// Release workflow's run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SCRIPTS, adopt, attempt, commit, makeRepo, run, tmp } from './helpers.mjs'
import { runsOnReleaseBranches } from '../template/scripts/release-kit/gate.mjs'

const SSH = `#!/bin/sh
# The last argument is the command: git-receive-pack 'o/r.git'.
for command; do :; done
exec \${command%% *} "$FAKE_REMOTE"
`
// Each look at the runs answers with the next frame (the last one repeats).
const GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
const dir = process.env.FAKE_DIR
const refs = execFileSync('git', ['--git-dir', process.env.FAKE_REMOTE, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim().split('\\n')
appendFileSync(dir + '/log', JSON.stringify({ args, refs }) + '\\n')
const path = args.find((a) => a.startsWith('repos/')) ?? ''
if (path === 'repos/o/r') console.log('o/r')
else if (path.includes('/actions/runs?')) {
  const frames = JSON.parse(process.env.FAKE_FRAMES)
  const n = existsSync(dir + '/n') ? Number(readFileSync(dir + '/n', 'utf8')) : 0
  writeFileSync(dir + '/n', String(n + 1))
  const frame = frames[Math.min(n, frames.length - 1)]
  if (frame === 'error') { console.error('gh: HTTP 502'); process.exit(1) }
  console.log(JSON.stringify({ workflow_runs: frame }))
} else if (path.endsWith('/jobs?per_page=100')) console.log(JSON.stringify({ jobs: [{ name: 'release / Verify and build', conclusion: 'failure', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Install', conclusion: 'failure' }] }] }))
else if (path.endsWith('/cancel')) console.log('{}')
else { console.error('fake gh: ' + args.join(' ')); process.exit(1) }
`
const runOf = (status, conclusion = null, path = '.github/workflows/release.yml') => ({ id: 11, path, status, conclusion, html_url: 'https://github.com/o/r/actions/runs/11' })
const OTHER = { ...runOf('completed', 'failure', '.github/workflows/ci.yml'), id: 99 }

function setup({ scripts = { build: 'echo build' }, github = true, ownWorkflow } = {}) {
  const root = tmp('gate')
  const remote = join(root, 'remote.git')
  run(root, 'git', ['init', '-q', '--bare', '-b', 'main', remote])
  const repo = makeRepo(join(root, 'repo'), { version: '1.0.0', scripts })
  adopt(repo, '--repository', 'o/r', '--visibility', 'public')
  if (ownWorkflow) writeFileSync(join(repo, '.github/workflows/release.yml'), ownWorkflow)
  run(repo, 'git', ['add', '-A'])
  run(repo, 'git', ['commit', '-q', '-m', 'chore: adopt release-kit'])
  run(repo, 'git', ['remote', 'add', 'origin', github ? 'git@github.com:o/r.git' : remote])
  run(repo, 'node', [join(SCRIPTS, 'release.mjs'), '--baseline', '--yes'])
  commit(repo, 'feat: dark mode')
  run(repo, 'git', ['push', '-q', '--no-verify', '--atomic', remote, 'main', 'v1.0.0'])
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), GH, { mode: 0o755 })
  writeFileSync(join(bin, 'ssh'), SSH, { mode: 0o755 })
  writeFileSync(join(bin, 'log'), '')
  const release = (frames, args = [], env = {}) => attempt(repo, 'node', [join(SCRIPTS, 'release.mjs'), '--push', '--no-check', '--yes', ...args], {
    PATH: `${bin}:${process.env.PATH}`, GIT_SSH_COMMAND: join(bin, 'ssh'), FAKE_REMOTE: remote, FAKE_DIR: bin, FAKE_FRAMES: JSON.stringify(frames), RELEASE_KIT_PR_POLL: '0.02', RELEASE_KIT_GATE_GRACE: '60', ...env,
  })
  const refs = () => run(root, 'git', ['--git-dir', remote, 'for-each-ref', '--format=%(refname:short)']).trim().split('\n').sort()
  const state = () => [run(repo, 'git', ['rev-parse', 'HEAD']).trim(), run(repo, 'git', ['tag', '--list']).trim(), run(repo, 'git', ['status', '--porcelain'])]
  const log = () => readFileSync(join(bin, 'log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { root, repo, remote, release, refs, state, log }
}

test('the release commit is checked on a release branch first, and the tag is public only after that passed', () => {
  const { release, refs, log, repo } = setup()
  const result = release([[], [OTHER], 'error', [OTHER, runOf('in_progress')], [OTHER, runOf('completed', 'success')]])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /GitHub is checking the release commit on release\/v1\.1\.0/)
  assert.match(result.stdout, /https:\/\/github\.com\/o\/r\/actions\/runs\/11/)
  assert.match(result.stdout, /passed a clean install and every check[\s\S]*pushed v1\.1\.0/)
  // While GitHub checked, the branch was there and the tag was not.
  const looks = log().filter(({ args }) => args.some((a) => a.includes('/actions/runs?')))
  assert.equal(looks.length, 5)
  for (const { args, refs: seen } of looks) {
    assert.ok(seen.includes('refs/heads/release/v1.1.0') && !seen.includes('refs/tags/v1.1.0'))
    assert.ok(args.some((a) => a.includes(`head_sha=${run(repo, 'git', ['rev-parse', 'HEAD']).trim()}`)), 'it asks about this exact commit')
  }
  assert.deepEqual(refs(), ['main', 'v1.0.0', 'v1.1.0'], 'the release branch is gone')
})

test('a clean install that fails on GitHub leaves no public tag, no branch and no local release', () => {
  const { release, refs, state } = setup()
  const before = [state(), refs()]
  const result = release([[runOf('completed', 'failure')]])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /the Release workflow failed on the release commit in "release \/ Verify and build", step "Install" \(failure\): https:\/\/github\.com\/o\/r\/actions\/runs\/11, so the release commit and v1\.1\.0 were undone; nothing was tagged on GitHub/)
  assert.deepEqual([state(), refs()], before)
  // Once the cause is fixed, the same version goes out.
  assert.equal(release([[runOf('completed', 'success')]]).status, 0)
})

test('no run, a skipped run and a run that never ends are failures too, never a pass', () => {
  const { release, refs, state, log } = setup()
  const before = [state(), refs()]
  for (const [frames, args, said] of [
    [[[OTHER]], [], /no Release run started for the release commit within 0 seconds/],
    [[[runOf('completed', 'skipped')]], [], /the Release workflow skipped the release commit, so nothing checked it/],
    [[[runOf('completed', 'cancelled')]], [], /failed on the release commit.*\(cancelled\)/],
    [[[runOf('in_progress')]], ['--pr-timeout', '0.002'], /didn't finish checking the release commit within 0\.002 minutes/],
  ]) {
    const result = release(frames, args, { RELEASE_KIT_GATE_GRACE: '0.2' })
    assert.equal(result.status, 1, String(said))
    assert.match(result.stderr, said)
    assert.deepEqual([state(), refs()], before, String(said))
  }
  assert.ok(log().some(({ args }) => args.at(-1).endsWith('/runs/11/cancel')), 'the run that never ended is cancelled')
})

test('a release branch somebody else left is not overwritten or deleted', () => {
  const { release, refs, state, root, remote } = setup()
  const other = join(root, 'other')
  run(root, 'git', ['clone', '-q', remote, other])
  commit(other, 'fix: something else')
  run(other, 'git', ['push', '-q', 'origin', 'HEAD:refs/heads/release/v1.1.0'])
  const before = [state(), refs()]
  const result = release([[runOf('completed', 'success')]])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /could not push release\/v1\.1\.0 .*git push origin --delete release\/v1\.1\.0/)
  assert.deepEqual([state(), refs()], before)
})

// Without GitHub the gate runs here: portfolio-rank's npm ci (ERESOLVE) and
// tube-vault's missing modules are what it is for.
test('off GitHub, a clean clone is installed and checked here: a broken lock stops the release', () => {
  const { release, refs, state, repo } = setup({ github: false })
  // package.json asks for a package the lock doesn't have: npm ci refuses, this checkout wouldn't notice.
  const path = join(repo, 'package.json')
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), dependencies: { 'left-pad': '1.3.0' } }, null, 2))
  run(repo, 'git', ['commit', '-q', '-am', 'fix: use left-pad'])
  run(repo, 'git', ['push', '-q', '--no-verify', 'origin', 'main'])
  const before = [state(), refs()]
  const result = release([], [], { npm_config_offline: 'true' })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /in a clean clone on this machine, not on GitHub: origin is not on GitHub/)
  // npm version syncs the lock's version only, so the release commit has the same broken lock.
  assert.match(result.stderr, /npm ci failed in a clean clone of the release commit, so the release commit and v1\.1\.0 were undone/)
  assert.deepEqual([state(), refs()], before)
})

test('off GitHub, a check that passes only because of this checkout fails in the clean clone', () => {
  const { release, refs, state, repo } = setup({ github: false })
  const path = join(repo, 'package.json')
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  // A tool that is in this checkout's node_modules and nowhere in package.json.
  writeFileSync(join(repo, 'node_modules/.bin/only-here'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  pkg.scripts['release:check'] = 'only-here'
  writeFileSync(path, JSON.stringify(pkg, null, 2))
  run(repo, 'git', ['commit', '-q', '-am', 'chore: check with only-here'])
  run(repo, 'git', ['push', '-q', '--no-verify', 'origin', 'main'])
  run(repo, 'npm', ['run', 'release:check'])
  const before = [state(), refs()]
  // As npm run release starts it, with this checkout's .bin on the PATH.
  const result = release([], [], { PATH: `${join(repo, 'node_modules/.bin')}:${process.env.PATH}` })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /release:check failed in a clean clone of the release commit, after a clean npm ci/)
  assert.deepEqual([state(), refs()], before)
})

test('a Release workflow of the repo\'s own without the branch trigger is checked here, artifacts included', () => {
  const own = 'name: Release\non:\n  push:\n    tags: ["v*"]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n'
  const { release, refs, root } = setup({ ownWorkflow: own, scripts: { build: 'echo build', 'release:artifacts': `node -e "require('fs').writeFileSync(process.env.PROOF, process.cwd())"` } })
  const proof = join(root, 'proof')
  const result = release([], [], { PROOF: proof })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /not on GitHub: \.github\/workflows\/release\.yml doesn't run on release\/v\* branches/)
  assert.match(readFileSync(proof, 'utf8'), /release-kit-gate-/)
  assert.ok(!existsSync(readFileSync(proof, 'utf8')), 'the clone is gone')
  assert.deepEqual(refs(), ['main', 'v1.0.0', 'v1.1.0'])
})

test('a release that is not pushed says that nothing has checked it', () => {
  const { repo } = setup()
  const out = run(repo, 'node', [join(SCRIPTS, 'release.mjs'), '--yes'])
  assert.match(out, /v1\.1\.0 is only on this machine, and nothing has checked it with a clean install\. npm run release -- --push does that before it pushes/)
})

test('runsOnReleaseBranches reads the push trigger', () => {
  const on = (push) => runsOnReleaseBranches(`name: R\non:\n  push:\n${push}  workflow_dispatch:\njobs:\n`)
  assert.ok(on('    tags:\n      - "v*"\n    branches:\n      - "release/v[0-9]+.[0-9]+.[0-9]+"\n'))
  assert.ok(on('    tags: ["v*"]\n    # rehearsal\n    branches: [release/v*]\n'))
  assert.ok(!on('    tags: ["v*"]\n'))
  assert.ok(!on('    tags: ["v*"]\n    # branches: ["release/v*"]\n'))
  assert.ok(!runsOnReleaseBranches('name: R\non:\n  pull_request:\n    branches: ["release/v*"]\n  push:\n    tags: [v*]\n'))
})
