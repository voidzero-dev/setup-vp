import { parseNodeManager } from "./node-manager.js";
import { createNodeVersionResolver } from "./node-version-file.js";
import { parsePackageManager } from "./package-manager.js";
import { resolutionContext } from "./resolution.js";
import { parseRunInstall } from "./run-install.js";
import type { RunInstallEntry, RuntimeEnv } from "./types.js";
import { createVersionResolver } from "./version-file.js";

export interface SetupInputs {
  nodeManager: boolean | undefined;
  nodeVersion: string | undefined;
  version: string;
  runInstallEntries: Array<RunInstallEntry>;
}

/**
 * Validate the SETUP_VP_* inputs and resolve the Node.js and Vite+ versions.
 * Call it before the installer, so that an invalid input fails the job early.
 */
export function resolveSetupInputs(
  env: RuntimeEnv,
  workspaceRoot: string,
  projectDir: string,
): SetupInputs {
  const context = resolutionContext(workspaceRoot);
  const nodeManager = parseNodeManager(env.SETUP_VP_NODE_MANAGER);
  // Validate configuration before invoking the installer.
  parsePackageManager(env.SETUP_VP_PACKAGE_MANAGER);
  const runInstallEntries = parseRunInstall(env.SETUP_VP_RUN_INSTALL ?? "true");
  if (nodeManager === false && (env.SETUP_VP_NODE_VERSION || env.SETUP_VP_NODE_VERSION_FILE)) {
    throw new Error("node-version and node-version-file cannot be used with node-manager: false");
  }
  const nodeVersion = createNodeVersionResolver(context).resolveNodeVersionInput(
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
  return { nodeManager, nodeVersion, version, runInstallEntries };
}
