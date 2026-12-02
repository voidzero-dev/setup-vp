import { execFileSync } from "node:child_process";
import type { ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { z } from "zod/mini";
import { stringField } from "./object.js";

const PayloadManifest = z.object({
  name: z.string(),
  version: z.string(),
  dependencies: z.record(z.string(), z.string()),
});

function readPayloadManifest(path: string) {
  return PayloadManifest.safeParse(JSON.parse(readFileSync(path, "utf8"))).data;
}

export function hasVitePlusDependencies(versionDir: string, version: string): boolean {
  const wrapper = readPayloadManifest(join(versionDir, "package.json"));
  if (
    wrapper?.name !== "vp-global" ||
    wrapper.version !== version ||
    wrapper.dependencies["vite-plus"] !== version
  ) {
    return false;
  }
  const packageFile = realpathSync(join(versionDir, "node_modules", "vite-plus", "package.json"));
  if (!isInside(versionDir, packageFile)) {
    return false;
  }
  const pkg = readPayloadManifest(packageFile);
  if (pkg?.name !== "vite-plus" || pkg.version !== version) {
    return false;
  }
  const packageRequire = createRequire(packageFile);
  if (!statSync(join(dirname(packageFile), "dist", "bin.js")).isFile()) {
    return false;
  }

  // Follow pnpm's dependency links without executing JS or relying on packages
  // exporting package.json. Do not accept dependencies from outside this install.
  return Object.keys(pkg.dependencies).every((name) =>
    packageRequire.resolve.paths(name)?.some((modulesDir) => {
      const dependencyFile = join(modulesDir, name, "package.json");
      return existsSync(dependencyFile) && isInside(versionDir, realpathSync(dependencyFile));
    }),
  );
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function hasVitePlusNativeBinding(
  versionDir: string,
  options: ExecFileSyncOptionsWithStringEncoding,
  previewVersion?: string,
): boolean {
  const loader = realpathSync(
    join(versionDir, "node_modules", "vite-plus", "binding", "index.cjs"),
  );
  if (!isInside(versionDir, loader) || !statSync(loader).isFile()) {
    return false;
  }

  // Let the installed loader select the platform, architecture, and libc.
  // A child process isolates native load failures from the action runtime.
  const script = `
require(process.argv[1]);
process.stdout.write(JSON.stringify(Object.keys(require.cache).filter(file => file.endsWith('.node'))));
`;
  const files: unknown = JSON.parse(
    execFileSync(process.execPath, ["--input-type=commonjs", "--eval", script, loader], {
      ...options,
      // Preview publishing updates package versions, but the generated loader
      // still compares against its original release version. Check the loaded
      // binding's package metadata below instead.
      env: { ...options.env, NAPI_RS_ENFORCE_VERSION_CHECK: previewVersion ? "0" : "1" },
    }),
  );
  // A binding from another installation must not hide a damaged active one.
  if (!Array.isArray(files) || files.length === 0) {
    return false;
  }
  return files.every((file) => {
    if (typeof file !== "string" || !isAbsolute(file)) {
      return false;
    }
    const binding = realpathSync(file);
    if (!isInside(versionDir, binding)) {
      return false;
    }
    return !previewVersion || bindingVersionMatches(versionDir, binding, previewVersion);
  });
}

function bindingVersionMatches(root: string, file: string, version: string): boolean {
  for (let dir = dirname(file); isInside(root, dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const pkg: unknown = JSON.parse(readFileSync(manifest, "utf8"));
      return stringField(pkg, "version") === version;
    }
    if (dir === root) {
      break;
    }
  }
  return false;
}
