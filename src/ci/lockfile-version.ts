import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { satisfies } from "verkit";
import { parseAllDocuments } from "yaml";
import { hasField, isObject, stringField } from "./object.js";
import { detectLockFile } from "./cache.js";
import { DISPLAY_NAME, PACKAGE_NAME, LockFileType } from "./types.js";
import type { LockFileInfo } from "./types.js";
import { isWithin } from "./project.js";
import type { ResolutionContext } from "./resolution.js";

// Lockfiles always record fully-resolved versions, so a valid result starts with
// major.minor.patch; use this to sanity-check extracted values.
const VERSION_START_RE = /^\d+\.\d+\.\d+/;
const PNPM_PACKAGE_VERSION_RE = /^\s*\/?vite-plus@(\d+\.\d+\.\d+[^\s():'"]*)/m;
const PNPM_PEER_SUFFIX_RE = /\(.*$/;
const YARN_ENTRY_SEPARATOR_RE = /\r?\n(?=\S)/;
const YARN_PACKAGE_HEADER_RE = /(?:^|[",\s])vite-plus@/;
const YARN_VERSION_RE = /^[ \t]+version:?\s+"?(\d+\.\d+\.\d+[^"\s]*)"?/m;
const YARN_NON_REGISTRY_SELECTOR_RE = /(?:^|[",\s])vite-plus@(?!npm:)[a-z][\w+.-]*:\S/i;
const YARN_SOURCE_RE = /^ {2}(resolution:|resolved)\s+["']?([^"'\s]+)/m;
const HTTP_URL_RE = /^https?:\/\//;

export interface LockfileResolver {
  tryResolveVitePlusVersionFromLockfile: (
    projectDir: string,
    cacheDependencyPath?: string,
    requiredRange?: string,
  ) => string | undefined;
  parseVitePlusVersionFromLockfile: (lock: LockFileInfo, subPath?: string) => string | undefined;
}

export function createLockfileResolver(context: ResolutionContext): LockfileResolver {
  const { getWorkspaceDir, info, debug } = context;

  /**
   * Resolve the exact `vite-plus` version from the project's lockfile when
   * the selected package.json only has a range (e.g. `^0.2.0`).
   * An explicit version-file supplies requiredRange to check both package
   * membership and the resolved version. Auto-detection omits it.
   *
   * Never throws: an unreadable/unsupported lockfile (including the binary
   * bun.lockb) or a lockfile without a `vite-plus` entry returns undefined so the
   * caller can fall back to "latest".
   */
  function tryResolveVitePlusVersionFromLockfile(
    projectDir: string,
    cacheDependencyPath?: string,
    requiredRange?: string,
  ): string | undefined {
    // Detect silently: on the cache path `restoreCache` logs the authoritative
    // "Auto-detected lock file" line, and a successful resolve reports its own
    // "Resolved ... from <lockfile>" below.
    const detected = detectLockfileForProject(projectDir, cacheDependencyPath);
    if (!detected) {
      return undefined;
    }

    // detectLockFile prioritizes the binary bun.lockb, but a readable text
    // bun.lock may sit beside it (transitional repos have both) — prefer that.
    const lock = detected.filename.endsWith(".lockb") ? textBunLockBeside(detected) : detected;
    if (!lock) {
      // The caller decides whether to warn based on the version-file input.
      debug(
        `Cannot read ${detected.filename} (binary) to resolve the ${DISPLAY_NAME} version; using "latest". ` +
          `Use the text bun.lock, or set the \`version\` input.`,
      );
      return undefined;
    }

    // Path from the lockfile's directory to the project, so npm/pnpm can pick the
    // selected workspace package's entry rather than the first one seen.
    const subPath = workspaceSubPath(dirname(lock.path), projectDir);
    // An explicit package.json must belong to the selected lockfile's tree.
    // A cache path can point at an independent child or sibling project.
    if (requiredRange !== undefined && subPath === undefined) {
      return undefined;
    }
    const version = parseVitePlusVersionFromLockfile(lock, subPath, requiredRange !== undefined);
    if (version && (requiredRange === undefined || satisfies(version, requiredRange))) {
      info(`Resolved ${DISPLAY_NAME} version '${version}' from ${lock.filename}`);
      return version;
    }

    debug(`No matching ${DISPLAY_NAME} version found in ${lock.path}`);
    return undefined;
  }

  // Locate the project's lockfile. An explicit cache-dependency-path is used
  // as-is; otherwise auto-detect from the project directory upward to the
  // workspace root, since in a monorepo the lockfile usually lives at the repo
  // root rather than inside a working-directory subpackage.
  function detectLockfileForProject(
    projectDir: string,
    cacheDependencyPath?: string,
  ): LockFileInfo | undefined {
    if (cacheDependencyPath) {
      return detectLockFile(cacheDependencyPath, projectDir);
    }
    const boundary = getWorkspaceDir();
    let dir = projectDir;
    for (;;) {
      const lock = detectLockFile(undefined, dir);
      if (lock) {
        return lock;
      }
      const parent = dirname(dir);
      if (dir === boundary || parent === dir || !isWithin(parent, boundary)) {
        break;
      }
      dir = parent;
    }
    return undefined;
  }

  return { tryResolveVitePlusVersionFromLockfile, parseVitePlusVersionFromLockfile };
}

// A readable text bun.lock in the same directory as a bun.lockb, or undefined.
function textBunLockBeside(lock: LockFileInfo): LockFileInfo | undefined {
  const textPath = join(dirname(lock.path), "bun.lock");
  return existsSync(textPath)
    ? { type: LockFileType.Bun, path: textPath, filename: "bun.lock" }
    : undefined;
}

// POSIX-style path from the lockfile's directory to the project ("" at the
// root, undefined outside the lockfile's tree). pnpm importer keys
// and npm workspace lock paths are relative to the lockfile and slash-separated.
function workspaceSubPath(lockDir: string, projectDir: string): string | undefined {
  if (!isWithin(projectDir, lockDir)) {
    return undefined;
  }
  const rel = relative(lockDir, projectDir);
  return rel ? rel.split(sep).join("/") : "";
}

function readTextLockfile(lock: LockFileInfo): string | undefined {
  // bun ships two lockfiles under the same LockFileType; only the text one is
  // readable, so screen out the binary variant before dispatching on type.
  if (lock.filename.endsWith(".lockb")) {
    return undefined;
  }

  try {
    return readFileSync(lock.path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Extract the resolved `vite-plus` version from a specific lockfile. Returns
 * undefined for an unreadable file, an unsupported/binary format, or a lockfile
 * that does not pin vite-plus.
 */
function parseVitePlusVersionFromLockfile(
  lock: LockFileInfo,
  subPath = "",
  explicitPackage = false,
): string | undefined {
  const content = readTextLockfile(lock);
  if (!content) {
    return undefined;
  }
  // Dispatch on the package-manager type (honoring detectLockFile's inference for
  // non-standard filenames) rather than re-enumerating filenames.
  // An empty path selects the root package. Only auto-detection omits the path.
  const requiredWorkspace = explicitPackage ? subPath : undefined;
  let version: string | undefined;
  switch (lock.type) {
    case LockFileType.Npm:
      version = fromNpmLock(content, subPath);
      break;
    case LockFileType.Pnpm:
      version = fromPnpmLock(content, subPath, Boolean(requiredWorkspace));
      break;
    case LockFileType.Yarn:
      version = fromYarnLock(content, requiredWorkspace);
      break;
    case LockFileType.Bun:
      version = fromBunTextLock(content, requiredWorkspace);
      break;
    default:
      return undefined;
  }

  return version && VERSION_START_RE.test(version) ? version : undefined;
}

// npm / npm-shrinkwrap: lockfileVersion 2/3 store installs under `packages`,
// keyed by node_modules path. Prefer the selected workspace package's own
// (non-hoisted) entry, then the hoisted top-level one; v1 uses `dependencies`.
function fromNpmLock(content: string, subPath: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return undefined;
  }

  const packages = hasField(json, "packages") ? json.packages : undefined;
  if (subPath) {
    const scoped = stringField(packages, `${subPath}/node_modules/${PACKAGE_NAME}`, "version");
    if (scoped !== undefined) {
      return scoped;
    }
    // Not installed under the package itself: the hoisted root entry only
    // belongs to this package if it is a lockfile member that declares
    // vite-plus. Otherwise (a nested project absent from this lockfile) the root
    // version is unrelated, so fall back rather than install it.
    if (!hasField(packages, subPath) || !declaresVitePlus(packages[subPath])) {
      return undefined;
    }
  }
  const top = stringField(packages, `node_modules/${PACKAGE_NAME}`, "version");
  return top ?? stringField(json, "dependencies", PACKAGE_NAME, "version");
}

function declaresVitePlus(node: unknown): boolean {
  for (const field of ["dependencies", "devDependencies"] as const) {
    if (hasField(node, field) && hasField(node[field], PACKAGE_NAME)) {
      return true;
    }
  }
  return false;
}

// pnpm: prefer the importer for the selected project (its exact resolved
// version, possibly with a `(peer)` suffix); fall back to scanning the
// `packages` keys for lockfiles without a matching importer.
function fromPnpmLock(
  content: string,
  subPath: string,
  requireImporter: boolean,
): string | undefined {
  const { value: doc, text } = lastYamlDocument(content);
  if (!isObject(doc)) {
    return undefined;
  }

  if ("importers" in doc && isObject(doc.importers)) {
    const importers = doc.importers;
    // Trust only the importer for the selected project (pnpm uses "." for the
    // workspace root). If it is absent or does not list vite-plus, fall back
    // (undefined) rather than leaking another importer's or package's version.
    const key = subPath || ".";
    return hasField(importers, key) ? pnpmImporterVersion(importers[key]) : undefined;
  }

  if (requireImporter) {
    return undefined;
  }

  // No importer data (old single-package lockfile): read top-level deps, then a
  // last-resort scan of the packages section. Anchor to the start of a package
  // key (indent, optional leading `/` for v6) so a scoped look-alike such as
  // `@acme/vite-plus@9.9.9` — where `/vite-plus@` appears mid-key — is not
  // matched.
  const rootVersion = pnpmImporterVersion(doc);
  if (rootVersion) {
    return rootVersion;
  }
  // Scan only the selected document, not pnpm's own packages in an earlier one.
  const match = text.match(PNPM_PACKAGE_VERSION_RE);
  return match?.[1];
}

interface YamlDocumentSource {
  value: unknown;
  text: string;
}

// pnpm 12 writes its own packageManagerDependencies as a first YAML document
// and the project lockfile last; older lockfiles have a single document. Returns
// the last document's value and source text, or an undefined value when the
// input is empty or that document does not parse.
export function lastYamlDocument(content: string): YamlDocumentSource {
  const doc = parseAllDocuments(content).at(-1);
  if (!doc || doc.errors.length > 0) {
    return { value: undefined, text: "" };
  }
  try {
    return { value: doc.toJS(), text: content.slice(doc.range[0], doc.range[2]) };
  } catch {
    return { value: undefined, text: "" };
  }
}

function pnpmImporterVersion(importer: unknown): string | undefined {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (!hasField(importer, field)) {
      continue;
    }
    const deps = importer[field];
    if (!hasField(deps, PACKAGE_NAME)) {
      continue;
    }
    const dep = deps[PACKAGE_NAME];
    const raw = typeof dep === "string" ? dep : stringField(dep, "version");
    if (raw !== undefined) {
      const clean = raw.replace(PNPM_PEER_SUFFIX_RE, "").trim(); // strip pnpm peer suffix
      if (VERSION_START_RE.test(clean)) {
        return clean;
      }
    }
  }
  return undefined;
}

// A unique version in an ancestor lockfile does not establish membership.
// Yarn Berry records workspace paths in resolutions. Yarn Classic has no
// workspace records, so it cannot confirm a nested package.
function yarnWorkspaceDeclaresVitePlus(content: string, subPath: string): boolean {
  const { value } = lastYamlDocument(content);
  return (
    isObject(value) &&
    Object.values(value).some(
      (entry) =>
        stringField(entry, "resolution")?.endsWith(`@workspace:${subPath}`) &&
        declaresVitePlus(entry),
    )
  );
}

function bunWorkspaceDeclaresVitePlus(content: string, subPath: string): boolean {
  const { value } = lastYamlDocument(content);
  return (
    hasField(value, "workspaces") &&
    hasField(value.workspaces, subPath) &&
    declaresVitePlus(value.workspaces[subPath])
  );
}

// Yarn resolutions can replace a registry range with a local package. Berry
// writes the actual locator after the version. Classic can record only the
// file: selector in the header, with no resolved URL.
function isRegistryYarnEntry(header: string, entry: string): boolean {
  if (YARN_NON_REGISTRY_SELECTOR_RE.test(header)) {
    return false;
  }
  const source = entry.match(YARN_SOURCE_RE);
  if (!source) {
    return true;
  }
  return source[1] === "resolution:"
    ? source[2].startsWith(`${PACKAGE_NAME}@npm:`)
    : HTTP_URL_RE.test(source[2]);
}

function fromYarnLock(content: string, requiredWorkspace?: string): string | undefined {
  if (requiredWorkspace && !yarnWorkspaceDeclaresVitePlus(content, requiredWorkspace)) {
    return undefined;
  }
  const versions = new Set<string>();
  // Each unindented header starts a new entry in both Classic and Berry.
  for (const entry of content.split(YARN_ENTRY_SEPARATOR_RE)) {
    const [header] = entry.split("\n", 1);
    if (!YARN_PACKAGE_HEADER_RE.test(header)) {
      continue;
    }
    if (requiredWorkspace !== undefined && !isRegistryYarnEntry(header, entry)) {
      // Another entry may be a different workspace's registry dependency.
      return undefined;
    }
    const version = entry.match(YARN_VERSION_RE)?.[1];
    if (version) {
      versions.add(version);
    }
  }
  return singleVersion(versions);
}

// bun.lock (text/JSONC): the `packages` map stores the resolved id as
// `"vite-plus@0.2.1"`; the workspace specifier is `"vite-plus": "^0.2.0"` (no @).
// Like yarn, a shared lockfile with more than one distinct version is ambiguous.
function fromBunTextLock(content: string, requiredWorkspace?: string): string | undefined {
  if (requiredWorkspace && !bunWorkspaceDeclaresVitePlus(content, requiredWorkspace)) {
    return undefined;
  }
  const versions = new Set<string>();
  const re = /"vite-plus@(\d+\.\d+\.\d+[^"]*)"/g;
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    versions.add(m[1]);
  }
  return singleVersion(versions);
}

// The sole version in the set, or undefined when empty or ambiguous (>1).
function singleVersion(versions: Set<string>): string | undefined {
  return versions.size === 1 ? [...versions][0] : undefined;
}
