import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fail, matchesEntrypoint } from "../ci/entrypoint.js";
import { installVitePlus } from "../ci/install-viteplus.js";
import { isCacheMetadata, prepareCacheMetadata } from "../ci/cache.js";
import type { CacheMetadata } from "../ci/cache.js";
import { restoreCacheSnapshot } from "../ci/cache-snapshot.js";
import { readInstalledOutputs } from "../ci/installed-outputs.js";
import { resolveSetupInputs } from "../ci/setup-inputs.js";
import { applyEnvironmentModes } from "../ci/environment-modes.js";
import { configureAuth } from "./auth.js";
import { setupSfw } from "./install-sfw.js";
import { runInstall } from "./run-install.js";
import { exportShellEnv, run } from "./shell.js";
import { resolveProjectDir } from "./utils.js";

export { applyEnvironmentModes };

function readCacheState(file: string): CacheMetadata {
  const metadata: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isCacheMetadata(metadata)) {
    throw new Error("Invalid GitLab cache state");
  }
  return metadata;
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
  const {
    nodeManager,
    version,
    runInstallEntries,
    nodeVersion: requestedNodeVersion,
  } = resolveSetupInputs(env, workspaceRoot, projectDir);

  const nodeVersion =
    (await installVitePlus(version, {
      env,
      projectDir,
      nodeVersion: requestedNodeVersion,
      nodeManager,
      exportPath: (value) => exportShellEnv("PATH", value),
    })) ?? requestedNodeVersion;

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

  const outputs = await readInstalledOutputs(projectDir, cache.hit);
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
