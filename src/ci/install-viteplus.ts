import { isFileNotFound } from "./fs.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isWindows } from "./platform.js";
import { createInstallerNodeContext } from "./installer-node.js";
import { createInstallerEnvironment } from "./installer-env.js";
import { runInstallerWithRetry } from "./installer-retry.js";
import {
  appendFallbackBinToPath,
  getInstallScriptCommand,
  removeVitePlusDirsFile,
  resolveVitePlusBinDirs,
} from "./vp-dirs.js";

export function getVitePlusHome(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = isWindows(platform) ? env.USERPROFILE || homedir() : env.HOME || homedir();
  return join(home, ".vite-plus");
}

function runInstallCommand(
  url: string,
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  cwd?: string,
): number {
  const { command, args } = getInstallScriptCommand(url, platform, env.VP_VPDIRS_AWARE === "1");
  const spawnOptions = {
    env: { ...process.env, ...env },
    cwd,
    stdio: "inherit" as const,
  };
  let result = spawnSync(command, args, spawnOptions);
  // GitLab PowerShell Desktop runners need not have PowerShell Core installed.
  // Only fall back when the executable is missing, not when an installer fails.
  if (isWindows(platform) && isFileNotFound(result.error)) {
    result = spawnSync("powershell.exe", args, spawnOptions);
  }
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

export async function installVitePlus(
  version: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    projectDir?: string;
    nodeVersion?: string;
    nodeManager?: boolean;
    prependPath?: (binDir: string) => void;
    exportPath?: (path: string) => void;
    sleep?: (ms: number) => Promise<void>;
    runInstall?: typeof runInstallCommand;
    logWarningFn?: (message: string) => void;
  } = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const targetEnv = options.env ?? process.env;
  const prependPath = options.prependPath;
  const runInstall = options.runInstall ?? runInstallCommand;
  const warn = options.logWarningFn ?? console.warn;

  const nodeContext = createInstallerNodeContext(
    options.nodeVersion,
    options.nodeManager,
    options.projectDir,
  );
  const { env, dirsFile } = createInstallerEnvironment(version, targetEnv, nodeContext.env);

  function ensureBinInPath(): void {
    const { bin, fallbackBin } = resolveVitePlusBinDirs(
      version,
      dirsFile,
      join(getVitePlusHome(platform, targetEnv), "bin"),
    );
    const separator = isWindows(platform) ? ";" : ":";
    if (!targetEnv.PATH?.split(separator).includes(bin)) {
      targetEnv.PATH = `${bin}${separator}${targetEnv.PATH || ""}`;
      prependPath?.(bin);
    }
    if (fallbackBin) {
      targetEnv.PATH = appendFallbackBinToPath(targetEnv.PATH, fallbackBin, platform);
    }
    options.exportPath?.(targetEnv.PATH);
  }

  try {
    await runInstallerWithRetry(version, {
      attempt: (url) => {
        nodeContext.reset();
        return runInstall(url, env, platform, options.projectDir);
      },
      warn: (message) => warn(`setup-vp: ${message}`),
      platform,
      delay: options.sleep,
    });
    ensureBinInPath();
    return nodeContext.resolvedVersion();
  } finally {
    if (dirsFile) {
      removeVitePlusDirsFile(dirsFile);
    }
    nodeContext.dispose();
  }
}
