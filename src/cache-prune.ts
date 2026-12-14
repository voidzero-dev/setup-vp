import { info, warning } from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import { hashFiles } from "@actions/glob";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { satisfiesComparator } from "verkit";
import { z } from "zod/mini";
import { ENV_CURRENT_ARGS } from "./ci/env-current.js";
import { isFileNotFound, readFileIfExists } from "./ci/fs.js";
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

// Windows runners can use a short path while pnpm records its long form.
// A sparse checkout can also leave a lock file entry with no directory.
function realPathIfExists(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (isFileNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

function resolveImporter(root: string, id: string): string | undefined {
  const path = resolve(root, id);
  if (!id || isAbsolute(id) || !isWithin(path, root)) {
    return undefined;
  }
  const project = realPathIfExists(path);
  return project && isWithin(project, root) ? project : undefined;
}

// pnpm can report an unfiltered install for a sparse checkout. The lock file
// still lists the projects that were absent when pnpm wrote its workspace state.
function projectMismatch(
  lockFile: string,
  root: string,
  projects: z.infer<typeof Projects>,
): string | undefined {
  const source = readFileIfExists(lockFile);
  const lock = PnpmLockFile.safeParse(source && lastYamlDocument(source).value);
  const importers = lock.success ? Object.keys(lock.data.importers) : [];
  if (!importers.length) {
    return "Could not verify the projects in the lock file.";
  }
  const installed = new Set(Object.keys(projects).filter(isAbsolute).map(realPathIfExists));
  for (const id of importers) {
    const project = resolveImporter(root, id);
    if (!project || !installed.has(project)) {
      return `Could not verify an install for project "${id}" in "${root}".`;
    }
  }
  return undefined;
}

function installMismatch(lockFile: string, root: string, store: string): string | undefined {
  const modules = join(root, "node_modules");
  const manifest = readFileIfExists(join(modules, ".modules.yaml"));
  const workspace = readFileIfExists(join(modules, ".pnpm-workspace-state-v1.json"));
  if (!manifest || !workspace) {
    return "Missing pnpm install records.";
  }
  const install = PnpmInstall.safeParse(JSON.parse(manifest));
  const state = UnfilteredWorkspace.safeParse(JSON.parse(workspace));
  if (!install.success || !state.success) {
    return "Could not verify a full, unfiltered pnpm install.";
  }
  if (realPathIfExists(install.data.storeDir) !== store) {
    return `The install used store "${install.data.storeDir}" instead of "${store}".`;
  }
  return projectMismatch(lockFile, root, state.data.projects);
}

// The packageManager field can override the lock file. Other managers
// implement `vp pm cache clean` by clearing the entire cache.
async function supportsStorePrune(cwd: string): Promise<boolean> {
  const { stdout } = await getExecOutput("vp", ENV_CURRENT_ARGS, { cwd, silent: true });
  const current: unknown = JSON.parse(stdout);
  const name = stringField(current, "package_manager", "name");
  const version = stringField(current, "package_manager", "version");
  // Earlier releases also remove packages copied or cloned into node_modules.
  // https://pnpm.io/blog/releases/12.16.0#store
  return name === "pnpm" && !!version && satisfiesComparator(version, ">=12.16.0");
}

export async function prunePnpmStore(
  lockFile: string,
  lockHash: string,
  store: string,
): Promise<void> {
  // @actions/cache skips the upload when the runner restricts cache writes.
  const mode = process.env.ACTIONS_CACHE_MODE?.trim().toLowerCase();
  if (mode === "read" || mode === "none") {
    return;
  }

  try {
    const cwd = dirname(lockFile);
    const root = realpathSync.native(cwd);
    const storePath = realpathSync.native(store);
    // pnpm skips project registration for a store inside the project. Pruning
    // can then remove files that pnpm copied or cloned into node_modules.
    if (isWithin(storePath, root)) {
      info("Skipping pnpm store prune. The store is inside the project.");
      return;
    }

    if (!(await supportsStorePrune(cwd))) {
      info("Skipping pnpm store prune. This requires pnpm 12.16.0 or later.");
      return;
    }
    // A job can switch dependency versions without changing the project list.
    // Hash the original path exactly as restore did when it built the key.
    if (!lockHash || (await hashFiles(lockFile)) !== lockHash) {
      info("Skipping pnpm store prune. Could not match the lock file to the original cache key.");
      return;
    }
    const mismatch = installMismatch(lockFile, root, storePath);
    if (mismatch) {
      info(`Skipping pnpm store prune. ${mismatch}`);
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
