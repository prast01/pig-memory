import type { LedgerState, SessionIndex } from "./types.ts";

function formatRefs(refs: number[]): string {
  if (!refs || refs.length === 0) return "";
  return ` | #${refs.join(",#")}`;
}

/**
 * Render a unified hybrid compaction summary combining:
 * - Tier 2 (Semantic): Reflections & Active Observations (cross-linked to #N)
 * - Tier 1 (Deterministic VCC): Uncovered turn highlights, Touched Files, Key Commands
 */
export function renderHybridCompactionSummary(
  index: SessionIndex,
  ledger: LedgerState,
  options: {
    firstKeptEntryId?: string;
    maxActiveObservations?: number;
  } = {},
): string {
  const sections: string[] = [];

  // Determine the entry # cutoff (entries strictly before firstKeptEntryId are being compacted)
  let cutNum = index.entries.length;
  if (options.firstKeptEntryId && index.byId.has(options.firstKeptEntryId)) {
    cutNum = Math.max(0, index.byId.get(options.firstKeptEntryId)!.num - 1);
  }

  // 1. Reflections (durable decisions, constraints, completed milestones)
  if (ledger.reflections.length > 0) {
    const lines = ledger.reflections.map(
      (r) => `- [${r.id}${formatRefs(r.refs)}] (${r.importance}) ${r.summary}`,
    );
    sections.push(`## Reflections (Durable Memory)\n${lines.join("\n")}`);
  }

  // 2. Active Observations (ranked: critical > high > normal, capped)
  const rankWeight = { critical: 0, high: 1, normal: 2 } as const;
  const maxObs = options.maxActiveObservations ?? 40;
  const sortedObs = [...ledger.activeObservations]
    .sort((a, b) => rankWeight[a.importance] - rankWeight[b.importance] || b.createdAt - a.createdAt)
    .slice(0, maxObs);

  if (sortedObs.length > 0) {
    const lines = sortedObs.map(
      (o) => `- [${o.id}${formatRefs(o.refs)}] (${o.importance}) ${o.summary}`,
    );
    sections.push(`## Observations\n${lines.join("\n")}`);
  }

  // 3. Deterministic VCC highlights for any compacted user/assistant turns not yet observed
  const uncoveredCompacted = index.entries.filter(
    (e) => e.num > ledger.lastObservedIndex && e.num <= cutNum && (e.role === "user" || e.role === "assistant"),
  );
  if (uncoveredCompacted.length > 0) {
    const snippetLines: string[] = [];
    // Keep up to 16 most recent uncovered user/assistant highlights
    const slice = uncoveredCompacted.slice(-16);
    for (const e of slice) {
      const compact = e.text.replace(/\s+/g, " ").trim();
      if (!compact) continue;
      const preview = compact.length > 180 ? compact.slice(0, 177) + "..." : compact;
      snippetLines.push(`- (#${e.num} ${e.role}) ${preview}`);
    }
    if (snippetLines.length > 0) {
      sections.push(`## Compacted Turn Index (Uncovered by Observer)\n${snippetLines.join("\n")}`);
    }
  }

  // 4. Deterministic Touched Files Ledger
  if (index.touchedFiles.size > 0) {
    const files = Array.from(index.touchedFiles.values())
      .sort((a, b) => (b.refs[b.refs.length - 1] ?? 0) - (a.refs[a.refs.length - 1] ?? 0))
      .slice(0, 40);
    const lines = files.map((f) => {
      const acts = Array.from(f.actions).join(",");
      const refs = f.refs.slice(-6).map((n) => `#${n}`).join(",");
      return `- ${f.path} [${acts}] (${refs})`;
    });
    sections.push(`## Touched Files\n${lines.join("\n")}`);
  }

  // 5. Deterministic Key Commands Ledger
  if (index.commands.length > 0) {
    const cmds = index.commands.slice(-20);
    const lines = cmds.map((c) => `- (#${c.ref}) \`${c.command}\``);
    sections.push(`## Key Commands\n${lines.join("\n")}`);
  }

  if (sections.length === 0) return "";

  const header =
    "# Session Memory Summary (pig-memory)\n" +
    "Treat reflections and observations as past records; when entries conflict, newer records win. " +
    "Do not redo work marked completed unless the user asks.\n" +
    "Use `memory_recall` (`id`, `query`, `expand:[#N]`, `range:[from,to]`, `mode:'touched'|'commands'|'memories'`) " +
    "to recover exact source context before assuming anything was lost.";

  return `${header}\n\n${sections.join("\n\n")}`;
}
