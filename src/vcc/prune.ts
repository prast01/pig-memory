import { extractMessageText } from "./indexer.ts";

export interface PruneStats {
  prunedCount: number;
  savedChars: number;
}

/**
 * Live lossless soft-pruning for PiG's `context` hook.
 *
 * Replaces stale oversized `toolResult` payloads (older than the last `keepRecentTurns`
 * user messages) with a compact 1-line pointer to `memory_recall(expand:[#N])`.
 *
 * Never mutates the underlying JSONL session file — only trims the transient LLM payload
 * to dramatically reduce input token burn before compaction even triggers.
 */
export function softPruneContextMessages(
  messages: any[],
  options: {
    enabled: boolean;
    keepRecentTurns: number;
    minChars: number;
    skipCustomTypes?: string[];
  },
): { messages: any[]; stats: PruneStats } {
  const stats: PruneStats = { prunedCount: 0, savedChars: 0 };
  if (!options.enabled || !Array.isArray(messages) || messages.length === 0) {
    return { messages, stats };
  }

  const skipSet = new Set(options.skipCustomTypes ?? []);

  // Find index of the N-th most recent user message to protect recent working turns
  let userCount = 0;
  let cutoffIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      userCount += 1;
      if (userCount >= options.keepRecentTurns) {
        cutoffIdx = i;
        break;
      }
    }
  }

  // Not enough turns yet — keep everything untouched
  if (cutoffIdx <= 0) {
    return { messages, stats };
  }

  let changed = false;
  const out = messages.map((msg, idx) => {
    if (!msg || typeof msg !== "object") return msg;
    if (msg.role === "custom" && msg.customType && skipSet.has(msg.customType)) {
      changed = true;
      return null;
    }
    if (idx >= cutoffIdx) return msg;
    if (msg.role !== "toolResult") return msg;

    const text = extractMessageText(msg.content);
    if (text.length < options.minChars) return msg;

    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    const firstLine = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
    const preview = firstLine.length > 100 ? firstLine.slice(0, 97) + "..." : firstLine;
    const stub =
      `[pig-memory pruned ${toolName} output (${text.length.toLocaleString()} chars)` +
      `${preview ? ` | head: "${preview}"` : ""} — use memory_recall to inspect full output]`;

    stats.prunedCount += 1;
    stats.savedChars += Math.max(0, text.length - stub.length);
    changed = true;

    return {
      ...msg,
      content: [{ type: "text", text: stub }],
    };
  });

  if (!changed) return { messages, stats };
  return {
    messages: out.filter((m) => m !== null),
    stats,
  };
}
