import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fillNonce, scoreAnswer } from "../src/recall-cli.js";
import { readRecallTelemetry, recallSwitches, recallTelemetryPath, recordRecall, summarizeRecall } from "../src/recall-telemetry.js";
import type { RecallTelemetryEntry } from "../src/recall-telemetry.js";

const entry = (agent: string, outcome: RecallTelemetryEntry["outcome"], totalMs: number): RecallTelemetryEntry => ({
  at: "2026-12-08T00:00:00.000Z", agent, outcome, mode: outcome === "injected" ? "topic" : "none", totalMs,
  startMs: 0, queueMs: 0, ownerMs: 0, recallMs: totalMs, snippets: outcome === "injected" ? 1 : 0,
  injectedChars: outcome === "injected" ? 100 : 0, records: [], prompt: "p", previews: [],
});

test("recall telemetry appends private lines and summarizes delay and inject rate per agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pinocchio-telemetry-"));
  for (const row of [entry("a", "injected", 100), entry("a", "empty", 300), entry("b", "disabled", 20)]) {
    await recordRecall(root, row);
  }
  assert.equal((await stat(recallTelemetryPath(root))).mode & 0o777, 0o600);
  const summary = summarizeRecall(await readRecallTelemetry(root));
  assert.equal(summary.prompts, 3);
  assert.equal(summary.injectRate, 1 / 3);
  assert.deepEqual(summary.totalMs, { p50: 100, p95: 300, max: 300 });
  assert.deepEqual(summary.agents.map((row) => [row.agent, row.prompts, row.injected]), [["a", 2, 1], ["b", 1, 0]]);
});

test("recall switches default on and accept explicit off values", () => {
  assert.deepEqual(recallSwitches({}), { autoRecall: true, capture: true, telemetry: true, tag: undefined });
  assert.deepEqual(recallSwitches({ PINOCCHIO_AUTO_RECALL: "off", PINOCCHIO_CAPTURE: "0", PINOCCHIO_TELEMETRY: "false",
    PINOCCHIO_TELEMETRY_TAG: "exam:full" }), { autoRecall: false, capture: false, telemetry: false, tag: "exam:full" });
});

test("exam scoring requires every expected pattern and no rejected pattern", () => {
  const expect = [fillNonce("{{nonce}}", "ZX12AB")];
  assert.equal(scoreAnswer("The codename is zx12ab.", expect, []).pass, true);
  assert.deepEqual(scoreAnswer("UNKNOWN", expect, []).missing, ["ZX12AB"]);
  assert.deepEqual(scoreAnswer("ZX12AB or maybe ZX99", expect, ["ZX99"]).rejected, ["ZX99"]);
});
