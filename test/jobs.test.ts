import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CopilotSession } from "@github/copilot-sdk";
import { registerBinding } from "../src/binding-registry.js";
import {
  extensionJobsToolInputSchema,
  handleJobsTool,
  JOBS_TOOL,
  jobsErrorRepair,
  jobsToolInputSchema,
} from "../src/jobs.js";
import {
  githubJobSourceSchema,
  NON_PINOCCHIO_JOB_HEADER,
  parseGitHubJobLocator,
  parseRepositoryJobDefinition,
  repositoryJobSchema,
  sourcePolicyAllows,
} from "../src/local-job-sources.js";
import type {
  GitHubJobSource,
  ResolvedRepositoryJob,
} from "../src/local-job-sources.js";
import {
  formatLocalJobResultNotices,
  LocalJobs,
  nextCronOccurrence,
} from "../src/local-jobs.js";
import { JobsStore } from "../src/jobs-store.js";

test("unified jobs input exposes local and cloud jobs", () => {
  assert.equal(JOBS_TOOL, "pinocchio_jobs");
  const preview = jobsToolInputSchema.parse({
    action: "preview",
    backend: "cloud",
    repository: "example/research-jobs",
    id: "release-summary",
    prompt: "Summarize approved sources.",
    cron: "15 10 * * 1-5",
  });
  assert.equal(preview.backend, "cloud");
  assert.equal(preview.repository, "example/research-jobs");
  const local = jobsToolInputSchema.parse({
    action: "preview",
    backend: "local",
    id: "feedback-summary",
    prompt: "Summarize feedback.",
    cron: "0 10 * * 1-5",
    timezone: "America/New_York",
    workingDirectory: "/tmp",
  });
  assert.equal(local.backend, "local");
  assert.equal(
    nextCronOccurrence(
      "0 10 * * 1-5",
      "America/New_York",
      new Date("2026-09-16T13:00:00Z"),
    ).toISOString(),
    "2026-09-16T14:00:00.000Z",
  );
  const sourced = jobsToolInputSchema.parse({
    action: "preview",
    backend: "local",
    definition: "github://github/example-jobs/.pinocchio/jobs/feedback.yml?ref=main",
    workingDirectory: "/tmp",
  });
  assert.equal(sourced.definition?.includes("github/example-jobs"), true);
  assert.match(
    JSON.stringify(extensionJobsToolInputSchema),
    /GitHub locator for a YAML local-job definition/,
  );
  assert.match(
    jobsErrorRepair("INVALID_JOB_SOURCE_DEFINITION") ?? "",
    /Markdown prompt file alone is not a job definition/,
  );
});

test("repository-backed local job locators and policies are constrained", () => {
  assert.match(
    NON_PINOCCHIO_JOB_HEADER,
    /docs\/NON-PINOCCHIO-JOBS\.md/,
  );
  assert.deepEqual(repositoryJobSchema.parse({
    version: 1,
    id: "feedback",
    prompt: "Summarize feedback.",
  }), {
    version: 1,
    id: "feedback",
    execution: {
      "working-directory": "subscriber",
      "required-tools": [],
      "timeout-minutes": 30,
    },
    prompt: "Summarize feedback.",
  });
  assert.deepEqual(
    parseGitHubJobLocator(
      "github://github/example-jobs/.pinocchio/jobs/feedback.yml?ref=main",
    ),
    {
      locator: "github://github/example-jobs/.pinocchio/jobs/feedback.yml?ref=main",
      repository: "github/example-jobs",
      ref: "main",
      path: ".pinocchio/jobs/feedback.yml",
    },
  );
  assert.throws(() =>
    parseGitHubJobLocator(
      "github://github/example-jobs/../private.yml?ref=main",
    ));
  assert.throws(
    () => parseRepositoryJobDefinition("# Markdown prompt only"),
    /INVALID_JOB_SOURCE_DEFINITION/,
  );
  assert.equal(parseRepositoryJobDefinition([
    NON_PINOCCHIO_JOB_HEADER,
    "",
    "version: 1",
    "id: portable-job",
    "prompt: Run the portable job.",
    "",
  ].join("\n")).id, "portable-job");
  const source: GitHubJobSource = {
    kind: "github",
    locator: "github://github/example-jobs/job.yml?ref=main",
    repository: "github/example-jobs",
    ref: "main",
    path: "job.yml",
    resolvedCommit: "a".repeat(40),
    definitionFingerprint: "b".repeat(64),
    lastSyncedAt: "2026-09-18T12:00:00.000Z",
    checkoutDirectory: "/tmp/source",
    workingDirectoryMode: "subscriber",
    automaticExecutionAllowed: true,
    allowedTools: ["view"],
    maximumTimeoutMinutes: 30,
    maximumAiCredits: 50,
  };
  const resolved: ResolvedRepositoryJob = {
    id: "feedback",
    prompt: "Summarize feedback.",
    cron: "0 10 * * 1-5",
    timezone: "UTC",
    requiredTools: ["view"],
    timeoutMinutes: 20,
    maxAiCredits: 40,
    workingDirectoryMode: "subscriber",
    sourceDirectory: "/tmp/source",
    source: {
      kind: "github",
      locator: source.locator,
      repository: source.repository,
      ref: source.ref,
      path: source.path,
      resolvedCommit: source.resolvedCommit,
      definitionFingerprint: source.definitionFingerprint,
      lastSyncedAt: source.lastSyncedAt,
      checkoutDirectory: source.checkoutDirectory,
    },
  };
  assert.equal(sourcePolicyAllows(source, resolved), true);
  assert.equal(sourcePolicyAllows(source, {
    ...resolved,
    requiredTools: ["view", "slack-slack_search_public"],
  }), false);
  const { maxAiCredits: _maxAiCredits, ...withoutAiLimit } = resolved;
  assert.equal(sourcePolicyAllows(source, {
    ...withoutAiLimit,
  }), false);
  assert.equal(sourcePolicyAllows({
    ...source,
    automaticExecutionAllowed: false,
  }, resolved), false);
  const { cron: _cron, ...manualResolved } = resolved;
  assert.equal(sourcePolicyAllows({
    ...source,
    automaticExecutionAllowed: false,
  }, manualResolved), true);
  const {
    automaticExecutionAllowed: _automaticExecutionAllowed,
    ...legacySource
  } = source;
  assert.equal(
    githubJobSourceSchema.parse(legacySource).automaticExecutionAllowed,
    true,
  );
});

test("job storage records repository source revisions on runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pinocchio-source-store-"));
  try {
    const store = await JobsStore.open(join(root, ".copilot"));
    try {
      const source: GitHubJobSource = {
        kind: "github",
        locator: "github://github/example-jobs/job.yml?ref=main",
        repository: "github/example-jobs",
        ref: "main",
        path: "job.yml",
        resolvedCommit: "a".repeat(40),
        definitionFingerprint: "b".repeat(64),
        lastSyncedAt: "2026-09-18T12:00:00.000Z",
        checkoutDirectory: "/tmp/source",
        workingDirectoryMode: "subscriber",
        automaticExecutionAllowed: false,
        allowedTools: ["view"],
        maximumTimeoutMinutes: 30,
      };
      const job = store.putJob({
        uid: "source-job",
        ownerBindingId: "owner",
        ownerFingerprint: "fingerprint",
        ownerAgent: "agent",
        ownerScope: "global",
        slug: "source-job",
        backend: "local",
        revision: 1,
        prompt: "Run the job.",
        cron: "",
        timezone: "UTC",
        workingDirectory: "/tmp",
        requiredTools: ["view"],
        timeoutMinutes: 30,
        source,
        state: "enabled",
        approvalFingerprint: "approval",
        createdAt: "2026-09-18T12:00:00.000Z",
        updatedAt: "2026-09-18T12:00:00.000Z",
      });
      assert.equal(job?.source?.resolvedCommit, source.resolvedCommit);
      assert.equal(store.dueJobs("owner", "9999-12-31T23:59:59.999Z").length, 0);
      const run = store.claimRun(job!, "manual:source", "session");
      assert.equal(run?.sourceCommit, source.resolvedCommit);
      assert.equal(
        run?.definitionFingerprint,
        source.definitionFingerprint,
      );
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("local jobs preview, publish and run through the native task API", async () => {
  const root = await mkdtemp(join(tmpdir(), "pinocchio-local-jobs-"));
  try {
    const configRoot = join(root, ".copilot");
    const agents = join(configRoot, "agents");
    const work = join(root, "work");
    await mkdir(agents, { recursive: true, mode: 0o700 });
    await mkdir(work, { mode: 0o700 });
    const profile = join(agents, "local-agent.agent.md");
    await writeFile(profile, [
      "---",
      "name: local-agent",
      "description: Local job test",
      "tools: [view, pinocchio_memory_search, pinocchio_memory_save, pinocchio_jobs]",
      "---",
      "Complete local jobs.",
      "",
    ].join("\n"), { mode: 0o600 });
    const reference = await registerBinding({
      configRoot,
      definitionPath: profile,
      origin: "user",
      originRoot: agents,
      scope: { kind: "global" },
    });
    let taskStatus: "running" | "idle" | "completed" | "failed" = "running";
    let taskId = 0;
    let currentTaskId = "";
    let taskResult: string | undefined;
    let taskLatestResponse: string | undefined;
    let lastPrompt = "";
    let sourceCalls = 0;
    let sourceShouldFail = false;
    const resolveSource = async (locator: string): Promise<ResolvedRepositoryJob> => {
      sourceCalls++;
      if (sourceShouldFail) {
        throw Object.assign(new Error("JOB_SOURCE_SYNC_FAILED"), {
          code: "JOB_SOURCE_SYNC_FAILED",
        });
      }
      const revision = sourceCalls.toString(16).padStart(40, "0");
      return {
        id: "interactive-feedback",
        prompt: "Collect feedback after interactive login.",
        timezone: "UTC",
        requiredTools: ["view"],
        timeoutMinutes: 10,
        workingDirectoryMode: "subscriber",
        sourceDirectory: join(root, "source"),
        source: {
          kind: "github",
          locator,
          repository: "github/example-jobs",
          ref: "main",
          path: ".pinocchio/jobs/interactive-feedback.yml",
          resolvedCommit: revision,
          definitionFingerprint: revision.padStart(64, "0"),
          lastSyncedAt: new Date().toISOString(),
          checkoutDirectory: join(root, "source", revision),
        },
      };
    };
    const fakeSession = {
      sessionId: "local-session",
      rpc: {
        tools: {
          getCurrentMetadata: async () => ({
            tools: [{ name: "view" }],
          }),
        },
        tasks: {
          startAgent: async ({ prompt }: { prompt: string }) => {
            lastPrompt = prompt;
            currentTaskId = `native-task-${++taskId}`;
            return { agentId: currentTaskId };
          },
          list: async () => ({
            tasks: [{
              type: "agent",
              id: currentTaskId,
              toolCallId: "tool-1",
              description: "Local job test",
              status: taskStatus,
              startedAt: "2026-09-16T14:00:00Z",
              agentType: "local-agent",
              prompt: "test",
              result: taskResult,
              latestResponse: taskLatestResponse,
            }],
          }),
          cancel: async () => ({ cancelled: true }),
        },
      },
    } as unknown as CopilotSession;
    const store = await JobsStore.open(configRoot);
    const local = new LocalJobs(store, fakeSession, resolveSource);
    try {
      local.setActiveOwner(reference, "local-agent");
      const preview = await local.preview(reference, {
        id: "daily-summary",
        prompt: "Summarize approved inputs.",
        cron: "0 10 * * 1-5",
        timezone: "America/New_York",
        workingDirectory: work,
        requiredTools: ["view"],
        timeoutMinutes: 10,
      });
      const published = await local.publish(
        reference,
        preview.draftId,
        preview.approvalToken,
      );
      assert.equal(published.status, "published");
      await assert.rejects(
        handleJobsTool(reference, {
          action: "preview",
          backend: "local",
          definition:
            "github://github/example-jobs/.pinocchio/jobs/feedback.yml?ref=main",
          cron: "0 10 * * 1-5",
        }, undefined, local),
        /JOB_SOURCE_CONFIGURATION_CONFLICT/,
      );
      const started = await local.run(reference, "daily-summary");
      assert.equal(started?.status, "running");
      assert.equal(started?.runtimeTaskId, "native-task-1");
      taskStatus = "completed";
      taskResult = "Completed local work.";
      await local.reconcile("native-task-1");
      const latest = local.latest(reference, "daily-summary", true);
      assert.equal(latest.status, "ready");
      if (latest.status !== "ready") throw new Error("LOCAL_RESULT_MISSING");
      assert.equal(latest.outcome, "succeeded");
      assert.equal(latest.result, "Completed local work.");

      taskStatus = "idle";
      taskResult = undefined;
      taskLatestResponse = "Completed from an idle agent turn.";
      const idleStarted = await local.run(reference, "daily-summary");
      assert.equal(idleStarted?.runtimeTaskId, "native-task-2");
      await local.reconcile("native-task-2");
      const idleLatest = local.latest(reference, "daily-summary", true);
      assert.equal(idleLatest.status, "ready");
      if (idleLatest.status !== "ready") throw new Error("LOCAL_RESULT_MISSING");
      assert.equal(idleLatest.outcome, "succeeded");
      assert.equal(idleLatest.result, "Completed from an idle agent turn.");

      taskLatestResponse = undefined;
      const emptyIdleStarted = await local.run(reference, "daily-summary");
      assert.equal(emptyIdleStarted?.runtimeTaskId, "native-task-3");
      await local.reconcile("native-task-3");
      const emptyIdleLatest = local.latest(reference, "daily-summary", true);
      assert.equal(emptyIdleLatest.status, "ready");
      if (emptyIdleLatest.status !== "ready") throw new Error("LOCAL_RESULT_MISSING");
      assert.equal(emptyIdleLatest.outcome, "failed");
      assert.equal(emptyIdleLatest.errorCode, "REQUIRED_OUTPUT_MISSING");

      taskStatus = "completed";
      taskResult = " \nPINOCCHIO_LOCAL_JOB_NOOP\n ";
      const noop = await local.run(reference, "daily-summary");
      await local.reconcile(noop!.runtimeTaskId);
      const savedNoop = store.getRun(noop!.runId);
      assert.equal(savedNoop?.status, "succeeded");
      assert.equal(savedNoop?.result, "PINOCCHIO_LOCAL_JOB_NOOP");
      assert.ok(savedNoop?.readAt);
      assert.equal(local.claimResultNotices(reference), undefined);
      assert.equal(store.unreadRuns(reference.bindingId).length, 0);

      taskResult = "PINOCCHIO_LOCAL_JOB_NOOP\nAdditional information";
      const report = await local.run(reference, "daily-summary");
      assert.match(lastPrompt, /Completed from an idle agent turn\./);
      assert.doesNotMatch(lastPrompt, /PINOCCHIO_LOCAL_JOB_NOOP/);
      await local.reconcile(report!.runtimeTaskId);
      const notice = local.claimResultNotices(reference);
      assert.deepEqual(notice?.runs.map((run) => run.runId), [report!.runId]);
      local.completeResultNotices(notice!);

      taskStatus = "failed";
      taskResult = "PINOCCHIO_LOCAL_JOB_NOOP";
      const failedNoop = await local.run(reference, "daily-summary");
      await local.reconcile(failedNoop!.runtimeTaskId);
      const failureNotice = local.claimResultNotices(reference);
      assert.deepEqual(failureNotice?.runs.map((run) => run.runId), [failedNoop!.runId]);
      assert.equal(failureNotice?.runs[0]?.status, "failed");
      local.completeResultNotices(failureNotice!);

      const manualPreview = await local.preview(reference, {
        definition:
          "github://github/example-jobs/.pinocchio/jobs/interactive-feedback.yml?ref=main",
        workingDirectory: work,
      });
      assert.equal(manualPreview.exactJob.schedule, undefined);
      assert.equal(manualPreview.exactJob.nextDueAt, undefined);
      const manualPublished = await local.publish(
        reference,
        manualPreview.draftId,
        manualPreview.approvalToken,
      );
      assert.equal(manualPublished.status, "published");
      const manualInspection = local.inspect(reference, "interactive-feedback");
      assert.equal(manualInspection.schedule, null);
      assert.equal(manualInspection.nextDueAt, undefined);
      assert.equal(store.dueJobs(
        reference.bindingId,
        "9999-12-31T23:59:59.999Z",
      ).some((job) => job.slug === "interactive-feedback"), false);

      sourceShouldFail = true;
      await assert.rejects(
        local.run(reference, "interactive-feedback"),
        /JOB_SOURCE_SYNC_FAILED/,
      );
      assert.equal(local.history(reference, "interactive-feedback").length, 0);

      sourceShouldFail = false;
      taskStatus = "running";
      taskResult = undefined;
      const manualStarted = await local.run(reference, "interactive-feedback");
      assert.equal(manualStarted?.status, "running");
      assert.equal(manualStarted?.sourceCommit, sourceCalls.toString(16).padStart(40, "0"));
      assert.equal(
        manualStarted?.definitionFingerprint,
        sourceCalls.toString(16).padStart(64, "0"),
      );
    } finally {
      await local.close();
      store.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("local result notices route to the owner once and retry after failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "pinocchio-local-notices-"));
  try {
    const store = await JobsStore.open(join(root, ".copilot"));
    try {
      const putJob = (uid: string, owner: string) => store.putJob({
        uid,
        ownerBindingId: owner,
        ownerFingerprint: "fingerprint",
        ownerAgent: "agent",
        ownerScope: "global",
        slug: uid,
        backend: "local",
        revision: 1,
        prompt: "Report.",
        cron: "",
        timezone: "UTC",
        workingDirectory: "/tmp",
        requiredTools: [],
        timeoutMinutes: 30,
        state: "enabled",
        approvalFingerprint: "approval",
        createdAt: "2026-12-07T10:00:00.000Z",
        updatedAt: "2026-12-07T10:00:00.000Z",
      })!;
      const completedAt = "2026-12-07T11:20:00.000Z";
      const finish = (
        job: ReturnType<typeof putJob>,
        key: string,
        status: "succeeded" | "failed",
        result?: string,
      ) => {
        const run = store.claimRun(job, key, "host-session")!;
        return store.updateRun(run.runId, {
          status,
          completedAt,
          ...(result ? { result } : {}),
          ...(status === "failed" ? { errorCode: "LOCAL_JOB_FAILED" } : {}),
        })!;
      };
      const owned = putJob("daily-report", "owner");
      const unrelated = putJob("other-report", "other-owner");
      const succeeded = finish(owned, "a", "succeeded", "## Report\n- shipped");
      const failed = finish(owned, "b", "failed");
      finish(unrelated, "c", "succeeded", "Not yours.");
      const options = (sessionId: string, minutes: number) => ({
        ownerBindingId: "owner",
        sessionId,
        now: new Date(Date.parse(completedAt) + minutes * 60_000),
        claimMs: 5 * 60_000,
        hostGraceMs: 2 * 60_000,
        maximumAgeMs: 24 * 60 * 60_000,
        limit: 5,
      });

      assert.equal(store.claimResultNotices(options("other-session", 1)), undefined);
      const claim = store.claimResultNotices(options("host-session", 1));
      assert.deepEqual(
        claim?.runs.map((run) => run.runId).sort(),
        [succeeded.runId, failed.runId].sort(),
      );
      assert.equal(store.claimResultNotices(options("host-session", 1)), undefined);
      assert.equal(store.claimResultNotices(options("other-session", 3)), undefined);

      const notice = formatLocalJobResultNotices(claim!);
      assert.match(notice.prompt, /daily-report run .*: failed .*LOCAL_JOB_FAILED/);
      assert.match(notice.prompt, /## Report\n- shipped/);
      assert.match(notice.prompt, /keeping the format and sections the job requires/);
      assert.doesNotMatch(notice.prompt, /Not yours/);

      assert.equal(store.releaseResultNotices(claim!.claimId, "SEND_FAILED", options("x", 2).now), 2);
      assert.equal(store.getRun(succeeded.runId)?.noticeError, "SEND_FAILED");
      assert.equal(store.claimResultNotices(options("other-session", 2.2)), undefined);
      const retry = store.claimResultNotices(options("other-session", 3));
      assert.equal(retry?.runs.length, 2);

      const recovered = store.claimResultNotices(options("host-session", 9));
      assert.equal(recovered?.runs.length, 2);
      assert.equal(
        store.completeResultNotices(recovered!.claimId, [succeeded.runId]),
        2,
      );
      assert.equal(store.completeResultNotices(retry!.claimId, []), 0);
      assert.ok(store.getRun(succeeded.runId)?.notifiedAt);
      assert.ok(store.getRun(succeeded.runId)?.readAt);
      assert.equal(store.getRun(succeeded.runId)?.noticeError, undefined);
      assert.equal(store.claimResultNotices(options("host-session", 20)), undefined);
      assert.equal(store.claimResultNotices({
        ...options("host-session", 20),
        ownerBindingId: "other-owner",
      })?.runs.length, 1);
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
