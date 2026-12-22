// The docs say what the code does: key claims are read from the code (or from
// what apply actually writes) and looked up in the docs, so a change to one
// without the other fails here instead of going quietly stale.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { KIT, makeRepo, run, tmp } from './helpers.mjs'
import { TYPES } from '../template/scripts/release-kit/conventional.mjs'
import { LEVELS } from '../template/scripts/release-kit/settings.mjs'

const read = (path) => readFileSync(join(KIT, path), 'utf8')
const DOCS = ['README.md', 'STANDARD.md', 'RELEASING.md', 'template/RELEASING.md', 'AGENTS.md', 'template/AGENTS.release.md', 'template/AGENTS.light.md', ...readdirSync(join(KIT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)]
/** The text of the README section under `heading`, up to the next heading of the same level or higher. */
const section = (doc, heading) => {
  const at = doc.indexOf(`\n${heading}\n`)
  assert.notEqual(at, -1, `no "${heading}" section`)
  const level = heading.match(/^#+/)[0].length
  const next = doc.slice(at + heading.length + 2).search(new RegExp(`^#{1,${level}} `, 'm'))
  return doc.slice(at, next === -1 ? undefined : at + heading.length + 2 + next)
}

test('the docs name the level apply defaults to, and both levels', () => {
  const repo = makeRepo(tmp('docs-default'))
  run(KIT, 'node', ['apply.mjs', repo])
  assert.equal(JSON.parse(readFileSync(join(repo, '.release.json'), 'utf8')).level, 'release')
  assert.match(section(read('README.md'), '### Levels'), /^\| \| `release` \(the default\) \| `light` \|$/m)
  for (const level of LEVELS) assert.match(section(read('STANDARD.md'), '## Levels'), new RegExp(`^- \\*\\*${level}\\*\\*: `, 'm'), level)
})

test('no doc still describes what 3.0.0 retired as something to use', () => {
  // The upgrade notes, the design record and the dated review say what was; so may a line that says "retired".
  for (const doc of DOCS.filter((d) => !/UPGRADES|ROADMAP|HANDOFF|REVIEW_/.test(d))) {
    for (const [i, text] of read(doc).split('\n').entries()) {
      if (/retired/.test(text)) continue
      assert.doesNotMatch(text, /release train|the train\b|--train|vendored|reusable mode|package mode|rollout bot|--plan\b|--rotate-key/i, `${doc}:${i + 1}`)
    }
  }
  for (const doc of ['README.md', 'STANDARD.md', 'docs/ROADMAP.md']) assert.match(read(doc), /frozen since v3\.0\.0/, doc)
})

test('the README lists every workflow the kit writes', () => {
  const written = readdirSync(join(KIT, 'reusable'))
  const adds = section(read('README.md'), '## What apply adds')
  for (const name of written) assert.match(adds, new RegExp(`\`(\\.github/workflows/)?${name.replace('.', '\\.')}\``), `README "What apply adds" doesn't list ${name}`)
  // And nothing it doesn't write; dependabot.yml and auto-merge.yml come from apply itself.
  for (const [, name] of adds.matchAll(/`(?:\.github\/workflows\/)?([\w-]+\.yml)`/g)) {
    if (!['dependabot.yml', 'auto-merge.yml'].includes(name)) assert.ok(written.includes(name), `README lists ${name}, which the kit doesn't write`)
  }
})

test('every command of the release-kit CLI is in the README', () => {
  const bin = read('bin/release-kit.mjs')
  const usage = /release \| commit-msg \| [^`']+/.exec(bin)[0]
  const commands = usage.split('|').map((c) => c.trim().split(' ')[0])
  const readme = read('README.md')
  const line = /The `release-kit` command also runs ([^\n]+)/.exec(readme)?.[1] ?? ''
  for (const command of commands) {
    if (command === 'release' || command === 'commit-msg') continue
    assert.ok(line.includes(`\`${command}\``), `README's command list doesn't mention ${command}`)
  }
})

test('the agent instructions and RELEASING.md list exactly the commit types the check accepts', () => {
  const types = Object.keys(TYPES)
  const snippet = read('template/AGENTS.release.md')
  for (const text of [snippet, read('template/AGENTS.light.md')]) {
    const listed = /with type one of ([a-z, ]+)\./.exec(text)[1].split(', ')
    assert.deepEqual(listed.sort(), [...types].sort())
  }
  for (const doc of ['template/RELEASING.md', 'STANDARD.md']) {
    for (const type of types) assert.match(read(doc), new RegExp(`\`${type}\``), `${doc} doesn't mention ${type}`)
  }
  // This repo follows the kit: its own AGENTS.md block is the shipped one.
  assert.ok(read('AGENTS.md').includes(snippet.trim()), "AGENTS.md's release-kit block drifted from template/AGENTS.release.md")
})

test('every .release.json key the code reads is documented in the README', () => {
  const code = ['apply.mjs', ...readdirSync(join(KIT, 'template/scripts/release-kit')).map((f) => `template/scripts/release-kit/${f}`)].map(read).join('\n')
  const keys = new Set([...code.matchAll(/(?<![\w.-])config\??\.(\w+)/g)].map((m) => m[1]))
  const readme = read('README.md')
  for (const key of keys) assert.match(readme, new RegExp(`[\`"]${key}[\`"]`), `.release.json "${key}" is not in the README`)
  // The Node version the workflows fall back to.
  const fallback = /then node=(\d+); fi/.exec(read('.github/workflows/release.yml'))[1]
  assert.match(readme, new RegExp(`\`\\.node-version\`, else ${fallback}\\)`))
})

test('relative links in the docs point at files that exist', () => {
  for (const doc of DOCS) {
    for (const [, target] of read(doc).matchAll(/\]\(((?!https?:|#|mailto:)[^)#\s]+)(?:#[^)]*)?\)/g)) {
      assert.ok(existsSync(join(KIT, dirname(doc), target)), `${doc} links to ${target}, which doesn't exist`)
    }
  }
})

test('the docs use plain hyphens, never an em dash', () => {
  const files = [...DOCS, 'apply.mjs', 'bin/release-kit.mjs', ...['.github/workflows', 'reusable', 'template/scripts/release-kit'].flatMap((dir) => readdirSync(join(KIT, dir)).map((f) => `${dir}/${f}`))]
  for (const file of files) assert.ok(!read(file).includes('—'), `${file} has an em dash`)
})

test('the zizmor config in docs/ZIZMOR.md covers the caller pins and the auto-merge workflow apply writes', () => {
  const repo = makeRepo(tmp('docs-zizmor'))
  run(KIT, 'node', ['apply.mjs', repo])
  const doc = read('docs/ZIZMOR.md')
  const policy = /"([^"]+)\/\*": ref-pin/.exec(doc)?.[1]
  assert.ok(policy, 'no ref-pin policy')
  const dir = join(repo, '.github/workflows')
  const callers = readdirSync(dir).flatMap((file) => [...readFileSync(join(dir, file), 'utf8').matchAll(/uses: (\S+)@(\S+)/g)].map((m) => [file, m[1], m[2]]))
    .filter(([, action]) => !/^actions\//.test(action))
  assert.ok(callers.length >= 4)
  for (const [file, action, ref] of callers) {
    assert.ok(action.startsWith(`${policy}/`), `${file} calls ${action}, which the policy ${policy}/* doesn't cover`)
    assert.match(ref, /^v\d+\.\d+\.\d+$/, `${file} pins ${ref}`)
  }
  assert.ok(existsSync(join(dir, 'auto-merge.yml')))
  assert.match(readFileSync(join(dir, 'auto-merge.yml'), 'utf8'), /^ {2}workflow_run:/m)
  assert.match(doc, /dangerous-triggers:\n {4}ignore:\n(?: {6}#.*\n)* {6}- auto-merge\.yml\n/)
})
