import assert from "node:assert/strict";
import test from "node:test";
import { renderHybridCompactionSummary } from "../src/compaction.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import pigMemoryExtension from "../src/index.ts";
import { foldMemoryLedger, tokensSinceLastCompaction } from "../src/observation/ledger.ts";
import { extractJsonObject, resolveWorkerModel, runObserverPass, runReflectorPass } from "../src/observation/worker.ts";
import { executeMemoryRecall } from "../src/recall-tool.ts";
import { ENTRY_TYPE_OBS, ENTRY_TYPE_REF, type SessionEntryLike } from "../src/types.ts";
import { buildSessionIndex, searchIndex } from "../src/vcc/indexer.ts";
import { softPruneContextMessages } from "../src/vcc/prune.ts";

function makeSampleBranch(): SessionEntryLike[] {
  return [
    {
      type: "message",
      id: "e1",
      message: { role: "user", content: "Please fix the Redis cache timeout bug in src/cache.ts" },
    },
    {
      type: "message",
      id: "e2",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading src/cache.ts and running tests." },
          { type: "toolCall", name: "read", arguments: { path: "src/cache.ts" } },
          { type: "toolCall", name: "bash", arguments: { command: "git status && npm test" } },
        ],
      },
    },
    {
      type: "message",
      id: "e3",
      message: {
        role: "toolResult",
        toolName: "read",
        content: [{ type: "text", text: "export const REDIS_TTL = 500;\n" + "x".repeat(5000) }],
      },
    },
    {
      type: "message",
      id: "e4",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Updated REDIS_TTL to 3000 in src/cache.ts." },
          { type: "toolCall", name: "edit", arguments: { path: "src/cache.ts" } },
        ],
      },
    },
    {
      type: "custom",
      id: "c1",
      customType: ENTRY_TYPE_OBS,
      data: {
        observations: [
          {
            id: "obs_1111aaaa",
            summary: "completed: increased REDIS_TTL from 500 to 3000 in src/cache.ts to fix timeout bug.",
            importance: "high",
            refs: [1, 4],
            files: ["src/cache.ts"],
            createdAt: 1000,
          },
          {
            id: "obs_2222bbbb",
            summary: "User prefers minimal dependencies and fast test execution.",
            importance: "critical",
            refs: [1],
            createdAt: 1001,
          },
        ],
        coveredThroughEntryId: "e4",
        coveredThroughIndex: 4,
      },
    },
    {
      type: "custom",
      id: "c2",
      customType: ENTRY_TYPE_REF,
      data: {
        reflections: [
          {
            id: "ref_9999ffff",
            summary: "Redis timeout bug resolved by raising REDIS_TTL to 3000 in src/cache.ts.",
            importance: "high",
            sourceObsIds: ["obs_1111aaaa"],
            refs: [1, 4],
            createdAt: 2000,
          },
        ],
        supersededObsIds: ["obs_1111aaaa"],
        coveredThroughEntryId: "e4",
        coveredThroughIndex: 4,
      },
    },
    {
      type: "message",
      id: "e5",
      message: { role: "user", content: "Great, now check src/server.ts too." },
    },
  ];
}

test("Layer 1: builds #N index, touched files, tracked commands, and keyword search", () => {
  const branch = makeSampleBranch();
  const index = buildSessionIndex(branch, {
    trackCommands: ["git", "npm"],
    skipCustomTypes: [],
  });

  assert.equal(index.entries.length, 5);
  assert.equal(index.byNum.get(1)?.id, "e1");
  assert.ok(index.touchedFiles.has("src/cache.ts"));
  assert.deepEqual(Array.from(index.touchedFiles.get("src/cache.ts")!.actions).sort(), ["edit", "read"]);
  assert.equal(index.commands.length, 1);
  assert.equal(index.commands[0].base, "git");
  assert.equal(index.commands[0].ref, 2);

  const hits = searchIndex(index, "Redis timeout");
  assert.ok(hits.total >= 1);
  assert.equal(hits.hits[0].entry.num, 1);
});

test("Layer 1: live soft-pruning trims stale oversized tool outputs while preserving recent turns", () => {
  const messages = [
    { role: "user", content: "turn 1" },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "line1\n" + "a".repeat(6000) }] },
    { role: "user", content: "turn 2" },
    { role: "user", content: "turn 3" },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "recent\n" + "b".repeat(6000) }] },
  ];

  const { messages: pruned, stats } = softPruneContextMessages(messages, {
    enabled: true,
    keepRecentTurns: 2,
    minChars: 4000,
  });

  assert.equal(stats.prunedCount, 1);
  assert.ok(stats.savedChars > 5000);
  // Stale toolResult at index 1 is pruned
  assert.match(pruned[1].content[0].text, /pig-memory pruned read output/);
  // Recent toolResult at index 4 is untouched
  assert.equal(pruned[4].content[0].text.length, 6007);

  // Zero-allocation fast path: returns same array reference when nothing needs pruning
  const smallMsgs = [
    { role: "user", content: "hi" },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "short" }] },
    { role: "user", content: "next" },
    { role: "user", content: "last" },
  ];
  const unchanged = softPruneContextMessages(smallMsgs, {
    enabled: true,
    keepRecentTurns: 2,
    minChars: 4000,
  });
  assert.equal(unchanged.messages, smallMsgs);
  assert.equal(unchanged.stats.prunedCount, 0);
});

test("Worker model follows active session model dynamically when config.model is unset", async () => {
  const sessionModel = { provider: "antigravity", id: "gemini-neon-medium" };
  let capturedOptions: any = null;
  const mockCtx = {
    model: sessionModel,
    modelRegistry: {
      streamSimple: async function* (_m: any, _ctx: any, opts: any) {
        capturedOptions = opts;
        yield { type: "text_delta", delta: "{\"observations\":[]}" };
      },
    },
  };

  const resolved = await resolveWorkerModel({ ...DEFAULT_CONFIG, model: undefined }, mockCtx);
  assert.ok(resolved);
  assert.equal(resolved.model, sessionModel);

  const branch = makeSampleBranch();
  const index = buildSessionIndex(branch);
  const res = await runObserverPass({
    entries: [index.byNum.get(5)!],
    existingObservations: [],
    config: { ...DEFAULT_CONFIG, model: undefined },
    ctx: mockCtx,
  });
  assert.ok(res);
  assert.equal(res.observations.length, 0);
  assert.equal(res.coveredThrough.num, 5);
  assert.equal(capturedOptions?.reasoning, "low");
});

test("Layer 2: folds ledger, retires superseded observations, and parses JSON worker responses", async () => {
  const branch = makeSampleBranch();
  const ledger = foldMemoryLedger(branch);

  assert.equal(ledger.observations.length, 2);
  assert.equal(ledger.activeObservations.length, 1);
  assert.equal(ledger.activeObservations[0].id, "obs_2222bbbb");
  assert.equal(ledger.reflections.length, 1);
  assert.equal(ledger.lastObservedIndex, 4);

  assert.deepEqual(extractJsonObject("```json\n{\"ok\":true}\n```"), { ok: true });

  // Test single-shot Observer with mocked streamSimple
  const index = buildSessionIndex(branch);
  const mockCtx = {
    model: { provider: "mock", id: "mock-fast" },
    modelRegistry: {
      streamSimple: async function* () {
        yield {
          type: "text_delta",
          delta: JSON.stringify({
            observations: [
              { summary: "Checked src/server.ts next.", importance: "normal", refs: [5], files: ["src/server.ts"] },
            ],
          }),
        };
      },
    },
  };

  const obsRes = await runObserverPass({
    entries: [index.byNum.get(5)!],
    existingObservations: ledger.activeObservations,
    config: DEFAULT_CONFIG,
    ctx: mockCtx,
  });
  assert.ok(obsRes);
  assert.equal(obsRes.observations.length, 1);
  assert.deepEqual(obsRes.observations[0].refs, [5]);
  assert.equal(obsRes.coveredThrough.num, 5);

  // Test Reflector
  const mockRefCtx = {
    model: { provider: "mock", id: "mock-fast" },
    modelRegistry: {
      streamSimple: async function* () {
        yield {
          type: "text_delta",
          delta: JSON.stringify({
            reflections: [
              {
                summary: "Consolidated user constraints.",
                importance: "critical",
                sourceObsIds: ["obs_a", "obs_b"],
                refs: [1, 2],
              },
            ],
            supersededObsIds: ["obs_a"],
          }),
        };
      },
    },
  };
  const refRes = await runReflectorPass({
    activeObservations: [
      { id: "obs_a", summary: "A", importance: "high", refs: [1], createdAt: 1 },
      { id: "obs_b", summary: "B", importance: "high", refs: [2], createdAt: 2 },
      { id: "obs_c", summary: "C", importance: "normal", refs: [3], createdAt: 3 },
    ],
    existingReflections: [],
    config: DEFAULT_CONFIG,
    ctx: mockRefCtx,
  });
  assert.ok(refRes);
  assert.equal(refRes.reflections.length, 1);
  assert.deepEqual(refRes.supersededObsIds, ["obs_a"]);
});

test("Unified compaction summary + single-door memory_recall tool", () => {
  const branch = makeSampleBranch();
  const index = buildSessionIndex(branch, { trackCommands: ["git", "npm"] });
  const ledger = foldMemoryLedger(branch);

  const summary = renderHybridCompactionSummary(index, ledger, { firstKeptEntryId: "e5" });
  assert.match(summary, /## Reflections/);
  assert.match(summary, /ref_9999ffff/);
  assert.match(summary, /## Observations/);
  assert.match(summary, /obs_2222bbbb/);
  assert.match(summary, /## Touched Files/);
  assert.match(summary, /src\/cache\.ts/);
  assert.match(summary, /## Key Commands/);
  assert.match(summary, /git status/);

  // Recall by ID expands linked #N entries
  const byId = executeMemoryRecall({ id: "ref_9999ffff" }, branch, undefined, DEFAULT_CONFIG);
  assert.match(byId, /Reflection ref_9999ffff/);
  assert.match(byId, /Linked Source Context/);
  assert.match(byId, /\[#1 \| user\]/);

  // Recall by query hits both memories and raw transcript
  const byQuery = executeMemoryRecall({ query: "REDIS_TTL" }, branch, undefined, DEFAULT_CONFIG);
  assert.match(byQuery, /Session Hits/);

  // Recall modes
  const touched = executeMemoryRecall({ mode: "touched" }, branch, undefined, DEFAULT_CONFIG);
  assert.match(touched, /src\/cache\.ts/);

  const cmds = executeMemoryRecall({ mode: "commands" }, branch, undefined, DEFAULT_CONFIG);
  assert.match(cmds, /git status/);

  const mems = executeMemoryRecall({ mode: "memories" }, branch, undefined, DEFAULT_CONFIG);
  assert.match(mems, /ref_9999ffff/);

  // Expand & Range
  const exp = executeMemoryRecall({ expand: [1] }, branch, undefined, DEFAULT_CONFIG);
  assert.match(exp, /Redis cache timeout bug/);

  const rng = executeMemoryRecall({ range: [1, 3] }, branch, undefined, DEFAULT_CONFIG);
  assert.match(rng, /#1 \| user/);
  assert.match(rng, /#3 \| toolResult:read/);

  // Compaction token delta
  assert.equal(tokensSinceLastCompaction(branch, index), index.totalEstTokens);
});

test("Extension entrypoint registers all hooks, memory_recall tool, and /memory command", () => {
  const events: string[] = [];
  const tools: string[] = [];
  const commands: string[] = [];

  const mockPi = {
    on: (name: string) => events.push(name),
    registerTool: (t: { name: string }) => tools.push(t.name),
    registerCommand: (name: string) => commands.push(name),
    appendEntry: () => {},
  };

  pigMemoryExtension(mockPi);
  assert.deepEqual(events.sort(), ["agent_settled", "context", "session_before_compact", "turn_end"]);
  assert.deepEqual(tools, ["memory_recall"]);
  assert.deepEqual(commands, ["memory"]);
});
