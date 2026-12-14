import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";
import { matchesEntrypoint, runPhase } from "./entrypoint.js";

describe("matchesEntrypoint", () => {
  it("matches the same file", () => {
    const file = path.resolve("index.mjs");
    expect(matchesEntrypoint(file, pathToFileURL(file).href)).toBe(true);
  });

  it("matches a relative path against the resolved module URL", () => {
    const file = path.resolve("src", "index.mjs");
    expect(matchesEntrypoint(path.join("src", "index.mjs"), pathToFileURL(file).href)).toBe(true);
  });

  it("matches a path through a symlinked directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "setup-vp-entrypoint-"));
    mkdirSync(path.join(root, "real"));
    const file = path.join(root, "real", "index.mjs");
    writeFileSync(file, "");
    symlinkSync(path.join(root, "real"), path.join(root, "link"), "dir");

    try {
      expect(
        matchesEntrypoint(path.join(root, "link", "index.mjs"), pathToFileURL(file).href),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not match another file or a missing argument", () => {
    const file = path.resolve("index.mjs");
    expect(matchesEntrypoint(path.resolve("other.mjs"), pathToFileURL(file).href)).toBe(false);
    expect(matchesEntrypoint(undefined, pathToFileURL(file).href)).toBe(false);
  });
});

describe("runPhase", () => {
  it("runs only the named phase", async () => {
    const prepare = vi.fn(async () => {});
    const finalize = vi.fn(async () => {});
    await runPhase("finalize", { prepare, finalize });
    expect(prepare).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledOnce();
  });

  it("passes the error of a phase to the caller", async () => {
    const phases = {
      prepare: async () => {
        throw new Error("boom");
      },
    };
    await expect(runPhase("prepare", phases)).rejects.toThrow("boom");
  });

  it.each([
    [undefined, 'setup-vp: missing phase argument; expected "prepare" or "finalize"'],
    ["save", 'setup-vp: invalid phase "save"; expected "prepare" or "finalize"'],
    // An inherited property name is not a phase.
    ["toString", 'setup-vp: invalid phase "toString"; expected "prepare" or "finalize"'],
  ])("exits for the phase %s", async (phase, message) => {
    const errors: Array<string> = [];
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const prepare = vi.fn(async () => {});
    try {
      await expect(
        runPhase(phase, { prepare, finalize: prepare }, (line) => errors.push(line)),
      ).rejects.toThrow("exit 1");
    } finally {
      exit.mockRestore();
    }
    expect(errors).toEqual([message]);
    expect(prepare).not.toHaveBeenCalled();
  });
});
