import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parse as parseYaml } from "yaml";

interface WorkflowStep {
  id?: string;
  uses?: string;
  env?: Record<string, string>;
  run: string;
}

const workflow: {
  on: { pull_request: unknown; workflow_dispatch: { inputs: object } };
  permissions: object;
  jobs: { "circleci-e2e": { if: string; steps: Array<WorkflowStep> } };
} = parseYaml(
  readFileSync(new URL("../../.github/workflows/circleci-e2e.yml", import.meta.url), "utf8"),
);
const steps = workflow.jobs["circleci-e2e"].steps;
const parameters = steps.find((step) => step.id === "parameters")!;
const trigger = steps.find((step) => step.id === "trigger")!;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const projectId = "11111111-2222-3333-4444-555555555555";
const definitionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
const pipelineId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
const tempDirs: Array<string> = [];

type StepResult = SpawnSyncReturns<string> & {
  outputs: Record<string, string>;
  calls: string;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runStep(
  step: WorkflowStep,
  mocks: Record<string, string>,
  env: Record<string, string | undefined>,
): StepResult {
  const dir = mkdtempSync(join(tmpdir(), "setup-vp-circleci-workflow-"));
  tempDirs.push(dir);
  const output = join(dir, "output");
  const calls = join(dir, "calls");
  for (const file of [output, calls, join(dir, "summary")]) {
    writeFileSync(file, "");
  }
  // Define each mock as a shell function, not as a file on PATH. On Windows, Git Bash puts
  // /mingw64/bin before PATH, so its curl would run instead of a mock file and reach the network.
  // A function in a subshell keeps `exit` in the mock out of the step script.
  const functions = Object.entries(mocks)
    .map(([name, script]) => `${name}() (\nset -euo pipefail\n${script})\n`)
    .join("");
  const result = spawnSync("bash", ["-c", `${functions}${step.run}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      MOCK_CALLS: calls,
      ...env,
    },
  });
  return {
    ...result,
    outputs: Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=")),
    ),
    calls: readFileSync(calls, "utf8"),
  };
}

function resolveParameters(overrides: Record<string, string | undefined> = {}): StepResult {
  return runStep(
    parameters,
    {
      gh: `printf '%s\\n' "$*" >> "$MOCK_CALLS"
if [ "$MOCK_GH_FAILURE" = true ]; then exit 1; fi
case "$*" in
  "api repos/upstream/setup-vp/collaborators/reviewer/permission --jq .permission") printf '%s\\n' "$MOCK_PERMISSION" ;;
  "api repos/upstream/setup-vp/pulls/123") printf '%s\\n' "$MOCK_PR" ;;
  *) exit 90 ;;
esac
`,
    },
    {
      GH_TOKEN: "test-token",
      GITHUB_REPOSITORY: "upstream/setup-vp",
      GITHUB_SHA: baseSha,
      EVENT_NAME: "workflow_dispatch",
      EVENT_ACTION: "",
      EVENT_LABEL: "",
      LABEL_ACTOR: "reviewer",
      PR_NUMBER: "",
      SETUP_REF: "",
      MOCK_GH_FAILURE: "false",
      MOCK_PERMISSION: "write",
      ...overrides,
    },
  );
}

function triggerPipeline(overrides: Record<string, string | undefined> = {}): StepResult {
  return runStep(
    trigger,
    {
      // One line for each argument, so that the test can read the request body.
      curl: `printf '%s\\n' "$@" >> "$MOCK_CALLS"
if [ "$MOCK_CURL_STATUS" != 0 ]; then echo '{"error":{"title":"Not Found"}}'; exit "$MOCK_CURL_STATUS"; fi
printf '%s\\n' "$MOCK_RESPONSE"
`,
    },
    {
      CIRCLECI_PROJECT_ID: projectId,
      CIRCLECI_PIPELINE_DEFINITION_ID: definitionId,
      CIRCLECI_TRIGGER_TOKEN: "secret-token",
      SETUP_VP_REF: headSha,
      MOCK_CURL_STATUS: "0",
      MOCK_RESPONSE: JSON.stringify({ data: { id: pipelineId } }),
      ...overrides,
    },
  );
}

describe("CircleCI E2E requests", () => {
  it("accepts manual runs on main and labels on same-repository PRs without running PR files", () => {
    expect(workflow.on.pull_request).toEqual({ branches: ["main"], types: ["labeled"] });
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      "pull_request",
      "setup_ref",
    ]);
    expect(Object.keys(workflow.jobs)).toEqual(["circleci-e2e"]);
    expect(workflow.jobs["circleci-e2e"].if.replaceAll(/\s+/g, " ")).toBe(
      "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || " +
        "(github.event_name == 'pull_request' && github.event.action == 'labeled' && " +
        "github.event.label.name == 'run-e2e' && " +
        "github.event.pull_request.head.repo.full_name == github.repository)",
    );
    expect(workflow.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(steps.every((step) => !step.uses && !step.run.includes("${{"))).toBe(true);
    expect(trigger.env).toEqual({
      CIRCLECI_PROJECT_ID: "${{ vars.CIRCLECI_E2E_PROJECT_ID }}",
      CIRCLECI_PIPELINE_DEFINITION_ID: "${{ vars.CIRCLECI_E2E_PIPELINE_DEFINITION_ID }}",
      CIRCLECI_TRIGGER_TOKEN: "${{ secrets.CIRCLECI_TRIGGER_TOKEN }}",
      SETUP_VP_REF: "${{ steps.parameters.outputs.setup_vp_ref }}",
    });
    // Only the trigger step holds the token. The wait step reads a public project.
    expect(steps.filter((step) => JSON.stringify(step.env).includes("secrets."))).toEqual([
      trigger,
    ]);
    expect(steps.at(-1)!.run).toContain("CircleCI pipeline finished with status");
  });

  it.each([
    ["the workflow commit", {}, baseSha],
    ["a commit SHA", { SETUP_REF: headSha }, headSha],
    ["a release tag", { SETUP_REF: "v1.22.1" }, "v1.22.1"],
  ])("resolves a standalone run for %s", (_name, env, ref) => {
    const result = resolveParameters(env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({ setup_vp_ref: ref });
    expect(result.calls).toBe("");
  });

  it.each([
    { SETUP_REF: "main" },
    { SETUP_REF: "$(exit 1)" },
    { SETUP_REF: `${headSha}\nextra=true` },
    { PR_NUMBER: "-1", SETUP_REF: headSha },
    { PR_NUMBER: "123" },
    { PR_NUMBER: "123", SETUP_REF: "v1.22.1" },
    { EVENT_NAME: "push" },
  ])("rejects the invalid request %j before API access or outputs", (env) => {
    const result = resolveParameters(env);
    expect(result.status).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.calls).toBe("");
  });
});

describe("CircleCI E2E reviewed commits", () => {
  const approvedPr = {
    state: "open",
    head: { sha: headSha, repo: { full_name: "upstream/setup-vp" } },
    base: { ref: "main", repo: { full_name: "upstream/setup-vp" } },
    labels: [{ name: "run-e2e" }],
  };
  const label = {
    EVENT_NAME: "pull_request",
    EVENT_ACTION: "labeled",
    EVENT_LABEL: "run-e2e",
    PR_NUMBER: "123",
    SETUP_REF: headSha,
  };

  it.each(["write", "admin"])("accepts a labeler with %s access", (permission) => {
    const result = resolveParameters({
      ...label,
      MOCK_PERMISSION: permission,
      MOCK_PR: JSON.stringify(approvedPr),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({ setup_vp_ref: headSha });
  });

  it.each(["read", "triage", "none", ""])("rejects a labeler with %s access", (permission) => {
    const result = resolveParameters({
      ...label,
      MOCK_PERMISSION: permission,
      MOCK_PR: JSON.stringify(approvedPr),
    });
    expect(result.status).toBe(1);
    expect(result.outputs).toEqual({});
    expect(result.calls).not.toContain("/pulls/");
  });

  it.each([
    ["label on a fork PR", label, { head: { sha: headSha, repo: { full_name: "fork/setup-vp" } } }],
    ["label after a new commit", label, { head: { ...approvedPr.head, sha: baseSha } }],
    ["label that was removed", label, { labels: [] }],
    ["dispatch after a new commit", {}, { head: { ...approvedPr.head, sha: baseSha } }],
    ["dispatch for a closed PR", {}, { state: "closed" }],
    ["dispatch after a base change", {}, { base: { ...approvedPr.base, ref: "release" } }],
  ])("rejects a %s", (_reason, event, changes) => {
    const result = resolveParameters({
      PR_NUMBER: "123",
      SETUP_REF: headSha,
      ...event,
      MOCK_PR: JSON.stringify({ ...approvedPr, ...changes }),
    });
    expect(result.status).toBe(1);
    expect(result.outputs).toEqual({});
  });

  it("accepts a manual dispatch for the reviewed head of a fork PR", () => {
    const result = resolveParameters({
      PR_NUMBER: "123",
      SETUP_REF: headSha,
      MOCK_PR: JSON.stringify({
        ...approvedPr,
        head: { sha: headSha, repo: { full_name: "fork/setup-vp" } },
        labels: [],
      }),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({ setup_vp_ref: headSha });
  });

  it("fails closed when the GitHub API fails", () => {
    const result = resolveParameters({ ...label, MOCK_GH_FAILURE: "true" });
    expect(result.status).toBe(1);
    expect(result.outputs).toEqual({});
  });
});

describe("CircleCI E2E trigger", () => {
  it("starts one run with the project filter and the setup-ref parameter", () => {
    const result = triggerPipeline();
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({ pipeline_id: pipelineId });
    const args = result.calls.trimEnd().split("\n");
    // A GitHub App project returns 404 without filter[project_id].
    expect(args.at(-1)).toBe(
      `https://circleci.com/api/v3/runs?filter%5Bproject_id%5D=${projectId}`,
    );
    expect(args).toContain("Authorization: Bearer secret-token");
    // The body has more than one line. It is between --data and the URL.
    const body = args.slice(args.indexOf("--data") + 1, -1).join("\n");
    expect(JSON.parse(body)).toEqual({
      data: {
        attributes: {
          config: { branch: "main" },
          checkout: { branch: "main" },
          parameters: { "setup-ref": headSha },
        },
        references: { pipeline: { id: definitionId } },
      },
    });
    expect(result.stdout).not.toContain("secret-token");
  });

  it.each([
    { CIRCLECI_TRIGGER_TOKEN: "" },
    { CIRCLECI_PROJECT_ID: "" },
    { CIRCLECI_PIPELINE_DEFINITION_ID: "gh/voidzero-dev/test" },
    { CIRCLECI_PROJECT_ID: `${projectId}&filter=x` },
  ])("rejects the configuration %j before a request", (env) => {
    const result = triggerPipeline(env);
    expect(result.status).toBe(1);
    expect(result.calls).toBe("");
    expect(result.outputs).toEqual({});
  });

  it.each([
    ["an HTTP error", { MOCK_CURL_STATUS: "22" }],
    ["a response without a run ID", { MOCK_RESPONSE: "{}" }],
  ])("fails after %s", (_name, env) => {
    const result = triggerPipeline(env);
    expect(result.status).not.toBe(0);
    expect(result.outputs).toEqual({});
  });

  it("prints the response body after an HTTP error", () => {
    const result = triggerPipeline({ MOCK_CURL_STATUS: "22" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("CircleCI did not accept the pipeline request.");
    expect(result.stdout).toContain('{"error":{"title":"Not Found"}}');
    expect(result.stdout).not.toContain("secret-token");
  });

  it("limits the time of each request", () => {
    const requests = steps.flatMap((step) => step.run.match(/curl [^\n]*/g) ?? []);
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request).toContain("--max-time");
    }
  });
});

function isLockFileStep(step: unknown, suite: string): boolean {
  return JSON.stringify(step) === JSON.stringify({ "use-new-lock-file": { suite } });
}

describe("CircleCI E2E test project config", () => {
  const config: {
    parameters: Record<string, { type: string }>;
    orbs: Record<string, string>;
    jobs: Record<string, { steps: Array<unknown> }>;
    workflows: { e2e: { jobs: Array<unknown> } };
  } = parseYaml(
    readFileSync(new URL("../../test/circleci-e2e/config.yml", import.meta.url), "utf8"),
  );

  it("selects the orb, the bootstrap, and the runtime with one parameter", () => {
    const parameter = "<< pipeline.parameters.setup-ref >>";
    expect(trigger.run).toContain('parameters: { "setup-ref": $ref }');
    expect(config.parameters["setup-ref"]?.type).toBe("string");
    expect(config.orbs["setup-vp"]).toBe(
      `https://raw.githubusercontent.com/voidzero-dev/setup-vp/${parameter}/circleci/setup-vp.yml`,
    );
    for (const job of Object.values(config.jobs)) {
      expect(job.steps).toContainEqual({
        "setup-vp/setup": expect.objectContaining({ "setup-ref": parameter, cache: true }),
      });
    }
    // The cache-hit job needs the cache that the install job saved.
    // The no-install-saved-nothing job looks for a cache that the no-install job must not save.
    expect(config.workflows.e2e.jobs).toEqual([
      "install",
      { "cache-hit": { requires: ["install"] } },
      "no-install",
      { "no-install-saved-nothing": { requires: ["no-install"] } },
    ]);
  });

  it("runs the jobs with no install in setup against a new cache key", () => {
    for (const name of ["no-install", "no-install-saved-nothing"]) {
      const steps = config.jobs[name]?.steps ?? [];
      const setup = steps.findIndex(
        (step) => typeof step === "object" && step !== null && "setup-vp/setup" in step,
      );
      expect(steps[setup]).toEqual({
        "setup-vp/setup": {
          "setup-ref": "<< pipeline.parameters.setup-ref >>",
          cache: true,
          "run-install": "false",
        },
      });
      // The lock file must change before setup calculates the cache key.
      const lockFile = steps.findIndex((step) => isLockFileStep(step, "no-install"));
      expect(lockFile).toBeGreaterThan(-1);
      expect(lockFile).toBeLessThan(setup);
    }
  });

  it("runs the cache round trip against a key that no earlier pipeline saved", () => {
    for (const name of ["install", "cache-hit"]) {
      const steps = config.jobs[name]?.steps ?? [];
      const setup = steps.findIndex(
        (step) => typeof step === "object" && step !== null && "setup-vp/setup" in step,
      );
      // The two jobs share one key. It differs from the key of the jobs with no install.
      const lockFile = steps.findIndex((step) => isLockFileStep(step, "install"));
      expect(lockFile).toBeGreaterThan(-1);
      expect(lockFile).toBeLessThan(setup);
    }
    // Without the miss in `install`, the hit could come from a cache of an earlier pipeline.
    expect(config.jobs.install?.steps).toContainEqual({
      run: { name: "Check the cache miss", command: 'test "$SETUP_VP_CACHE_HIT" = false' },
    });
    expect(config.jobs["cache-hit"]?.steps).toContainEqual({
      run: { name: "Check the cache hit", command: 'test "$SETUP_VP_CACHE_HIT" = true' },
    });
  });
});
