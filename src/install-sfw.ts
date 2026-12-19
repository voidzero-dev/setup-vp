import { restoreCache, saveCache } from "@actions/cache";
import { info, warning, addPath } from "@actions/core";
import { exec } from "@actions/exec";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getSfwAssetName, isMuslLinux, prepareVerifiedSfw, SFW_VERSION } from "./ci/install-sfw.js";
import { isWindows } from "./ci/platform.js";
import { commandPath } from "./ci/process.js";
import { resolveSfwEnabled } from "./ci/sfw.js";
import type { InstallCommand } from "./ci/types.js";
import type { Inputs } from "./types.js";

export { getSfwAssetName };

const CURL_TIMEOUT_FLAGS = "--connect-timeout 5 --max-time 60";
const PWSH_TIMEOUT_SEC = 60;

// sfw is supported wherever a published sfw asset exists for the runner's
// platform + arch (+ libc on Linux). macOS / Windows work since vite-plus
// v0.1.23, which honors HTTPS_PROXY and trusts SSL_CERT_FILE so vp's rustls
// no longer rejects sfw's CA (see https://github.com/voidzero-dev/setup-vp/issues/73).
// We still fall back when no sfw asset exists for the runner's arch (e.g.,
// riscv64 / ppc64 self-hosted runners), so the action degrades gracefully
// instead of throwing.
export function isSfwSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl: boolean = isMuslLinux(),
): boolean {
  // Defensive: `!!asset` keeps this correct even if `getSfwAssetName` is later
  // refactored to return `undefined`/`null` instead of throw. The try/catch
  // still covers the current throwing contract.
  try {
    const asset = getSfwAssetName(platform, arch, isMusl);
    return !!asset;
  } catch {
    return false;
  }
}

export async function installSfw(musl = isMuslLinux()): Promise<string> {
  const asset = getSfwAssetName(process.platform, process.arch, musl);
  const name = isWindows() ? "sfw.exe" : "sfw";
  const tempDirectory = realpathSync(process.env.RUNNER_TEMP || tmpdir());
  const cacheDir = join(tempDirectory, "sfw-bin");
  const cacheKey = `sfw-${SFW_VERSION}-${process.platform}-${process.arch}-${musl ? "musl" : "glibc"}`;
  let matchedKey: string | undefined;
  try {
    matchedKey = await restoreCache([cacheDir], cacheKey);
  } catch (error) {
    warning(`sfw cache restore failed: ${String(error)}`);
  }

  const executable = await prepareVerifiedSfw(asset, {
    name,
    tempDirectory,
    cacheDirectory: cacheDir,
    download: runDownloadCommand,
    warn: warning,
    uploadCache: async () => {
      // GitHub caches are immutable, even when the restored file failed verification.
      if (!matchedKey && (await saveCache([cacheDir], cacheKey)) !== -1) {
        info(`sfw cached under key: ${cacheKey}`);
      }
    },
  });
  addPath(dirname(executable));
  return executable;
}

export function findSfwOnPath(): string | null {
  return commandPath("sfw") ?? null;
}

// Decide what to do with `sfw: true`. Returns the executable and whether it
// wraps vp. Centralizes all the cases and emits one log message per
// branch so the chosen path is always visible.
//
// macOS / Windows / Linux are all supported as of vite-plus v0.1.23 (older vp
// versions hit a TLS handshake failure on macOS/Windows — see #73). If a user
// pins vp < 0.1.23 on macOS/Windows with sfw enabled, `sfw vp install` will
// fail the handshake; that's a documented requirement, not something we guard
// against here.
export async function setupSfw(inputs: Inputs): Promise<InstallCommand> {
  if (!resolveSfwEnabled(inputs.sfw, inputs.version, warning)) {
    return { executable: "vp", sfw: false };
  }

  if (inputs.runInstall.length === 0) {
    info("sfw was requested but `run-install` is disabled; sfw will not be invoked.");
    return { executable: "vp", sfw: false };
  }

  const existing = findSfwOnPath();
  if (existing) {
    info(`Using existing sfw on PATH: ${existing}`);
    return { executable: existing, sfw: true };
  }

  const musl = isMuslLinux();
  if (!isSfwSupported(process.platform, process.arch, musl)) {
    const env = `process.platform=${process.platform}, process.arch=${process.arch}, musl=${musl}`;
    warning(
      `sfw has no published binary for this runner's platform/architecture (${env}) and none was found on PATH; falling back to plain \`vp install\`. To enable sfw here, install a working sfw binary on PATH in an earlier step (e.g. via \`socketdev/action@<sha>\` or a custom install).`,
    );
    return { executable: "vp", sfw: false };
  }

  return { executable: await installSfw(musl), sfw: true };
}

async function runDownloadCommand(url: string, outPath: string): Promise<void> {
  const options = { cwd: dirname(outPath) };
  const name = basename(outPath);
  if (isWindows()) {
    await exec(
      "pwsh",
      [
        "-Command",
        `Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile '${name}' -TimeoutSec ${PWSH_TIMEOUT_SEC}`,
      ],
      options,
    );
  } else {
    await exec("bash", ["-c", `curl -fsSL ${CURL_TIMEOUT_FLAGS} -o '${name}' '${url}'`], options);
  }
}
