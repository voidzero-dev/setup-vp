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

// Only a direct dependency can select a version from a lockfile.
type VersionSpec = { dependency: string; projectDir: string } | { catalog: string | undefined };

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

    return tryResolveVitePlusVersionFromProject(projectDir, { cacheDependencyPath }) ?? "latest";
  }

  // Strict file reads require an exact version or dist-tag.
  function resolveVitePlusVersionFile(filePath: string, baseDir?: string): string {
    const fullPath = resolvePath(filePath, baseDir || getWorkspaceDir());
    return resolveVersionSpec(filePath, readVersionSpec(filePath, fullPath));
  }

  function resolveVersionSpec(
    filePath: string,
    spec: VersionSpec,
    lockfile?: { baseDir: string; cacheDependencyPath?: string },
  ): string {
    const raw =
      "dependency" in spec ? resolveDependencySpec(spec.dependency, spec.projectDir) : spec.catalog;
    // Keep the "v" in dist-tags such as "vnext".
    const version = raw?.trim().replace(VERSION_PREFIX_RE, "");
    if (!version) {
      throw new Error(`No ${PACKAGE_NAME} version found in ${filePath}`);
    }
    if (isInstallableVersion(version)) {
      info(`Resolved ${DISPLAY_NAME} version '${version}' from ${filePath}`);
      return version;
    }

    // A catalog can expand to a local dependency. Check the expanded range.
    if (lockfile && "dependency" in spec && isValidRange(version)) {
      // Both inputs are relative to working-directory. The manifest selects the package.
      const { baseDir, cacheDependencyPath } = lockfile;
      const lockPath = cacheDependencyPath
        ? resolveInputPath(cacheDependencyPath, baseDir)
        : undefined;
      const locked = tryResolveVitePlusVersionFromLockfile(spec.projectDir, lockPath, version);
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
      const spec = readVersionSpec(filePath, fullPath);
      return resolveVersionSpec(filePath, spec, { baseDir, cacheDependencyPath });
    } catch (error) {
      warning(
        `Could not resolve the ${DISPLAY_NAME} version from version-file "${filePath}": ${
          error instanceof Error ? error.message : String(error)
        }. Falling back to "latest".`,
      );
      return undefined;
    }
  }

  // The standalone helper checks only the manifest. Full auto-detection also
  // checks the lockfile using the original declaration, even for unresolved catalogs.
  function tryResolveVitePlusVersionFromProject(
    projectDir: string,
    lockfile?: { cacheDependencyPath?: string },
  ): string | undefined {
    let spec: VersionSpec | undefined;
    try {
      const fullPath = join(projectDir || getWorkspaceDir(), "package.json");
      spec = readPackageSpec(fullPath);
      return resolveVersionSpec("package.json", spec);
    } catch (error) {
      debug(
        `Could not auto-detect ${DISPLAY_NAME} version from package.json in ${projectDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (!lockfile || !canAutoDetectFromLockfile(spec)) {
      return undefined;
    }
    try {
      return tryResolveVitePlusVersionFromLockfile(projectDir, lockfile.cacheDependencyPath);
    } catch {
      return undefined;
    }
  }

  function resolveDependencySpec(spec: string, projectDir: string): string {
    if (spec.startsWith(CATALOG_PREFIX)) {
      return resolveCatalogSpec(spec, projectDir);
    }
    if (spec.startsWith("workspace:")) {
      throw new Error(
        `Cannot resolve "${spec}" for ${PACKAGE_NAME}: the workspace protocol has no published version`,
      );
    }

    return spec;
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

function readVersionSpec(filePath: string, fullPath: string): VersionSpec {
  const filename = basename(fullPath);
  if (filename === "package.json") {
    return readPackageSpec(fullPath);
  }
  if (!YAML_CATALOG_SOURCES.includes(filename)) {
    throw new Error(
      `Unsupported version-file: ${filePath} (expected package.json, ${YAML_CATALOG_SOURCES.join(", ")})`,
    );
  }
  const catalog = catalogEntryFromYaml(fullPath, "default", `in default catalog of ${fullPath}`);
  if (catalog === undefined) {
    throw new Error(`${PACKAGE_NAME} not found in default catalog of ${fullPath}`);
  }
  return { catalog };
}

function readPackageSpec(fullPath: string): VersionSpec {
  const content = readFile(fullPath, "version-file");
  let pkg: unknown;
  try {
    pkg = JSON.parse(content);
  } catch {
    throw new Error("Failed to parse package.json: invalid JSON");
  }
  const dependency = findDepSpec(pkg);
  if (dependency) {
    return { dependency, projectDir: dirname(fullPath) };
  }
  // A Bun workspace root can define a default catalog without installing vite-plus.
  return { catalog: packageJsonCatalogEntry(pkg, "default", `in default catalog of ${fullPath}`) };
}

function canAutoDetectFromLockfile(spec: VersionSpec | undefined): boolean {
  if (!spec || !("dependency" in spec)) {
    return false;
  }
  // Auto-detection accepts catalog references and skips aliases, URLs and paths.
  return spec.dependency.startsWith(CATALOG_PREFIX) || !NON_REGISTRY_SPEC_RE.test(spec.dependency);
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
