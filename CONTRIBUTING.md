# Contributing

For setup-vp usage and configuration, see the [README](README.md).

## Development

### Install Vite+ CLI

- Linux / macOS: `curl -fsSL https://viteplus.dev/install.sh | bash`
- Windows: `irm https://viteplus.dev/install.ps1 | iex`

### Setup

```bash
git clone https://github.com/voidzero-dev/setup-vp.git
cd setup-vp
vp install
```

### Available Commands

| Command             | Description                  |
| ------------------- | ---------------------------- |
| `vp run build`      | Build the bundles in `dist/` |
| `vp run test`       | Run tests                    |
| `vp run test:watch` | Run tests in watch mode      |
| `vp run typecheck`  | Check types                  |
| `vp run check`      | Check lint and formatting    |
| `vp run check:fix`  | Fix lint and formatting      |

### Before Committing

Format and build before running the tests, because some tests inspect or execute the bundles in `dist/`:

```bash
vp run check:fix
vp run build
vp run typecheck
vp run test
```

Commit generated changes under `dist/` with the source changes. Include `dist/index.mjs` for GitHub Actions, `dist/gitlab/index.mjs` for GitLab, `dist/azure/index.mjs` for Azure Pipelines, and `dist/circleci/index.mjs` for CircleCI.

The [pre-commit hook](.vite-hooks/pre-commit) runs `vp staged`. The staged-file configuration in [vite.config.ts](vite.config.ts) runs `vp check --fix` on staged files. Run the build yourself; the hook does not rebuild the bundles.

### Pull Request Analysis

The [Fallow workflow](.github/workflows/fallow.yml) runs `fallow audit` on pull requests. It checks changed files for unused code, complexity, duplication, and styling issues. Only new findings can fail the check; existing findings do not block adoption.

The action uses the exact `fallow` version in `package.json`. After `vp install`, run the same analysis locally:

```bash
vp exec fallow audit --base origin/main
```

[`.fallowrc.json`](.fallowrc.json) declares the four runtime entry points. Fallow excludes generated files under `dist/` by default. Results appear in annotations, CI logs, and the job summary. The workflow does not write PR comments.

## Integration Design

Use the shared primitives under [`src/ci/`](src/ci/) for portable runtime behavior.

- GitLab: edit the TypeScript runtime under [`src/gitlab/`](src/gitlab/). The template downloads and runs the `vp pack` bundle at `dist/gitlab/index.mjs`. See the [GitLab integration notes](rfcs/gitlab-integration.md) for design constraints and follow-up work.
- Azure Pipelines: edit the runtime under [`src/azure/`](src/azure/). Azure cannot execute the GitHub Action bundle; the template runs `dist/azure/index.mjs` in `prepare` and `finalize` phases around `Cache@2`. See the [Azure integration notes](rfcs/azure-pipelines-integration.md) for the design, parity table, and cache semantics.
- CircleCI: edit the runtime under [`src/circleci/`](src/circleci/). The URL orb [`circleci/setup-vp.yml`](circleci/setup-vp.yml) runs `dist/circleci/index.mjs` in `prepare` and `finalize` phases around the native `restore_cache` and `save_cache` steps. See the [CircleCI URL orb RFC](rfcs/circleci-integration.md) for the design and the CircleCI behavior that it depends on.

### Installer Node Selection

All integrations run the installer from the configured project directory. setup-vp selects the Node version: `node-version` takes precedence over `node-version-file`, followed by automatic project discovery. Discovery checks `.node-version`, `package.json#devEngines.runtime`, `package.json#engines.node`, and `.nvmrc` in each directory before checking its parent. It passes the selected value through `VP_SETUP_NODE_VERSION`. With no selection or with `node-manager: false`, it clears the override so the installer keeps its LTS default.

Installers that support this protocol resolve an explicit environment override once and reuse that Node version when it satisfies both the CLI and the pinned pnpm requirements. Otherwise, they use a separate LTS runtime for installation. The installer itself does not discover project pins or apply normal Node session or user defaults. For an override, it writes the exact requested version to the temporary path in `VP_SETUP_NODE_VERSION_FILE`; this remains the requested version even when installation needs a fallback. For an explicit input, setup-vp uses that result for `vp env use`. Automatic discovery retains its normal directory scope.

The temporary result is cleared before each installer attempt and removed after installation. Older installers do not write a result, so setup-vp retains the original selector and existing behavior. Updating setup-vp alone does not enable runtime reuse for an older Vite+ release.

## Protected Workflow Credentials

Create two [GitHub Actions environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) before enabling the credentialed workflows below. In each environment, allow deployments only from the `main` branch. Use required reviewers and prevent self-review for `gitlab-e2e`. If you require reviewers for `bundle-publish`, each automatic Renovate request waits for approval.

| Environment      | Configuration                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `gitlab-e2e`     | Set the environment secret `SETUP_VP_GITLAB_TRIGGER_TOKEN` to a dedicated GitLab test project trigger token.      |
| `bundle-publish` | No secrets. The publisher authenticates as the organization's GitHub App through workload federation (see below). |

Keep the GitLab token in the `gitlab-e2e` environment and remove the old repository secret `GITLAB_TRIGGER_TOKEN` after migration.

The publisher authenticates as the organization's GitHub App with its Actions OIDC token, not a private key ([workload federation](https://docs.github.com/apps/creating-github-apps/registering-a-github-app/creating-a-workload-federation-policy-for-a-github-app), public preview). The App must be private to the `voidzero-dev` organization and needs `contents: write` on `setup-vp`. Set the repository variable `APP_CLIENT_ID` to the App's client ID, and add a workload federation policy to the App with these conditions:

| Claim          | Value                                                                        |
| -------------- | ---------------------------------------------------------------------------- |
| `repository`   | `voidzero-dev/setup-vp`                                                      |
| `workflow_ref` | `voidzero-dev/setup-vp/.github/workflows/publish-bundle.yml@refs/heads/main` |
| `ref`          | `refs/heads/main`                                                            |
| `event_name`   | `workflow_dispatch`                                                          |
| `environment`  | `bundle-publish`                                                             |

Remove `setup-vp` from the repositories that can read the organization secrets `APP_ID` and `APP_PRIVATE_KEY`. Then no other workflow, branch, or event in this repository can obtain an App token. The publisher requests a token limited to `contents: write` on this repository.

## GitLab End-to-End Tests

Use the dedicated [GitLab test project](https://gitlab.com/fengmk2/setup-vp-gitlab-test) to test the remote integration. Start the [GitLab E2E workflow](.github/workflows/gitlab-e2e.yml) with `workflow_dispatch` on `main`. The protected `gitlab-e2e` environment supplies the trigger credential. The GitHub job does not check out or execute PR files.

### Request a Run

For a manual PR run, set the PR number and record its current head SHA. Review that commit before starting the workflow:

```bash
pr_number=123
reviewed_sha="$(gh pr view "$pr_number" --json headRefOid --jq .headRefOid)"
```

After review, start the full suite from the trusted workflow on `main`:

```bash
gh workflow run gitlab-e2e.yml --ref main \
  -f pull_request="$pr_number" \
  -f setup_ref="$reviewed_sha" \
  -f suite=full
```

Manual dispatch works for same-repository and fork PRs. The workflow rejects a request if the PR head changes before validation. Each new commit needs another review and request. Check the workflow's logs and job summary for the tested commit, suite, pipeline link, and result. The workflow does not write PR comments.

For a standalone run, omit `pull_request`. Set `setup_ref` to an exact commit SHA or release tag, or leave it empty to test the workflow commit. Select `suite` (`full` by default) and `vite_plus_version` (`latest` by default). Manual runs selected on branches other than `main` skip the job.

Pushes, merge queue commits, merges, and release tags do not automatically start GitLab pipelines. Release PRs must pass the full suite on their current head commit before merging; follow the [release procedure](#releasing).

## Dependency Updates

Adding `needs-bundle-rebuild` to a same-repository PR starts [the build workflow](.github/workflows/rebuild-bundle.yml). The build job checks out the exact PR commit with read-only access. It runs again when the branch changes.

For Renovate PRs targeting `main`, a separate job dispatches [the publisher](.github/workflows/publish-bundle.yml) on `main` after the build succeeds. It sends only the build run ID. The publisher checks that `renovate[bot]` opened the PR from a `renovate/` branch and authored the current, verified head commit. It commits changed bundles through the [organization's GitHub App](#protected-workflow-credentials). The App's push starts the PR checks without requesting another publication.

[`gitIgnoredAuthors`](.github/renovate.json) lists only the Git email of `voidzero-guard[bot]`. This lets Renovate rebase a PR after the App commits the bundles. A human commit still stops automatic rebases.

For other same-repository PRs or a manual retry, review the commit and dispatch the publisher with the successful **Rebuild action bundle** run ID from its Actions URL. Replace `123456789` in this command with that ID.

```bash
gh workflow run publish-bundle.yml --ref main -f run_id=123456789
```

The publisher reads the build record from GitHub and verifies its workflow, repository, and current PR head. It validates the four bundle files before creating a repository-scoped GitHub App token. It never executes PR code or downloaded bundles. It skips stale PR heads and unchanged bundles; the commit fails if the branch head changes after validation.

The PR's `rebuild-bundle.yml` must match the default branch. After a change to that workflow, ask Renovate to rebase existing dependency PRs. Rebuild if the artifact has expired after one day.

Renovate opens a PR when SocketDev publishes a new `sfw-free` release. The custom manager in [`.github/renovate.json`](.github/renovate.json) updates the shared `SFW_VERSION` pin in `src/ci/install-sfw.ts` for all integrations. Add the matching SHA-256 digests from the upstream release assets to `src/ci/sfw-release-digests.ts` in that PR. Remove the entry for the previous release.

## CircleCI End-to-End Tests

The [CircleCI E2E workflow](.github/workflows/circleci-e2e.yml) starts a pipeline in the dedicated [CircleCI test project](https://github.com/voidzero-dev/setup-vp-circleci-test) and waits for the result. Review the PR head and record its SHA as in the [GitLab E2E procedures](#gitlab-end-to-end-tests). For a same-repository PR, you can add `run-e2e` to start CircleCI only. After each new commit, review the changes and remove and re-add the label.

For any PR, including a fork, you can dispatch CircleCI from `main` with the reviewed SHA.

```bash
gh workflow run circleci-e2e.yml --ref main \
  -f pull_request="$pr_number" \
  -f setup_ref="$reviewed_sha"
```

For a standalone run, omit `pull_request`. Set `setup_ref` to an exact commit SHA or release tag, or leave it empty to test the workflow commit. The job summary shows the CircleCI pipeline ID, the tested commit, and the result.

The workflow sends `setup_ref` as the `setup-ref` pipeline parameter. In the test project, that parameter selects the orb YAML, the bootstrap script, and the runtime bundle, so one config tests any commit. GitHub serves the commit of a fork PR under the `voidzero-dev/setup-vp` URL, so the same config also tests fork PRs. The pipeline runs on Linux only; the [CircleCI runtime smoke test](.github/workflows/test.yml) runs the bundle on macOS.

### Test project setup

The workflow needs a public CircleCI test project and three settings in this repository.

1. In the CircleCI organization, open **Organization Settings > Orbs**. In **Allowed URL Orb prefixes**, add `https://raw.githubusercontent.com/voidzero-dev/setup-vp/` with **Auth** `None`. A new entry can take about 2 minutes to apply.
2. Create a public repository for the test project and connect it to CircleCI. Copy [`test/circleci-e2e/config.yml`](test/circleci-e2e/config.yml) to its `.circleci/config.yml`. Add a `package.json` that depends on `is-number`, and its `package-lock.json`.
3. Set the repository variable `CIRCLECI_E2E_PROJECT_ID` to the project ID. **Project Settings** shows it on the overview page.
4. Set the repository variable `CIRCLECI_E2E_PIPELINE_DEFINITION_ID` to the pipeline definition ID. **Project Settings > Project Setup** shows it. [How to find IDs](https://circleci.com/docs/guides/toolkit/how-to-find-ids/) has the API requests for both IDs.
5. Set the secret `CIRCLECI_TRIGGER_TOKEN` to a personal API token with the **Write** access level. A personal API token can write to each project that its user can write to, so create it from a user that can access only the test project.

## Releasing

Every release includes an annotated Git tag and a GitHub Release with a changelog. Generate, publish, and verify the changelog as part of the same release request. We do not publish an npm package. Consumers pin an exact tag such as `voidzero-dev/setup-vp@v1.23.2` or a commit SHA. Do not move the `v1` major tag, which is frozen at `v1.15.0`.

1. Open a release PR. Set the upcoming version in `package.json`; use it as the source of truth for the release version. Update the release examples in `README.md` and this guide. Set these defaults to `v` followed by that version:

   - The `setup-ref` inputs and inline bootstrap fallbacks in `gitlab/setup-vp.yml` and `gitlab/setup-vp-windows.yml`.
   - The `setupRef` parameter in `azure/setup-vp.yml`.
   - The `setup-ref` parameter in `circleci/setup-vp.yml`.
   - The `SETUP_VP_SETUP_REF` fallbacks in `gitlab/bootstrap.sh`, `gitlab/bootstrap.ps1`, `azure/bootstrap.sh`, `azure/bootstrap.ps1`, and `circleci/bootstrap.sh`.

   Run the [required checks](#before-committing) and commit the release changes, including any updated bundles. The bootstrap and template tests compare these defaults with `package.json.version`, so an omitted update fails CI. Do not resolve `latest` at runtime or reuse the frozen `v1` tag.

2. Review the release PR's current head commit. Dispatch the full [GitLab E2E suite](#gitlab-end-to-end-tests) and the [CircleCI E2E workflow](#circleci-end-to-end-tests) from `main` with the same reviewed SHA. After any new commit, review the changes and run both workflows again for the new SHA.

3. Merge the release PR only after GitHub CI, the full GitLab suite, and the CircleCI E2E workflow pass. Check the GitLab E2E job summary: its result must be `success`, its suite must be `full`, and its tested commit must still match the PR head. Check the CircleCI E2E job summary: its result must be `success`, and its tested commit must still match the PR head.

   Keep the PR open if verification fails, is cancelled, or has no result for the current head. Fix the failure, including outdated fixtures in the dedicated GitLab or CircleCI test project when needed, then request another run. Wait for a passing result before merging. Do not defer this check until after merging or bypass it with an administrator merge.

4. Update `main` and confirm that `HEAD` is the release PR's merge commit. Confirm that all four bundles in `dist/` are in sync. The working tree must stay clean after building:

   ```bash
   git checkout main
   git pull --ff-only
   vp run build
   git status --short   # must be empty
   ```

5. Create the annotated tag from `package.json.version` on the release PR's merge commit and push it.

   ```bash
   tag="v$(node -p 'require("./package.json").version')"
   git tag -a "$tag" -m "$tag"
   git push origin "$tag"
   ```

6. Generate the changelog from the previous version tag through the new tag. Use GitHub's release notes as a starting point.

   ```bash
   git fetch origin --tags
   previous=$(git describe --tags --abbrev=0 --match 'v*.*.*' "$tag^")
   notes=$(mktemp)
   gh api repos/{owner}/{repo}/releases/generate-notes \
     -f tag_name="$tag" -f previous_tag_name="$previous" --jq .body > "$notes"
   ```

   Edit `$notes` to follow the [v1.23.0 format](https://github.com/voidzero-dev/setup-vp/releases/tag/v1.23.0).

   - Start with short English paragraphs about user-visible changes and any steps users must take when upgrading.
   - Under `## What's Changed`, include one bullet per merged PR in the range. Omit the release PR.
   - Keep the description in plain text. Link only the author and PR in each bullet. For bot authors, link the full handle to the GitHub App profile.
   - End with a `Full changelog` link to the comparison between the two exact tags.

   ```markdown
   ## What's Changed

   - Resolve Vite+ wildcards from the lockfile by @jong-kyung in https://github.com/voidzero-dev/setup-vp/pull/246

   [Full changelog](https://github.com/voidzero-dev/setup-vp/compare/<previous-tag>...<new-tag>)
   ```

7. Publish the GitHub Release on the existing tag. On a rerun, update the release notes in place.

   ```bash
   if gh release view "$tag" >/dev/null; then
     gh release edit "$tag" --notes-file "$notes"
   else
     gh release create "$tag" --verify-tag --title "$tag" --notes-file "$notes"
   fi
   gh release view "$tag" --json url --jq .url
   ```

   Open the printed URL. Verify the published changelog, the author and PR links, and the comparison range before reporting the release as complete.
