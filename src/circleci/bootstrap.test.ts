import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const bootstrapPath = fileURLToPath(new URL("../../circleci/bootstrap.sh", import.meta.url));

function runBootstrap(code: number, extraEnv: NodeJS.ProcessEnv = {}) {
  const fixture = mkdtempSync(join(tmpdir(), "setup-vp-circleci-bootstrap-"));
  const bin = join(fixture, "image bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
case "$6" in
  */test-ref/dist/circleci/index.mjs) cp "$SETUP_VP_TEST_DIR/runtime.mjs" "$8" ;;
  *) exit 90 ;;
esac
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  writeFileSync(
    join(fixture, "runtime.mjs"),
    `console.log("runtime started:", process.execPath, process.argv[2]); process.exit(${code});`,
  );
  try {
    const result = spawnSync("bash", [bootstrapPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: fixture,
        BASH_ENV: join(fixture, "bash.env"),
        SETUP_VP_TEST_DIR: fixture,
        SETUP_VP_SETUP_REF: "test-ref",
        ...extraEnv,
      },
    });
    const runtimeDirs = readdirSync(fixture).filter((name) =>
      name.startsWith("setup-vp-circleci-runtime."),
    );
    return { result, runtimeDirs };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe("CircleCI bootstrap", () => {
  it("has valid Bash syntax", () => {
    const result = spawnSync("bash", ["-n", bootstrapPath], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });

  it.skipIf(process.platform === "win32").each([0, 23])(
    "runs the prepare phase with the image Node and preserves exit code %i",
    (code) => {
      const { result, runtimeDirs } = runBootstrap(code);
      expect(result.status, result.stderr).toBe(code);
      expect(result.stdout).toContain(`runtime started: ${process.execPath} prepare`);
      // The finalize step runs the same file, so the bootstrap must keep it.
      expect(runtimeDirs).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")("requires BASH_ENV before any download", () => {
    const { result, runtimeDirs } = runBootstrap(0, { BASH_ENV: "" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BASH_ENV is not set");
    expect(runtimeDirs).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects an unsafe setup-ref", () => {
    const { result, runtimeDirs } = runBootstrap(0, { SETUP_VP_SETUP_REF: "../main" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid setup-ref");
    expect(runtimeDirs).toEqual([]);
  });
});
