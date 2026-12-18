# opendeck-plugin-ci

Shared scaffolding for the `opendeck-*` plugin repos (`-claude-usage`, `-focus-launcher`, `-power-profile`, `-synology`, `-utilities`, `-weather`): one canonical `build.mjs`, reusable `workflow_call` CI and release workflows, and `pi.css`. Each plugin keeps its own repo and its own releases (the Ansible role installs the latest published release of each); only the scaffolding is shared. Callers pin this repo by commit SHA.

| File | What it is |
| --- | --- |
| `build.mjs` | The packaging script. Byte-identical in every plugin repo, at the repo root. |
| `pi.css` | The property inspector stylesheet. Byte-identical at `assets/propertyInspector/pi.css` in every plugin that has a property inspector (power-profile has none). |
| `.github/workflows/ci.yml` | Reusable CI (`workflow_call`). |
| `.github/workflows/release.yml` | Reusable release: draft GitHub release with the bundle, `SHA256SUMS` and a build-provenance attestation. |
| `.github/workflows/mutation.yml` | Reusable mutation testing with cargo-mutants (`workflow_call`); see "Mutation testing". |
| `examples/<repo>/{ci,release,mutation}.yml` | The caller workflows for each plugin repo, ready to copy (replace `REPLACE_WITH_PLUGIN_CI_SHA`). |
| `examples/dependabot.yml` | The `dependabot.yml` for a plugin repo (cargo and github-actions, monthly, grouped). |
| `.github/workflows/check.yml` | This repo's own checks on push and PR: `scripts/lint.sh` (actionlint, shellcheck) and the `build.mjs` self test. |
| `.github/workflows/toolchain-check.yml` | Monthly (and `workflow_dispatch`): runs `scripts/toolchain-check.sh --issue`, which opens one issue here when Rust stable has moved past the `rust-toolchain` default. |
| `scripts/toolchain-check.sh` | Compares the `rust-toolchain` default (equal in `ci.yml`, `release.yml` and `mutation.yml`) with the latest stable; `--issue` opens or updates the issue with `gh`. |
| `scripts/check-drift.sh` | Compares every plugin repo with the canonical files, and each repo's release caller with its CI caller. |
| `scripts/compare-callers.mjs` | The release-vs-CI caller comparison `check-drift.sh` runs (dependency-free Node, with its own small YAML reader). |
| `scripts/lint.sh` | actionlint (workflows and the example callers) and shellcheck, with the tools on `PATH`. |
| `tests/build.test.mjs` | Self test of `build.mjs`'s consistency checks against fixture plugin repos (`node --test tests/*.test.mjs`). |
| `tests/compare-callers.test.mjs` | Tests of `compare-callers.mjs`, including that every example `release.yml` passes what its `ci.yml` passes. |
| `tests/check-drift.test.mjs` | End-to-end tests of `check-drift.sh`'s caller comparison against throwaway git repos. |

## Adopting it in a plugin repo

1. Copy `build.mjs` to the repo root and `pi.css` to `assets/propertyInspector/pi.css` (a plain copy; `scripts/check-drift.sh` is what keeps them honest).
2. Copy `examples/<repo>/ci.yml` and `release.yml` over `.github/workflows/`, and set the `@` to the plugin-ci commit you want (keep the `# vX.Y.Z` comment when it is a tagged release, so Dependabot can bump it).
3. In the same window, update the required checks so they are the new names (see below). The ruleset ("Protect main") is managed by terraform-provision's `github` root (`github/rulesets.tf`, required checks per repo in `github/inventory.auto.tfvars`), so this means a PR there, applied before or with the workflow change. Until the required checks are updated every PR, Dependabot's included, waits for checks that no longer exist.
4. Delete workflows the shared ones replace (power-profile's `advisories.yml`).

A private `opendeck-plugin-ci` can only be called by other repos of the same account if its Actions access allows it (Settings, Actions, General, "Access": "Accessible from repositories owned by the user"); making it public needs no setting. Reusable workflows from a public repo are callable by anyone.

## Job and check names

A job that calls a reusable workflow reports each called job as `<caller job> / <called job>`. The example callers name their job `ci` (CI) and `release` (Release), so the checks are:

| Check | Runs when | What it does |
| --- | --- | --- |
| `ci / test` | PRs, pushes | `cargo fmt --check`, `cargo clippy --all-targets --locked -D warnings`, tests (under `cargo-llvm-cov`), optional `clippy --target aarch64-apple-darwin`, property inspector tests, `test-extra` |
| `ci / bundle` | PRs, pushes | release build (thin LTO by default) of `bundle-target`, `node build.mjs --check-only`, `node build.mjs --zip <target>`, optional draft-notes check |
| `ci / msrv`, `ci / msrv-macos` | `msrv` set (`msrv-macos` for the second) | `cargo check --all-targets --locked` on the oldest supported Rust, on Ubuntu and macOS. Two jobs, not a matrix, so a matrix does not rename the check |
| `ci / aarch64` | `aarch64: true` | the aarch64 Linux cross build: `cargo check`, or (with `aarch64-check`) a release build started under qemu |
| `ci / macos` | `macos: true` (default) | native Apple Silicon: clippy, tests, PI tests, release build, `macos-check` (signature, arm64, start-up), `node build.mjs aarch64-apple-darwin` |
| `ci / audit` | `audit` set; the only job on a scheduled run | `cargo audit` or `cargo deny check <deny-checks>` |
| `ci / quality` | `quality: true` (default) | blocking eng-metrics-lab quality gate (quality-report 0.5.0): the job fails when duplication, dead code, complexity, cognitive complexity, CRAP or coverage get worse than the caller's `.quality-baseline.json`, and on pull requests also when one improved and the baseline was not lowered (the log prints the tightened JSON between `----- BEGIN .quality-baseline.json -----` and `----- END .quality-baseline.json -----`; commit it in the same PR). Callers need the `crap_threshold` and `crap_over_threshold` baseline keys to gate CRAP. A missing coverage fragment only nulls coverage |
| `ci / gate` | PRs, pushes (not scheduled runs) | fails when a job listed in `required-jobs` was skipped or did not succeed; see "Skipped is green" |

Scheduled runs (a caller `schedule:` trigger) run only `audit`. The release workflow reports `release / verify`, `release / build-linux`, `release / build-macos`, `release / package` and `release / publish`.

The caller job must grant `contents: read` and `packages: read` (the quality job reads a package), and the release caller job `contents: write`, `id-token: write`, `attestations: write`; the called jobs each request only what they need, and only `publish` writes.

Every action is pinned by commit SHA with a `# vX.Y.Z` comment that Dependabot can bump (`dtolnay/rust-toolchain` has only a moving `v1` tag, so that is the comment), and every job runs on `ubuntu-24.04` or the `macos-runner`. Tools are pinned by version, not by hash: `cargo-audit` and `cargo-llvm-cov` (inputs, installed from crates.io or `taiki-e/install-action`), `cargo-deny` (fixed by the SHA of `cargo-deny-action`, which has no version input), and the Rust toolchain (`toolchain-check.yml` opens an issue when stable moves past it; to bump it, set the three defaults and the input tables below, lint and test every plugin on the new version, then move each plugin's pin). `check.yml` downloads actionlint and shellcheck at a pinned version and verifies their sha256; bump those by hand.

## Skipped is green

GitHub counts a skipped required check as passing. Every job that an input can switch off (`bundle`, `msrv`, `msrv-macos`, `aarch64`, `macos`, `audit`, `quality`) is skipped when its input is unset, so a caller edit such as `aarch64: false` or a dropped `msrv:` would remove that protection without a red check. Two defences:

- Set `required-jobs` in the caller to the jobs its ruleset requires. `ci / gate` then fails if any of them was skipped or failed (an unknown name fails too). The examples set it. Requiring `ci / gate` in the ruleset as well makes the list itself the single place that has to be edited.
- The inputs that must stay set for each repo's required checks:

| Repo | Required checks | Inputs that must stay set |
| --- | --- | --- |
| claude-usage | `ci / test`, `ci / macos`, `ci / aarch64`, `ci / bundle` | `aarch64: true`, `macos` not `false`, `bundle` not `false` |
| focus-launcher | `ci / test`, `ci / msrv`, `ci / macos`, `ci / msrv-macos`, `ci / bundle` | `msrv` (equal to `rust-version`), `msrv-macos: true`, `macos` and `bundle` not `false` |
| power-profile | `ci / test`, `ci / bundle` | `bundle` not `false` |
| synology | `ci / test`, `ci / msrv`, `ci / aarch64`, `ci / macos`, `ci / msrv-macos`, `ci / bundle` | `msrv`, `msrv-macos: true`, `aarch64: true`, `macos` and `bundle` not `false` |
| utilities | `ci / test`, `ci / bundle`, `ci / macos` | `macos` and `bundle` not `false` |
| weather | `ci / test`, `ci / aarch64`, `ci / macos`, `ci / bundle` | `aarch64: true`, `macos` and `bundle` not `false` |

`ci / bundle` holds the release build, the `build.mjs` checks and the release-notes check that used to live inside `test`, so requiring only `ci / test` no longer protects those. Inside a job, the optional steps are gated the same way and are skipped silently when their input is empty: `macos-check`, `aarch64-check`, `pi-tests`, `release-notes-check`, `test-extra`, `macos-extra`. `audit` and `quality` are not required by any ruleset today.

## `ci.yml` inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `rust-toolchain` | `1.100.1` | toolchain for fmt, clippy, tests and builds |
| `rust-cache` | `true` | `Swatinem/rust-cache` in the CI jobs (never in the release) |
| `node-version`, `node-version-file` | `24`, empty | Node for `build.mjs` and PI tests; the file (e.g. `.nvmrc`) wins when set |
| `apt-packages` | empty | apt packages for the `test` job (`dbus-daemon`) |
| `coverage`, `cargo-llvm-cov-version` | `true`, `0.9.1` | run tests under `cargo-llvm-cov` and upload the lcov fragment |
| `clippy-darwin` | `false` | also clippy `aarch64-apple-darwin` from the Linux job |
| `pi-tests` | empty | glob for `node --test` (`tests/*.test.mjs`, `tests/pi/*.test.mjs`) |
| `test-extra` | empty | bash run in `test` after the tests (repo-specific checks) |
| `bundle`, `bundle-target` | `true`, `x86_64-unknown-linux-gnu` | the bundle job and its target |
| `bundle-lto` | `thin` | `CARGO_PROFILE_RELEASE_LTO` for PR release builds in `bundle` and `macos` (`off`, `thin`, or empty for the Cargo.toml profile) |
| `release-notes-check` | `false` | `node scripts/release-body.mjs > /dev/null` in `bundle` |
| `msrv`, `msrv-macos` | empty, `false` | MSRV toolchain (empty skips the job); also on macOS. Keep it equal to `rust-version` |
| `aarch64`, `aarch64-check` | `false`, empty | the aarch64 job; command (templates `{bin}`, `{triple}`) run on the built binary under qemu |
| `macos`, `macos-runner` | `true`, `macos-15` | the native macOS job |
| `macos-test-args`, `macos-extra`, `macos-check` | empty | extra `cargo test` arguments; extra bash (its step times out after 5 minutes, e.g. a Keychain prompt); command (template `{bin}`) for the signature and start-up check |
| `audit`, `cargo-audit-version`, `deny-checks` | empty, `0.22.2`, `advisories` | advisory scan: `cargo-audit` or `cargo-deny` |
| `quality` | `true` | the blocking quality gate job |
| `required-jobs` | empty | jobs `ci / gate` requires to have run and succeeded (see "Skipped is green") |

## `release.yml` inputs

A tag can point at a commit that never ran CI, so the release runs what CI's `test`, `macos` and `audit` jobs run: `verify` runs fmt, clippy, the tests, the optional `aarch64-apple-darwin` clippy, the PI tests, `test-extra` and the advisory scan; `build-macos` runs clippy, the tests (with `macos-test-args`), `macos-extra` and the PI tests before the release build. Not repeated: `msrv`, `msrv-macos`, coverage and `quality`, and the `bundle` and `aarch64` jobs, whose work the release's own build and package jobs do. The release never uses a build cache.

The inputs that both workflows have carry CI's names, so the release caller's `with:` repeats the CI caller's values (`scripts/check-drift.sh` fails when they differ, see "Keeping the copies identical"). Three older names stay: CI's `macos-check`, `aarch64` and `aarch64-check` are `check-macos`, `aarch64-linux` and `check-aarch64` here.

| Input | Default | Meaning |
| --- | --- | --- |
| `rust-toolchain`, `node-version`, `node-version-file` | as in CI | keep equal to the caller's CI |
| `apt-packages` | empty | apt packages for `verify` |
| `clippy-darwin` | `false` | also clippy `aarch64-apple-darwin` in `verify`, as CI's `test` job |
| `pi-tests` | empty | PI tests glob, run in `verify` and `build-macos` |
| `test-extra` | empty | bash run in `verify` after the tests, as CI's `test` job |
| `audit`, `cargo-audit-version`, `deny-checks` | empty, `0.22.2`, `advisories` | advisory scan in `verify` |
| `macos`, `macos-runner` | `true`, `macos-15` | build the macOS binary natively (clippy always runs there) |
| `macos-test`, `macos-test-args` | `true`, empty | run `cargo test --locked <macos-test-args>` natively before building; keep it on whenever CI's `macos` is |
| `macos-extra` | empty | bash run in `build-macos` after the tests (its step times out after 5 minutes), as CI's `macos` job |
| `check-macos` | empty | command (template `{bin}`) run on the native binary; `package` also checks it is an arm64 Mach-O |
| `aarch64-linux` | `false` | cross-build the aarch64 Linux binary |
| `check-x86_64`, `check-aarch64` | empty | commands (template `{bin}`; `check-aarch64` also `{triple}`, `aarch64-unknown-linux-gnu`, as CI's `aarch64-check`) run on the Linux binaries (the aarch64 one under qemu). A binary whose check is unset is built and architecture-checked but never started: claude-usage sets no `check-x86_64` or `check-aarch64`, so its Linux binaries are not run in the release (its CI `aarch64` job only runs `cargo check`) |
| `release-notes` | `false` | the draft's notes come from `scripts/release-body.mjs` |

The release needs `Cargo.toml` `version` = `assets/manifest.json` `Version` = the tag without its `v`; `build.mjs --release --tag` fails otherwise. Every `CodePaths` target must be built (`macos`/`aarch64-linux` must match the manifest). The assets are `<bin>.streamDeckPlugin` and `SHA256SUMS`, the release is a draft, and nothing here publishes it.

## Mutation testing

`mutation.yml` runs [cargo-mutants](https://mutants.rs/) on a plugin. It is never a required check: keep `mutation / *` out of the ruleset. The caller (`examples/<repo>/mutation.yml`) runs it on pull requests that touch `src/**`, `Cargo.toml`, `Cargo.lock` or `.cargo/mutants.toml`, on a weekly schedule, and by hand:

```yaml
on:
  pull_request:
    paths: ["src/**", "Cargo.toml", "Cargo.lock", ".cargo/mutants.toml"]
  schedule:
    - cron: "37 2 * * 1" # staggered per repo
  workflow_dispatch:

permissions: {}

jobs:
  mutation:
    permissions:
      contents: read
    uses: jfms7s/opendeck-plugin-ci/.github/workflows/mutation.yml@<sha>
    with:
      threshold: 55 # max(0, floor(baseline score) - 5)
```

| Check | Runs when | What it does |
| --- | --- | --- |
| `mutation / mutation-diff` | pull requests | `cargo mutants --in-diff` on `git diff origin/<base>...HEAD`: only the mutants in the lines the PR touches. Report-only (`continue-on-error`, the mutation step stops after 25 minutes); a diff with no Rust source exits 0 with no mutants, so the job then runs `cargo mutants --list` (a real failure, not report-only) to validate `.cargo/mutants.toml` and the mutant discovery |
| `mutation / mutation` | schedule, `workflow_dispatch` (any event but `pull_request`) | every mutant, then fails if the score is below `threshold` |

Score = (caught + timeout) / (caught + timeout + missed) x 100, rounded to one decimal, read from `mutants.out/outcomes.json`; unviable mutants are left out. cargo-mutants exits 2 when a mutant is missed and 3 when one timed out: the full run accepts 0, 2 and 3 and leaves the verdict to the score check; any other code (bad arguments, a failing unmutated baseline, an internal error) fails the job. Both jobs upload `mutants.out/` as the `mutation-report` artifact (14 days; `missed.txt` lists the survivors). Builds use `-j 2` with `CARGO_BUILD_JOBS=2`. A new push to a pull request cancels its running diff job; full runs queue rather than cancel, so a manual run never cancels a scheduled one.

Each plugin keeps its cargo-mutants settings (`timeout_multiplier`, `exclude_globs`) in `.cargo/mutants.toml` and its baseline and threshold in its README. Pin `mutation.yml` at the same plugin-ci commit as `ci.yml` and `release.yml`: `scripts/check-drift.sh` fails when the callers pin more than one commit.

| Input | Default | Meaning |
| --- | --- | --- |
| `rust-toolchain` | `1.100.1` | as in CI |
| `cargo-mutants-version` | `27.1.0` | installed with `taiki-e/install-action` |
| `apt-packages` | empty | apt packages the tests need (`dbus-daemon`) |
| `threshold` | `0` | lowest passing score for the full run; the PR job never fails on it |
| `timeout-minutes` | `120` | timeout of the full-run job |

## `build.mjs`

Reads the binary name from `Cargo.toml` and the plugin UUID from `assets/manifest.json`, so it holds no per-plugin constants.

```
node build.mjs                       package every CodePaths target that has been built
node build.mjs --all                 require every CodePaths target
node build.mjs <triple>...           package exactly these targets
node build.mjs --check-only          only the consistency checks
  --zip                              also write ./<bin>.streamDeckPlugin
  --release                          every CodePaths binary must be bundled; write dist/<bin>.streamDeckPlugin and dist/SHA256SUMS
  --expect-version <v|vX.Y.Z>        fail unless Cargo.toml and manifest.json are at this version
  --tag <vX.Y.Z>                     like --expect-version, but the tag must be exactly v<version>
  aliases: --require-all = --all, --check-version = --check-only
```

The consistency checks: Cargo and manifest versions agree (and match the tag), every action UUID is `<plugin uuid>.<action>`, every literal `const UUID` in `src/` that starts with the project family prefix (the first two segments of the plugin UUID, `com.jfms7s.`) is a manifest action, so a typo in the plugin segment is an error while a test double such as `test.echo` is ignored, `CodePaths` file names are `<bin>-<triple>`, and `CodePathLin`/`CodePathMac`/`CodePathWin` point into `CodePaths`.

## Keeping the copies identical

```
scripts/check-drift.sh                      # fetches, then reads origin/main of each opendeck-* checkout next to this repo
scripts/check-drift.sh --ref HEAD           # or any ref of the plugin repos; --root <dir> if the checkouts are elsewhere
scripts/check-drift.sh --canonical-ref HEAD # compare against this checkout's HEAD instead of origin/main (before merging a change)
scripts/check-drift.sh --no-fetch           # skip the fetches
```

It fetches this repo and every plugin repo first (a failed fetch is an error), then prints the sha256 prefix of every plugin's `build.mjs` and `pi.css` beside the canonical ones, both read from git refs rather than working trees, which reusable workflows each repo calls and at which SHA. It exits 1 on any difference, on a deleted or renamed `build.mjs` or `pi.css` (shown as `missing`; only repos in the script's `NO_PI` list, today power-profile, may lack `pi.css`), or if the callers pin more than one plugin-ci commit. To change a shared file: change it here, then copy it to the six repos in one PR each.

It also compares each plugin's `.github/workflows/release.yml` caller with its `ci.yml` caller at `--ref` (with `scripts/compare-callers.mjs`, so it needs `node`). For every input both shared workflows declare (by name, or through the three older names above), the release value must equal the CI value; an input a caller leaves out counts as its default. The input lists and defaults are those of the shared workflows at the commits the callers pin (the `@<ref>` of each caller's `uses:` line, read from this checkout's object store), not at `--canonical-ref`, so a plugin is judged by what its next tag would really run. A pin that is not in this checkout (not fetched, or no such commit) is drift for that plugin, never a fallback. Each differing input is one `release vs ci:` line under the repo's row, and the script exits 1. Named exceptions (in `compare-callers.mjs`):

- `check-aarch64` may be set when CI has no `aarch64-check`: the release may start the aarch64 binary that CI only cross-checks.
- `macos-test` has no CI twin, but a release must not leave it `false` (or pin a `release.yml` without it) while CI's `macos` is on, since CI always tests on macOS.

A CI input that the pinned `release.yml` does not declare at all is drift when the CI caller turns it on (any value but empty or `false`, default included): the release cannot run that check at that pin, so bump the release pin. The CI-only inputs, which the release deliberately lacks (`rust-cache`, `coverage`, `cargo-llvm-cov-version`, `bundle`, `bundle-target`, `bundle-lto`, `release-notes-check`, `msrv`, `msrv-macos`, `quality`, `required-jobs`), are `CI_ONLY` in `compare-callers.mjs`; a test fails when a CI input is neither CI-only nor declared by `release.yml`. A caller that passes an input its shared workflow does not declare is reported too, and so is a repo that calls only one of the two shared workflows.

The `with:` values may be plain, quoted or `|` block scalars. Anything the reader does not handle (anchors, aliases, tags, `>`, multi-line plain or quoted scalars) is an error rather than a misread, and so is a null `with:` value or `default:` (empty, `~` or `null`), since what GitHub makes of it is not the reader's guess. Other plain scalars compare as text (`1.10` and `1.1` differ). A file the reader rejects is one `cannot compare:` line naming it by repo and path (e.g. `opendeck-synology:.github/workflows/release.yml: line 12: ...`).

Exit status: 0 when nothing differs; 1 on any drift, including a pin that is not here, a caller the reader rejects, and a failed fetch; 2 on a usage error or a missing prerequisite (an unknown option, a `--canonical-ref` without `build.mjs` or `pi.css`, no `node`).

`scripts/lint.sh` runs actionlint and shellcheck locally; `node --test tests/*.test.mjs` runs the `build.mjs` self test, the caller comparison tests (the examples included) and the end-to-end `check-drift.sh` tests. `check.yml` runs both on every push and PR.
