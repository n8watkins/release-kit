// The workflow files: the kit's own copies match what it ships, and every
// workflow follows the hardening rules (pinned actions, least privilege, no
// expressions inside shell scripts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KIT, makeRepo, run, tmp } from './helpers.mjs'

const read = (path) => readFileSync(join(KIT, path), 'utf8')
const dirs = ['template/.github/workflows', '.github/workflows', 'reusable', 'docs/examples']
const files = dirs.flatMap((dir) => readdirSync(join(KIT, dir)).map((name) => join(dir, name)))

test("the kit's own workflows are the ones it ships, so repos can call them", () => {
  for (const name of ['release.yml', 'commits.yml', 'security.yml', 'direct-push.yml']) {
    assert.equal(read(`.github/workflows/${name}`), read(`template/.github/workflows/${name}`), `.github/workflows/${name} drifted from the template`)
  }
  // The train is the same file without a schedule: the kit doesn't release itself on one.
  const schedule = '  schedule:\n    - cron: "0 16 * * 1" # release-kit: schedule\n'
  const shipped = read('template/.github/workflows/release-train.yml')
  assert.ok(shipped.includes(schedule))
  assert.equal(read('.github/workflows/release-train.yml'), shipped.replace(schedule, '  # No schedule: this copy is the one other repos call; the kit releases itself by hand.\n'))
  // Every shipped workflow has a reusable caller, and can be called.
  assert.deepEqual(readdirSync(join(KIT, 'reusable')).sort(), readdirSync(join(KIT, 'template/.github/workflows')).sort())
  for (const name of readdirSync(join(KIT, 'template/.github/workflows'))) {
    assert.match(read(`template/.github/workflows/${name}`), /^ {2}workflow_call:$/m, name)
  }
})

test('third-party actions are pinned to commit SHAs', () => {
  for (const file of files) {
    for (const [, ref] of read(file).matchAll(/^\s*(?:- )?uses: (\S+)/gm)) {
      // The kit's own workflows are pinned by version on purpose: Dependabot and apply move the pin.
      if (ref.startsWith('./') || ref.startsWith('KIT_REPO/') || ref.startsWith('n8watkins/release-kit/')) continue
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${file}: ${ref}`)
    }
  }
})

test('workflows read by default and grant write only to the jobs that need it', () => {
  for (const file of files) {
    const text = read(file)
    assert.match(text, /^permissions:\n {2}contents: read\n\n/m, file)
    for (const [, block] of text.matchAll(/^ {4}permissions:\n((?: {6}.*\n)+)/gm)) {
      for (const line of block.trim().split('\n')) assert.match(line.trim(), /^(?:(contents|actions|pull-requests|issues): write|(contents|pull-requests|checks|statuses|actions): read)(?: #.*)?$/, `${file}: ${line}`)
    }
  }
  assert.doesNotMatch(read('template/.github/workflows/commits.yml'), /: write/)
  // Only the auto-merge policy touches pull requests.
  for (const file of files) if (!/auto-merge\.yml$/.test(file)) assert.doesNotMatch(read(file), /pull-requests: write/, file)
  // Only the Direct push alarm and the rollout's failure report open issues.
  for (const file of files) if (!/(direct-push|\/rollout|\/rollout-resume)\.yml$/.test(file)) assert.doesNotMatch(read(file), /issues: write/, file)
})

test('the auto-merge callers grant every permission the reusable job asks for', () => {
  // A called workflow's job gets at most what the caller's job grants: a missing
  // checks: read made merge when green fail with a 403 in private repos.
  const perms = (text) => [...text.matchAll(/^ {4}permissions:\n((?: {6}.*\n)+)/gm)].flatMap(([, block]) => block.trim().split('\n').map((l) => l.trim().replace(/ #.*$/, '')))
  const wanted = perms(read('.github/workflows/auto-merge.yml'))
  assert.deepEqual(wanted.toSorted(), ['checks: read', 'contents: write', 'pull-requests: write', 'statuses: read'])
  assert.deepEqual(perms(read('docs/examples/auto-merge.yml')).toSorted(), wanted.toSorted())
})

test('every job that runs on a runner has a timeout, so a hung step never runs for GitHub\'s default 6 hours', () => {
  for (const file of files) {
    const jobs = read(file).split(/^jobs:\n/m)[1] ?? ''
    for (const job of jobs.split(/^(?= {2}[\w-]+:\n)/m).filter((j) => /^ {4}runs-on:/m.test(j))) {
      assert.match(job, /^ {4}timeout-minutes: \d+/m, `${file}: job ${job.split(':')[0].trim()} has no timeout-minutes`)
    }
  }
})

test('no ${{ }} expression is pasted into a shell script', () => {
  for (const file of files) {
    const lines = read(file).split('\n')
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:- )?run: ?(.*)$/.exec(lines[i])
      if (!m) continue
      const script = [m[2]]
      const indent = m[1].length
      if (/^[|>]/.test(m[2])) {
        while (i + 1 < lines.length && (lines[i + 1].trim() === '' || lines[i + 1].search(/\S/) > indent)) script.push(lines[++i])
      }
      assert.doesNotMatch(script.join('\n'), /\$\{\{/, `${file}:${i + 1}`)
    }
  }
})

test('every job that runs the kit fetches its scripts the same way', () => {
  const step = /- name: Fetch the release-kit scripts\n[\s\S]*?persist-credentials: false\n/g
  const copies = [...['commits.yml', 'release.yml', 'release-train.yml'].map((name) => `template/.github/workflows/${name}`), '.github/workflows/changes.yml'].flatMap((file) => read(file).match(step))
  assert.equal(copies.length, 6)
  assert.equal(new Set(copies).size, 1)
  assert.match(copies[0], /ref: \$\{\{ job\.workflow_sha \}\}/)
})

// actionlint (https://github.com/rhysd/actionlint) checks the workflows as
// apply.mjs writes them, when it is installed (CI installs it).
const actionlint = spawnSync('actionlint', ['--version']).status === 0
test('applied workflows pass actionlint', { skip: !actionlint && 'actionlint is not installed' }, () => {
  for (const options of [['--train'], ['--train', '--reusable'], ['--reusable', '--kit-ref', 'a'.repeat(40)]]) {
    const repo = makeRepo(tmp('lint'))
    run(KIT, 'node', ['apply.mjs', repo, ...(options.includes('--reusable') ? [] : ['--vendored']), ...options])
    const lint = spawnSync('actionlint', [
      // actionlint doesn't know the job context's workflow_* properties yet; GitHub documents them in the contexts reference.
      '-ignore', 'property "workflow_(repository|sha)" is not defined',
    ], { cwd: repo, encoding: 'utf8' })
    assert.equal(lint.status, 0, `${options.join(' ')}\n${lint.stdout}${lint.stderr}`)
  }
  const own = spawnSync('actionlint', ['-ignore', 'property "workflow_(repository|sha)" is not defined'], { cwd: KIT, encoding: 'utf8' })
  assert.equal(own.status, 0, own.stdout + own.stderr)
})

/** The shell script of the step called `name` in a shipped workflow. */
function stepScript(file, name) {
  const lines = read(file).split('\n')
  const at = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  assert.notEqual(at, -1, `${file}: no step "${name}"`)
  const runAt = lines.findIndex((line, i) => i > at && /^\s+run: \|$/.test(line))
  const indent = lines[runAt + 1].search(/\S/)
  const script = []
  for (let i = runAt + 1; i < lines.length && (lines[i].trim() === '' || lines[i].search(/\S/) >= indent); i++) script.push(lines[i].slice(indent))
  return script.join('\n')
}

test('the workflows pick the Node version from the repo and the scripts from the right place', () => {
  const script = stepScript('template/.github/workflows/release.yml', 'Locate the release-kit scripts and the Node version')
  assert.equal(script, stepScript('template/.github/workflows/release-train.yml', 'Locate the release-kit scripts and the Node version'))
  const step = (files) => {
    const dir = tmp('node')
    for (const [name, content] of Object.entries(files)) {
      run(dir, 'mkdir', ['-p', join(dir, name, '..')])
      writeFileSync(join(dir, name), content)
    }
    const out = join(dir, '.out')
    const env = join(dir, '.env')
    writeFileSync(out, '')
    writeFileSync(env, '')
    const result = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_ENV: env, RUNNER_TEMP: dir } })
    assert.equal(result.status, 0, result.stderr)
    return { node: readFileSync(out, 'utf8').trim(), kit: readFileSync(env, 'utf8').trim() }
  }
  assert.deepEqual(step({}), { node: 'node=22', kit: 'RELEASE_KIT=scripts/release-kit' })
  assert.equal(step({ '.release.json': '{"node": 24}', '.nvmrc': '20\n' }).node, 'node=24')
  assert.equal(step({ '.release.json': '{"versionFiles": []}', '.nvmrc': 'v20.11.1\r\n' }).node, 'node=20.11.1')
  assert.equal(step({ '.node-version': '24.x' }).node, 'node=24.x')
  assert.equal(step({ '.nvmrc': 'lts/*' }).node, 'node=22')
  assert.equal(step({ '.release.json': '{"node": "24; rm -rf /"}' }).node, 'node=22')
  // Reusable mode: the kit's checkout moves out of the workspace, so the repo's lint never sees it.
  const fetched = step({ '.release-kit-source/template/scripts/release-kit/release.mjs': '' })
  assert.match(fetched.kit, /^RELEASE_KIT=.*\/release-kit$/)
  assert.ok(existsSync(join(fetched.kit.slice('RELEASE_KIT='.length), 'release.mjs')))
})

test("the publish job finds the scripts beside its workflow: the kit's when called, the repo's own when vendored", () => {
  const script = stepScript('template/.github/workflows/release.yml', 'Locate the release-kit scripts')
  for (const layout of ['template/scripts/release-kit', 'scripts/release-kit']) {
    const dir = tmp('publish-locate')
    run(dir, 'mkdir', ['-p', join('.release-kit-source', layout)])
    writeFileSync(join(dir, '.release-kit-source', layout, 'publish.mjs'), '')
    const env = join(dir, '.env')
    writeFileSync(env, '')
    const result = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: env, RUNNER_TEMP: dir } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(env, 'utf8').trim(), `RELEASE_KIT=${dir}/release-kit`)
    assert.ok(existsSync(join(dir, 'release-kit/publish.mjs')), layout)
    assert.ok(!existsSync(join(dir, '.release-kit-source')))
  }
})

test('Release can be run again for an existing tag, from "Run workflow" or a reusable caller', () => {
  const release = read('template/.github/workflows/release.yml')
  assert.match(release, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}tag:/m)
  assert.match(release, /^ {2}workflow_call:\n {4}inputs:\n {6}tag:/m)
  assert.match(release, /^ {2}TAG: \$\{\{ inputs\.tag \|\| github\.ref_name \}\}$/m)
  assert.match(release, /node "\$RELEASE_KIT\/publish\.mjs" --tag "\$TAG"/)
  assert.doesNotMatch(release, /gh release create/, 'publish.mjs creates it, so a rerun finishes it')
  assert.match(read('reusable/release.yml'), /with:\n {6}tag: \$\{\{ inputs\.tag \|\| '' \}\}/)
})

test('pull request titles are checked, on edit too, and bot pull requests are exempt', () => {
  const commits = read('template/.github/workflows/commits.yml')
  for (const file of ['template/.github/workflows/commits.yml', 'reusable/commits.yml']) {
    assert.match(read(file), /^ {2}pull_request:\n(?: {4}#.*\n)? {4}types: \[opened, synchronize, reopened, edited\]$/m, file)
  }
  assert.match(commits, /- name: Check the pull request title\n {8}if: github\.event_name == 'pull_request' && github\.event\.pull_request\.user\.type != 'Bot'\n/)
  assert.match(stepScript('template/.github/workflows/commits.yml', 'Check the pull request title'), /commit-msg\.mjs" --title /)
  // The commits are still checked when the title fails, so both problems show at once.
  assert.match(commits, /- name: Check the new commits\n {8}if: \$\{\{ !cancelled\(\) \}\}/)
})

test('a squash-only repo skips the per-commit check on pull requests, and everything else keeps it', () => {
  const file = 'template/.github/workflows/commits.yml'
  const text = read(file)
  // The switch is a boolean input, default off, that also feeds one env line a vendored copy can flip.
  assert.match(text, /^ {2}workflow_call:\n {4}inputs:\n {6}squash-only:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false\n/m)
  assert.match(text, /^env:\n {2}SQUASH_ONLY: \$\{\{ inputs\.squash-only \|\| false \}\}$/m)
  assert.doesNotMatch(text, /gh api|GH_TOKEN/, 'no lookup, the repo declares it')
  const script = stepScript(file, 'Check the new commits')
  assert.match(script, /if \[ "\$EVENT" = pull_request \] && \[ "\$SQUASH_ONLY" = true \]; then/)
  // The skip comes before the range check, which still runs for pushes.
  assert.ok(script.indexOf('exit 0') < script.indexOf('commit-msg.mjs" --range'))
  assert.equal([...script.matchAll(/exit 0/g)].length, 1)
  // The caller shows the option, commented.
  assert.match(read('reusable/commits.yml'), /^ {4}# with:\n {4}#   squash-only: true$/m)
})

test('the example ci.yml has one required check, which fails on a failed or cancelled job and passes skipped ones', () => {
  const example = read('docs/examples/ci.yml')
  assert.match(example, /uses: n8watkins\/release-kit\/\.github\/workflows\/changes\.yml@/)
  assert.doesNotMatch(example, /^ {4}paths(-ignore)?:/m, 'no path filters: a required check from a skipped workflow never reports')
  // Every lane job is behind a job-level condition on the classifier.
  for (const job of ['kit', 'checks', 'e2e']) assert.match(example, new RegExp(`^ {2}${job}:\\n(?: {4}.*\\n)*? {4}if: needs\\.changes\\.outputs\\.\\w+ == 'true'`, 'm'), job)
  assert.match(example, /^ {2}result:\n {4}name: CI result\n {4}if: always\(\)\n {4}needs: \[changes, kit, checks, e2e\]/m)
  const script = stepScript('docs/examples/ci.yml', 'Every job passed, or was skipped by its lane')
  const result = (results) => spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, RESULTS: results } }).status
  assert.equal(result('success skipped skipped success'), 0)
  assert.equal(result('success failure skipped success'), 1)
  assert.equal(result('success success cancelled skipped'), 1)
  // The classifier's outputs are the ones the docs and the example use.
  const changes = read('.github/workflows/changes.yml')
  for (const output of ['lane', 'docs', 'kit', 'checks', 'full', 'ci']) assert.match(changes, new RegExp(`^ {6}${output}:\\n {8}description:`, 'm'), output)
})

test('the publish and auto-merge jobs check out the kit scripts the same way', () => {
  const step = /- name: Check out the release-kit scripts\n[\s\S]*?echo "RELEASE_KIT=\$RUNNER_TEMP\/release-kit" >> "\$GITHUB_ENV"\n/g
  const copies = ['template/.github/workflows/release.yml', '.github/workflows/auto-merge.yml'].flatMap((file) => read(file).match(step))
  assert.equal(copies.length, 2)
  assert.equal(copies[0], copies[1])
})

test("only the train's cut job may read its key: it alone declares the release-train environment, which protect limits to the default branch", () => {
  for (const file of ['template/.github/workflows/release-train.yml', '.github/workflows/release-train.yml']) {
    const jobs = read(file).split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m)
    const declaring = jobs.filter((job) => /^ {4}environment: release-train$/m.test(job)).map((job) => job.split(':')[0].trim())
    assert.deepEqual(declaring, ['cut'], file)
    // The key is read only in that job, by the checkout and the push step.
    for (const job of jobs.filter((j) => !j.startsWith('  cut:'))) assert.doesNotMatch(job, /secrets\.RELEASE_TRAIN_KEY/, file)
  }
  // A repo whose key is still a repository secret keeps working: the caller passes it in.
  assert.match(read('reusable/release-train.yml'), /^ {6}RELEASE_TRAIN_KEY: \$\{\{ secrets\.RELEASE_TRAIN_KEY \}\}$/m)
})
