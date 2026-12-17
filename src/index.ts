import { saveState, getState, setFailed, info, setOutput, warning } from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import { packageManagerArgs } from "./ci/package-manager.js";
import { nodeManagerOffArgs } from "./ci/node-manager.js";
import { ENV_CURRENT_ARGS, readEnvCurrent } from "./ci/env-current.js";
import { getInputs } from "./inputs.js";
import { installVitePlus } from "./install-viteplus.js";
import { setupSfw } from "./install-sfw.js";
import { runViteInstall } from "./run-install.js";
import { restoreCache } from "./cache-restore.js";
import { saveCache } from "./cache-save.js";
import { restoreToolchainCache, saveToolchainCache } from "./toolchain-cache.js";
import type { ToolchainCacheResult } from "./toolchain-cache.js";
import { restorePackageManagerCache, savePackageManagerCache } from "./package-manager-cache.js";
import { State, Outputs } from "./types.js";
import type { Inputs } from "./types.js";
import { resolveNodeVersionFile } from "./node-version-file.js";
import { resolveVitePlusVersion } from "./version-file.js";
import { configAuthentication, propagateProjectNpmrcAuth } from "./auth.js";
import { getConfiguredProjectDir } from "./utils.js";
import { parseInstalledVpVersion } from "./ci/version.js";

export async function runMain(inputs: Inputs): Promise<void> {
  // Mark that post action should run
  saveState(State.IsPost, "true");
  const projectDir = getConfiguredProjectDir(inputs);

  // Step 1: Resolve Node.js version (needed for cache key)
  let nodeVersion = inputs.nodeVersion;
  if (!nodeVersion && inputs.nodeVersionFile) {
    nodeVersion = resolveNodeVersionFile(inputs.nodeVersionFile, projectDir);
  }

  // Step 2: Resolve the Vite+ version (version > version-file > package.json >
  // lockfile > latest; see resolveVitePlusVersion) and install it.
  const version = resolveVitePlusVersion(inputs, projectDir);
  let toolchain: ToolchainCacheResult | undefined;
  if (inputs.cacheToolchain) {
    toolchain = await restoreToolchainCache({
      version,
      nodeVersion,
      nodeManager: inputs.nodeManager,
      projectDir,
    });
  }
  const cachedToolchain = toolchain?.hit ? toolchain.plan : undefined;
  const installedNodeVersion = await installVitePlus(
    { ...inputs, version, nodeVersion },
    cachedToolchain,
  );
  nodeVersion = installedNodeVersion ?? nodeVersion;

  const versionOutput =
    inputs.nodeManager === false || inputs.packageManager !== undefined
      ? (await getExecOutput("vp", ["--version"], { silent: true })).stdout
      : "";
  const packageManagerCommands = packageManagerArgs(inputs.packageManager, versionOutput);

  // Step 3: Configure Node.js after installation so opting out leaves package managers enabled.
  // Inputs validation guarantees nodeVersion is unset when node-manager is false.
  if (inputs.nodeManager === false) {
    info("Disabling Vite+ Node.js version management...");
    await exec("vp", nodeManagerOffArgs(versionOutput));
  } else if (nodeVersion) {
    info(`Setting up Node.js ${nodeVersion} via vp env use...`);
    await exec("vp", ["env", "use", nodeVersion], { cwd: projectDir });
  }

  for (const args of packageManagerCommands) {
    await exec("vp", args);
  }

  // Step 4: Configure registry authentication
  if (inputs.registryUrl) {
    configAuthentication(inputs.registryUrl, inputs.scope);
  } else {
    propagateProjectNpmrcAuth(projectDir);
  }

  // Restore the selected manager before cache discovery can download it.
  if (inputs.cacheToolchain) {
    await restorePackageManagerCache(projectDir, toolchain?.plan);
  }

  // Step 5: Restore cache if enabled
  if (inputs.cache) {
    await restoreCache(inputs);
  }

  // Step 6: Install Socket Firewall Free if requested (must run before vp install).
  // Use the resolved version so preview pins in files also disable sfw.
  const installCommand = await setupSfw({ ...inputs, version });

  // Step 7: Run vp install if requested
  if (inputs.runInstall.length > 0) {
    await runViteInstall(inputs, installCommand);
  }

  // Print version info at the end
  await setEnvironmentOutputs(projectDir, await printViteVersion(projectDir));
}

async function printViteVersion(cwd: string): Promise<string> {
  try {
    const result = await getExecOutput("vp", ["--version"], { cwd, silent: true });
    const versionOutput = result.stdout.trim();
    info(versionOutput);

    // Extract the installed global version for output (e.g. "vp v0.2.0" -> "0.2.0")
    const version = parseInstalledVpVersion(versionOutput);
    saveState(State.InstalledVersion, version);
    setOutput(Outputs.Version, version);
    return versionOutput;
  } catch (error) {
    warning(`Could not get vp version: ${String(error)}`);
    setOutput(Outputs.Version, "unknown");
    return "";
  }
}

async function setEnvironmentOutputs(cwd: string, versionOutput: string): Promise<void> {
  const current = await readEnvCurrent(
    versionOutput,
    async () => (await getExecOutput("vp", ENV_CURRENT_ARGS, { cwd, silent: true })).stdout,
    warning,
  );
  setOutput(Outputs.NodeVersion, current.nodeVersion);
  setOutput(Outputs.PackageManager, current.packageManager);
  setOutput(Outputs.PackageManagerVersion, current.packageManagerVersion);
}

export async function runPost(inputs: Inputs): Promise<void> {
  if (!inputs.cache && !inputs.cacheToolchain) {
    return;
  }

  if (!inputs.cacheSave) {
    info("Cache saving is disabled. Skipping cache save.");
    return;
  }

  await Promise.all([
    inputs.cacheToolchain ? saveToolchainCache() : undefined,
    inputs.cacheToolchain ? savePackageManagerCache() : undefined,
    inputs.cache ? saveCache() : undefined,
  ]);
}

async function main(): Promise<void> {
  const inputs = getInputs();

  if (getState(State.IsPost) === "true") {
    await runPost(inputs);
  } else {
    await runMain(inputs);
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  setFailed(error instanceof Error ? error.message : String(error));
}
