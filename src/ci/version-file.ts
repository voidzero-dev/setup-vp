import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { isValidRange } from "verkit";
import { parse as parseYaml } from "yaml";
import { DISPLAY_NAME, PACKAGE_NAME } from "./types.js";
import { hasField, stringField } from "./object.js";
import { isWithin, resolvePath } from "./project.js";
import { createLockfileResolver } from "./lockfile-version.js";
import type { ResolutionContext } from "./resolution.js";

const NON_REGISTRY_SPEC_RE = /[:/@\\]/;
const VERSION_PREFIX_RE = /^v(?=\d)/;
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;
const DIST_TAG_RE = /^[A-Za-z][0-9A-Za-z._-]*$/;

const CATALOG_PREFIX = "catalog:";

// package.json fields checked for the vite-plus spec, in priority order.
// devDependencies is first: vite-plus is a dev toolchain, so that is its
// canonical home (it only differs from dependencies if a project lists it in
// both). Only fields that record the version a project installs are considered:
// peerDependencies is a compatibility range (not an installed version) and
// optionalDependencies is not where a build toolchain belongs.
const DEP_FIELDS = ["devDependencies", "dependencies"] as const;

// YAML files that can hold a `catalog:` protocol definition. pnpm reads only
// pnpm-workspace.yaml (there is no `.yml` variant); yarn (>= 4.10) uses
// .yarnrc.yml. Both share the same top-level `catalog:` / `catalogs:` shape. bun
// keeps catalogs in the root package.json instead (handled during the walk).
const YAML_CATALOG_SOURCES = ["pnpm-workspace.yaml", ".yarnrc.yml"];

interface Inputs {
  readonly version?: string;
  readonly versionFile?: string;
  readonly cacheDependencyPath?: string;
}

interface VersionSpec {
  version: string | undefined;
  direct: boolean;
}

export interface VersionResolver {
  resolveVitePlusVersion: (inputs: Inputs, projectDir: string) => string;
  resolveVitePlusVersionFile: (filePath: string, baseDir?: string) => string;
  tryResolveVitePlusVersionFile: (
    filePath: string,
    baseDir?: string,
    cacheDependencyPath?: string,
  ) => string | undefined;
  tryResolveVitePlusVersionFromProject: (projectDir: string) => string | undefined;
}

export function createVersionResolver(context: ResolutionContext): VersionResolver {
  const { getWorkspaceDir, info, debug, warning } = context;
  const { tryResolveVitePlusVersionFromLockfile } = createLockfileResolver(context);

  // An explicit version wins. Otherwise use the selected file or the project's
  // package.json. Only package.json can fall back to a lockfile before "latest".
  function resolveVitePlusVersion(inputs: Inputs, projectDir: string): string {
    const { version, versionFile, cacheDependencyPath } = inputs;
    if (version) {
      return version;
    }

    if (versionFile) {
      return (
        tryResolveVitePlusVersionFile(versionFile, projectDir, cacheDependencyPath) ?? "latest"
      );
    }

    return (
      tryResolveVitePlusVersionFromProject(projectDir) ??
      tryAutoDetectLockedVersion(projectDir, cacheDependencyPath) ??
      "latest"
    );
  }

  // Require a direct dependency so we don't install a transitive dependency
  // or a version that belongs to another workspace package.
  function tryAutoDetectLockedVersion(
    projectDir: string,
    cacheDependencyPath?: string,
  ): string | undefined {
    try {
      const pkg: unknown = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"));
      const spec = findDepSpec(pkg);
      if (!spec || !isLockfileResolvableSpec(spec)) {
        return undefined;
      }
      return tryResolveVitePlusVersionFromLockfile(projectDir, cacheDependencyPath);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve the Vite+ version to install from a checked-out project file, so CI
   * can keep a single source of truth for the version instead of duplicating it
   * in workflow YAML.
   *
   * Supports:
   *  - package.json: reads the `vite-plus` entry from dependencies /
   *    devDependencies. When the entry is `catalog:` / `catalog:<name>`, it is
   *    resolved through the nearest catalog source (searching upward from the
   *    manifest directory):
   *      - pnpm-workspace.yaml (pnpm)
   *      - .yarnrc.yml (yarn)
   *      - a root package.json `catalog`/`catalogs` (bun, top-level or under
   *        `workspaces`)
   *    A package.json that declares its own default catalog but does not list
   *    vite-plus as a dependency (e.g. a bun workspace root) resolves from that
   *    catalog directly.
   *  - pnpm-workspace.yaml / .yarnrc.yml: reads the `vite-plus` entry directly
   *    from the default catalog.
   *
   * The resolved value should be an exact version or dist-tag; the install script
   * fetches it straight from the npm registry, which does not resolve semver
   * ranges.
   */
  function resolveVitePlusVersionFile(filePath: string, baseDir?: string): string {
    return readVersionFile(filePath, resolvePath(filePath, baseDir || getWorkspaceDir()));
  }

  function readVersionSpec(filePath: string, fullPath: string): VersionSpec {
    const filename = basename(fullPath);
    if (filename === "package.json") {
      return resolveFromPackageJson(fullPath);
    }
    if (YAML_CATALOG_SOURCES.includes(filename)) {
      const version = catalogEntryFromYaml(
        fullPath,
        "default",
        `in default catalog of ${fullPath}`,
      );
      if (version === undefined) {
        throw new Error(`${PACKAGE_NAME} not found in default catalog of ${fullPath}`);
      }
      return { version, direct: false };
    }
    throw new Error(
      `Unsupported version-file: ${filePath} (expected package.json, ${YAML_CATALOG_SOURCES.join(", ")})`,
    );
  }

  function readVersionFile(
    filePath: string,
    fullPath: string,
    resolveRange?: (range: string) => string | undefined,
  ): string {
    const spec = readVersionSpec(filePath, fullPath);
    // Trim first so a whitespace-only entry (e.g. a malformed catalog value) is
    // reported as "not found" rather than a confusing `Cannot use ""` later.
    let version = spec.version?.trim();
    if (!version) {
      throw new Error(`No ${PACKAGE_NAME} version found in ${filePath}`);
    }

    // Strip a leading lowercase 'v' prefix from a version (e.g. "v0.2.0" ->
    // "0.2.0"), but only before a digit so v-prefixed dist-tags like "vnext" (or a
    // capitalized "V2beta") are preserved.
    version = version.replace(VERSION_PREFIX_RE, "");
    if (isInstallableVersion(version)) {
      info(`Resolved ${DISPLAY_NAME} version '${version}' from ${filePath}`);
      return version;
    }

    // Check the spec after expanding catalog references. A catalog can also
    // point to a local package, which has no registry version to install.
    if (spec.direct && resolveRange && isValidRange(version)) {
      const locked = resolveRange(version);
      if (locked) {
        return locked;
      }
    }
    throw new Error(
      `Cannot use "${version}" resolved from ${filePath}: installation requires an exact version or ` +
        `dist-tag. Pin an exact version or set the \`version\` input`,
    );
  }

  // An absolute input can name the same checkout through a directory alias
  // (e.g. /var and /private/var on macOS). Use the workspace path for both
  // the upward search and the package key in a shared lockfile.
  function resolveInputPath(filePath: string, baseDir: string): string {
    const fullPath = resolvePath(filePath, baseDir);
    const workspace = getWorkspaceDir();
    if (isWithin(fullPath, workspace)) {
      return fullPath;
    }
    try {
      const root = realpathSync(workspace);
      const dir = realpathSync(dirname(fullPath));
      if (isWithin(dir, root)) {
        return join(workspace, relative(root, dir), basename(fullPath));
      }
    } catch {
      // Let the file reader report a missing or unreadable path.
    }
    return fullPath;
  }

  // Warn only when an explicit version-file falls back to "latest".
  function tryResolveVitePlusVersionFile(
    filePath: string,
    baseDir = getWorkspaceDir(),
    cacheDependencyPath?: string,
  ): string | undefined {
    const fullPath = resolveInputPath(filePath, baseDir);
    try {
      // The manifest selects the workspace package, but both input paths
      // are relative to working-directory.
      return readVersionFile(filePath, fullPath, (range) =>
        tryResolveVitePlusVersionFromLockfile(
          dirname(fullPath),
          cacheDependencyPath ? resolveInputPath(cacheDependencyPath, baseDir) : undefined,
          range,
        ),
      );
    } catch (error) {
      warning(
        `Could not resolve the ${DISPLAY_NAME} version from version-file "${filePath}": ${
          error instanceof Error ? error.message : String(error)
        }. Falling back to "latest".`,
      );
      return undefined;
    }
  }

  /**
   * Best-effort auto-detection of the Vite+ version from the project's
   * package.json, used when neither `version` nor `version-file` is configured.
   *
   * Unlike an explicit `version-file`, this logs at debug (the common "no pin"
   * case shouldn't warn on every run): a missing manifest, no vite-plus entry, or
   * an entry that can't be resolved to an exact version (e.g. a semver range like
   * `^0.2.0`) returns undefined so the caller can check the lockfile.
   */
  function tryResolveVitePlusVersionFromProject(projectDir: string): string | undefined {
    try {
      return resolveVitePlusVersionFile("package.json", projectDir);
    } catch (error) {
      debug(
        `Could not auto-detect ${DISPLAY_NAME} version from package.json in ${projectDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  function resolveFromPackageJson(pkgPath: string): VersionSpec {
    const content = readFile(pkgPath, "version-file");

    let pkg: unknown;
    try {
      pkg = JSON.parse(content);
    } catch {
      throw new Error("Failed to parse package.json: invalid JSON");
    }

    const spec = findDepSpec(pkg);
    if (!spec) {
      // A directly-targeted package.json may itself declare the default catalog
      // (e.g. a bun workspace root) without listing vite-plus as a dependency.
      return {
        version: packageJsonCatalogEntry(pkg, "default", `in default catalog of ${pkgPath}`),
        direct: false,
      };
    }

    if (spec.startsWith(CATALOG_PREFIX)) {
      return { version: resolveCatalogSpec(spec, dirname(pkgPath)), direct: true };
    }

    if (spec.startsWith("workspace:")) {
      throw new Error(
        `Cannot resolve "${spec}" for ${PACKAGE_NAME}: the workspace protocol has no published version`,
      );
    }

    return { version: spec, direct: true };
  }

  /**
   * Resolve a `catalog:` / `catalog:<name>` spec by walking up from the manifest
   * directory, checking each package manager's catalog source in turn (pnpm/yarn
   * YAML files, then a bun-style package.json catalog). Returns the first match.
   */
  function resolveCatalogSpec(spec: string, startDir: string): string {
    const catalogName = spec.slice(CATALOG_PREFIX.length).trim() || "default";

    // Catalogs live at the workspace/repo root, so search from the manifest up to
    // (and including) the workspace root, but never step outside it: a catalog
    // outside the checked-out repo must not leak in (e.g. on self-hosted runners).
    // When the manifest itself is outside the workspace (an absolute
    // working-directory / version-file), only its own directory is searched, since
    // there is no in-repo root to anchor the walk.
    const boundary = getWorkspaceDir();

    let dir = startDir;
    for (;;) {
      for (const name of YAML_CATALOG_SOURCES) {
        const version = tryYamlCatalogVersion(join(dir, name), catalogName);
        if (version !== undefined) {
          return version;
        }
      }

      const version = tryPackageJsonCatalogVersion(join(dir, "package.json"), catalogName);
      if (version !== undefined) {
        return version;
      }

      const parent = dirname(dir);
      // Stop at the workspace root, at the filesystem root, or before ascending
      // out of the workspace (which also breaks immediately when startDir is
      // already outside it, leaving only the manifest's own dir searched).
      if (dir === boundary || parent === dir || !isWithin(parent, boundary)) {
        break;
      }
      dir = parent;
    }

    throw new Error(
      `Could not resolve "${spec}" for ${PACKAGE_NAME}: no matching catalog entry found in ` +
        `pnpm-workspace.yaml, .yarnrc.yml, or a package.json catalog (searched up from ${startDir})`,
    );
  }

  return {
    resolveVitePlusVersion,
    resolveVitePlusVersionFile,
    tryResolveVitePlusVersionFile,
    tryResolveVitePlusVersionFromProject,
  };
}

function isLockfileResolvableSpec(spec: string): boolean {
  if (spec.startsWith(CATALOG_PREFIX)) {
    return true;
  }
  // Exclude non-registry protocols/aliases (contain ':' or '@') and repo/path
  // shorthands (the '/' and '\\' in the class are intentional); only plain
  // semver ranges qualify.
  return !NON_REGISTRY_SPEC_RE.test(spec);
}

function readFile(fullPath: string, label: string): string {
  try {
    return readFileSync(fullPath, "utf8");
  } catch {
    throw new Error(`${label} not found: ${fullPath}`);
  }
}

function findDepSpec(pkg: unknown): string | undefined {
  for (const field of DEP_FIELDS) {
    const spec = stringField(pkg, field, PACKAGE_NAME)?.trim();
    if (spec) {
      return spec;
    }
  }
  return undefined;
}

/**
 * Look up the vite-plus entry for a catalog within a parsed config object.
 * `catalog` is the default catalog; `catalogs` holds named catalogs (with
 * `default` as an alternate spelling of the default catalog).
 */
function catalogEntry(container: unknown, catalogName: string, where?: string): string | undefined {
  if (
    catalogName === "default" &&
    hasField(container, "catalog") &&
    hasField(container.catalog, PACKAGE_NAME)
  ) {
    const version = asVersion(container.catalog[PACKAGE_NAME], where);
    if (version !== undefined) {
      return version;
    }
  }
  if (!hasField(container, "catalogs") || !hasField(container.catalogs, catalogName)) {
    return undefined;
  }
  const catalog = container.catalogs[catalogName];
  return hasField(catalog, PACKAGE_NAME) ? asVersion(catalog[PACKAGE_NAME], where) : undefined;
}

function catalogEntryFromYaml(
  path: string,
  catalogName: string,
  where?: string,
): string | undefined {
  const content = readFile(path, basename(path));
  let config: unknown;
  try {
    // Parse with the failsafe schema so every scalar stays a string: an unquoted
    // version like `1.10` must not be coerced to the number 1.1 (dropping the
    // trailing zero) before we read it.
    config = parseYaml(content, { schema: "failsafe" });
  } catch {
    throw new Error(`Failed to parse ${basename(path)}: invalid YAML`);
  }
  return catalogEntry(config, catalogName, where);
}

// Lenient catalog readers used during the upward walk: a missing, unparseable,
// or malformed ancestor source is skipped (returns undefined) so the walk keeps
// climbing rather than aborting. The `where` detail on asVersion is dropped here
// because these callers swallow the error anyway.
function tryYamlCatalogVersion(path: string, catalogName: string): string | undefined {
  try {
    return catalogEntryFromYaml(path, catalogName);
  } catch {
    return undefined;
  }
}

function tryPackageJsonCatalogVersion(path: string, catalogName: string): string | undefined {
  try {
    const pkg: unknown = JSON.parse(readFileSync(path, "utf8"));
    return packageJsonCatalogEntry(pkg, catalogName);
  } catch {
    return undefined;
  }
}

// bun accepts catalogs at the top level of package.json or nested under
// `workspaces`; check both.
function packageJsonCatalogEntry(
  pkg: unknown,
  catalogName: string,
  where?: string,
): string | undefined {
  return (
    catalogEntry(pkg, catalogName, where) ??
    (hasField(pkg, "workspaces") ? catalogEntry(pkg.workspaces, catalogName, where) : undefined)
  );
}

// Coerce a raw catalog entry to a version string, or undefined when absent.
// Entries are normally quoted version strings; YAML can also parse an unquoted
// numeric-looking version as a number. Anything else (e.g. a nested object) is
// malformed config and throws.
function asVersion(entry: unknown, where?: string): string | undefined {
  if (entry === undefined || entry === null) {
    return undefined;
  }
  if (typeof entry === "string") {
    return entry;
  }
  if (typeof entry === "number") {
    return String(entry);
  }
  throw new Error(`Invalid ${PACKAGE_NAME} entry${where ? ` ${where}` : ""}`);
}

// npm rejects dist-tags that parse as semver ranges, even letter-only wildcards like "x".
function isInstallableVersion(version: string): boolean {
  return EXACT_VERSION_RE.test(version) || (DIST_TAG_RE.test(version) && !isValidRange(version));
}
