import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { restoreCache as restore, saveCache as save } from "@actions/cache";
import { getState, info, saveState, warning } from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import { hashFiles } from "@actions/glob";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { restoreCache } from "./cache-restore.js";
import { saveCache } from "./cache-save.js";
import type { Inputs } from "./types.js";

vi.mock("@actions/cache", () => ({ restoreCache: vi.fn(), saveCache: vi.fn() }));
vi.mock("@actions/glob", () => ({ hashFiles: vi.fn() }));
vi.mock("@actions/core", () => ({
  debug: vi.fn(),
  getState: vi.fn(),
  info: vi.fn(),
  saveState: vi.fn(),
  setOutput: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("@actions/exec", () => ({ exec: vi.fn(), getExecOutput: vi.fn() }));

let root: string;
let cwd: string;
let store: string;
let manifest: string;
let workspaceState: string;
let inputs: Inputs;

function recordWorkspace(...projects: Array<string>): void {
  writeFileSync(
    workspaceState,
    JSON.stringify({
      filteredInstall: false,
      projects: Object.fromEntries(projects.map((project) => [project, {}])),
    }),
  );
}

function recordInstall(storeDir: string, devDependencies = true): void {
  const included = { dependencies: true, devDependencies, optionalDependencies: true };
  writeFileSync(manifest, JSON.stringify({ storeDir, included }));
}

function currentManager(name: string, version: string): void {
  vi.mocked(getExecOutput).mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ package_manager: { name, version } }),
    stderr: "",
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ACTIONS_CACHE_MODE", undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), "setup-vp-prune-test-")));
  cwd = join(root, "app");
  store = join(root, "app-store with spaces", "v11");
  mkdirSync(store, { recursive: true });
  manifest = join(cwd, "node_modules", ".modules.yaml");
  workspaceState = join(cwd, "node_modules", ".pnpm-workspace-state-v1.json");
  mkdirSync(join(cwd, "node_modules"), { recursive: true });
  recordWorkspace(cwd);
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "importers:\n  .: {}\n");
  recordInstall(store);
  inputs = {
    version: "",
    workingDirectory: root,
    cacheDependencyPath: "app/pnpm-lock.yaml",
    runInstall: [{ cwd: "app" }],
    sfw: false,
    cache: true,
    cacheSave: true,
  };

  // Pass the state from the real restore logic to the post action.
  const state = new Map<string, string>();
  vi.mocked(saveState).mockImplementation((key, value) => {
    state.set(key, String(value));
  });
  vi.mocked(getState).mockImplementation((key) => state.get(key) ?? "");
  vi.mocked(hashFiles).mockResolvedValue("new");
  vi.mocked(restore).mockResolvedValue("previous-key");
  vi.mocked(save).mockResolvedValue(42);
  vi.mocked(getExecOutput).mockResolvedValueOnce({ exitCode: 0, stdout: store, stderr: "" });
  currentManager("pnpm", "12.16.0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("cache-prune", () => {
  it("prunes only the restored store by default after a full install", async () => {
    await restoreCache(inputs);
    await saveCache();

    expect(getExecOutput).toHaveBeenLastCalledWith("vp", ["env", "current", "--json"], {
      cwd,
      silent: true,
    });
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      "vp",
      [
        "pm",
        "cache",
        "clean",
        "--",
        "--store-dir",
        store,
        expect.stringMatching(/^--config\.cache-dir=.+/),
      ],
      { cwd },
    );
    const cacheDir = vi.mocked(exec).mock.calls[0][1]!.at(-1)!.slice("--config.cache-dir=".length);
    expect(existsSync(cacheDir)).toBe(false);
    expect(exec).toHaveBeenCalledBefore(vi.mocked(save));
    expect(save).toHaveBeenCalledExactlyOnceWith([store], expect.stringMatching(/-pnpm-new$/));
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled", false, "previous-key", "pnpm-lock.yaml"],
    ["cold cache", true, undefined, "pnpm-lock.yaml"],
    ["another manager", true, "previous-key", "package-lock.json"],
  ] as const)("skips the version check and prune for %s", async (_, cachePrune, key, file) => {
    writeFileSync(join(cwd, file), "");
    vi.mocked(restore).mockResolvedValue(key);
    await restoreCache({ ...inputs, cachePrune, cacheDependencyPath: `app/${file}` });
    await saveCache();

    expect(getExecOutput).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("neither prunes nor saves an exact hit", async () => {
    vi.mocked(restore).mockImplementation(async (_, primaryKey) => primaryKey);
    await restoreCache(inputs);
    await saveCache();
    expect(getExecOutput).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(hashFiles).toHaveBeenCalledOnce();
  });

  it.each(["changed", ""])(
    "keeps the original cache key and store when the post hash is %j",
    async (hash) => {
      await restoreCache(inputs);
      vi.mocked(hashFiles).mockResolvedValueOnce(hash);
      await saveCache();

      expect(hashFiles).toHaveBeenCalledTimes(2);
      expect(hashFiles).toHaveBeenLastCalledWith(join(cwd, "pnpm-lock.yaml"));
      expect(exec).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(expect.stringContaining("original cache key"));
      expect(save).toHaveBeenCalledExactlyOnceWith([store], expect.stringMatching(/-pnpm-new$/));
    },
  );

  it("still saves without pruning if the second hash fails", async () => {
    await restoreCache(inputs);
    vi.mocked(hashFiles).mockRejectedValueOnce(new Error("lock file is unreadable"));
    await saveCache();
    expect(exec).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("lock file is unreadable"));
    expect(save).toHaveBeenCalledExactlyOnceWith([store], expect.stringMatching(/-pnpm-new$/));
  });

  it.each([
    { args: ["--filter", "frontend"] },
    { args: ["--filter=frontend"] },
    { args: ["--", "--filter-prod", "frontend"] },
    { args: ["--", "--filter-prod=frontend"] },
    { args: ["--", "-F", "frontend"] },
    { args: ["--", "-Ffrontend"] },
  ])("skips pruning for $args even with previous full install state", async ({ args }) => {
    await restoreCache({
      ...inputs,
      cachePrune: true,
      runInstall: [{ cwd: "other" }, { cwd: "app", args }],
    });
    await saveCache();

    expect(getExecOutput).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("prunes after a later step completes a full install with run-install disabled", async () => {
    rmSync(workspaceState);
    await restoreCache({ ...inputs, cachePrune: true, runInstall: [] });
    recordWorkspace(cwd);
    await saveCache();
    expect(exec).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(["direct", "store symlink", "project symlink"])(
    "keeps the store inside the project intact (%s)",
    async (layout) => {
      const local = join(cwd, ".pnpm-store", "v11");
      mkdirSync(local, { recursive: true });
      const link = join(root, "link");
      if (layout === "store symlink") {
        symlinkSync(local, link, "junction");
      } else if (layout === "project symlink") {
        symlinkSync(cwd, link, "junction");
      }
      const cachePath = layout === "store symlink" ? link : local;
      recordInstall(cachePath);
      vi.mocked(getExecOutput)
        .mockReset()
        .mockResolvedValueOnce({ exitCode: 0, stdout: cachePath, stderr: "" });
      currentManager("pnpm", "12.29.0");
      await restoreCache({
        ...inputs,
        cacheDependencyPath:
          layout === "project symlink" ? "link/pnpm-lock.yaml" : "app/pnpm-lock.yaml",
      });
      await saveCache();
      expect(exec).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledExactlyOnceWith([cachePath], expect.any(String));
      expect(warning).not.toHaveBeenCalled();
    },
  );

  it("matches store and project aliases in the install records", async () => {
    const projectLink = join(root, "project-link");
    const storeLink = join(root, "store-link");
    symlinkSync(cwd, projectLink, "junction");
    symlinkSync(store, storeLink, "junction");
    recordWorkspace(projectLink);
    recordInstall(storeLink);
    await restoreCache(inputs);
    await saveCache();
    expect(exec).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledExactlyOnceWith([store], expect.any(String));
  });

  it.runIf(process.platform === "win32")(
    "matches Windows namespaced paths in pnpm records",
    async () => {
      recordWorkspace(toNamespacedPath(cwd));
      recordInstall(toNamespacedPath(store));
      await restoreCache(inputs);
      await saveCache();
      expect(exec).toHaveBeenCalledOnce();
    },
  );

  it("skips a missing project even if its path is still in the install records", async () => {
    writeFileSync(join(cwd, "pnpm-lock.yaml"), "importers:\n  .: {}\n  missing: {}\n");
    recordWorkspace(cwd, join(cwd, "missing"));
    await restoreCache(inputs);
    await saveCache();
    expect(exec).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('project "missing"'));
    expect(warning).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("skips an importer that resolves outside the workspace", async () => {
    const outside = join(root, "other-project");
    mkdirSync(outside);
    symlinkSync(outside, join(cwd, "link"), "junction");
    writeFileSync(join(cwd, "pnpm-lock.yaml"), "importers:\n  .: {}\n  link: {}\n");
    recordWorkspace(cwd, outside);
    await restoreCache(inputs);
    await saveCache();
    expect(exec).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "checks all importers in the selected lock file (sparse: %s)",
    async (sparse) => {
      const lock = "pnpm-lock.branch.yaml";
      writeFileSync(
        join(cwd, lock),
        [
          "---",
          "importers:",
          "  .:",
          "    packageManagerDependencies: {}",
          "---",
          "importers:",
          "  apps/a: {}",
          "  'apps/b': {}",
        ].join("\n"),
      );
      for (const app of ["a", "b", "other"]) {
        mkdirSync(join(cwd, "apps", app), { recursive: true });
      }
      recordWorkspace(join(cwd, "apps/a"), join(cwd, sparse ? "apps/other" : "apps/b"));
      await restoreCache({ ...inputs, cacheDependencyPath: `app/${lock}` });
      await saveCache();
      expect(exec).toHaveBeenCalledTimes(sparse ? 0 : 1);
      expect(hashFiles).toHaveBeenLastCalledWith(join(cwd, lock));
      if (sparse) {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('project "apps/b"'));
      }
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it.each(["", "importers: {}", "importers: []", "importers: {", "lockfileVersion: '9.0'"])(
    "saves without pruning if importer coverage is unknown for %j",
    async (lock) => {
      await restoreCache(inputs);
      writeFileSync(join(cwd, "pnpm-lock.yaml"), lock);
      await saveCache();
      expect(exec).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it.each([true, "false", undefined])(
    "requires an unfiltered install even if all projects are present (filteredInstall: %j)",
    async (filteredInstall) => {
      await restoreCache({ ...inputs, runInstall: [] });
      writeFileSync(workspaceState, JSON.stringify({ filteredInstall, projects: { [cwd]: {} } }));
      await saveCache();
      expect(exec).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["missing projects", '{"filteredInstall":false}'],
    ["invalid projects", '{"filteredInstall":false,"projects":[]}'],
    ["malformed", "{"],
    ["missing", undefined],
  ])("saves without pruning when pnpm workspace state is %s", async (_, state) => {
    await restoreCache({ ...inputs, cachePrune: true, runInstall: [] });
    if (state === undefined) {
      rmSync(workspaceState);
    } else {
      writeFileSync(workspaceState, state);
    }
    await saveCache();
    expect(exec).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("leaves the store alone when the runner only allows cache reads", async () => {
    vi.stubEnv("ACTIONS_CACHE_MODE", "read");
    await restoreCache(inputs);
    await saveCache();
    expect(getExecOutput).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    ["pnpm", "12.15.2"],
    ["pnpm", "12.16.0-rc.1"],
    ["pnpm", "unknown"],
    ["npm", "13.0.0"],
  ])("skips cleaning when vp resolves %s %s", async (name, version) => {
    currentManager(name, version);
    await restoreCache(inputs);
    await saveCache();
    expect(exec).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(["missing", "different store", "production only"])(
    "skips pruning when the installation is %s",
    async (scenario) => {
      await restoreCache(inputs);
      if (scenario === "missing") {
        rmSync(manifest);
      } else if (scenario === "different store") {
        mkdirSync(join(root, "other-store"));
        recordInstall(join(root, "other-store"));
      } else {
        recordInstall(store, false);
      }
      await saveCache();
      expect(exec).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
      if (scenario === "different store") {
        expect(info).toHaveBeenCalledWith(expect.stringContaining("install used store"));
      }
    },
  );

  it.each(["version check", "prune"])("still saves if the %s fails", async (step) => {
    await restoreCache(inputs);
    const error = new Error("command failed");
    if (step === "version check") {
      vi.mocked(getExecOutput).mockRejectedValueOnce(error);
    } else {
      vi.mocked(exec).mockRejectedValueOnce(error);
    }
    await saveCache();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("command failed"));
    expect(save).toHaveBeenCalledOnce();
  });
});
