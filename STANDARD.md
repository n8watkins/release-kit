# The n8 release standard

How every n8builds project names commits, numbers versions and publishes releases.
`apply.mjs` sets it up in a repo; `template/RELEASING.md` is the per-repo version of these rules.

## Why

- **One standard, many repos.** Seven build repos had four commit styles and one had releases. Readers (and the n8builds.dev build log) couldn't tell a shipped feature from a README edit.
- **Releases are the story.** A GitHub Release with notes is the clearest public record of progress: it feeds the build log, shows up on the repo page, and gives a visitor a reason to trust the project is alive.
- **Agents write most commits.** A rule only holds if a hook and CI enforce it, and if the agent instructions say it.

## Where it comes from

Scribe's release pipeline (`n8watkins/scribe`, `.github/workflows/release.yml`) was the reference.
What it does well, and the standard keeps:

1. A `v*` tag push is the only trigger, so a release is always a deliberate act.
2. Before anything ships, the tag must equal the version in every version file (Scribe checks package.json, tauri.conf.json and Cargo.toml).
3. The full checks (audit, lint, tests, build) run again on the tagged commit.
4. Shipped files get SHA-256 checksums, and after upload the release is downloaded and checked against them.
5. Least privilege: the workflow reads by default, and only the final publish job can write.
6. Third-party actions are pinned to commit SHAs, not moving tags.
7. A concurrency group stops two runs for the same tag racing.

What the standard changes:

- **Notes come from commits, not a hand-kept file.** Scribe's `CHANGELOG.md` stops at 0.6.0 while its releases reached 0.8.0, and its generated notes depend on pull requests. The other repos commit straight to main, so the kit generates notes from Conventional Commits and writes the same section to `CHANGELOG.md` at release time. The changelog can't drift.
- **Generic, not per-app.** Scribe's build steps (Rust, Vulkan, MSI installers, smoke installs) are Scribe's. The standard keeps the shape and moves the app-specific part behind two npm scripts: `release:check` and the optional `release:artifacts`. Scribe keeps its own workflow; it already meets the standard.
- **Enforced at commit time.** A `commit-msg` hook and a CI check, so the history is clean before release time, not cleaned up at it.
- **Baselines for adoption.** Repos with years of untagged history start from a baseline tag, so the first release lists only new work.
- **An optional release train.** A repo that deploys every merge still needs someone to remember to release. The train releases on a schedule, but only when there is something to tell a user about.

## The rules

### Commits

- Conventional Commits: `type(scope): subject`, header of 100 characters or fewer (a longer one is a warning, never a failure; a wrong type or format fails).
- Types: `feat`, `fix`, `perf`, `security` (these reach the release notes), and `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `style`, `revert`.
- `feat` and `fix` only for changes a user would notice. They are the public record.
- Subjects that reach the notes are written as patch notes, for users, not developers. A `Release-note:` body line rewords one for the notes, and `Release-note: skip` keeps one out.
- Breaking changes: `!` after the type, or a `BREAKING CHANGE:` footer.
- Merge commits, git's own `Revert "..."` messages, fixup and bot commits pass the check; bot commits never reach the notes, and git's revert messages don't either (write `revert: <subject>` for a revert users should hear about).
- `security` isn't in the Conventional Commits spec, but these repos already used it for hardening a user should hear about, so it has its own notes section and a patch bump.

### Versions

- SemVer, `vX.Y.Z` tags, the version in `package.json` (plus any `.release.json` `versionFiles`: JSON files such as an extension `manifest.json` or `tauri.conf.json`, `package-lock.json`, a `Cargo.toml` and its `Cargo.lock`, a `pyproject.toml` (its `[project]` version) and its `uv.lock`, and any other file as `{ "path", "pattern" }`, a regex whose one capture group is the version and that matches exactly once).
  `apply.mjs` finds them on the first run and warns when one disagrees with `package.json` or an entry is malformed.
- The bump comes from the commits unless forced: breaking means major, a feature means minor, otherwise patch.
- Before 1.0 (a `0.y.z` version) a breaking change bumps the minor version instead (0.13.0 to 0.14.0), a feature bumps minor and anything else patch.
  SemVer allows anything to change in `0.y.z`, and most of these projects live there for a long time, so one `feat!` must not declare them stable.
- 1.0.0 means ready for people who aren't the author, so it is never reached on its own: an explicit `major` bump or a `1.x` version from `0.y.z` is refused unless the release says `--stable` (`npm run release -- --stable` cuts 1.0.0), or `.release.json` says `"stable": true`, which turns plain SemVer on (the train then follows it too).

### Releases

- `npm run release -- --push` from a clean main that isn't behind origin: `release:check`, bump, changelog section, `chore(release): vX.Y.Z` commit, annotated tag, one atomic push of the branch and the tag. A rejected push undoes the commit and the tag.
- A release, and a baseline tag, write only after a yes: at a terminal the command shows the version and the notes and asks; with no terminal it stops unless `--yes` is passed (the release train passes it). `--dry-run` never asks.
- Changelog dates are in the repo's `.release.json` `timeZone` (the machine's zone if unset).
- The tag runs the Release workflow: version check, `npm run release:check`, optional artifacts with checksums, GitHub Release with the notes the release wrote into the tag (the same section as `CHANGELOG.md`), download-and-verify.
- The same release is written to `releases.json` as data (version, date, tag, structured notes with type, PR and breaking flags), in the release commit, and attached to the GitHub Release; the format is versioned by `schema/releases.v1.json`, so the build log reads it instead of scraping the notes.
- `--summary "<text>"` opens a release with a line in the releaser's words, and `.release.json` `notes` sets how the notes read (the default reads New, Fixed, Faster, Safer with no scopes; `"style": "classic"` keeps commit-type headings and scopes).
- Release branches and tags are protected by `npx release-kit protect`: the default branch (and the other release branches) takes changes only through pull requests whose CI checks pass, and a `vX.Y.Z` tag is never deleted or moved. Nobody bypasses the branch rules, so `npm run release -- --push` releases through a pull request there and tags the merged commit; only the release train's deploy key may push directly, after its checks pass.
- A fork never publishes: the Release and train jobs run only in the repo named in `.release.json` `repository`.
- A failed Release run is retried with "Re-run failed jobs" (or "Run workflow" with the tag as input); publishing is idempotent, so a release a failed run created is finished, not duplicated. A pushed tag is never moved or re-pushed.
- Release when something worth telling a user about has landed.
- The previous release is the highest `vX.Y.Z` tag on the branch's history. Other tags (`v2.0.0-beta`, `vnext`) are ignored, and a version tag that isn't on the branch (moved, or made elsewhere) stops the release.

### The release train (opt-in)

Repos that ship continuously (a website deploying every merge) turn it on with `apply.mjs --train`.

- It runs on a schedule (default Mondays 16:00 UTC, set per repo in `.release.json`) and from "Run workflow".
- It releases only when a `feat`, `fix`, `perf`, `security` or `revert:` commit, or a breaking change, has landed since the last tag, with the bump those commits call for. A quiet week releases nothing.
- From "Run workflow" a bump can be forced, and a dry run shows the plan and the notes.
- It runs `release:check` on the exact commit before tagging it, so a red main is never released.
- It never guesses: no release tag yet, a moved tag or a `package.json` that doesn't match the last tag stops it.
- GitHub doesn't start workflows from pushes made with a workflow's own token. So the train, as `github-actions[bot]`, pushes its release commit to a temporary branch, starts the workflows listed in `.release.json` `train.checks` there with `workflow_dispatch` (the one trigger that token may use) and waits for them, then pushes `main` and the tag together and makes sure the Release workflow runs on the tag. The full CI runs on exactly what is released.
- Branch protection doesn't count those `workflow_dispatch` checks, so a protected `main` gets a ruleset that one deploy key may bypass, and the train pushes with that key (`RELEASE_TRAIN_KEY`, set up by `npx release-kit protect`). The train still pushes only after `train.checks` pass. The key's secret lives in the `release-train` environment, which only runs on the default branch may use, never in the repository's secrets, which a workflow on any branch can read; protect and `release-kit check` name any other deploy key that can write, since the bypass covers it too.
- The train runs only on a schedule or by hand, so nothing it pushes starts it again. The commit check skips bot commits anyway.
- If main moves while it runs, or a check fails, nothing is released.

### Workflows

- Third-party actions pinned to commit SHAs; every workflow reads by default, and only the jobs that publish, push or start a workflow get `contents: write` or `actions: write`.
- Tag names, branch names and commit messages reach a shell only through environment variables, and a tag only after it is checked to be a plain `vX.Y.Z`.
- Three ways to carry them, chosen per repo and kept on upgrade (`.release.json` `workflows`):
  - **Package** (the default): the kit is a dev dependency pinned to a release tag, run from `node_modules`, and the repo's workflows are short callers of the kit's workflows at the same tag. Dependabot opens the update PRs when the kit releases.
  - **Reusable** (`apply.mjs --reusable`): the repo's workflows are short callers of `n8watkins/release-kit/.github/workflows/<file>.yml@vX.Y.Z`, and the scripts are copied into `scripts/release-kit/` for the local hook and `npm run release`. The steps and the scripts the workflows run come from the kit at that exact ref, so an upgrade is a one-line change per workflow. Pin a commit SHA instead of a tag with `--kit-ref <sha>`.
  - **Vendored** (`apply.mjs --vendored`): the full workflows and scripts are copied into the repo. Nothing outside the repo runs.
- The workflows use the Node version in `.release.json` `node`, else `.nvmrc` or `.node-version`, else 22.
- Protected branches (the default branch and the release branches) take changes only through pull requests, and release tags never move: rulesets enforce it where GitHub offers them, and everywhere a pre-push guard stops it locally and the Direct push alarm reports it afterwards (see [docs/PRIVATE_REPOS.md](docs/PRIVATE_REPOS.md)).
- A private repo skips work that costs runner minutes without protecting anything (`.release.json` `visibility`).

### What each repo provides

| Script | Required | What it does |
|---|---|---|
| `release:check` | yes | The repo's checks: whichever of lint, types, tests and build it has (`apply.mjs` composes it from them), or anything the repo prefers. |
| `release:artifacts` | no | Writes shippable files (an extension zip, an installer) into `release-artifacts/`. |

## Adopting it in a repo

See README.md.
In short: `node apply.mjs <repo>` (add `--train` for scheduled releases), `npm install`, commit, `npm run release -- --baseline`, push the tag.
Every repo installs the kit as a dev dependency pinned to a release tag (package mode), and its workflows call the kit's at the same tag.

## Changing the standard

Edit this kit, run its tests (`npm test`) and release it with `npm run release`.
Dependabot then opens one grouped update PR in every repo (the dev dependency and the workflow pins together), and each repo's CI tests the new kit before it is merged.
`npm run release:check` warns in any repo still behind the newest kit.
When a release changes what `apply.mjs` writes, re-run `npx release-kit apply .` in each repo once the update lands.
The kit's own `.github/workflows/` are the shipped workflows (the train without a schedule), because reusable-mode repos call them there; a test fails if they drift.
