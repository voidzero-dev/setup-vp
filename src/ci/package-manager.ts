import { parse as parseYaml } from "yaml";
import { isMapping } from "./object.js";
import { supportsScopedEnv } from "./node-manager.js";

export const PACKAGE_MANAGER_NAMES = ["npm", "pnpm", "yarn", "bun"] as const;
type PackageManager = (typeof PACKAGE_MANAGER_NAMES)[number];
export type PackageManagerConfig = boolean | Partial<Record<PackageManager, boolean>>;

export function isPackageManager(name: unknown): name is PackageManager {
  return PACKAGE_MANAGER_NAMES.some((manager) => manager === name);
}

export function parsePackageManager(input: string | undefined): PackageManagerConfig | undefined {
  if (!input?.trim()) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(input);
  } catch (error) {
    throw new Error(`Invalid package-manager input: ${String(error)}`, { cause: error });
  }
  // Azure serializes its empty default through convertToJson.
  if (parsed === "") {
    return undefined;
  }
  if (typeof parsed === "boolean") {
    return parsed;
  }
  if (isMapping(parsed)) {
    for (const [name, enabled] of Object.entries(parsed)) {
      if (!isPackageManager(name) || typeof enabled !== "boolean") {
        throw new Error(
          `Invalid package-manager input: ${name} must be npm, pnpm, yarn, or bun with a boolean value.`,
        );
      }
    }
    return parsed;
  }
  throw new Error(
    "Invalid package-manager input: expected a boolean or a mapping of npm, pnpm, yarn, and bun to booleans.",
  );
}

export function packageManagerArgs(
  config: PackageManagerConfig | undefined,
  versionOutput: string,
): Array<Array<string>> {
  if (config === undefined) {
    return [];
  }
  if (!supportsScopedEnv(versionOutput)) {
    throw new Error("package-manager configuration requires Vite+ 0.3.1 or newer.");
  }

  // Installation enables management by default; only apply requested opt-outs.
  if (typeof config === "boolean") {
    return config ? [] : [["env", "off", "pm"]];
  }
  return PACKAGE_MANAGER_NAMES.flatMap((name) =>
    config[name] === false ? [["env", "off", name]] : [],
  );
}
