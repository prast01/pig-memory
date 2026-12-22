import { foldMemoryLedger } from "./observation/ledger.ts";
import { buildSessionIndex, readSessionFileEntries, searchIndex } from "./vcc/indexer.ts";
import type { PigMemoryConfig, SessionEntryLike } from "./types.ts";

const MAX_RESULT_CHARS = 48_000;

export interface RecallParams {
  id?: string;
  query?: string;
  range?: [number, number];
  expand?: number[];
  mode?: "touched" | "commands" | "memories";
  scope?: "lineage" | "all";
  page?: number;
}

function capOutput(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n\n... (output truncated at ${MAX_RESULT_CHARS} chars; narrow your query or expand fewer entries)`;
}

export function executeMemoryRecall(
  params: RecallParams,
  branchEntries: SessionEntryLike[],
  sessionFile: string | undefined,
  config: PigMemoryConfig,
): string {
  const scope = params.scope === "all" ? "all" : "lineage";
  const page = typeof params.page === "number" && params.page >= 1 ? Math.floor(params.page) : 1;

  const rawEntries =
    scope === "all" && sessionFile ? readSessionFileEntries(sessionFile) : branchEntries;

  const index = buildSessionIndex(rawEntries, {
    trackCommands: config.trackCommands,
    skipCustomTypes: config.skipCustomTypes,
  });
  const ledger = foldMemoryLedger(rawEntries);

  // 1. Lookup by observation/reflection ID (obs_... / ref_...)
  if (typeof params.id === "string" && params.id.trim().length > 0) {
    const targetId = params.id.trim();
    const obs = ledger.observations.find((o) => o.id === targetId);
    const ref = ledger.reflections.find((r) => r.id === targetId);
    if (!obs && !ref) {
      return `No observation or reflection found with id "${targetId}". Use mode:'memories' to list available IDs.`;
    }

    const lines: string[] = [];
    const refsToExpand: number[] = [];
    if (obs) {
      lines.push(`Observation ${obs.id} (${obs.importance}):`);
      lines.push(obs.summary);
      if (obs.files?.length) lines.push(`Files: ${obs.files.join(", ")}`);
      if (obs.refs.length) {
        lines.push(`Linked entries: ${obs.refs.map((n) => `#${n}`).join(", ")}`);
        refsToExpand.push(...obs.refs);
      }
    }
    if (ref) {
      lines.push(`Reflection ${ref.id} (${ref.importance}):`);
      lines.push(ref.summary);
      if (ref.sourceObsIds.length) {
        lines.push(`Supporting observations: ${ref.sourceObsIds.join(", ")}`);
        for (const oid of ref.sourceObsIds) {
          const child = ledger.observations.find((o) => o.id === oid);
          if (child) {
            lines.push(`  - [${child.id}] ${child.summary}`);
            refsToExpand.push(...child.refs);
          }
        }
      }
      if (ref.refs.length) refsToExpand.push(...ref.refs);
    }

    const uniqueRefs = Array.from(new Set(refsToExpand)).sort((a, b) => a - b).slice(0, 6);
    if (uniqueRefs.length > 0) {
      lines.push("\n--- Linked Source Context ---");
      for (const n of uniqueRefs) {
        const entry = index.byNum.get(n);
        if (!entry) continue;
        const body = entry.text.length > 3500 ? `${entry.text.slice(0, 3500)}\n...(use expand:[${n}] for full)` : entry.text;
        lines.push(`\n[#${entry.num} | ${entry.role}${entry.toolName ? `:${entry.toolName}` : ""}]\n${body}`);
      }
    }
    return capOutput(lines.join("\n"));
  }

  // 2. Mode-based listings
  if (params.mode === "touched") {
    const files = Array.from(index.touchedFiles.values()).sort(
      (a, b) => (b.refs[b.refs.length - 1] ?? 0) - (a.refs[a.refs.length - 1] ?? 0),
    );
    if (files.length === 0) return "No touched files recorded in this session.";
    const pageSize = 30;
    const totalPages = Math.max(1, Math.ceil(files.length / pageSize));
    const safePage = Math.min(page, totalPages);
    const slice = files.slice((safePage - 1) * pageSize, safePage * pageSize);
    const lines = slice.map(
      (f) => `- ${f.path} [${Array.from(f.actions).join(", ")}] (${f.refs.map((n) => `#${n}`).join(", ")})`,
    );
    lines.push(`\nPage ${safePage}/${totalPages} (${files.length} files total).`);
    return capOutput(lines.join("\n"));
  }

  if (params.mode === "commands") {
    if (index.commands.length === 0) return "No tracked commands recorded in this session.";
    const pageSize = 30;
    const reversed = [...index.commands].reverse();
    const totalPages = Math.max(1, Math.ceil(reversed.length / pageSize));
    const safePage = Math.min(page, totalPages);
    const slice = reversed.slice((safePage - 1) * pageSize, safePage * pageSize);
    const lines = slice.map((c) => `- (#${c.ref}) \`${c.command}\``);
    lines.push(`\nPage ${safePage}/${totalPages} (${reversed.length} commands total).`);
    return capOutput(lines.join("\n"));
  }

  if (params.mode === "memories") {
    const lines: string[] = [];
    if (ledger.reflections.length > 0) {
      lines.push("## Reflections");
      for (const r of ledger.reflections) {
        lines.push(`- [${r.id} | #${r.refs.join(",#")}] (${r.importance}) ${r.summary}`);
      }
    }
    if (ledger.activeObservations.length > 0) {
      lines.push("\n## Active Observations");
      for (const o of ledger.activeObservations) {
        lines.push(`- [${o.id} | #${o.refs.join(",#")}] (${o.importance}) ${o.summary}`);
      }
    }
    if (lines.length === 0) {
      return "No observations or reflections recorded yet. Use query, range, expand, or mode:'touched' to inspect raw session entries.";
    }
    lines.push("\nUse memory_recall(id:'obs_...') to inspect full linked source context.");
    return capOutput(lines.join("\n"));
  }

  // 3. Expand specific #N entries in full
  if (Array.isArray(params.expand) && params.expand.length > 0) {
    const lines: string[] = [];
    for (const rawN of params.expand) {
      const n = Math.floor(Number(rawN));
      const entry = index.byNum.get(n);
      if (!entry) {
        lines.push(`[#${rawN}] Not found (valid range: #1..#${index.entries.length}).`);
        continue;
      }
      lines.push(
        `=== #${entry.num} | ${entry.role}${entry.toolName ? `:${entry.toolName}` : ""} (${entry.chars} chars) ===\n${entry.text}`,
      );
    }
    return capOutput(lines.join("\n\n"));
  }

  // 4. Range [from, to]
  if (Array.isArray(params.range) && params.range.length === 2) {
    const from = Math.max(1, Math.floor(Number(params.range[0])));
    const to = Math.min(index.entries.length, Math.floor(Number(params.range[1])));
    if (from > to || index.entries.length === 0) {
      return `Empty range [${from}, ${to}] (session has #1..#${index.entries.length}).`;
    }
    const items = index.entries.filter((e) => e.num >= from && e.num <= to);
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(page, totalPages);
    const slice = items.slice((safePage - 1) * pageSize, safePage * pageSize);
    const lines = slice.map((e) => {
      const preview = e.text.replace(/\s+/g, " ").trim();
      const short = preview.length > 260 ? preview.slice(0, 257) + "..." : preview;
      return `[#${e.num} | ${e.role}${e.toolName ? `:${e.toolName}` : ""}] ${short}`;
    });
    lines.push(`\nPage ${safePage}/${totalPages} (entries #${from}..#${to}). Use expand:[N] for full text.`);
    return capOutput(lines.join("\n"));
  }

  // 5. Query search (searches BOTH memories and raw #N session entries!)
  if (typeof params.query === "string" && params.query.trim().length > 0) {
    const q = params.query.trim();
    const lines: string[] = [];

    // First check matching reflections & observations
    const qLower = q.toLowerCase();
    const matchingMem = [
      ...ledger.reflections.filter((r) => r.summary.toLowerCase().includes(qLower)).map((r) => `- [${r.id} | #${r.refs.join(",#")}] ${r.summary}`),
      ...ledger.activeObservations.filter((o) => o.summary.toLowerCase().includes(qLower)).map((o) => `- [${o.id} | #${o.refs.join(",#")}] ${o.summary}`),
    ];
    if (matchingMem.length > 0 && page === 1) {
      lines.push("## Matching Memories");
      lines.push(...matchingMem.slice(0, 6));
      lines.push("");
    }

    const res = searchIndex(index, q, page, 6);
    if (res.hits.length === 0 && matchingMem.length === 0) {
      return `No matches for "${q}" in ${scope} scope (#1..#${index.entries.length}).${scope === "lineage" ? " Try scope:'all' to search other branches." : ""}`;
    }

    if (res.hits.length > 0) {
      lines.push(`## Session Hits (page ${page}/${res.totalPages}, ${res.total} total)`);
      for (const hit of res.hits) {
        const e = hit.entry;
        lines.push(`[#${e.num} | ${e.role}${e.toolName ? `:${e.toolName}` : ""}] ${hit.snippet}`);
      }
      const topNum = res.hits[0].entry.num;
      lines.push(
        `\n--- Read around top hit: range:[${Math.max(1, topNum - 3)}, ${topNum + 3}] | full text: expand:[${topNum}] ---`,
      );
    }

    return capOutput(lines.join("\n"));
  }

  return (
    `Session has ${index.entries.length} entries (#1..#${index.entries.length}), ` +
    `${ledger.reflections.length} reflections, ${ledger.activeObservations.length} active observations, ` +
    `${index.touchedFiles.size} touched files, ${index.commands.length} tracked commands.\n` +
    "Pass one of: id, query, range:[from,to], expand:[N], or mode:'touched'|'commands'|'memories'."
  );
}

export const MEMORY_RECALL_SCHEMA = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: "Specific observation or reflection ID (e.g. 'obs_a1b2c3d4' or 'ref_a1b2c3d4') to recover its full summary and linked #N source entries.",
    },
    query: {
      type: "string",
      description: "Keyword or regex search across both memories (observations/reflections) and raw session entries.",
    },
    range: {
      type: "array",
      items: { type: "number" },
      minItems: 2,
      maxItems: 2,
      description: "[from, to]: chronological entries #from..#to (20 per page).",
    },
    expand: {
      type: "array",
      items: { type: "number" },
      description: "Exact #N entry indices to return in full lossless text.",
    },
    mode: {
      type: "string",
      enum: ["touched", "commands", "memories"],
      description: "List touched files ('touched'), tracked shell commands ('commands'), or all active observations & reflections ('memories').",
    },
    scope: {
      type: "string",
      enum: ["lineage", "all"],
      description: "'lineage' (default) searches the active conversation branch; 'all' searches all branches in the session file.",
    },
    page: {
      type: "number",
      description: "1-based page number for paginated results (default: 1).",
    },
  },
};
