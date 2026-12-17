import type { PackageManagerConfig } from "./ci/package-manager.js";
import type { RunInstallEntry } from "./ci/types.js";

// Main inputs interface
export interface Inputs {
  readonly version: string;
  readonly versionFile?: string;
  readonly nodeVersion?: string;
  readonly nodeVersionFile?: string;
  readonly nodeManager?: boolean;
  readonly packageManager?: PackageManagerConfig;
  readonly workingDirectory?: string;
  readonly runInstall: Array<RunInstallEntry>;
  readonly sfw: boolean;
  readonly cache: boolean;
  readonly cacheToolchain?: boolean;
  readonly cacheSave: boolean;
  readonly cachePrune?: boolean;
  readonly cacheDependencyPath?: string;
  readonly registryUrl?: string;
  readonly scope?: string;
}

export { LockFileType } from "./ci/types.js";
export type { LockFileInfo } from "./ci/types.js";

// State keys for main/post communication
export enum State {
  IsPost = "IS_POST",
  CachePrimaryKey = "CACHE_PRIMARY_KEY",
  CacheMatchedKey = "CACHE_MATCHED_KEY",
  CachePaths = "CACHE_PATHS",
  PnpmPruneLockFile = "PNPM_PRUNE_LOCK_FILE",
  PnpmPruneLockHash = "PNPM_PRUNE_LOCK_HASH",
  InstalledVersion = "INSTALLED_VERSION",
  ToolchainCachePlan = "TOOLCHAIN_CACHE_PLAN",
  ToolchainCacheHit = "TOOLCHAIN_CACHE_HIT",
  PackageManagerCachePlan = "PACKAGE_MANAGER_CACHE_PLAN",
  PackageManagerCacheHit = "PACKAGE_MANAGER_CACHE_HIT",
}

// Output keys
export enum Outputs {
  Version = "version",
  CacheHit = "cache-hit",
  ToolchainCacheHit = "toolchain-cache-hit",
  PackageManagerCacheHit = "package-manager-cache-hit",
  NodeVersion = "node-version",
  PackageManager = "package-manager",
  PackageManagerVersion = "package-manager-version",
}

// Package constants
export const DISPLAY_NAME = "Vite+";
// The published package name on the npm registry.
export const PACKAGE_NAME = "vite-plus";
