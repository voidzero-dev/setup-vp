import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import type { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isFileNotFound } from "./fs.js";
import { isWindows } from "./platform.js";
import { commandPath } from "./process.js";
import { resolveSfwEnabled } from "./sfw.js";
import { getSfwAssetDigest } from "./sfw-release-digests.js";
import type { SfwAsset } from "./sfw-release-digests.js";
import type { ExportVariable, InstallCommand, LogFn, RunInstallEntry } from "./types.js";

// All integrations use this version pin. Renovate updates it through
// .github/renovate.json so reruns of the same commit download the same release.
export const SFW_VERSION = "v1.15.4";
const SFW_RELEASE_BASE = `https://github.com/SocketDev/sfw-free/releases/download/${SFW_VERSION}`;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const DOWNLOAD_ATTEMPTS = 2;
const DOWNLOAD_RETRY_DELAY_MS = 2000;
type DownloadClient = typeof httpGet;

export function isMuslLinux(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    if (report?.header && !report.header.glibcVersionRuntime) {
      return true;
    }
  } catch {
    // Fall through to filesystem fallback.
  }
  return existsSync("/etc/alpine-release");
}

export function getSfwAssetName(
  platform: NodeJS.Platform,
  arch: string,
  isMusl: boolean,
): SfwAsset {
  if (arch === "arm64" || arch === "x64") {
    const cpu = arch === "x64" ? "x86_64" : arch;
    if (platform === "darwin") {
      return `sfw-free-macos-${cpu}`;
    }
    if (platform === "linux") {
      return `sfw-free-${isMusl ? "musl-linux" : "linux"}-${cpu}`;
    }
    if (isWindows(platform)) {
      return `sfw-free-windows-${cpu}.exe`;
    }
  }

  const libc = isMusl ? "musl" : "glibc";
  const libcSuffix = platform === "linux" ? ` (${libc})` : "";
  throw new Error(`Unsupported platform/arch for sfw: ${platform}/${arch}${libcSuffix}`);
}

function downloadFileWithShell(url: string, outputPath: string, timeoutMs: number): void {
  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const curl = commandPath("curl");
  if (curl) {
    const result = spawnSync(
      curl,
      [
        "-fsSL",
        "--connect-timeout",
        "5",
        "--max-time",
        String(timeoutSeconds),
        url,
        "-o",
        outputPath,
      ],
      { stdio: "ignore" },
    );
    if (result.status === 0) {
      return;
    }
    throw result.error || new Error(`curl failed while downloading ${url}`);
  }

  const wget = commandPath("wget");
  if (wget) {
    const result = spawnSync(
      wget,
      ["-q", "-T", String(timeoutSeconds), "-t", "2", "-O", outputPath, url],
      { stdio: "ignore" },
    );
    if (result.status === 0) {
      return;
    }
    throw result.error || new Error(`wget failed while downloading ${url}`);
  }

  throw new Error("curl or wget is required to download sfw");
}

export function downloadFile(
  url: string,
  outputPath: string,
  redirects = 0,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  clientOverride?: DownloadClient,
): Promise<void> {
  if (redirects > 5) {
    return Promise.reject(new Error(`too many redirects while downloading ${url}`));
  }

  if (!clientOverride) {
    downloadFileWithShell(url, outputPath, timeoutMs);
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const request = clientOverride(url, (response) => {
      const statusCode = response.statusCode ?? 0;
      const location = response.headers.location;
      if (statusCode >= 300 && statusCode < 400 && location) {
        response.resume();
        const nextUrl = new URL(location, url).toString();
        downloadFile(nextUrl, outputPath, redirects + 1, timeoutMs, clientOverride).then(
          () => finish(),
          finish,
        );
        return;
      }

      if (statusCode !== 200) {
        response.resume();
        finish(new Error(`download failed with HTTP ${statusCode}: ${url}`));
        return;
      }

      const file = createWriteStream(outputPath);
      response.pipe(file);
      file.on("finish", () => file.close(() => finish()));
      file.on("error", finish);
    });

    const timeout = setTimeout(() => {
      request.destroy(new Error(`download timed out after ${timeoutMs}ms: ${url}`));
    }, timeoutMs);
    request.on("error", finish);
  });
}

async function hasDigest(file: string, expected: string): Promise<boolean> {
  const hash = createHash("sha256");
  const chunks: AsyncIterable<Buffer> = createReadStream(file);
  for await (const chunk of chunks) {
    hash.update(chunk);
  }
  return hash.digest("hex") === expected;
}

async function restoreCachedBinary(
  cachedFile: string,
  executable: string,
  digest: string,
  warn: LogFn,
): Promise<boolean> {
  try {
    if ((await lstat(cachedFile)).isFile()) {
      await copyFile(cachedFile, executable);
      if (await hasDigest(executable, digest)) {
        console.log(`setup-vp: using verified cached sfw ${SFW_VERSION}`);
        return true;
      }
    }
    warn(`setup-vp: ignoring invalid cached sfw ${SFW_VERSION}`);
  } catch (error) {
    if (!isFileNotFound(error)) {
      warn(`setup-vp: could not use cached sfw ${SFW_VERSION}: ${String(error)}`);
    }
  }
  return false;
}

async function downloadVerifiedBinary(
  download: typeof downloadFile,
  asset: SfwAsset,
  executable: string,
  digest: string,
  warn: LogFn,
): Promise<void> {
  const url = `${SFW_RELEASE_BASE}/${asset}`;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      await rm(executable, { force: true });
      console.log(`setup-vp: installing sfw ${SFW_VERSION} from ${url}`);
      await download(url, executable);
      if (!(await hasDigest(executable, digest))) {
        throw new Error(`SHA-256 mismatch for sfw ${SFW_VERSION} ${asset}`);
      }
      return;
    } catch (error) {
      if (attempt === DOWNLOAD_ATTEMPTS) {
        throw error;
      }
      warn(
        `setup-vp: failed to download sfw: ${String(error)}. Retrying in ${DOWNLOAD_RETRY_DELAY_MS}ms...`,
      );
      await sleep(DOWNLOAD_RETRY_DELAY_MS);
    }
  }
}

async function prepareCacheDirectory(directory: string): Promise<void> {
  // Check ancestors before touching this entry. Windows short names may refer
  // to ordinary directories even when their resolved spelling is different.
  const parent = path.dirname(directory);
  if (parent !== directory) {
    await prepareCacheDirectory(parent);
  }

  const entry = await lstat(directory).catch(async (error: unknown) => {
    if (!isFileNotFound(error)) {
      throw error;
    }
    await mkdir(directory, { recursive: true });
    return lstat(directory);
  });
  if (!entry.isDirectory()) {
    throw new Error("The sfw cache path contains a link or a non-directory entry.");
  }
}

async function saveCachedBinary(executable: string, cachedFile: string): Promise<void> {
  const directory = path.dirname(cachedFile);
  await prepareCacheDirectory(directory);
  const staging = await mkdtemp(path.join(directory, ".setup-vp-"));
  try {
    const stagedFile = path.join(staging, path.basename(cachedFile));
    await copyFile(executable, stagedFile);
    await rename(stagedFile, cachedFile);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareVerifiedSfw(
  asset: SfwAsset,
  options: {
    name: string;
    cacheDirectory?: string;
    uploadCache?: () => Promise<void>;
    tempDirectory: string;
    download: typeof downloadFile;
    warn: LogFn;
  },
): Promise<string> {
  const { name, cacheDirectory, tempDirectory, download, warn } = options;
  const cachedFile = cacheDirectory && path.join(cacheDirectory, name);
  const digest = getSfwAssetDigest(SFW_VERSION, asset);
  if (!digest) {
    throw new Error(`Missing SHA-256 digest for sfw ${SFW_VERSION} ${asset}`);
  }
  // Execute only a verified copy in private staging. The cache can live in the checkout.
  const sfwDir = await mkdtemp(path.resolve(tempDirectory, "setup-vp-sfw-"));
  const sfwBin = path.join(sfwDir, name);

  try {
    const cacheHit = cachedFile && (await restoreCachedBinary(cachedFile, sfwBin, digest, warn));
    if (!cacheHit) {
      await downloadVerifiedBinary(download, asset, sfwBin, digest, warn);
    }
    // Older releases execute the cached file directly. Preserve its execute bits when copying.
    await chmod(sfwBin, 0o755);
    if (cachedFile && !cacheHit) {
      try {
        await saveCachedBinary(sfwBin, cachedFile);
        await options.uploadCache?.();
      } catch (error) {
        warn(`setup-vp: could not save verified sfw ${SFW_VERSION}: ${String(error)}`);
      }
    }
    return sfwBin;
  } catch (error) {
    await rm(sfwDir, { recursive: true, force: true });
    throw error;
  }
}

export async function setupSfw(
  runInstallEntries: Array<RunInstallEntry>,
  options: {
    env?: NodeJS.ProcessEnv;
    sfwEnabled?: boolean;
    vitePlusVersion?: string;
    logWarning?: LogFn;
    exportVariable?: ExportVariable;
    platform?: NodeJS.Platform;
    arch?: string;
    isMusl?: boolean;
    download?: typeof downloadFile;
    cacheDirectory?: string;
    tempDirectory?: string;
  } = {},
): Promise<InstallCommand> {
  const {
    env = process.env,
    sfwEnabled = env.SETUP_VP_SFW === "true",
    vitePlusVersion = "",
    logWarning: warn = console.warn,
  } = options;
  if (!resolveSfwEnabled(sfwEnabled, vitePlusVersion, warn)) {
    return { executable: "vp", sfw: false };
  }

  if (runInstallEntries.length === 0) {
    console.log(
      "setup-vp: sfw was requested but run-install is disabled; sfw will not be invoked.",
    );
    return { executable: "vp", sfw: false };
  }

  const existing = commandPath("sfw", env);
  if (existing) {
    console.log(`setup-vp: using existing sfw on PATH: ${existing}`);
    return { executable: existing, sfw: true };
  }

  const { platform = process.platform, arch = process.arch, isMusl = isMuslLinux() } = options;
  let asset: SfwAsset;
  try {
    asset = getSfwAssetName(platform, arch, isMusl);
  } catch {
    console.error(
      `setup-vp: sfw has no published binary for this runner's platform/architecture (process.platform=${platform}, process.arch=${arch}, musl=${isMusl}) and none was found on PATH; falling back to plain vp install.`,
    );
    return { executable: "vp", sfw: false };
  }

  const windows = isWindows(platform);
  const name = windows ? "sfw.exe" : "sfw";
  const cacheDirectory = options.cacheDirectory || env.SETUP_VP_SFW_CACHE_DIR;
  const sfwBin = await prepareVerifiedSfw(asset, {
    name,
    cacheDirectory: cacheDirectory && path.resolve(cacheDirectory, SFW_VERSION, asset),
    tempDirectory: options.tempDirectory || tmpdir(),
    download: options.download ?? downloadFile,
    warn,
  });
  const pathSeparator = windows ? ";" : ":";
  env.PATH = `${path.dirname(sfwBin)}${pathSeparator}${env.PATH || ""}`;
  options.exportVariable?.("PATH", env.PATH);
  return { executable: sfwBin, sfw: true };
}
