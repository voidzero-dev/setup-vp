import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureAuth } from "../ci/auth.js";
import { isCacheMetadata, prepareCacheMetadata } from "../ci/cache.js";
import type { CacheMetadata } from "../ci/cache.js";
import { restoreCacheSnapshot } from "../ci/cache-snapshot.js";
import { fail, matchesEntrypoint } from "../ci/entrypoint.js";
import { ENV_CURRENT_ARGS, readEnvCurrent } from "../ci/env-current.js";
import { applyEnvironmentModes } from "../ci/environment-modes.js";
import { setupSfw } from "../ci/install-sfw.js";
import { installVitePlus } from "../ci/install-viteplus.js";
import { parseNodeManager } from "../ci/node-manager.js";
import { createNodeVersionResolver } from "../ci/node-version-file.js";
import { parsePackageManager } from "../ci/package-manager.js";
import { getCommandOutput, run } from "../ci/process.js";
import { resolveProjectDirectory } from "../ci/project.js";
import { resolutionContext } from "../ci/resolution.js";
import { parseRunInstall, runInstall } from "../ci/run-install.js";
import { exportShellEnv, exportShellEnvDefault, extendShellPath } from "../ci/shell-env.js";
import type { ExportVariable } from "../ci/types.js";
import { parseInstalledVpVersion } from "../ci/version.js";
import { createVersionResolver } from "../ci/version-file.js";

const DISABLED_CACHE_KEY = "disabled\n";

// The dummy NODE_AUTH_TOKEN that configureAuth sets when no token exists (src/ci/auth.ts).
// The generated .npmrc refers to ${NODE_AUTH_TOKEN}, so later steps need a value.
// Only this dummy value goes to $BASH_ENV; a real token never matches it.
const AUTH_PLACEHOLDER_RE = /^X{5}(?:-X{5}){3}$/;

interface Workspace {
  stateDir: string;
  projectDir: string;
  cacheRoot: string;
  cacheStateFile: string;
  cacheScopeFile: string;
  cacheKeyFile: string;
}

function resolveWorkspace(env: NodeJS.ProcessEnv, root: string): Workspace {
  // CircleCI uses /tmp for stable cache paths. On macOS it links to /private/tmp.
  // Resolve only this root so sfw still checks for links inside the snapshot.
  const tempRoot = env.SETUP_VP_CIRCLECI_TEMP || tmpdir();
  const stateDir = path.join(
    isEnabled(env.SETUP_VP_CACHE) ? realpathSync(tempRoot) : tempRoot,
    "setup-vp-circleci",
  );
  return {
    stateDir,
    projectDir: resolveProjectDirectory({
      workingDirectory: env.SETUP_VP_WORKING_DIRECTORY || ".",
      workspaceRoot: root,
    }),
    cacheRoot: path.join(stateDir, "snapshot"),
    cacheStateFile: path.join(stateDir, "cache-state.json"),
    cacheScopeFile: path.join(stateDir, "cache-scope"),
    cacheKeyFile: path.join(stateDir, "cache-key"),
  };
}

// CircleCI renders a boolean parameter in a step environment as "1" for true.
function isEnabled(value: string | undefined): boolean {
  const normalized = value?.toLowerCase();
  return normalized === "true" || normalized === "1";
}

/**
 * Return the function that passes environment variables to later steps.
 * Each CircleCI step starts with a new environment, but Bash steps first run the file
 * in $BASH_ENV. So each variable becomes an `export NAME='value'` line in that file.
 * Every value passes through the shared shell quoting.
 * PATH is different: the file gets only the directories that setup-vp added, because Bash
 * also sources $BASH_ENV in nested scripts, where a full PATH value replaces the caller's PATH.
 * NODE_AUTH_TOKEN is a default for the same reason: a token that a command sets must stay.
 * A new env object makes exportShellEnv always write POSIX lines to $BASH_ENV,
 * even when the job sets SETUP_VP_ENV_FORMAT.
 */
function createExporter(env: NodeJS.ProcessEnv): ExportVariable {
  const file = env.BASH_ENV;
  if (!file) {
    throw new Error("BASH_ENV is not set; setup-vp needs a CircleCI step that runs in Bash.");
  }
  const target = { SETUP_VP_ENV_FILE: file };
  const basePath = (env.PATH ?? "").split(":").filter(Boolean);
  return (name, value) => {
    const added = name === "PATH" && value !== undefined ? addedPathEntries(basePath, value) : null;
    if (added) {
      extendShellPath(added, target);
    } else if (name === "NODE_AUTH_TOKEN") {
      // Only the placeholder reaches this function. A token that a later command sets must win.
      exportShellEnvDefault(name, value, target);
    } else {
      exportShellEnv(name, value, target);
    }
  };
}

// Split a new PATH into the directories before and after the entries that the step started with.
// Return null when the new PATH does not contain the old one, so the caller exports the full value.
function addedPathEntries(
  basePath: Array<string>,
  value: string,
): { prepend: Array<string>; append: Array<string> } | null {
  const entries = value.split(":").filter(Boolean);
  const known = new Set(basePath);
  const first = entries.findIndex((entry) => known.has(entry));
  if (first === -1 || !basePath.every((entry) => entries.includes(entry))) {
    return null;
  }
  const last = entries.findLastIndex((entry) => known.has(entry));
  const isNew = (entry: string): boolean => !known.has(entry);
  return {
    prepend: [...new Set(entries.slice(0, last).filter(isNew))],
    append: [...new Set(entries.slice(last + 1).filter(isNew))],
  };
}

function writeCacheKeys(workspace: Workspace, metadata: CacheMetadata): void {
  let scope = DISABLED_CACHE_KEY;
  let key = DISABLED_CACHE_KEY;
  if (metadata.ready && metadata.lockFile && metadata.lockType) {
    scope = `${process.platform}-${process.arch}-${metadata.lockType}\n`;
    key = `${createHash("sha256").update(readFileSync(metadata.lockFile)).digest("hex")}\n`;
  }
  // A second setup in the same job must start without the previous snapshot.
  mkdirSync(workspace.stateDir, { recursive: true, mode: 0o700 });
  rmSync(workspace.cacheRoot, { recursive: true, force: true });
  // The cache steps cannot be skipped at runtime, so the key files must always exist.
  writeFileSync(workspace.cacheScopeFile, scope);
  writeFileSync(workspace.cacheKeyFile, key);
  writeFileSync(workspace.cacheStateFile, JSON.stringify(metadata), { mode: 0o600 });
  mkdirSync(workspace.cacheRoot, { recursive: true });
}

function readCacheState(file: string): CacheMetadata {
  const metadata: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isCacheMetadata(metadata)) {
    throw new Error("Invalid CircleCI cache state");
  }
  return metadata;
}

/**
 * First phase: the orb runs it before restore_cache.
 * It installs Vite+ and writes the cache key files that restore_cache reads.
 * The runtime cannot call CircleCI's cache steps, so the orb splits the work into
 * prepare and finalize and puts restore_cache between them, as in Azure Pipelines.
 *
 * CIRCLE_WORKING_DIRECTORY can hold an unexpanded "~". Each step starts in that directory,
 * so the current directory is the default workspace root.
 */
export async function runPrepare(
  env: NodeJS.ProcessEnv = process.env,
  root = process.cwd(),
): Promise<void> {
  const exportVariable = createExporter(env);
  const workspace = resolveWorkspace(env, root);
  const { projectDir } = workspace;
  const context = resolutionContext(root);
  const nodeManager = parseNodeManager(env.SETUP_VP_NODE_MANAGER);
  // Validate configuration before invoking the installer.
  parsePackageManager(env.SETUP_VP_PACKAGE_MANAGER);
  parseRunInstall(env.SETUP_VP_RUN_INSTALL ?? "true");
  if (nodeManager === false && (env.SETUP_VP_NODE_VERSION || env.SETUP_VP_NODE_VERSION_FILE)) {
    throw new Error("node-version and node-version-file cannot be used with node-manager: false");
  }
  let nodeVersion = createNodeVersionResolver(context).resolveNodeVersionInput(
    {
      nodeVersion: env.SETUP_VP_NODE_VERSION,
      nodeVersionFile: env.SETUP_VP_NODE_VERSION_FILE,
    },
    projectDir,
  );
  const version = createVersionResolver(context).resolveVitePlusVersion(
    {
      version: env.SETUP_VP_VERSION,
      versionFile: env.SETUP_VP_VERSION_FILE,
      cacheDependencyPath: env.SETUP_VP_CACHE_DEPENDENCY_PATH,
    },
    projectDir,
  );

  nodeVersion =
    (await installVitePlus(version, {
      env,
      projectDir,
      nodeVersion,
      nodeManager,
      exportPath: (value) => exportVariable("PATH", value),
    })) ?? nodeVersion;

  applyEnvironmentModes(env);
  if (nodeVersion) {
    run("vp", ["env", "use", nodeVersion], { cwd: projectDir });
  }

  // Finalize runs in a later step. Keep it independent of the project's selected Node version.
  exportVariable("SETUP_VP_BOOTSTRAP_NODE", process.execPath);
  exportVariable("SETUP_VP_RUNTIME_PATH", path.resolve(process.argv[1] || ""));
  // Finalize must use the resolved version, including pins from files or lockfiles.
  exportVariable("SETUP_VP_RESOLVED_VERSION", version);

  if (isEnabled(env.SETUP_VP_CACHE)) {
    writeCacheKeys(
      workspace,
      prepareCacheMetadata({
        projectDir,
        cacheDependencyPath: env.SETUP_VP_CACHE_DEPENDENCY_PATH,
        logWarning: console.warn,
      }),
    );
  }
}

/**
 * Second phase: the orb runs it after restore_cache and before save_cache.
 * It restores the cache snapshot, installs dependencies, and exports the outputs.
 * It saves the snapshot only after an install, so that a saved key holds a complete store.
 */
export async function runFinalize(
  env: NodeJS.ProcessEnv = process.env,
  root = process.cwd(),
): Promise<void> {
  const exportVariable = createExporter(env);
  const workspace = resolveWorkspace(env, root);
  const { projectDir } = workspace;
  const runInstallEntries = parseRunInstall(env.SETUP_VP_RUN_INSTALL ?? "true");

  configureAuth(
    env.SETUP_VP_REGISTRY_URL || "",
    env.SETUP_VP_SCOPE || "",
    env,
    (name, value) => {
      // Contexts and project settings give real tokens to each step. Do not copy them to $BASH_ENV.
      const isUserConfig = name === "NPM_CONFIG_USERCONFIG" || name === "PNPM_CONFIG_USERCONFIG";
      if (isUserConfig || (name === "NODE_AUTH_TOKEN" && AUTH_PLACEHOLDER_RE.test(value ?? ""))) {
        exportVariable(name, value);
      }
    },
    projectDir,
  );

  const cacheEnabled = isEnabled(env.SETUP_VP_CACHE);
  const cacheSaveEnabled = isEnabled(env.SETUP_VP_CACHE_SAVE ?? "true");
  if (cacheEnabled) {
    env.SETUP_VP_SFW_CACHE_DIR = path.join(workspace.cacheRoot, "sfw");
  } else {
    delete env.SETUP_VP_SFW_CACHE_DIR;
  }
  const metadata = cacheEnabled ? readCacheState(workspace.cacheStateFile) : { ready: false };
  const cache = restoreCacheSnapshot(metadata, workspace.cacheRoot);

  const installCommand = await setupSfw(runInstallEntries, {
    env,
    vitePlusVersion: env.SETUP_VP_RESOLVED_VERSION || env.SETUP_VP_VERSION || "",
    sfwEnabled: isEnabled(env.SETUP_VP_SFW),
    exportVariable,
  });
  await runInstall(runInstallEntries, projectDir, installCommand);
  if (cacheSaveEnabled) {
    if (runInstallEntries.length > 0) {
      cache.save();
    } else if (cacheEnabled) {
      // Without an install, the store is incomplete, and CircleCI never replaces a saved key.
      // save_cache skips a path that does not exist, so setup only restores in this job.
      rmSync(workspace.cacheRoot, { recursive: true, force: true });
    }
  }

  const output = getCommandOutput("vp", ["--version"], { cwd: projectDir });
  if (!output) {
    throw new Error(
      "Failed to verify Vite+ installation: vp --version failed or returned no output.",
    );
  }
  console.log(output);
  const current = await readEnvCurrent(
    output,
    () => getCommandOutput("vp", ENV_CURRENT_ARGS, { cwd: projectDir }),
    console.warn,
  );
  const outputs = {
    SETUP_VP_INSTALLED_VERSION: parseInstalledVpVersion(output),
    SETUP_VP_CACHE_HIT: String(cache.hit),
    SETUP_VP_INSTALLED_NODE_VERSION: current.nodeVersion,
    SETUP_VP_PACKAGE_MANAGER_NAME: current.packageManager,
    SETUP_VP_PACKAGE_MANAGER_VERSION: current.packageManagerVersion,
  };
  for (const [name, value] of Object.entries(outputs)) {
    exportVariable(name, value);
  }
}

export async function main(phase: string): Promise<void> {
  if (phase === "prepare") {
    await runPrepare();
    return;
  }
  if (phase === "finalize") {
    await runFinalize();
    return;
  }
  fail(`invalid phase "${phase}"; expected "prepare" or "finalize"`);
}

export function isEntrypoint(argvPath = process.argv[1], moduleUrl = import.meta.url): boolean {
  return matchesEntrypoint(argvPath, moduleUrl);
}

if (isEntrypoint()) {
  const phase = process.argv[2];
  if (!phase) {
    fail('missing phase argument; expected "prepare" or "finalize"');
  }
  await main(phase).catch(fail);
}
