import type { SessionHooks } from "@github/copilot-sdk";
import { MemoryWorker } from "./memory-worker-client.js";
import { CONTEXT_META, EXTENSION_MEMORY_SERVER, EXTENSION_SEARCH_TOOL, MEMORY_DEADLINE_MS, SAVE_TOOL, SEARCH_TOOL, ToolError } from "./memory-protocol.js";
import { conversationEnabled, recallConversation, redactConversation } from "./conversation-memory.js";
import type { ConversationOwner } from "./conversation-memory.js";
import { isRecallFollowup } from "./automatic-recall.js";
import { recallSwitches, recordRecall } from "./recall-telemetry.js";
import type { RecallStats } from "./recall-telemetry.js";

export function createMemoryHooks(configRoot: string, onPrompt?: (input: {
  prompt: string; sessionId: string; workingDirectory: string; startedAt?: number; startMs?: number;
}) => Promise<string | undefined>) {
  const worker = new MemoryWorker();
  let previousRecall: { key: string; prompts: string[] } | undefined;
  const hooks: SessionHooks = {
    async onUserPromptSubmitted(input, invocation) {
      const startedAt = performance.now();
      try {
        await worker.call({
          action: "start", configRoot, root: invocation.sessionId, recipient: input.sessionId,
          stamp: new Date(input.timestamp).toISOString(),
        });
      } catch {
        worker.close();
        const switches = recallSwitches();
        if (switches.telemetry) {
          const ms = Math.round((performance.now() - startedAt) * 10) / 10;
          void recordRecall(configRoot, {
            at: new Date().toISOString(), ...(switches.tag ? { tag: switches.tag } : {}), agent: "", outcome: "error",
            mode: "none", totalMs: ms, startMs: ms, queueMs: 0, ownerMs: 0, recallMs: 0, snippets: 0,
            injectedChars: 0, records: [], prompt: redactConversation(input.prompt).slice(0, 160), previews: [],
          });
        }
        return { additionalContext: "Pinocchio memory context is unavailable. Continue without memory; do not claim a save." };
      }
      if (input.sessionId === invocation.sessionId && onPrompt) {
        try {
          const additionalContext = await onPrompt({ ...input, startedAt, startMs: performance.now() - startedAt });
          if (additionalContext) return { additionalContext };
        } catch {
          process.stderr.write("Pinocchio: CONVERSATION_RECALL_UNAVAILABLE\n");
          return { additionalContext: `Pinocchio automatic conversation recall failed or timed out. If earlier context matters, call ${EXTENSION_SEARCH_TOOL}; do not claim to remember anything you have not retrieved.` };
        }
      }
    },
    async onPreMcpToolCall(input, invocation) {
      if (!input.serverName.startsWith("pinocchio_") || ![SEARCH_TOOL, SAVE_TOOL].includes(input.toolName)) return;
      const deadline = Date.now() + MEMORY_DEADLINE_MS;
      try {
        const ticket = await worker.call({
          action: "ticket", configRoot, root: invocation.sessionId, recipient: input.sessionId,
          call: input.toolCallId ?? "", server: input.serverName, tool: input.toolName,
          directory: input.workingDirectory,
          arguments: input.arguments, deadline,
        }, deadline);
        return { metaToUse: { [CONTEXT_META]: ticket } };
      } catch (error) {
        return { metaToUse: { pinocchioUnavailable: error instanceof ToolError ? error.code : "CONTEXT_UNAVAILABLE" } };
      }
    },
  };
  return {
    hooks,
    health: () => worker.call({ action: "health", configRoot }),
    resetRecall: () => { previousRecall = undefined; },
    recall: async (owner: ConversationOwner, input: { sessionId: string; directory: string; prompt: string }, stats?: RecallStats) => {
      if (!await conversationEnabled(owner.reference)) { previousRecall = undefined; return ""; }
      const key = JSON.stringify([input.sessionId, owner.reference.bindingId, input.directory]);
      const previousPrompts = previousRecall?.key === key ? previousRecall.prompts : [];
      const prompt = redactConversation(input.prompt).slice(0, 800);
      previousRecall = { key, prompts: [...(isRecallFollowup(prompt) ? previousPrompts : []), prompt].slice(-2) };
      return recallConversation(worker, owner, { ...input, previousPrompts }, stats);
    },
    call: async (owner: ConversationOwner, input: {
      sessionId: string; directory: string; toolCallId: string;
      tool: typeof SEARCH_TOOL | typeof SAVE_TOOL; arguments: unknown; signal?: AbortSignal;
    }) => {
      const deadline = Date.now() + MEMORY_DEADLINE_MS;
      await worker.call({
        action: "start", configRoot, root: input.sessionId, recipient: input.sessionId,
        stamp: new Date().toISOString(),
      }, deadline, input.signal);
      const ticket = await worker.call({
        action: "ticket", configRoot, root: input.sessionId, recipient: input.sessionId,
        call: input.toolCallId, server: EXTENSION_MEMORY_SERVER, tool: input.tool,
        directory: input.directory, arguments: input.arguments, deadline,
      }, deadline, input.signal);
      return worker.call({
        action: "tool", reference: owner.reference, server: EXTENSION_MEMORY_SERVER,
        tool: input.tool, arguments: input.arguments, ticket,
      }, deadline, input.signal);
    },
    invalidate: (root: string) => worker.call({ action: "invalidate", configRoot, root }),
    close: () => worker.close(),
  };
}
