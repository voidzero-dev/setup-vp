import { restoreCache, saveCache } from "@actions/cache";
import { addPath, setFailed } from "@actions/core";
import { exec } from "@actions/exec";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { setupSfw } from "./ci/install-sfw.js";
import { runInstall } from "./ci/run-install.js";
import { isWindows } from "./ci/platform.js";
import { commandPath } from "./ci/process.js";
import { findSfwOnPath, setupSfw as setupGitHubSfw } from "./install-sfw.js";
import { runViteInstall } from "./run-install.js";
import type { InstallCommand } from "./ci/types.js";
import type { Inputs } from "./types.js";

vi.mock("@actions/cache", () => ({ restoreCache: vi.fn(), saveCache: vi.fn() }));
vi.mock(import("@actions/core"), async (importOriginal) => ({
  ...(await importOriginal()),
  addPath: vi.fn(),
  setFailed: vi.fn(),
}));
// Keep getExecOutput real: the regression must reach actual process execution.
vi.mock(import("@actions/exec"), async (importOriginal) => ({
  ...(await importOriginal()),
  exec: vi.fn(),
}));

const fixtureScript = '#!/bin/sh\nprintf "%s\\n" "$0" "$@" > "$SETUP_VP_EXECUTION_MARKER"\n';
let fixtureDigest: string | undefined;
vi.mock("./ci/sfw-release-digests.js", () => ({
  getSfwAssetDigest: () => {
    fixtureDigest ??= hash("sha256", isWindows() ? readFileSync(process.execPath) : fixtureScript);
    return fixtureDigest;
  },
}));

const directories: Array<string> = [];

function createFixture(prefix: string) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(root);
  const workspace = path.join(root, "workspace");
  const trustedBin = path.join(root, "trusted bin");
  mkdirSync(workspace);
  mkdirSync(trustedBin);
  return { root, workspace, trustedBin, filename: isWindows() ? "sfw.exe" : "sfw" };
}

function setNodePreload(root: string, source: string): void {
  const hook = path.join(root, "preload.cjs");
  writeFileSync(hook, source);
  vi.stubEnv("NODE_OPTIONS", `--require ${JSON.stringify(hook)}`);
}

function writeExecutable(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  if (isWindows()) {
    copyFileSync(process.execPath, file);
  } else {
    writeFileSync(file, fixtureScript, { mode: 0o755 });
  }
}

const sources = ["existing", "download", "cache"] as const;
type SfwSource = (typeof sources)[number];

async function setupPortableFixture(inputs: Inputs, source: SfwSource): Promise<InstallCommand> {
  const download = vi.fn(async (_url: string, file: string) => writeExecutable(file));
  // A relative cache setting must still produce an absolute executable path.
  const options = { sfwEnabled: true, download, cacheDirectory: "../portable cache" };
  const env = { ...process.env };
  if (source === "cache") {
    await setupSfw(inputs.runInstall, { ...options, env: { ...env } });
  }
  const command = await setupSfw(inputs.runInstall, { ...options, env });
  expect(download).toHaveBeenCalledTimes(source === "existing" ? 0 : 1);
  return command;
}

async function setupGitHubFixture(
  inputs: Inputs,
  source: SfwSource,
  root: string,
  filename: string,
): Promise<InstallCommand> {
  const binary = path.join(root, "sfw-bin", filename);
  if (source === "cache") {
    writeExecutable(binary);
    vi.mocked(restoreCache).mockResolvedValue("cached");
  }
  vi.mocked(exec).mockImplementation(async (_command, args, options) => {
    expect(args?.[1]).toContain(`${isWindows() ? "-OutFile" : "-o"} '${filename}'`);
    writeExecutable(path.join(options!.cwd!, filename));
    return 0;
  });
  const command = await setupGitHubSfw(inputs);
  const downloads = source === "download" ? 1 : 0;
  expect(exec).toHaveBeenCalledTimes(downloads);
  expect(saveCache).toHaveBeenCalledTimes(downloads);
  if (source === "existing") {
    expect(addPath).not.toHaveBeenCalled();
  } else {
    expect(command.executable).not.toBe(binary);
    expect(addPath).toHaveBeenCalledExactlyOnceWith(path.dirname(command.executable));
  }
  return command;
}

function expectSameFile(actual: string, expected: string): void {
  const { dev, ino } = statSync(expected, { bigint: true });
  expect(statSync(actual, { bigint: true })).toMatchObject({ dev, ino });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe.each(["portable", "GitHub Actions"] as const)("%s sfw execution", (adapter) => {
  it.each(sources)(
    "executes the selected %s binary despite workspace binaries and PATH changes",
    async (source) => {
      const { root, workspace, trustedBin, filename } = createFixture("setup-vp-sfw-execute-");
      const installDir = path.join(workspace, "install directory");
      const marker = path.join(root, "executed");
      mkdirSync(installDir);
      vi.stubEnv("SETUP_VP_EXECUTION_MARKER", marker);
      vi.stubEnv("RUNNER_TEMP", root);
      vi.stubEnv("TEMP", root);
      vi.stubEnv("TMPDIR", root);
      vi.stubEnv("SETUP_VP_SFW_CACHE_DIR", undefined);
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);

      if (isWindows()) {
        setNodePreload(
          root,
          `const fs = require('node:fs');
fs.writeFileSync(process.env.SETUP_VP_EXECUTION_MARKER, [process.argv0, ...process.argv.slice(1)].join('\\n') + '\\n');
process.exit(0);`,
        );
      }

      writeExecutable(path.join(workspace, filename));
      writeExecutable(path.join(installDir, filename));
      const existing = path.join(trustedBin, filename);
      if (source === "existing") {
        writeExecutable(existing);
      }

      const inputs: Inputs = {
        version: "latest",
        sfw: true,
        cache: false,
        cacheSave: true,
        workingDirectory: workspace,
        runInstall: [{ cwd: "install directory", args: ["--frozen-lockfile", "", "two words"] }],
      };
      const originalCwd = process.cwd();
      try {
        process.chdir(workspace);
        vi.stubEnv("PATH", [workspace, trustedBin].join(path.delimiter));
        const command =
          adapter === "portable"
            ? await setupPortableFixture(inputs, source)
            : await setupGitHubFixture(inputs, source, root, filename);

        expect(command.sfw).toBe(true);
        expect(path.isAbsolute(command.executable)).toBe(true);
        if (source === "existing") {
          expect(command.executable).toBe(existing);
        }
        // Exercise both an explicit PATH attack and Windows' implicit child-CWD search.
        for (const searchPath of [[workspace, trustedBin].join(path.delimiter), trustedBin]) {
          vi.stubEnv("PATH", searchPath);
          if (adapter === "portable") {
            await runInstall(inputs.runInstall, workspace, command);
          } else {
            await runViteInstall(inputs, command);
          }
          expect(setFailed).not.toHaveBeenCalled();
          const [executed, wrapped, ...args] = readFileSync(marker, "utf8").trimEnd().split("\n");
          expectSameFile(executed, command.executable);
          // Node normalizes the first argument to a path before the Windows preload hook.
          expect(path.basename(wrapped)).toBe("vp");
          expect(args).toEqual(["install", "--frozen-lockfile", "", "two words"]);
        }
      } finally {
        process.chdir(originalCwd);
      }
    },
    30_000,
  );
});

it.skipIf(!isWindows())(
  "rejects a drive-root-relative PATH entry before executing on a different Windows drive",
  async () => {
    const { root, workspace, trustedBin, filename } = createFixture("setup-vp-sfw-drives-");
    const otherDriveRoot = path.join(root, "other-drive");
    mkdirSync(otherDriveRoot);
    const trusted = path.join(trustedBin, filename);
    writeExecutable(trusted);
    const relativeBin = trustedBin.slice(path.parse(trustedBin).root.length - 1);
    writeExecutable(path.join(otherDriveRoot, relativeBin.slice(1), filename));
    const marker = path.join(root, "executed");
    setNodePreload(
      root,
      "require('node:fs').writeFileSync(process.env.SETUP_VP_EXECUTION_MARKER, process.execPath); process.exit(0);",
    );
    vi.stubEnv("SETUP_VP_EXECUTION_MARKER", marker);
    vi.stubEnv("PATH", `${relativeBin};${trustedBin}`);

    // SUBST creates a second drive without needing another physical volume.
    const drive = ["Z:", "Y:", "X:", "W:"].find((candidate) => !existsSync(`${candidate}\\`));
    expect(drive, "a free drive letter is required for the native regression").toBeDefined();
    const subst = path.join(process.env.SystemRoot!, "System32", "subst.exe");
    execFileSync(subst, [drive!, otherDriveRoot]);
    const originalCwd = process.cwd();
    try {
      process.chdir(workspace);
      const installCwd = `${drive}\\project`;
      mkdirSync(installCwd);
      expect(path.parse(installCwd).root).not.toBe(path.parse(workspace).root);
      expect(commandPath("sfw", { PATH: relativeBin })).toBeUndefined();
      const command = await setupSfw([{}], { sfwEnabled: true });
      expect(command).toEqual({ executable: trusted, sfw: true });

      await runInstall([{}], installCwd, command);

      expectSameFile(readFileSync(marker, "utf8"), trusted);
    } finally {
      process.chdir(originalCwd);
      execFileSync(subst, [drive!, "/D"]);
    }
  },
  30_000,
);

it("does not execute planted lookup tools or reuse sfw from the working directory", async () => {
  const { root, workspace, trustedBin, filename } = createFixture("setup-vp-sfw-path-");
  const alias = path.join(root, "workspace-alias");
  const marker = path.join(root, "lookup-executed");
  symlinkSync(workspace, alias, isWindows() ? "junction" : "dir");
  writeFileSync(path.join(workspace, filename), "workspace executable", { mode: 0o755 });
  vi.stubEnv("SETUP_VP_LOOKUP_MARKER", marker);

  if (isWindows()) {
    // A real PE executable makes a regressed execFileSync/spawnSync('where')
    // run the harmless marker hook, even without invoking a shell.
    copyFileSync(process.execPath, path.join(workspace, "where.exe"));
    setNodePreload(
      root,
      "require('node:fs').writeFileSync(process.env.SETUP_VP_LOOKUP_MARKER, 'called'); process.exit(1);",
    );
    writeFileSync(
      path.join(workspace, "where.cmd"),
      '@echo called > "%SETUP_VP_LOOKUP_MARKER%"\r\n@exit /b 1\r\n',
    );
  } else {
    for (const tool of ["which", "sh"]) {
      writeFileSync(
        path.join(workspace, tool),
        '#!/bin/sh\nprintf called > "$SETUP_VP_LOOKUP_MARKER"\nexit 1\n',
        { mode: 0o755 },
      );
    }
  }

  const originalCwd = process.cwd();
  try {
    process.chdir(workspace);
    // Cover implicit CWD, relative entries, absolute CWD, and a symlink/junction alias.
    vi.stubEnv(
      "PATH",
      ["", ".", "../workspace", workspace, alias, trustedBin].join(path.delimiter),
    );
    expect(commandPath("sfw")).toBeUndefined();
    expect(findSfwOnPath()).toBeNull();
    expect(existsSync(marker)).toBe(false);

    const binary = path.join(trustedBin, filename);
    writeFileSync(binary, "trusted executable", { mode: 0o755 });
    expect(commandPath("sfw")).toBe(binary);
    expect(findSfwOnPath()).toBe(binary);
    const download = vi.fn();
    expect(await setupSfw([{}], { sfwEnabled: true, download })).toEqual({
      executable: binary,
      sfw: true,
    });
    expect(download).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  } finally {
    process.chdir(originalCwd);
  }
});
