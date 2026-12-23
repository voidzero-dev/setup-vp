import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installVitePlus } from "../ci/install-viteplus.js";
import { getCommandOutput, run } from "../ci/process.js";
import { runFinalize, runPrepare } from "./index.js";

vi.mock("../ci/process.js", () => ({
  commandPath: vi.fn(),
  getCommandOutput: vi.fn(),
  run: vi.fn(),
  runWithOutput: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));
vi.mock("../ci/install-viteplus.js", () => ({ installVitePlus: vi.fn(async () => {}) }));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

interface Job {
  root: string;
  temp: string;
  store: string;
  bashEnv: string;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  cacheRoot: string;
  npmSnapshot: string;
}

function fixture(extraEnv: NodeJS.ProcessEnv = {}): Job {
  const jobDir = realpathSync(mkdtempSync(path.join(tmpdir(), "setup-vp-circleci-")));
  onTestFinished(() => rmSync(jobDir, { recursive: true, force: true }));
  const root = path.join(jobDir, "project");
  const temp = path.join(jobDir, "tmp");
  mkdirSync(root);
  mkdirSync(temp);
  const stateDir = path.join(temp, "setup-vp-circleci");
  const cacheRoot = path.join(stateDir, "snapshot");
  const npmSnapshot = path.join(cacheRoot, process.platform, process.arch, "npm");
  const store = path.join(root, "store");
  const bashEnv = path.join(root, "bash.env");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture" }));
  vi.mocked(getCommandOutput).mockImplementation((_command, args) => {
    if (args[0] === "env") {
      return JSON.stringify({ node: { version: "24.11.1", source: "session" } });
    }
    return args[0] === "pm" ? store : "vp v0.3.1";
  });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    BASH_ENV: bashEnv,
    SETUP_VP_CIRCLECI_TEMP: temp,
    SETUP_VP_VERSION: "0.3.1",
    SETUP_VP_RUN_INSTALL: "false",
    ...extraEnv,
  };
  return { root, temp, store, bashEnv, env, stateDir, cacheRoot, npmSnapshot };
}

const npmLockfile = "{}";
const npmLockHash = createHash("sha256").update(npmLockfile).digest("hex");

function cachedNpmJob(extraEnv: NodeJS.ProcessEnv = {}): Job {
  const job = fixture({ SETUP_VP_CACHE: "true", ...extraEnv });
  writeFileSync(path.join(job.root, "package-lock.json"), npmLockfile);
  return job;
}

function seedNpmSnapshot(directory: string, lockHash: string): void {
  mkdirSync(path.join(directory, "packages"), { recursive: true });
  writeFileSync(path.join(directory, "packages", "restored"), "from cache");
  writeFileSync(path.join(directory, "lock-hash"), lockHash);
}

// Read the exports the same way CircleCI does: Bash sources the file.
function sourceBashEnv(file: string, names: Array<string>): Array<string> {
  const script = `. "$1"; shift; for name; do printf '%s\\0' "\${!name-<unset>}"; done`;
  const result = spawnSync("bash", ["-c", script, "bash", file, ...names], {
    encoding: "utf8",
    // Do not inherit the host environment: a host NODE_AUTH_TOKEN would hide the exports.
    env: { HOME: path.dirname(file), PATH: process.env.PATH },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split("\0").slice(0, -1);
}

describe("CircleCI prepare", () => {
  it.each(["", "pnpm-lock.yaml"])(
    "resolves a symlinked version-file with cache-dependency-path '%s'",
    async (lockfile) => {
      const { root, temp, env } = fixture({
        SETUP_VP_VERSION: "",
        SETUP_VP_CACHE_DEPENDENCY_PATH: lockfile,
      });
      const web = path.join(root, "web");
      mkdirSync(web);
      writeFileSync(path.join(web, "package.json"), '{"dependencies":{"vite-plus":"^0.2.0"}}');
      writeFileSync(
        path.join(root, "pnpm-lock.yaml"),
        [
          "importers:",
          "  .: {dependencies: {vite-plus: 1.0.2}}",
          "  web: {dependencies: {vite-plus: 0.2.5}}",
          "",
        ].join("\n"),
      );

      const alias = path.join(temp, "checkout");
      symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
      env.SETUP_VP_VERSION_FILE = path.join(alias, "web", "package.json");
      await runPrepare(env, root);

      expect(installVitePlus).toHaveBeenCalledWith("0.2.5", expect.any(Object));
    },
  );

  it("requires BASH_ENV before it installs Vite+", async () => {
    const { root, env } = fixture({ BASH_ENV: "" });
    await expect(runPrepare(env, root)).rejects.toThrow("BASH_ENV is not set");
    expect(installVitePlus).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "exports hostile values to BASH_ENV as literal data",
    async () => {
      const { root, bashEnv, env } = fixture();
      const hostile = `/opt/it's a "bin":$(touch ${root}/pwned)\`id\`\n$HOME`;
      vi.mocked(installVitePlus).mockImplementationOnce(async (_version, options) => {
        options?.exportPath?.(hostile);
        return undefined;
      });

      await runPrepare(env, root);

      const [exportedPath, node, version] = sourceBashEnv(bashEnv, [
        "PATH",
        "SETUP_VP_BOOTSTRAP_NODE",
        "SETUP_VP_RESOLVED_VERSION",
      ]);
      expect(exportedPath).toBe(hostile);
      expect(node).toBe(process.execPath);
      expect(version).toBe("0.3.1");
      expect(existsSync(path.join(root, "pwned"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "adds only the new PATH directories, so that a nested script keeps its PATH",
    async () => {
      const { root, bashEnv, env } = fixture();
      const bin = `/opt/it's a $(touch ${root}/pwned) bin`;
      const fallback = "/opt/fallback bin";
      vi.mocked(installVitePlus).mockImplementationOnce(async (_version, options) => {
        options?.exportPath?.(`${bin}:${env.PATH}:${fallback}`);
        return undefined;
      });

      await runPrepare(env, root);

      // Bash sources $BASH_ENV again in each nested script. Source it two times with a
      // directory that the caller added after the step started.
      // --norc: Bash reads ~/.bashrc when stdin is a socket, as with spawnSync on macOS.
      const script = `. "$1"; . "$1"; printf '%s' "$PATH"`;
      const result = spawnSync("bash", ["--norc", "-c", script, "bash", bashEnv], {
        encoding: "utf8",
        env: { HOME: root, PATH: `/caller/bin:${env.PATH}` },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${bin}:/caller/bin:${env.PATH}:${fallback}`);
      expect(existsSync(path.join(root, "pwned"))).toBe(false);
    },
  );

  it("selects the resolved Node.js version after installation", async () => {
    const { root, env } = fixture({ SETUP_VP_NODE_VERSION: "22.15.0" });
    await runPrepare(env, root);
    expect(run).toHaveBeenCalledWith("vp", ["env", "use", "22.15.0"], { cwd: root });
  });

  it("writes no cache files when the cache is off", async () => {
    const { root, stateDir, env } = fixture();
    await runPrepare(env, root);
    expect(existsSync(stateDir)).toBe(false);
    expect(existsSync(path.join(root, ".setup-vp"))).toBe(false);
    expect(existsSync(path.join(root, ".setup-vp-cache"))).toBe(false);
  });

  // CircleCI renders `cache: true` as "1" in the step environment.
  it.each(["true", "1"])("writes cache keys when the cache value is %j", async (cache) => {
    const { root, stateDir, cacheRoot, env } = fixture({ SETUP_VP_CACHE: cache });
    writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    await runPrepare(env, root);

    expect(readFileSync(path.join(stateDir, "cache-scope"), "utf8")).toBe(
      `${process.platform}-${process.arch}-pnpm\n`,
    );
    expect(readFileSync(path.join(stateDir, "cache-key"), "utf8")).toBe(
      `${createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex")}\n`,
    );
    expect(existsSync(cacheRoot)).toBe(true);
  });

  it("writes disabled cache keys when the project has no lock file", async () => {
    const { root, stateDir, cacheRoot, env } = fixture({ SETUP_VP_CACHE: "true" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await runPrepare(env, root);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no supported lock file"));
    expect(readFileSync(path.join(stateDir, "cache-scope"), "utf8")).toBe("disabled\n");
    expect(readFileSync(path.join(stateDir, "cache-key"), "utf8")).toBe("disabled\n");
    // save_cache still runs, so its path must exist.
    expect(existsSync(cacheRoot)).toBe(true);
  });

  it("starts with a fresh snapshot without changing files in the checkout", async () => {
    const { root, env, cacheRoot } = cachedNpmJob();
    const file = path.join(root, ".setup-vp", "cache-state.json");
    mkdirSync(path.dirname(file));
    writeFileSync(file, "project data");
    mkdirSync(cacheRoot, { recursive: true });
    const stale = path.join(cacheRoot, "stale");
    writeFileSync(stale, "old package");

    await runPrepare(env, root);

    expect(readFileSync(file, "utf8")).toBe("project data");
    expect(existsSync(stale)).toBe(false);
  });
});

describe("CircleCI finalize", () => {
  it.skipIf(process.platform === "win32")(
    "exports the outputs and no real registry token",
    async () => {
      const { root, bashEnv, env } = fixture({
        SETUP_VP_REGISTRY_URL: "https://npm.example.com",
        NODE_AUTH_TOKEN: "real-secret-token",
      });
      vi.spyOn(console, "log").mockImplementation(() => {});

      await runFinalize(env, root);

      expect(readFileSync(bashEnv, "utf8")).not.toContain("real-secret-token");
      const [version, node, cacheHit, token, userConfig] = sourceBashEnv(bashEnv, [
        "SETUP_VP_INSTALLED_VERSION",
        "SETUP_VP_INSTALLED_NODE_VERSION",
        "SETUP_VP_CACHE_HIT",
        "NODE_AUTH_TOKEN",
        "NPM_CONFIG_USERCONFIG",
      ]);
      expect(version).toBe("0.3.1");
      expect(node).toBe("24.11.1");
      expect(cacheHit).toBe("false");
      expect(token).toBe("<unset>");
      expect(readFileSync(userConfig, "utf8")).toContain(
        "//npm.example.com/:_authToken=${NODE_AUTH_TOKEN}",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "exports the placeholder token when no token is set",
    async () => {
      const { root, bashEnv, env } = fixture({ SETUP_VP_REGISTRY_URL: "https://npm.example.com" });
      vi.spyOn(console, "log").mockImplementation(() => {});
      await runFinalize(env, root);
      expect(sourceBashEnv(bashEnv, ["NODE_AUTH_TOKEN"])).toEqual(["XXXXX-XXXXX-XXXXX-XXXXX"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a token that a later command sets in place of the placeholder",
    async () => {
      const { root, bashEnv, env } = fixture({ SETUP_VP_REGISTRY_URL: "https://npm.example.com" });
      vi.spyOn(console, "log").mockImplementation(() => {});
      await runFinalize(env, root);

      // Bash sources $BASH_ENV again in a nested script that a command starts with a real token.
      const result = spawnSync(
        "bash",
        ["--norc", "-c", `. "$1"; printf '%s' "$NODE_AUTH_TOKEN"`, "bash", bashEnv],
        { encoding: "utf8", env: { HOME: root, PATH: env.PATH, NODE_AUTH_TOKEN: "real-token" } },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("real-token");
    },
  );

  it("restores the snapshot and reports the hit", async () => {
    const job = cachedNpmJob();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runPrepare(job.env, job.root);
    seedNpmSnapshot(job.npmSnapshot, npmLockHash);

    await runFinalize(job.env, job.root);

    expect(readFileSync(path.join(job.store, "restored"), "utf8")).toBe("from cache");
    expect(readFileSync(job.bashEnv, "utf8")).toContain("export SETUP_VP_CACHE_HIT='true'\n");
    expect(job.env.SETUP_VP_SFW_CACHE_DIR).toBe(path.join(job.cacheRoot, "sfw"));
  });

  it("reuses sfw across jobs when the temporary root is a symlink", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const download = vi.fn(async (_url: string, file: string) => writeFileSync(file, "binary"));
    const digests = await import("../ci/sfw-release-digests.js");
    vi.spyOn(digests, "getSfwAssetDigest").mockReturnValue(
      createHash("sha256").update("binary").digest("hex"),
    );
    const sfw = await import("../ci/install-sfw.js");
    const { setupSfw } = sfw;
    const macOS = { platform: "darwin", arch: "arm64", download } as const;
    const setup = vi.spyOn(sfw, "setupSfw");

    async function runJob(savedSnapshot?: string): Promise<Job> {
      const job = cachedNpmJob({ SETUP_VP_RUN_INSTALL: "true", SETUP_VP_SFW: "true" });
      // On macOS, /tmp points to /private/tmp.
      const link = path.join(path.dirname(job.temp), "linked-tmp");
      symlinkSync(job.temp, link, process.platform === "win32" ? "junction" : "dir");
      job.env.SETUP_VP_CIRCLECI_TEMP = link;
      mkdirSync(job.store);
      setup.mockImplementationOnce((entries, options) =>
        setupSfw(entries, { ...options, ...macOS, tempDirectory: job.temp }),
      );

      await runPrepare(job.env, job.root);
      if (savedSnapshot) {
        cpSync(savedSnapshot, job.cacheRoot, { recursive: true });
      }
      await runFinalize(job.env, job.root);
      return job;
    }

    const first = await runJob();
    const second = await runJob(first.cacheRoot);
    expect(readFileSync(second.bashEnv, "utf8")).toContain("export SETUP_VP_CACHE_HIT='true'");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("using verified cached sfw"));
    expect(download).toHaveBeenCalledOnce();
  });

  it("saves the store after an install", async () => {
    const { root, store, env, npmSnapshot } = cachedNpmJob({ SETUP_VP_RUN_INSTALL: "true" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runPrepare(env, root);
    mkdirSync(store);
    writeFileSync(path.join(store, "installed"), "new package");

    await runFinalize(env, root);

    expect(existsSync(path.join(root, ".setup-vp"))).toBe(false);
    expect(existsSync(path.join(root, ".setup-vp-cache"))).toBe(false);
    expect(readFileSync(path.join(npmSnapshot, "packages/installed"), "utf8")).toBe("new package");
    expect(readFileSync(path.join(npmSnapshot, "lock-hash"), "utf8")).toBe(npmLockHash);
  });

  // CircleCI never replaces a saved key, and the user's install runs after save_cache.
  it.each(["false", "False", "null", "[]"])(
    "restores without a save when run-install is %j",
    async (runInstall) => {
      const job = cachedNpmJob({ SETUP_VP_RUN_INSTALL: runInstall });
      vi.spyOn(console, "log").mockImplementation(() => {});
      await runPrepare(job.env, job.root);
      // restore_cache found a cache for another lock file through the key prefix.
      seedNpmSnapshot(job.npmSnapshot, "hash of the old lock file");

      await runFinalize(job.env, job.root);

      expect(readFileSync(path.join(job.store, "restored"), "utf8")).toBe("from cache");
      expect(readFileSync(job.bashEnv, "utf8")).toContain("export SETUP_VP_CACHE_HIT='false'\n");
      // save_cache skips a path that does not exist.
      expect(existsSync(job.cacheRoot)).toBe(false);
    },
  );

  it.each(["false", "0", ""])("does not save the snapshot when cache-save is %j", async (save) => {
    const { root, store, env, cacheRoot } = cachedNpmJob({
      SETUP_VP_CACHE: "1",
      SETUP_VP_CACHE_SAVE: save,
      SETUP_VP_RUN_INSTALL: "true",
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runPrepare(env, root);
    mkdirSync(store);
    writeFileSync(path.join(store, "installed"), "new package");

    await runFinalize(env, root);

    expect(existsSync(path.join(cacheRoot, process.platform))).toBe(false);
  });

  it("rejects invalid cache state", async () => {
    const { root, stateDir, env } = fixture({ SETUP_VP_CACHE: "true" });
    mkdirSync(stateDir);
    writeFileSync(path.join(stateDir, "cache-state.json"), JSON.stringify({ ready: "yes" }));
    await expect(runFinalize(env, root)).rejects.toThrow("Invalid CircleCI cache state");
  });

  it("fails when vp is not available after setup", async () => {
    const { root, env } = fixture();
    vi.mocked(getCommandOutput).mockReturnValue(undefined);
    await expect(runFinalize(env, root)).rejects.toThrow("Failed to verify Vite+ installation");
  });
});
