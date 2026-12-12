# Contributing to maxpool

Thanks for helping. Pull requests are welcome.

## License of your contribution

maxpool is MIT-licensed. By opening a pull request you agree that your
contribution is licensed under the same MIT license as the rest of the project
(see [LICENSE](LICENSE)), and that you have the right to contribute it.

## Set up the secret scan first

This repository is public and was once leaked a real API key through a test
fixture. Before your first commit:

```sh
brew install gitleaks              # or a release from github.com/gitleaks/gitleaks
git config core.hooksPath .githooks
```

- `.githooks/pre-commit` (and `pre-merge-commit`, for merges without
  conflicts) scans what you stage. `.githooks/pre-push` scans everything a push
  would publish: every new commit (including ones made with `--no-verify`), the
  changes a merge commit adds, commit and tag messages, and file names. Each
  refuses when it finds a key, and when gitleaks is not installed. The output
  is redacted, so the key is never printed.
- The rules are in `.gitleaks.toml`: gitleaks' defaults plus z.ai (GLM),
  Kimi Code and Moonshot keys. `test/gitleaks-rules.test.js` proves each rule
  on synthetic keys; CI runs it in the Secret scan workflow.
- Test fixtures use obvious fakes (see the `FAKE` fixtures in `test/`). Never
  paste a real key, even briefly.
- A false positive (for example a generated `<32 hex>.<16 hex>` hash pair,
  which has the z.ai key's shape): add its exact literal, anchored with
  `^...$`, to the allowlist in `.gitleaks.toml`. Never allowlist a path or a
  whole rule.
- A real key already in history: revoke it first, then add the finding's
  fingerprint (`commit:file:rule:line`, never the key) to `.gitleaksignore`.

## Before you open a pull request

- One topic per commit, with a message that says what changes for the user.
- Add or update tests for what you change. Run `npm test` with an isolated
  `HOME` so the suite never touches your real config, then `npx eslint src/ test/`.
- Leave the version and the CHANGELOG alone. They change at release time.
- Never add IP or residential proxies, fingerprint spoofing or traffic
  interception. See "Read this first" in the README: those PRs are closed.

## What happens after you open it

- The first time you contribute, GitHub waits for the maintainer to approve your
  test run. After that, tests run on every push to your branch.
- Pull requests run the tests on one Node version. The full Node matrix runs
  after merge.
- The maintainer may push small follow-up commits to your branch (when "Allow
  edits by maintainers" is ticked) to get it ready to merge. Your commits and
  authorship stay as they are.
- Changes under `.github/` (workflows, CI) get a closer review before their run
  is approved.

## Reporting a security problem

Please don't open a public issue. See [SECURITY.md](SECURITY.md).
