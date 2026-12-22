import fs from "node:fs";
import type {
  CommandRecord,
  IndexedEntry,
  SessionEntryLike,
  SessionIndex,
  TouchedFileRecord,
} from "../types.ts";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Extract plain readable text from PiG message content (string or content-part array).
 */
export function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === "object") {
      try {
        return JSON.stringify(content);
      } catch {
        return "";
      }
    }
    return "";
  }

  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const type = p.type;
    if (type === "text" && typeof p.text === "string") {
      parts.push(p.text);
    } else if (type === "toolCall") {
      const name = typeof p.name === "string" ? p.name : "tool";
      let argsStr = "";
      try {
        argsStr = p.arguments ? JSON.stringify(p.arguments) : "";
      } catch {
        argsStr = "";
      }
      parts.push(`[toolCall:${name}] ${argsStr}`);
    } else if (type === "image") {
      parts.push("[image]");
    }
    // Skip "thinking" blocks to keep search & token estimates crisp
  }
  return parts.join("\n").trim();
}

function recordFile(
  map: Map<string, TouchedFileRecord>,
  filePath: string,
  action: string,
  ref: number,
): void {
  const clean = filePath.trim().replace(/^['"]|['"]$/g, "");
  if (!clean || clean.length > 300) return;
  let rec = map.get(clean);
  if (!rec) {
    rec = { path: clean, actions: new Set<string>(), refs: [] };
    map.set(clean, rec);
  }
  rec.actions.add(action);
  if (rec.refs[rec.refs.length - 1] !== ref) {
    rec.refs.push(ref);
  }
}

function extractToolActivity(
  content: unknown,
  ref: number,
  trackSet: Set<string>,
  touchedFiles: Map<string, TouchedFileRecord>,
  commands: CommandRecord[],
): void {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.type !== "toolCall") continue;

    const name = typeof p.name === "string" ? p.name.toLowerCase() : "";
    const args = p.arguments && typeof p.arguments === "object"
      ? (p.arguments as Record<string, unknown>)
      : {};

    // File tools: read, write, edit, view_file, etc.
    const filePath =
      (typeof args.path === "string" && args.path) ||
      (typeof args.Path === "string" && args.Path) ||
      (typeof args.file_path === "string" && args.file_path) ||
      "";

    if (filePath) {
      if (name.includes("read") || name.includes("view")) {
        recordFile(touchedFiles, filePath, "read", ref);
      } else if (name.includes("write")) {
        recordFile(touchedFiles, filePath, "write", ref);
      } else if (name.includes("edit")) {
        recordFile(touchedFiles, filePath, "edit", ref);
      }
    }

    // apply_patch diffs
    if (name === "apply_patch" && typeof args.patch === "string") {
      const matches = args.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm);
      for (const m of matches) {
        if (m[1]) recordFile(touchedFiles, m[1], "patch", ref);
      }
    }

    // Shell / bash command ledger
    if (name === "bash" || name === "run_command" || name === "execute") {
      const cmd =
        (typeof args.command === "string" && args.command) ||
        (typeof args.CommandLine === "string" && args.CommandLine) ||
        "";
      if (cmd.trim()) {
        const firstLine = cmd.trim().split("\n")[0].trim();
        // Split chained commands on &&, ||, ; to inspect tracked executables
        const segments = firstLine.split(/\s*(?:&&|\|\||;)\s*/);
        for (const seg of segments) {
          const cleanSeg = seg.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "").trim();
          const base = cleanSeg.split(/\s+/)[0]?.replace(/^.*\//, "") ?? "";
          if (base && trackSet.has(base)) {
            commands.push({
              command: cleanSeg.length > 160 ? cleanSeg.slice(0, 157) + "..." : cleanSeg,
              base,
              ref,
            });
            break;
          }
        }
      }
    }
  }
}

/**
 * Load all entries from a JSONL session file (used when scope === "all").
 */
export function readSessionFileEntries(sessionFile: string): SessionEntryLike[] {
  try {
    if (!fs.existsSync(sessionFile)) return [];
    const raw = fs.readFileSync(sessionFile, "utf8");
    const entries: SessionEntryLike[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed) as SessionEntryLike);
      } catch {
        // Ignore malformed lines
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Build a unified deterministic Layer-1 SessionIndex in a single pass.
 */
export function buildSessionIndex(
  rawEntries: SessionEntryLike[],
  options: {
    trackCommands?: string[];
    skipCustomTypes?: string[];
  } = {},
): SessionIndex {
  const trackSet = new Set((options.trackCommands ?? []).map((c) => c.toLowerCase()));
  const skipSet = new Set(options.skipCustomTypes ?? []);

  const entries: IndexedEntry[] = [];
  const byNum = new Map<number, IndexedEntry>();
  const byId = new Map<string, IndexedEntry>();
  const touchedFiles = new Map<string, TouchedFileRecord>();
  const commands: CommandRecord[] = [];
  let totalEstTokens = 0;
  let seq = 0;

  for (const raw of rawEntries) {
    if (!raw || raw.type !== "message" || !raw.message) continue;
    const msg = raw.message;
    const role = msg.role ?? "unknown";
    if (role === "custom" && msg.customType && skipSet.has(msg.customType)) {
      continue;
    }

    seq += 1;
    const text = extractMessageText(msg.content);
    const chars = text.length;
    const estTokens = estimateTokens(text);
    totalEstTokens += estTokens;

    const indexed: IndexedEntry = {
      num: seq,
      id: raw.id ?? `entry_${seq}`,
      parentId: raw.parentId,
      role,
      toolName: msg.toolName,
      customType: msg.customType,
      timestamp: raw.timestamp,
      text,
      chars,
      estTokens,
      raw,
    };

    entries.push(indexed);
    byNum.set(seq, indexed);
    if (raw.id) byId.set(raw.id, indexed);

    if (role === "assistant") {
      extractToolActivity(msg.content, seq, trackSet, touchedFiles, commands);
    }
  }

  return {
    entries,
    byNum,
    byId,
    touchedFiles,
    commands,
    totalEstTokens,
  };
}

/**
 * Search indexed entries using relevance-ranked keyword matching or regex.
 */
export function searchIndex(
  index: SessionIndex,
  query: string,
  page = 1,
  pageSize = 6,
): { hits: Array<{ entry: IndexedEntry; score: number; snippet: string }>; total: number; totalPages: number } {
  const q = query.trim();
  if (!q) return { hits: [], total: 0, totalPages: 0 };

  let regex: RegExp | null = null;
  const looksRegex = /[.*+?^${}()|[\]\\]/.test(q);
  if (looksRegex) {
    try {
      regex = new RegExp(q, "i");
    } catch {
      regex = null;
    }
  }

  const terms = q
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const scored: Array<{ entry: IndexedEntry; score: number; snippet: string }> = [];

  for (const entry of index.entries) {
    if (!entry.text) continue;
    let score = 0;
    let matchPos = -1;

    if (regex) {
      const m = regex.exec(entry.text);
      if (m) {
        score = 10;
        matchPos = m.index;
      }
    } else if (terms.length > 0) {
      const lower = entry.text.toLowerCase();
      let matchedTerms = 0;
      for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx !== -1) {
          matchedTerms += 1;
          if (matchPos === -1 || idx < matchPos) matchPos = idx;
          // Count additional occurrences (capped)
          let count = 1;
          let pos = idx + term.length;
          while (count < 5) {
            const nxt = lower.indexOf(term, pos);
            if (nxt === -1) break;
            count += 1;
            pos = nxt + term.length;
          }
          score += 2 + Math.log2(count);
        }
      }
      if (matchedTerms === 0) continue;
      if (matchedTerms === terms.length) score += 5; // exact all-terms bonus
      // Slight recency boost
      score += (entry.num / Math.max(1, index.entries.length)) * 0.5;
    }

    if (score > 0) {
      const start = Math.max(0, matchPos - 90);
      const end = Math.min(entry.text.length, (matchPos >= 0 ? matchPos : 0) + 210);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < entry.text.length ? "…" : "";
      const snippet = (prefix + entry.text.slice(start, end) + suffix).replace(/\s+/g, " ");
      scored.push({ entry, score, snippet });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.entry.num - a.entry.num);
  const total = scored.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const startIdx = (safePage - 1) * pageSize;
  return {
    hits: scored.slice(startIdx, startIdx + pageSize),
    total,
    totalPages,
  };
}
