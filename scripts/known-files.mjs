#!/usr/bin/env node
// Adds the current version of each file apply may delete to
// template/scripts/release-kit/known-files.json, so a later apply can tell it
// is the kit's and unchanged. Run it after editing a file in reusable/ or
// template/RELEASING.md; test/levels.test.mjs fails until then.
//
//   node scripts/known-files.mjs [<tag> ...]
//       With tags, also adds the versions those releases shipped.
//
// It only ever adds: a repo may hold a file from any release.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashOf } from '../template/scripts/release-kit/known-files.mjs'

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FILE = join(KIT, 'template/scripts/release-kit/known-files.json')
const files = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')).files : {}
const add = (name, text) => {
  const hash = hashOf(text)
  files[name] ??= []
  if (!files[name].includes(hash)) files[name].push(hash)
}
const git = (...args) => execFileSync('git', ['-C', KIT, ...args], { encoding: 'utf8' })

for (const tag of process.argv.slice(2)) {
  const listed = git('ls-tree', '-r', '--name-only', tag, '--', 'reusable', 'template/RELEASING.md').split('\n').filter(Boolean)
  for (const path of listed) add(path.split('/').at(-1), git('show', `${tag}:${path}`))
}
for (const name of readdirSync(join(KIT, 'reusable'))) add(name, readFileSync(join(KIT, 'reusable', name), 'utf8'))
add('RELEASING.md', readFileSync(join(KIT, 'template/RELEASING.md'), 'utf8'))

const sorted = Object.fromEntries(Object.keys(files).sort().map((name) => [name, files[name]]))
writeFileSync(FILE, `${JSON.stringify({ files: sorted }, null, 2)}\n`)
console.log(Object.entries(sorted).map(([name, hashes]) => `${name}: ${hashes.length}`).join('\n'))
