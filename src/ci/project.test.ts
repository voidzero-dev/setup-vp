import { describe, expect, it } from "vite-plus/test";
import { isWithin } from "./project.js";

describe("isWithin", () => {
  it.each([
    ["/a/b", true],
    ["/a/b/c/d", true],
    ["/a/b/..foo", true],
    ["/a", false],
    ["/a/x", false],
  ] as const)("checks whether %s is within /a/b", (child, expected) => {
    expect(isWithin(child, "/a/b")).toBe(expected);
  });
});
