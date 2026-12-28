import { info, warning, addPath, exportVariable } from "@actions/core";
import { exec } from "@actions/exec";
import { delimiter, join } from "node:path";
import {
  appendFallbackBinToPath,
  getInstallScriptCommand,
  removeVitePlusDirsFile,
  resolveVitePlusBinDirs,
} from "./ci/vp-dirs.js";
import type { VitePlusBinDirs } from "./ci/vp-dirs.js";
import type { Inputs } from "./types.js";
import { DISPLAY_NAME } from "./types.js";
import { getConfiguredProjectDir, getVitePlusHome } from "./utils.js";
import { findReusableVitePlus } from "./reuse-viteplus.js";
import { createInstallerNodeContext } from "./ci/installer-node.js";
import { createInstallerEnvironment } from "./ci/installer-env.js";
import { runInstallerWithRetry } from "./ci/installer-retry.js";
import type { ToolchainCachePlan } from "./ci/toolchain-cache.js";
import { bootstrapToolchain } from "./bootstrap-toolchain.js";

export async function installVitePlus(
  inputs: Inputs,
  cachedToolchain?: ToolchainCachePlan,
): Promise<string | undefined> {
  const { version } = inputs;

  const existingDirs = findReusableVitePlus(version);
  if (existingDirs) {
    // Prepend even when already present later on PATH: another installation
    // must not shadow the version that passed the reuse checks.
    ensureVitePlusBinsInPath(existingDirs, true);
    info(`Reusing ${DISPLAY_NAME}@${version} from ${existingDirs.bin}`);
    return;
  }

  info(`Installing ${DISPLAY_NAME}@${version}...`);

  const projectDir = getConfiguredProjectDir(inputs);
  const nodeContext = createInstallerNodeContext(
    inputs.nodeVersion,
    inputs.nodeManager,
    projectDir,
  );
  const { env, dirsFile } = createInstallerEnvironment(version, process.env, nodeContext.env);

  try {
    if (cachedToolchain?.version === version) {
      try {
        nodeContext.reset();
        const dirs = await bootstrapToolchain(cachedToolchain, env, projectDir);
        if (dirs) {
          ensureVitePlusBinsInPath(dirs, true);
          info(`Activated cached ${DISPLAY_NAME}@${version} with native setup.`);
          return nodeContext.resolvedVersion();
        }
      } catch (error) {
        warning(`Cached native setup failed; using the installer: ${String(error)}`);
      }
    }
    await runInstallerWithRetry(version, {
      attempt: (url) => {
        nodeContext.reset();
        return runInstallCommand(url, env, projectDir);
      },
      warn: warning,
    });
    ensureVitePlusBinInPath(version, dirsFile);
    return nodeContext.resolvedVersion();
  } finally {
    if (dirsFile) {
      removeVitePlusDirsFile(dirsFile);
    }
    nodeContext.dispose();
  }
}

async function runInstallCommand(
  url: string,
  env: { [key: string]: string },
  cwd: string,
): Promise<number> {
  const options = { env, cwd, ignoreReturnCode: true };
  const { command, args } = getInstallScriptCommand(
    url,
    process.platform,
    env.VP_VPDIRS_AWARE === "1",
  );
  return exec(command, args, options);
}

function ensureVitePlusBinInPath(version: string, dirsFile: string | undefined): void {
  ensureVitePlusBinsInPath(
    resolveVitePlusBinDirs(version, dirsFile, join(getVitePlusHome(), "bin")),
  );
}

function ensureVitePlusBinsInPath({ bin, fallbackBin }: VitePlusBinDirs, prepend = false): void {
  if (prepend || !process.env.PATH?.split(delimiter).includes(bin)) {
    addPath(bin);
  }
  if (fallbackBin) {
    // GITHUB_PATH only prepends. Export the full PATH so system executables
    // stay ahead of fallback shims in this action and subsequent steps.
    exportVariable("PATH", appendFallbackBinToPath(process.env.PATH, fallbackBin));
  }
}
