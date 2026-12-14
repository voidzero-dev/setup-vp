import { info, warning, debug } from "@actions/core";
import { getExecOutput } from "@actions/exec";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Inputs } from "./types.js";
import { LockFileType } from "./types.js";
import type { LockFileInfo } from "./types.js";
import { detectLockFile as detectLockFileCore } from "./ci/cache.js";
import { isWindows } from "./ci/platform.js";

const VP_VERSION_RE = /^\s*vp\s+v?(\d[^\s]*)/im;
const LEGACY_GLOBAL_VERSION_RE = /Global:\s*v?(\d[^\s]*)/i;

export function getVitePlusHome(): string {
  const home = isWindows() ? process.env.USERPROFILE : process.env.HOME;
  return join(home || homedir(), ".vite-plus");
}

// Is `child` at or below `parent`? Used to bound upward directory walks (catalog
// sources, lockfiles) to the workspace root. A leading ".." *segment* means the
// path escaped `parent`; guard the segment boundary so a child directory merely
// named "..foo" is not misclassified as outside.
export function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  if (isAbsolute(rel)) {
    return false;
  } // different root/drive
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Extract the installed global Vite+ version from `vp --version` output.
 *
 * vp >= 0.2 prints the global version as `vp v0.2.0` on the first line; older
 * builds printed `- Global: v0.2.0`. Support both so the reported `version`
 * output stays correct across vp releases (a lone anchored regex silently broke
 * when the format changed). Returns "unknown" when neither shape matches.
 */
export function parseInstalledVpVersion(versionOutput: string): string {
  const match = versionOutput.match(VP_VERSION_RE) ?? versionOutput.match(LEGACY_GLOBAL_VERSION_RE);
  return match?.[1] ?? "unknown";
}

export function getWorkspaceDir(): string {
  return process.env.GITHUB_WORKSPACE || process.cwd();
}

export function resolvePath(filePath: string, baseDir: string): string {
  return isAbsolute(filePath) ? filePath : join(baseDir, filePath);
}

export function getConfiguredProjectDir(inputs: Inputs): string {
  if (!inputs.workingDirectory) {
    return getWorkspaceDir();
  }

  const projectDir = resolvePath(inputs.workingDirectory, getWorkspaceDir());

  if (!existsSync(projectDir)) {
    throw new Error(
      `working-directory not found: ${inputs.workingDirectory} (resolved to ${projectDir})`,
    );
  }

  if (!statSync(projectDir).isDirectory()) {
    throw new Error(
      `working-directory is not a directory: ${inputs.workingDirectory} (resolved to ${projectDir})`,
    );
  }

  return projectDir;
}

export function getInstallCwd(projectDir: string, cwd?: string): string {
  return cwd ? resolvePath(cwd, projectDir) : projectDir;
}

/**
 * Detect a lock file in the provided workspace directory.
 * Defaults to the GitHub workspace root.
 * The shared detection in src/ci/cache.ts holds the lock file names; this function adds the log.
 */
export function detectLockFile(
  explicitPath?: string,
  workspace = getWorkspaceDir(),
  silent = false,
): LockFileInfo | undefined {
  const lockFile = detectLockFileCore(explicitPath, workspace);
  if (lockFile && !explicitPath && !silent) {
    info(`Auto-detected lock file: ${lockFile.filename}`);
  }
  return lockFile;
}

/**
 * Get cache directories based on package manager type
 */
export async function getCacheDirectories(
  lockType: LockFileType,
  cwd: string,
): Promise<Array<string>> {
  switch (lockType) {
    case LockFileType.Npm:
    case LockFileType.Pnpm:
    case LockFileType.Yarn:
    case LockFileType.Bun:
      return getViteCacheDir(cwd);
    default:
      return [];
  }
}

async function getCommandOutput(
  command: string,
  args: Array<string>,
  options?: { cwd?: string },
): Promise<string | undefined> {
  const cmdStr = `${command} ${args.join(" ")}`;
  try {
    const result = await getExecOutput(command, args, {
      cwd: options?.cwd,
      silent: true,
      ignoreReturnCode: true,
    });
    if (result.exitCode === 0) {
      return result.stdout.trim();
    }
    debug(`Command "${cmdStr}" exited with code ${result.exitCode}`);
    return undefined;
  } catch (error) {
    warning(`Failed to run "${cmdStr}": ${String(error)}`);
    return undefined;
  }
}

async function getViteCacheDir(cwd: string): Promise<Array<string>> {
  const cacheDir = await getCommandOutput("vp", ["pm", "cache", "dir"], { cwd });
  return cacheDir ? [cacheDir] : [];
}
