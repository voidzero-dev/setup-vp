import { info, warning } from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { satisfiesComparator } from "verkit";
import { z } from "zod/mini";
import { ENV_CURRENT_ARGS } from "./ci/env-current.js";
import { readFileIfExists } from "./ci/fs.js";
import { lastYamlDocument } from "./ci/lockfile-version.js";
import { stringField } from "./ci/object.js";
import { isWithin } from "./ci/project.js";

// pnpm 12 writes JSON to .modules.yaml. An install can override the configured
// store with --store-dir or omit entire dependency groups, for example with --prod.
const PnpmInstall = z.object({
  storeDir: z.string(),
  included: z.object({
    dependencies: z.literal(true),
    devDependencies: z.literal(true),
    optionalDependencies: z.literal(true),
  }),
});

// A filtered workspace can still include all three dependency groups. Check the
// actual install as well as run-install args, including installs in later steps.
const Projects = z.record(z.string(), z.object({}));
const UnfilteredWorkspace = z.object({ filteredInstall: z.literal(false), projects: Projects });
const PnpmLockFile = z.object({ importers: Projects });

// pnpm can report an unfiltered install for a sparse checkout. The lock file
// still lists the projects that were absent when pnpm wrote its workspace state.
function coversLockFile(lockFile: string, projects: z.infer<typeof Projects>): boolean {
  const source = readFileIfExists(lockFile);
  if (!source) {
    return false;
  }
  const lock = PnpmLockFile.safeParse(lastYamlDocument(source).value);
  if (!lock.success) {
    return false;
  }
  const root = realpathSync(dirname(lockFile));
  const importers = Object.keys(lock.data.importers);
  return (
    importers.length > 0 &&
    importers.every((id) => {
      const project = resolve(root, id);
      return (
        id !== "" && !isAbsolute(id) && isWithin(project, root) && Object.hasOwn(projects, project)
      );
    })
  );
}

function installedFromStore(lockFile: string, store: string): boolean {
  const modules = join(dirname(lockFile), "node_modules");
  const manifest = readFileIfExists(join(modules, ".modules.yaml"));
  const workspace = readFileIfExists(join(modules, ".pnpm-workspace-state-v1.json"));
  if (!manifest || !workspace) {
    return false;
  }
  const install = PnpmInstall.safeParse(JSON.parse(manifest));
  const state = UnfilteredWorkspace.safeParse(JSON.parse(workspace));
  return (
    install.success &&
    state.success &&
    realpathSync(install.data.storeDir) === store &&
    coversLockFile(lockFile, state.data.projects)
  );
}

export async function prunePnpmStore(lockFile: string, store: string): Promise<void> {
  // @actions/cache skips the upload when the runner restricts cache writes.
  const mode = process.env.ACTIONS_CACHE_MODE?.trim().toLowerCase();
  if (mode === "read" || mode === "none") {
    return;
  }

  try {
    const cwd = dirname(lockFile);
    const storePath = realpathSync(store);
    // pnpm skips project registration for a store inside the project. Pruning
    // can then remove files that pnpm copied or cloned into node_modules.
    if (isWithin(storePath, realpathSync(cwd))) {
      info("Skipping pnpm store prune. The store is inside the project.");
      return;
    }

    // The packageManager field can override the lock file. Other managers
    // implement `vp pm cache clean` by clearing the entire cache.
    const { stdout } = await getExecOutput("vp", ENV_CURRENT_ARGS, { cwd, silent: true });
    const current: unknown = JSON.parse(stdout);
    const name = stringField(current, "package_manager", "name");
    const version = stringField(current, "package_manager", "version");
    // Earlier releases also remove packages copied or cloned into node_modules.
    // https://pnpm.io/blog/releases/12.16.0#store
    if (name !== "pnpm" || !version || !satisfiesComparator(version, ">=12.16.0")) {
      info("Skipping pnpm store prune. This requires pnpm 12.16.0 or later.");
      return;
    }
    if (!installedFromStore(lockFile, storePath)) {
      info("Skipping pnpm store prune. Could not verify a full install from the restored store.");
      return;
    }

    // pnpm also deletes registry metadata. Give it an empty cache directory
    // so a self-hosted runner keeps its metadata outside the restored store.
    const cacheDir = mkdtempSync(join(tmpdir(), "setup-vp-prune-"));
    try {
      info("Pruning the restored pnpm store before saving the dependency cache.");
      await exec(
        "vp",
        ["pm", "cache", "clean", "--", "--store-dir", store, `--config.cache-dir=${cacheDir}`],
        { cwd },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  } catch (error) {
    warning(`Failed to prune the pnpm store. Continuing with cache save. ${String(error)}`);
  }
}
