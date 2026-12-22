import type {
  IndexedEntry,
  MemoryImportance,
  MemoryObservation,
  MemoryReflection,
  PigMemoryConfig,
} from "../types.ts";
import { makeMemoryId, serializeForObserver } from "./ledger.ts";

export type WorkerStreamFn = (model: any, context: any, options?: any) => AsyncIterable<any>;

export interface WorkerRuntimeCtx {
  model?: any;
  modelRegistry?: {
    find?: (provider: string, id: string) => any;
    getApiKeyAndHeaders?: (model: any) => Promise<{ ok?: boolean; apiKey?: string; headers?: Record<string, string> }>;
    streamSimple?: WorkerStreamFn;
    getRegisteredProviderConfig?: (providerId: string) => { api?: string; streamSimple?: WorkerStreamFn } | undefined;
  };
}

const OBSERVER_SYSTEM_PROMPT = `You are a high-precision session memory Observer for a coding agent.
Extract ONLY high-signal, durable facts from the conversation transcript below.
Each entry is labeled [#N | role].

Rules:
- Capture: user requirements/constraints, architectural decisions, bugs found/fixed, completed work ("completed: ..."), active blockers, exact file paths & commands that matter.
- Skip: routine file reads that led nowhere, chatter, redundant status updates.
- Every observation MUST cite the supporting entry numbers in "refs" (array of integers from #N).
- Keep each summary concise (1-2 sentences, <= 220 chars).
- Return ONLY valid JSON (no markdown fences, no prose):
{"observations":[{"summary":"...","importance":"critical|high|normal","refs":[12,15],"files":["path/to/file"]}]}
If nothing durable happened, return {"observations":[]}.`;

const REFLECTOR_SYSTEM_PROMPT = `You are a high-precision memory Reflector for a coding agent.
Consolidate overlapping or completed observations into durable Reflections, and identify superseded observation IDs.

Rules:
- Emit a reflection ONLY for durable orientation facts: user preferences/constraints, architectural decisions, completed milestones (so future turns do not redo work), or recurring patterns.
- Do NOT merely copy a single transient observation.
- Mark observations that were merged into a reflection OR are now obsolete/completed as "supersededObsIds".
- Preserve all supporting #N entry refs in "refs".
- Return ONLY valid JSON (no markdown fences, no prose):
{"reflections":[{"summary":"...","importance":"critical|high|normal","sourceObsIds":["obs_..."],"refs":[12,15]}],"supersededObsIds":["obs_..."]}`;

async function resolveStreamFn(
  model: any,
  registry?: WorkerRuntimeCtx["modelRegistry"],
): Promise<WorkerStreamFn | null> {
  if (typeof registry?.streamSimple === "function") {
    return (m, ctx, opts) => registry.streamSimple!(m, ctx, opts);
  }
  try {
    const cfg = registry?.getRegisteredProviderConfig?.(model?.provider);
    if (cfg && cfg.api === model?.api && typeof cfg.streamSimple === "function") {
      return cfg.streamSimple;
    }
  } catch {
    // ignore
  }
  try {
    const mod = await import("@earendil-works/pi-ai/compat");
    if (typeof mod?.streamSimple === "function") {
      return mod.streamSimple as WorkerStreamFn;
    }
  } catch {
    // ignore when running standalone unit tests
  }
  return null;
}

export async function resolveWorkerModel(
  config: PigMemoryConfig,
  ctx: WorkerRuntimeCtx,
): Promise<{ model: any; apiKey?: string; headers?: Record<string, string>; streamFn: WorkerStreamFn; thinking?: string } | null> {
  let model = ctx.model;
  if (config.model && ctx.modelRegistry?.find) {
    const found = ctx.modelRegistry.find(config.model.provider, config.model.id);
    if (found) model = found;
  }
  if (!model) return null;

  const streamFn = await resolveStreamFn(model, ctx.modelRegistry);
  if (!streamFn) return null;

  let apiKey: string | undefined;
  let headers: Record<string, string> | undefined;
  if (typeof ctx.modelRegistry?.getApiKeyAndHeaders === "function") {
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (auth && auth.ok === false) return null;
      apiKey = auth?.apiKey;
      headers = auth?.headers;
    } catch {
      return null;
    }
  }

  return { model, apiKey, headers, streamFn, thinking: config.model?.thinking };
}

async function runSingleShotJson(
  resolved: { model: any; apiKey?: string; headers?: Record<string, string>; streamFn: WorkerStreamFn; thinking?: string },
  systemPrompt: string,
  userPrompt: string,
): Promise<Record<string, unknown> | null> {
  const context = {
    systemPrompt,
    messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() }],
  };
  const options: Record<string, unknown> = {
    maxTokens: 2048,
    reasoning: resolved.thinking ?? "low",
  };
  if (resolved.apiKey) options.apiKey = resolved.apiKey;
  if (resolved.headers) options.headers = resolved.headers;

  let text = "";
  const stream = resolved.streamFn(resolved.model, context, options);
  for await (const ev of stream) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "text_delta" && typeof ev.delta === "string") {
      text += ev.delta;
    } else if (ev.type === "done" && ev.message?.content) {
      if (!text && Array.isArray(ev.message.content)) {
        text = ev.message.content
          .filter((p: any) => p?.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("");
      }
    }
  }

  return extractJsonObject(text);
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Strip optional ```json ... ``` fences
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try extracting outermost { ... }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeImportance(val: unknown): MemoryImportance {
  if (val === "critical" || val === "high" || val === "normal") return val;
  return "normal";
}

function normalizeRefs(val: unknown): number[] {
  if (!Array.isArray(val)) return [];
  const nums = new Set<number>();
  for (const v of val) {
    const n = typeof v === "number" ? Math.floor(v) : Number.parseInt(String(v).replace(/^#/, ""), 10);
    if (Number.isFinite(n) && n > 0) nums.add(n);
  }
  return Array.from(nums).sort((a, b) => a - b);
}

export async function runObserverPass(args: {
  entries: IndexedEntry[];
  existingObservations: MemoryObservation[];
  config: PigMemoryConfig;
  ctx: WorkerRuntimeCtx;
}): Promise<{ observations: MemoryObservation[]; coveredThrough: IndexedEntry } | null> {
  if (args.entries.length === 0) return null;
  const resolved = await resolveWorkerModel(args.config, args.ctx);
  if (!resolved) return null;

  const { text, coveredThrough } = serializeForObserver(args.entries, args.config.observerChunkMaxTokens);
  if (!coveredThrough || !text.trim()) return null;

  const existingPreview = args.existingObservations
    .slice(-15)
    .map((o) => `- [${o.id} | #${o.refs.join(",#")}] (${o.importance}) ${o.summary}`)
    .join("\n");

  const userPrompt =
    (existingPreview ? `Existing recent observations (do not duplicate):\n${existingPreview}\n\n` : "") +
    `New transcript entries to observe:\n\n${text}`;

  const parsed = await runSingleShotJson(resolved, OBSERVER_SYSTEM_PROMPT, userPrompt);
  if (!parsed) return null;

  const rawList = Array.isArray(parsed.observations) ? parsed.observations : [];
  const now = Date.now();
  const observations: MemoryObservation[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    if (!summary) continue;
    const files = Array.isArray(obj.files)
      ? obj.files.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      : undefined;

    observations.push({
      id: makeMemoryId("obs"),
      summary: summary.length > 320 ? summary.slice(0, 317) + "..." : summary,
      importance: normalizeImportance(obj.importance),
      refs: normalizeRefs(obj.refs),
      files: files && files.length > 0 ? files : undefined,
      createdAt: now,
    });
  }

  return { observations, coveredThrough };
}

export async function runReflectorPass(args: {
  activeObservations: MemoryObservation[];
  existingReflections: MemoryReflection[];
  config: PigMemoryConfig;
  ctx: WorkerRuntimeCtx;
}): Promise<{ reflections: MemoryReflection[]; supersededObsIds: string[] } | null> {
  if (args.activeObservations.length < 3) return null;
  const resolved = await resolveWorkerModel(args.config, args.ctx);
  if (!resolved) return null;

  const refBlock = args.existingReflections
    .slice(-15)
    .map((r) => `- [${r.id}] (${r.importance}) ${r.summary}`)
    .join("\n");

  const obsBlock = args.activeObservations
    .map((o) => `- [${o.id} | refs:${o.refs.join(",")}] (${o.importance}) ${o.summary}`)
    .join("\n");

  const userPrompt =
    (refBlock ? `Existing reflections (do not duplicate):\n${refBlock}\n\n` : "") +
    `Active observations to consolidate:\n${obsBlock}`;

  const parsed = await runSingleShotJson(resolved, REFLECTOR_SYSTEM_PROMPT, userPrompt);
  if (!parsed) return null;

  const validObsIds = new Set(args.activeObservations.map((o) => o.id));
  const rawRefs = Array.isArray(parsed.reflections) ? parsed.reflections : [];
  const now = Date.now();
  const reflections: MemoryReflection[] = [];

  for (const item of rawRefs) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    if (!summary) continue;
    const sourceObsIds = Array.isArray(obj.sourceObsIds)
      ? obj.sourceObsIds.filter((id): id is string => typeof id === "string" && validObsIds.has(id))
      : [];
    reflections.push({
      id: makeMemoryId("ref"),
      summary: summary.length > 360 ? summary.slice(0, 357) + "..." : summary,
      importance: normalizeImportance(obj.importance),
      sourceObsIds,
      refs: normalizeRefs(obj.refs),
      createdAt: now,
    });
  }

  const supersededObsIds = Array.isArray(parsed.supersededObsIds)
    ? parsed.supersededObsIds.filter((id): id is string => typeof id === "string" && validObsIds.has(id))
    : [];

  return { reflections, supersededObsIds };
}
