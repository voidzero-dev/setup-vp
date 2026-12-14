import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parseAllDocuments } from "yaml";
import { z } from "zod/mini";
import manifest from "../../package.json" with { type: "json" };

const releaseRef = `v${manifest.version}`;
const inputSchema = z.looseObject({
  default: z.union([z.string(), z.boolean()]),
  type: z.optional(z.string()),
  regex: z.optional(z.string()),
  options: z.optional(z.array(z.string())),
});
const inputsSchema = z.record(z.string(), inputSchema);
const variablesSchema = z.record(z.string(), z.object({ value: z.string(), expand: z.boolean() }));
const envSchema = z.record(z.string(), z.string());

function readTemplate(name: string) {
  const text = readFileSync(new URL("../../gitlab/" + name, import.meta.url), "utf8");
  const docs = parseAllDocuments(text, {
    customTags: [{ tag: "!reference", collection: "seq", resolve: (value) => value }],
  });
  expect(docs.flatMap((doc) => doc.errors)).toEqual([]);
  return { text, inputs: inputsSchema.parse(docs[0].toJSON().spec.inputs), jobs: docs[1].toJSON() };
}

type Shell = "bash" | "sh" | "powershell";
const runtimeInputs = Object.keys(readTemplate("setup-vp.yml").inputs).filter(
  (name) => name !== "cache-policy" && name !== "cache-namespace",
);
const unrestrictedInputs = runtimeInputs.filter((name) => {
  const input = readTemplate("setup-vp.yml").inputs[name];
  return !input.type && !input.regex && !input.options;
});

function envName(input: string) {
  return "SETUP_VP_" + input.toUpperCase().replaceAll("-", "_");
}

function runInputAssignments(
  shell: Shell,
  overrides: Record<string, string | boolean> = {},
  cacheSave = "",
) {
  const { inputs, jobs } = readTemplate(
    shell === "powershell" ? "setup-vp-windows.yml" : "setup-vp.yml",
  );
  const values = Object.fromEntries(
    Object.entries(inputs).map(([name, input]) => [name, input.default]),
  );
  Object.assign(values, overrides);
  const interpolate = (value: string) =>
    value.replaceAll(/\$\[\[ inputs\.([a-z-]+) \]\]/g, (_, name: string) => String(values[name]));
  const setup = jobs[".setup-vp"];
  const directory = mkdtempSync(join(tmpdir(), "setup-vp-gitlab-inputs-"));
  const marker = join(directory, "injected");
  const dump = join(directory, "dump.mjs");
  const scriptPath = join(directory, shell === "powershell" ? "inputs.ps1" : "inputs.sh");
  const names = [...runtimeInputs.map(envName), "SETUP_VP_CACHE_SAVE"];
  writeFileSync(
    dump,
    `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name] ?? ""]))));`,
  );
  // Interpolate the actual script too: restoring inline inputs must make the
  // delimiter payloads execute and fail these regression tests.
  writeFileSync(
    scriptPath,
    (shell === "powershell" ? "$ErrorActionPreference = 'Stop'\n" : "set -eu\n") +
      interpolate(setup.before_script[0]) +
      (shell === "powershell"
        ? "\n& $env:SETUP_VP_TEST_NODE $env:SETUP_VP_TEST_DUMP\n"
        : '\n"$SETUP_VP_TEST_NODE" "$SETUP_VP_TEST_DUMP"\n'),
  );
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("SETUP_VP_")) {
      delete env[name];
    }
  }
  // Component inputs must still replace pre-existing runtime variables.
  for (const name of runtimeInputs) {
    env[envName(name)] = "ignored";
  }
  for (const [name, value] of Object.entries(variablesSchema.parse(setup.variables))) {
    expect(value.expand).toBe(false);
    env[name] = interpolate(value.value);
  }
  try {
    const result = spawnSync(
      shell === "powershell" ? "powershell.exe" : shell,
      shell === "powershell"
        ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath]
        : [scriptPath],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...env,
          SETUP_VP_CACHE_SAVE: cacheSave,
          SETUP_VP_TEST_MARKER: marker,
          SETUP_VP_TEST_NODE: process.execPath,
          SETUP_VP_TEST_DUMP: dump,
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(result.status, result.stderr).toBe(0);
    return envSchema.parse(JSON.parse(result.stdout));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function expectRepeatedSetup(stdout: string, sfw: string, version: string) {
  const lines = stdout.trim().split(/\r?\n/);
  // Some shells exit successfully on a readonly assignment before the final command.
  if (sfw !== "true") {
    expect(lines).toEqual(["setup", "setup", "finished"]);
    return;
  }
  const [, , first, , , second] = lines;
  expect(lines).toEqual(["setup", version, first, "setup", version, second, "finished"]);
  expect(first).not.toBe(second);
  const jobDir = dirname(dirname(first));
  expect(dirname(dirname(second))).toBe(jobDir);
  expect(existsSync(jobDir)).toBe(false);
}

describe("GitLab native templates", () => {
  it.each(["setup-vp.yml", "setup-vp-windows.yml"])(
    "%s defaults to the package.json release",
    (name) => {
      const { inputs, jobs } = readTemplate(name);
      expect(inputs["setup-ref"].default).toBe(releaseRef);
      const bootstrap = jobs[".setup-vp-bootstrap"].before_script[0];
      if (name === "setup-vp.yml") {
        expect(bootstrap).toContain(`SETUP_VP_SETUP_REF="\${SETUP_VP_SETUP_REF:-${releaseRef}}"`);
      } else {
        expect(bootstrap).toContain(
          `if (-not $env:SETUP_VP_SETUP_REF) { $env:SETUP_VP_SETUP_REF = '${releaseRef}' }`,
        );
      }
    },
  );

  it("keeps the Unix and Windows input contracts identical", () => {
    const unix = readTemplate("setup-vp.yml");
    const windows = readTemplate("setup-vp-windows.yml");
    expect(windows.inputs).toEqual(unix.inputs);
    expect(unix.inputs.version.default).toBe("");
    for (const key of [
      "version-file",
      "node-version",
      "node-version-file",
      "cache-dependency-path",
    ]) {
      expect(unix.inputs[key].default).toBe("");
      const envName = "SETUP_VP_" + key.toUpperCase().replaceAll("-", "_");
      expect(unix.text).toContain(envName);
      expect(windows.text).toContain(envName);
    }
  });

  it.each(["setup-vp.yml", "setup-vp-windows.yml"])(
    "provides opt-in native cache policy and post-save in %s",
    (name) => {
      const { inputs, jobs } = readTemplate(name);
      expect(inputs["cache-policy"].options).toEqual(["pull", "pull-push"]);
      expect(jobs[".setup-vp"].cache).toBeUndefined();
      const cached = jobs[".setup-vp-cached"];
      expect(cached.extends).toBe(".setup-vp");
      expect(cached.variables.SETUP_VP_CACHE).toBe("true");
      expect(cached.cache.paths).toEqual([".setup-vp-cache/"]);
      expect(cached.cache.policy).toBe("$[[ inputs.cache-policy ]]");
      expect(inputs["cache-namespace"].default).toBe("$CI_RUNNER_ID");
      expect(cached.cache.key).toBe(
        "setup-vp-v2-$[[ inputs.cache-namespace ]]-$CI_JOB_NAME_SLUG-$CI_COMMIT_REF_SLUG",
      );
      expect(cached.cache.fallback_keys).toEqual([
        "setup-vp-v2-$[[ inputs.cache-namespace ]]-$CI_JOB_NAME_SLUG-$CI_DEFAULT_BRANCH",
      ]);
      expect(z.array(z.string()).parse(cached.after_script).join("\n")).toContain("save-cache");
      expect(z.array(z.string()).parse(cached.cache.paths).join("\n")).not.toContain("env");
    },
  );

  it("sources the generated PowerShell environment", () => {
    const { jobs } = readTemplate("setup-vp-windows.yml");
    const bootstrap = jobs[".setup-vp-bootstrap"].before_script[0];
    expect(bootstrap).toContain("SETUP_VP_ENV_FORMAT = 'powershell'");
    expect(bootstrap).toContain(". $envFile");
    expect(bootstrap).toContain("finally");
  });

  it.skipIf(process.platform === "win32").each(["sh", "bash"])(
    "supports repeated GitLab setup with and without sfw and cleans up on exit (%s)",
    (shell) => {
      const { jobs } = readTemplate("setup-vp.yml");
      const bootstrap = z.string().parse(jobs[".setup-vp-bootstrap"].before_script[0]);
      const root = mkdtempSync(join(tmpdir(), "setup-vp job-"));
      const script = `
curl() {
  cat > "$8" <<'BOOTSTRAP'
set -eu
echo setup
if [ "$SETUP_VP_SFW" != true ]; then exit 0; fi
bin="$(mktemp -d "$SETUP_VP_SFW_TEMP_DIR/setup-vp-sfw-XXXXXX")"
printf '#!/bin/sh\\necho sfw-ready\\n' > "$bin/sfw"
chmod 755 "$bin/sfw"
printf 'export PATH="%s:$PATH"\\n' "$bin" > "$SETUP_VP_ENV_FILE"
BOOTSTRAP
}
original_path="$PATH"
for call in 1 2; do
  export PATH="$original_path"
${bootstrap}
  if [ "$SETUP_VP_SFW" = true ]; then
    sfw
    command -v sfw
  fi
done
cd /
echo finished
exit "$JOB_STATUS"
`;
      try {
        for (const [sfw, status] of [
          ["true", 0],
          ["true", 23],
          ["false", 0],
        ] as const) {
          const result = spawnSync(shell, ["-c", script], {
            encoding: "utf8",
            env: {
              ...process.env,
              TMPDIR: root,
              SETUP_VP_SFW: sfw,
              SETUP_VP_CACHE: "true",
              SETUP_VP_SFW_TEMP_DIR: undefined,
              JOB_STATUS: String(status),
            },
          });
          expect(result.status, result.stderr).toBe(status);
          expectRepeatedSetup(result.stdout, sfw, "sfw-ready");
          expect(readdirSync(root)).toEqual([]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "win32").each(["true", "false"])(
    "supports repeated GitLab PowerShell setup with sfw=%s and cleans up on exit",
    (sfw) => {
      const { jobs } = readTemplate("setup-vp-windows.yml");
      const bootstrap = z.string().parse(jobs[".setup-vp-bootstrap"].before_script[0]);
      const root = mkdtempSync(join(tmpdir(), "setup-vp-windows-job-"));
      const cache = join(root, "cache");
      const script = join(root, "job.ps1");
      try {
        mkdirSync(cache);
        writeFileSync(
          script,
          `function Invoke-WebRequest {
  param($Uri, $OutFile, $TimeoutSec)
  Set-Content -LiteralPath $OutFile -Value @'
Write-Output 'setup'
if ($env:SETUP_VP_SFW -ne 'true') { return }
$bin = Join-Path $env:SETUP_VP_SFW_TEMP_DIR ("setup-vp-sfw-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $bin | Out-Null
Copy-Item -LiteralPath $env:SETUP_VP_TEST_NODE -Destination (Join-Path $bin 'sfw.exe')
Set-Content -LiteralPath $env:SETUP_VP_ENV_FILE -Value ('$env:PATH = "' + $bin + ';$env:PATH"')
'@
}
$originalPath = $env:PATH
foreach ($call in 1, 2) {
  $env:PATH = $originalPath
${bootstrap}
  if ($env:SETUP_VP_SFW -eq 'true') {
    sfw.exe --version
    Write-Output (Get-Command sfw.exe).Source
  }
}
$env:SETUP_VP_SFW_TEMP_DIR = $env:SETUP_VP_SFW_CACHE_DIR
Write-Output 'finished'
`,
        );
        const result = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
          {
            encoding: "utf8",
            timeout: 10_000,
            env: {
              ...process.env,
              TMP: root,
              TEMP: root,
              SETUP_VP_TEST_NODE: process.execPath,
              SETUP_VP_SFW: sfw,
              SETUP_VP_SFW_CACHE_DIR: cache,
              SETUP_VP_SFW_TEMP_DIR: cache,
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expectRepeatedSetup(result.stdout, sfw, process.version);
        expect(existsSync(cache)).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("passes identical literal string inputs through job variables on both platforms", () => {
    const unix = readTemplate("setup-vp.yml");
    const windows = readTemplate("setup-vp-windows.yml");
    expect(unix.jobs[".setup-vp"].variables).toEqual(windows.jobs[".setup-vp"].variables);
    for (const { jobs } of [unix, windows]) {
      const setup = jobs[".setup-vp"];
      for (const name of runtimeInputs.filter((name) => name !== "sfw")) {
        expect(Object.values(setup.variables ?? {})).toContainEqual({
          value: `$[[ inputs.${name} ]]`,
          expand: false,
        });
        expect(setup.before_script[0]).not.toContain(`$[[ inputs.${name} ]]`);
      }
    }
  });

  for (const shell of ["bash", "sh", "powershell"] as const) {
    describe.skipIf((shell === "powershell") !== (process.platform === "win32"))(
      `${shell} input assignments`,
      () => {
        it.each(unrestrictedInputs)("keeps delimiter payloads in %s as data", (name) => {
          const delimiter = envName(name) + "_EOF";
          const payload =
            shell === "powershell"
              ? "false\n'@\nSet-Content -LiteralPath $env:SETUP_VP_TEST_MARKER -Value injected\n$null = @'"
              : `false\n${delimiter}\nprintf injected > "$SETUP_VP_TEST_MARKER"\ncat <<'${delimiter}'`;
          expect(runInputAssignments(shell, { [name]: payload })[envName(name)]).toBe(payload);
        });

        it("preserves defaults and input precedence over runtime variables", () => {
          const { inputs } = readTemplate("setup-vp.yml");
          expect(runInputAssignments(shell)).toEqual({
            ...Object.fromEntries(
              runtimeInputs.map((name) => [envName(name), String(inputs[name].default)]),
            ),
            SETUP_VP_CACHE_SAVE: "",
          });
        });

        it.each([
          "",
          "quotes: '\"\n$CI_JOB_TOKEN ${TOKEN} $(echo injected) `echo injected`\r\nlast line\n\n",
        ])("preserves empty and special-character input values: %j", (value) => {
          const values = Object.fromEntries(unrestrictedInputs.map((name) => [name, value]));
          const result = runInputAssignments(shell, values);
          for (const name of unrestrictedInputs) {
            expect(result[envName(name)]).toBe(value);
          }
        });

        it("preserves structured inputs and handles validated boolean and cache inputs", () => {
          const runInstall =
            "- cwd: ./packages/app\n  args: ['--frozen-lockfile']\n- cwd: ./packages/lib\n";
          const packageManager = "npm: false\npnpm: true\n";
          const result = runInputAssignments(shell, {
            "run-install": runInstall,
            "package-manager": packageManager,
            sfw: true,
            "cache-policy": "pull",
          });
          expect(result.SETUP_VP_RUN_INSTALL).toBe(runInstall);
          expect(result.SETUP_VP_PACKAGE_MANAGER).toBe(packageManager);
          expect(result.SETUP_VP_SFW).toBe("true");
          expect(result.SETUP_VP_CACHE_SAVE).toBe("false");
          expect(
            runInputAssignments(shell, { "cache-policy": "pull-push" }, "false")
              .SETUP_VP_CACHE_SAVE,
          ).toBe("false");
        });
      },
    );
  }
});
