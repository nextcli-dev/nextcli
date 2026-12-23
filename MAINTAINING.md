# Maintaining NextCLI

NextCLI is a community continuation of [Continue](https://github.com/continuedev/continue). This checkout keeps the full Continue history. `upstream` is Continue and cannot be pushed to. `origin` is [nextcli-dev/nextcli](https://github.com/nextcli-dev/nextcli).

The checks companion lives in the sibling `nextcli-checks` directory and tracks [continuedev/checks](https://github.com/continuedev/checks) the same way. Its origin is [nextcli-dev/nextcli-checks](https://github.com/nextcli-dev/nextcli-checks).

## Sync with upstream

Continue's last commit on `main` when this copy was made is `5522c6f44` (2026-07-21), "docs: remove Sign in link (login flow retired)".

```bash
git fetch upstream
git merge upstream/main
```

Prefer merging `upstream/main` when you want the whole delta. Cherry-pick individual commits when a merge would fight the rebrand. Expect conflicts in docs, `package.json` display fields, and anything that mentions `continue.dev`.

Do not push to `upstream`. Its push URL is `DISABLE`.

## Identifiers left as Continue on purpose

These stay so current installs, imports, and published package names keep working:

| Identifier       | Current value                                                                     | Later value                         |
| ---------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| npm scope        | `@nextcli/cli` and the four libraries below; other packages stay `@continuedev/*` | remaining `@continuedev/*` packages |
| CLI command      | `cn`                                                                              | `nextcli`                           |
| Config directory | `~/.continue`, `.continue/`, `.continueignore`                                    | migrate into `~/.nextcli`           |

Changing any of these is a compatibility break. Do them one at a time, with a migration for the config directory, and publish under the new ids only after the old ones are either transferred or left as a thin wrapper.

The VS Code extension id is `nextcli.nextcli`.

## Services that are off

NextCLI does not call Continue-hosted services unless you opt in with your own endpoint.

- **Hub and sign-in.** Upstream had already removed hub login before this snapshot. `NEXTCLI_API_BASE` defaults to empty. CLI requests and the TypeScript SDK throw unless you pass a base URL. Config `uses:` slugs are not linked to a hub. The IDE banner no longer offers "Export cloud configs".
- **Version check.** The CLI does not call `api.nextcli.dev/cn/info` and does not send a machine id. Set `NEXTCLI_VERSION_INFO_URL` to a JSON endpoint that returns `{ "version": "..." }` if you want update checks.
- **Telemetry.** Anonymous telemetry defaults off (`allowAnonymousTelemetry`, "Allow Anonymous Telemetry" in User Settings). The deprecated VS Code `continue.telemetryEnabled` setting is not read. Core (the extension) exports OpenTelemetry metrics (`core/util/telemetry/coreTelemetry.ts`) only when `allowAnonymousTelemetry` is on, VS Code's own telemetry is on, and the user sets an OTLP endpoint (`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`). The CLI exports OpenTelemetry metrics only when `CONTINUE_CLI_ENABLE_TELEMETRY=1` or `CONTINUE_METRICS_ENABLED=1` and you have configured your own OTLP endpoint. There is no default endpoint and no PostHog key in this tree; do not add one. Core records only metrics declared in `CORE_METRICS`, with declared attribute values. The docs site no longer loads Continue's GA4 tag, Reo script, or cookie banner.
- **Sentry.** This snapshot has no Sentry initialization and no hard-coded Continue DSN. Upstream had already removed those call sites. Do not add a DSN literal. If Sentry comes back, initialize it only when `NEXTCLI_SENTRY_DSN` is set and telemetry is allowed. With no DSN, it must not start.

## CI

`.github/workflows/ci.yml` runs on pull requests to `main`. Its last job, `ci`, is the only required status check. Nothing reruns after a merge: `main` requires pull requests to be up to date and squash-merged, so the merged commit is the tree CI already tested.

CI runs only the jobs a change can affect. `scripts/ci/affected.mjs` maps changed files to areas (`core`, `gui`, `vscode`, `cli`, `binary`, each package under `packages/`) and adds every area that depends on them, using the `file:` links and local package names in each `package.json`. Its reasoning is in the run summary. To see it for your branch:

```bash
node scripts/ci/affected.mjs --base origin/main --explain
```

- A docs-only change runs formatting and the PR title check only.
- An area whose own files changed, with no changed dependencies, runs only the tests related to the changed files (`jest --changedSince`, `vitest --changed`). Every other affected area runs its full suite.
- The CLI's Windows and macOS jobs run only when `extensions/cli/` changes.
- Lockfiles, `.nvmrc`, `.github/actions/`, `ci.yml` and `scripts/ci/` force a full run.

For a full run on a pull request, add the `ci:full` label and push, or run the CI workflow manually on the branch. A scheduled full run on `main` every Monday catches anything the narrowed selection misses. Release PRs always get a full run.

Changing a pull request's base branch doesn't start CI: `ci.yml` doesn't run on `edited` events, which a title change would also trigger. A stacked pull request retargeted to `main` keeps the result of its old base until something is pushed. Rebase it onto `main` and push. The ruleset requires branches to be up to date, so a retargeted branch can't merge before that.

**VS Code e2e tests.** The `vscode-e2e` jobs run each file in `extensions/vscode/e2e/tests` with both test configs (JSON and YAML), one job each: 12 jobs. That is the limit for one CI mode. A new test file means grouping files into jobs, not adding jobs. A new or re-enabled e2e test needs a green stress run first: add the `e2e:stress` label and push. Every file then runs 20 times per config inside the same 12 jobs. Link the run in the pull request. A failing e2e test is fixed, or the change that broke it reverted; don't skip it to merge. `extensions/vscode/e2e/README.md` has the rules for writing tests.

Pull request titles must follow [Conventional Commits](https://www.conventionalcommits.org/) (`fix(cli): ...`, `feat(vscode): ...`). The squash commit uses the title, and release-please reads it.

Other workflows:

| Workflow                     | Runs                               | Does                                                                  |
| ---------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `ai-checks.yml`              | `ai-review` label, or manually     | AI checks from `.checks/` via nextcli-checks, one job per check       |
| `release-prs.yml`            | push to `main`                     | Keeps the Release PRs up to date and creates releases when they merge |
| `publish-vscode.yaml`        | VS Code release, or manually       | Builds 8 targets, publishes to Open VSX and the Marketplace           |
| `release-cli.yml`            | CLI release, or manually (dry run) | Publishes `@nextcli/cli` to npm                                       |
| `sync-models.yml`            | Mondays, or manually               | Refreshes the models.dev catalog and opens a PR when it changed       |
| `cla.yaml`                   | PR opened or updated, PR comments  | CLA signatures, stored on the `cla-signatures` branch                 |
| `stale-issue-helper.yaml`    | daily                              | Marks and closes inactive issues and PRs                              |
| `delete-stale-branches.yaml` | weekdays                           | Deletes branches inactive for 60 days, except `backup/*`              |

Upstream workflows that NextCLI doesn't use yet are parked in `.github/workflows-archive/`, which GitHub does not run. Its README says what each needs to be revived.

### AI reviews

Use `code-review` for a read-only local review, `precheck` to fix a diff before pushing, and `review-fix` to address existing feedback. The Action reads `.checks/*.md` from the PR's **base commit**. Use the manual workflow on the base branch to review a PR that moves the checks. A new prompt can review other PRs only once it is on their base.

`CHECKS_ENABLED` overrides the workflow fallback. Start with `anti-slop,review,security-review,setup-scripts,stale-comments`. After comparing the new prompts on known regressions and corrected diffs, append `architect,automation-review` to enable both specialists. Remove those two names to roll back. At `$2` per check the ceiling goes from `$10` to `$14` if every path filter matches. `documentation-freshness`, `dependency-audit` and `migration-safety` remain opt-in in CI. Local discovery does not use this allowlist.

A large pull request can use up a check's model calls before the check finishes, and the comment then marks it partial. On #304, 60 calls took 8–12 minutes of a check's 25. `CHECKS_MAX_TURNS` raises the calls, and `CHECKS_TIMEOUT_PER_CHECK` the minutes, up to 35. More calls cost more, and `CHECKS_MAX_COST` still caps each check. The Action also gives a check only the first 100 KB of the diff, which these variables don't change.

Change providers separately. Verify `CHECKS_PROVIDER`, `CHECKS_BASE_URL`, `CHECKS_MODEL`, the provider key and the pinned CLI's pricing support with one capped run before switching. Restore the previous provider settings together if verdicts are invalid or costs are unknown.

## Releasing

Versions and changelogs come from merged pull request titles. [release-please](https://github.com/googleapis/release-please) keeps one Release PR per product open on `main`:

- `chore(main): release vscode X.Y.Z` bumps `extensions/vscode/package.json` and `extensions/vscode/CHANGELOG.md`.
- `chore(main): release cli X.Y.Z` bumps `extensions/cli/package.json` and `extensions/cli/CHANGELOG.md`.

A `fix:` or `feat:` title that touches a product's files adds to that product's Release PR. A change under `packages/` adds to both products. A change under `core/` adds to the extension only. `docs:`, `chore:`, `ci:` and `test:` titles don't trigger a release. The configs are in `.github/release-please/`.

**README images.** The Marketplace, Open VSX and npm pages load every image from the URL in the README, and the page can't be fixed without a new release. Use `https://raw.githubusercontent.com/nextcli-dev/nextcli/main/<path>` for images in `extensions/vscode/README.md` and `extensions/cli/README.md`. Don't use `github.com/.../raw/...` or `.../blob/...`: that goes through a redirect that answers 504 under load, which broke the extension page once. CI (`scripts/ci/check-readme-images.mjs`) rejects those URLs and images whose file isn't in the repository, and the publish workflow fetches every image in the package's README before it publishes.

### VS Code extension

Even minor versions are stable, odd minor versions are pre-releases.

**Stable.** Merge the vscode Release PR. release-please creates the tag `vscode-vX.Y.Z` and its GitHub release, and `publish-vscode.yaml` builds all 8 targets. Approve the `production` deployment, and the job publishes to Open VSX and the Visual Studio Marketplace. The vscode Release PR only bumps the patch version. To start the next stable minor, merge a pull request whose squash commit body contains:

```text
Release-As: 1.6.0
```

**Pre-release.** In Actions, run Publish VS Code Extension on `main` with channel `pre-release`. It builds the next version on the odd minor above the current stable one (stable 1.4.x gives 1.5.0, then 1.5.1, ...), creates the tag and GitHub pre-release, and publishes in the `staging` environment. The pre-release version is not committed.

**Republish a stable release.** When the publish job of a stable release fails, the tag and the GitHub release exist but nothing is on the Marketplace or Open VSX. Re-running the job doesn't help if the failure is in the workflow itself, because a re-run uses the workflow from the tagged commit. Instead, in Actions, run Publish VS Code Extension on `main` with channel `republish` and `tag` set to the release tag (for example `vscode-v1.6.10`). It doesn't rebuild: it downloads the `.vsix` files attached to that release, checks the README images, and publishes them in the `production` environment (approve the deployment). It refuses a tag that isn't a stable, published release with `.vsix` assets, and it skips versions that are already published, so it is safe to run again.

**Test build.** Run the same workflow with channel `dry-run` and any ref. It builds all 8 `.vsix` files as workflow artifacts and publishes nothing.

Publishing uses trusted publishing (OIDC), with no stored tokens:

- Open VSX: one trusted publisher for `nextcli.nextcli`, workflow `publish-vscode.yaml`, environment blank.
- Visual Studio Marketplace (publisher `nextcli`): workflow `publish-vscode.yaml` with environment `production`, and the same workflow with environment `staging`.

Both registries bind to the workflow file name, so don't rename `publish-vscode.yaml`. Both publish steps skip versions that already exist, so a failed publish job can be re-run.

### CLI

Release checklist:

1. Merge the cli Release PR. release-please creates `cli-vX.Y.Z` and its GitHub release, and `release-cli.yml` builds, tests, packs and installs the tarball. Approve the `production` deployment to publish to npm.
2. Check that npm has it: `npm view @nextcli/cli version`.
3. In nextcli-checks, move the default `@nextcli/cli` version to the new release in `scripts/install-agent.sh`, the `agent-version` description in `action.yml`, the inputs table in `README.md`, and `DEFAULT_NEXTCLI` in `scripts/test_checks.py`. Run `python3 -I scripts/test_checks.py` and open a pull request.
4. After it merges, publish a nextcli-checks release (`v3.Y.Z`) and move the `v3` tag to it. The action and the reusable workflow `.github/workflows/checks.yml` are released together.
5. Set this repository's `CHECKS_NEXTCLI_VERSION` variable to the new version. `ai-checks.yml` passes it as `agent-version`.

To check a build without publishing, run CLI Release manually: it stops after packing.

npm trusted publishing is bound to `release-cli.yml`. Leave `NPM_TOKEN` unset to publish with the workflow's OIDC token.

`extensions/cli/LICENSE` and `extensions/cli/NOTICE` are copies of the repository root files. npm only packs files inside the package directory. Update both copies when the root files change.

### Libraries

`@nextcli/config-types`, `@nextcli/config-yaml`, `@nextcli/fetch`, `@nextcli/llm-info` and `@nextcli/openai-adapters` have no release workflow. The CLI and the extension build them from `packages/` and don't install them from npm. To publish them again, add each package to release-please as its own component. Publish `@nextcli/llm-info` before `@nextcli/openai-adapters`, which depends on it.

### Model catalog

`packages/llm-info/src/generated/catalog.ts` is a snapshot of [models.dev](https://models.dev): context limits, reasoning efforts, fast mode and prices. The model menus, the request rules and `--max-cost` read it. When a price comes from it, `cn` reports the snapshot's date as `catalogDate`.

`sync-models.yml` refreshes it every Monday; run Sync models by hand to pick up a change sooner. When a model, a limit or a price changed, the NextCLI Automation app opens a pull request from `chore/sync-models` titled `chore(llm-info): sync the model catalog (YYYY-MM-DD)`, or adds a commit to the open one and rewrites its description. The description lists what changed since `main`. The workflow updates the two golden snapshots with `vitest run -u`.

Every other test reads a pinned copy of the catalog, `packages/llm-info/test/catalog.ts`, so a sync fails no test. The core, openai-adapters, CLI and GUI test configs (and core's Jest config) point llm-info's `./generated/catalog.js` at it; the golden tests and the live API tests read the real snapshot. The sync never writes the pinned copy. When a test needs newer catalog data, run `npm run pin-test-catalog` and update the tests that pinned the old values in the same pull request. The workflow still runs the openai-adapters and core tests and lists any failure in the description. Fix those on `chore/sync-models`: the workflow never force-pushes and never closes the pull request, so your commits stay.

`packages/llm-info/src/supplement.ts` is NextCLI's own catalog, for models models.dev doesn't list yet. It's hand-maintained and the sync never writes it. An entry for the model itself wins over a variant's (a dated or preview id) in either catalog, and at the same strength models.dev wins. Above each entry, give the page its values come from and the date they were read. Leave out what the page doesn't say (on an OpenAI-compatible endpoint, no `efforts` makes the menu offer guessed levels). Once models.dev lists a model, its values replace the entry's, and the sync pull request lists the entry. Delete it, and move a value that was checked live and that models.dev lacks or gets wrong to `packages/openai-adapters/src/catalogOverrides.ts`.

A change under `packages/llm-info/` runs most of CI: the core, GUI, VS Code and CLI suites, the live provider API tests and the VS Code end-to-end tests. Re-run a job that fails for a reason the catalog can't cause.

Before merging a sync pull request, check:

1. **The changes** in the description: models added and removed, and each changed price, limit and effort. A removed model that a default or a doc names needs a follow-up. A price change should match the vendor's pricing page.
2. **`catalogGolden.test.ts.snap`** in `packages/openai-adapters/src/test/__snapshots__/`: the efforts, Off, fast mode and largest context of popular models. A change should match the vendor's docs.
3. **`calculateRequestCost.golden.vitest.ts.snap`** in `core/llm/utils/__snapshots__/`: what one review turn costs on popular models. A label that drops from `exact` or `catalog` to `estimated` or `fallback` means a model lost its price.
4. **The supplement entries the description lists**: deleted, with any live-checked value models.dev lacks moved to `catalogOverrides.ts`. This can be a follow-up pull request: until then models.dev's values apply.
5. **CI is green.**

## Repository settings

- `main` ruleset: pull request required, status check `ci` required and branches must be up to date, no force pushes or deletion.
- Merge button: squash only, PR title as the commit message, branches deleted after merge.
- Environments: `production` requires a reviewer and only accepts `vscode-v*` and `cli-v*` tags; `staging` only accepts `main`.
- The NextCLI Automation GitHub App (`NEXTCLI_APP_CLIENT_ID` variable, `NEXTCLI_APP_PRIVATE_KEY` secret) needs contents and pull request write access. release-please uses it so that Release PRs run CI and releases start the publish workflows, and Sync models uses it so that its pull requests run CI.
- `NEXTCLI_SENTRY_DSN` only if error reporting should be on.
