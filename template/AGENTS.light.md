<!-- release-kit -->
## Commits

- Write every commit message, and every pull request title, as a Conventional Commit: `type(scope): subject`, with type one of feat, fix, perf, security, refactor, docs, test, build, ci, chore, style, revert. A hook and a CI check reject anything else. Keep it to 100 characters or fewer; longer only warns.
- Use `feat` and `fix` only for changes a user would notice, and write those subjects for users: what they can now do or what works better, not the file, library or test you touched.
- This repo cuts no versioned releases, so don't bump versions, write a changelog or create `v*` tags.
- Land changes through pull requests: a pre-push hook blocks pushing straight to main and force pushes. Don't get around it with `--no-verify` or `RELEASE_KIT_ALLOW_DIRECT_PUSH=1` (that is for emergencies the owner asks for).
<!-- /release-kit -->
