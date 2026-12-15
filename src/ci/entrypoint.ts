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

/**
 * Run the phase that the bootstrap script names in the first argument.
 * A missing or unknown phase ends the process with an error that lists the valid names.
 */
export async function runPhase(
  phase: string | undefined,
  phases: Record<string, () => Promise<void>>,
  log: LogFn = console.error,
): Promise<void> {
  const expected = Object.keys(phases)
    .map((name) => `"${name}"`)
    .join(" or ");
  if (!phase) {
    fail(`missing phase argument; expected ${expected}`, log);
  }
  if (!Object.hasOwn(phases, phase)) {
    fail(`invalid phase "${phase}"; expected ${expected}`, log);
  }
  await phases[phase]();
}

/**
 * Run `main` with the first argument when Node started this module as the script.
 * An import of the module, for example in a test, does not run it.
 */
export async function runEntrypoint(
  moduleUrl: string,
  main: (phase: string | undefined) => Promise<void>,
  log: LogFn = console.error,
): Promise<void> {
  if (matchesEntrypoint(process.argv[1], moduleUrl)) {
    await main(process.argv[2]).catch((error: unknown) => fail(error, log));
  }
}

export function fail(error: unknown, log: LogFn = console.error): never {
  log(`setup-vp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
