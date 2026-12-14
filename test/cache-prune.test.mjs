import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bundle = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));
const vp = process.platform === "win32" ? "vp.exe" : "vp";

function runPost(cwd, store, env) {
  return execFileSync(process.execPath, [bundle], {
    cwd,
    encoding: "utf8",
    env: {
      ...env,
      // Exercise the shipped post step without uploading a cache to GitHub.
      ACTIONS_CACHE_SERVICE_V2: "true",
      ACTIONS_RUNTIME_TOKEN: "",
      ACTIONS_CACHE_URL: "",
      ACTIONS_RESULTS_URL: "",
      ACTIONS_CACHE_MODE: "write",
      INPUT_SFW: "false",
      INPUT_CACHE: "true",
      "INPUT_CACHE-SAVE": "true",
      "INPUT_CACHE-PRUNE": "true",
      "INPUT_CACHE-TOOLCHAIN": "false",
      STATE_IS_POST: "true",
      STATE_CACHE_PRIMARY_KEY: "vite-plus-pnpm-new",
      STATE_CACHE_MATCHED_KEY: "vite-plus-pnpm-old",
      STATE_CACHE_PATHS: JSON.stringify([store]),
      STATE_PNPM_PRUNE_LOCK_FILE: join(cwd, "pnpm-lock.yaml"),
    },
  });
}

function prepareProject(root, local) {
  const cwd = join(root, "project");
  const modules = join(cwd, "node_modules");
  const storeDir = join(local ? cwd : root, ".pnpm-store");
  const env = {
    ...process.env,
    CI: "true",
    GITHUB_WORKSPACE: root,
    RUNNER_TEMP: root,
    PNPM_CONFIG_STORE_DIR: storeDir,
    PNPM_CONFIG_CACHE_DIR: join(root, "cache"),
  };
  const run = (...args) => execFileSync(vp, args, { cwd, env, encoding: "utf8" }).trim();
  const install = () => run("install", "--ignore-scripts", "--offline", "--frozen-lockfile");
  const project = { private: true, packageManager: "pnpm@12.29.0" };
  const dependencies = { "is-number": "7.0.0" };
  const writeRoot = (deps) =>
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ ...project, dependencies: deps }));
  const extra = join(cwd, "packages", "b");
  const clearInstall = () => {
    rmSync(modules, { recursive: true });
    rmSync(join(extra, "node_modules"), { recursive: true, force: true });
  };
  mkdirSync(cwd);
  writeFileSync(
    join(cwd, "pnpm-workspace.yaml"),
    "packages: ['packages/*']\npackageImportMethod: copy\n",
  );
  if (!local) {
    mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, "package.json"), '{"name":"b","dependencies":{"is-odd":"3.0.1"}}');
  }

  // Populate the previous store, then update the shared lockfile with all projects present.
  writeRoot({ ...dependencies, picocolors: "1.1.1" });
  run("install", "--ignore-scripts", "--no-frozen-lockfile");
  const store = run("pm", "cache", "dir");
  assert.equal(realpathSync(dirname(store)), realpathSync(storeDir));
  writeRoot(dependencies);
  run("install", "--offline", "--no-frozen-lockfile", "--lockfile-only");
  clearInstall();
  return { cwd, modules, extra, store, env, install, clearInstall };
}

function countStoreFiles(store) {
  return readdirSync(join(store, "files"), { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile(),
  ).length;
}

function checkWorkspaceState(modules, projectCount) {
  const state = JSON.parse(readFileSync(join(modules, ".pnpm-workspace-state-v1.json"), "utf8"));
  assert.equal(state.filteredInstall, false);
  assert.equal(Object.keys(state.projects).length, projectCount);
}

function checkOfflineInstall({ install, modules, extra }, local) {
  install();
  assert.ok(existsSync(join(modules, "is-number", "package.json")));
  if (!local) {
    assert.ok(existsSync(join(extra, "node_modules", "is-odd", "package.json")));
  }
}

for (const { name, local, sparse, projectCount, prune } of [
  { name: "a project-local store", local: true, projectCount: 1 },
  { name: "a sparse checkout", sparse: true, projectCount: 1 },
  { name: "a full workspace and an external store", projectCount: 2, prune: true },
]) {
  await test(`pnpm offline reinstall after the post step with ${name}`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "setup-vp-prune-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const project = prepareProject(root, local);
    const { cwd, modules, extra, store, env } = project;

    if (sparse) {
      renameSync(extra, join(root, "b"));
    }
    project.install();
    checkWorkspaceState(modules, projectCount);
    const before = countStoreFiles(store);
    const output = runPost(cwd, store, env);
    const after = countStoreFiles(store);

    // The next job has a complete checkout and only the store left by the post step.
    project.clearInstall();
    if (sparse) {
      renameSync(join(root, "b"), extra);
    }
    checkOfflineInstall(project, local);
    if (prune) {
      assert.ok(after < before, output);
    } else {
      assert.equal(after, before, output);
    }
  });
}
