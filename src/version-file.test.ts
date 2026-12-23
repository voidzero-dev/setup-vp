import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import { readFileSync, readdirSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { info, warning } from "@actions/core";
import {
  resolveVitePlusVersion,
  resolveVitePlusVersionFile,
  tryResolveVitePlusVersionFile,
  tryResolveVitePlusVersionFromProject,
} from "./version-file.js";
import type { Inputs } from "./types.js";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  debug: vi.fn(),
  warning: vi.fn(),
}));

// Preserve the real node:fs (so transitively-loaded modules keep every binding)
// and override only what these tests drive, matching utils.test.ts.
vi.mock(import("node:fs"), async (importOriginal) => ({
  ...(await importOriginal()),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
}));

const readDirectory = vi.mocked<(dir: string) => Array<string>>(readdirSync);

/**
 * Back the mocked fs with a simple path -> content map. Resolution reads files
 * directly and treats a read failure as "missing", so the walk resolves against
 * this map with no separate existence check. `readdirSync` is derived from the
 * map so lockfile auto-detection sees the same fixture files.
 */
function mockFiles(files: Record<string, string>): void {
  const nativeFiles = Object.fromEntries(
    Object.entries(files).map(([file, content]) => [normalize(file), content]),
  );
  vi.mocked(readFileSync).mockImplementation((path) => {
    const content = nativeFiles[normalize(String(path))];
    if (content === undefined) {
      throw new Error(`ENOENT: ${String(path)}`);
    }
    return content;
  });
  readDirectory.mockImplementation((dir) => {
    const prefix = `${normalize(String(dir))}${sep}`;
    return Object.keys(nativeFiles)
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes(sep))
      .map((p) => p.slice(prefix.length));
  });
}

describe("resolveVitePlusVersionFile", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv, GITHUB_WORKSPACE: "/workspace" };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("path resolution", () => {
    it("should resolve relative path against GITHUB_WORKSPACE", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
      expect(readFileSync).toHaveBeenCalledWith(join("/workspace", "package.json"), "utf8");
    });

    it("should use absolute path as-is", () => {
      mockFiles({
        "/custom/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
      });

      expect(resolveVitePlusVersionFile("/custom/package.json")).toBe("0.2.0");
    });

    it("should resolve relative path against an explicit base directory", () => {
      mockFiles({
        "/workspace/web/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "0.3.0" },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/web")).toBe("0.3.0");
    });

    it("should throw if the file does not exist", () => {
      mockFiles({});

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        `version-file not found: ${join("/workspace", "package.json")}`,
      );
    });

    it("should throw on an unsupported file", () => {
      mockFiles({ "/workspace/.nvmrc": "20\n" });

      expect(() => resolveVitePlusVersionFile(".nvmrc")).toThrow(
        "Unsupported version-file: .nvmrc (expected package.json, pnpm-workspace.yaml, .yarnrc.yml)",
      );
    });
  });

  describe("package.json direct spec", () => {
    it("should read a plain version from devDependencies", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
    });

    it("should read from dependencies", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ dependencies: { "vite-plus": "0.2.1" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.1");
    });

    it("should prefer devDependencies over dependencies", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          dependencies: { "vite-plus": "0.3.0" },
          devDependencies: { "vite-plus": "0.2.0" },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
    });

    it("should ignore optionalDependencies and peerDependencies", () => {
      // peerDependencies is a compatibility range, not an installed version, and
      // optionalDependencies is not where a toolchain belongs — neither is a
      // valid source for the version to install.
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          optionalDependencies: { "vite-plus": "0.4.0" },
          peerDependencies: { "vite-plus": ">=0.2.0" },
        }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        "No vite-plus version found in package.json",
      );
    });

    it("should strip a leading v prefix from a version", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "v0.2.0" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
    });

    it("should preserve a v-prefixed dist-tag (only strip v before a digit)", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "vnext" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("vnext");
    });

    it("should preserve a capitalized V-prefixed dist-tag (v-strip is case-sensitive)", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "V2beta" } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("V2beta");
    });

    it.each([
      "^0.2.0",
      "~0.2.0",
      ">=0.2.0",
      "0.2.0 || 0.3.0",
      "*",
      // Marker-less ranges: partial versions and x-ranges npm treats as ranges
      // but the registry can't resolve to a single version.
      "0.2",
      "1",
      "0.2.x",
      "1.x",
      "x",
      "X",
      "x.x",
      "X.X.X",
    ])("should reject the non-exact range spec %s", (range) => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": range } }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /requires an exact version or dist-tag/,
      );
    });

    it.each(["next", "xray"])("should accept the dist-tag %s", (tag) => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": tag } }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe(tag);
    });

    it("should reject a non-registry alias spec (npm:)", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "npm:vite-plus@0.2.0" },
        }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /requires an exact version or dist-tag/,
      );
    });

    it("should throw when no vite-plus entry is present", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { vite: "6.0.0" } }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        "No vite-plus version found in package.json",
      );
    });

    it("should throw on invalid JSON", () => {
      mockFiles({ "/workspace/package.json": "not json{" });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        "Failed to parse package.json: invalid JSON",
      );
    });

    it("should throw for a workspace: protocol spec", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "workspace:*" },
        }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        'Cannot resolve "workspace:*" for vite-plus: the workspace protocol has no published version',
      );
    });
  });

  describe("package.json catalog resolution", () => {
    it("should resolve catalog: through the default catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
    });

    it("should resolve catalog:default through the default catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:default" },
        }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.0");
    });

    it("should resolve catalog: through catalogs.default", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/pnpm-workspace.yaml": "catalogs:\n  default:\n    vite-plus: 0.2.5\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.2.5");
    });

    it("should resolve a named catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:edge" },
        }),
        "/workspace/pnpm-workspace.yaml": "catalogs:\n  edge:\n    vite-plus: 0.3.0-beta.1\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.3.0-beta.1");
    });

    it("should find pnpm-workspace.yaml in a parent directory", () => {
      mockFiles({
        "/workspace/packages/app/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:" },
        }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.2.0");
    });

    it("should throw when no catalog source is found", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /Could not resolve "catalog:" for vite-plus: no matching catalog entry found/,
      );
    });

    it("should preserve trailing precision of an unquoted numeric catalog version", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        // Unquoted `1.10` would coerce to the number 1.1 under YAML's core schema.
        // It is a partial version (rejected), but the error must show the exact
        // "1.10" the user wrote, proving the failsafe parse kept its precision.
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 1.10\n",
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(/Cannot use "1\.10"/);
    });

    it("should report a whitespace-only catalog entry as not found", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/pnpm-workspace.yaml": 'catalog:\n  vite-plus: "  "\n',
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        "No vite-plus version found in package.json",
      );
    });

    it("should skip a malformed catalog entry and keep walking to a valid ancestor", () => {
      mockFiles({
        // Nearer catalog nests the entry as an object (malformed).
        "/workspace/packages/app/pnpm-workspace.yaml":
          "catalog:\n  vite-plus:\n    version: 0.2.0\n",
        "/workspace/packages/app/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        // Valid entry lives further up.
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.9.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.9.0");
    });

    it("should not resolve a catalog located outside the workspace root", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ dependencies: { "vite-plus": "catalog:" } }),
        // Catalog outside GITHUB_WORKSPACE must not leak in.
        "/pnpm-workspace.yaml": "catalog:\n  vite-plus: 9.9.9\n",
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /Could not resolve "catalog:" for vite-plus: no matching catalog entry found/,
      );
    });

    it("should not walk above the manifest dir when it is outside the workspace", () => {
      mockFiles({
        "/outside/project/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        // An unrelated catalog above an out-of-workspace manifest (e.g. a
        // self-hosted runner's home dir) must not be walked into.
        "/outside/pnpm-workspace.yaml": "catalog:\n  vite-plus: 9.9.9\n",
      });

      expect(() => resolveVitePlusVersionFile("package.json", "/outside/project")).toThrow(
        /Could not resolve "catalog:" for vite-plus: no matching catalog entry found/,
      );
    });

    it("should resolve a catalog in the manifest's own dir even outside the workspace", () => {
      mockFiles({
        "/outside/project/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        "/outside/project/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.4.2\n",
      });

      expect(resolveVitePlusVersionFile("package.json", "/outside/project")).toBe("0.4.2");
    });

    it("should throw when the catalog has no vite-plus entry", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  react: 18.0.0\n",
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /Could not resolve "catalog:" for vite-plus: no matching catalog entry found/,
      );
    });

    it("should throw when a named catalog is missing", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:edge" },
        }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
      });

      expect(() => resolveVitePlusVersionFile("package.json")).toThrow(
        /Could not resolve "catalog:edge" for vite-plus: no matching catalog entry found/,
      );
    });
  });

  describe("yarn catalog resolution (.yarnrc.yml)", () => {
    it("should resolve catalog: through the yarn default catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/.yarnrc.yml": "catalog:\n  vite-plus: 0.6.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.6.0");
    });

    it("should resolve a named yarn catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:edge" },
        }),
        "/workspace/.yarnrc.yml":
          "catalog:\n  react: ^18\ncatalogs:\n  edge:\n    vite-plus: 0.7.0\n",
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.7.0");
    });

    it("should read the default catalog directly from .yarnrc.yml", () => {
      mockFiles({
        "/workspace/.yarnrc.yml": "catalog:\n  vite-plus: 0.6.0\n",
      });

      expect(resolveVitePlusVersionFile(".yarnrc.yml")).toBe("0.6.0");
    });
  });

  describe("bun catalog resolution (root package.json)", () => {
    it("should resolve catalog: from a top-level catalog", () => {
      mockFiles({
        "/workspace/packages/app/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        "/workspace/package.json": JSON.stringify({
          workspaces: ["packages/*"],
          catalog: { "vite-plus": "0.5.1" },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.5.1");
    });

    it("should resolve catalog: from catalog nested under workspaces", () => {
      mockFiles({
        "/workspace/packages/app/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        "/workspace/package.json": JSON.stringify({
          workspaces: { packages: ["packages/*"], catalog: { "vite-plus": "0.5.0" } },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.5.0");
    });

    it("should resolve a named bun catalog under workspaces", () => {
      mockFiles({
        "/workspace/packages/app/package.json": JSON.stringify({
          devDependencies: { "vite-plus": "catalog:tools" },
        }),
        "/workspace/package.json": JSON.stringify({
          workspaces: {
            packages: ["packages/*"],
            catalogs: { tools: { "vite-plus": "0.5.2" } },
          },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.5.2");
    });

    it("should resolve from a directly-targeted root package.json's own top-level catalog", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          workspaces: ["packages/*"],
          catalog: { "vite-plus": "0.5.3" },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.5.3");
    });

    it("should resolve from a directly-targeted root package.json catalog under workspaces", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({
          workspaces: { packages: ["packages/*"], catalog: { "vite-plus": "0.5.4" } },
        }),
      });

      expect(resolveVitePlusVersionFile("package.json")).toBe("0.5.4");
    });

    it("should prefer a pnpm-workspace.yaml catalog over an ancestor package.json catalog", () => {
      mockFiles({
        "/workspace/packages/app/package.json": JSON.stringify({
          dependencies: { "vite-plus": "catalog:" },
        }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
        "/workspace/package.json": JSON.stringify({
          workspaces: ["packages/*"],
          catalog: { "vite-plus": "9.9.9" },
        }),
      });

      // Same directory: the YAML source is checked before package.json.
      expect(resolveVitePlusVersionFile("package.json", "/workspace/packages/app")).toBe("0.2.0");
    });
  });

  describe("pnpm-workspace.yaml as version-file", () => {
    it("should read the default catalog entry directly", () => {
      mockFiles({
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n",
      });

      expect(resolveVitePlusVersionFile("pnpm-workspace.yaml")).toBe("0.2.0");
    });

    it("should throw on invalid YAML", () => {
      mockFiles({
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.0\n : : :\n",
      });

      expect(() => resolveVitePlusVersionFile("pnpm-workspace.yaml")).toThrow(
        /Failed to parse pnpm-workspace\.yaml: invalid YAML/,
      );
    });
  });

  describe("tryResolveVitePlusVersionFile (lenient version-file)", () => {
    it("returns the resolved version on success", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
      });

      expect(tryResolveVitePlusVersionFile("package.json")).toBe("0.2.0");
      expect(warning).not.toHaveBeenCalled();
    });

    it("warns and returns undefined when the file is missing", () => {
      mockFiles({});

      expect(tryResolveVitePlusVersionFile("package.json")).toBeUndefined();
      expect(warning).toHaveBeenCalledWith(expect.stringMatching(/Falling back to "latest"/));
    });

    it("warns and returns undefined for an unresolvable range", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^0.2.0" } }),
      });

      expect(tryResolveVitePlusVersionFile("package.json")).toBeUndefined();
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/version-file "package.json".*requires an exact version/s),
      );
    });

    it("warns and returns undefined on invalid JSON", () => {
      mockFiles({ "/workspace/package.json": "not json{" });

      expect(tryResolveVitePlusVersionFile("package.json")).toBeUndefined();
      expect(warning).toHaveBeenCalledOnce();
    });
  });

  describe("tryResolveVitePlusVersionFromProject (auto-detect default)", () => {
    it("returns the version from the project's package.json", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
      });

      expect(tryResolveVitePlusVersionFromProject("/workspace")).toBe("0.2.0");
    });

    it("resolves a catalog entry from the project", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
        "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: 0.2.5\n",
      });

      expect(tryResolveVitePlusVersionFromProject("/workspace")).toBe("0.2.5");
    });

    it("returns undefined when package.json is missing", () => {
      mockFiles({});

      expect(tryResolveVitePlusVersionFromProject("/workspace")).toBeUndefined();
    });

    it("returns undefined when vite-plus is not a dependency", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { vite: "6.0.0" } }),
      });

      expect(tryResolveVitePlusVersionFromProject("/workspace")).toBeUndefined();
    });

    it("returns undefined for a non-exact range so the caller falls back to latest", () => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^0.2.0" } }),
      });

      expect(tryResolveVitePlusVersionFromProject("/workspace")).toBeUndefined();
    });
  });
});

describe("resolveVitePlusVersion (precedence)", () => {
  const originalEnv = process.env;

  const baseInputs: Inputs = {
    version: "",
    versionFile: undefined,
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

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv, GITHUB_WORKSPACE: "/workspace" };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("uses an explicit version without reading the version-file", () => {
    const inputs = { ...baseInputs, version: "9.9.9", versionFile: "package.json" };
    expect(resolveVitePlusVersion(inputs, "/workspace")).toBe("9.9.9");
    expect(readFileSync).not.toHaveBeenCalled();
  });

  const pnpmFiles = {
    "/workspace/pnpm-workspace.yaml": "catalog:\n  vite-plus: ^0.2.0\n",
    "/workspace/pnpm-lock.yaml": "importers:\n  .:\n    devDependencies:\n      vite-plus: 0.2.5\n",
  };

  function expectVersionFileFallback(versionFile = "package.json"): void {
    expect(resolveVitePlusVersion({ ...baseInputs, versionFile }, "/workspace")).toBe("latest");
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Falling back to "latest"'));
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining("Resolved Vite+ version"));
  }

  it.each([
    ["0.2.0", "0.2.0"],
    ["next", "next"],
    ["^0.2.0", "0.2.5"],
    ["catalog:", "0.2.5"],
  ])("resolves %s in an explicit package.json to %s without warning", (spec, expected) => {
    mockFiles({
      ...pnpmFiles,
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": spec } }),
    });

    const inputs = { ...baseInputs, versionFile: "package.json" };
    expect(resolveVitePlusVersion(inputs, "/workspace")).toBe(expected);
    expect(warning).not.toHaveBeenCalled();
  });

  it("rejects a locked version outside the range in the selected package.json", () => {
    mockFiles({
      ...pnpmFiles,
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^0.2.6" } }),
    });

    expectVersionFileFallback();
  });

  it("rejects a local Yarn resolution even when its version satisfies the declared range", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({
        devDependencies: { "vite-plus": "^1.0.0" },
        resolutions: { "vite-plus": "file:./vendor/vite-plus" },
      }),
      "/workspace/yarn.lock": [
        '"fixture@workspace:.":',
        '  resolution: "fixture@workspace:."',
        "  dependencies:",
        '    vite-plus: "npm:^1.0.0"',
        "",
        '"vite-plus@file:./vendor/vite-plus::locator=fixture%40workspace%3A.":',
        "  version: 1.0.40",
        '  resolution: "vite-plus@file:./vendor/vite-plus#./vendor/vite-plus::hash=807937&locator=fixture%40workspace%3A."',
      ].join("\n"),
    });

    expectVersionFileFallback();
  });

  it("uses the Yarn npm resolution for an explicit package.json", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^1.0.0" } }),
      "/workspace/yarn.lock": [
        '"vite-plus@npm:^1.0.0":',
        "  version: 1.0.40",
        '  resolution: "vite-plus@npm:1.0.40"',
        "",
        '"other@file:./vendor/other":',
        "  version: 2.0.0",
        '  resolution: "other@file:./vendor/other"',
      ].join("\n"),
    });

    const inputs = { ...baseInputs, versionFile: "package.json" };
    expect(resolveVitePlusVersion(inputs, "/workspace")).toBe("1.0.40");
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    ["workspace:*", "0.0.0-use.local"],
    ["file:./vendor/vite-plus", "1.2.3"],
    ["^0.2.0", "0.3.3"],
    [undefined, "0.2.5"],
  ])("rejects the Yarn catalog entry %s with locked version %s", (spec, locked) => {
    const descriptor = spec?.includes(":") ? spec : "npm:^0.2.0";
    mockFiles({
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "catalog:" } }),
      "/workspace/.yarnrc.yml": spec ? `catalog:\n  vite-plus: ${spec}\n` : "catalog: {}\n",
      "/workspace/yarn.lock": `"vite-plus@${descriptor}":\n  version: ${locked}\n`,
    });

    expectVersionFileFallback();
  });

  it.each([
    ["yarn.lock", "0.3.3"],
    ["yarn.lock", "0.2.5"],
    ["bun.lock", "0.3.3"],
    ["bun.lock", "0.2.5"],
  ])("ignores a parent project's %s pin of %s for an independent package", (file, version) => {
    // Even an identical range cannot establish membership in the parent workspace.
    const range = version === "0.2.5" ? "^0.2.0" : "^0.3.0";
    const root = { dependencies: { "vite-plus": range } };
    mockFiles({
      "/workspace/package.json": JSON.stringify(root),
      "/workspace/examples/app/package.json": JSON.stringify({
        dependencies: { "vite-plus": "^0.2.0" },
      }),
      [`/workspace/${file}`]:
        file === "yarn.lock"
          ? `"vite-plus@npm:${range}":\n  version: ${version}\n`
          : JSON.stringify({
              workspaces: { "": root },
              packages: { "vite-plus": [`vite-plus@${version}`, "", {}, "sha512-x"] },
            }),
    });

    expectVersionFileFallback("examples/app/package.json");
  });

  it("uses a hoisted npm dependency declared by the selected workspace package", () => {
    const app = { devDependencies: { "vite-plus": "^0.2.0" } };
    mockFiles({
      "/workspace/packages/app/package.json": JSON.stringify(app),
      "/workspace/package-lock.json": JSON.stringify({
        packages: { "packages/app": app, "node_modules/vite-plus": { version: "0.2.5" } },
      }),
    });

    const inputs = { ...baseInputs, versionFile: "packages/app/package.json" };
    expect(resolveVitePlusVersion(inputs, "/workspace")).toBe("0.2.5");
    expect(warning).not.toHaveBeenCalled();
  });

  it("selects the importer for the specified package.json in a shared lockfile", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ dependencies: { "vite-plus": "^1.0.0" } }),
      "/workspace/packages/app/package.json": JSON.stringify({
        dependencies: { "vite-plus": "^0.2.0" },
      }),
      "/workspace/pnpm-lock.yaml": [
        "importers:",
        "  .:",
        "    dependencies:",
        "      vite-plus: 1.0.1",
        "  packages/app:",
        "    dependencies:",
        "      vite-plus: 0.2.5",
      ].join("\n"),
    });

    const inputs = { ...baseInputs, versionFile: "packages/app/package.json" };
    expect(resolveVitePlusVersion(inputs, "/workspace")).toBe("0.2.5");
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([undefined, "workspace:*", "npm:other@^0.2.0"])(
    "ignores a locked version for an ineligible dependency (%s) in an explicit package.json",
    (spec) => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ dependencies: { "vite-plus": "^0.2.0" } }),
        "/workspace/app/package.json": JSON.stringify({ dependencies: { "vite-plus": spec } }),
        "/workspace/app/yarn.lock": 'vite-plus@^0.2.0:\n  version "0.2.5"\n',
      });

      expectVersionFileFallback("app/package.json");
    },
  );

  it("ignores a catalog range without a direct dependency in the selected package.json", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ catalog: { "vite-plus": "^0.2.0" } }),
      "/workspace/bun.lock": JSON.stringify({ packages: { "vite-plus": ["vite-plus@0.2.5"] } }),
    });

    expectVersionFileFallback();
  });

  it("does not use the lockfile for an explicit YAML catalog", () => {
    mockFiles({
      ...pnpmFiles,
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^0.2.0" } }),
    });

    expectVersionFileFallback("pnpm-workspace.yaml");
  });

  it.each(["package.json", "missing/package.json"])(
    "warns once when %s cannot resolve a version",
    (versionFile) => {
      mockFiles({
        "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "^0.2.0" } }),
      });

      expectVersionFileFallback(versionFile);
    },
  );

  it("auto-detects an exact pin from package.json", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": "0.2.0" } }),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("0.2.0");
  });

  it.each(["^0.2.0", "x", "X"])("resolves the package.json range %s from the lockfile", (range) => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ devDependencies: { "vite-plus": range } }),
      "/workspace/pnpm-lock.yaml": [
        "importers:",
        "  .:",
        "    devDependencies:",
        "      vite-plus:",
        `        specifier: ${range}`,
        "        version: 0.2.0",
        "",
      ].join("\n"),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("0.2.0");
  });

  it("falls back to latest when nothing pins a resolvable version", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({ devDependencies: { vite: "^6.0.0" } }),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("latest");
  });

  it("does not consult the lockfile when the project has no direct vite-plus dep", () => {
    mockFiles({
      // No direct vite-plus, but a shared lockfile records it (transitive /
      // another workspace) — must not be mistaken for this project's pin.
      "/workspace/package.json": JSON.stringify({ devDependencies: { vite: "^6.0.0" } }),
      "/workspace/pnpm-lock.yaml": [
        "packages:",
        "  vite-plus@0.2.0:",
        "    resolution: {}",
        "",
      ].join("\n"),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("latest");
  });

  it("does not consult the lockfile for a repo/path shorthand spec (owner/repo)", () => {
    mockFiles({
      "/workspace/package.json": JSON.stringify({
        devDependencies: { "vite-plus": "voidzero-dev/vite-plus" },
      }),
      "/workspace/pnpm-lock.yaml": [
        "packages:",
        "  vite-plus@0.2.0:",
        "    resolution: {}",
        "",
      ].join("\n"),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("latest");
  });

  it("does not consult the lockfile for a non-registry spec (workspace:/file:)", () => {
    mockFiles({
      // A workspace/local spec's lockfile "version" is not the npm package, so
      // it must not be installed from the registry.
      "/workspace/package.json": JSON.stringify({
        devDependencies: { "vite-plus": "workspace:*" },
      }),
      "/workspace/pnpm-lock.yaml": [
        "packages:",
        "  vite-plus@0.2.0:",
        "    resolution: {}",
        "",
      ].join("\n"),
    });

    expect(resolveVitePlusVersion(baseInputs, "/workspace")).toBe("latest");
  });
});
