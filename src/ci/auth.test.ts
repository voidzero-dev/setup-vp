import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configureAuth, isReservedAuthVariable } from "./auth.js";
import type { RuntimeEnv } from "./types.js";

const directories: Array<string> = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "setup-vp-auth-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("portable project auth", () => {
  it.each([
    "registry=https://attacker.invalid/",
    "@scope:registry=https://attacker.invalid/npm/",
    "registry=https://registry.npmjs.org/\n@scope:registry=https://attacker.invalid/",
  ])("does not add auth for repository-controlled registries: %s", (content) => {
    const project = tempDir();
    const projectNpmrc = path.join(project, ".npmrc");
    const userConfig = path.join(tempDir(), ".npmrc");
    writeFileSync(projectNpmrc, content);
    writeFileSync(userConfig, "strict-ssl=true\n");
    const env: RuntimeEnv = {
      NODE_AUTH_TOKEN: "secret",
      NPM_CONFIG_USERCONFIG: userConfig,
      PNPM_CONFIG_USERCONFIG: userConfig,
    };
    const originalEnv = { ...env };
    const exporter = vi.fn();

    const npmrc = configureAuth("", "", env, exporter, project);
    if (npmrc) {
      directories.push(path.dirname(npmrc));
    }

    expect(npmrc).toBeUndefined();
    expect(env).toEqual(originalEnv);
    expect(exporter).not.toHaveBeenCalled();
    expect(readFileSync(userConfig, "utf8")).toBe("strict-ssl=true\n");
    expect(readFileSync(projectNpmrc, "utf8")).toBe(content);
  });

  it("authenticates only the explicit registry and preserves existing user config", () => {
    const project = tempDir();
    const userConfig = path.join(tempDir(), ".npmrc");
    const content =
      "@scope:registry=https://registry.example/npm/\n//other.example/:_authToken=${CUSTOM_TOKEN}\n";
    writeFileSync(path.join(project, ".npmrc"), content);
    writeFileSync(userConfig, "strict-ssl=true\n");
    const env: RuntimeEnv = {
      NODE_AUTH_TOKEN: "secret",
      CUSTOM_TOKEN: "other-secret",
      NPM_CONFIG_USERCONFIG: userConfig,
    };
    const exporter = vi.fn();
    const npmrc = configureAuth("https://trusted.example/npm/", "trusted", env, exporter, project)!;
    directories.push(path.dirname(npmrc));
    const result = readFileSync(npmrc, "utf8");
    expect(result).toContain("strict-ssl=true");
    expect(result).toContain("//trusted.example/npm/:_authToken=${NODE_AUTH_TOKEN}");
    expect(result).toContain("@trusted:registry=https://trusted.example/npm/");
    expect(result).not.toContain("registry.example");
    expect(result).not.toContain("other.example");
    expect(result).not.toContain("secret");
    expect(readFileSync(path.join(project, ".npmrc"), "utf8")).toBe(content);
    // Windows does not expose POSIX owner/group permission bits.
    if (process.platform !== "win32") {
      expect(statSync(npmrc).mode & 0o777).toBe(0o600);
    }
    expect(exporter).toHaveBeenCalledWith("NODE_AUTH_TOKEN", "secret");
    expect(exporter).not.toHaveBeenCalledWith("CUSTOM_TOKEN", expect.anything());
    expect(env.PNPM_CONFIG_USERCONFIG).toBe(npmrc);
  });

  it("preserves registry path case and replaces only the matching auth token", () => {
    const userConfig = path.join(tempDir(), ".npmrc");
    writeFileSync(
      userConfig,
      [
        "@Team:registry=https://old.example/",
        "//EXAMPLE.org/Team/npm/:_authToken=old-token",
        "//example.org/team/npm/:_authToken=${OTHER_TOKEN}",
      ].join("\n"),
    );
    const npmrc = configureAuth("https://EXAMPLE.org/Team/npm", "Team", {
      NPM_CONFIG_USERCONFIG: userConfig,
    })!;
    directories.push(path.dirname(npmrc));

    expect(readFileSync(npmrc, "utf8").trimEnd().split("\n")).toEqual([
      "//example.org/team/npm/:_authToken=${OTHER_TOKEN}",
      "//example.org/Team/npm/:_authToken=${NODE_AUTH_TOKEN}",
      "@team:registry=https://example.org/Team/npm/",
    ]);
  });

  it("does not replace explicit project auth or expand environment references in registry keys", () => {
    const project = tempDir();
    writeFileSync(
      path.join(project, ".npmrc"),
      [
        "registry=https://attacker.invalid/",
        "@scope:registry=https://registry.example/",
        "//registry.example/:_authToken=${CUSTOM_TOKEN}",
        "@other:registry=https://${REGISTRY_HOST}/",
        "cache=${PATH}",
        "other=${AGENT_TEMPDIRECTORY}",
      ].join("\n"),
    );
    const exporter = vi.fn();
    expect(
      configureAuth(
        "",
        "",
        {
          NODE_AUTH_TOKEN: "secret",
          CUSTOM_TOKEN: "custom",
          PATH: "/bin",
          AGENT_TEMPDIRECTORY: "/tmp",
        },
        exporter,
        project,
      ),
    ).toBeUndefined();
    expect(exporter.mock.calls).toEqual([["CUSTOM_TOKEN", "custom"]]);
  });

  it("does not invent supplemental tokens when NODE_AUTH_TOKEN is absent", () => {
    const project = tempDir();
    writeFileSync(path.join(project, ".npmrc"), "registry=https://registry.example/");
    const env: RuntimeEnv = {};
    expect(configureAuth("", "", env, undefined, project)).toBeUndefined();
    expect(env).toEqual({});
  });

  it("reserves provider-managed environment names while allowing CI auth tokens", () => {
    for (const name of [
      "PATH",
      "SETUP_VP_ENV_FILE",
      "BUILD_BUILDID",
      "SYSTEM_DEBUG",
      "CI_PROJECT_DIR",
      "RUNNER_OS",
    ]) {
      expect(isReservedAuthVariable(name)).toBe(true);
    }
    for (const name of ["NODE_AUTH_TOKEN", "CUSTOM_TOKEN", "CI_JOB_TOKEN", "SYSTEM_ACCESSTOKEN"]) {
      expect(isReservedAuthVariable(name)).toBe(false);
    }
  });
});
