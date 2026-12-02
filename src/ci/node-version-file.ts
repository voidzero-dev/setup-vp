import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { hasField, stringField } from "./object.js";
import { resolvePath } from "./project.js";
import type { ResolutionContext } from "./resolution.js";

const VERSION_PREFIX_RE = /^v/i;
const WHITESPACE_RE = /\s+/;

export interface NodeVersionResolver {
  resolveNodeVersionFile: (filePath: string, baseDir?: string) => string;
  resolveNodeVersionInput: (
    inputs: { nodeVersion?: string; nodeVersionFile?: string },
    baseDir?: string,
  ) => string | undefined;
}

export function createNodeVersionResolver(
  context: Pick<ResolutionContext, "getWorkspaceDir" | "info">,
): NodeVersionResolver {
  const { getWorkspaceDir, info } = context;

  function resolveNodeVersionInput(
    inputs: { nodeVersion?: string; nodeVersionFile?: string },
    baseDir?: string,
  ): string | undefined {
    return (
      inputs.nodeVersion ||
      (inputs.nodeVersionFile ? resolveNodeVersionFile(inputs.nodeVersionFile, baseDir) : undefined)
    );
  }
  /**
   * Resolve a Node.js version from a version file.
   *
   * Supports: .nvmrc, .node-version, .tool-versions, package.json
   */
  function resolveNodeVersionFile(filePath: string, baseDir?: string): string {
    const fullPath = resolvePath(filePath, baseDir || getWorkspaceDir());

    let content: string;
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      throw new Error(`node-version-file not found: ${fullPath}`);
    }

    const filename = basename(fullPath);

    let version: string | undefined;

    if (filename === ".tool-versions") {
      version = parseToolVersions(content);
    } else if (filename === "package.json") {
      version = parsePackageJson(content);
    } else {
      // .nvmrc, .node-version, or any other plain text file
      version = parsePlainVersionFile(content);
    }

    if (!version) {
      throw new Error(`No Node.js version found in ${filePath}`);
    }

    // Strip leading 'v' prefix (e.g., "v20.11.0" -> "20.11.0")
    version = version.replace(VERSION_PREFIX_RE, "");

    info(`Resolved Node.js version '${version}' from ${filePath}`);
    return version;
  }

  return { resolveNodeVersionFile, resolveNodeVersionInput };
}

/**
 * Parse a plain text version file (.nvmrc, .node-version, etc).
 * Returns the first non-empty, non-comment line, normalized for vp CLI.
 *
 * nvm aliases are translated: "node" / "stable" → "latest"
 * Inline comments (after #) are stripped.
 */
function parsePlainVersionFile(content: string): string | undefined {
  for (const line of content.split("\n")) {
    // Strip inline comments
    const stripped = line.includes("#") ? line.slice(0, line.indexOf("#")) : line;
    const trimmed = stripped.trim();
    if (!trimmed) {
      continue;
    }

    return normalizeNvmAlias(trimmed);
  }
  return undefined;
}

function normalizeNvmAlias(version: string): string {
  const lower = version.toLowerCase();
  if (lower === "node" || lower === "stable") {
    return "latest";
  }
  return version;
}

/**
 * Parse .tool-versions (asdf format).
 * Looks for 'nodejs' or 'node' entries.
 * Skips non-version specs (system, ref:*, path:*) and picks the first
 * installable version when multiple fallback versions are listed.
 */
function parseToolVersions(content: string): string | undefined {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const [tool, ...versions] = trimmed.split(WHITESPACE_RE);
    if (tool !== "nodejs" && tool !== "node") {
      continue;
    }

    // asdf allows multiple fallback versions; pick the first installable one
    for (const v of versions) {
      if (isAsdfInstallableVersion(v)) {
        return v;
      }
    }
  }
  return undefined;
}

function isAsdfInstallableVersion(version: string): boolean {
  return (
    !!version && version !== "system" && !version.startsWith("ref:") && !version.startsWith("path:")
  );
}

/**
 * Parse package.json for Node.js version.
 * Priority (matching actions/setup-node):
 *   1. devEngines.runtime (name: "node")
 *   2. engines.node
 */
function parsePackageJson(content: string): string | undefined {
  let pkg: unknown;
  try {
    pkg = JSON.parse(content);
  } catch {
    throw new Error("Failed to parse package.json: invalid JSON");
  }

  return (
    nodeRuntimeVersions(pkg).find((version) => version !== undefined) ||
    stringField(pkg, "engines", "node")
  );
}

// Keep the order of node entries, including entries that omit a version.
export function nodeRuntimeVersions(pkg: unknown): Array<string | undefined> {
  const devEngines = hasField(pkg, "devEngines") ? pkg.devEngines : undefined;
  const runtime = hasField(devEngines, "runtime") ? devEngines.runtime : undefined;
  const entries: Array<unknown> = Array.isArray(runtime) ? runtime : [runtime];
  return entries.flatMap((entry) =>
    stringField(entry, "name") === "node" ? [stringField(entry, "version")] : [],
  );
}
