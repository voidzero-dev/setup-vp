import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";
import { parse as parseYaml } from "yaml";

const build = parseYaml(
  readFileSync(new URL("../.github/workflows/rebuild-bundle.yml", import.meta.url), "utf8"),
);
const publisher = parseYaml(
  readFileSync(new URL("../.github/workflows/publish-bundle.yml", import.meta.url), "utf8"),
);
const validation = publisher.jobs.publish.steps[0];
const head = "a".repeat(40);
const trustedSha = "b".repeat(40);
const automation = { type: "Bot", login: "github-actions[bot]" };

function fixture(sender = { type: "User", login: "maintainer" }) {
  const context = {
    repo: { owner: "upstream", repo: "setup-vp" },
    sha: trustedSha,
    payload: {
      sender,
      repository: { default_branch: "main" },
    },
  };
  const run = {
    id: 42,
    run_attempt: 2,
    status: "completed",
    event: "pull_request",
    conclusion: "success",
    path: ".github/workflows/rebuild-bundle.yml",
    head_repository: { full_name: "upstream/setup-vp" },
    head_branch: "renovate/vite-plus",
    head_sha: head,
    display_title: `Rebuild PR #123 at ${head}`,
  };
  const pr = {
    number: 123,
    state: "open",
    user: { login: "renovate[bot]" },
    head: { sha: head, ref: "renovate/vite-plus", repo: { full_name: "upstream/setup-vp" } },
    base: { ref: "main", repo: { full_name: "upstream/setup-vp" } },
    labels: [{ name: "needs-bundle-rebuild" }],
  };
  const commit = {
    author: { login: "renovate[bot]" },
    commit: { verification: { verified: true } },
  };
  const buildJob = { name: build.jobs.rebuild.name, run_attempt: 2, conclusion: "success" };
  const github = {
    paginate: vi.fn().mockResolvedValue([buildJob]),
    rest: {
      actions: {
        getWorkflowRun: vi.fn().mockResolvedValue({ data: run }),
        listJobsForWorkflowRun: vi.fn(),
      },
      repos: {
        getCommit: vi.fn().mockResolvedValue({ data: commit }),
        getContent: vi.fn().mockResolvedValue({ data: { type: "file", sha: "workflow-blob" } }),
      },
      pulls: { get: vi.fn().mockResolvedValue({ data: pr }) },
    },
  };
  const outputs: Record<string, string | number> = {};
  const core = {
    info: vi.fn(),
    setOutput: (name: string, value: string | number) => {
      outputs[name] = value;
    },
  };
  const env = { BUILD_RUN_ID: "42" };
  const wait = vi.fn((resolve: () => void) => resolve());
  const execute = async (step: { with: { script: string } }): Promise<void> => {
    await runInNewContext(`(async () => {\n${step.with.script}\n})()`, {
      github,
      context,
      core,
      setTimeout: wait,
      process: { env },
    });
  };
  return { context, run, env, pr, commit, buildJob, github, outputs, wait, execute };
}

it("identifies the PR and exact build commit in the run name", () => {
  expect(build["run-name"]).toBe(
    "Rebuild PR #${{ github.event.pull_request.number }} at ${{ github.event.pull_request.head.sha }}",
  );
  expect(validation.id).toBe("request");
  expect(publisher.jobs.publish.steps).toContainEqual(
    expect.objectContaining({
      id: "prepare",
      env: {
        PR_NUMBER: "${{ steps.request.outputs.pr-number }}",
        PR_BRANCH: "${{ steps.request.outputs.branch }}",
        PR_HEAD_SHA: "${{ steps.request.outputs.head-sha }}",
      },
    }),
  );
});

describe("automatic bundle publication", () => {
  it("waits for the dispatching run to finish and verifies the Renovate head", async () => {
    const f = fixture(automation);
    f.github.rest.actions.getWorkflowRun.mockResolvedValueOnce({
      data: { ...f.run, status: "in_progress", conclusion: null },
    });
    await f.execute(validation);
    expect(f.wait).toHaveBeenCalledOnce();
    expect(f.github.rest.actions.getWorkflowRun).toHaveBeenCalledTimes(2);
    expect(f.github.rest.repos.getCommit).toHaveBeenCalledExactlyOnceWith({
      ...f.context.repo,
      ref: head,
    });
    expect(f.outputs.ready).toBe("true");
  });

  it("rejects a dispatching run that ultimately fails", async () => {
    const f = fixture(automation);
    f.github.rest.actions.getWorkflowRun.mockResolvedValueOnce({
      data: { ...f.run, status: "in_progress", conclusion: null },
    });
    f.run.conclusion = "failure";
    await expect(f.execute(validation)).rejects.toThrow("completed same-repository PR rebuild");
    expect(f.outputs).toEqual({});
  });

  it("uses the latest build artifact when only the dispatch job was retried", async () => {
    const f = fixture(automation);
    f.run.run_attempt = 3;
    f.github.paginate.mockResolvedValue([
      { ...f.buildJob, run_attempt: 1 },
      { name: "Request bundle publication", run_attempt: 3, conclusion: "success" },
      f.buildJob,
    ]);
    await f.execute(validation);
    expect(f.github.paginate).toHaveBeenCalledWith(f.github.rest.actions.listJobsForWorkflowRun, {
      ...f.context.repo,
      run_id: 42,
      filter: "all",
      per_page: 100,
    });
    expect(f.outputs["run-attempt"]).toBe(2);
  });

  it("never falls back to an older artifact if the latest build was skipped", async () => {
    const f = fixture(automation);
    f.github.paginate.mockResolvedValue([
      { ...f.buildJob, run_attempt: 1 },
      { ...f.buildJob, conclusion: "skipped" },
    ]);
    await expect(f.execute(validation)).rejects.toThrow("latest bundle build job");
    expect(f.outputs).toEqual({});
  });

  it.each(["author", "branch", "base", "commit author", "signature"])(
    "skips an ineligible Renovate %s",
    async (change) => {
      const f = fixture(automation);
      if (change === "author") {
        f.pr.user.login = "maintainer";
      }
      if (change === "branch") {
        f.pr.head.ref = "renovate-other/vite-plus";
        f.run.head_branch = f.pr.head.ref;
      }
      if (change === "base") {
        f.pr.base.ref = "release";
      }
      if (change === "commit author") {
        f.commit.author.login = "maintainer";
      }
      if (change === "signature") {
        f.commit.commit.verification.verified = false;
      }
      await f.execute(validation);
      expect(f.outputs).toEqual({});
    },
  );

  it("does not treat a different bot as a manual dispatch", async () => {
    const f = fixture({ type: "Bot", login: "other[bot]" });
    f.pr.user.login = "maintainer";
    await f.execute(validation);
    expect(f.outputs).toEqual({});
  });

  it("fails closed if GitHub cannot verify the commit", async () => {
    const f = fixture(automation);
    f.github.rest.repos.getCommit.mockRejectedValue(new Error("API failure"));
    await expect(f.execute(validation)).rejects.toThrow("API failure");
    expect(f.outputs).toEqual({});
  });
});

describe("bundle build provenance", () => {
  it("keeps manual publishing available for a reviewed non-Renovate PR", async () => {
    const f = fixture();
    f.pr.user.login = "maintainer";
    f.pr.head.ref = "update-package";
    f.run.head_branch = f.pr.head.ref;
    await f.execute(validation);
    expect(f.outputs.ready).toBe("true");
    expect(f.github.rest.repos.getCommit).not.toHaveBeenCalled();
  });

  it("accepts a labeled PR only after checking its workflow and current head", async () => {
    const f = fixture();
    await f.execute(validation);
    expect(f.outputs).toEqual({
      "pr-number": 123,
      branch: "renovate/vite-plus",
      "head-sha": head,
      "run-id": 42,
      "run-attempt": 2,
      ready: "true",
    });
    expect(f.github.rest.actions.getWorkflowRun).toHaveBeenCalledWith({
      ...f.context.repo,
      run_id: 42,
    });
    expect(f.github.rest.repos.getContent).toHaveBeenNthCalledWith(1, {
      ...f.context.repo,
      path: ".github/workflows/rebuild-bundle.yml",
      ref: trustedSha,
    });
    expect(f.github.rest.repos.getContent).toHaveBeenNthCalledWith(2, {
      ...f.context.repo,
      path: ".github/workflows/rebuild-bundle.yml",
      ref: head,
    });
    expect(f.github.rest.pulls.get).toHaveBeenCalledWith({ ...f.context.repo, pull_number: 123 });
  });

  it.each(["", "0", "-1", "1.5", "1e2", "42\n", "9007199254740992", "$(exit 1)"])(
    "rejects an invalid run ID %j before using the API",
    async (runId) => {
      const f = fixture();
      f.env.BUILD_RUN_ID = runId;
      await expect(f.execute(validation)).rejects.toThrow("valid build run ID");
      expect(f.github.rest.actions.getWorkflowRun).not.toHaveBeenCalled();
      expect(f.outputs).toEqual({});
    },
  );

  it.each([
    { event: "push" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { path: ".github/workflows/impostor.yml" },
    { head_repository: { full_name: "fork/setup-vp" } },
  ])("rejects an ineligible run: %j", async (changes) => {
    const f = fixture();
    Object.assign(f.run, changes);
    await expect(f.execute(validation)).rejects.toThrow("completed same-repository PR rebuild");
    expect(f.outputs).toEqual({});
    expect(f.github.rest.repos.getContent).not.toHaveBeenCalled();
  });

  it.each(["Rebuild PR #123 at $(exit 1)", `Rebuild PR #123 at ${trustedSha}`])(
    "rejects a malformed or mismatched run title: %s",
    async (title) => {
      const f = fixture();
      f.run.display_title = title;
      await expect(f.execute(validation)).rejects.toThrow("run head SHA");
      expect(f.outputs).toEqual({});
    },
  );

  it("rejects a PR that modifies the build workflow", async () => {
    const f = fixture();
    f.github.rest.repos.getContent.mockResolvedValueOnce({
      data: { type: "file", sha: "trusted" },
    });
    await expect(f.execute(validation)).rejects.toThrow("must match the default branch");
    expect(f.outputs).toEqual({});
    expect(f.github.rest.pulls.get).not.toHaveBeenCalled();
  });

  it.each(["run", "workflow", "pull request"])(
    "fails closed if the %s API fails",
    async (target) => {
      const f = fixture();
      const request =
        target === "run"
          ? f.github.rest.actions.getWorkflowRun
          : target === "workflow"
            ? f.github.rest.repos.getContent
            : f.github.rest.pulls.get;
      request.mockRejectedValue(new Error("API failure"));
      await expect(f.execute(validation)).rejects.toThrow("API failure");
      expect(f.outputs).toEqual({});
    },
  );

  it.each(["commit", "fork", "base repository", "branch", "default branch", "closed", "label"])(
    "skips after a change to the PR's %s",
    async (change) => {
      const f = fixture();
      if (change === "commit") {
        f.pr.head.sha = trustedSha;
      }
      if (change === "fork") {
        f.pr.head.repo.full_name = "fork/setup-vp";
      }
      if (change === "base repository") {
        f.pr.base.repo.full_name = "other/setup-vp";
      }
      if (change === "branch") {
        f.pr.head.ref = "other-branch";
      }
      if (change === "default branch") {
        f.pr.head.ref = "main";
        f.pr.base.ref = "release";
        f.run.head_branch = "main";
      }
      if (change === "closed") {
        f.pr.state = "closed";
      }
      if (change === "label") {
        f.pr.labels = [];
      }
      await f.execute(validation);
      expect(f.outputs).toEqual({});
    },
  );
});
