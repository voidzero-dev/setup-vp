import { assert, describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { exec } from "@actions/exec";
import type { ExecOptions } from "@actions/exec";
import { addPath, exportVariable, warning } from "@actions/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installVitePlus } from "./install-viteplus.js";
import { findReusableVitePlus } from "./reuse-viteplus.js";
import type { Inputs } from "./types.js";
import { bootstrapToolchain } from "./bootstrap-toolchain.js";
import type { ToolchainCachePlan } from "./ci/toolchain-cache.js";

const windows = process.platform === "win32";
const installerExtension = windows ? "ps1" : "sh";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: vi.fn(),
  addPath: vi.fn(),
  exportVariable: vi.fn(),
}));

vi.mock("@actions/exec", () => ({
  exec: vi.fn(),
}));

vi.mock("./reuse-viteplus.js", () => ({ findReusableVitePlus: vi.fn() }));
vi.mock("./bootstrap-toolchain.js", () => ({ bootstrapToolchain: vi.fn() }));

vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

const baseInputs: Inputs = {
  version: "latest",
  nodeVersion: undefined,
  nodeVersionFile: undefined,
  workingDirectory: undefined,
  runInstall: [],
  sfw: false,
  cache: false,
  cacheSave: true,
  cacheDependencyPath: undefined,
  registryUrl: undefined,
  scope: undefined,
};

const plan: ToolchainCachePlan = {
  key: "test-cache",
  version: "1.3.0",
  nodeVersion: "22.23.1",
  data: "/cached",
  payload: "/cached/1.3.0",
  runtime: "/cached/node",
  paths: ["/cached/1.3.0", "/cached/node"],
};
const commitSha = "7d848b3da1987fa60b4cf18487fcc36a2a697e94";

function installerEnv(options: ExecOptions | undefined) {
  assert.isDefined(options?.env, "Expected the installer to receive an environment");
  return options.env;
}

function installerScript([, args]: Parameters<typeof exec>) {
  return args?.[1];
}

function writeDirsFile(options: ExecOptions | undefined, bin: string, data = "/test/data"): void {
  const dirsFile = installerEnv(options).SETUP_VP_DIRS_FILE;
  writeFileSync(
    dirsFile,
    [
      `data\t${data}`,
      `bin\t${bin}`,
      "cache\t/test/cache",
      "config\t/test/config",
      "state\t/test/state",
    ].join("\n"),
  );
}

function mockSuccessfulInstallOnce(): void {
  vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
    const env = installerEnv(options);
    if (env.SETUP_VP_DIRS_FILE) {
      writeDirsFile(options, "/test/data/bin");
    }
    return 0;
  });
}

describe("installVitePlus", () => {
  // installVitePlus spreads process.env into the child env, so a VP_PR_VERSION
  // inherited from the runner (setup-vp's own CI sets it) would make these tests
  // non-hermetic. Clear it before each test; unstubAllEnvs restores the original.
  beforeEach(() => {
    vi.stubEnv("VP_PR_VERSION", undefined);
    vi.stubEnv("VP_NODE_MANAGER", undefined);
    vi.stubEnv("VP_VPDIRS_AWARE", undefined);
    vi.stubEnv("SETUP_VP_DIRS_FILE", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it("should succeed on first attempt without retrying", async () => {
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      writeDirsFile(options, "/test/data/bin");
      return 0;
    });

    await installVitePlus(baseInputs);

    expect(exec).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
    expect(addPath).toHaveBeenCalledWith("/test/data/bin");
  });

  it("passes the requested Node version and project directory before installation", async () => {
    let resultFile = "";
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      expect(options?.cwd).toBe(process.cwd());
      expect(options?.env?.VP_SETUP_NODE_VERSION).toBe("22");
      resultFile = installerEnv(options).VP_SETUP_NODE_VERSION_FILE;
      writeFileSync(resultFile, "22.23.1");
      writeDirsFile(options, "/test/data/bin");
      return 0;
    });
    expect(
      await installVitePlus({ ...baseInputs, nodeVersion: "22", workingDirectory: process.cwd() }),
    ).toBe("22.23.1");
    expect(existsSync(resultFile)).toBe(false);
  });

  it("discards the Node result from a failed attempt", async () => {
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      writeFileSync(installerEnv(options).VP_SETUP_NODE_VERSION_FILE, "22.23.1");
      return 1;
    });
    mockSuccessfulInstallOnce();
    expect(await installVitePlus({ ...baseInputs, nodeVersion: "22" })).toBeUndefined();
  });

  it("discovers the project Node before invoking the GitHub installer without creating a session override", async () => {
    const root = mkdtempSync(join(tmpdir(), "setup-vp-node-discovery-"));
    writeFileSync(join(root, ".node-version"), "22.18.0");
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      expect(options?.env?.VP_SETUP_NODE_VERSION).toBe("22.18.0");
      writeFileSync(installerEnv(options).VP_SETUP_NODE_VERSION_FILE, "22.18.0");
      writeDirsFile(options, "/test/data/bin");
      return 0;
    });
    try {
      expect(await installVitePlus({ ...baseInputs, workingDirectory: root })).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses a validated installation and puts it first on PATH", async () => {
    vi.stubEnv("PATH", "/other/bin:/existing/bin");
    vi.mocked(findReusableVitePlus).mockReturnValue({ bin: "/existing/bin" });

    await installVitePlus({ ...baseInputs, version: "0.3.0", nodeManager: true });

    expect(findReusableVitePlus).toHaveBeenCalledWith("0.3.0");
    expect(addPath).toHaveBeenCalledWith("/existing/bin");
    expect(exec).not.toHaveBeenCalled();
  });

  it("activates a validated cache without downloading a shell installer", async () => {
    vi.mocked(bootstrapToolchain).mockResolvedValue({ bin: "/cached/bin" });
    await installVitePlus({ ...baseInputs, version: plan.version }, plan);
    expect(bootstrapToolchain).toHaveBeenCalledWith(plan, expect.any(Object), expect.any(String));
    expect(exec).not.toHaveBeenCalled();
    expect(addPath).toHaveBeenCalledWith("/cached/bin");
  });

  it.each([undefined, new Error("native setup failed")])(
    "falls back when native setup is unavailable (%s)",
    async (error) => {
      if (error) {
        vi.mocked(bootstrapToolchain).mockRejectedValue(error);
      }
      mockSuccessfulInstallOnce();
      await installVitePlus({ ...baseInputs, version: plan.version }, plan);
      expect(exec).toHaveBeenCalledOnce();
      expect(addPath).toHaveBeenCalledWith("/test/data/bin");
    },
  );

  it.each(["fresh", "reused"])(
    "exports fallback shims after system tools for a %s installation",
    async (installation) => {
      const root = mkdtempSync(join(tmpdir(), "setup-vp-path-"));
      const bin = join(root, "separate-bin");
      const data = join(root, "data");
      const fallbackBin = join(data, "fallback-bin");
      mkdirSync(fallbackBin, { recursive: true });
      const githubPath = join(root, "github-path");
      const githubEnv = join(root, "github-env");
      writeFileSync(githubPath, "");
      writeFileSync(githubEnv, "");
      vi.stubEnv("GITHUB_PATH", githubPath);
      vi.stubEnv("GITHUB_ENV", githubEnv);
      vi.stubEnv("PATH", [fallbackBin, "/system/bin", fallbackBin].join(delimiter));
      const core = await vi.importActual<{
        addPath: typeof addPath;
        exportVariable: typeof exportVariable;
      }>("@actions/core");
      vi.mocked(addPath).mockImplementation(core.addPath);
      vi.mocked(exportVariable).mockImplementation(core.exportVariable);
      if (installation === "reused") {
        vi.mocked(findReusableVitePlus).mockReturnValue({ bin, fallbackBin });
      } else {
        vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
          writeDirsFile(options, bin, data);
          return 0;
        });
      }

      try {
        await installVitePlus(baseInputs);

        const expectedPath = [bin, "/system/bin", fallbackBin].join(delimiter);
        expect(process.env.PATH).toBe(expectedPath);
        expect(exportVariable).toHaveBeenCalledWith("PATH", expectedPath);
        expect(readFileSync(githubEnv, "utf8")).toContain(expectedPath);
        expect(readFileSync(githubPath, "utf8").trim()).toBe(bin);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("should fall back to the legacy bin for Vite+ releases without VpDirs", async () => {
    vi.stubEnv("HOME", "/home/runner");
    vi.stubEnv("USERPROFILE", "/home/runner");
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("VP_VPDIRS_AWARE", "1");
    vi.stubEnv("SETUP_VP_DIRS_FILE", "/tmp/stale-vp-dirs");
    mockSuccessfulInstallOnce();

    await installVitePlus({ ...baseInputs, version: "0.2.9" });

    expect(addPath).toHaveBeenCalledWith(join("/home/runner", ".vite-plus", "bin"));
    const call = vi.mocked(exec).mock.calls[0];
    const script = installerScript(call);
    const env = installerEnv(call[2]);
    expect(script).toContain(windows ? "[scriptblock]::Create" : "| bash");
    expect(script).not.toContain("VP_DUMP_DIRS");
    expect(env.VP_VPDIRS_AWARE).toBeUndefined();
    expect(env.SETUP_VP_DIRS_FILE).toBeUndefined();
  });

  it("should use the installed version to resolve the latest dist-tag", async () => {
    vi.stubEnv("HOME", "/home/runner");
    vi.stubEnv("USERPROFILE", "/home/runner");
    vi.stubEnv("PATH", "/usr/bin");
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      const env = installerEnv(options);
      writeFileSync(env.SETUP_VP_DIRS_FILE, "vp v0.2.9\n");
      return 0;
    });

    await installVitePlus(baseInputs);

    expect(addPath).toHaveBeenCalledWith(join("/home/runner", ".vite-plus", "bin"));
  });

  it.each([
    { version: "0.3.0", output: "vp v0.2.9\n" },
    { version: `0.0.0-commit.${commitSha}`, output: "bin\t/test/data/bin\n" },
    { version: "latest", output: "vp v0.3.0\n" },
  ])("should fail when $version does not report valid VpDirs", async ({ version, output }) => {
    vi.mocked(exec).mockImplementationOnce(async (_command, _args, options) => {
      if (output !== undefined) {
        const env = installerEnv(options);
        writeFileSync(env.SETUP_VP_DIRS_FILE, output);
      }
      return 0;
    });

    await expect(installVitePlus({ ...baseInputs, version })).rejects.toThrow(
      "Vite+ was installed successfully, but setup-vp could not resolve its VpDirs.",
    );

    expect(exec).toHaveBeenCalledTimes(1);
    expect(addPath).not.toHaveBeenCalled();
  });

  it("should retry on transient failure and eventually succeed", async () => {
    vi.mocked(exec).mockResolvedValueOnce(6).mockResolvedValueOnce(6);
    mockSuccessfulInstallOnce();

    await installVitePlus(baseInputs);

    expect(exec).toHaveBeenCalledTimes(3);
    expect(warning).toHaveBeenCalledTimes(2);
  });

  it("should throw after exhausting all rounds across both URLs", async () => {
    vi.mocked(exec).mockResolvedValue(6);

    await expect(installVitePlus(baseInputs)).rejects.toThrow(/after 4 attempts across 2 URL\(s\)/);
    // 2 rounds × 2 URLs = 4 attempts.
    expect(exec).toHaveBeenCalledTimes(4);
  });

  it("should retry when exec itself throws (e.g. process spawn error)", async () => {
    vi.mocked(exec).mockRejectedValueOnce(new Error("spawn bash ENOENT"));
    mockSuccessfulInstallOnce();

    await installVitePlus(baseInputs);

    expect(exec).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it("should fall back to the GitHub install URL after a single primary failure", async () => {
    vi.mocked(exec).mockResolvedValueOnce(35);
    mockSuccessfulInstallOnce();

    await installVitePlus(baseInputs);

    expect(exec).toHaveBeenCalledTimes(2);

    const primaryScript = installerScript(vi.mocked(exec).mock.calls[0]);
    expect(primaryScript).toContain(`https://viteplus.dev/install.${installerExtension}`);

    const fallbackScript = installerScript(vi.mocked(exec).mock.calls[1]);
    expect(fallbackScript).toContain(
      `https://raw.githubusercontent.com/voidzero-dev/vite-plus/main/packages/cli/install.${installerExtension}`,
    );
  });

  it("should alternate primary and fallback URLs across rounds", async () => {
    vi.mocked(exec).mockResolvedValue(35);

    await expect(installVitePlus(baseInputs)).rejects.toThrow();

    const scripts = vi.mocked(exec).mock.calls.map(installerScript);
    expect(scripts).toHaveLength(4);
    expect(scripts[0]).toContain(`viteplus.dev/install.${installerExtension}`);
    expect(scripts[1]).toContain("raw.githubusercontent.com");
    expect(scripts[2]).toContain(`viteplus.dev/install.${installerExtension}`);
    expect(scripts[3]).toContain("raw.githubusercontent.com");
  });

  // ci/install-script-urls.test.ts tests the exact URL strings. These tests
  // verify that the version reaches the URL selection.
  it.each([
    { desc: "exact versions", version: "0.2.9", ref: "v0.2.9" },
    { desc: "pkg.pr.new commit builds", version: `0.0.0-commit.${commitSha}`, ref: commitSha },
  ])(
    "should install $desc with the install script from their git ref",
    async ({ version, ref }) => {
      mockSuccessfulInstallOnce();

      await installVitePlus({ ...baseInputs, version });

      const script = installerScript(vi.mocked(exec).mock.calls[0]);
      expect(script).toContain(
        `https://raw.githubusercontent.com/voidzero-dev/vite-plus/${ref}/packages/cli/install.${installerExtension}`,
      );
    },
  );

  it("should fall back to the jsDelivr mirror of the pinned script on failure", async () => {
    vi.mocked(exec).mockResolvedValueOnce(35);
    mockSuccessfulInstallOnce();

    await installVitePlus({ ...baseInputs, version: "0.2.9" });

    const fallbackScript = installerScript(vi.mocked(exec).mock.calls[1]);
    expect(fallbackScript).toContain(
      `https://cdn.jsdelivr.net/gh/voidzero-dev/vite-plus@v0.2.9/packages/cli/install.${installerExtension}`,
    );
    // If both pinned attempts fail, the code warns before it uses the latest
    // URLs. Success on the mirror must not trigger the compatibility fallback.
    expect(warning).not.toHaveBeenCalledWith(expect.stringContaining("latest install script"));
  });

  it("should fall back to the latest install script only after exhausting pinned URLs", async () => {
    // 4 pinned attempts fail (2 rounds × 2 URLs), the 5th (latest CDN) succeeds.
    vi.mocked(exec)
      .mockResolvedValueOnce(22)
      .mockResolvedValueOnce(22)
      .mockResolvedValueOnce(22)
      .mockResolvedValueOnce(22);
    mockSuccessfulInstallOnce();

    await installVitePlus({ ...baseInputs, version: "0.2.9" });

    const scripts = vi.mocked(exec).mock.calls.map(installerScript);
    expect(scripts[0]).toContain("/v0.2.9/");
    expect(scripts[1]).toContain("jsdelivr");
    expect(scripts[2]).toContain("/v0.2.9/");
    expect(scripts[3]).toContain("jsdelivr");
    expect(scripts[4]).toContain(`https://viteplus.dev/install.${installerExtension}`);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining("The latest script may not be compatible with 0.2.9"),
    );
  });

  it("should count pinned and latest URLs in the exhaustion error for exact versions", async () => {
    vi.mocked(exec).mockResolvedValue(6);

    await expect(installVitePlus({ ...baseInputs, version: "0.2.9" })).rejects.toThrow(
      /after 8 attempts across 4 URL\(s\)/,
    );
    // 2 rounds × 2 pinned URLs + 2 rounds × 2 latest URLs.
    expect(exec).toHaveBeenCalledTimes(8);
  });

  it("should source the platform installer and dump its resolved directories", async () => {
    mockSuccessfulInstallOnce();

    await installVitePlus(baseInputs);

    const call = vi.mocked(exec).mock.calls[0];
    expect(call[0]).toBe(windows ? "pwsh" : "bash");
    const script = installerScript(call);
    if (windows) {
      expect(script).toContain(". ([scriptblock]::Create((irm -TimeoutSec");
      expect(script).toContain("Join-Path $vpDir 'vp.exe'");
      expect(script).toContain("& $vpPath --version");
      expect(script).toContain("$env:VP_DUMP_DIRS = '1'");
      expect(script).toContain("& $vpPath | Add-Content -LiteralPath $dirsFile");
      return;
    }
    expect(script).toMatch(/^set \+u\nset -eo pipefail\n/);
    expect(script).toContain("--connect-timeout");
    expect(script).toContain("--max-time");
    expect(script).toContain('-o "$installer_file"');
    expect(script).toContain('source "$installer_file"');
    expect(script).not.toContain("source /dev/stdin");
    expect(script).toContain('"$vp_dir/vp" --version');
    expect(script).toContain('VP_DUMP_DIRS=1 "$vp_dir/vp"');
  });

  it("should declare VpDirs support to the installer", async () => {
    mockSuccessfulInstallOnce();

    await installVitePlus(baseInputs);

    const env = installerEnv(vi.mocked(exec).mock.calls[0][2]);
    expect(env.VP_VPDIRS_AWARE).toBe("1");
    expect(env.SETUP_VP_DIRS_FILE).toMatch(/setup-vp-dirs-.*\.txt$/);
  });

  it.each([
    {
      desc: "should route pkg.pr.new commit builds through VP_PR_VERSION",
      version: `0.0.0-commit.${commitSha}`,
      expected: commitSha,
    },
    {
      desc: "should not set VP_PR_VERSION for regular published versions",
      version: "0.2.1",
      expected: undefined,
    },
    {
      desc: "should require a full 40-char SHA and ignore near-miss lengths",
      // 39 hex chars: matched the old 7-40 bound but not the tightened 40.
      version: `0.0.0-commit.${commitSha.slice(0, 39)}`,
      expected: undefined,
    },
  ])("$desc", async ({ version, expected }) => {
    mockSuccessfulInstallOnce();

    await installVitePlus({ ...baseInputs, version });

    const env = installerEnv(vi.mocked(exec).mock.calls[0][2]);
    expect(env.VP_PR_VERSION).toBe(expected);
  });

  it.each([true, false, undefined])(
    "leaves installer management unchanged for node-manager %s",
    async (nodeManager) => {
      mockSuccessfulInstallOnce();

      await installVitePlus({ ...baseInputs, nodeManager });

      const env = installerEnv(vi.mocked(exec).mock.calls[0][2]);
      expect(env.VP_NODE_MANAGER).toBeUndefined();
    },
  );
});
