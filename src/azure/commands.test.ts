import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { escapeLoggingCommandData, logError, logInfo } from "./commands.js";

describe("escapeLoggingCommandData", () => {
  it("escapes characters that could terminate logging commands", () => {
    expect(escapeLoggingCommandData("plain/path")).toBe("plain/path");
    expect(escapeLoggingCommandData(String.raw`C:\Users\dev`)).toBe(String.raw`C:\Users\dev`);
    expect(escapeLoggingCommandData("a%b")).toBe("a%AZP25b");
    expect(escapeLoggingCommandData("a;b")).toBe("a%3Bb");
    expect(escapeLoggingCommandData("a]b")).toBe("a%5Db");
    expect(escapeLoggingCommandData("a\nb")).toBe("a%0Ab");
    expect(escapeLoggingCommandData("a\rb")).toBe("a%0Db");
    expect(escapeLoggingCommandData("a%;\n]b")).toBe("a%AZP25%3B%0A%5Db");
  });
});

describe("Azure logging commands", () => {
  it("renders prependpath and setvariable commands", async () => {
    const { prependPath, setVariable } = await import("./commands.js");
    const stdout: Array<string> = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    };

    try {
      prependPath("/tmp/vp/bin");
      setVariable("SETUP_VP_INSTALLED_VERSION", "0.2.2", { isOutput: true });
      expect(stdout.join("")).toContain("##vso[task.prependpath]/tmp/vp/bin\n");
      expect(stdout.join("")).toContain(
        "##vso[task.setvariable variable=SETUP_VP_INSTALLED_VERSION;isOutput=true]0.2.2\n",
      );
    } finally {
      process.stdout.write = originalWrite;
    }
  });
});

describe("Azure plain diagnostics", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["log", logInfo],
    ["error", logError],
  ] as const)("neutralizes command prefixes in console.%s", (method, log) => {
    const output = vi.spyOn(console, method).mockImplementation(() => {});
    const plainMessage = "Resolved Node.js version '22.23.1' from package.json";

    log(plainMessage);
    log("Inline ##vso[ marker\r\n##[ formatting marker");

    expect(output).toHaveBeenNthCalledWith(1, plainMessage);
    expect(output).toHaveBeenNthCalledWith(2, "Inline # #vso[ marker\r\n# #[ formatting marker");
  });
});
