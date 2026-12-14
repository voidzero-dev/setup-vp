import { hashFiles } from "@actions/glob";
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

function runPost({ cwd, store, env, lockFile, lockHash }) {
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
      STATE_CACHE_PRIMARY_KEY: `vite-plus-pnpm-${lockHash}`,
      STATE_CACHE_MATCHED_KEY: "vite-plus-pnpm-old",
      STATE_CACHE_PATHS: JSON.stringify([store]),
      STATE_PNPM_PRUNE_LOCK_FILE: lockFile,
      STATE_PNPM_PRUNE_LOCK_HASH: lockHash,
    },
  });
}

async function prepareProject(t, { local = false, keepPicocolors = false }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "setup-vp-prune-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  assert.equal(realpathSync.native(dirname(store)), realpathSync.native(storeDir));
  if (!keepPicocolors) {
    writeRoot(dependencies);
    run("install", "--offline", "--no-frozen-lockfile", "--lockfile-only");
  }
  clearInstall();
  // Capture the cache key before the job can change the lockfile.
  const lockFile = join(cwd, "pnpm-lock.yaml");
  const lockHash = await hashFiles(lockFile, root);
  assert.ok(lockHash);
  return { root, cwd, modules, extra, store, env, lockFile, lockHash, run, install, clearInstall };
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
  await test(`pnpm offline reinstall after the post step with ${name}`, async (t) => {
    const project = await prepareProject(t, { local });
    const { root, modules, extra, store } = project;

    if (sparse) {
      renameSync(extra, join(root, "b"));
    }
    project.install();
    checkWorkspaceState(modules, projectCount);
    const before = countStoreFiles(store);
    const output = runPost(project);
    const after = countStoreFiles(store);
    t.diagnostic(`Store files before and after the post step: ${before} -> ${after}`);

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

await test("pnpm offline reinstall of the original version after a job changes the lockfile", async (t) => {
  const project = await prepareProject(t, { keepPicocolors: true });
  const { cwd, modules, lockFile } = project;
  const manifest = join(cwd, "package.json");
  const originalManifest = readFileSync(manifest);
  const originalLock = readFileSync(lockFile);
  const version = () =>
    JSON.parse(readFileSync(join(modules, "picocolors", "package.json"), "utf8")).version;

  project.install();
  project.run("add", "picocolors@1.0.0", "-E", "-w", "--ignore-scripts");
  assert.equal(version(), "1.0.0");
  assert.notDeepEqual(readFileSync(lockFile), originalLock);
  checkWorkspaceState(modules, 2);
  runPost(project);

  project.clearInstall();
  writeFileSync(manifest, originalManifest);
  writeFileSync(lockFile, originalLock);
  project.install();
  assert.equal(version(), "1.1.1");
});
