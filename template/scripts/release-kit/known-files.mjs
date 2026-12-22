// Tells a file the kit wrote and nobody changed from one the repo made its own,
// so apply only ever deletes the first kind.
//
// known-files.json holds a hash of every version of the files apply may delete
// (the kit's workflow callers and RELEASING.md), from every release. A file is
// normalized before hashing: the parts apply fills in per repo (the kit's tag,
// the retired train's schedule, the branches, the fork guard, the settings) don't
// count as changes. Anything else does, a formatter's rewrite included: then
// the file stays, and a person decides.
//
// scripts/known-files.mjs in release-kit adds the current versions to it.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** The file as the kit ships it, with what apply fills in taken out again. */
export function normalized(text) {
  return text
    .replace(/\r\n?/g, '\n')
    // The pin: a tag, or a commit SHA with the version in a comment.
    .replace(/(uses: )(?:KIT_REPO|[\w.-]+\/release-kit)(\/\.github\/workflows\/[\w.-]+)@(?:KIT_REF|[\w./-]+)(?: # release-kit \S+)?/g, '$1KIT$2@REF')
    .replace(/- cron: "[^"\n]*" # release-kit: schedule/g, '- cron: SCHEDULE')
    .replace(/^( +)if: .* # release-kit: fork guard$/gm, '$1if: GUARD')
    // The push trigger's branches, in the callers that watch them.
    .replace(/^( {4}branches: )\[[^\]\n]*\]$/gm, '$1BRANCHES')
    .replace(/^( {6}[\w-]+: ).* # release-kit: (branches|security on pull requests|squash only)$/gm, '$1SETTING # $2')
    .trimEnd()
}

export const hashOf = (text) => createHash('sha256').update(normalized(text)).digest('hex').slice(0, 32)

const known = () => JSON.parse(readFileSync(new URL('./known-files.json', import.meta.url), 'utf8')).files

/**
 * True when `text` is `name` (release.yml, RELEASING.md, ...) as some version
 * of the kit wrote it, false when it isn't, null for a file the list doesn't cover.
 */
export function unchangedFromKit(name, text) {
  const hashes = known()[name]
  return hashes ? hashes.includes(hashOf(text)) : null
}
