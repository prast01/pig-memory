import { extractMessageText } from "./indexer.ts";

export interface PruneStats {
  prunedCount: number;
  savedChars: number;
}

function approxContentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
      total += part.text.length;
    }
  }
  return total;
}

/**
 * Live lossless soft-pruning for PiG's `context` hook.
 *
 * Replaces stale oversized `toolResult` payloads (older than the last `keepRecentTurns`
 * user messages) with a compact 1-line pointer to `memory_recall`.
 *
 * Zero-allocation fast path when nothing needs pruning; never mutates the JSONL session file.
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

  const skipSet = options.skipCustomTypes?.length ? new Set(options.skipCustomTypes) : null;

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

  if (cutoffIdx <= 0) {
    return { messages, stats };
  }

  let out: any[] | null = null;
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (!msg || typeof msg !== "object") {
      if (out) out.push(msg);
      continue;
    }
    if (skipSet && msg.role === "custom" && msg.customType && skipSet.has(msg.customType)) {
      if (!out) out = messages.slice(0, idx);
      continue;
    }
    if (idx < cutoffIdx && msg.role === "toolResult") {
      const approx = approxContentChars(msg.content);
      if (approx >= options.minChars) {
        const text = extractMessageText(msg.content);
        if (text.length >= options.minChars) {
          const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
          const firstLine = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 97) + "..." : firstLine;
          const stub =
            `[pig-memory pruned ${toolName} output (${text.length.toLocaleString()} chars)` +
            `${preview ? ` | head: "${preview}"` : ""} — use memory_recall to inspect full output]`;

          stats.prunedCount += 1;
          stats.savedChars += Math.max(0, text.length - stub.length);
          if (!out) out = messages.slice(0, idx);
          out.push({
            ...msg,
            content: [{ type: "text", text: stub }],
          });
          continue;
        }
      }
    }
    if (out) out.push(msg);
  }

  if (!out) return { messages, stats };
  return { messages: out, stats };
}
