import { nodeManagerOffArgs, parseNodeManager } from "./node-manager.js";
import { packageManagerArgs, parsePackageManager } from "./package-manager.js";
import { getCommandOutput, run } from "./process.js";
import type { RuntimeEnv } from "./types.js";

/**
 * Switch to the image's Node.js after installation, preserving package-manager management.
 * Run it after the install, because it calls `vp`.
 */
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
