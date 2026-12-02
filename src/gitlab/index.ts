import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fail, matchesEntrypoint } from "../ci/entrypoint.js";
import { createVersionResolver } from "../ci/version-file.js";
import { createNodeVersionResolver } from "../ci/node-version-file.js";
import { resolutionContext } from "../ci/resolution.js";
import { installVitePlus } from "../ci/install-viteplus.js";
import { prepareCacheMetadata } from "../ci/cache.js";
import type { CacheMetadata } from "../ci/cache.js";
import { hasField } from "../ci/object.js";
import { restoreCacheSnapshot } from "../ci/cache-snapshot.js";
import { parseInstalledVpVersion } from "../ci/version.js";
import { ENV_CURRENT_ARGS, readEnvCurrent } from "../ci/env-current.js";
import { packageManagerArgs, parsePackageManager } from "../ci/package-manager.js";
import { getCommandOutput } from "../ci/process.js";
import { nodeManagerOffArgs, parseNodeManager } from "../ci/node-manager.js";
import type { RuntimeEnv } from "../ci/types.js";
import { configureAuth } from "./auth.js";
import { setupSfw } from "./install-sfw.js";
import { parseRunInstall, runInstall } from "./run-install.js";
import { exportShellEnv, run } from "./shell.js";
import { resolveProjectDir } from "./utils.js";

function isCacheMetadata(value: unknown): value is CacheMetadata {
  return (
    hasField(value, "ready") &&
    typeof value.ready === "boolean" &&
    ["cachePath", "lockFile", "lockType"].every(
      (key) => !hasField(value, key) || typeof value[key] === "string",
    )
  );
}

function readCacheState(file: string): CacheMetadata {
  const metadata: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isCacheMetadata(metadata)) {
    throw new Error("Invalid GitLab cache state");
  }
  return metadata;
}

// Switch to the image's Node.js after installation, preserving package-manager management.
export function applyEnvironmentModes(
  env: RuntimeEnv = process.env,
  runFn: typeof run = run,
): void {
  const nodeManager = parseNodeManager(env.SETUP_VP_NODE_MANAGER);
  const packageManager = parsePackageManager(env.SETUP_VP_PACKAGE_MANAGER);
  const versionOutput =
    nodeManager === false || packageManager !== undefined
      ? getCommandOutput("vp", ["--version"]) || ""
      : "";
  const packageManagerCommands = packageManagerArgs(packageManager, versionOutput);
  if (nodeManager === false) {
    runFn("vp", nodeManagerOffArgs(versionOutput));
  }
  for (const args of packageManagerCommands) {
    runFn("vp", args);
  }
}

export async function main(phase = "setup"): Promise<void> {
  const env = process.env;
  const workspaceRoot = env.CI_PROJECT_DIR || process.cwd();
  const cacheRoot = path.join(workspaceRoot, ".setup-vp-cache");
  const cacheStateFile = path.join(workspaceRoot, ".setup-vp-cache-state.json");
  const outputsFile = path.join(workspaceRoot, ".setup-vp-outputs.env");
  if (phase === "save-cache") {
    const metadata = readCacheState(cacheStateFile);
    // Do not restore the pre-install snapshot over files populated by job scripts.
    restoreCacheSnapshot(metadata, cacheRoot, console.warn, false).save();
    return;
  }
  if (phase !== "setup") {
    throw new Error(`Invalid GitLab phase: ${phase}`);
  }
  const projectDir = resolveProjectDir(env);
  // An opt-out or failed setup must not reuse state from a previous shell-runner job.
  rmSync(cacheStateFile, { force: true });
  rmSync(outputsFile, { force: true });
  const context = resolutionContext(workspaceRoot);
  const nodeManager = parseNodeManager(env.SETUP_VP_NODE_MANAGER);
  // Validate configuration before invoking the installer.
  parsePackageManager(env.SETUP_VP_PACKAGE_MANAGER);
  const runInstallEntries = parseRunInstall(env.SETUP_VP_RUN_INSTALL ?? "true");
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
      exportPath: (value) => exportShellEnv("PATH", value),
    })) ?? nodeVersion;

  applyEnvironmentModes();
  if (nodeVersion) {
    run("vp", ["env", "use", nodeVersion], { cwd: projectDir });
  }

  configureAuth(env.SETUP_VP_REGISTRY_URL || "", env.SETUP_VP_SCOPE || "", env, projectDir);

  const cacheEnabled = env.SETUP_VP_CACHE?.toLowerCase() === "true";
  if (cacheEnabled) {
    env.SETUP_VP_SFW_CACHE_DIR = path.join(cacheRoot, "sfw");
  } else {
    delete env.SETUP_VP_SFW_CACHE_DIR;
  }
  const metadata = cacheEnabled
    ? prepareCacheMetadata({
        projectDir,
        cacheDependencyPath: env.SETUP_VP_CACHE_DEPENDENCY_PATH,
        logWarning: console.warn,
      })
    : { ready: false };
  const cache = restoreCacheSnapshot(metadata, cacheRoot);
  const cacheSaveEnabled = env.SETUP_VP_CACHE_SAVE?.toLowerCase() !== "false";
  if (metadata.ready && cacheSaveEnabled) {
    writeFileSync(cacheStateFile, JSON.stringify(metadata), { mode: 0o600 });
    copyFileSync(process.argv[1], path.join(workspaceRoot, ".setup-vp-runtime.mjs"));
  }

  const installCommand = await setupSfw(runInstallEntries, env, version);
  await runInstall(runInstallEntries, projectDir, installCommand);
  if (cacheSaveEnabled) {
    cache.save();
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
    env[name] = value;
    exportShellEnv(name, value);
  }
  // Only non-secret outputs belong in a GitLab dotenv artifact.
  writeFileSync(
    outputsFile,
    Object.entries(outputs)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
    { mode: 0o600 },
  );
}

export function isEntrypoint(argvPath = process.argv[1], moduleUrl = import.meta.url): boolean {
  return matchesEntrypoint(argvPath, moduleUrl);
}

if (isEntrypoint()) {
  await main(process.argv[2]).catch(fail);
}
