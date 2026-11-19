import path from "node:path";
import { pathToFileURL } from "node:url";
import type { LogFn } from "./types.js";

export function matchesEntrypoint(argvPath: string | undefined, moduleUrl: string): boolean {
  return Boolean(argvPath && moduleUrl === pathToFileURL(path.resolve(argvPath)).href);
}

export function fail(error: unknown, log: LogFn = console.error): never {
  log(`setup-vp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
