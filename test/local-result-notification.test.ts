import assert from "node:assert/strict";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  approveAll,
  CopilotClient,
  RuntimeConnection,
  ToolSet,
} from "@github/copilot-sdk";
import { registerBinding } from "../src/binding-registry.js";
import { enroll } from "../src/enrollment.js";
import { JobsStore } from "../src/jobs-store.js";
import { startSyntheticProvider } from "./support/provider.js";
import { createWorkspace } from "./support/workspace.js";
import {
  deferExtension,
  enableExtension,
} from "./support/extensions.js";

test("an idle owning session presents a finished local job report without a user prompt", {
  timeout: 120_000,
}, async () => {
  const workspace = await createWorkspace();
  const provider = await startSyntheticProvider({ textOnly: true });
  const config = await realpath(workspace.config);
  const repository = await realpath(workspace.repository);
  const home = dirname(config);
  const agents = join(config, "agents");
  await rm(join(repository, ".github", "extensions", "pinocchio"), {
    recursive: true,
  });
  await mkdir(agents, { recursive: true, mode: 0o700 });
  const profile = join(agents, "local-notice-agent.agent.md");
  await writeFile(profile, [
    "---",
    "name: local-notice-agent",
    "description: Synthetic local notice agent",
    "tools: [view]",
    "---",
    "Reply briefly.",
    "",
  ].join("\n"), { mode: 0o600 });
  const reference = await registerBinding({
    configRoot: config,
    definitionPath: profile,
    origin: "user",
    originRoot: agents,
    scope: { kind: "global" },
  });
  await enroll(reference);
  const seed = await JobsStore.open(config);
  let runId: string;
  try {
    const now = new Date().toISOString();
    const job = seed.putJob({
      uid: "morning-report",
      ownerBindingId: reference.bindingId,
      ownerFingerprint: reference.fingerprint,
      ownerAgent: "local-notice-agent",
      ownerScope: "global",
      slug: "morning-report",
      backend: "local",
      revision: 1,
      prompt: "Write the morning report.",
      cron: "",
      timezone: "UTC",
      workingDirectory: repository,
      requiredTools: [],
      timeoutMinutes: 10,
      state: "enabled",
      approvalFingerprint: "approval",
      createdAt: now,
      updatedAt: now,
    })!;
    runId = seed.claimRun(job, "scheduled:test")!.runId;
    seed.updateRun(runId, {
      status: "succeeded",
      completedAt: now,
      result: "Automatic morning report body.",
    });
  } finally {
    seed.close();
  }
  Object.assign(workspace.env, {
    HOME: home,
    USERPROFILE: home,
    COPILOT_HOME: config,
    COPILOT_CONFIG_DIR: config,
  });
  const client = new CopilotClient({
    connection: RuntimeConnection.forStdio({
      path: fileURLToPath(
        new URL("../../node_modules/.bin/copilot", import.meta.url),
      ),
    }),
    mode: "empty",
    workingDirectory: repository,
    baseDirectory: config,
    env: workspace.env,
    useLoggedInUser: false,
    logLevel: "none",
  });
  try {
    await client.start();
    const extensionId = await deferExtension(client);
    const session = await client.createSession({
      workingDirectory: repository,
      configDirectory: config,
      enableConfigDiscovery: true,
      requestExtensions: true,
      extensionSdkPath: fileURLToPath(
        new URL(".", import.meta.resolve("@github/copilot-sdk")),
      ),
      enableExperimentalMode: true,
      enableManagedSettings: false,
      model: "synthetic-model",
      provider: {
        type: "openai",
        baseUrl: provider.baseUrl,
        wireApi: "completions",
      },
      availableTools: new ToolSet().addCustom("*").addBuiltIn("view"),
      agent: "local-notice-agent",
      onPermissionRequest: approveAll,
      infiniteSessions: { enabled: false },
    });
    await enableExtension(session, extensionId);
    await session.rpc.tools.initializeAndValidate();
    const deadline = Date.now() + 15_000;
    let events = await session.getEvents();
    while (
      Date.now() < deadline &&
      !events.some((event) => event.type === "assistant.message")
    ) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      events = await session.getEvents();
    }
    const users = events.filter((event) => event.type === "user.message");
    assert.equal(users.length, 1);
    const user = users[0];
    assert.ok(user && user.type === "user.message");
    assert.equal(user.data.content, "Pinocchio local job finished");
    assert.match(
      user.data.transformedContent ?? "",
      /morning-report run .*: succeeded/,
    );
    assert.match(
      user.data.transformedContent ?? "",
      /Automatic morning report body/,
    );
    let delivered: { notifiedAt?: string; readAt?: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const store = await JobsStore.open(config);
      try {
        delivered = store.getRun(runId);
      } finally {
        store.close();
      }
      if (delivered?.notifiedAt && delivered.readAt) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    assert.ok(delivered?.notifiedAt);
    assert.ok(delivered.readAt);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 6_000));
    assert.equal(
      (await session.getEvents()).filter((event) => event.type === "user.message").length,
      1,
    );
    assert.equal(provider.counts().requests, 1);
    await session.disconnect();
  } finally {
    await client.stop();
    await provider.close();
    await workspace.close();
  }
});
