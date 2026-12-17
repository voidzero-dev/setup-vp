import type fsModule from "node:fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { getExecOutput } from "@actions/exec";
import { getConfiguredProjectDir, getCacheDirectories, getInstallCwd } from "./utils.js";
import { LockFileType } from "./types.js";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@actions/exec", () => ({
  getExecOutput: vi.fn(),
}));

// Mock fs module
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fsModule>();
  return {
    ...actual,
    existsSync: vi.fn(),
    statSync: vi.fn(),
  };
});

describe("getConfiguredProjectDir", () => {
  const mockWorkspace = "/test/workspace";

  beforeEach(() => {
    vi.stubEnv("GITHUB_WORKSPACE", mockWorkspace);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync, { partial: true }).mockReturnValue({
      isDirectory: () => true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("should use working-directory when provided", () => {
    expect(
      getConfiguredProjectDir({
        version: "latest",
        nodeVersion: undefined,
        nodeVersionFile: undefined,
        workingDirectory: "web",
        runInstall: [],
        sfw: false,
        cache: false,
        cacheSave: true,
        cacheDependencyPath: undefined,
        registryUrl: undefined,
        scope: undefined,
      }),
    ).toBe(join(mockWorkspace, "web"));
  });

  it("should fall back to workspace root", () => {
    expect(
      getConfiguredProjectDir({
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
      }),
    ).toBe(mockWorkspace);
  });

  it("should throw a clear error when working-directory does not exist", () => {
    vi.mocked(existsSync).mockReturnValue(false);

    expect(() =>
      getConfiguredProjectDir({
        version: "latest",
        nodeVersion: undefined,
        nodeVersionFile: undefined,
        workingDirectory: "web",
        runInstall: [],
        sfw: false,
        cache: false,
        cacheSave: true,
        cacheDependencyPath: undefined,
        registryUrl: undefined,
        scope: undefined,
      }),
    ).toThrow(`working-directory not found: web (resolved to ${join(mockWorkspace, "web")})`);
  });

  it("should throw a clear error when working-directory is not a directory", () => {
    vi.mocked(statSync, { partial: true }).mockReturnValue({
      isDirectory: () => false,
    });

    expect(() =>
      getConfiguredProjectDir({
        version: "latest",
        nodeVersion: undefined,
        nodeVersionFile: undefined,
        workingDirectory: "web",
        runInstall: [],
        sfw: false,
        cache: false,
        cacheSave: true,
        cacheDependencyPath: undefined,
        registryUrl: undefined,
        scope: undefined,
      }),
    ).toThrow(
      `working-directory is not a directory: web (resolved to ${join(mockWorkspace, "web")})`,
    );
  });
});

describe("getCacheDirectories", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should run vp pm cache dir in the provided cwd", async () => {
    vi.mocked(getExecOutput).mockResolvedValue({
      exitCode: 0,
      stdout: "/tmp/pnpm-store\n",
      stderr: "",
    });

    const cacheCwd = join("/test", "workspace", "web");
    const result = await getCacheDirectories(LockFileType.Pnpm, cacheCwd);

    expect(result).toEqual(["/tmp/pnpm-store"]);
    expect(getExecOutput).toHaveBeenCalledWith(
      "vp",
      ["pm", "cache", "dir"],
      expect.objectContaining({
        cwd: cacheCwd,
        silent: true,
        ignoreReturnCode: true,
      }),
    );
  });

  it("should run vp pm cache dir for bun", async () => {
    vi.mocked(getExecOutput).mockResolvedValue({
      exitCode: 0,
      stdout: "/tmp/bun-cache\n",
      stderr: "",
    });

    const cacheCwd = join("/test", "workspace", "web");
    const result = await getCacheDirectories(LockFileType.Bun, cacheCwd);

    expect(result).toEqual(["/tmp/bun-cache"]);
  });
});

describe("getInstallCwd", () => {
  const mockWorkspace = "/test/workspace";

  beforeEach(() => {
    vi.stubEnv("GITHUB_WORKSPACE", mockWorkspace);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync, { partial: true }).mockReturnValue({
      isDirectory: () => true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("should default to the configured project directory", () => {
    expect(getInstallCwd(join(mockWorkspace, "web"))).toBe(join(mockWorkspace, "web"));
  });

  it("should resolve override cwd relative to working-directory", () => {
    expect(getInstallCwd(join(mockWorkspace, "web"), "packages/app")).toBe(
      join(mockWorkspace, "web", "packages", "app"),
    );
  });

  it("should fall back to workspace root when no project directory is configured", () => {
    expect(getInstallCwd(mockWorkspace)).toBe(mockWorkspace);
  });

  it("should keep absolute override cwd as-is", () => {
    expect(getInstallCwd(join(mockWorkspace, "web"), "/custom/path/app")).toBe("/custom/path/app");
  });
});
