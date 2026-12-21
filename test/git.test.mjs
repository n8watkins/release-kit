// End to end: the git edge cases, against throwaway repos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SCRIPTS, adopt, attempt, commit, makeRepo, run, tmp } from './helpers.mjs'

const applied = (options) => {
  const repo = makeRepo(tmp('git'), options)
  adopt(repo)
  run(repo, 'git', ['add', '-A'])
  run(repo, 'git', ['commit', '-q', '-m', 'chore: adopt release-kit'])
  return repo
}

test('the previous release is the highest vX.Y.Z on the branch, whatever else is tagged', () => {
  const repo = applied({ version: '2.0.0' })
  run(repo, 'git', ['tag', 'v1.9.0', 'HEAD~1'])
  commit(repo, 'feat: a')
  run(repo, 'git', ['tag', '-a', 'v2.0.0', '-m', 'v2.0.0', 'HEAD~1'])
  run(repo, 'git', ['tag', 'v1.0.0']) // a stray old tag on the newest commit: git describe would pick it
  run(repo, 'git', ['tag', 'v3.0.0-beta.1'])
  run(repo, 'git', ['tag', 'vnext'])
  run(repo, 'git', ['switch', '-q', '-c', 'side'])
  commit(repo, 'feat: elsewhere')
  run(repo, 'git', ['tag', 'v9.0.0'])
  run(repo, 'git', ['switch', '-q', 'main'])
  const dry = run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run'])
  assert.match(dry, /2\.0\.0 -> 2\.1\.0 \(minor\), 1 commit since v2\.0\.0/)
  assert.equal(run(repo, 'node', [`${SCRIPTS}/notes.mjs`]), '### New\n\n- A\n')
})

test('a long history without a tag (more than 1 MB of git log) still lists every commit', () => {
  const repo = makeRepo(tmp('long'))
  // 3000 commits with 500-byte bodies, written in one go with git fast-import.
  const body = 'x'.repeat(500)
  let stream = ''
  for (let i = 1; i <= 3000; i++) {
    const message = `${i % 3 ? 'docs' : 'fix'}: change ${i}\n\n${body}\n`
    stream += `commit refs/heads/main\ncommitter T <t@t> ${1700000000 + i} +0000\ndata ${Buffer.byteLength(message)}\n${message}${i === 1 ? 'from refs/heads/main^0\n' : ''}M 644 inline n.txt\ndata ${String(i).length}\n${i}\n`
  }
  const proc = attempt(repo, 'git', ['fast-import', '--quiet'], {}, stream)
  assert.equal(proc.status, 0)
  adopt(repo)
  run(repo, 'git', ['add', '-A'])
  run(repo, 'git', ['commit', '-q', '-m', 'chore: adopt release-kit'])
  const dry = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run'])
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stderr, /no release tag yet/)
  assert.match(dry.stdout, /1\.0\.0 -> 1\.0\.1 \(patch\), 3002 commits since the start/)
  assert.equal(dry.stdout.match(/^- Change \d+$/gm).length, 1000)
  assert.equal(attempt(repo, 'node', [`${SCRIPTS}/commit-msg.mjs`, '--range', '..HEAD']).status, 0)
})

test('tag names and refs are checked before git or the shell sees them', () => {
  const repo = applied()
  for (const tag of ['v1.0.0$(touch pwned)', 'v1.0.0;id', '--help', 'v1.0.0-beta']) {
    const result = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--verify-tag', tag])
    assert.notEqual(result.status, 0, tag)
    assert.match(result.stderr, /is not a release tag/, tag)
  }
  const missing = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--verify-tag'])
  assert.match(missing.stderr, /is not a release tag/)
  // A baseline ref that looks like an option is a ref, not an option.
  const option = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--baseline', '-p', '--yes'])
  assert.notEqual(option.status, 0)
  assert.match(option.stderr, /"-p" is not a commit/)
  // A version that isn't x.y.z never becomes a tag.
  const odd = makeRepo(tmp('odd'), { version: '1.0.0-rc.1' })
  adopt(odd)
  assert.match(attempt(odd, 'node', [`${SCRIPTS}/release.mjs`, '--baseline', '--yes']).stderr, /has version "1\.0\.0-rc\.1", not x\.y\.z/)
  assert.equal(run(odd, 'git', ['tag', '--list']), '')
})

test('the hook accepts CRLF and BOM messages, and git commit -v', () => {
  const repo = applied()
  writeFileSync(join(repo, 'x.txt'), 'x')
  run(repo, 'git', ['add', 'x.txt'])
  writeFileSync(join(repo, '.msg'), '﻿feat: written on Windows\r\n\r\nA body.\r\n')
  run(repo, 'git', ['commit', '-q', '-F', '.msg'])
  // An editor that leaves git commit -v's diff below the scissors line.
  writeFileSync(join(repo, 'y.txt'), 'Added a line')
  run(repo, 'git', ['add', 'y.txt'])
  const editor = join(repo, '.git', 'editor.sh')
  writeFileSync(editor, '#!/bin/sh\nprintf "fix: verbose commit\\n%s" "$(cat "$1")" > "$1.new" && mv "$1.new" "$1"\n', { mode: 0o755 })
  run(repo, 'git', ['commit', '-q', '-v'], { GIT_EDITOR: editor })
  // git keeps the BOM in the stored message; the notes don't show it.
  assert.match(run(repo, 'git', ['log', '-2', '--format=%s']), /^fix: verbose commit\n\uFEFF?feat: written on Windows\n$/)
  assert.equal(run(repo, 'node', [`${SCRIPTS}/notes.mjs`, '--from', 'HEAD~2']), '### New\n\n- Written on Windows\n\n### Fixed\n\n- Verbose commit\n')
  // A Windows line ending doesn't let a bad message through.
  writeFileSync(join(repo, 'z.txt'), 'z')
  run(repo, 'git', ['add', 'z.txt'])
  writeFileSync(join(repo, '.msg'), 'Added a thing\r\n')
  const rejected = attempt(repo, 'git', ['commit', '-q', '-F', '.msg'])
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /Commit message check failed/)
})

test('only a real baseline tag is skipped by the Release workflow', () => {
  const repo = applied({ version: '1.0.0' })
  run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--baseline', '--yes'])
  assert.equal(run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--tag-kind', 'v1.0.0']), 'baseline=true\n')
  // A release whose notes mention the phrase is still a release.
  commit(repo, 'fix: say "release-kit baseline: tagged when adopting" in the docs')
  commit(repo, 'docs: x\n\nrelease-kit baseline: tagged when adopting release-kit; no GitHub Release.')
  run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--yes'])
  assert.match(run(repo, 'git', ['tag', '-l', '--format=%(contents)', 'v1.0.1']), /release-kit baseline/)
  assert.equal(run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--tag-kind', 'v1.0.1']), 'baseline=false\n')
  assert.match(attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--tag-kind', 'v1;id']).stderr, /not a release tag/)
})

test('the changelog date is in .release.json timeZone', () => {
  for (const timeZone of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
    const repo = applied()
    writeFileSync(join(repo, '.release.json'), JSON.stringify({ versionFiles: [], timeZone }))
    run(repo, 'git', ['commit', '-q', '-am', 'chore: set the time zone'])
    commit(repo, 'fix: a')
    const expected = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    assert.match(run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run']), new RegExp(`## 1\\.0\\.1 - ${expected}\\n`), timeZone)
  }
  const bad = applied()
  writeFileSync(join(bad, '.release.json'), JSON.stringify({ versionFiles: [], timeZone: 'Mars/Olympus' }))
  run(bad, 'git', ['commit', '-q', '-am', 'chore: set the time zone'])
  assert.match(attempt(bad, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run']).stderr, /timeZone "Mars\/Olympus" is not a time zone/)
})

test('a 0.y.z repo releases a breaking change as a minor, and reaches 1.0.0 only with --stable or "stable"', () => {
  const repo = applied({ version: '0.13.0' })
  run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--baseline', '--yes'])
  commit(repo, 'feat!: settings live in one file now')
  const release = (...args) => attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, ...args, '--yes'])
  assert.match(release('--dry-run').stdout, /0\.13\.0 -> 0\.14\.0 \(minor\)/)
  // An explicit major, or a 1.x version, is refused: going stable is its own step.
  for (const kind of ['major', '1.0.0']) {
    assert.match(release(kind, '--dry-run').stderr, /0\.13\.0 is below 1\.0\.0.*--stable/, kind)
  }
  assert.match(release('--stable', '--dry-run').stdout, /0\.13\.0 -> 1\.0\.0 \(major\)/)
  assert.match(release('--stable', '1.0.0', '--dry-run').stdout, /-> 1\.0\.0/)
  // "stable": true in .release.json: releases follow plain SemVer.
  writeFileSync(join(repo, '.release.json'), JSON.stringify({ versionFiles: [], stable: true }))
  run(repo, 'git', ['commit', '-q', '-am', 'chore: declare 1.0'])
  assert.match(release('--dry-run').stdout, /0\.13\.0 -> 1\.0\.0 \(major\)/)
  writeFileSync(join(repo, '.release.json'), JSON.stringify({ versionFiles: [], stable: 'yes' }))
  assert.match(release('--dry-run').stderr, /"stable" must be true or false/)
  // --stable is for 0.y.z only.
  const one = applied({ version: '1.2.0' })
  commit(one, 'fix: a')
  assert.match(attempt(one, 'node', [`${SCRIPTS}/release.mjs`, '--stable', '--dry-run']).stderr, /already at 1\.2\.0/)
})

test('releases are cut from main or master, or the branches in .release.json', () => {
  const repo = applied()
  commit(repo, 'fix: a')
  run(repo, 'git', ['checkout', '-q', '-b', 'review/shipped'])
  assert.match(attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run']).stderr, /releases are cut from main or master, not "review\/shipped"/)
  writeFileSync(join(repo, '.release.json'), JSON.stringify({ versionFiles: [], branches: ['review/shipped'] }))
  run(repo, 'git', ['commit', '-q', '-am', 'chore: release from the review branch'])
  assert.match(run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run']), /## 1\.0\.1 - /)
  run(repo, 'git', ['checkout', '-q', 'main'])
  run(repo, 'git', ['merge', '-q', '--ff-only', 'review/shipped'])
  assert.match(attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--dry-run']).stderr, /releases are cut from review\/shipped, not "main"/)
  for (const branches of ['main', [], [''], [1]]) {
    writeFileSync(join(repo, '.release.json'), JSON.stringify({ versionFiles: [], branches }))
    assert.match(attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--verify-tag', 'v1.0.0']).stderr, /"branches" must be a list of branch names/, JSON.stringify(branches))
  }
})

test('--push checks origin and release:check first, and undoes the release if the push fails', () => {
  const root = tmp('push')
  run(root, 'git', ['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  const remote = join(root, 'remote.git')
  const repo = applied({ version: '1.0.0', scripts: { build: 'echo build' } })
  run(repo, 'git', ['remote', 'add', 'origin', remote])
  run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--baseline', '--yes'])
  run(repo, 'git', ['push', '-q', '--atomic', 'origin', 'main', 'v1.0.0'])
  const state = () => [run(repo, 'git', ['rev-parse', 'HEAD']).trim(), run(repo, 'git', ['tag', '--list']).trim(), JSON.parse(run(repo, 'git', ['show', 'HEAD:package.json'])).version]

  // Behind origin: stop before committing anything.
  const other = join(root, 'other')
  run(root, 'git', ['clone', '-q', remote, other])
  commit(other, 'fix: from elsewhere')
  run(other, 'git', ['push', '-q', 'origin', 'main'])
  commit(repo, 'fix: local')
  const before = state()
  const behind = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--push', '--yes'])
  assert.notEqual(behind.status, 0)
  assert.match(behind.stderr, /main is behind origin\/main; pull/)
  assert.deepEqual(state(), before)
  run(repo, 'git', ['pull', '-q', '--rebase', 'origin', 'main'])

  // A failing release:check: nothing is committed or tagged.
  const pkg = JSON.parse(run(repo, 'cat', ['package.json']))
  pkg.scripts['release:check'] = 'exit 3'
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg, null, 2))
  run(repo, 'git', ['commit', '-q', '-am', 'chore: a check that fails'])
  const red = state()
  const failing = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--push', '--yes'])
  assert.match(failing.stderr, /release:check failed; nothing was committed or tagged/)
  assert.deepEqual(state(), red)
  // --no-check skips only that quick look: the gate still runs the check, in a clean clone.
  run(repo, 'git', ['push', '-q', '--no-verify', 'origin', 'main'])
  const gated = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--push', '--no-check', '--yes'])
  assert.match(gated.stderr, /release:check failed in a clean clone of the release commit, after a clean npm ci, so the release commit and v1\.0\.1 were undone; nothing was tagged on GitHub/)
  assert.deepEqual(state(), red)
  assert.doesNotMatch(run(repo, 'git', ['ls-remote', remote]), /v1\.0\.1/)
  pkg.scripts['release:check'] = 'echo ok'
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  run(repo, 'git', ['commit', '-q', '-am', 'chore: a check that passes'])
  const green = state()

  // The remote rejects the push: the release commit and tag are undone.
  // (The local commits are on origin first, as if merged: the pre-push guard
  // would otherwise send the release through a pull request.)
  run(repo, 'git', ['push', '-q', '--no-verify', 'origin', 'main'])
  writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 })
  const rejected = attempt(repo, 'node', [`${SCRIPTS}/release.mjs`, '--push', '--no-check', '--yes'])
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /the push was rejected, so the release commit and v1\.0\.1 were undone/)
  assert.match(rejected.stderr, /protected branch/)
  assert.deepEqual(state(), green)
  assert.equal(run(repo, 'git', ['status', '--porcelain']), '')
  // And the rerun works once the remote accepts it.
  run(repo, 'rm', [join(remote, 'hooks', 'pre-receive')])
  assert.match(run(repo, 'node', [`${SCRIPTS}/release.mjs`, '--push', '--no-check', '--yes']), /pushed v1\.0\.1/)
})
