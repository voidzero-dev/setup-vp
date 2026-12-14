import { info, warning } from "@actions/core";
import { exec, getExecOutput } from "@actions/exec";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { satisfiesComparator } from "verkit";
import { z } from "zod/mini";
import { ENV_CURRENT_ARGS } from "./ci/env-current.js";
import { readFileIfExists } from "./ci/fs.js";
import { stringField } from "./ci/object.js";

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
const UnfilteredWorkspace = z.object({ filteredInstall: z.literal(false) });

function installedFromStore(cwd: string, store: string): boolean {
  const modules = join(cwd, "node_modules");
  const manifest = readFileIfExists(join(modules, ".modules.yaml"));
  const workspace = readFileIfExists(join(modules, ".pnpm-workspace-state-v1.json"));
  if (!manifest || !workspace || !UnfilteredWorkspace.safeParse(JSON.parse(workspace)).success) {
    return false;
  }
  const result = PnpmInstall.safeParse(JSON.parse(manifest));
  return result.success && resolve(result.data.storeDir) === resolve(store);
}

export async function prunePnpmStore(cwd: string, store: string): Promise<void> {
  // @actions/cache skips the upload when the runner restricts cache writes.
  const mode = process.env.ACTIONS_CACHE_MODE?.trim().toLowerCase();
  if (mode === "read" || mode === "none") {
    return;
  }

  try {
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
    if (!installedFromStore(cwd, store)) {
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
