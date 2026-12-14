import { ENV_CURRENT_ARGS, readEnvCurrent } from "./env-current.js";
import { getCommandOutput } from "./process.js";
import { parseInstalledVpVersion } from "./version.js";

// A type alias, not an interface, so that Object.entries gives string values.
export type InstalledOutputs = {
  SETUP_VP_INSTALLED_VERSION: string;
  SETUP_VP_CACHE_HIT: string;
  SETUP_VP_INSTALLED_NODE_VERSION: string;
  SETUP_VP_PACKAGE_MANAGER_NAME: string;
  SETUP_VP_PACKAGE_MANAGER_VERSION: string;
};

/**
 * Check that `vp` runs, and return the output variables of the setup.
 * Each integration exports the variables with its own function.
 */
export async function readInstalledOutputs(
  projectDir: string,
  cacheHit: boolean,
): Promise<InstalledOutputs> {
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
  return {
    SETUP_VP_INSTALLED_VERSION: parseInstalledVpVersion(output),
    SETUP_VP_CACHE_HIT: String(cacheHit),
    SETUP_VP_INSTALLED_NODE_VERSION: current.nodeVersion,
    SETUP_VP_PACKAGE_MANAGER_NAME: current.packageManager,
    SETUP_VP_PACKAGE_MANAGER_VERSION: current.packageManagerVersion,
  };
}
