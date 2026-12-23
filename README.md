# setup-vp

GitHub Action, GitLab CI/CD remote template, Azure Pipelines step template, and CircleCI URL orb to set up [Vite+](https://viteplus.dev) (`vp`).

## Features

- Install Vite+ globally via official install scripts
- GitHub Action: optionally set up a specific Node.js version via `vp env use`
- GitHub Action: cache project dependencies with auto-detection of lock files
- Optionally run `vp install` after setup
- Optionally wrap `vp install` with [Socket Firewall Free (`sfw`)](https://docs.socket.dev/docs/socket-firewall-free) to block malicious dependencies
- Support for all major package managers (npm, pnpm, yarn, bun)
- GitLab CI/CD support through a reusable `include:remote` template
- Azure Pipelines support through a reusable step template and compiled runtime
- CircleCI support through a URL orb

## Versioning

Reference this action with an exact release tag, or a commit SHA:

```yaml
- uses: voidzero-dev/setup-vp@v1.23.1
```

Releases are listed on the [tags page](https://github.com/voidzero-dev/setup-vp/tags). [Renovate](https://docs.renovatebot.com/) and Dependabot can keep a pinned tag up to date.

> [!WARNING]
> The moving major tag `v1` is frozen at `v1.15.0` and no longer updated. Workflows that use `voidzero-dev/setup-vp@v1` keep working but stay on v1.15.0 and will not receive new releases: switch them to an exact version tag. The same applies to the GitLab and Azure templates; use an exact tag in the `include:remote` URL / repository `ref` and in `setup-ref` / `setupRef`.

## Usage

### Basic Usage

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
```

### With Node.js Version

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-version: "lts"
```

### With Node.js Version File

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-version-file: ".node-version"
```

### Keep the Runner's Node.js

The Vite+ installer enables its own Node.js version manager on CI. When
Node.js is managed elsewhere (`actions/setup-node`, Flox, mise, or the runner
image), disable it so `vp` and its shims use that Node.js:

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    with:
      node-version: 24
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-manager: false
```

### With Working Directory

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      working-directory: web
      node-version-file: ".nvmrc"
      cache: true
      run-install: true
```

### With Caching and Install

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-version: "lts"
      cache: true
      run-install: true
```

### Specific Version

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      version: "1.2.3"
      node-version: "lts"
      cache: true
```

### Use Package Managers Directly

Vite+ has built-in managed `npm`, `pnpm`, `yarn`, and `bun` commands.
By default, setup-vp enables these commands automatically in CI.
If your project uses an older Vite+ version, upgrade Vite+ to v0.3.1 or later.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
  - run: pnpm --version
```

### Version from `package.json` / Catalog

Keep a single source of truth for the Vite+ version by resolving it from the
checked-out project instead of duplicating it in the workflow.

By default, the action reads `vite-plus` from the project's `package.json`.
It uses an exact version or dist-tag directly. For a semver range in
`devDependencies` or `dependencies`, it checks the project's lockfile. For
example, if the range is `^0.2.0` and the lockfile pins `0.2.5`, the action
installs `0.2.5`. If it cannot resolve a version, it uses `latest`.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      cache: true
```

Set `version-file` to select a specific file. For an explicit `package.json`,
the action uses a locked version only if it belongs to the selected package
and satisfies its version range. This also applies to a range from a catalog.
If the action cannot resolve a version, it warns once and uses `latest`.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      version-file: package.json
      cache: true
```

The action looks for a lockfile in the directory that contains `package.json`
and then in each parent up to the workspace root. For example, with
`version-file: packages/app/package.json`, it uses the version locked for
`packages/app` in a shared pnpm or npm lockfile. An ancestor lockfile must
identify the selected package. Yarn Classic does not record workspace
membership, so a nested package needs its own `yarn.lock` or an explicit `version`.

Set `cache-dependency-path` to select a lockfile. The action resolves both
relative paths from `working-directory`. A lockfile in a child or sibling
project cannot supply the version for an explicit `package.json`.

Supported lockfiles are `pnpm-lock.yaml`, `package-lock.json`,
`npm-shrinkwrap.json`, `yarn.lock`, and the text `bun.lock`. The action
cannot read versions from the binary `bun.lockb`. It skips the lockfile for
transitive dependencies and non-registry sources such as `workspace:` and `file:`.

When the `package.json` entry is `catalog:` / `catalog:<name>`, it is resolved
through the nearest catalog source (searching upward from the manifest),
covering every package manager that implements the `catalog:` protocol:

```jsonc
// package.json
{
  "devDependencies": {
    "vite-plus": "catalog:",
  },
}
```

- **pnpm**: `pnpm-workspace.yaml`

  ```yaml
  catalog:
    vite-plus: 0.2.0
  ```

- **yarn** (>= 4.10): `.yarnrc.yml`

  ```yaml
  catalog:
    vite-plus: 0.2.0
  ```

- **bun**: root `package.json` (`catalog`/`catalogs`, top-level or under `workspaces`)

  ```jsonc
  {
    "workspaces": {
      "packages": ["packages/*"],
      "catalog": { "vite-plus": "0.2.0" },
    },
  }
  ```

For **npm** (no catalog feature) or any project that pins the version directly,
just declare an exact version (`"vite-plus": "0.2.0"`) and it is used as-is.

You can also point `version-file` directly at `pnpm-workspace.yaml` or
`.yarnrc.yml`. In that case, the default catalog entry must specify an exact
version or dist-tag. The action skips the lockfile for these files.
An explicit `version` always takes precedence over `version-file`.

### Advanced Run Install

`run-install` accepts a boolean, a single object, or a list of objects. Each object can contain `cwd` as a string and `args` as a list of strings. The action rejects unknown keys before installing Vite+.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-version: "lts"
      cache: true
      run-install: |
        - cwd: ./packages/app
          args: ['--frozen-lockfile']
        - cwd: ./packages/lib
```

### With Private Registry (GitHub Packages)

Set `registry-url` explicitly and pass `NODE_AUTH_TOKEN` via `env` to configure
authentication for that registry:

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      node-version: "lts"
      registry-url: "https://npm.pkg.github.com"
      scope: "@myorg"
    env:
      NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

Without `registry-url`, the action respects existing auth entries in the project
`.npmrc` and propagates their referenced environment variables. It does not
create token entries from registry URLs in repository files, even when
`NODE_AUTH_TOKEN` is set. Jobs that relied on automatic token entries must set
`registry-url` or supply an explicit auth entry:

```ini
@myorg:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

An explicit `registry-url` bypasses project `.npmrc` auth propagation in the
action. The package manager still reads the project `.npmrc` according to its
own configuration rules.

### With Socket Firewall Free (sfw)

Set `sfw: true` to wrap `vp install` with [Socket Firewall Free](https://docs.socket.dev/docs/socket-firewall-free). The action downloads the matching `sfw` binary from the upstream [releases](https://github.com/SocketDev/sfw-free/releases) (auto-detected per OS/arch, with musl support on Alpine) and runs `sfw vp install …` so the underlying npm / pnpm / yarn fetches are inspected before packages are installed. Works on Linux, macOS, and Windows:

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      sfw: true
      run-install: true
```

`sfw` is only applied when `run-install` is enabled; other `vp` commands (e.g. `vp env use`, `vp --version`) run unwrapped.

For Vite+ preview builds (`0.0.0-commit.<40-character SHA>`), setup-vp automatically disables `sfw`, even when it is enabled, and logs a warning. Dependency installation runs with plain `vp install`. This applies to GitHub Actions, GitLab CI/CD, and Azure Pipelines, including when `sfw` is already on `PATH`.

The action pins the `sfw` version it downloads so a re-run of the same commit gets the same binary.

#### Use an existing `sfw` installation

To manage `sfw` yourself, install it in an earlier step with [`socketdev/action`](https://github.com/SocketDev/action). When setup-vp finds `sfw` on `PATH`, it uses that executable without downloading or verifying it against the bundled release:

```yaml
steps:
  - uses: actions/checkout@v7
  # SHA-pinned; let Renovate bump it
  - uses: socketdev/action@<sha>
    with:
      mode: firewall-free
  - uses: voidzero-dev/setup-vp@v1.23.1
    with:
      sfw: true
      run-install: true
```

The action logs `Using existing sfw on PATH: …` when it finds your installation.

> [!NOTE]
> **macOS / Windows require Vite+ v0.1.23 or newer.** Earlier `vp` releases didn't honor `HTTPS_PROXY` / `SSL_CERT_FILE`, so `sfw vp install` failed the TLS handshake on macOS / Windows (it always worked on Linux). The action's default `version: latest` satisfies this; if you pin an older `vp` and enable `sfw` on macOS / Windows, the install will fail the handshake. On a runner architecture with no published `sfw` binary (e.g. `riscv64`), the action logs a warning and falls back to plain `vp install`.

### Alpine Container

Alpine Linux uses musl libc instead of glibc. Install compatibility packages before using the action:

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    container:
      image: alpine:3.25
    steps:
      - run: apk add --no-cache bash curl gcompat libstdc++
      - uses: actions/checkout@v7
      - uses: voidzero-dev/setup-vp@v1.23.1
```

### Matrix Testing with Multiple Node.js Versions

```yaml
jobs:
  test:
    strategy:
      matrix:
        node-version: ["22", "24", "26"]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: voidzero-dev/setup-vp@v1.23.1
        with:
          node-version: ${{ matrix.node-version }}
          cache: true
      - run: vp run test
```

## Inputs

| Input                   | Description                                                                                                        | Required | Default               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | -------- | --------------------- |
| `version`               | Version of Vite+ to install. Takes precedence over `version-file`                                                  | No       | auto / `latest`       |
| `version-file`          | Path to a file to resolve the Vite+ version from (`package.json`, `pnpm-workspace.yaml`, or `.yarnrc.yml`)         | No       |                       |
| `node-version`          | Node.js version to install via `vp env use`                                                                        | No       | Vite+ resolution      |
| `node-version-file`     | Path to file containing Node.js version (`.nvmrc`, `.node-version`, `.tool-versions`, `package.json`)              | No       |                       |
| `node-manager`          | Control Vite+'s Node.js manager: `false` keeps the runner's Node.js, `true` leaves the installer default unchanged | No       | Auto (on for CI)      |
| `package-manager`       | Opt out of management for all package managers or individual npm, pnpm, yarn, and bun families (Vite+ 0.3.1+)      | No       | Unset (enabled on CI) |
| `working-directory`     | Project directory used for relative paths, lockfile auto-detection, environment checks, and default install        | No       | Workspace root        |
| `run-install`           | Run `vp install` after setup. Accepts a boolean, a YAML object, or a list of objects with `cwd` and `args`         | No       | `true`                |
| `sfw`                   | Wrap `vp install` with [Socket Firewall Free](https://docs.socket.dev/docs/socket-firewall-free) (`sfw`)           | No       | `false`               |
| `cache`                 | Enable caching of project dependencies                                                                             | No       | `false`               |
| `cache-toolchain`       | Cache Vite+, managed Node.js, and the selected package manager in GitHub Actions. Requires exact versions          | No       | `false`               |
| `cache-save`            | Save enabled dependency and toolchain caches in the post action                                                    | No       | `true`                |
| `cache-prune`           | Remove unused packages from a pnpm store restored with a fallback key                                              | No       | `true`                |
| `cache-dependency-path` | Path to the lockfile for version resolution and cache key generation                                               | No       | Auto-detected         |
| `registry-url`          | Optional registry to set up for auth. Sets the registry in `.npmrc` and reads auth from `NODE_AUTH_TOKEN`          | No       |                       |
| `scope`                 | Optional scope for scoped registries. Falls back to repo owner for GitHub Packages                                 | No       |                       |

When `working-directory` is set, relative `run-install.cwd`, `node-version-file`, `version-file`, and `cache-dependency-path` values are resolved from that directory.

Omitting both `node-version` and `node-version-file` leaves the session without an override. With the Vite+ Node.js manager enabled, its shims search the current directory and its parents for `.node-version`, `package.json#devEngines.runtime`, `package.json#engines.node`, and `.nvmrc`, in that order. If the project does not declare a version, Vite+ uses the user-level default. Set this default with `vp env default <version>`. If no user-level default exists, Vite+ uses the latest LTS release.

For Vite+ releases that support an installer Node override, setup-vp also reads these project declarations before installation. It passes the selected version to the installer to avoid a second Node download when that version supports both the CLI and its installation dependencies. Without a selection, or when that version is incompatible, installation uses LTS. Older Vite+ installers retain their existing behavior.

`working-directory` applies to the action. Each later workflow step keeps its own working directory. Vite+ searches for Node.js version sources from each command's current working directory. For a subproject, set `working-directory` on the step that runs `node` or `vp`.

`node-manager: false` runs `vp env off node` (Vite+ 0.3.1+; `vp env off` on older versions), so `vp` commands prefer the Node.js already on `PATH`. It cannot be combined with `node-version` or `node-version-file`.

`package-manager` controls Vite+'s package-manager management independently of `node-manager`. When omitted, it leaves the installer default unchanged (enabled on CI) and runs no environment-mode commands. Set it to `false` to run `vp env off pm` and prefer system package managers, or provide a mapping:

```yaml
- uses: voidzero-dev/setup-vp@v1.23.1
  with:
    node-manager: false
    package-manager: |
      pnpm: true
      bun: false
```

Supported keys are `npm`, `pnpm`, `yarn`, and `bun`, with boolean values. Only `false` entries change modes; `true` and unspecified entries leave the installer default unchanged. These settings change resolution mode; they do not uninstall package managers or disable `run-install`.

Separate package-manager modes require Vite+ 0.3.1+. Any explicit configuration, including `true` or an empty mapping, fails with a version requirement error on older versions. Leave the input unset to use older Vite+ versions.

## Outputs

| Output                      | Description                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `version`                   | The installed version of Vite+                                                       |
| `cache-hit`                 | Boolean indicating if cache was restored                                             |
| `toolchain-cache-hit`       | Whether an exact toolchain cache passed validation (`true` or `false`, when enabled) |
| `package-manager-cache-hit` | Whether the selected package manager passed cache validation (when enabled)          |
| `node-version`              | The Node.js version Vite+ resolved, such as `24.20.0`                                |
| `package-manager`           | The package manager Vite+ resolved, such as `pnpm` or `bun`                          |
| `package-manager-version`   | The version of that package manager, such as `10.33.0`                               |

The last three come from `vp env current --json` in `working-directory` at the end of setup. They require Vite+ 0.3.1+ and are `unknown` on older versions or when Vite+ reports no value. With `node-manager: false`, `node-version` is the version of the Node.js found on `PATH`.

## Caching

### Reuse an installed version

On runners that retain the Vite+ installation, the GitHub Action reuses an
active exact version when its files and shims pass the reuse checks and Node.js
and package-manager management are enabled. This applies to versions that support
`VP_DUMP_DIRS` (`0.3.0` and later). The action still applies requested management
opt-outs, sets up Node.js, and runs the remaining steps.

The action runs the installer when it needs to change versions or repair the
installation. It also runs the installer for dist-tags such as `latest`, version
ranges, preview builds, and older releases. Reuse works with `cache: false` and
does not restore an installation onto a fresh runner.

### Toolchain cache (GitHub Actions)

Set `cache-toolchain: true` to cache the versioned Vite+ payload and the selected
Node.js runtime. It also caches the package manager selected for `working-directory`.
This cache is independent of the project dependency cache. It
can restore these files onto a fresh runner before the installer runs.

Use an exact Vite+ version with native self-setup support, or a preview version
with a full commit SHA. Releases without native self-setup support use the normal
installer and are not saved. The selected Node.js version must also be exact,
such as `22.23.1`.
The action reads Node.js from `node-version`, `node-version-file`, or the project
declarations described above. Moving versions such as `latest`, `lts`, and `22`,
disabled Node.js management, and local installer overrides skip this cache.

The cache key includes the OS, architecture, Linux libc, both versions, installation
path, npm registry, and Node.js mirror. There are no fallback keys. On a validated
cache hit with no active installation, the cached CLI runs its native setup to
create links and apply the current configuration. This avoids downloading and
running a shell installer. Other cases use the normal installer, including a
failed native setup. Configuration, credentials, project dependencies, package
stores, and other Node.js versions are not in this cache.

The action checks restored versions, installation paths, dependencies, and the
native binding. An invalid or unavailable cache falls back to installation. If
either version directory already exists, the action skips restoration to preserve
the files on persistent runners. Cache upload time can exceed the saved setup
time for short jobs; measure both setup and the post action for your workload.

This input is available only in the GitHub Action. GitLab and Azure retain their
existing dependency cache behavior.

The selected managed `pnpm`, `yarn`, `npm`, or `bun` installation uses a separate
archive under the same `cache-toolchain` input. The action asks
`vp env current --json` for the exact version and installation path after setup,
then restores the archive before dependency cache discovery or `vp install`.
A package-manager version change can reuse the Vite+/Node.js archive.

The package-manager key includes the toolchain identity, manager name, resolved
version, and a hash of npm configuration. Configuration files and credentials
are not in the archive. System managers, Node.js bundled npm, unresolved versions,
and unsupported layouts skip this archive. Bundled npm is already in the Node.js
runtime archive. An existing installation is preserved. Invalid archives fall
back to normal installation. The post action saves only complete installations;
`run-install: false` does not install a manager just to fill its cache.

`toolchain-cache-hit` continues to report the Vite+/Node.js archive.
`package-manager-cache-hit` reports the separate manager archive. Both archives
follow `cache-save`, and uploads run in parallel with dependency cache uploads.

#### Toolchain cache storage

For Vite+ `1.3.0` and Node.js `22.23.1`, the
[hosted measurements](https://github.com/voidzero-dev/setup-vp/actions/runs/39186095114)
show these compressed archive sizes per cache entry:

| Runner            | Compressed toolchain cache |
| ----------------- | -------------------------: |
| Linux x64 (glibc) |               About 88 MiB |
| macOS ARM64       |               About 82 MiB |
| Windows x64       |               About 74 MiB |

One entry for each platform totals about **244 MiB (0.24 GiB)**. These figures
describe storage in GitHub's cache service. Extracted files require more disk
space on the runner. Sizes vary with the toolchain versions and platform.
The selected package manager adds one archive per key; its size depends on the
manager, version, and platform. The figures above exclude that archive.

For `pnpm@12.7.0`, the
[hosted measurements](https://github.com/voidzero-dev/setup-vp/actions/runs/39227680298)
show these additional compressed archive sizes:

| Runner            | Package manager archive |
| ----------------- | ----------------------: |
| Linux x64 (glibc) |                20.6 MiB |
| macOS ARM64       |                17.8 MiB |
| Windows x64       |                20.1 MiB |

One entry per platform adds about **59 MiB**. Other managers and versions can
have different sizes. A package-manager key change creates a new manager
archive and can reuse the existing Vite+/Node.js archive.

A cache hit reuses an existing entry without uploading another copy. Each new
Vite+/Node.js cache key stores a complete archive of both tools, even when only
one version changes. Different keys and GitHub branch or pull request scopes can
retain separate entries. See [GitHub's cache scope rules](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache).

The project dependency cache (`cache: true`) uses additional storage that depends
on the project's packages. Both caches count toward the repository's
[GitHub Actions cache limit](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#usage-limits-and-eviction-policy),
which defaults to 10 GB. To limit new entries, [save caches only from the default
branch](#control-cache-saving), or use `cache-save: false` to restore without
uploading.

### Dependency Cache

When `cache: true` is set, the action additionally caches project dependencies by auto-detecting your lock file:

| Lock File           | Package Manager | Cache Directory |
| ------------------- | --------------- | --------------- |
| `pnpm-lock.yaml`    | pnpm            | pnpm store      |
| `bun.lockb`         | bun             | bun cache       |
| `bun.lock`          | bun             | bun cache       |
| `package-lock.json` | npm             | npm cache       |
| `yarn.lock`         | yarn            | yarn cache      |

The dependency cache key format is: `vite-plus-{OS}-{arch}-{pm}-{lockfile-hash}`

When `working-directory` is set, lockfile auto-detection runs in that directory.

When `cache-dependency-path` points to a lock file in a subdirectory, the action resolves the package-manager cache directory from that lock file's directory.

### Prune the pnpm store

With `cache: true`, a lock file change can cause GitHub Actions to restore an older pnpm store with a fallback key. By default, the post action runs `vp pm cache clean` (`pnpm store prune`) to remove unused packages before saving the new cache.

Pruning requires [pnpm 12.16.0 or later](https://pnpm.io/blog/releases/12.16.0#store) and a full install from a store outside the project directory. The action skips pruning if any `run-install` entry uses `--filter`, `--filter-prod`, or `-F`.

The action checks that the lock file still matches the original cache key and that pnpm installed every project in it. This includes manual installs after `run-install: false`. If either check fails, the action saves the store without pruning. This protects dependencies when a job changes versions or a sparse checkout omits a workspace package.

The action skips pruning on an exact cache hit, a cache miss, or `cache-save: false`. If pruning fails, the action warns and still tries to save the cache.

Set `cache-prune: false` to keep unused packages, for example on a self-hosted runner that shares a store across jobs.

```yaml
with:
  cache: true
  cache-prune: false
```

### Control cache saving

Set `cache-save: false` to restore existing caches without writing new caches.
The `cache` and `cache-toolchain` inputs independently enable their respective
caches. When both caches need uploads, the post action saves them concurrently
and waits for both operations. The following table applies to either switch:

| Cache switch | `cache-save`      | Restore | Save |
| ------------ | ----------------- | ------- | ---- |
| `false`      | Any value         | No      | No   |
| `true`       | Omitted or `true` | Yes     | Yes  |
| `true`       | `false`           | Yes     | No   |

For example, this workflow restores caches on every run but saves them only from the `main` branch:

```yaml
- uses: voidzero-dev/setup-vp@v1.23.1
  with:
    cache: true
    cache-save: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}
```

Disabling cache saving does not change `cache-hit` or `toolchain-cache-hit`.
Each output reports whether the action restored its corresponding cache.

## GitLab CI/CD

setup-vp also provides a GitLab CI/CD remote template hosted from this GitHub repository. Because this repository is not a GitLab CI/CD component project, GitLab users should load it with `include:remote` instead of `include:component`.

### Basic GitLab Usage

Use an exact release tag in the `include:remote` URL, and pin `setup-ref` to the same tag so the bootstrap and compiled runtime are downloaded from the same version as the included template:

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"
    inputs:
      setup-ref: "v1.23.1"

test:
  extends: .setup-vp
  image: node:24
  script:
    - vp run test
```

### With GitLab Inputs

String inputs are passed as literal environment values. Quotes, dollar signs, and multiline values do not become shell commands. Inputs take precedence over the corresponding `SETUP_VP_*` variables when you extend `.setup-vp` or `.setup-vp-cached`; use `.setup-vp-bootstrap` directly to configure setup through variables instead.

`setup-ref` accepts ASCII letters, digits, underscores, and hyphens, with single dots or slashes between these groups (for example, `v1.23.1` or `refs/tags/v1.23.1`). The templates and bootstrap scripts reject other values before downloading executable files. The same validation applies to `SETUP_VP_SETUP_REF` when using `.setup-vp-bootstrap` directly. Keep this value under maintainer control because it selects code that runs on the runner.

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"
    inputs:
      setup-ref: "v1.23.1"
      version: "latest"
      working-directory: "web"
      run-install: "true"

test:
  extends: .setup-vp
  image: node:24
  script:
    - vp run test
```

### With Existing GitLab `before_script`

GitLab replaces array keywords such as `before_script` when a job uses `extends`; it does not append them. If the job already needs setup commands, reference `.setup-vp-bootstrap` explicitly before the job-specific commands and configure setup-vp with variables:

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"

test:
  image: node:24
  variables:
    SETUP_VP_VERSION: "latest"
    SETUP_VP_RUN_INSTALL: "true"
    SETUP_VP_SETUP_REF: "v1.23.1"
  before_script:
    - !reference [.setup-vp-bootstrap, before_script]
    - npm config set //registry.example.com/:_authToken "$NODE_AUTH_TOKEN"
    - corepack enable
  script:
    - vp run test
```

Use the same pattern when the project has `default:before_script`; put the shared setup commands in each job that needs them instead of relying on `.setup-vp` to append to the default array. The bootstrap variables match the GitLab inputs with `SETUP_VP_` prefixes, for example `SETUP_VP_WORKING_DIRECTORY`, `SETUP_VP_SFW`, `SETUP_VP_REGISTRY_URL`, and `SETUP_VP_SCOPE`.

### Advanced GitLab Run Install

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"
    inputs:
      setup-ref: "v1.23.1"
      run-install: |
        - cwd: ./packages/app
          args: ['--frozen-lockfile']
        - cwd: ./packages/lib

test:
  extends: .setup-vp
  image: node:24
  script:
    - vp run test
```

### With GitLab Socket Firewall Free (sfw)

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"
    inputs:
      setup-ref: "v1.23.1"
      sfw: true
      run-install: "true"

test:
  extends: .setup-vp
  image: node:24
  script:
    - vp run test
```

### With Private Registry

Pass `NODE_AUTH_TOKEN` as a GitLab CI/CD variable and set `registry-url` when the job needs an authenticated npm registry:

```yaml
include:
  - remote: "https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/gitlab/setup-vp.yml"
    inputs:
      setup-ref: "v1.23.1"
      registry-url: "https://npm.pkg.github.com"
      scope: "@myorg"

test:
  extends: .setup-vp
  image: node:24
  variables:
    NODE_AUTH_TOKEN: "$NPM_TOKEN"
  script:
    - vp run test
```

### GitLab Inputs

| Input                   | Description                                                                                                                                                                                                 | Default               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `version`               | Explicit Vite+ version or dist-tag; empty auto-detects from the project                                                                                                                                     | Auto-detected         |
| `version-file`          | Read Vite+ from `package.json`, `pnpm-workspace.yaml`, or `.yarnrc.yml`                                                                                                                                     |                       |
| `node-version`          | Node.js version selected with `vp env use`                                                                                                                                                                  |                       |
| `node-version-file`     | Read Node.js from `.nvmrc`, `.node-version`, `.tool-versions`, or `package.json`                                                                                                                            |                       |
| `cache-dependency-path` | Lock file relative to `working-directory`; otherwise auto-detect                                                                                                                                            |                       |
| `cache-policy`          | Native policy for `.setup-vp-cached`: `pull-push` or restore-only `pull`                                                                                                                                    | `pull-push`           |
| `cache-namespace`       | Cache partition; set an OS/architecture label to share across compatible runners                                                                                                                            | `$CI_RUNNER_ID`       |
| `working-directory`     | Project directory used for relative paths and default `vp install` execution                                                                                                                                | `.`                   |
| `run-install`           | String input for `vp install` after setup. Use `"true"`/`"false"` or a YAML object/list with `cwd`/`args`                                                                                                   | `true`                |
| `sfw`                   | Wrap `vp install` with [Socket Firewall Free](https://docs.socket.dev/docs/socket-firewall-free)                                                                                                            | `false`               |
| `node-manager`          | String input: `"false"` keeps the runner image's Node.js (disables Node.js management after installation); `"true"` leaves the installer default unchanged; empty lets the installer decide (enabled on CI) |                       |
| `package-manager`       | String input: `"true"`, `"false"`, or a YAML mapping of npm, pnpm, yarn, and bun to booleans (Vite+ 0.3.1+)                                                                                                 | Unset (enabled on CI) |
| `registry-url`          | Optional registry URL to write to a temporary `.npmrc`                                                                                                                                                      |                       |
| `scope`                 | Optional scope for authenticating against scoped registries                                                                                                                                                 |                       |
| `setup-ref`             | setup-vp ref used to download the GitLab bootstrap and compiled runtime. Always set it to the same tag as the remote URL; the default is the latest release when the template was published                 | `v1.23.1`             |

### GitLab Caching and Outputs

GitLab caching and outputs require `v1.21.0` or newer. Use the same version for the remote template and `setup-ref`.

Extend `.setup-vp-cached` to restore and save dependency data and the pinned `sfw` binary through GitLab's native cache. The runtime checks the SFW binary against its pinned SHA-256 digest and runs it from a private temporary directory. It replaces an invalid cached binary with a verified download. The runtime copies restored data from `.setup-vp-cache/` into the directory reported by `vp pm cache dir`. It saves a snapshot after setup and again in `after_script`, so packages added by later job scripts are included.

Set the include input `cache-policy: pull` to restore without uploading a cache. GitLab restores before setup, so this policy must be set in YAML, not changed during a script. Cache snapshots separate OS, architecture, and package manager; the exact lock-file hash determines `SETUP_VP_CACHE_HIT`. A compatible snapshot from an older lock file can still supply packages on a miss.

By default, you get a separate cache key for each runner. Set the include input `cache-namespace: linux-amd64` to share caches across runners with that OS and architecture. Use distinct labels for other platforms. Keep the default if you cannot guarantee that runners in a shared namespace use compatible platforms. Set this input in YAML; a script runs after cache restoration.

```yaml
test:
  extends: .setup-vp-cached
  image: node:24
  script:
    - vp run test
    - echo "$SETUP_VP_INSTALLED_VERSION / $SETUP_VP_CACHE_HIT"
    - echo "$SETUP_VP_INSTALLED_NODE_VERSION / $SETUP_VP_PACKAGE_MANAGER_NAME $SETUP_VP_PACKAGE_MANAGER_VERSION"
  artifacts:
    reports:
      dotenv: .setup-vp-outputs.env
```

On refs containing these changes, `SETUP_VP_INSTALLED_NODE_VERSION`, `SETUP_VP_PACKAGE_MANAGER_NAME`, and `SETUP_VP_PACKAGE_MANAGER_VERSION` match the GitHub `node-version`, `package-manager`, and `package-manager-version` outputs, including the Vite+ 0.3.1 requirement and the `unknown` fallback.

The output variables are available in the current job. The optional dotenv report passes them to downstream jobs; it contains no auth tokens. Keep `.setup-vp-cache/` as the only cache path. The generated `.setup-vp-runtime.mjs` and `.setup-vp-cache-state.json` support post-job saving and must not be cached. If you replace `after_script`, include `!reference [.setup-vp-cached, after_script]` in your own array. Override the job's native `cache` mapping when you need different keys or additional cache paths. [GitLab cache behavior](https://docs.gitlab.com/ci/caching/)

### GitLab Windows Runners

Include `gitlab/setup-vp-windows.yml` instead of `gitlab/setup-vp.yml` on a PowerShell runner with Node.js available. It exposes the same inputs, `.setup-vp`, `.setup-vp-bootstrap`, and `.setup-vp-cached` jobs. The PowerShell bootstrap uses the shared installer and exports environment variables for subsequent commands. Use only one of the two templates in a pipeline.

### GitLab Notes

- Use an exact release tag such as `v1.23.1` in the remote URL. Do not use `main` (mutable) or `v1` (frozen at v1.15.0, no longer updated).
- Always pin `setup-ref` to the same tag or commit SHA as the remote URL, so the compiled runtime matches the included template.
- Quote GitLab string inputs such as `run-install: "false"`; unquoted booleans are rejected by GitLab before the setup runtime can parse them.
- GitLab 17.9+ users can add `integrity` to pin the remote file hash.
- The template expects a Unix-like runner image with Node.js, `bash`, and either `curl` or `wget`.
- Node.js must be available to start the bootstrap. Set `node-version` or `node-version-file` to select the project runtime with `vp env use`. Neither can be combined with `node-manager: "false"`; omit both to retain Vite+'s normal project-based resolution.
- Vite+ version precedence matches GitHub Actions: explicit `version`, explicit `version-file`, project package/catalog pin, lockfile, then `latest`. Paths are relative to `working-directory`. An unresolvable explicit `version-file` warns and falls back to `latest`.
- Without `registry-url`, existing project `.npmrc` auth entries and referenced token variables are preserved. Registry URLs in repository files do not receive automatic token entries. Set `registry-url` to generate auth configuration for a registry.

## Azure Pipelines

setup-vp also provides an Azure Pipelines step template hosted from this GitHub repository.

### Basic Azure Usage

Create a GitHub service connection named `github`, then reference the template from this repository:

```yaml
resources:
  repositories:
    - repository: setupVp
      type: github
      endpoint: github
      name: voidzero-dev/setup-vp
      ref: refs/tags/v1.23.1

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self

  - template: azure/setup-vp.yml@setupVp
    parameters:
      setupRef: v1.23.1
      nodeVersion: 24.x
      cache: true
      runInstall: true

  - script: vp run test
```

Pin `ref` and `setupRef` to the same exact tag or commit SHA. Do not use the `v1` tag: it is frozen at v1.15.0 and no longer updated.

`setupRef` accepts ASCII letters, digits, underscores, and hyphens, with single dots or slashes between these groups (for example, `v1.23.1` or `refs/tags/v1.23.1`). Other values fail before any bootstrap download. Keep this parameter under maintainer control because it selects code that runs on the agent.

### Azure Parameters

| Parameter              | Default               | Description                                                                                                                                                                   |
| ---------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`              | Auto-detected         | Explicit Vite+ version/dist-tag; empty uses the same resolution rules as GitHub and GitLab.                                                                                   |
| `versionFile`          |                       | Vite+ version file relative to `workingDirectory`.                                                                                                                            |
| `nodeVersionFile`      |                       | Node.js version file relative to `workingDirectory`.                                                                                                                          |
| `bootstrapNodeVersion` | `24.x`                | Passed to `UseNode@1` to start the setup runtime; empty uses the agent's existing Node.js.                                                                                    |
| `stepName`             | `setupVp`             | Prefix for named finalize tasks and their output variables. Use a unique prefix for each template invocation.                                                                 |
| `workingDirectory`     | `.`                   | Project directory for lock detection and default `vp install`.                                                                                                                |
| `runInstall`           | `true`                | Run `vp install`; accepts boolean or object/list with `cwd` and `args`.                                                                                                       |
| `sfw`                  | `false`               | Wrap `vp install` with Socket Firewall Free.                                                                                                                                  |
| `authEnv`              | `{}`                  | Extra environment mappings for custom registry secrets, such as `{ PRIVATE_TOKEN: "$(PRIVATE_TOKEN)" }`.                                                                      |
| `registryUrl`          |                       | Optional registry URL for a temporary `.npmrc`.                                                                                                                               |
| `scope`                |                       | Optional npm registry scope.                                                                                                                                                  |
| `setupRef`             | `v1.23.1`             | Ref used to download bootstrap scripts and `dist/azure/index.mjs`. Always set it to the same tag as `ref`; the default is the latest release when the template was published. |
| `nodeVersion`          |                       | Select Node.js with `vp env use`; takes precedence over `nodeVersionFile`.                                                                                                    |
| `nodeManager`          |                       | Control Vite+'s Node.js manager: `false` keeps the agent's Node.js (e.g. from `UseNode@1`); `true` leaves the installer default unchanged; empty lets the installer decide.   |
| `packageManager`       | Unset (enabled on CI) | Boolean or object mapping npm, pnpm, yarn, and bun to booleans (Vite+ 0.3.1+). Only false entries change modes.                                                               |
| `cache`                | `false`               | Enable Azure `Cache@2` around the package-manager cache directory.                                                                                                            |
| `cacheDependencyPath`  |                       | Explicit lock file relative to `workingDirectory`; otherwise auto-detect.                                                                                                     |

On refs containing these changes, `nodeVersion` selects the managed project runtime. Use `bootstrapNodeVersion` for the previous `UseNode@1` behavior, including when `nodeManager: "false"`. Explicit Node selection conflicts with `nodeManager: "false"`. The setup runtime keeps its bootstrap Node executable across phases.

### Azure Job Variables

| Variable                           | Purpose                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `SETUP_VP_INSTALLED_VERSION`       | Installed global Vite+ version (`unknown` when parsing fails).                    |
| `SETUP_VP_CACHE_HIT`               | `true`, `inexact`, or `false` from `Cache@2` when caching is enabled.             |
| `SETUP_VP_INSTALLED_NODE_VERSION`  | Node.js version resolved by `vp env current` (Vite+ 0.3.1+, otherwise `unknown`). |
| `SETUP_VP_PACKAGE_MANAGER_NAME`    | Package manager resolved by `vp env current` (Vite+ 0.3.1+, otherwise `unknown`). |
| `SETUP_VP_PACKAGE_MANAGER_VERSION` | Version of that package manager (Vite+ 0.3.1+, otherwise `unknown`).              |

`vp`, `NPM_CONFIG_USERCONFIG`, and `PNPM_CONFIG_USERCONFIG` are available to later steps in the same job. Define `NODE_AUTH_TOKEN` as an Azure secret pipeline variable when private registry auth is required; the template maps it into both finalize tasks.

Finalize tasks also expose `version`, `cacheHit`, `nodeVersion`, `packageManager`, and `packageManagerVersion` as named outputs. Use `$(setupVpUnix.version)` on Linux/macOS or `$(setupVpWindows.version)` on Windows; `stepName` changes the prefix. `cacheHit` is `true` only for an exact match, while the job variable retains Azure's `inexact` value. Cross-job consumers use Azure's `dependencies.<job>.outputs['setupVpUnix.version']` syntax. [Azure output variables](https://learn.microsoft.com/en-us/azure/devops/pipelines/process/set-variables-scripts?view=azure-devops)

Without `registryUrl`, the runtime preserves existing project `.npmrc` auth entries but does not generate token entries for its registry URLs. Set `registryUrl` to generate auth configuration for a registry. Referenced custom token variables are propagated as secret pipeline variables, not public outputs. Pass custom secret mappings through `authEnv`, for example `authEnv: { CUSTOM_TOKEN: "$(CUSTOM_TOKEN)" }`. Azure does not automatically put secret pipeline variables in task environments.

### Azure Notes

- The template supports Microsoft-hosted Linux, macOS, and Windows agents.
- `Cache@2` restores before `vp install` and saves automatically in a post-job step. It has no supported restore-only input, so Azure does not expose GitHub's `cache-save` control. [Azure pipeline caching](https://learn.microsoft.com/en-us/azure/devops/pipelines/release/caching?view=azure-devops)
- When `sfw` is enabled for an install, a separate native cache reuses its version/platform-specific binary after a SHA-256 check. All portable runtimes support full YAML install entries and retry the known `sfw` command-lookup failure once.
- Missing lock files or cache paths degrade to a warning and `SETUP_VP_CACHE_READY=false` instead of failing setup.
- For Azure Artifacts feeds, compose with Azure's `npmAuthenticate` task and/or pass `registryUrl` plus `NODE_AUTH_TOKEN`.

## CircleCI

setup-vp also provides a CircleCI [URL orb](https://circleci.com/docs/orbs/use/managing-url-orbs-allow-lists/) hosted from this GitHub repository. It supports Linux and macOS executors on CircleCI cloud.

### Basic CircleCI Usage

An organization admin must first allow the orb URL. Open **Organization Settings > Orbs** and add an **Allowed URL Orb prefix**: `https://raw.githubusercontent.com/voidzero-dev/setup-vp/` with **Auth** `None`. A new entry can take a few minutes to apply. Without it, the pipeline fails with `Orb <url> is not permitted by the organization's URL orb allow-list.`

```yaml
version: 2.1

orbs:
  setup-vp: https://raw.githubusercontent.com/voidzero-dev/setup-vp/v1.23.1/circleci/setup-vp.yml

jobs:
  test:
    docker:
      - image: cimg/node:24.11
    steps:
      - checkout
      - setup-vp/setup:
          setup-ref: v1.23.1
          node-version: "24"
          cache: true
      - run: vp run test

workflows:
  test:
    jobs: [test]
```

Pin the orb URL and `setup-ref` to the same exact tag or commit SHA. The orb cannot read its own URL, so `setup-ref` selects the bootstrap script and the runtime bundle separately. CircleCI caches a URL orb for 5 minutes; a branch name in the URL can give a stale orb.

The executor needs Bash, Node.js, and `curl` or `wget`. `cimg/node` and the macOS Xcode images meet this. `cimg/base` has no Node.js, and Alpine images need `bash` installed. Run `checkout` before `setup-vp/setup`.

### CircleCI Parameters

| Parameter               | Default               | Description                                                                                                     |
| ----------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `version`               | Auto-detected         | Explicit Vite+ version/dist-tag; empty uses the same resolution rules as GitHub and GitLab.                     |
| `version-file`          |                       | Vite+ version file relative to `working-directory`.                                                             |
| `node-version`          |                       | Select Node.js with `vp env use`; takes precedence over `node-version-file`.                                    |
| `node-version-file`     |                       | Node.js version file relative to `working-directory`.                                                           |
| `working-directory`     | `.`                   | Project directory for lock detection and default `vp install`.                                                  |
| `run-install`           | `"true"`              | Run `vp install`; a string with `"true"`, `"false"`, or a YAML object/list with `cwd` and `args`.               |
| `sfw`                   | `false`               | Wrap `vp install` with Socket Firewall Free.                                                                    |
| `package-manager`       | Unset (enabled on CI) | `"true"`, `"false"`, or a YAML mapping of npm, pnpm, yarn, and bun to booleans (Vite+ 0.3.1+).                  |
| `node-manager`          |                       | `"false"` keeps the executor image's Node.js; `"true"` or empty leaves the installer default unchanged.         |
| `registry-url`          |                       | Optional registry URL for a temporary `.npmrc`. The token comes from `NODE_AUTH_TOKEN`.                         |
| `scope`                 |                       | Optional npm registry scope.                                                                                    |
| `cache`                 | `false`               | Cache package-manager data with `restore_cache` and `save_cache`.                                               |
| `cache-save`            | `true`                | Save the cache after `vp install`; `false` restores without saving.                                             |
| `cache-dependency-path` |                       | Explicit lock file relative to `working-directory`; otherwise auto-detect.                                      |
| `setup-ref`             | `v1.23.1`             | Ref used to download `circleci/bootstrap.sh` and `dist/circleci/index.mjs`. Always set it to the orb URL's ref. |

Parameter values cannot contain `<<`. The CircleCI compiler expands `<< ... >>` inside values and rejects an unclosed `<<`.

### CircleCI Job Variables

Later steps in the same job can use `vp` and these variables:

| Variable                           | Purpose                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `SETUP_VP_INSTALLED_VERSION`       | Installed global Vite+ version (`unknown` when parsing fails).                    |
| `SETUP_VP_CACHE_HIT`               | `true` when the restored cache matches the lock file, otherwise `false`.          |
| `SETUP_VP_INSTALLED_NODE_VERSION`  | Node.js version resolved by `vp env current` (Vite+ 0.3.1+, otherwise `unknown`). |
| `SETUP_VP_PACKAGE_MANAGER_NAME`    | Package manager resolved by `vp env current` (Vite+ 0.3.1+, otherwise `unknown`). |
| `SETUP_VP_PACKAGE_MANAGER_VERSION` | Version of that package manager (Vite+ 0.3.1+, otherwise `unknown`).              |

### CircleCI Notes

- The orb writes to `$BASH_ENV`, so later steps must run in Bash to see `vp` and the variables.
- With `cache: true`, the orb stores cache files in `/tmp/setup-vp-circleci/`. You can run `vp check` without changing `.gitignore`.
- The cache key contains the OS, the architecture, the lock-file type, and the lock-file hash. A changed lock file restores the newest cache for the same OS, architecture, and lock-file type, then saves a new one. Without a lock file, setup continues with a warning and no dependency cache.
- Setup saves the cache only after its own `vp install`. With `run-install: "false"`, setup restores the cache and does not save it, because CircleCI cannot replace a saved cache after a later install step.
- For a private registry, set `registry-url` and provide `NODE_AUTH_TOKEN` through a [context](https://circleci.com/docs/guides/security/contexts/) or a project environment variable. The orb does not copy the token to `$BASH_ENV`. Without `registry-url`, existing project `.npmrc` auth entries are preserved.
- Windows executors, CircleCI server, and the toolchain cache are not supported.

## Example Workflow

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: voidzero-dev/setup-vp@v1.23.1
        with:
          node-version: "lts"
          cache: true

      - run: vp run build

      - run: vp run test
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, tests, integration design, and release instructions.

## Feedback

If you have any feedback or issues, please [submit an issue](https://github.com/voidzero-dev/setup-vp/issues).

## License

[MIT](LICENSE)
