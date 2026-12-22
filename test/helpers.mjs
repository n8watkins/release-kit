// Throwaway repos for the end-to-end tests.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const KIT = new URL('..', import.meta.url).pathname
export const KIT_VERSION = JSON.parse(readFileSync(join(KIT, 'package.json'), 'utf8')).version

const identity = (name = 'T', email = 't@t') => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email })
// Keep the user's git config (hooks, signing, templates) out of the tests.
// Offline: apply and check ask gh nothing unless a test says so.
const ENV = { ...process.env, ...identity(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', RELEASE_KIT_OFFLINE: '1' }
delete ENV.GITHUB_OUTPUT
delete ENV.GITHUB_STEP_SUMMARY
delete ENV.GITHUB_REPOSITORY
delete ENV.GITHUB_SERVER_URL
// The tests run in GitHub Actions too, where the pre-push guard stands aside.
delete ENV.GITHUB_ACTIONS

export const run = (cwd, cmd, args, env = {}) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1024 ** 3, env: { ...ENV, ...env } })
export const attempt = (cwd, cmd, args, env = {}, input = undefined) => spawnSync(cmd, args, { cwd, input, encoding: 'utf8', maxBuffer: 1024 ** 3, env: { ...ENV, ...env } })
export const bot = identity('github-actions[bot]', '41898282+github-actions[bot]@users.noreply.github.com')

export const tmp = (name) => mkdtempSync(join(tmpdir(), `release-kit-${name}-`))

/** A git repo with a package.json at `version` and one "Initial commit". */
export function makeRepo(dir, { version = '1.0.0', scripts = { build: 'echo build' } } = {}) {
  mkdirSync(dir, { recursive: true })
  run(dir, 'git', ['init', '-q', '-b', 'main'])
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version, scripts }, null, 2))
  run(dir, 'git', ['add', '-A'])
  run(dir, 'git', ['commit', '-q', '-m', 'Initial commit'])
  return dir
}

/** The kit's scripts, run from this checkout the way node_modules/release-kit runs them. */
export const SCRIPTS = join(KIT, 'template/scripts/release-kit')

/**
 * Applies the kit and "installs" this checkout, without a network: the hooks
 * and npm run release find it in node_modules, and package.json has no
 * dependency left, so npm ci works offline in a clean clone too. (apply.test
 * runs the real install.) Returns what apply printed.
 */
export function adopt(dir, ...options) {
  const out = run(KIT, 'node', ['apply.mjs', dir, ...options])
  const path = join(dir, 'package.json')
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  delete pkg.devDependencies['release-kit']
  if (!Object.keys(pkg.devDependencies).length) delete pkg.devDependencies
  if (pkg.scripts['release:check']) pkg.scripts['release:check'] = pkg.scripts['release:check'].replace('release-kit check && ', '')
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
  if (!existsSync(join(dir, 'package-lock.json'))) {
    const { name, version } = pkg
    writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify({ name, version, lockfileVersion: 3, requires: true, packages: { '': { name, version } } }, null, 2)}\n`)
  }
  if (!existsSync(join(dir, 'node_modules/.bin'))) {
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
    symlinkSync(KIT, join(dir, 'node_modules/release-kit'))
    symlinkSync('../release-kit/bin/release-kit.mjs', join(dir, 'node_modules/.bin/release-kit'))
  }
  if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
  return out
}

let counter = 0
/** Commit a new file with `message`. */
export function commit(dir, message, env) {
  counter += 1
  writeFileSync(join(dir, `change-${counter}.txt`), String(counter))
  run(dir, 'git', ['add', '-A'], env)
  run(dir, 'git', ['commit', '-q', '-m', message], env)
}

/** key=value lines (as written to $GITHUB_OUTPUT) to an object. */
export const outputs = (text) => Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
