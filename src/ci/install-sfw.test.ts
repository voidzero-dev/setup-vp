import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { setupSfw, SFW_VERSION } from "./install-sfw.js";
import { commandPath } from "./process.js";
import type { InstallCommand } from "./types.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./process.js", () => ({ commandPath: vi.fn() }));
vi.mock("./sfw-release-digests.js", () => ({
  getSfwAssetDigest: () => createHash("sha256").update("binary").digest("hex"),
}));

afterEach(() => {
  vi.resetAllMocks();
});

describe("portable sfw preview handling", () => {
  const vitePlusVersion = "0.0.0-commit.7d848b3da1987fa60b4cf18487fcc36a2a697e94";

  it.each(["linux", "darwin", "win32"] as const)(
    "skips sfw lookup, downloads, and exports for previews on %s",
    async (platform) => {
      vi.mocked(commandPath).mockReturnValue("/bin/sfw");
      const download = vi.fn();
      const exportVariable = vi.fn();
      const logWarning = vi.fn();
      const env = { SETUP_VP_SFW: "true", PATH: "/bin" };

      const installCommand = await setupSfw([{}], {
        env,
        vitePlusVersion,
        platform,
        download,
        exportVariable,
        logWarning,
      });

      expect(installCommand).toEqual({ executable: "vp", sfw: false });
      expect(logWarning).toHaveBeenCalledExactlyOnceWith(
        `sfw was requested but is automatically disabled for Vite+ preview build ${vitePlusVersion}; Socket Firewall Free will not be used.`,
      );
      expect(commandPath).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
      expect(exportVariable).not.toHaveBeenCalled();
      expect(env.PATH).toBe("/bin");
    },
  );

  it("does not warn when sfw is already disabled for a preview", async () => {
    const logWarning = vi.fn();
    expect(await setupSfw([{}], { sfwEnabled: false, vitePlusVersion, logWarning })).toEqual({
      executable: "vp",
      sfw: false,
    });
    expect(logWarning).not.toHaveBeenCalled();
  });

  it.each(["0.3.2", "0.3.3-alpha.1", "latest", "next"])(
    "keeps sfw enabled for %s",
    async (version) => {
      vi.mocked(commandPath).mockReturnValue("/bin/sfw");
      const logWarning = vi.fn();
      expect(
        await setupSfw([{}], { sfwEnabled: true, vitePlusVersion: version, logWarning }),
      ).toEqual({ executable: "/bin/sfw", sfw: true });
      expect(logWarning).not.toHaveBeenCalled();
    },
  );
});

function createCacheFixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "setup-vp-sfw-cache-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cacheDirectory = path.join(root, "cache");
  const cachedFile = path.join(cacheDirectory, SFW_VERSION, "sfw-free-linux-x86_64", "sfw");
  const download = vi.fn(async (_url: string, file: string) => writeFileSync(file, "binary"));
  const logWarning = vi.fn();

  function setup(
    options: { env?: NodeJS.ProcessEnv; isMusl?: boolean } = {},
  ): Promise<InstallCommand> {
    return setupSfw([{}], {
      env: options.env ?? {},
      sfwEnabled: true,
      platform: "linux",
      arch: "x64",
      isMusl: options.isMusl ?? false,
      cacheDirectory,
      tempDirectory: root,
      download,
      logWarning,
    });
  }

  return { root, cacheDirectory, cachedFile, download, logWarning, setup };
}

describe("portable sfw cache", () => {
  it.skipIf(process.platform === "win32")(
    "keeps sfw executable for older cache readers and private installs",
    async () => {
      const { cachedFile, download, setup } = createCacheFixture();
      const fresh = await setup();
      expect(statSync(fresh.executable).mode & 0o777).toBe(0o755);
      expect(statSync(cachedFile).mode & 0o777).toBe(0o755);

      chmodSync(cachedFile, 0o644);
      const hit = await setup();
      expect(download).toHaveBeenCalledTimes(1);
      expect(statSync(hit.executable).mode & 0o777).toBe(0o755);
    },
  );

  it("uses a verified private copy of a cached binary", async () => {
    const { cachedFile, download, setup } = createCacheFixture();
    await setup();
    const env = { PATH: "/bin" };
    const command = await setup({ env });
    expect(download).toHaveBeenCalledTimes(1);
    expect(command.sfw).toBe(true);
    expect(command.executable).not.toBe(cachedFile);
    expect(readFileSync(command.executable, "utf8")).toBe("binary");
    expect(env.PATH).toBe(path.dirname(command.executable) + ":/bin");

    await setup({ isMusl: true });
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("replaces a cache entry with a different digest", async () => {
    const { cachedFile, download, logWarning, setup } = createCacheFixture();
    await setup();
    writeFileSync(cachedFile, "outdated binary");

    const command = await setup();

    expect(logWarning).toHaveBeenCalledWith(expect.stringContaining("invalid cached sfw"));
    expect(download).toHaveBeenCalledTimes(2);
    expect(readFileSync(command.executable, "utf8")).toBe("binary");
    expect(readFileSync(cachedFile, "utf8")).toBe("binary");
  });

  it("skips cache writes through a linked directory", async () => {
    const { root, cacheDirectory, logWarning, setup } = createCacheFixture();
    const target = path.join(root, "linked-directory-target");
    mkdirSync(target);
    symlinkSync(target, cacheDirectory, process.platform === "win32" ? "junction" : "dir");

    const command = await setup();

    expect(readFileSync(command.executable, "utf8")).toBe("binary");
    expect(logWarning).toHaveBeenCalledWith(expect.stringContaining("cache path contains a link"));
    expect(readdirSync(target)).toEqual([]);
  });

  it("warns about a digest mismatch before a successful retry", async () => {
    const { download, logWarning, setup } = createCacheFixture();
    download.mockImplementationOnce(async (_url, file) => writeFileSync(file, "corrupt"));

    const command = await setup();

    expect(logWarning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("SHA-256 mismatch"));
    expect(logWarning).toHaveBeenCalledBefore(vi.mocked(sleep));
    expect(download).toHaveBeenCalledTimes(2);
    expect(readFileSync(command.executable, "utf8")).toBe("binary");
  });

  it("rejects downloads that do not match the release digest", async () => {
    const { cachedFile, download, setup } = createCacheFixture();
    download.mockImplementation(async (_url, file) => writeFileSync(file, "incomplete download"));
    const env = { PATH: "/bin" };

    await expect(setup({ env })).rejects.toThrow("SHA-256 mismatch");
    expect(download).toHaveBeenCalledTimes(2);
    expect(env.PATH).toBe("/bin");
    expect(() => readFileSync(cachedFile)).toThrow();
  });
});
