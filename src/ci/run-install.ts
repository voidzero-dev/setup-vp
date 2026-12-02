import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isMapping } from "./object.js";
import { isWindows } from "./platform.js";
import { runWithOutput } from "./process.js";
import type { InstallCommand, RunInstallEntry, RunInstallInput } from "./types.js";

const VP_NOT_FOUND_RE = /Command 'vp' not found in PATH/;

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function validateRunInstallEntry(value: unknown): RunInstallEntry {
  if (!isMapping(value)) {
    throw new Error("run-install entries must be objects");
  }

  const unsupportedKey = Object.keys(value).find((key) => !["cwd", "args"].includes(key));
  if (unsupportedKey !== undefined) {
    throw new Error(`unsupported run-install key: ${unsupportedKey}`);
  }

  const entry: RunInstallEntry = {};
  if ("cwd" in value && value.cwd !== undefined) {
    if (typeof value.cwd !== "string") {
      throw new Error("run-install.cwd must be a string");
    }
    entry.cwd = value.cwd;
  }

  if ("args" in value && value.args !== undefined) {
    if (!isStringArray(value.args)) {
      throw new Error("run-install.args must be an array of strings");
    }
    entry.args = value.args;
  }

  return entry;
}

function validateRunInstallInput(value: unknown): RunInstallInput {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(validateRunInstallEntry);
  }
  return validateRunInstallEntry(value);
}

export function parseFlowArray(value: string): Array<string> {
  const parsed: unknown = parseYaml(value);
  if (!isStringArray(parsed)) {
    throw new Error("args must be an array of strings");
  }
  return parsed;
}

export function parseRunInstall(value: string): Array<RunInstallEntry> {
  const parsed = validateRunInstallInput(parseYaml(value) ?? null);
  if (!parsed) {
    return [];
  }
  if (parsed === true) {
    return [{}];
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

// Retain the adapter export for consumers of the previous subset parser.
export const parseYamlSubset = parseRunInstall;

export function isSfwVpNotFoundFlake(stdout: string, stderr: string): boolean {
  return VP_NOT_FOUND_RE.test(stdout + "\n" + stderr);
}

export async function runInstall(
  entries: Array<RunInstallEntry>,
  projectDir: string,
  installCommand: InstallCommand,
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; execute?: typeof runWithOutput } = {},
): Promise<void> {
  const installEnv = { ...env };
  delete installEnv.SETUP_VP_ENV_FILE;
  const execute = options.execute ?? runWithOutput;
  const { executable, sfw } = installCommand;
  const failures: Array<string> = [];

  for (const entry of entries) {
    const cwd = entry.cwd ? path.resolve(projectDir, entry.cwd) : projectDir;
    const installArgs = ["install", ...(entry.args || [])];
    const args = sfw ? ["vp", ...installArgs] : installArgs;
    const label = `${executable} ${args.join(" ")} (cwd: ${cwd})`;
    console.log(`setup-vp: running ${label}`);
    try {
      let result = await execute(executable, args, { cwd, env: installEnv });
      if (result.exitCode !== 0 && sfw && isSfwVpNotFoundFlake(result.stdout, result.stderr)) {
        const windows = isWindows(options.platform);
        console.warn(
          windows
            ? "setup-vp: sfw could not resolve vp; warming the PowerShell command cache and retrying once."
            : "setup-vp: sfw could not resolve vp; retrying once.",
        );
        if (windows) {
          try {
            await execute("powershell.exe", ["-NoProfile", "-Command", "Get-Command vp"], {
              cwd,
              env: installEnv,
            });
          } catch {
            // A failed warm-up must not prevent the retry.
          }
        }
        result = await execute(executable, args, { cwd, env: installEnv });
      }
      if (result.exitCode !== 0) {
        failures.push(
          `${label} exited with code ${result.exitCode}\n${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
    } catch (error) {
      failures.push(`${label}: ${String(error)}`);
    }
  }
  if (failures.length) {
    throw new Error(failures.join("\n"));
  }
}
