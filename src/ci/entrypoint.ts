import path from "node:path";
import { pathToFileURL } from "node:url";

export function matchesEntrypoint(argvPath: string | undefined, moduleUrl: string): boolean {
  return Boolean(argvPath && moduleUrl === pathToFileURL(path.resolve(argvPath)).href);
}

export function fail(error: unknown): never {
  console.error(`setup-vp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
