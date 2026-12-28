import { setTimeout as sleep } from "node:timers/promises";
import { getInstallScriptUrls } from "./install-script-urls.js";
import { DISPLAY_NAME } from "./types.js";
import type { LogFn } from "./types.js";

const INSTALL_MAX_ROUNDS = 2;
const INSTALL_RETRY_DELAY_MS = 2000;

/**
 * Run the install script until one attempt exits with code 0, and throw when all attempts fail.
 * Prefer the script pinned to the requested version's git ref. Fall back to the latest script
 * only after all pinned sources fail (see install-script-urls.ts for the rationale).
 */
export async function runInstallerWithRetry(
  version: string,
  options: {
    attempt: (url: string) => number | Promise<number>;
    warn: LogFn;
    platform?: NodeJS.Platform;
    delay?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const { attempt, warn, platform, delay = sleep } = options;
  const { pinned, latest } = getInstallScriptUrls(version, platform);
  const totalUrls = pinned.length + latest.length;
  const maxAttempts = INSTALL_MAX_ROUNDS * totalUrls;
  let failureReason = "";
  let attempts = 0;

  async function tryUrls(urls: Array<string>): Promise<boolean> {
    const rounds = Array.from<Array<string>>({ length: INSTALL_MAX_ROUNDS }).fill(urls);
    for (const url of rounds.flat()) {
      attempts += 1;
      try {
        const exitCode = await attempt(url);
        if (exitCode === 0) {
          return true;
        }
        failureReason = `exit code ${exitCode}`;
      } catch (error) {
        failureReason = error instanceof Error ? error.message : String(error);
      }

      if (attempts < maxAttempts) {
        warn(
          `Failed to install ${DISPLAY_NAME} from ${url} (${failureReason}). Retrying in ${INSTALL_RETRY_DELAY_MS}ms... (attempt ${attempts + 1}/${maxAttempts})`,
        );
        await delay(INSTALL_RETRY_DELAY_MS);
      }
    }
    return false;
  }

  if (pinned.length > 0) {
    if (await tryUrls(pinned)) {
      return;
    }
    warn(
      `Could not fetch the install script pinned to ${DISPLAY_NAME}@${version}. Falling back to the latest install script. The latest script may not be compatible with ${version}.`,
    );
  }

  if (!(await tryUrls(latest))) {
    throw new Error(
      `Failed to install ${DISPLAY_NAME} after ${maxAttempts} attempts across ${totalUrls} URL(s): ${failureReason}`,
    );
  }
}
