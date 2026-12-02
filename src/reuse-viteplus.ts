import { z } from "zod/mini";
import { debug } from "@actions/core";
import { execFileSync } from "node:child_process";
import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pkgPrNewCommitSha } from "./ci/install-script-urls.js";
import { supportsScopedEnv } from "./ci/node-manager.js";
import { isWindows } from "./ci/platform.js";
import { parseInstalledVpVersion } from "./ci/version.js";
import { hasVitePlusDependencies, hasVitePlusNativeBinding } from "./ci/viteplus-payload.js";
import { getVitePlusBinDirs, parseVitePlusDirs, supportsVitePlusDirs } from "./ci/vp-dirs.js";
import type { VitePlusBinDirs, VitePlusDirs } from "./ci/vp-dirs.js";

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LAYOUT_RE = /^layout\t(single-root|split)\r?$/m;
const LINE_BREAK_RE = /\r?\n/;
const COMMON_SHIMS = ["vp", "node", "npm", "npx", "vpx", "vpr"];
const PACKAGE_MANAGER_SHIMS = ["pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx"];
const MANAGER_OVERRIDES = [
  "VP_NODE_MANAGER",
  "VP_PM_MANAGER",
  "VP_NPM_MANAGER",
  "VP_PNPM_MANAGER",
  "VP_YARN_MANAGER",
  "VP_BUN_MANAGER",
];

const ManagedShimMode = z.optional(z.literal("managed"));
const ManagementConfig = z.object({
  shimMode: ManagedShimMode,
  nodeShimMode: ManagedShimMode,
  packageManagerShimModes: z.nullish(z.record(z.string(), ManagedShimMode)),
});

// Only recognize the active, complete installation. Installation, repair, and
// version switching remain the official installer's responsibility.
export function findReusableVitePlus(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): VitePlusBinDirs | undefined {
  if (
    !EXACT_VERSION_RE.test(version) ||
    pkgPrNewCommitSha(version) ||
    !supportsVitePlusDirs(version) ||
    env.VP_PR_VERSION ||
    env.VP_LOCAL_TGZ ||
    env.VP_LOCAL_BINARY ||
    env.VP_SKIP_DEPS_INSTALL ||
    MANAGER_OVERRIDES.some((key) => env[key] && env[key] !== "yes") ||
    !hasValidDirOverrides(env)
  ) {
    return undefined;
  }

  const binaryName = isWindows(platform) ? "vp.exe" : "vp";

  for (const dataDir of candidateDataDirs(env, platform)) {
    const binary = join(dataDir, "current", "bin", binaryName);
    if (!existsSync(binary)) {
      continue;
    }

    try {
      // Native reinstalls can select a version+force.* directory. Validate the
      // active payload's metadata instead of assuming its directory name.
      const versionDir = realpathSync(join(dataDir, "current"));
      if (dirname(versionDir) !== realpathSync(dataDir)) {
        continue;
      }
      if (!hasVitePlusDependencies(versionDir, version)) {
        continue;
      }

      // Query the payload, not a PATH command or a Windows trampoline that
      // could select a different installation through its sidecar file.
      const options: ExecFileSyncOptionsWithStringEncoding = {
        cwd: tmpdir(),
        env,
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      };
      const output = execFileSync(binary, [], { ...options, env: { ...env, VP_DUMP_DIRS: "1" } });
      const dirs = parseVitePlusDirs(output);
      const layout = LAYOUT_RE.exec(output)?.[1];
      if (!dirs || !Object.values(dirs).every(isAbsolute)) {
        continue;
      }
      if (!layout) {
        continue;
      }
      if (realpathSync(dirs.data) !== realpathSync(dataDir)) {
        continue;
      }
      const versionOutput = execFileSync(binary, ["--version"], options);
      if (parseInstalledVpVersion(versionOutput) !== version) {
        continue;
      }
      if (!hasManagedEnvironment(dirs.config, platform)) {
        continue;
      }
      if (!hasValidShims(dirs, binary, platform, layout, versionOutput)) {
        continue;
      }
      if (!hasVitePlusNativeBinding(versionDir, options)) {
        continue;
      }

      return getVitePlusBinDirs(dirs);
    } catch (error) {
      // Missing files, invalid metadata, failed probes, and unsupported layouts
      // must not turn an optional optimization into an installation failure.
      debug(`Cannot reuse Vite+ at ${dataDir}: ${String(error)}`);
    }
  }
  return undefined;
}

function hasValidDirOverrides(env: NodeJS.ProcessEnv): boolean {
  if (env.VP_HOME && !isAbsolute(env.VP_HOME)) {
    return false;
  }
  const overrides = [env.VP_BIN_DIR, env.VP_DATA_DIR, env.VP_CACHE_DIR].filter(
    (dir): dir is string => !!dir,
  );
  return overrides.length === 0 || (overrides.length === 3 && overrides.every(isAbsolute));
}

function candidateDataDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Array<string> {
  if (env.VP_HOME) {
    return [env.VP_HOME];
  }
  const home = (isWindows(platform) ? env.USERPROFILE : env.HOME) || homedir();
  // These are discovery hints only. VP_DUMP_DIRS above decides whether the
  // candidate is the installation selected by the current environment.
  const candidates = [join(home, ".vite-plus"), env.VP_DATA_DIR];
  if (isWindows(platform)) {
    candidates.push(join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "vite-plus", "data"));
  } else {
    const xdgData = env.XDG_DATA_HOME;
    candidates.push(
      join(xdgData && isAbsolute(xdgData) ? xdgData : join(home, ".local", "share"), "vite-plus"),
    );
  }
  return [...new Set(candidates.filter((dir): dir is string => !!dir && isAbsolute(dir)))];
}

function hasManagedEnvironment(configDir: string, platform: NodeJS.Platform): boolean {
  const configFile = join(configDir, "config.json");
  // runMain applies requested opt-outs after installation. Reuse must preserve
  // the installer's enabled defaults, including the scoped modes from 0.3.1.
  if (
    existsSync(configFile) &&
    !ManagementConfig.safeParse(JSON.parse(readFileSync(configFile, "utf8"))).success
  ) {
    return false;
  }
  const envFile = join(configDir, isWindows(platform) ? "env.ps1" : "env");
  return statSync(envFile).isFile();
}

function hasValidShims(
  dirs: VitePlusDirs,
  binary: string,
  platform: NodeJS.Platform,
  layout: string,
  versionOutput: string,
): boolean {
  // 0.3.1 introduced scoped package-manager modes and their own shims,
  // replacing Corepack. Requiring the old shim rejects complete installations.
  const tools = [
    ...COMMON_SHIMS,
    ...(supportsScopedEnv(versionOutput) ? PACKAGE_MANAGER_SHIMS : ["corepack"]),
  ];
  if (isWindows(platform)) {
    const trampoline = readFileSync(join(dirname(binary), "vp-shim.exe"));
    if (!statSync(join(dirs.bin, "vp-use.cmd")).isFile()) {
      return false;
    }
    return tools.every((tool) => {
      const shim = readFileSync(join(dirs.bin, `${tool}.exe`));
      const [header, ...lines] = readFileSync(join(dirs.bin, `${tool}.shim`), "utf8")
        .trim()
        .split(LINE_BREAK_RE);
      const fields = new Map(
        lines.map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
      );
      return (
        shim.equals(trampoline) &&
        header === "vite-plus-shim-v1" &&
        fields.get("layout") === layout &&
        fields.get("data") === dirs.data &&
        fields.get("cache") === dirs.cache
      );
    });
  }
  const payload = realpathSync(binary);
  return tools.every((tool) => {
    const shim = join(dirs.bin, tool);
    accessSync(shim, constants.X_OK);
    return realpathSync(shim) === payload;
  });
}
