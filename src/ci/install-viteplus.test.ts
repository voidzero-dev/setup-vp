import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installVitePlus } from "./install-viteplus.js";

const { spawnSync } = vi.hoisted(() => ({
  spawnSync:
    vi.fn<
      (command: string, args: Array<string>, options: SpawnSyncOptions) => SpawnSyncReturns<Buffer>
    >(),
}));
vi.mock("node:child_process", () => ({ spawnSync }));

function result(status: number | null, error?: NodeJS.ErrnoException): SpawnSyncReturns<Buffer> {
  return {
    pid: 1,
    output: [],
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    status,
    signal: null,
    error,
  };
}

const missingCommand = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
const options = {
  platform: "win32" as const,
  sleep: async () => undefined,
  logWarningFn: () => undefined,
};

beforeEach(() => {
  spawnSync.mockReset();
});

describe("portable installer shell selection", () => {
  it("passes Node selection and project cwd through the PowerShell fallback", async () => {
    spawnSync.mockImplementation((command, _args, spawnOptions) => {
      expect(spawnOptions.cwd).toBe(String.raw`C:\project`);
      expect(spawnOptions.env?.VP_SETUP_NODE_VERSION).toBe("22");
      if (command === "pwsh") {
        return result(null, missingCommand);
      }
      writeFileSync(spawnOptions.env!.VP_SETUP_NODE_VERSION_FILE!, "22.23.1");
      return result(0);
    });
    expect(
      await installVitePlus("0.2.9", {
        ...options,
        projectDir: String.raw`C:\project`,
        nodeVersion: "22",
      }),
    ).toBe("22.23.1");
  });
  it.each(["0.2.9", "0.3.1"])(
    "uses Windows PowerShell when pwsh is missing for Vite+ %s",
    async (version) => {
      spawnSync.mockImplementation((command, _args, spawnOptions) => {
        if (command === "pwsh") {
          return result(null, missingCommand);
        }
        if (command !== "powershell.exe") {
          throw new Error(`Unexpected shell: ${command}`);
        }
        const dirsFile = spawnOptions.env?.SETUP_VP_DIRS_FILE;
        if (dirsFile) {
          writeFileSync(
            dirsFile,
            "data\t/data\nbin\t/bin\ncache\t/cache\nconfig\t/config\nstate\t/state\n",
          );
        }
        return result(0);
      });
      await installVitePlus(version, { ...options, env: { PATH: "" } });

      expect(spawnSync.mock.calls.map(([command]) => command)).toEqual(["pwsh", "powershell.exe"]);
      expect(spawnSync.mock.calls[1].slice(1)).toEqual(spawnSync.mock.calls[0].slice(1));
    },
  );

  it("prefers pwsh when it is available", async () => {
    spawnSync.mockReturnValue(result(0));
    await installVitePlus("0.2.9", { ...options, env: { PATH: "" } });
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync.mock.calls[0][0]).toBe("pwsh");
  });

  it.each([
    { status: 23, error: undefined, reason: "exit code 23" },
    {
      status: null,
      error: Object.assign(new Error("spawn EACCES"), { code: "EACCES" }),
      reason: "EACCES",
    },
  ])("does not switch shells after $reason", async ({ status, error, reason }) => {
    spawnSync.mockReturnValue(result(status, error));
    await expect(installVitePlus("0.2.9", { ...options, env: { PATH: "" } })).rejects.toThrow(
      reason,
    );
    expect(spawnSync).toHaveBeenCalledTimes(8);
    expect(spawnSync.mock.calls.every(([command]) => command === "pwsh")).toBe(true);
  });

  it("does not try PowerShell when bash is missing on Unix", async () => {
    spawnSync.mockReturnValue(result(null, missingCommand));
    await expect(
      installVitePlus("0.2.9", { ...options, platform: "linux", env: { PATH: "" } }),
    ).rejects.toThrow("ENOENT");
    expect(spawnSync).toHaveBeenCalledTimes(8);
    expect(spawnSync.mock.calls.every(([command]) => command === "bash")).toBe(true);
  });
});

describe("portable installer retries", () => {
  it("retries the pinned sources before using the latest installer", async () => {
    const pinned = "https://raw.githubusercontent.com/voidzero-dev/vite-plus/v0.2.9";
    const logWarningFn = vi.fn<(message: string) => void>();
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const runInstall = vi.fn((url: string) => (url.includes("v0.2.9") ? 1 : 0));
    await installVitePlus("0.2.9", {
      ...options,
      platform: "linux",
      env: { PATH: "" },
      logWarningFn,
      runInstall,
      sleep,
    });

    expect(runInstall).toHaveBeenCalledTimes(5);
    expect(sleep.mock.calls).toEqual([[2000], [2000], [2000], [2000]]);
    const warnings = logWarningFn.mock.calls.map(([message]) => message);
    expect(warnings).toHaveLength(5);
    expect(warnings[0]).toBe(
      `setup-vp: Failed to install Vite+ from ${pinned}/packages/cli/install.sh (exit code 1). Retrying in 2000ms... (attempt 2/8)`,
    );
    expect(warnings[4]).toBe(
      "setup-vp: Could not fetch the install script pinned to Vite+@0.2.9. Falling back to the latest install script. The latest script may not be compatible with 0.2.9.",
    );
  });
});

describe("portable installer PATH", () => {
  it.each([false, true])(
    "exports fallback shims after system tools (main bin already present: %s)",
    async (binAlreadyPresent) => {
      const root = mkdtempSync(join(tmpdir(), "setup-vp-portable-path-"));
      const bin = join(root, "separate-bin");
      const data = join(root, "data");
      const fallbackBin = join(data, "fallback-bin");
      mkdirSync(fallbackBin, { recursive: true });
      const entries = [
        fallbackBin,
        ...(binAlreadyPresent ? [bin] : []),
        "/system/bin",
        fallbackBin,
      ];
      const env = { PATH: entries.join(delimiter) };
      const exportPath = vi.fn();

      try {
        await installVitePlus("latest", {
          env,
          exportPath,
          runInstall: (_url, installEnv) => {
            writeFileSync(
              installEnv.SETUP_VP_DIRS_FILE,
              `data\t${data}\nbin\t${bin}\ncache\t/cache\nconfig\t/config\nstate\t/state\n`,
            );
            return 0;
          },
        });

        const expectedPath = [bin, "/system/bin", fallbackBin].join(delimiter);
        expect(env.PATH).toBe(expectedPath);
        expect(exportPath).toHaveBeenCalledExactlyOnceWith(expectedPath);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
