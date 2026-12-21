# Upgrades

release-kit is a package each repo installs.
Dependabot moves the version, and you run one command when a release adds or changes files.
There is no bot of the kit's own: the rollout bot and its GitHub App were retired in v3.0.0 ([why](ROADMAP.md#8-the-rollout-bot)).

## What a kit release changes

A release can change two things in a repo that uses the kit:

- **The version.** The `release-kit` dev dependency in `package.json` and the `@vX.Y.Z` pins on the kit's reusable workflows.
- **The files apply writes.** A new workflow (`security.yml` in v2.1.0, `auto-merge.yml` in every repo since v2.5.0), a fix to one the kit wrote before, or a new line in `.npmrc`.

Dependabot can change a version, not add or rewrite a file.
So `release:check` and CI tell you when a release added or changed a file (steps 4 to 6 below).

## How an update reaches a repo

1. **Dependabot opens one pull request per kit release.**
   apply writes `.github/dependabot.yml` with a multi-ecosystem group named `release-kit`, so one pull request, `build(deps): ...`, moves the dev dependency and every workflow pin together, and the repo's CI tests it.
   The kit is excluded from Dependabot's 3-day cooldown, so the pull request shows up within a day of the release.
   A repo with its own `dependabot.yml` keeps it: apply leaves it alone and says what to add, and until then the kit arrives as separate npm and github-actions pull requests (or not at all, if that file doesn't cover them).
   The same file keeps the repo's other dependencies current; see [Everything else Dependabot updates](#everything-else-dependabot-updates).
2. **`auto-merge.yml` merges it.**
   apply writes this workflow in every repo, and it merges a patch or minor kit update once the required checks pass, or once every check passes in a repo that can't require checks (merge when green).
   Dependabot's kit update first waits 3 days after it opens, so a bad kit release can be pulled before it lands everywhere.
   A major update or a downgrade waits for you.
   The policy is in [AUTO_MERGE.md](AUTO_MERGE.md).
3. **When the release adds or changes files, you run apply.**
   After the Dependabot update lands, in each repo:

   ```bash
   npx release-kit apply .
   git diff
   ```

   `npx release-kit` runs the installed kit, which is now the new version, so apply writes what that version ships.
   It also moves the version tag in the repo's own workflows that call one of the kit's (a `ci.yml` calling `changes.yml`, say), as Dependabot's kit update does; a pin to a commit SHA stays.
   Commit the result through a pull request.
4. **`npm run release:check` warns when a repo is behind.**
   In package mode it starts with `release-kit check`, which warns (and never fails) when:
   - the installed kit is older than the newest release tag;
   - a workflow pins a different kit version than the one installed;
   - the files differ from what apply writes at the installed version: "release-kit vX.Y.Z adds or changes N files; run npx release-kit apply .", with each file;
   - a file is missing a fix the kit knows about (a `release.yml` without the fork guard, a `dependabot.yml` without the cooldown exclusion, or one that allows only the kit and so blocks security updates);
   - and a few repo settings, like visibility and branch protection.

   So once Dependabot's update has landed, it tells you when that release added or changed a file.
   Files apply deliberately leaves alone never count: a workflow of the repo's own with a kit file's name (a custom `release.yml`), a `dependabot.yml` of its own, and hooks that another hook manager or the repo's own `core.hooksPath` runs.
5. **`npx release-kit apply --check .` is the same comparison as a command.**
   It writes nothing, prints each file apply would add, change or remove, and exits 1 when any differs and 0 when the repo is current (`--json` prints it as JSON).
   Use it as a hard gate in a repo that wants one.
6. **CI shows it on the update pull request.**
   In a repo with [CI lanes](CI_LANES.md), a kit-only pull request runs `release-kit verify`, which warns about the same files with an annotation and a line in the job summary, "release-kit files are behind".
   It is a warning, not a failure, on purpose: Dependabot's pull request moves only the version and must still merge, and a failing check would also stop the merge-when-green fallback, which waits for every check.
   Running apply and committing the result clears it.

### Everything else Dependabot updates

The `dependabot.yml` apply writes has two entries per ecosystem (npm and github-actions), both for the repo root.
The first covers only the kit, in the `release-kit` group above.
The second covers every other dependency:

- **Version updates, weekly, in two pull requests per ecosystem.**
  `npm-minor-patch` and `actions-minor-patch` hold the patch and minor updates, which `auto-merge.yml` merges once CI passes, unless one of them is a minor update of a dependency below 1.0.0 or an update of a held package (`next`, `wrangler`, ...): then the pull request waits for you with the `needs-review: 0.x minor` or `needs-review: held dependency` label ([AUTO_MERGE.md](AUTO_MERGE.md#the-policy)).
  A group with a minor update in it first waits until it has been open 3 days ([AUTO_MERGE.md](AUTO_MERGE.md#the-wait)), and an actions group merges only when every action it changes is pinned to a commit SHA.
  `npm-major` and `actions-major` hold the major updates, which wait for you.
  Dependabot proposes each dependency's newest version, so a dependency with a new major is in the major pull request only, not also in the minor one at its newest minor.
  Their commits read `build(deps): ...` (`build(deps-dev): ...` for a dev dependency), like the kit's.
- **A cooldown:** a new release is proposed after 3 days, and a new npm major after 7 (Dependabot has no per-level cooldown for GitHub Actions), so a broken or malicious release has time to be pulled first.
- **Security updates as soon as an alert appears**, one pull request per vulnerable dependency, direct or transitive, with no cooldown.
  `auto-merge.yml` merges a patch one, and a minor one after the 3-day wait; a major one, a minor one below 1.0.0, or one of a held package waits for you.

This matters for transitive vulnerabilities too.
When a fix needs a new major of a transitive dependency (minimatch 11, say), Dependabot's security update can't force it, and the fix arrives only once the direct dependency that pulls it in releases a version that accepts it.
The weekly version updates bring that release in, tested by CI like any other.

The kit's files from 2.0.0 to 2.7.0 listed only the kit under `allow`.
Dependabot applies `allow` to security updates too, so in those repos every security update failed with "all versions were ignored", and no other dependency got a version update.
`npm run release:check` says so; rerun `npx release-kit apply .` to get the current file.
A repo's own `dependabot.yml` with an `allow` list has the same problem, and apply says so.

### Major updates the kit ignores

The weekly npm entry also ignores the major updates of `typescript`, until the owner says otherwise:

```yaml
    ignore:
      - dependency-name: release-kit
      - dependency-name: typescript
        update-types: ["version-update:semver-major"]
```

Every released `typescript-eslint` (8.74.0 and its canary 8.74.1-alpha.4 included) peer-requires `typescript >=4.8.4 <6.1.0`, and lint stops with "typescript-eslint does not support TS 7.0".
So the TypeScript 7 pull request Dependabot kept opening every week could never be merged.
Minor and patch updates of TypeScript 5.x and 6.x still arrive.

- **Security updates:** GitHub's options reference marks `ignore` as applying to security updates as well, and says nothing that exempts `update-types`.
  So expect that a security update of `typescript` that needs a new major is not opened either (the `allow` documentation says its own `update-types` affects only version updates, which is a different option).
  The note about `allow` lists above stays true: the kit adds no allow list.
- **The default list:** `DEFAULT_IGNORE_MAJORS` in [`template/scripts/release-kit/dependabot.mjs`](../template/scripts/release-kit/dependabot.mjs).
  To start proposing TypeScript majors again in every repo, delete its `'typescript'` line there, release the kit, and let `npx release-kit apply .` rewrite each repo's `dependabot.yml`.
- **Per repo**, in `.release.json`:

  ```json
  "dependabot": { "ignoreMajors": ["@acme/sdk"], "allowMajors": ["typescript"] }
  ```

  `ignoreMajors` adds packages (exact names) to the kit's list, and `allowMajors` lifts an entry of the kit's list for this repo.
  Rerun `npx release-kit apply .` afterwards.
  A value that can't be used keeps the default, and apply names it.
- **A repo's own `dependabot.yml`:** apply leaves it alone and lists the ignore to add to its npm entry.
- **`npm run release:check`** warns when the kit's `dependabot.yml` lacks an ignore the settings call for: rerun `npx release-kit apply .`.
