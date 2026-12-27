import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalize } from "verkit";
import { z } from "zod/mini";
import { readFileIfExists } from "./fs.js";
import { hasField, stringField } from "./object.js";
import { isPackageManager, PACKAGE_MANAGER_NAMES } from "./package-manager.js";
import type { ToolchainCachePlan } from "./toolchain-cache.js";

const PACKAGE_MANAGERS = {
  npm: { binaries: ["npm", "npx"], script: "npm-cli.js" },
  pnpm: { binaries: ["pnpm", "pnpx"], script: "pnpm.cjs" },
  yarn: { binaries: ["yarn", "yarnpkg"], script: "yarn.js" },
  bun: { binaries: ["bun", "bunx"], script: undefined },
} as const;
// Vite+ 1.11.1+ separates installations by registry (r-) or integrity pin (p-).
const INSTALL_KEY_RE = /^[rp]-[0-9a-f]{32}$/;
export const PackageManagerCachePlanSchema = z.object({
  key: z.string(),
  name: z.enum(PACKAGE_MANAGER_NAMES),
  version: z.string(),
  path: z.string(),
  node: z.string(),
});

export type PackageManagerCachePlan = z.infer<typeof PackageManagerCachePlanSchema>;

// Hash configuration without putting registry credentials in cache keys or archives.
function configurationHash(projectDir: string, env: NodeJS.ProcessEnv): string {
  const paths = new Set<string>();
  for (let dir = projectDir; ; dir = dirname(dir)) {
    paths.add(join(dir, ".npmrc"));
    if (dirname(dir) === dir) {
      break;
    }
  }
  paths.add(env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || join(homedir(), ".npmrc"));
  const hash = createHash("sha256");
  hash.update(env.NPM_CONFIG_REGISTRY || env.npm_config_registry || "");
  for (const path of paths) {
    hash.update(JSON.stringify(readFileIfExists(path) ?? ""));
  }
  return hash.digest("hex").slice(0, 24);
}

export function createPackageManagerCachePlan(
  toolchain: ToolchainCachePlan,
  output: string,
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): PackageManagerCachePlan | undefined {
  const current: unknown = JSON.parse(output);
  const manager = hasField(current, "package_manager") ? current.package_manager : undefined;
  const name = stringField(manager, "name");
  const version = stringField(manager, "version");
  if (
    stringField(manager, "mode") !== "managed" ||
    !isPackageManager(name) ||
    version === undefined ||
    normalize(version) !== version
  ) {
    return;
  }
  const bin = stringField(manager, "bin_paths", name);
  if (typeof bin !== "string" || !isAbsolute(bin)) {
    return;
  }
  const versions = join(toolchain.data, "package_manager", name);
  const installKey = basename(resolve(bin, "../../.."));
  const path = INSTALL_KEY_RE.test(installKey)
    ? join(versions, ".cache-v1", version, installKey)
    : join(versions, version);
  const expected = join(path, name, "bin", name);
  // Vite+ reports .cmd until a native Windows manager is installed. Accept both
  // forms, but never cache system managers, bundled npm, or an unknown layout.
  const candidates = platform === "win32" ? [`${expected}.cmd`, `${expected}.exe`] : [expected];
  if (!candidates.some((candidate) => resolve(candidate) === resolve(bin))) {
    return;
  }
  return {
    key: `${toolchain.key}-pm-${name}-${version}-${configurationHash(projectDir, env)}`,
    name,
    version,
    path,
    node: join(toolchain.runtime, platform === "win32" ? "node.exe" : "bin/node"),
  };
}

function containedFile(root: string, file: string): boolean {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return false;
  }
  const location = relative(root, realpathSync(file));
  return location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location);
}

function packageManagerCommand(
  plan: PackageManagerCachePlan,
  root: string,
  platform: NodeJS.Platform,
): [string, Array<string>] | undefined {
  const bin = join(plan.path, plan.name, "bin");
  const windows = platform === "win32";
  const { binaries, script } = PACKAGE_MANAGERS[plan.name];
  for (const name of binaries) {
    const candidates = windows ? [`${name}.exe`, `${name}.cmd`] : [name];
    if (!candidates.some((file) => containedFile(root, join(bin, file)))) {
      return;
    }
  }
  const native = join(bin, `${plan.name}.native${windows ? ".exe" : ""}`);
  if (containedFile(root, native)) {
    return [native, ["--version"]];
  }
  if (!script) {
    return;
  }
  const entry = join(bin, script);
  if (containedFile(root, entry)) {
    return [plan.node, [entry, "--version"]];
  }
  return;
}

export function validatePackageManager(
  plan: PackageManagerCachePlan,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!lstatSync(plan.path, { throwIfNoEntry: false })?.isDirectory()) {
    return false;
  }
  const command = packageManagerCommand(plan, realpathSync(plan.path), platform);
  if (!command) {
    return false;
  }
  const [executable, args] = command;
  // Probe the actual cached executable or JS entry point, never a global shim
  // that could download a replacement and turn a corrupt archive into a hit.
  const output = execFileSync(executable, args, {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return output.trim() === plan.version;
}
