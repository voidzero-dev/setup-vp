import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, normalize } from "node:path";
import { debug, info } from "@actions/core";
import {
  parseVitePlusVersionFromLockfile,
  tryResolveVitePlusVersionFromLockfile,
} from "./lockfile-version.js";
import { LockFileType } from "./types.js";
import type { LockFileInfo } from "./types.js";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  debug: vi.fn(),
  warning: vi.fn(),
}));

// Preserve the real node:fs and override only what these tests drive, matching
// utils.test.ts.
vi.mock(import("node:fs"), async (importOriginal) => ({
  ...(await importOriginal()),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  existsSync: vi.fn(),
}));

const readDirectory = vi.mocked<(dir: string) => Array<string>>(readdirSync);

function lock(filename: string, type: LockFileType, content: string): LockFileInfo {
  vi.mocked(readFileSync).mockImplementation((path) => {
    if (path === join("/repo", filename)) {
      return content;
    }
    throw new Error(`ENOENT: ${String(path)}`);
  });
  return { filename, type, path: join("/repo", filename) };
}

describe("parseVitePlusVersionFromLockfile", () => {
  afterEach(() => vi.resetAllMocks());

  describe("package-lock.json / npm-shrinkwrap.json", () => {
    it("reads the top-level install from lockfileVersion 3", () => {
      const content = JSON.stringify({
        name: "app",
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { "vite-plus": "^0.2.0" } },
          "node_modules/vite-plus": { version: "0.2.0" },
        },
      });
      expect(
        parseVitePlusVersionFromLockfile(lock("package-lock.json", LockFileType.Npm, content)),
      ).toBe("0.2.0");
    });

    it("reads the legacy lockfileVersion 1 dependencies map", () => {
      const content = JSON.stringify({
        lockfileVersion: 1,
        dependencies: { "vite-plus": { version: "0.1.24" } },
      });
      expect(
        parseVitePlusVersionFromLockfile(lock("npm-shrinkwrap.json", LockFileType.Npm, content)),
      ).toBe("0.1.24");
    });

    it("prefers the selected workspace package's own (non-hoisted) install", () => {
      const content = JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "node_modules/vite-plus": { version: "9.9.9" },
          "packages/app/node_modules/vite-plus": { version: "0.2.0" },
        },
      });
      expect(
        parseVitePlusVersionFromLockfile(
          lock("package-lock.json", LockFileType.Npm, content),
          "packages/app",
        ),
      ).toBe("0.2.0");
    });

    it("uses the hoisted root entry for a workspace member that declares vite-plus", () => {
      const content = JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": {},
          "packages/app": { devDependencies: { "vite-plus": "^0.2.0" } },
          "node_modules/vite-plus": { version: "0.2.0" },
        },
      });
      expect(
        parseVitePlusVersionFromLockfile(
          lock("package-lock.json", LockFileType.Npm, content),
          "packages/app",
        ),
      ).toBe("0.2.0");
    });

    it("does not use the hoisted root entry for a nested package absent from the lockfile", () => {
      const content = JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { "vite-plus": "^9.0.0" } },
          "node_modules/vite-plus": { version: "9.9.9" },
        },
      });
      expect(
        parseVitePlusVersionFromLockfile(
          lock("package-lock.json", LockFileType.Npm, content),
          "nested/app",
        ),
      ).toBeUndefined();
    });

    it("returns undefined when vite-plus is absent", () => {
      const content = JSON.stringify({ lockfileVersion: 3, packages: { "": {} } });
      expect(
        parseVitePlusVersionFromLockfile(lock("package-lock.json", LockFileType.Npm, content)),
      ).toBeUndefined();
    });

    it("returns undefined on invalid JSON", () => {
      expect(
        parseVitePlusVersionFromLockfile(lock("package-lock.json", LockFileType.Npm, "not json{")),
      ).toBeUndefined();
    });
  });

  describe("pnpm-lock.yaml", () => {
    it("reads the resolved version from an importer devDependency", () => {
      const content = [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    devDependencies:",
        "      vite-plus:",
        "        specifier: ^0.2.0",
        "        version: 0.2.0",
        "packages:",
        "  vite-plus@0.2.0:",
        "    resolution: {integrity: sha512-fake}",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("pnpm-lock.yaml", LockFileType.Pnpm, content)),
      ).toBe("0.2.0");
    });

    it("strips a pnpm peer-dependency suffix", () => {
      const content = [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    dependencies:",
        "      vite-plus:",
        "        specifier: ^0.2.0",
        "        version: 0.2.0(react@18.3.1)",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("pnpm-lock.yaml", LockFileType.Pnpm, content)),
      ).toBe("0.2.0");
    });

    it("prefers the importer matching the project's subpath", () => {
      const content = [
        "importers:",
        "  packages/other:",
        "    dependencies:",
        "      vite-plus:",
        "        specifier: ^9.0.0",
        "        version: 9.9.9",
        "  packages/app:",
        "    devDependencies:",
        "      vite-plus:",
        "        specifier: ^0.2.0",
        "        version: 0.2.0",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(
          lock("pnpm-lock.yaml", LockFileType.Pnpm, content),
          "packages/app",
        ),
      ).toBe("0.2.0");
    });

    it("returns undefined when the matching importer has no vite-plus (no global leak)", () => {
      const content = [
        "importers:",
        "  packages/app:",
        "    dependencies:",
        "      other-dep:",
        "        specifier: ^1.0.0",
        "        version: 1.0.0",
        "  packages/tooling:",
        "    devDependencies:",
        "      vite-plus:",
        "        specifier: ^9.0.0",
        "        version: 9.9.9",
        "packages:",
        "  vite-plus@9.9.9:",
        "    resolution: {integrity: x}",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(
          lock("pnpm-lock.yaml", LockFileType.Pnpm, content),
          "packages/app",
        ),
      ).toBeUndefined();
    });

    it("falls back to scanning packages keys when there is no importer entry", () => {
      const content = [
        "packages:",
        "  /vite-plus@0.1.24:",
        "    resolution: {integrity: x}",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("pnpm-lock.yaml", LockFileType.Pnpm, content)),
      ).toBe("0.1.24");
    });

    it("reads the project document of a pnpm 12 lockfile with a packageManagerDependencies document", () => {
      // pnpm 12 writes its own packageManagerDependencies as a first YAML
      // document and the project lockfile as a second one.
      const content = [
        "---",
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .:",
        "    configDependencies: {}",
        "    packageManagerDependencies:",
        "      pnpm:",
        "        specifier: 12.7.0",
        "        version: 12.7.0",
        "",
        "packages:",
        "",
        "  pnpm@12.7.0:",
        "    resolution: {integrity: sha512-fake}",
        "",
        "---",
        "lockfileVersion: '9.0'",
        "",
        "catalogs:",
        "  default:",
        "    vite-plus:",
        "      specifier: ^1.9.0",
        "      version: 1.9.0",
        "",
        "importers:",
        "",
        "  .:",
        "    devDependencies:",
        "      vite-plus:",
        "        specifier: 'catalog:'",
        "        version: 1.9.0(@vitest/ui@5.1.2)",
        "",
        "packages:",
        "",
        "  vite-plus@1.9.0:",
        "    resolution: {integrity: sha512-fake}",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("pnpm-lock.yaml", LockFileType.Pnpm, content)),
      ).toBe("1.9.0");
    });

    it("ignores a scoped look-alike in the packages scan fallback", () => {
      const content = [
        "packages:",
        "  /@acme/vite-plus@9.9.9:",
        "    resolution: {integrity: a}",
        "  /vite-plus@0.2.0:",
        "    resolution: {integrity: b}",
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("pnpm-lock.yaml", LockFileType.Pnpm, content)),
      ).toBe("0.2.0");
    });
  });

  describe("yarn.lock", () => {
    it("reads the resolved version from a classic (v1) entry", () => {
      const content = [
        "# yarn lockfile v1",
        "",
        "vite-plus@^0.2.0, vite-plus@~0.2.0:",
        '  version "0.2.0"',
        '  resolved "https://registry.yarnpkg.com/vite-plus/-/vite-plus-0.2.0.tgz"',
        "",
      ].join("\n");
      expect(parseVitePlusVersionFromLockfile(lock("yarn.lock", LockFileType.Yarn, content))).toBe(
        "0.2.0",
      );
    });

    it("reads the resolved version from a berry entry", () => {
      const content = [
        '"vite-plus@npm:^0.2.0":',
        "  version: 0.2.0",
        '  resolution: "vite-plus@npm:0.2.0"',
        "",
      ].join("\n");
      expect(parseVitePlusVersionFromLockfile(lock("yarn.lock", LockFileType.Yarn, content))).toBe(
        "0.2.0",
      );
    });

    it("does not match a scoped look-alike package", () => {
      const content = ['"@acme/vite-plus@npm:^1.0.0":', "  version: 9.9.9", ""].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("yarn.lock", LockFileType.Yarn, content)),
      ).toBeUndefined();
    });

    it("returns undefined when multiple distinct versions are present (ambiguous)", () => {
      const content = [
        "vite-plus@^0.2.0:",
        '  version "0.2.0"',
        "",
        "vite-plus@^9.0.0:",
        '  version "9.9.9"',
        "",
      ].join("\n");
      expect(
        parseVitePlusVersionFromLockfile(lock("yarn.lock", LockFileType.Yarn, content)),
      ).toBeUndefined();
    });
  });

  describe("bun.lock", () => {
    it("reads the resolved id from the packages map", () => {
      const content = JSON.stringify(
        {
          lockfileVersion: 1,
          workspaces: { "": { devDependencies: { "vite-plus": "^0.2.0" } } },
          packages: { "vite-plus": ["vite-plus@0.2.0", "", {}, "sha512-fake"] },
        },
        null,
        2,
      );
      expect(parseVitePlusVersionFromLockfile(lock("bun.lock", LockFileType.Bun, content))).toBe(
        "0.2.0",
      );
    });

    it("returns undefined when multiple distinct versions are present (ambiguous)", () => {
      const content = JSON.stringify({
        packages: {
          "vite-plus": ["vite-plus@0.2.0", "", {}, "sha512-a"],
          "other/vite-plus": ["vite-plus@9.9.9", "", {}, "sha512-b"],
        },
      });
      expect(
        parseVitePlusVersionFromLockfile(lock("bun.lock", LockFileType.Bun, content)),
      ).toBeUndefined();
    });
  });

  it("returns undefined for the binary bun.lockb", () => {
    expect(
      parseVitePlusVersionFromLockfile(lock("bun.lockb", LockFileType.Bun, "binary")),
    ).toBeUndefined();
  });

  it("returns undefined when the lockfile cannot be read", () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(
      parseVitePlusVersionFromLockfile({
        filename: "pnpm-lock.yaml",
        type: LockFileType.Pnpm,
        path: "/repo/pnpm-lock.yaml",
      }),
    ).toBeUndefined();
  });
});

describe("tryResolveVitePlusVersionFromLockfile", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(false);
    process.env = { ...originalEnv, GITHUB_WORKSPACE: "/repo" };
  });

  afterEach(() => {
    vi.resetAllMocks();
    process.env = originalEnv;
  });

  it("auto-detects the lockfile in the project dir and resolves the version", () => {
    readDirectory.mockReturnValue(["package.json", "pnpm-lock.yaml"]);
    vi.mocked(readFileSync).mockReturnValue(
      ["packages:", "  vite-plus@0.2.0:", "    resolution: {integrity: x}", ""].join("\n"),
    );

    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBe("0.2.0");
  });

  it("resolves the version from a pnpm 12 multi-document lockfile", () => {
    readDirectory.mockReturnValue(["package.json", "pnpm-lock.yaml"]);
    vi.mocked(readFileSync).mockReturnValue(
      [
        "---",
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    packageManagerDependencies:",
        "      pnpm:",
        "        specifier: 12.7.0",
        "        version: 12.7.0",
        "---",
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    devDependencies:",
        "      vite-plus:",
        "        specifier: ^1.9.0",
        "        version: 1.9.0",
        "",
      ].join("\n"),
    );

    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBe("1.9.0");
    expect(info).toHaveBeenCalledWith("Resolved Vite+ version '1.9.0' from pnpm-lock.yaml");
  });

  it("returns undefined when no lockfile is present", () => {
    readDirectory.mockReturnValue(["package.json"]);

    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBeUndefined();
  });

  it("searches upward to the workspace root for a monorepo package's lockfile", () => {
    // Lockfile lives at the repo root; the working-directory is a subpackage.
    readDirectory.mockImplementation((dir) =>
      normalize(String(dir)) === normalize("/repo") ? ["pnpm-lock.yaml"] : [],
    );
    vi.mocked(readFileSync).mockImplementation((p) => {
      if (p === join("/repo", "pnpm-lock.yaml")) {
        return [
          "importers:",
          "  packages/app:",
          "    devDependencies:",
          "      vite-plus:",
          "        specifier: ^0.2.0",
          "        version: 0.2.0",
          "",
        ].join("\n");
      }
      throw new Error(`ENOENT: ${String(p)}`);
    });

    expect(tryResolveVitePlusVersionFromLockfile("/repo/packages/app")).toBe("0.2.0");
  });

  it("logs at debug and returns undefined for a binary bun.lockb", () => {
    readDirectory.mockReturnValue(["bun.lockb"]);

    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/bun\.lockb.*binary/s));
  });

  it.each([
    [
      "yarn.lock",
      [
        '"app@workspace:packages/app":',
        '  resolution: "app@workspace:packages/app"',
        "  dependencies:",
        '    vite-plus: "npm:^0.2.0"',
        "",
        '"vite-plus@npm:^0.2.0":',
        "  version: 0.2.5",
        '  resolution: "vite-plus@npm:0.2.5"',
      ].join("\n"),
    ],
    [
      "bun.lock",
      `{
        "workspaces": {
          "packages/app": { "devDependencies": { "vite-plus": "^0.2.0", }, },
        },
        "packages": { "vite-plus": ["vite-plus@0.2.5", "", {}, "sha512-x"], },
      }`,
    ],
  ])("checks the selected workspace in a shared %s", (file, content) => {
    const lockPath = join("/repo", file);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(content);
    expect(tryResolveVitePlusVersionFromLockfile("/repo/packages/app", lockPath, "^0.2.0")).toBe(
      "0.2.5",
    );
    expect(
      tryResolveVitePlusVersionFromLockfile("/repo/packages/other", lockPath, "^0.2.0"),
    ).toBeUndefined();
  });

  const classicFile = '"vite-plus@file:./vendor/vite-plus":\n  version "1.0.40"';
  const classicRange = 'vite-plus@^1.0.0:\n  version "1.0.40"';
  it.each([
    { source: "Classic file selector", content: classicFile, expected: undefined },
    {
      source: "Classic file URL",
      content: `${classicRange}\n  resolved "file:./vendor/vite-plus"`,
      expected: undefined,
    },
    {
      source: "Berry file resolution after the version",
      content: [
        '"vite-plus@npm:^1.0.0":',
        "  version: 1.0.40",
        '  resolution: "vite-plus@file:./vendor/vite-plus"',
      ].join("\n"),
      expected: undefined,
    },
    {
      source: "local and registry entries with the same version",
      content: `${classicFile}\n\n${classicRange}`,
      expected: undefined,
    },
    {
      source: "Classic registry URL",
      content: `${classicRange}\n  resolved "https://registry.yarnpkg.com/vite-plus/-/vite-plus-1.0.40.tgz"`,
      expected: "1.0.40",
    },
  ])("checks the Yarn source only for explicit files ($source)", ({ content, expected }) => {
    readDirectory.mockReturnValue(["yarn.lock"]);
    vi.mocked(readFileSync).mockReturnValue(content);
    expect(tryResolveVitePlusVersionFromLockfile("/repo", undefined, "^1.0.0")).toBe(expected);
    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBe("1.0.40");
  });

  it("does not use a legacy pnpm root pin for an explicit nested package", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue("dependencies:\n  vite-plus: 0.2.5\n");
    const lockPath = join("/repo", "pnpm-lock.yaml");
    expect(tryResolveVitePlusVersionFromLockfile("/repo/app", lockPath, "^0.2.0")).toBeUndefined();
    expect(tryResolveVitePlusVersionFromLockfile("/repo", lockPath, "^0.2.0")).toBe("0.2.5");
  });

  it("prefers a readable text bun.lock beside a binary bun.lockb", () => {
    readDirectory.mockReturnValue(["bun.lockb", "bun.lock"]);
    vi.mocked(existsSync).mockImplementation((p) => p === join("/repo", "bun.lock"));
    vi.mocked(readFileSync).mockImplementation((p) => {
      if (p === join("/repo", "bun.lock")) {
        return JSON.stringify({
          packages: { "vite-plus": ["vite-plus@0.2.0", "", {}, "sha512-x"] },
        });
      }
      throw new Error(`ENOENT: ${String(p)}`);
    });

    expect(tryResolveVitePlusVersionFromLockfile("/repo")).toBe("0.2.0");
  });
});
