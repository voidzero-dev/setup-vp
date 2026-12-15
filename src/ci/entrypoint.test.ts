import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { matchesEntrypoint } from "./entrypoint.js";

describe("matchesEntrypoint", () => {
  it("matches the same file", () => {
    const file = path.resolve("index.mjs");
    expect(matchesEntrypoint(file, pathToFileURL(file).href)).toBe(true);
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
