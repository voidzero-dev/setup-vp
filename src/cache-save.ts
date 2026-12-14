import { z } from "zod/mini";
import { saveCache as saveCacheAction } from "@actions/cache";
import { getState, info, warning } from "@actions/core";
import { prunePnpmStore } from "./cache-prune.js";
import { State } from "./types.js";

export async function saveCache(): Promise<void> {
  const primaryKey = getState(State.CachePrimaryKey);
  const matchedKey = getState(State.CacheMatchedKey);
  const cachePathsJson = getState(State.CachePaths);

  if (!primaryKey) {
    info("No cache key found. Skipping cache save.");
    return;
  }

  if (!cachePathsJson) {
    info("No cache paths found. Skipping cache save.");
    return;
  }

  // Skip if cache hit on primary key (no changes)
  if (primaryKey === matchedKey) {
    info(`Cache hit on primary key "${primaryKey}". Skipping save.`);
    return;
  }

  try {
    const cachePaths = z.array(z.string()).parse(JSON.parse(cachePathsJson));

    if (!cachePaths.length) {
      info("Empty cache paths. Skipping cache save.");
      return;
    }

    const lockFile = getState(State.PnpmPruneLockFile);
    if (lockFile && cachePaths.length === 1) {
      await prunePnpmStore({
        store: cachePaths[0],
        lockFile,
        lockHash: getState(State.PnpmPruneLockHash),
      });
    }

    const cacheId = await saveCacheAction(cachePaths, primaryKey);
    if (cacheId === -1) {
      info("Cache not saved (key already reserved by a concurrent job, or save was skipped).");
      return;
    }
    info(`Cache saved with key: ${primaryKey}`);
  } catch (error) {
    // Don't fail the action if cache save fails
    warning(`Failed to save cache: ${String(error)}`);
  }
}
