import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RELEASE_TAG, compareVersions, lengthWarning, lint, nextVersion, parse, planRelease, suggestedBump, userFacing } from '../template/scripts/release-kit/conventional.mjs'
import { messageFromFile } from '../template/scripts/release-kit/commit-msg.mjs'
import { renderNotes } from '../template/scripts/release-kit/notes.mjs'

test('accepts conventional messages, including ones from these repos', () => {
  for (const message of [
    'feat: add dark mode',
    'fix(tube-vault): only [INFO]-tag the summary when title-tagging is on',
    'build(tube-vault): v0.3.80',
    'docs: record verified 1.0.0 release status',
    'feat!: drop Google auth',
    'chore(release): v1.2.0',
    'Merge pull request #7 from n8watkins/dependabot/x',
    'Revert "feat: add dark mode"',
    'security: verify every model download with SHA-256',
  ]) {
    assert.equal(lint(message), null, message)
  }
})

test('rejects plain-sentence and malformed messages with a reason', () => {
  assert.match(lint('Lower first-sentence latency: small first chunk'), /unknown type|expected/)
  assert.match(lint('Drop Google auth - GitHub-only'), /expected "type\(scope\): subject"/)
  assert.match(lint('feature: add thing'), /unknown type "feature"/)
  assert.match(lint('feat:no space'), /expected/)
  assert.match(lint(''), /empty/)
})

test('a long header is a warning, never a failure', () => {
  const long = `feat: ${'x'.repeat(120)}`
  assert.equal(lint(long), null)
  assert.match(lengthWarning(long), /header is 126 characters; 100 or fewer/)
  assert.equal(lengthWarning(`feat: ${'x'.repeat(94)}`), null, 'exactly 100')
  assert.equal(lengthWarning(`feat: short\n\n${'x'.repeat(300)}`), null, 'the body has no limit')
  assert.equal(lengthWarning(`Merge ${'x'.repeat(200)}`), null, 'git wrote it')
  // Long and wrong still fails, for what is wrong with it.
  assert.match(lint(`Relink ${'x'.repeat(120)}`), /expected "type\(scope\): subject"/)
  assert.match(lint(`feature: ${'x'.repeat(120)}`), /unknown type "feature"/)
})

test('detects breaking changes from ! or the footer', () => {
  assert.equal(parse('feat!: new config format').breaking, true)
  assert.equal(parse('refactor: move files\n\nBREAKING CHANGE: paths changed').breaking, true)
  assert.equal(parse('feat: add').breaking, false)
})

test('versions compare numerically, bump forward only, and the bump comes from the commits', () => {
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0)
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0)
  assert.throws(() => nextVersion('1.2.0', '1.1.9'), /not higher/)
  assert.throws(() => nextVersion('1.2.0', '1.2.0'), /not higher/)
  assert.throws(() => nextVersion('1.2.0', '01.3.0'), /not a valid/)
  assert.throws(() => nextVersion('1.2.0-beta', 'patch'), /not x\.y\.z/)
  assert.equal(nextVersion('0.3.9', 'patch'), '0.3.10')
  assert.equal(nextVersion('0.3.9', 'minor'), '0.4.0')
  assert.equal(nextVersion('1.3.9', 'major'), '2.0.0')
  assert.equal(nextVersion('1.3.9', '3.0.0'), '3.0.0')
  assert.throws(() => nextVersion('0.3.9', 'huge'))
  assert.equal(suggestedBump([{ message: 'fix: a' }, { message: 'docs: b' }]), 'patch')
  assert.equal(suggestedBump([{ message: 'fix: a' }, { message: 'feat: b' }]), 'minor')
  assert.equal(suggestedBump([{ message: 'feat!: a' }]), 'major')
  assert.equal(suggestedBump([{ message: 'security: a' }]), 'patch')
  // Bot commits neither bump the version nor count as user-facing.
  const botFeat = { author: 'github-actions[bot]', message: 'feat: sync portfolios' }
  assert.equal(suggestedBump([botFeat, { author: 'N', message: 'fix: a' }]), 'patch')
  assert.deepEqual(userFacing([botFeat, { author: 'dependabot[bot]', message: 'fix(deps): bump x' }]), [])
})

test('below 1.0.0 a breaking change bumps minor, and only --stable or "stable" reaches 1.0.0', () => {
  const c = (message) => ({ author: 'N', message })
  // The bump the commits call for.
  assert.equal(suggestedBump([c('feat!: drop the old API')], { current: '0.13.0' }), 'minor')
  assert.equal(suggestedBump([c('fix: a'), c('refactor: b\n\nBREAKING CHANGE: the config moved')], { current: '0.13.0' }), 'minor')
  assert.equal(suggestedBump([c('feat: a')], { current: '0.13.0' }), 'minor')
  assert.equal(suggestedBump([c('fix: a')], { current: '0.13.0' }), 'patch')
  assert.equal(suggestedBump([c('feat!: a')], { current: '1.4.0' }), 'major')
  assert.equal(suggestedBump([c('feat!: a')], { current: '0.13.0', stable: true }), 'major')
  // The plan, as the train and npm run release see it.
  assert.equal(planRelease({ current: '0.13.0', commits: [c('feat!: drop the old API')] }).version, '0.14.0')
  assert.equal(planRelease({ current: '0.13.2', commits: [c('feat: a')] }).version, '0.14.0')
  assert.equal(planRelease({ current: '0.13.2', commits: [c('fix: a')] }).version, '0.13.3')
  assert.equal(planRelease({ current: '0.0.3', commits: [c('feat!: a')] }).version, '0.1.0')
  // Going to 1.0 is never a side effect: an explicit major or 1.x version needs stable.
  for (const kind of ['major', '1.0.0', '2.0.0']) {
    assert.throws(() => nextVersion('0.13.0', kind), /below 1\.0\.0.*--stable/, kind)
    assert.throws(() => planRelease({ current: '0.13.0', commits: [c('fix: a')], bump: kind }), /--stable/, kind)
  }
  assert.equal(nextVersion('0.13.0', 'major', { stable: true }), '1.0.0')
  assert.equal(nextVersion('0.13.0', '1.0.0', { stable: true }), '1.0.0')
  assert.equal(planRelease({ current: '0.13.0', commits: [c('feat!: a')], stable: true }).version, '1.0.0')
  assert.equal(planRelease({ current: '0.13.0', commits: [c('fix: a')], bump: 'major', stable: true }).version, '1.0.0')
  // Within 0.y.z an explicit version is still fine.
  assert.equal(nextVersion('0.13.0', '0.20.0'), '0.20.0')
})

test('notes keep user-facing changes, grouped, and drop chores, docs and bots', () => {
  const notes = renderNotes([
    { hash: 'a'.repeat(40), author: 'Nathan', message: 'feat(popup): add dark mode' },
    { hash: 'b'.repeat(40), author: 'Nathan', message: 'fix: keep the last tab open' },
    { hash: 'c'.repeat(40), author: 'Nathan', message: 'docs: update README' },
    { hash: 'd'.repeat(40), author: 'github-actions[bot]', message: 'feat: sync portfolios from upstream' },
    { hash: 'e'.repeat(40), author: 'Nathan', message: 'Lower first-sentence latency' },
  ], { heading: '## 1.1.0 - 2026-10-23', repoUrl: 'https://github.com/o/r' })
  assert.match(notes, /^## 1\.1\.0 - 2026-10-23/)
  assert.match(notes, /### New\n\n- Add dark mode \(\[aaaaaaa\]/)
  assert.match(notes, /### Fixed\n\n- Keep the last tab open/)
  assert.doesNotMatch(notes, /README|sync portfolios|latency/)
  assert.match(renderNotes([{ hash: 'x', author: 'N', message: 'chore: deps' }]), /Maintenance release/)
})

test('CRLF line endings, a byte-order mark and leading blank lines change nothing', () => {
  assert.equal(lint('﻿feat: add dark mode\r\n\r\nbody\r\n'), null)
  assert.equal(lint('fix: a\r\n'), null)
  assert.equal(parse('﻿fix(ui): keep the tab\r\n').subject, 'keep the tab')
  assert.equal(parse('refactor: move\r\n\r\nBREAKING CHANGE: paths changed\r\n').breaking, true)
  assert.equal(parse('feat: a\r\rb').subject, 'a')
  assert.match(lint('﻿Added a thing\r\n'), /expected/)
  // git drops leading blank lines too.
  assert.equal(lint('\n\nfeat: a'), null)
  assert.equal(lint('\r\n  \nfix: b\n'), null)
  assert.equal(parse('\n\nfix(ui): b').scope, 'ui')
  assert.match(lint('\n\n'), /empty/)
})

test('the hook reads the message git will store, not the raw file', () => {
  assert.equal(messageFromFile('feat: a\n# Please enter the commit message\n'), 'feat: a\n')
  assert.equal(messageFromFile('﻿feat: a\r\n\r\n# comment\r\n'), 'feat: a\n\n')
  assert.equal(messageFromFile('\n\nfix: b\n'), 'fix: b\n')
  // git commit -v: the diff below the scissors line is not part of the message.
  const verbose = 'fix: b\n# ------------------------ >8 ------------------------\n# Do not modify or remove the line above.\ndiff --git a/x b/x\n+Added a line\n'
  assert.equal(lint(messageFromFile(verbose)), null)
  assert.doesNotMatch(messageFromFile(verbose), /diff/)
  // core.commentChar
  assert.equal(messageFromFile('feat: a\n; note\n#notacomment', ';'), 'feat: a\n#notacomment')
})

test('release tags are exactly vX.Y.Z', () => {
  for (const tag of ['v0.1.0', 'v1.10.0', 'v12.0.3']) assert.ok(RELEASE_TAG.test(tag), tag)
  for (const tag of ['1.2.3', 'v1.2', 'v1.2.3-beta.1', 'v01.2.3', 'v1.2.3$(id)', 'v1.2.3;rm', 'v1.2.3\n', 'v1.2.3 ']) {
    assert.ok(!RELEASE_TAG.test(tag), JSON.stringify(tag))
  }
})

test('the release train plans a release only for user-facing work', () => {
  const c = (message, author = 'N') => ({ author, message })
  assert.deepEqual(planRelease({ current: '1.1.0', commits: [] }), { release: false, reason: 'no commits' })
  const chores = planRelease({ current: '1.1.0', commits: [c('docs: a'), c('chore: b'), c('test: c'), c('chore(release): v1.1.0', 'github-actions[bot]')] })
  assert.equal(chores.release, false)
  assert.match(chores.reason, /4 commits, none user-facing/)
  assert.deepEqual(planRelease({ current: '1.1.0', commits: [c('docs: a'), c('fix: b')] }), { release: true, reason: '1 user-facing of 2 commits', bump: 'patch', version: '1.1.1' })
  assert.equal(planRelease({ current: '1.1.0', commits: [c('perf: a')] }).version, '1.1.1')
  assert.equal(planRelease({ current: '1.1.0', commits: [c('security: a')] }).version, '1.1.1')
  assert.equal(planRelease({ current: '1.1.0', commits: [c('fix: a'), c('feat(ui): b')] }).version, '1.2.0')
  assert.equal(planRelease({ current: '1.1.0', commits: [c('refactor!: drop the old API')] }).version, '2.0.0')
  assert.equal(planRelease({ current: '0.4.2', commits: [c('feat: a')] }).version, '0.5.0')
  assert.equal(planRelease({ current: '1.1.0', commits: [c('feat: a', 'dependabot[bot]')] }).release, false)
  // An explicit bump releases any commits, user-facing or not.
  assert.deepEqual(planRelease({ current: '1.1.0', commits: [c('docs: a')], bump: 'minor' }), { release: true, reason: 'minor requested, 1 commit', bump: 'minor', version: '1.2.0' })
  assert.equal(planRelease({ current: '1.1.0', commits: [], bump: 'major' }).release, false)
  assert.throws(() => planRelease({ current: '1.1.0', commits: [c('fix: a')], bump: 'huge' }), /unknown bump/)
})

test('a pull request title is checked as typed, since a squash merge commits it to main', async () => {
  const { attempt, tmp } = await import('./helpers.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tmp('title')
  const check = (title, ...more) => {
    writeFileSync(join(dir, 'title'), `${title}\n`)
    return attempt(dir, 'node', [new URL('../template/scripts/release-kit/commit-msg.mjs', import.meta.url).pathname, '--title', join(dir, 'title'), ...more])
  }
  assert.equal(check('feat: add dark mode (#12)').status, 0)
  const bad = check('Add dark mode')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Pull request title check failed \(a squash merge makes the title the commit message on main/)
  // A leading "#" is part of a title, not a comment to strip.
  assert.match(check('#12 fix the menu').stderr, /"#12 fix the menu": expected/)
  // A long title passes with a warning. The squash merge appends " (#76)": a
  // 97-character title makes a 103-character header (n8builds-web #60, traybay #47).
  const long = `feat: ${'x'.repeat(91)}`
  assert.equal(check(long).stderr, '')
  const warned = check(long, '--pr', '76')
  assert.equal(warned.status, 0)
  assert.match(warned.stderr, /warning: the title .*header is 103 characters; 100 or fewer reads better \(counting the " \(#76\)" a squash merge adds\)/)
  assert.equal(check(`feat: ${'x'.repeat(88)}`, '--pr', '76').stderr, '')
  assert.equal(check(`feat: ${'x'.repeat(88)} (#76)`, '--pr', '76').stderr, '', 'a title that already ends with it gets nothing added')
  // Long doesn't excuse a wrong type: "Remove Relink from n8builds.dev" fails at any length.
  const both = check(`Remove Relink ${'x'.repeat(100)}`, '--pr', '76')
  assert.equal(both.status, 1)
  assert.match(both.stderr, /expected "type\(scope\): subject"/)
})

test('in CI a long commit is an annotation on a green run, and a bad type in the same range still fails it', async () => {
  const { KIT, attempt, commit, makeRepo, run, tmp } = await import('./helpers.mjs')
  const { join } = await import('node:path')
  const repo = makeRepo(tmp('range'))
  const base = run(repo, 'git', ['rev-parse', 'HEAD']).trim()
  const check = () => attempt(repo, 'node', [join(KIT, 'template/scripts/release-kit/commit-msg.mjs'), '--range', `${base}..HEAD`], { GITHUB_ACTIONS: 'true' })
  commit(repo, `fix: 100% ${'x'.repeat(120)}`)
  const long = check()
  assert.equal(long.status, 0, long.stderr)
  assert.match(long.stdout, /^::warning title=Long commit header::[0-9a-f]{7} "fix: 100%25 x+": header is 130 characters/m)
  commit(repo, 'Added a thing')
  const bad = check()
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Commit message check failed[\s\S]*"Added a thing": expected/)
  assert.doesNotMatch(bad.stderr.split('check failed')[1], /xxx/, 'the long one is not among the failures')
})
