import { describe, expect, it } from "vite-plus/test";
import { parseInstalledVpVersion } from "./version.js";

describe("parseInstalledVpVersion", () => {
  it.each([
    ["vp v0.2.2\n", "0.2.2"],
    ["vp v0.2.0-beta.1\n", "0.2.0-beta.1"],
    [
      "vp v0.2.1\n\nLocal vite-plus:\n  vite-plus  Not found\n\nEnvironment:\n  Node.js v24.18.0",
      "0.2.1",
    ],
    ["- Global: v0.1.20\n- Local: v0.1.19", "0.1.20"],
    ["unexpected", "unknown"],
  ])("extracts the global version from %j", (output, expected) => {
    expect(parseInstalledVpVersion(output)).toBe(expected);
  });
});
