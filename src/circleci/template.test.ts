import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { parse, parseAllDocuments } from "yaml";
import { z } from "zod/mini";
import manifest from "../../package.json" with { type: "json" };

const releaseRef = `v${manifest.version}`;
const parameterSchema = z.object({
  description: z.string(),
  type: z.enum(["string", "boolean"]),
  default: z.union([z.string(), z.boolean()]),
});
const runSchema = z.object({
  run: z.object({
    name: z.string(),
    environment: z.record(z.string(), z.string()),
    command: z.string(),
  }),
});
const orbSchema = z.looseObject({
  version: z.literal(2.1),
  commands: z.object({
    setup: z.object({
      description: z.string(),
      parameters: z.record(z.string(), parameterSchema),
      steps: z.array(z.unknown()),
    }),
  }),
});

const orbText = readFileSync(new URL("../../circleci/setup-vp.yml", import.meta.url), "utf8");
const { parameters, steps } = orbSchema.parse(parse(orbText)).commands.setup;
const [prepare, restore, finalize, save] = steps;
const prepareRun = runSchema.parse(prepare).run;
const finalizeRun = runSchema.parse(finalize).run;

function environmentName(parameter: string): string {
  return `SETUP_VP_${parameter.toUpperCase().replaceAll("-", "_")}`;
}

function runPrepareScript(setupRef: string) {
  return spawnSync("/bin/sh", ["-c", prepareRun.command], {
    encoding: "utf8",
    // An empty PATH stops the script after validation, before any download.
    env: { PATH: "", SETUP_VP_SETUP_REF: setupRef },
  });
}

describe("CircleCI orb", () => {
  it("defaults setup-ref to the package.json release", () => {
    expect(parameters["setup-ref"].default).toBe(releaseRef);
  });

  it("exposes the GitLab inputs, with native cache switches for the cache job", () => {
    const gitlabText = readFileSync(new URL("../../gitlab/setup-vp.yml", import.meta.url), "utf8");
    const gitlab = z
      .object({ spec: z.object({ inputs: z.record(z.string(), z.unknown()) }) })
      .parse(parseAllDocuments(gitlabText)[0].toJSON());
    const shared = Object.keys(gitlab.spec.inputs).filter(
      // GitLab selects its cache with a job and these two cache-backend inputs.
      (name) => name !== "cache-policy" && name !== "cache-namespace",
    );
    expect(Object.keys(parameters).toSorted()).toEqual(
      [...shared, "cache", "cache-save"].toSorted(),
    );
  });

  it("passes every parameter to both runtime steps as environment data", () => {
    const expected = Object.fromEntries(
      Object.keys(parameters).map((name) => [environmentName(name), `<< parameters.${name} >>`]),
    );
    const environment = { ...expected, SETUP_VP_CIRCLECI_TEMP: "/tmp" };
    expect(prepareRun.environment).toEqual(environment);
    expect(finalizeRun.environment).toEqual(environment);
  });

  it("keeps parameters out of shell source", () => {
    expect(prepareRun.command).not.toContain("<<");
    expect(finalizeRun.command).not.toContain("<<");
  });

  it("uses the same generated key files to restore and to save the cache", () => {
    const exact =
      'setup-vp-v2-{{ checksum "/tmp/setup-vp-circleci/cache-scope" }}-{{ checksum "/tmp/setup-vp-circleci/cache-key" }}';
    expect(restore).toEqual({
      when: {
        condition: "<< parameters.cache >>",
        steps: [
          {
            restore_cache: {
              name: "Restore Vite+ dependency cache",
              keys: [exact, 'setup-vp-v2-{{ checksum "/tmp/setup-vp-circleci/cache-scope" }}-'],
            },
          },
        ],
      },
    });
    expect(save).toEqual({
      when: {
        condition: { and: ["<< parameters.cache >>", "<< parameters.cache-save >>"] },
        steps: [
          {
            save_cache: {
              name: "Save Vite+ dependency cache",
              key: exact,
              paths: ["/tmp/setup-vp-circleci/snapshot"],
            },
          },
        ],
      },
    });
  });

  it
    .skipIf(process.platform === "win32")
    .each(["", "../main", "v1.0.0/../../evil", "main;id", "$(id)", "a b", "/abs", "trailing/"])(
    "rejects the unsafe setup-ref %j before any download",
    (setupRef) => {
      const result = runPrepareScript(setupRef);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("invalid setup-ref");
    },
  );

  it.skipIf(process.platform === "win32").each(["v1.22.1", "main", "feat/circleci-orb", "0c1f033"])(
    "accepts the setup-ref %j",
    (setupRef) => {
      const result = runPrepareScript(setupRef);
      expect(result.stderr).not.toContain("invalid setup-ref");
      // The script stops at mktemp, the first external command, which the empty PATH hides.
      expect(result.stderr).toContain("mktemp");
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails the finalize step when the prepare state is missing",
    () => {
      const result = spawnSync("/bin/sh", ["-c", finalizeRun.command], {
        encoding: "utf8",
        env: { PATH: "" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("the prepare step state is missing");
    },
  );
});
