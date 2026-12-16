import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { info, warning } from "@actions/core";
import { getExecOutput } from "@actions/exec";
import { hashFiles } from "@actions/glob";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreCache } from "./cache-restore.js";
import type { Inputs } from "./types.js";

vi.mock("@actions/cache", () => ({ restoreCache: vi.fn() }));
vi.mock("@actions/glob", () => ({ hashFiles: vi.fn() }));
vi.mock("@actions/core", () => ({
  debug: vi.fn(),
  info: vi.fn(),
  saveState: vi.fn(),
  setOutput: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("@actions/exec", () => ({ getExecOutput: vi.fn() }));

const AUTO_DETECTED = "Auto-detected lock file: pnpm-lock.yaml";

let root: string;
let lockFile: string;
const inputs: Inputs = {
  version: "latest",
  runInstall: [],
  sfw: false,
  cache: true,
  cacheSave: true,
};

function infoMessages(): Array<string> {
  return vi.mocked(info).mock.calls.map(([message]) => message);
}

beforeEach(() => {
  vi.resetAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "setup-vp-restore-test-")));
  lockFile = join(root, "pnpm-lock.yaml");
  writeFileSync(lockFile, "lockfileVersion: '9.0'\n");
  vi.stubEnv("GITHUB_WORKSPACE", root);
  vi.mocked(getExecOutput).mockResolvedValue({
    exitCode: 0,
    stdout: join(root, "store"),
    stderr: "",
  });
  vi.mocked(hashFiles).mockResolvedValue("hash");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("restoreCache lock file log", () => {
  it("logs the lock file that it detects without cache-dependency-path", async () => {
    await restoreCache(inputs);

    // The detection is in src/ci/cache.ts and does not log, so restoreCache writes this line.
    expect(infoMessages().slice(0, 2)).toEqual([AUTO_DETECTED, `Using lock file: ${lockFile}`]);
  });

  it("does not log a detection for an explicit cache-dependency-path", async () => {
    await restoreCache({ ...inputs, cacheDependencyPath: "pnpm-lock.yaml" });

    expect(infoMessages()).not.toContain(AUTO_DETECTED);
    expect(infoMessages()).toContain(`Using lock file: ${lockFile}`);
  });

  it("does not log a detection when the project has no lock file", async () => {
    rmSync(lockFile);

    await restoreCache(inputs);

    expect(infoMessages()).toEqual([]);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      `No lock file found in project directory: ${root}. Skipping cache restore.`,
    );
  });
});
