import crypto from "node:crypto";
import {
  ENTRY_TYPE_OBS,
  ENTRY_TYPE_REF,
  type IndexedEntry,
  type LedgerState,
  type MemoryObservation,
  type MemoryReflection,
  type ObservationsRecordedPayload,
  type ReflectionsRecordedPayload,
  type SessionEntryLike,
  type SessionIndex,
} from "../types.ts";

export function makeMemoryId(prefix: "obs" | "ref"): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * Fold all pig-memory:obs and pig-memory:ref entries along a session branch.
 */
export function foldMemoryLedger(branchEntries: SessionEntryLike[]): LedgerState {
  const obsMap = new Map<string, MemoryObservation>();
  const refMap = new Map<string, MemoryReflection>();
  const supersededObsIds = new Set<string>();

  let lastObservedEntryId: string | undefined;
  let lastObservedIndex = 0;
  let lastReflectedEntryId: string | undefined;
  let lastReflectedIndex = 0;

  for (const entry of branchEntries) {
    if (!entry || entry.type !== "custom" || !entry.data || typeof entry.data !== "object") {
      continue;
    }

    if (entry.customType === ENTRY_TYPE_OBS) {
      const payload = entry.data as Partial<ObservationsRecordedPayload>;
      if (Array.isArray(payload.observations)) {
        for (const obs of payload.observations) {
          if (obs && typeof obs.id === "string" && typeof obs.summary === "string") {
            obsMap.set(obs.id, obs);
          }
        }
      }
      if (typeof payload.coveredThroughEntryId === "string") {
        lastObservedEntryId = payload.coveredThroughEntryId;
      }
      if (typeof payload.coveredThroughIndex === "number" && payload.coveredThroughIndex > lastObservedIndex) {
        lastObservedIndex = payload.coveredThroughIndex;
      }
    } else if (entry.customType === ENTRY_TYPE_REF) {
      const payload = entry.data as Partial<ReflectionsRecordedPayload>;
      if (Array.isArray(payload.reflections)) {
        for (const ref of payload.reflections) {
          if (ref && typeof ref.id === "string" && typeof ref.summary === "string") {
            refMap.set(ref.id, ref);
          }
        }
      }
      if (Array.isArray(payload.supersededObsIds)) {
        for (const id of payload.supersededObsIds) {
          if (typeof id === "string") supersededObsIds.add(id);
        }
      }
      if (typeof payload.coveredThroughEntryId === "string") {
        lastReflectedEntryId = payload.coveredThroughEntryId;
      }
      if (typeof payload.coveredThroughIndex === "number" && payload.coveredThroughIndex > lastReflectedIndex) {
        lastReflectedIndex = payload.coveredThroughIndex;
      }
    }
  }

  const observations = Array.from(obsMap.values());
  const reflections = Array.from(refMap.values());
  const activeObservations = observations.filter((o) => !supersededObsIds.has(o.id));

  return {
    observations,
    reflections,
    activeObservations,
    supersededObsIds,
    lastObservedEntryId,
    lastObservedIndex,
    lastReflectedEntryId,
    lastReflectedIndex,
  };
}

/**
 * Estimate raw tokens accumulated since the last compaction entry on this branch.
 */
export function tokensSinceLastCompaction(
  branchEntries: SessionEntryLike[],
  index: SessionIndex,
): number {
  let lastCompIdx = -1;
  let firstKeptId: string | undefined;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i]?.type === "compaction") {
      lastCompIdx = i;
      firstKeptId = branchEntries[i]?.firstKeptEntryId;
      break;
    }
  }

  if (lastCompIdx === -1) return index.totalEstTokens;

  let startNum = 1;
  if (firstKeptId && index.byId.has(firstKeptId)) {
    startNum = index.byId.get(firstKeptId)!.num;
  } else {
    // Fallback: count entries strictly after the compaction entry
    const afterIds = new Set(
      branchEntries
        .slice(lastCompIdx + 1)
        .map((e) => e?.id)
        .filter((id): id is string => typeof id === "string"),
    );
    let sum = 0;
    for (const e of index.entries) {
      if (afterIds.has(e.id)) sum += e.estTokens;
    }
    return sum;
  }

  let sum = 0;
  for (const e of index.entries) {
    if (e.num >= startNum) sum += e.estTokens;
  }
  return sum;
}

/**
 * Return entries after `lastIndex` and their combined estimated tokens.
 */
export function uncoveredEntriesAfter(
  index: SessionIndex,
  lastIndex: number,
): { entries: IndexedEntry[]; estTokens: number } {
  const entries: IndexedEntry[] = [];
  let estTokens = 0;
  for (const e of index.entries) {
    if (e.num > lastIndex) {
      entries.push(e);
      estTokens += e.estTokens;
    }
  }
  return { entries, estTokens };
}

/**
 * Serialize #N-addressed entries up to a token budget for the Observer LLM.
 */
export function serializeForObserver(
  entries: IndexedEntry[],
  maxTokens: number,
): { text: string; coveredThrough: IndexedEntry | null } {
  const lines: string[] = [];
  let usedTokens = 0;
  let coveredThrough: IndexedEntry | null = null;

  for (const e of entries) {
    const header = `[#${e.num} | ${e.role}${e.toolName ? `:${e.toolName}` : ""}]`;
    // Cap any single giant tool output at 2500 chars so observer stays fast & cheap
    const body = e.text.length > 2500 ? `${e.text.slice(0, 2400)}\n...(truncated ${e.text.length} chars)` : e.text;
    const block = `${header}\n${body}`;
    const blockTokens = Math.ceil(block.length / 4);

    if (lines.length > 0 && usedTokens + blockTokens > maxTokens) {
      break;
    }
    lines.push(block);
    usedTokens += blockTokens;
    coveredThrough = e;
  }

  return {
    text: lines.join("\n\n"),
    coveredThrough,
  };
}
