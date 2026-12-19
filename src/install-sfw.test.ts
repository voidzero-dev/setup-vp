import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: vi.fn(),
  addPath: vi.fn(),
}));
vi.mock("@actions/cache", () => ({
  restoreCache: vi.fn(),
  saveCache: vi.fn(),
}));
vi.mock("@actions/exec", () => ({
  exec: vi.fn(),
}));
vi.mock("./ci/process.js", () => ({ commandPath: vi.fn() }));
vi.mock("./ci/sfw-release-digests.js", () => ({
  getSfwAssetDigest: () => createHash("sha256").update("binary").digest("hex"),
}));
vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

import { restoreCache, saveCache } from "@actions/cache";
import { addPath, info, warning } from "@actions/core";
import { exec } from "@actions/exec";
import { commandPath } from "./ci/process.js";
import { SFW_VERSION } from "./ci/install-sfw.js";
import { getSfwAssetName, installSfw, isSfwSupported, setupSfw } from "./install-sfw.js";
import type { Inputs } from "./types.js";

describe("getSfwAssetName", () => {
  it("returns macOS arm64 asset", () => {
    expect(getSfwAssetName("darwin", "arm64", false)).toBe("sfw-free-macos-arm64");
  });

  it("returns macOS x64 asset", () => {
    expect(getSfwAssetName("darwin", "x64", false)).toBe("sfw-free-macos-x86_64");
  });

  it("ignores isMusl on darwin", () => {
    expect(getSfwAssetName("darwin", "arm64", true)).toBe("sfw-free-macos-arm64");
    expect(getSfwAssetName("darwin", "x64", true)).toBe("sfw-free-macos-x86_64");
  });

  it("returns Linux glibc arm64 asset", () => {
    expect(getSfwAssetName("linux", "arm64", false)).toBe("sfw-free-linux-arm64");
  });

  it("returns Linux glibc x64 asset", () => {
    expect(getSfwAssetName("linux", "x64", false)).toBe("sfw-free-linux-x86_64");
  });

  it("returns Linux musl arm64 asset", () => {
    expect(getSfwAssetName("linux", "arm64", true)).toBe("sfw-free-musl-linux-arm64");
  });

  it("returns Linux musl x64 asset", () => {
    expect(getSfwAssetName("linux", "x64", true)).toBe("sfw-free-musl-linux-x86_64");
  });

  it("returns Windows arm64 asset", () => {
    expect(getSfwAssetName("win32", "arm64", false)).toBe("sfw-free-windows-arm64.exe");
  });

  it("returns Windows x64 asset", () => {
    expect(getSfwAssetName("win32", "x64", false)).toBe("sfw-free-windows-x86_64.exe");
  });

  it("ignores isMusl on win32", () => {
    expect(getSfwAssetName("win32", "x64", true)).toBe("sfw-free-windows-x86_64.exe");
  });

  it("throws on unsupported platform", () => {
    expect(() => getSfwAssetName("freebsd", "x64", false)).toThrow(/freebsd\/x64/);
  });

  it("throws on unsupported arch", () => {
    expect(() => getSfwAssetName("linux", "ia32", false)).toThrow(/linux\/ia32/);
  });

  it("includes libc in error message for unsupported Linux arch", () => {
    expect(() => getSfwAssetName("linux", "ia32", true)).toThrow(/musl/);
    expect(() => getSfwAssetName("linux", "ia32", false)).toThrow(/glibc/);
  });
});

describe("isSfwSupported", () => {
  // Passes platform/arch/isMusl as explicit args so the test doesn't depend on
  // the runtime host (matters for self-hosted runners on unsupported archs).
  it("returns true for every supported platform + arch combo", () => {
    // macOS / Windows are supported as of vite-plus v0.1.23
    expect(isSfwSupported("darwin", "arm64", false)).toBe(true);
    expect(isSfwSupported("darwin", "x64", false)).toBe(true);
    expect(isSfwSupported("win32", "arm64", false)).toBe(true);
    expect(isSfwSupported("win32", "x64", false)).toBe(true);
    // Linux, both libc flavours
    expect(isSfwSupported("linux", "x64", false)).toBe(true);
    expect(isSfwSupported("linux", "arm64", false)).toBe(true);
    expect(isSfwSupported("linux", "x64", true)).toBe(true);
    expect(isSfwSupported("linux", "arm64", true)).toBe(true);
  });

  it("returns false when the platform/arch has no published sfw asset", () => {
    expect(isSfwSupported("linux", "ia32", false)).toBe(false);
    expect(isSfwSupported("linux", "ppc64", false)).toBe(false);
    expect(isSfwSupported("linux", "ia32", true)).toBe(false);
    expect(isSfwSupported("darwin", "ia32", false)).toBe(false);
    expect(isSfwSupported("freebsd", "x64", false)).toBe(false);
  });
});

// --- setupSfw / installSfw branch tests ------------------------------------
//
// Stubbing process.platform / process.arch requires Object.defineProperty
// because the descriptors are non-writable by default. We save and restore
// in afterEach to avoid leaking state between tests.
const originalPlatform = process.platform;
const originalArch = process.arch;

function stubPlatform(platform: NodeJS.Platform, arch: string): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "arch", { value: arch, configurable: true });
}

function makeInputs(overrides: Partial<Inputs> = {}): Inputs {
  return {
    version: "latest",
    nodeVersion: undefined,
    nodeVersionFile: undefined,
    workingDirectory: undefined,
    runInstall: [{}],
    sfw: true,
    cache: false,
    cacheSave: true,
    cacheDependencyPath: undefined,
    registryUrl: undefined,
    scope: undefined,
    ...overrides,
  };
}

describe("setupSfw", () => {
  const previewVersion = "0.0.0-commit.7d848b3da1987fa60b4cf18487fcc36a2a697e94";

  beforeEach(() => {
    vi.resetAllMocks();
    stubPlatform("linux", "x64");
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
  });

  it("selects plain vp silently when inputs.sfw is false", async () => {
    expect(await setupSfw(makeInputs({ sfw: false }))).toEqual({ executable: "vp", sfw: false });
    expect(info).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "disables sfw for preview builds on %s even when sfw is on PATH",
    async (platform) => {
      stubPlatform(platform, "x64");
      vi.mocked(commandPath).mockReturnValue("/usr/bin/sfw");

      expect(await setupSfw(makeInputs({ version: previewVersion }))).toEqual({
        executable: "vp",
        sfw: false,
      });

      expect(warning).toHaveBeenCalledExactlyOnceWith(
        `sfw was requested but is automatically disabled for Vite+ preview build ${previewVersion}; Socket Firewall Free will not be used.`,
      );
      expect(commandPath).not.toHaveBeenCalled();
      expect(restoreCache).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      expect(addPath).not.toHaveBeenCalled();
    },
  );

  it("does not warn about preview builds when sfw is already disabled", async () => {
    expect(await setupSfw(makeInputs({ sfw: false, version: previewVersion }))).toEqual({
      executable: "vp",
      sfw: false,
    });
    expect(warning).not.toHaveBeenCalled();
  });

  it.each(["0.3.2", "0.3.3-alpha.1", "latest", "next"])(
    "keeps sfw enabled for %s",
    async (version) => {
      vi.mocked(commandPath).mockReturnValue("/usr/bin/sfw");
      expect(await setupSfw(makeInputs({ version }))).toEqual({
        executable: "/usr/bin/sfw",
        sfw: true,
      });
      expect(warning).not.toHaveBeenCalled();
    },
  );

  it("selects plain vp with an info log when run-install is empty", async () => {
    expect(await setupSfw(makeInputs({ runInstall: [] }))).toEqual({
      executable: "vp",
      sfw: false,
    });
    expect(info).toHaveBeenCalledWith(expect.stringContaining("`run-install` is disabled"));
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    ["darwin", "arm64", "/usr/local/bin/sfw"],
    ["linux", "x64", "/usr/bin/sfw"],
  ] as const)(
    "uses an existing sfw on PATH on %s and skips the download",
    async (platform, arch, executable) => {
      stubPlatform(platform, arch);
      vi.mocked(commandPath).mockReturnValue(executable);

      expect(await setupSfw(makeInputs())).toEqual({ executable, sfw: true });
      expect(info).toHaveBeenCalledWith(expect.stringContaining("Using existing sfw on PATH"));
      expect(commandPath).toHaveBeenCalledExactlyOnceWith("sfw");
      expect(restoreCache).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    },
  );

  it("falls back with a warning on an unsupported arch + no sfw on PATH", async () => {
    stubPlatform("linux", "ia32");
    vi.mocked(commandPath).mockReturnValue(undefined);
    expect(await setupSfw(makeInputs())).toEqual({ executable: "vp", sfw: false });
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("no published binary for this runner"),
    );
    expect(restoreCache).not.toHaveBeenCalled();
  });
});

function mockDownload(contents: string) {
  vi.mocked(exec).mockImplementation(async (shell, args, options) => {
    const windows = shell === "pwsh";
    const filename = windows ? "sfw.exe" : "sfw";
    expect(args?.[1]).toContain(`${windows ? "-OutFile" : "-o"} '${filename}'`);
    writeFileSync(join(options!.cwd!, filename), contents);
    return 0;
  });
}

describe("installSfw", () => {
  let root: string;
  let cachedFile: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "setup-vp-sfw-")));
    cachedFile = join(root, "sfw-bin", "sfw");
    vi.stubEnv("RUNNER_TEMP", root);
    vi.resetAllMocks();
    stubPlatform("linux", "x64");
    vi.spyOn(process.report, "getReport").mockReturnValue({
      header: { glibcVersionRuntime: "2.39" },
    });
    mockDownload("binary");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
    rmSync(root, { recursive: true, force: true });
  });

  function restoreBinary(contents: string) {
    mkdirSync(dirname(cachedFile));
    writeFileSync(cachedFile, contents);
    vi.mocked(restoreCache).mockResolvedValueOnce(`sfw-${SFW_VERSION}-linux-x64-glibc`);
  }

  it("executes a private copy of a verified cache hit", async () => {
    restoreBinary("binary");
    const executable = await installSfw();
    writeFileSync(cachedFile, "changed after verification");
    expect(readFileSync(executable, "utf8")).toBe("binary");
    expect(exec).not.toHaveBeenCalled();
    expect(saveCache).not.toHaveBeenCalled();
    expect(addPath).toHaveBeenCalledExactlyOnceWith(dirname(executable));
  });

  it("downloads a verified replacement for an invalid cache entry", async () => {
    restoreBinary("corrupt");
    const executable = await installSfw();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("invalid cached sfw"));
    expect(exec).toHaveBeenCalledTimes(1);
    expect(readFileSync(executable, "utf8")).toBe("binary");
    expect(addPath).toHaveBeenCalledExactlyOnceWith(dirname(executable));
  });

  it("retries a digest mismatch and never exposes or caches an unverified download", async () => {
    mockDownload("corrupt");
    await expect(setupSfw(makeInputs())).rejects.toThrow("SHA-256 mismatch");
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("SHA-256 mismatch"));
    expect(exec).toHaveBeenCalledTimes(2);
    expect(addPath).not.toHaveBeenCalled();
    expect(saveCache).not.toHaveBeenCalled();
  });

  it.each([
    ["linux", "x64", false, "sfw-free-linux-x86_64", "bash", "-c"],
    ["linux", "arm64", true, "sfw-free-musl-linux-arm64", "bash", "-c"],
    ["darwin", "arm64", false, "sfw-free-macos-arm64", "bash", "-c"],
    ["win32", "x64", false, "sfw-free-windows-x86_64.exe", "pwsh", "-Command"],
  ] as const)(
    "downloads and caches the shared SFW version on %s/%s (musl=%s)",
    async (platform, arch, isMusl, asset, shell, commandFlag) => {
      stubPlatform(platform, arch);
      if (isMusl) {
        vi.spyOn(process.report, "getReport").mockReturnValue({ header: {} });
      }
      vi.mocked(restoreCache).mockResolvedValueOnce(undefined);
      vi.mocked(saveCache).mockResolvedValueOnce(123);

      const { executable } = await setupSfw(makeInputs());
      expect(process.report.getReport).toHaveBeenCalledTimes(platform === "linux" ? 1 : 0);
      const filename = platform === "win32" ? "sfw.exe" : "sfw";
      const cacheDir = join(root, "sfw-bin");
      expect(readFileSync(join(cacheDir, filename), "utf8")).toBe("binary");
      expect(dirname(executable)).not.toBe(cacheDir);

      const cacheKey = `sfw-${SFW_VERSION}-${platform}-${arch}-${isMusl ? "musl" : "glibc"}`;
      expect(restoreCache).toHaveBeenCalledExactlyOnceWith([cacheDir], cacheKey);
      expect(exec).toHaveBeenCalledExactlyOnceWith(
        shell,
        [
          commandFlag,
          expect.stringContaining(
            `https://github.com/SocketDev/sfw-free/releases/download/${SFW_VERSION}/${asset}`,
          ),
        ],
        { cwd: dirname(executable) },
      );
      expect(saveCache).toHaveBeenCalledExactlyOnceWith([cacheDir], cacheKey);
      expect(info).toHaveBeenCalledWith(expect.stringContaining("sfw cached under key"));
    },
  );

  it("falls through to download when cache restore throws", async () => {
    vi.mocked(restoreCache).mockRejectedValueOnce(new Error("cache service down"));
    await installSfw();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("cache restore failed"));
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("warns and continues when cache save throws", async () => {
    vi.mocked(saveCache).mockRejectedValueOnce(new Error("ReserveCacheError"));
    const executable = await installSfw();
    expect(readFileSync(executable, "utf8")).toBe("binary");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("ReserveCacheError"));
  });

  it("continues without reporting a successful upload when cache save returns -1", async () => {
    vi.mocked(saveCache).mockResolvedValueOnce(-1);
    const executable = await installSfw();
    expect(readFileSync(executable, "utf8")).toBe("binary");
    expect(saveCache).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining("sfw cached under key"));
  });
});
