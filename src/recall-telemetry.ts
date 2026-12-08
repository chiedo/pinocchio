import { constants } from "node:fs";
import { mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";

// Local-only, best-effort timing log used to judge whether automatic recall earns its latency.
export const RECALL_TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;

export type RecallOutcome = "injected" | "empty" | "skipped" | "disabled" | "no_owner" | "error";
export interface RecallStats {
  mode?: "recent" | "topic";
  snippets?: number;
  records?: string[];
  previews?: string[];
}
export interface RecallTelemetryEntry {
  at: string;
  tag?: string;
  agent: string;
  outcome: RecallOutcome;
  mode: "recent" | "topic" | "none";
  totalMs: number;
  startMs: number;
  queueMs: number;
  ownerMs: number;
  recallMs: number;
  snippets: number;
  injectedChars: number;
  records: string[];
  prompt: string;
  previews: string[];
}

export function recallSwitches(env: NodeJS.ProcessEnv = process.env) {
  const off = (name: string) => /^(0|off|false|no)$/i.test(env[name] ?? "");
  return {
    autoRecall: !off("PINOCCHIO_AUTO_RECALL"),
    capture: !off("PINOCCHIO_CAPTURE"),
    telemetry: !off("PINOCCHIO_TELEMETRY"),
    tag: env.PINOCCHIO_TELEMETRY_TAG?.slice(0, 40) || undefined,
  };
}

export function recallTelemetryPath(configRoot: string) {
  return join(configRoot, "pinocchio", "telemetry", "recall.jsonl");
}

export async function recordRecall(configRoot: string, entry: RecallTelemetryEntry) {
  try {
    const path = recallTelemetryPath(configRoot);
    await mkdir(join(configRoot, "pinocchio", "telemetry"), { recursive: true, mode: 0o700 });
    try {
      if ((await stat(path)).size > RECALL_TELEMETRY_MAX_BYTES) await rename(path, `${path}.1`);
    } catch { /* first write */ }
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { await file.write(JSON.stringify(entry) + "\n"); } finally { await file.close(); }
  } catch { /* telemetry must never affect a prompt */ }
}

export async function readRecallTelemetry(configRoot: string) {
  const path = recallTelemetryPath(configRoot);
  const entries: RecallTelemetryEntry[] = [];
  for (const file of [`${path}.1`, path]) {
    let text = "";
    try { text = await readFile(file, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line) as RecallTelemetryEntry); } catch { /* skip torn line */ }
    }
  }
  return entries;
}

export function percentile(values: readonly number[], p: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

function timing(values: readonly number[]) {
  return { p50: percentile(values, 50), p95: percentile(values, 95), max: values.length ? Math.max(...values) : 0 };
}

export function summarizeRecall(entries: readonly RecallTelemetryEntry[]) {
  const outcomes: Partial<Record<RecallOutcome, number>> = {};
  for (const entry of entries) outcomes[entry.outcome] = (outcomes[entry.outcome] ?? 0) + 1;
  const agents = [...new Set(entries.map((entry) => entry.agent || "(none)"))].sort().map((agent) => {
    const rows = entries.filter((entry) => (entry.agent || "(none)") === agent);
    const injected = rows.filter((entry) => entry.outcome === "injected").length;
    return { agent, prompts: rows.length, injected, injectRate: rows.length ? injected / rows.length : 0,
      totalMs: timing(rows.map((entry) => entry.totalMs)) };
  });
  const injected = entries.filter((entry) => entry.outcome === "injected");
  return {
    prompts: entries.length,
    outcomes,
    injectRate: entries.length ? injected.length / entries.length : 0,
    totalMs: timing(entries.map((entry) => entry.totalMs)),
    queueMs: timing(entries.map((entry) => entry.queueMs)),
    recallMs: timing(entries.map((entry) => entry.recallMs)),
    avgInjectedChars: injected.length ? Math.round(injected.reduce((sum, entry) => sum + entry.injectedChars, 0) / injected.length) : 0,
    agents,
  };
}
