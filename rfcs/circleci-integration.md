# RFC: setup-vp CircleCI URL Orb

Status: Draft. Tracking issue: [#227](https://github.com/voidzero-dev/setup-vp/issues/227). The [investigation summary](https://github.com/voidzero-dev/setup-vp/issues/227#issuecomment-7584409751) lists the probe results.

## Summary

This RFC proposes a CircleCI [URL orb](https://circleci.com/docs/orbs/author/create-test-and-use-url-orbs/) that this repository serves from `raw.githubusercontent.com`. The orb gives a `setup` command that installs Vite+, selects Node.js, configures registry auth, runs `vp install`, and caches dependencies. It uses the same portable runtime under `src/ci/` as the GitLab and Azure integrations.

```text
circleci/setup-vp.yml        # URL orb (self-contained YAML)
circleci/bootstrap.sh        # downloads and runs the runtime
src/circleci/*.ts            # CircleCI adapter
dist/circleci/index.mjs      # standalone bundle
```

```yaml
version: 2.1

orbs:
  setup-vp: https://raw.githubusercontent.com/voidzero-dev/setup-vp/vX.Y.Z/circleci/setup-vp.yml

jobs:
  build:
    docker:
      - image: cimg/node:24.11
    steps:
      - checkout
      - setup-vp/setup:
          cache: true
      - run: vp run test
```

## Motivation

CircleCI users write the install steps themselves today: read the version, run the installer, write `PATH` to `$BASH_ENV`, and add `restore_cache` and `save_cache`. They do not get the shared runtime features: lockfile version resolution, installer fallback URLs, registry auth, `sfw`, and dependency caching.

## Goals

- Install Vite+ on Linux Docker, Linux machine, and macOS executors with one orb step.
- Keep parameters aligned with the GitLab inputs.
- Make `vp`, the selected Node.js, and the outputs available to later steps through `$BASH_ENV`.
- Cache dependencies with native `restore_cache` and `save_cache`.
- Use no orb registry namespace and no publish step.

## Non-Goals

- Windows executors. CircleCI documents `$BASH_ENV` for Bash only, and the Windows default shell is PowerShell ([env vars](https://circleci.com/docs/guides/security/env-vars/), [Windows](https://circleci.com/docs/guides/execute/using-windows/)). A later RFC can add a PowerShell path.
- Registry orb publication.
- A packaged job (`setup-vp/test` or similar). Users add the command to their own jobs.
- An orb executor. The GitLab and Azure templates do not give an image, so users select their own image. The README lists the requirements and shows a `cimg/node` example.
- CircleCI server. The URL orb pages list Cloud only ([URL orbs](https://circleci.com/docs/orbs/author/create-test-and-use-url-orbs/)).

## Design

### Distribution Model

Users reference the orb by URL in `orbs:`. CircleCI requires `version: 2.1` for reusable configuration ([reusing config](https://circleci.com/docs/reference/reusing-config/)).

- **Allow-list.** An org admin must add the prefix `https://raw.githubusercontent.com/voidzero-dev/setup-vp/` with auth `None` under Org > Orbs > Allowed URL Orb prefixes. An org can have at most 5 entries. ([allow-lists](https://circleci.com/docs/orbs/use/managing-url-orbs-allow-lists/))
- **Pinning.** URL orbs use Git refs, not semver. The README examples pin a release tag. A commit SHA is the immutable option. ([orb concepts](https://circleci.com/docs/orbs/use/orb-concepts/))
- **Fetch cache.** CircleCI caches the fetched orb for 5 minutes. A branch ref can therefore serve old content. ([URL orbs](https://circleci.com/docs/orbs/author/create-test-and-use-url-orbs/))
- **Self-contained file.** `<<include(...)>>` is an `orb pack` preprocessor and does not work elsewhere ([orb concepts](https://circleci.com/docs/orbs/use/orb-concepts/)). The orb file is served raw, so it cannot include `bootstrap.sh`. The orb keeps a short inline download script, and the bootstrap stays a separate file, as in GitLab.

### `setup-ref`

An orb cannot read its own URL. The orb therefore needs a `setup-ref` parameter that selects the bootstrap and the runtime bundle. Its default is the release tag at publication, the same as GitLab `setup-ref` and Azure `setupRef`. The release procedure updates this default, and `src/release-version.test.ts` checks it.

### Execution Flow

The `setup` command has two runtime phases with native cache steps between them. This follows the Azure prepare and finalize phases.

```text
run: setup-vp prepare        install Vite+, select Node.js, auth, write cache key files
restore_cache                (when cache) restore /tmp/setup-vp-circleci/snapshot/
run: setup-vp finalize       restore snapshot, sfw, vp install, save snapshot after an install, outputs
save_cache                   (when cache and cache-save) save /tmp/setup-vp-circleci/snapshot/ if it exists
```

![setup-vp CircleCI orb runtime flow](./assets/circleci-runtime-flow.svg)

`when` and `unless` conditions use parameter values at compile time only ([reusing config](https://circleci.com/docs/reference/reusing-config/)). The `cache` and `cache-save` booleans control the cache steps. Runtime state (for example, "no lockfile") cannot remove a cache step. But `save_cache` skips a path that does not exist, so the runtime can prevent a save; see [Cache Design](#cache-design).

### Parameter Handling

`<< parameters.x >>` substitutes text into the configuration. A value in `command:` becomes shell source, so the orb never puts a string parameter in `command:`. Each string parameter goes in the step `environment:` map as `SETUP_VP_*`, and the scripts read it as data. CircleCI does not expand environment variables in configuration values ([env vars](https://circleci.com/docs/guides/security/env-vars/)). This matches the GitLab `expand: false` variables and the Azure `env:` mapping.

The inline script and `bootstrap.sh` validate `setup-ref` with the same pattern as GitLab and Azure before they build a URL.

### Environment Export

The runtime appends `export NAME='value'` lines to `$BASH_ENV` through the shared `exportShellEnv` quoting (`src/ci/shell-env.ts`). No other code writes to `$BASH_ENV`. CircleCI sources `$BASH_ENV` with Bash at the start of each later step ([env vars](https://circleci.com/docs/guides/security/env-vars/)).

`PATH` is the exception. Bash also sources `$BASH_ENV` at the start of each nested non-interactive script, so a full `PATH` value replaces the `PATH` that a parent process changed. The runtime writes one guarded line for each directory that setup-vp added, through `extendShellPath` in the same file. The line does nothing when the directory is already in `PATH`:

```sh
case ":${PATH}:" in *:'/home/circleci/.local/share/vite-plus/bin':*) ;; *) export PATH='/home/circleci/.local/share/vite-plus/bin':"${PATH}" ;; esac
```

`NODE_AUTH_TOKEN` is the second exception, for the same reason. A plain export of the placeholder replaces a real token that a later command sets for a nested Bash script. The runtime writes the placeholder through `exportShellEnvDefault` in the same file. The line exports the placeholder only when the variable is empty:

```sh
if [ -z "${NODE_AUTH_TOKEN:-}" ]; then export NODE_AUTH_TOKEN='<placeholder>'; fi
```

`$BASH_ENV` is executable shell. It is the CircleCI equivalent of the Azure `##vso[` sink that [#214](https://github.com/voidzero-dev/setup-vp/pull/214) hardens. Values such as versions come from project files. Each value must go through `shellQuote`; raw appends are not permitted. `exportShellEnv` is in `src/ci/` so that GitLab and CircleCI share one tested implementation.

CircleCI logs have no logging-command syntax, so the plain-diagnostic escaping in #214 is not necessary for CircleCI.

Secrets: CircleCI masks context and project variables in output, except values under 4 characters and `set -x` output ([env vars](https://circleci.com/docs/guides/security/env-vars/)). A token from a context is already in each step environment. The runtime must not copy a real `NODE_AUTH_TOKEN` to `$BASH_ENV`; it exports only the placeholder when no token is set. The token name is fixed to `NODE_AUTH_TOKEN`, as in GitLab and Azure. A token with a different name needs a mapping in the job `environment`.

### Executor Requirements

- Bash, Node.js, and `curl` or `wget` must be on `PATH`, as in GitLab. `cimg/node` meets this. `cimg/base` has no Node.js.
- Alpine images use ash. CircleCI documents a workaround with `BASH_ENV: /etc/profile` ([env vars](https://circleci.com/docs/guides/security/env-vars/)), but setup-vp needs Bash. The README states that Alpine needs `bash` installed.
- The default Linux shell is `/bin/bash -eo pipefail` and is not a login shell ([configuration reference](https://circleci.com/docs/reference/configuration-reference/)).

## Public API

| Parameter               | Type    | Default     | GitLab equivalent       |
| ----------------------- | ------- | ----------- | ----------------------- |
| `version`               | string  | `""`        | `version`               |
| `version-file`          | string  | `""`        | `version-file`          |
| `node-version`          | string  | `""`        | `node-version`          |
| `node-version-file`     | string  | `""`        | `node-version-file`     |
| `working-directory`     | string  | `.`         | `working-directory`     |
| `run-install`           | string  | `"true"`    | `run-install`           |
| `sfw`                   | boolean | `false`     | `sfw`                   |
| `package-manager`       | string  | `""`        | `package-manager`       |
| `node-manager`          | string  | `""`        | `node-manager`          |
| `registry-url`          | string  | `""`        | `registry-url`          |
| `scope`                 | string  | `""`        | `scope`                 |
| `cache`                 | boolean | `false`     | `.setup-vp-cached`      |
| `cache-save`            | boolean | `true`      | `cache-policy`          |
| `cache-dependency-path` | string  | `""`        | `cache-dependency-path` |
| `setup-ref`             | string  | release tag | `setup-ref`             |

`run-install` and `package-manager` are strings that contain YAML, as in GitLab, because orb parameters have no object type ([reusing config](https://circleci.com/docs/reference/reusing-config/)).

Outputs are exported to `$BASH_ENV` with the GitLab names: `SETUP_VP_INSTALLED_VERSION`, `SETUP_VP_CACHE_HIT`, `SETUP_VP_INSTALLED_NODE_VERSION`, `SETUP_VP_PACKAGE_MANAGER_NAME`, and `SETUP_VP_PACKAGE_MANAGER_VERSION`.

## Cache Design

`save_cache` and `restore_cache` paths and keys are compile-time values. CircleCI does not expand environment variables in them, and paths cannot use globs ([caching](https://circleci.com/docs/guides/optimize/caching/)). The package-manager cache directory and the lockfile are known only at runtime. The design therefore uses:

- **A fixed path.** The orb caches `/tmp/setup-vp-circleci/snapshot/` outside the checkout. The `setup-vp-v2-` key prefix prevents CircleCI from restoring older archives into the checkout. The runtime copies data between this directory and `vp pm cache dir` with the GitLab snapshot logic (`src/ci/cache-snapshot.ts`).
- **Key files.** Prepare writes `/tmp/setup-vp-circleci/cache-scope` (OS, architecture, lock type) and `/tmp/setup-vp-circleci/cache-key` (lockfile hash).

```yaml
- restore_cache:
    keys:
      - setup-vp-v2-{{ checksum "/tmp/setup-vp-circleci/cache-scope" }}-{{ checksum "/tmp/setup-vp-circleci/cache-key" }}
      - setup-vp-v2-{{ checksum "/tmp/setup-vp-circleci/cache-scope" }}-
```

Cache keys are immutable. A save with an existing key is ignored, and a restore matches the newest key with the prefix ([caching](https://circleci.com/docs/guides/optimize/caching/)). The exact key changes when the lockfile changes, and the prefix key gives a partial hit.

When no lockfile or cache directory exists, prepare writes a `disabled` marker to both files, and finalize leaves `/tmp/setup-vp-circleci/snapshot/` empty. The save step then stores one small entry for that key. This is the cost of compile-time cache steps.

When `run-install` gives no install entries (for example `"false"`, `"null"`, or `"[]"`), setup only restores. Finalize restores the snapshot and does not save it. Finalize then deletes `/tmp/setup-vp-circleci/snapshot/`, so `save_cache` skips the save and writes no key. The reason is the step order. An install step of the user runs after `save_cache`. The saved store would therefore not have the new packages. The key is immutable, so a later install could not replace that cache. The next job would get an exact hit and report `SETUP_VP_CACHE_HIT=true`. The runtime makes this decision, and the orb has no `when` condition for it. An `equal` condition matches only the literal `"false"`.

v1 caches dependencies only. The toolchain cache (`~/.vite-plus`, managed Node.js, and the package manager) is available only in the GitHub Action (#207, #209); GitLab and Azure do not have it. A CircleCI-only toolchain cache would make the portable integrations differ, and it would need a third phase (resolve, restore, install). Add it to all portable integrations in one later change.

## Testing

- `src/circleci/*.test.ts`: phase logic, key files, `$BASH_ENV` quoting with hostile values (quotes, newlines, `$()`).
- `src/circleci/template.test.ts`: the orb parameters match the GitLab inputs, no string parameter appears in `command:`, and the `setup-ref` default matches `package.json`.
- `circleci orb validate circleci/setup-vp.yml` and `circleci config process` on an example config in CI ([URL orbs](https://circleci.com/docs/orbs/author/create-test-and-use-url-orbs/)).
- `src/portable-bundles.test.ts`: add `dist/circleci/index.mjs`, and add the entry to `vite.config.ts`.
- E2E on real CircleCI. A PR run must pin two refs to the PR head commit SHA. The orb URL selects the orb YAML, and `setup-ref` selects `circleci/bootstrap.sh` and `dist/circleci/index.mjs`. Without `setup-ref`, the run uses the release-tag default and tests released runtime code, or fails before the first release that has CircleCI support. The GitLab E2E passes the reviewed SHA as `setup_ref` for the same reason. A branch ref is not sufficient, because CircleCI caches a fetched URL orb for 5 minutes. The implementation PR adds the run procedure and an example config to a CircleCI E2E section in [CONTRIBUTING.md](../CONTRIBUTING.md), as AGENTS.md requires for E2E procedures. The probe results in [Verification](#verification) come from a probe project in a personal CircleCI org; the E2E project location is an open question.

## Verification

From #227, plus items that the CircleCI docs do not answer:

- [x] **Install.** A Linux Docker job (`cimg/node:24.11`) and a macOS job (Xcode 27.2 image, `m4pro.medium`) install Vite+ with the orb and `setup-ref` pinned to 5ede423. A later step finds `vp` on `PATH` and reads `SETUP_VP_INSTALLED_VERSION`.
- [x] **Cache.** In the same jobs, a run with a new lockfile misses the exact key, restores the newest cache with the same scope prefix, reports `SETUP_VP_CACHE_HIT=false`, and saves a cache with the new key. The next run restores that cache and reports `SETUP_VP_CACHE_HIT=true`.
- [x] **Save with no install.** Probe runs on CircleCI Cloud, on four executors. The executors were Docker x86 and arm (`cimg/node:24.11`), Linux machine (`ubuntu-2404:current`), and macOS (Xcode 27.2 image, `m4pro.medium`):
  - The bug, with the orb at 2fc69aa: the job used `cache: true`, `run-install: "false"`, and a new lockfile. The first job restored an old cache through the prefix. It saved that cache with the new key before the manual install. The second job reported `SETUP_VP_CACHE_HIT=true`, and `npm ci --offline` failed with `ENOTCACHED`.
  - `save_cache` with a path that does not exist prints `Skipping cache save - none of these paths exist`. The step passes, the job continues, and a later job finds no cache for the key. The result is the same when `restore_cache` filled the path and a later step deleted it. The CircleCI docs do not describe this behavior, so the E2E config has two jobs for it.
  - `save_cache` with an empty directory stores a cache (119 B). An empty directory therefore does not prevent the save.
  - A second `save_cache` with an existing key prints `Skipping cache generation, cache already exists for key`. A restore then gives the first content.
  - `equal: ["false", << parameters.run-install >>]` removes a step only for the literal `"false"`. The values `"False"` and `"[]"` keep the step. `circleci-agent step halt` ends the job with success and skips all later steps. It therefore cannot skip one step.
  - With the orb at c4e2ed6, a job with no install saves no cache on all four executors. The result is the same for `run-install: "[]"`. A later job with an install saves the new key. After that, a job with `run-install: "false"` reports a hit, and `npm ci --offline` passes.
- [x] **Boolean parameters.** CircleCI Cloud renders a boolean parameter in a step `environment` as `1` for true, not as `true`. `circleci config process` shows `true`, so only a real run shows the value. The runtime accepts `1` and `true` for `cache`, `cache-save`, and `sfw`.
- [x] **Nested scripts.** Bash sources `$BASH_ENV` in each nested non-interactive script. With a full `PATH` value in `$BASH_ENV`, pyenv and rbenv init on the macOS image failed in each step after prepare (`pyenv-commands: command not found`), because their scripts lost the directory that the parent added to `PATH`. With the guarded lines in [Environment Export](#environment-export), the steps print no shell errors.
- [x] **Temporary directory on macOS.** `mktemp` gives a path under the `/var` symlink. Node.js resolves the symlink in `import.meta.url` but not in `process.argv[1]`, so the runtime must compare real paths to detect direct execution.
- [x] **Allow-list.** An org without a matching prefix gets a compile-time pipeline error on CircleCI Cloud: `Orb <url> is not permitted by the organization's URL orb allow-list.` CircleCI CLI 1.23.0 reports the same text from `circleci config validate`. The README quotes this text and links to the allow-list guide.
- [x] **Checksum of a generated file.** The official node orb copies the lockfile to `/tmp/node-project-lockfile` in a `run` step and uses `{{ checksum "/tmp/node-project-lockfile" }}` in `restore_cache` and `save_cache` ([install-packages.yml](https://raw.githubusercontent.com/CircleCI-Public/node-orb/master/src/commands/install-packages.yml), [determine-lockfile.sh](https://raw.githubusercontent.com/CircleCI-Public/node-orb/master/src/scripts/packages/determine-lockfile.sh)). CircleCI resolves templates during step execution, and the file must not change between restore and save ([configuration reference](https://circleci.com/docs/reference/configuration-reference/)). When no lockfile exists, the orb writes an empty file with `touch`. The behavior for a missing file and for `~` in the path is not documented, so the design always writes the file and uses no `~`.
- [x] **Parameter substitution.** With CircleCI CLI 1.23.0, `circleci config process` keeps a parameter with quotes, a colon, newlines, `$(...)`, backticks, and `${...}` as one literal `environment:` value, quoted or not. The compiler also expands `<< ... >>` inside the value: `<< pipeline.id >>` becomes the pipeline ID, and `<< parameters.x >>`, an unknown name, or an unclosed `<<` fails compilation. Users therefore cannot pass a literal `<<`. The README documents this limit. `save_cache` with `when: always` inside a `when` block also compiles.
- [x] **macOS.** Probe run on CircleCI Cloud (Xcode 27.2 image, `m4pro.medium`) and `cimg/node:24.11`, with a URL orb pinned to a commit SHA:
  - macOS steps run `/bin/bash --login -eo pipefail`; Linux steps run `/bin/bash -eo pipefail` (not a login shell).
  - `node` is on `PATH` in both. macOS uses nvm: `/Users/distiller/.nvm/versions/node/v26.13.0/bin/node`. The published 27.2 manifest says the default is v24.22.0, so the manifest does not match the running image. Do not depend on a specific image Node.js version.
  - Both executors source `$BASH_ENV` in later steps. A quoted value (`a b'c`) and a `PATH` prefix reach the next step.
  - A `PATH` entry from `$BASH_ENV` comes before the image `node` on both executors. On macOS the entry appears twice, before and after the profile entries (pyenv, rbenv, nvm). CircleCI therefore sources `$BASH_ENV` before and after the login profile, and the last source wins. The runtime must write idempotent exports, and a `node` shim from Vite+ wins over nvm.
  - A new allow-list entry did not apply to pipelines that started within about 2 minutes after it was added. The README tells users to wait a few minutes before they run the pipeline again.

## Rollout

1. Land the orb, the bootstrap, the runtime, the tests, and the README section.
2. Run the E2E project against the PR head SHA.
3. After the tag, run one consumer project with the public URL and the matching `setup-ref`.

## Open Questions

1. Resolved: the first E2E project was a personal project (`naokihaba/cci-probe`). A project that VoidZero maintains should not depend on a project that a person outside the company owns. A maintainer created the E2E project in a `voidzero-dev` CircleCI organization: [`voidzero-dev/setup-vp-circleci-test`](https://github.com/voidzero-dev/setup-vp-circleci-test).
