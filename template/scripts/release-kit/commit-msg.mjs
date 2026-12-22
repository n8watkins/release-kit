#!/usr/bin/env node
// Checks commit messages against Conventional Commits. A wrong type or format
// fails; a header over 100 characters only warns (an annotation in CI).
//
//   node scripts/release-kit/commit-msg.mjs <file>          (the commit-msg hook)
//   node scripts/release-kit/commit-msg.mjs --range a..b    (CI: every commit in a range)
//   node scripts/release-kit/commit-msg.mjs --title <file> [--pr <number>]
//       (CI: a pull request title, which a squash merge makes the commit on
//       main; with --pr, as GitHub commits it, with " (#number)" appended)
import { readFileSync } from 'node:fs'
import { lengthWarning, lint } from './conventional.mjs'
import { checkArgs } from './cli.mjs'
import { commitsBetween, git, isBot, isMain } from './git.mjs'

/**
 * The message git will store, from the file the hook gets: git strips comment
 * lines and everything below the `git commit -v` scissors line only after the
 * hook runs.
 */
export function messageFromFile(raw, commentChar = '#') {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const scissors = lines.findIndex((line) => line === `${commentChar} ------------------------ >8 ------------------------`)
  return (scissors === -1 ? lines : lines.slice(0, scissors))
    .filter((line) => !line.startsWith(commentChar))
    .join('\n')
    .replace(/^\s*\n/, '')
}

function commentChar() {
  try {
    const value = git('config', 'core.commentChar')
    // "auto" picks a character git doesn't tell the hook about; '#' is its first choice.
    return value && value !== 'auto' ? value : '#'
  } catch {
    return '#'
  }
}

/** Prints a warning, as an annotation on the run in GitHub Actions. Never fails the check. */
function warn(text) {
  console.error(`release-kit: warning: ${text}`)
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning title=Long commit header::${text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`)
}

if (isMain(import.meta.url)) {
  checkArgs(process.argv.slice(2), { name: 'commit-msg', url: import.meta.url, values: ['range', 'title', 'pr'], positionals: 1 })
  const rangeAt = process.argv.indexOf('--range')
  const titleAt = process.argv.indexOf('--title')
  const failures = []

  if (titleAt !== -1) {
    // The title as typed: no comment stripping, a title can start with "#".
    const title = readFileSync(process.argv[titleAt + 1], 'utf8').replace(/\r?\n$/, '')
    // GitHub's squash merge appends " (#12)" unless the title ends with it, so
    // the length counts the header main gets.
    const pr = process.argv.includes('--pr') ? process.argv[process.argv.indexOf('--pr') + 1] : undefined
    const merged = /^\d+$/.test(pr ?? '') && !title.trimEnd().endsWith(`(#${pr})`) ? `${title} (#${pr})` : title
    const problem = title.includes('\n') ? 'a title is one line' : lint(merged)
    if (problem) {
      console.error(`Pull request title check failed (a squash merge makes the title the commit message on main; see RELEASING.md):\n  - "${title}": ${problem}`)
      process.exit(1)
    }
    const long = lengthWarning(merged)
    if (long) warn(`the title "${title}": ${long}${merged !== title ? ` (counting the " (#${pr})" a squash merge adds)` : ''}`)
  } else if (rangeAt !== -1) {
    const [from, to] = (process.argv[rangeAt + 1] ?? '').split('..')
    for (const commit of commitsBetween(from || null, to || 'HEAD')) {
      if (isBot(commit.author)) continue
      const named = `${commit.hash.slice(0, 7)} "${commit.message.split('\n')[0]}"`
      const problem = lint(commit.message)
      if (problem) failures.push(`${named}: ${problem}`)
      const long = !problem && lengthWarning(commit.message)
      if (long) warn(`${named}: ${long}`)
    }
  } else if (process.argv[2]) {
    const message = messageFromFile(readFileSync(process.argv[2], 'utf8'), commentChar())
    const problem = lint(message)
    if (problem) failures.push(problem)
    const long = !problem && lengthWarning(message)
    if (long) warn(long)
  }

  if (failures.length) {
    console.error('Commit message check failed (see RELEASING.md):')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
}
