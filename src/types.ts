/**
 * Core shared types for pig-memory (Unified VCC + Observational Memory).
 */

export type MemoryImportance = "critical" | "high" | "normal";

export interface MemoryObservation {
  id: string; // e.g. "obs_a1b2c3d4"
  summary: string;
  importance: MemoryImportance;
  refs: number[]; // #N VCC entry indices supporting this observation
  files?: string[];
  createdAt: number;
  supersededBy?: string;
}

export interface MemoryReflection {
  id: string; // e.g. "ref_a1b2c3d4"
  summary: string;
  importance: MemoryImportance;
  sourceObsIds: string[];
  refs: number[]; // aggregated #N VCC entry indices
  createdAt: number;
}

export interface ObservationsRecordedPayload {
  observations: MemoryObservation[];
  coveredThroughEntryId: string;
  coveredThroughIndex: number;
  tokensAtRun?: number;
}

export interface ReflectionsRecordedPayload {
  reflections: MemoryReflection[];
  supersededObsIds: string[];
  coveredThroughEntryId: string;
  coveredThroughIndex: number;
  tokensAtRun?: number;
}

export interface IndexedEntry {
  /** 1-based sequential index (#1, #2, ...) across message entries */
  num: number;
  /** Raw PiG session entry id */
  id: string;
  /** Parent entry id in session tree */
  parentId?: string;
  /** Message role: user | assistant | toolResult | custom | compaction */
  role: string;
  /** Tool name if role === 'toolResult' */
  toolName?: string;
  /** Custom entry type if role === 'custom' */
  customType?: string;
  /** Timestamp (epoch ms or ISO string) */
  timestamp?: string | number;
  /** Plain searchable text representation */
  text: string;
  /** Character length of text */
  chars: number;
  /** Estimated token count (~chars / 4) */
  estTokens: number;
  /** Raw entry reference */
  raw: SessionEntryLike;
}

export interface TouchedFileRecord {
  path: string;
  actions: Set<string>; // read | write | edit | patch | bash
  refs: number[]; // #N entry indices
}

export interface CommandRecord {
  command: string;
  base: string;
  ref: number; // #N entry index
  exitHint?: string;
}

export interface SessionIndex {
  entries: IndexedEntry[];
  byNum: Map<number, IndexedEntry>;
  byId: Map<string, IndexedEntry>;
  touchedFiles: Map<string, TouchedFileRecord>;
  commands: CommandRecord[];
  totalEstTokens: number;
}

export interface LedgerState {
  observations: MemoryObservation[];
  reflections: MemoryReflection[];
  activeObservations: MemoryObservation[];
  supersededObsIds: Set<string>;
  lastObservedEntryId?: string;
  lastObservedIndex: number;
  lastReflectedEntryId?: string;
  lastReflectedIndex: number;
}

export interface PigMemoryConfig {
  /** Enable live soft-pruning of stale oversized tool outputs in context hook */
  softPruneEnabled: boolean;
  /** Keep this many recent user turns untouched during soft-pruning */
  softPruneKeepRecentTurns: number;
  /** Tool outputs larger than this (chars) outside recent turns get soft-pruned */
  softPruneMinChars: number;

  /** Commands to record in the deterministic command ledger */
  trackCommands: string[];
  /** Custom message types to skip from indexing/compaction */
  skipCustomTypes: string[];
  /** Providers where compaction should defer to provider-native compaction */
  skipForProviders: string[];

  /** Optional model override for background Observer/Reflector */
  model?: {
    provider: string;
    id: string;
    thinking?: string;
  };
  /** Estimated source tokens before running Observer */
  observeAfterTokens: number;
  /** Estimated source tokens (or observation count) before running Reflector */
  reflectAfterTokens: number;
  /** Max observations kept in active pool before forcing reflection/trimming */
  maxActiveObservations: number;
  /** Max tokens sent to Observer per chunk */
  observerChunkMaxTokens: number;

  /** Auto-compaction threshold mode */
  compactAfterTokensMode: "ratio" | "fixed";
  /** Context window ratio (0.1 - 0.95) to trigger idle compaction */
  compactAfterTokensRatio: number;
  /** Fixed token count when compactAfterTokensMode === 'fixed' */
  compactAfterTokensFixed: number;
  /** If true, do not auto-trigger compaction on agent_settled */
  passive: boolean;
  /** Show subtle notifications when background observer/reflector runs */
  showWorkerNotifications: boolean;
}

export interface SessionEntryLike {
  type?: string;
  id?: string;
  parentId?: string;
  timestamp?: string | number;
  customType?: string;
  data?: unknown;
  firstKeptEntryId?: string;
  summary?: string;
  tokensBefore?: number;
  message?: {
    role?: string;
    toolName?: string;
    toolCallId?: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
    isError?: boolean;
  };
}

export const ENTRY_TYPE_OBS = "pig-memory:obs";
export const ENTRY_TYPE_REF = "pig-memory:ref";
