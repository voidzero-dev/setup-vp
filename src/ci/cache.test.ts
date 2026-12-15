import type fsModule from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { detectLockFile } from "./cache.js";
import { LockFileType } from "./types.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fsModule>();
  return {
    ...actual,
    existsSync: vi.fn(),
    readdirSync: vi.fn(),
  };
});

const readDirectory = vi.mocked<(dir: string) => Array<string>>(readdirSync);

describe("detectLockFile", () => {
  const mockWorkspace = "/test/workspace";

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe("with explicit path", () => {
    it("should return lock file info for pnpm-lock.yaml", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const result = detectLockFile("pnpm-lock.yaml", mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Pnpm,
        path: join(mockWorkspace, "pnpm-lock.yaml"),
        filename: "pnpm-lock.yaml",
      });
    });

    it("should return lock file info for package-lock.json", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const result = detectLockFile("package-lock.json", mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Npm,
        path: join(mockWorkspace, "package-lock.json"),
        filename: "package-lock.json",
      });
    });

    it("should return lock file info for yarn.lock", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const result = detectLockFile("yarn.lock", mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Yarn,
        path: join(mockWorkspace, "yarn.lock"),
        filename: "yarn.lock",
      });
    });

    it("should return lock file info for bun.lockb", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const result = detectLockFile("bun.lockb", mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Bun,
        path: join(mockWorkspace, "bun.lockb"),
        filename: "bun.lockb",
      });
    });

    it("should return lock file info for bun.lock", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const result = detectLockFile("bun.lock", mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Bun,
        path: join(mockWorkspace, "bun.lock"),
        filename: "bun.lock",
      });
    });

    it("should return undefined if explicit file does not exist", () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = detectLockFile("pnpm-lock.yaml", mockWorkspace);

      expect(result).toBeUndefined();
    });

    it("should handle absolute paths", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const absolutePath = "/custom/path/pnpm-lock.yaml";
      const result = detectLockFile(absolutePath, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Pnpm,
        path: absolutePath,
        filename: "pnpm-lock.yaml",
      });
    });

    it("should resolve relative explicit paths from the provided search directory", () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const webWorkspace = join(mockWorkspace, "web");
      const result = detectLockFile("pnpm-lock.yaml", webWorkspace);

      expect(result).toEqual({
        type: LockFileType.Pnpm,
        path: join(webWorkspace, "pnpm-lock.yaml"),
        filename: "pnpm-lock.yaml",
      });
    });
  });

  describe("auto-detection", () => {
    it("should detect pnpm-lock.yaml first (highest priority)", () => {
      readDirectory.mockReturnValue(["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Pnpm,
        path: join(mockWorkspace, "pnpm-lock.yaml"),
        filename: "pnpm-lock.yaml",
      });
    });

    it("should detect package-lock.json when pnpm-lock.yaml is absent", () => {
      readDirectory.mockReturnValue(["package-lock.json", "yarn.lock"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Npm,
        path: join(mockWorkspace, "package-lock.json"),
        filename: "package-lock.json",
      });
    });

    it("should detect npm-shrinkwrap.json", () => {
      readDirectory.mockReturnValue(["npm-shrinkwrap.json"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Npm,
        path: join(mockWorkspace, "npm-shrinkwrap.json"),
        filename: "npm-shrinkwrap.json",
      });
    });

    it("should detect yarn.lock when higher priority files are absent", () => {
      readDirectory.mockReturnValue(["yarn.lock"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Yarn,
        path: join(mockWorkspace, "yarn.lock"),
        filename: "yarn.lock",
      });
    });

    it("should detect bun.lockb", () => {
      readDirectory.mockReturnValue(["bun.lockb"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Bun,
        path: join(mockWorkspace, "bun.lockb"),
        filename: "bun.lockb",
      });
    });

    it("should detect bun.lock when bun.lockb is absent", () => {
      readDirectory.mockReturnValue(["bun.lock"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Bun,
        path: join(mockWorkspace, "bun.lock"),
        filename: "bun.lock",
      });
    });

    it("should prioritize bun.lockb over bun.lock", () => {
      readDirectory.mockReturnValue(["bun.lock", "bun.lockb"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Bun,
        path: join(mockWorkspace, "bun.lockb"),
        filename: "bun.lockb",
      });
    });

    it("should prioritize pnpm-lock.yaml over bun lock files", () => {
      readDirectory.mockReturnValue(["bun.lockb", "pnpm-lock.yaml"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toEqual({
        type: LockFileType.Pnpm,
        path: join(mockWorkspace, "pnpm-lock.yaml"),
        filename: "pnpm-lock.yaml",
      });
    });

    it("should return undefined when no lock files found", () => {
      readDirectory.mockReturnValue(["package.json", "src", "README.md"]);

      const result = detectLockFile(undefined, mockWorkspace);

      expect(result).toBeUndefined();
    });
  });
});
