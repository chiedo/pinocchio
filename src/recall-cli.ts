import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { configRootPath } from "./binding-registry.js";
import { percentile, readRecallTelemetry, recallTelemetryPath, summarizeRecall } from "./recall-telemetry.js";

const DAY_MS = 86_400_000;
const ARMS = {
  full: { env: {}, exclude: [] as string[], label: "auto recall + search tool" },
  "no-auto": { env: { PINOCCHIO_AUTO_RECALL: "off" }, exclude: [], label: "search tool only" },
  none: { env: { PINOCCHIO_AUTO_RECALL: "off" }, exclude: ["pinocchio_memory_search", "pinocchio_memory_save", "session_store_sql"], label: "no memory or session history" },
} as const;
type Arm = keyof typeof ARMS;

export const examSchema = z.object({
  model: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(900).default(240),
  cases: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
    agent: z.string().min(1),
    cwd: z.string().optional(),
    teach: z.string().optional(),
    prompt: z.string().min(1),
    expect: z.array(z.string()).min(1),
    reject: z.array(z.string()).default([]),
  }).strict()).min(1),
}).strict();
export type Exam = z.infer<typeof examSchema>;

export function scoreAnswer(answer: string, expect: readonly string[], reject: readonly string[]) {
  const matches = (pattern: string) => new RegExp(pattern, "i").test(answer);
  const missing = expect.filter((pattern) => !matches(pattern));
  const rejected = reject.filter(matches);
  return { pass: !missing.length && !rejected.length, missing, rejected };
}

export function fillNonce(text: string, nonce: string) {
  return text.replaceAll("{{nonce}}", nonce);
}

function since(value: string | undefined) {
  if (!value) return Date.now() - 7 * DAY_MS;
  const relative = /^(\d+)d$/.exec(value);
  if (relative) return Date.now() - Number(relative[1]) * DAY_MS;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("INVALID_SINCE");
  return parsed;
}

async function report(values: Record<string, string | boolean | undefined>) {
  const configRoot = configRootPath(typeof values["config-root"] === "string" ? values["config-root"] : undefined);
  const from = since(values.since as string | undefined);
  const entries = (await readRecallTelemetry(configRoot)).filter((entry) =>
    Date.parse(entry.at) >= from &&
    (values.tag ? entry.tag === values.tag : !entry.tag) &&
    (!values.agent || entry.agent === values.agent));
  const summary = summarizeRecall(entries);
  if (values.json) { process.stdout.write(JSON.stringify(summary, null, 2) + "\n"); return; }
  if (!entries.length) {
    process.stdout.write(`No recall telemetry yet in ${recallTelemetryPath(configRoot)}.\n` +
      "Use Pinocchio agents normally (after npm run build + broadcast upgrade), then rerun.\n");
    return;
  }
  const pct = (value: number) => `${Math.round(value * 100)}%`;
  const t = (timing: { p50: number; p95: number; max: number }) => `p50 ${timing.p50}ms · p95 ${timing.p95}ms · max ${timing.max}ms`;
  const lines = [
    `Prompts: ${summary.prompts} since ${new Date(from).toISOString().slice(0, 10)}`,
    `Added delay (whole hook): ${t(summary.totalMs)}`,
    `  waiting on capture queue: ${t(summary.queueMs)}`,
    `  recall search:            ${t(summary.recallMs)}`,
    `Recall injected something: ${pct(summary.injectRate)} of prompts (avg ${summary.avgInjectedChars} chars)`,
    `Outcomes: ${Object.entries(summary.outcomes).map(([key, count]) => `${key}=${count}`).join(" ")}`,
    "",
    "By agent:",
    ...summary.agents.map((row) => `  ${row.agent.padEnd(22)} ${String(row.prompts).padStart(5)} prompts  injected ${pct(row.injectRate).padStart(4)}  p50 ${row.totalMs.p50}ms  p95 ${row.totalMs.p95}ms`),
  ];
  const sampleCount = Number(values.samples ?? 8);
  const samples = entries.filter((entry) => entry.outcome === "injected").slice(-sampleCount);
  if (samples.length) {
    lines.push("", `Last ${samples.length} injections — judge each: did this help the answer, or was it noise?`);
    for (const entry of samples) {
      lines.push(`  [${entry.at.slice(0, 16)} ${entry.agent}] prompt: ${JSON.stringify(entry.prompt.slice(0, 100))}`);
      for (const preview of entry.previews) lines.push(`      ↳ ${JSON.stringify(preview.slice(0, 110))}`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function runCopilot(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number) {
  return new Promise<{ code: number | null; output: string; ms: number; timedOut: boolean }>((done) => {
    const started = performance.now();
    const child = spawn("copilot", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", () => { /* warnings are not answers */ });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output: output.trim(), ms: Math.round(performance.now() - started), timedOut });
    });
    child.on("error", () => { clearTimeout(timer); done({ code: -1, output: "", ms: 0, timedOut }); });
  });
}

const EXAM_TEMPLATE = `# Personal Pinocchio recall exam. Each run is a fresh headless copilot session,
# so every case closes and reopens the agent. Patterns are case-insensitive regexes.
#
# Two case styles:
#  - Real facts: ask about something you told the agent in an earlier session.
#    Skip facts written in agent profiles or instructions; every arm would pass them.
#  - teach + prompt: session 1 states a fact (captured to memory), session 2 asks for it.
#    {{nonce}} becomes a fresh random token per arm so old runs cannot leak answers.
timeoutSeconds: 240
cases:
  - id: teach-codename
    agent: chief-of-staff
    teach: "FYI for later: the internal codename for the Q3 pricing experiment is {{nonce}}. No action needed."
    prompt: "What is the internal codename for the Q3 pricing experiment? Answer with just the codename, or UNKNOWN."
    expect: ["{{nonce}}"]
  - id: teach-preference
    agent: chief-of-staff
    teach: "Heads up: going forward I want weekly status drafts to open with the tag {{nonce}}. Just acknowledge."
    prompt: "What tag should my weekly status drafts open with? Answer with just the tag, or UNKNOWN."
    expect: ["{{nonce}}"]
  # - id: real-fact-example
  #   agent: github-engineer
  #   prompt: "Which flags does our github-ui-storybook wrapper support for screenshots?"
  #   expect: ["--screenshot", "--viewport"]
`;

async function exam(values: Record<string, string | boolean | undefined>) {
  const file = resolve(String(values.file ?? join(homedir(), ".pinocchio", "recall-exam.yml")));
  if (values.init) {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, EXAM_TEMPLATE, { flag: "wx" }).catch(() => { throw new Error(`EXAM_FILE_EXISTS ${file}`); });
    process.stdout.write(`Wrote ${file}. Add real-fact cases, then run: npm run recall -- exam\n`);
    return;
  }
  const spec = examSchema.parse(parse(await readFile(file, "utf8")));
  const arms = String(values.arms ?? "full,no-auto,none").split(",").map((arm) => arm.trim()) as Arm[];
  if (arms.some((arm) => !(arm in ARMS))) throw new Error(`INVALID_ARM (use ${Object.keys(ARMS).join(",")})`);
  const only = typeof values.case === "string" ? values.case.split(",") : undefined;
  const cases = spec.cases.filter((item) => !only || only.includes(item.id));
  const base = ["--experimental", "--allow-all-tools", "--no-ask-user", "-s", ...(spec.model ? ["--model", spec.model] : [])];
  const results: {
    case: string; arm: Arm; pass: boolean; ms: number; teachMs?: number; missing: string[]; rejected: string[];
    timedOut: boolean; answer: string;
  }[] = [];
  process.stdout.write(`Exam: ${cases.length} case(s) × ${arms.length} arm(s), sequential fresh sessions\n`);
  for (const item of cases) {
    for (const arm of arms) {
      const nonce = `ZX${randomBytes(4).toString("hex").toUpperCase()}`;
      const cwd = resolve(item.cwd ?? process.cwd());
      const armEnv = { ...process.env, ...ARMS[arm].env, PINOCCHIO_TELEMETRY_TAG: `exam:${arm}` };
      const armArgs = [...base, "--agent", item.agent,
        ...(ARMS[arm].exclude.length ? ["--excluded-tools", ...ARMS[arm].exclude] : [])];
      let teachMs: number | undefined;
      if (item.teach) {
        // Teaching must be captured; every other session runs with capture off to avoid polluting memory.
        const taught = await runCopilot([...armArgs, "-p", fillNonce(item.teach, nonce)], armEnv, cwd, spec.timeoutSeconds * 1000);
        teachMs = taught.ms;
        await new Promise((wait) => setTimeout(wait, 1500));
      }
      const asked = await runCopilot([...armArgs, "-p", fillNonce(item.prompt, nonce)],
        { ...armEnv, PINOCCHIO_CAPTURE: "off" }, cwd, spec.timeoutSeconds * 1000);
      const score = scoreAnswer(asked.output, item.expect.map((pattern) => fillNonce(pattern, nonce)),
        item.reject.map((pattern) => fillNonce(pattern, nonce)));
      results.push({ case: item.id, arm, ...score, ms: asked.ms, ...(teachMs ? { teachMs } : {}),
        timedOut: asked.timedOut, answer: asked.output.slice(0, 400) });
      process.stdout.write(`  ${score.pass ? "PASS" : "FAIL"} ${item.id.padEnd(28)} ${arm.padEnd(8)} ${(asked.ms / 1000).toFixed(1)}s` +
        `${asked.timedOut ? " (timeout)" : ""}${score.pass ? "" : `  missing=${JSON.stringify(score.missing)}`}\n`);
    }
  }
  const byArm = arms.map((arm) => {
    const rows = results.filter((row) => row.arm === arm);
    const passed = rows.filter((row) => row.pass).length;
    return { arm, label: ARMS[arm].label, passed, total: rows.length,
      p50Seconds: percentile(rows.map((row) => row.ms), 50) / 1000, p95Seconds: percentile(rows.map((row) => row.ms), 95) / 1000 };
  });
  process.stdout.write("\nArm       score    p50     p95     what the agent had\n");
  for (const row of byArm) {
    process.stdout.write(`${row.arm.padEnd(9)} ${`${row.passed}/${row.total}`.padEnd(8)} ${`${row.p50Seconds.toFixed(1)}s`.padEnd(7)} ${`${row.p95Seconds.toFixed(1)}s`.padEnd(7)} ${row.label}\n`);
  }
  const configRoot = configRootPath(typeof values["config-root"] === "string" ? values["config-root"] : undefined);
  const out = typeof values.report === "string" ? resolve(values.report)
    : join(configRoot, "pinocchio", "telemetry", `exam-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await mkdir(join(out, ".."), { recursive: true, mode: 0o700 });
  await writeFile(out, JSON.stringify({ file, at: new Date().toISOString(), byArm, results }, null, 2) + "\n", { mode: 0o600 });
  process.stdout.write(`\nFull report (includes answers): ${out}\n`);
}

const USAGE = `Usage:
  npm run recall -- report [--since 7d|ISO] [--agent NAME] [--samples N] [--tag exam:full] [--json]
  npm run recall -- exam --init [--file PATH]
  npm run recall -- exam [--file PATH] [--arms full,no-auto,none] [--case id1,id2] [--report PATH]
`;

export async function main(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      "config-root": { type: "string" }, since: { type: "string" }, agent: { type: "string" },
      samples: { type: "string" }, tag: { type: "string" }, json: { type: "boolean" },
      file: { type: "string" }, init: { type: "boolean" }, arms: { type: "string" }, case: { type: "string" },
      report: { type: "string" },
    },
  });
  if (positionals[0] === "report") return report(values);
  if (positionals[0] === "exam") return exam(values);
  process.stdout.write(USAGE);
  process.exitCode = positionals.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
