import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseFlowArray, parseRunInstall, runInstall } from "./run-install.js";
import { runWithOutput } from "../ci/process.js";

const tempDirs: Array<string> = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "setup-vp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitLab run-install parsing", () => {
  it("parses booleans, JSON, and YAML", () => {
    expect(parseRunInstall("false")).toEqual([]);
    expect(parseRunInstall("null")).toEqual([]);
    expect(parseRunInstall("true")).toEqual([{}]);
    expect(parseRunInstall('[{"cwd":"app"},{"args":["--prod"]}]')).toEqual([
      { cwd: "app" },
      { args: ["--prod"] },
    ]);
    expect(parseRunInstall('{"cwd":"app","args":["--frozen-lockfile"]}')).toEqual([
      { cwd: "app", args: ["--frozen-lockfile"] },
    ]);
    expect(parseRunInstall("- cwd: ./app\n  args: ['--frozen-lockfile']\n- cwd: ./lib")).toEqual([
      { cwd: "./app", args: ["--frozen-lockfile"] },
      { cwd: "./lib" },
    ]);
  });

  it("parses block YAML args", () => {
    expect(parseRunInstall("cwd: ./packages/app\nargs:\n  - --frozen-lockfile")).toEqual([
      { cwd: "./packages/app", args: ["--frozen-lockfile"] },
    ]);
    expect(
      parseRunInstall("- cwd: ./app\n  args:\n    - --frozen-lockfile\n    - --prefer-offline"),
    ).toEqual([{ cwd: "./app", args: ["--frozen-lockfile", "--prefer-offline"] }]);
  });

  it("rejects unsupported keys", () => {
    expect(() => parseRunInstall("command: install")).toThrow(
      "unsupported run-install key: command",
    );
    expect(() => parseRunInstall('{"command":"install"}')).toThrow(
      "unsupported run-install key: command",
    );
  });

  it("rejects invalid JSON entry fields", () => {
    expect(() => parseRunInstall('{"cwd":1}')).toThrow("run-install.cwd must be a string");
    expect(() => parseRunInstall('{"args":[1]}')).toThrow(
      "run-install.args must be an array of strings",
    );
  });

  it("parses quoted flow array items", () => {
    expect(parseFlowArray("['--filter', \"@scope/app\"]")).toEqual(["--filter", "@scope/app"]);
  });

  it("rejects malformed flow array items", () => {
    expect(() => parseFlowArray("['--a',, '--b']")).toThrow();
    expect(() => parseRunInstall("args: ['--a',, '--b']")).toThrow();
    expect(() => parseFlowArray("['--a', '--b]")).toThrow();
  });

  it("matches GitHub Actions args validation by allowing empty strings", () => {
    expect(parseRunInstall('{"args":[""]}')).toEqual([{ args: [""] }]);
    expect(parseRunInstall("args: ['']")).toEqual([{ args: [""] }]);
    expect(parseRunInstall("args:\n  - ''")).toEqual([{ args: [""] }]);
  });
});

// Run the recorder through Node so cwd, arguments, and environment reach a real
// child process on every OS. Native command lookup is covered in ci/process.test.ts.
function recorder(directory: string): typeof runWithOutput {
  const script = path.join(directory, "record.cjs");
  const output = path.join(directory, "run.json");
  writeFileSync(
    script,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({
  cwd: fs.realpathSync(process.cwd()),
  command: process.argv[2],
  args: process.argv.slice(3),
  envFile: process.env.SETUP_VP_ENV_FILE,
}));`,
  );
  return (command, args, options) =>
    runWithOutput(process.execPath, [script, command, ...args], options);
}

describe("GitLab run-install execution", () => {
  it("runs install entries with cwd and args", async () => {
    const dir = tempDir();
    const appDir = path.join(dir, "app");
    mkdirSync(appDir);
    await runInstall(
      [{ cwd: "app", args: ["--frozen-lockfile"] }],
      dir,
      { executable: "vp", sfw: false },
      process.env,
      {
        execute: recorder(dir),
      },
    );

    expect(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"))).toEqual({
      cwd: realpathSync(appDir),
      command: "vp",
      args: ["install", "--frozen-lockfile"],
    });
  });

  it("runs install entries through sfw when requested", async () => {
    const dir = tempDir();
    await runInstall([{}], dir, { executable: "/trusted/sfw", sfw: true }, process.env, {
      execute: recorder(dir),
    });

    expect(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"))).toEqual({
      cwd: realpathSync(dir),
      command: "/trusted/sfw",
      args: ["vp", "install"],
    });
  });

  it("does not expose SETUP_VP_ENV_FILE to install subprocesses", async () => {
    const dir = tempDir();
    const env = { ...process.env, SETUP_VP_ENV_FILE: path.join(dir, "setup-vp.env") };
    await runInstall([{}], dir, { executable: "vp", sfw: false }, env, { execute: recorder(dir) });

    expect(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"))).not.toHaveProperty(
      "envFile",
    );
    expect(env.SETUP_VP_ENV_FILE).toBe(path.join(dir, "setup-vp.env"));
  });
});
