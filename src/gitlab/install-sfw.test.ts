import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, get } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { downloadFile, getSfwAssetName, setupSfw } from "./install-sfw.js";
import { commandPath } from "../ci/process.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));
vi.mock("../ci/process.js", () => ({ commandPath: vi.fn() }));

const tempDirs: Array<string> = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "setup-vp-test-"));
  tempDirs.push(dir);
  return dir;
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP server address");
  }
  return `http://127.0.0.1:${address.port}`;
}

afterEach(() => {
  vi.resetAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitLab sfw setup", () => {
  it("maps supported sfw release asset names", () => {
    expect(getSfwAssetName("linux", "x64", false)).toBe("sfw-free-linux-x86_64");
    expect(getSfwAssetName("linux", "x64", true)).toBe("sfw-free-musl-linux-x86_64");
    expect(getSfwAssetName("linux", "arm64", false)).toBe("sfw-free-linux-arm64");
    expect(getSfwAssetName("darwin", "arm64", false)).toBe("sfw-free-macos-arm64");
    expect(getSfwAssetName("win32", "x64", false)).toBe("sfw-free-windows-x86_64.exe");
    expect(getSfwAssetName("win32", "arm64", false)).toBe("sfw-free-windows-arm64.exe");
  });

  it("does not set up sfw when disabled or run-install is disabled", async () => {
    expect(await setupSfw([{}], { SETUP_VP_SFW: "false" })).toEqual({
      executable: "vp",
      sfw: false,
    });
    expect(await setupSfw([], { SETUP_VP_SFW: "true" })).toEqual({ executable: "vp", sfw: false });
  });

  it("uses an existing sfw command from PATH", async () => {
    const executable = path.join(tempDir(), "sfw");
    vi.mocked(commandPath).mockReturnValue(executable);

    expect(await setupSfw([{}], { SETUP_VP_SFW: "true" })).toEqual({ executable, sfw: true });
    expect(commandPath).toHaveBeenCalledWith("sfw", { SETUP_VP_SFW: "true" });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it("uses curl for default downloads", async () => {
    const dir = tempDir();
    const outputPath = path.join(dir, "sfw");
    const curl = path.join(dir, "bin with spaces", "curl");
    vi.mocked(commandPath).mockReturnValue(curl);
    vi.mocked(spawnSync).mockReturnValue({
      pid: 1,
      output: [],
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      status: 0,
      signal: null,
    });

    await downloadFile("https://example.test/sfw", outputPath);

    expect(commandPath).toHaveBeenCalledWith("curl");
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
      curl,
      [
        "-fsSL",
        "--connect-timeout",
        "5",
        "--max-time",
        "60",
        "https://example.test/sfw",
        "-o",
        outputPath,
      ],
      { stdio: "ignore" },
    );
  });

  it("times out stalled downloads", async () => {
    await using server = createServer();
    const base = await listen(server);

    await expect(
      downloadFile(`${base}/sfw`, path.join(tempDir(), "sfw"), 0, 20, get),
    ).rejects.toThrow("download timed out after 20ms");
  });

  it("uses the override client when following redirects", async () => {
    const urls: Array<string | undefined> = [];
    await using server = createServer((request, response) => {
      urls.push(request.url);
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/sfw" });
        response.end();
      } else {
        response.end("sfw");
      }
    });
    const base = await listen(server);
    const output = path.join(tempDir(), "sfw");

    const client = { get };
    const requests = vi.spyOn(client, "get");
    await downloadFile(`${base}/redirect`, output, 0, 1000, client.get);

    expect(requests).toHaveBeenCalledTimes(2);

    expect(urls).toEqual(["/redirect", "/sfw"]);
    expect(readFileSync(output, "utf8")).toBe("sfw");
  });
});
