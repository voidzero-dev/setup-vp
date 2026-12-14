import { exportShellEnv } from "./shell.js";
import {
  downloadFile,
  getSfwAssetName,
  isMuslLinux,
  setupSfw as setupSfwCore,
  SFW_VERSION,
} from "../ci/install-sfw.js";
import type { InstallCommand, RunInstallEntry } from "./types.js";

export { downloadFile, getSfwAssetName, isMuslLinux, SFW_VERSION };

export async function setupSfw(
  runInstallEntries: Array<RunInstallEntry>,
  env: NodeJS.ProcessEnv = process.env,
  vitePlusVersion = "",
): Promise<InstallCommand> {
  return setupSfwCore(runInstallEntries, {
    env,
    vitePlusVersion,
    tempDirectory: env.SETUP_VP_SFW_TEMP_DIR,
    exportVariable: (name, value) => exportShellEnv(name, value, env),
  });
}
