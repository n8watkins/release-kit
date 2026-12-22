# HANDOFF - release-kit

## Current state (2026-12-21): start here

### What this is

The owner's release tooling: Conventional Commits drive the version, the tag, `CHANGELOG.md` and the GitHub Release notes.
Repos use it as a dev dependency, `github:n8watkins/release-kit#vX.Y.Z`, plus short callers of the workflows here at the same tag (the required check is named "check / check").
The rules are in [STANDARD.md](../STANDARD.md), the commands in the [README](../README.md), how updates reach a repo in [UPGRADES.md](UPGRADES.md), and the repos that use it in [adopters.json](../adopters.json).

### Features are frozen

v3.0.0 shrank the kit after an audit, and it gets fixes and upkeep only from here ([ROADMAP.md](ROADMAP.md#the-freeze)).
It removed the release train, the rollout bot, and the reusable and vendored install modes; it added the light level and the check before a tag is pushed.
Don't bring any of them back, or add an option, without the owner's word.

### Things to know before changing it

- **Old callers pin old tags, and Dependabot moves the pin before anyone runs apply.**
  So a workflow, an input or a secret an older caller names must stay in `.github/workflows/`: GitHub refuses to start a caller that passes something the called workflow doesn't declare.
  `release-train.yml` is a stub for that reason; it can go once no adopter has a `release-train.yml`.
- **`direct-push.yml` is also called by repos that don't install the kit**, only the alarm, so it must stay callable on its own.
- **apply may delete only what the kit wrote.**
  `template/scripts/release-kit/known-files.json` holds a hash of every version of every file it has written; `node scripts/known-files.mjs` adds the current ones, and entries are never removed.
- **The release gate runs on GitHub for a reason.**
  Ten tags in five repos had no release because the releasing PC wasn't the runner: another npm version, a system library, a path that existed on one PC.
  A clean clone on the PC is only the fallback.
- **A required check that never reports blocks a pull request forever**, so no workflow-level `paths` filter on anything required ([CI_LANES.md](CI_LANES.md)).
- **Dependabot:** an entry in a multi-ecosystem group updates only what its `patterns` name; security updates take the first npm entry's settings, so an `allow` list there blocks them; `cooldown.semver-*-days` is rejected for github-actions, by Dependabot only, not by the schema.

### Open problems

1. **A stale `core.hooksPath` silently skips the kit's hooks.**
   apply keeps a repo's own hook manager when `core.hooksPath` is set; when it points at a folder that doesn't exist, no hook is installed.
   It should check that the path exists.

### Next

1. The owner releases v3.0.0.
2. Each adopter gets one pull request that updates the kit and runs apply with its level; `adopters.json` gets the levels at the same time.
