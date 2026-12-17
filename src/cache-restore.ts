import { restoreCache as restoreCacheAction } from "@actions/cache";
import { hashFiles } from "@actions/glob";
import { warning, info, debug, saveState, setOutput } from "@actions/core";
import { arch, platform } from "node:os";
import { dirname } from "node:path";
import type { Inputs } from "./types.js";
import type { RunInstallEntry } from "./ci/types.js";
import { LockFileType, State, Outputs } from "./types.js";
import { detectLockFile } from "./ci/cache.js";
import { getCacheDirectories, getConfiguredProjectDir } from "./utils.js";

const PNPM_FILTER_RE = /^(?:--filter(?:-prod)?(?:=|$)|-F)/;

// A filtered install can leave a previous full install's workspace state in place.
// Include flags passed through to pnpm after `--`.
function isFilteredInstall({ args }: RunInstallEntry): boolean {
  return args?.some((arg) => PNPM_FILTER_RE.test(arg)) ?? false;
}

export async function restoreCache(inputs: Inputs): Promise<void> {
  const projectDir = getConfiguredProjectDir(inputs);

  // Detect lock file
  const lockFile = detectLockFile(inputs.cacheDependencyPath, projectDir);
  if (!lockFile) {
    const message = inputs.cacheDependencyPath
      ? `No lock file found for cache-dependency-path: ${inputs.cacheDependencyPath}. Skipping cache restore.`
      : `No lock file found in project directory: ${projectDir}. Skipping cache restore.`;
    warning(message);
    setOutput(Outputs.CacheHit, false);
    return;
  }

  if (!inputs.cacheDependencyPath) {
    info(`Auto-detected lock file: ${lockFile.filename}`);
  }
  info(`Using lock file: ${lockFile.path}`);
  const cacheCwd = dirname(lockFile.path);
  info(`Resolving dependency cache directory in: ${cacheCwd}`);

  // Get cache directories based on lock file type
  const cachePaths = await getCacheDirectories(lockFile.type, cacheCwd);
  if (!cachePaths.length) {
    warning(
      `No cache directories found for ${lockFile.type} in ${cacheCwd}. Skipping cache restore.`,
    );
    setOutput(Outputs.CacheHit, false);
    return;
  }

  debug(`Cache paths: ${cachePaths.join(", ")}`);
  saveState(State.CachePaths, JSON.stringify(cachePaths));

  // Generate cache key: vite-plus-{platform}-{arch}-{lockfile-type}-{hash}
  const runnerOS = process.env.RUNNER_OS || platform();
  const runnerArch = arch();
  const fileHash = await hashFiles(lockFile.path);

  if (!fileHash) {
    throw new Error(`Failed to generate hash for lock file: ${lockFile.path}`);
  }

  const primaryKey = `vite-plus-${runnerOS}-${runnerArch}-${lockFile.type}-${fileHash}`;
  const restoreKeys = [
    `vite-plus-${runnerOS}-${runnerArch}-${lockFile.type}-`,
    `vite-plus-${runnerOS}-${runnerArch}-`,
  ];

  debug(`Primary key: ${primaryKey}`);
  debug(`Restore keys: ${restoreKeys.join(", ")}`);

  saveState(State.CachePrimaryKey, primaryKey);

  const matchedKey = await restoreCacheAction(cachePaths, primaryKey, restoreKeys);
  if (!matchedKey) {
    info("Cache not found");
    setOutput(Outputs.CacheHit, false);
    return;
  }

  info(`Cache restored from key: ${matchedKey}`);
  saveState(State.CacheMatchedKey, matchedKey);
  const pnpmFallback = matchedKey !== primaryKey && lockFile.type === LockFileType.Pnpm;
  if (pnpmFallback && inputs.cachePrune !== false && !inputs.runInstall.some(isFilteredInstall)) {
    saveState(State.PnpmPruneLockFile, lockFile.path);
    saveState(State.PnpmPruneLockHash, fileHash);
  }
  setOutput(Outputs.CacheHit, true);
}
