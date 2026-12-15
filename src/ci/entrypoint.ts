import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LogFn } from "./types.js";

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Node resolves symlinks in import.meta.url but not in process.argv[1]. On macOS, the
 * temporary directory is under the /var symlink, so compare the real paths.
 */
export function matchesEntrypoint(argvPath: string | undefined, moduleUrl: string): boolean {
  if (!argvPath) {
    return false;
  }
  if (moduleUrl === pathToFileURL(path.resolve(argvPath)).href) {
    return true;
  }
  return moduleUrl.startsWith("file:") && realPath(argvPath) === realPath(fileURLToPath(moduleUrl));
}

export function fail(error: unknown, log: LogFn = console.error): never {
  log(`setup-vp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
