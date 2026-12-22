import { renderHybridCompactionSummary } from "./compaction.ts";
import { loadConfig, resolveCompactThreshold } from "./config.ts";
import {
  foldMemoryLedger,
  tokensSinceLastCompaction,
  uncoveredEntriesAfter,
} from "./observation/ledger.ts";
import { runObserverPass, runReflectorPass } from "./observation/worker.ts";
import {
  executeMemoryRecall,
  MEMORY_RECALL_SCHEMA,
  type RecallParams,
} from "./recall-tool.ts";
import {
  ENTRY_TYPE_OBS,
  ENTRY_TYPE_REF,
  type LedgerState,
  type PigMemoryConfig,
  type SessionEntryLike,
  type SessionIndex,
} from "./types.ts";
import { buildSessionIndex } from "./vcc/indexer.ts";
import { softPruneContextMessages } from "./vcc/prune.ts";

class PigMemoryRuntime {
  config: PigMemoryConfig | null = null;
  consolidationInFlight = false;
  compactInFlight = false;
  compactHookInFlight = false;
  lastPruneStats = { prunedCount: 0, savedChars: 0 };
  cacheHits = 0;
  private cachedBranchKey = "";
  private cachedState: { index: SessionIndex; ledger: LedgerState } | null = null;

  getConfig(cwd?: string): PigMemoryConfig {
    if (!this.config) {
      this.config = loadConfig(cwd);
    }
    return this.config;
  }

  reloadConfig(cwd?: string): PigMemoryConfig {
    this.config = loadConfig(cwd);
    this.cachedBranchKey = "";
    this.cachedState = null;
    return this.config;
  }

  /**
   * O(1) memoized snapshot of (SessionIndex, LedgerState) for the active branch.
   * Prevents redundant full-branch scans across back-to-back turn_end / agent_settled / recall calls.
   */
  getBranchSnapshot(branch: SessionEntryLike[], config: PigMemoryConfig): { index: SessionIndex; ledger: LedgerState } {
    const len = branch.length;
    const firstId = len > 0 ? (branch[0]?.id ?? "") : "";
    const lastId = len > 0 ? (branch[len - 1]?.id ?? "") : "";
    const key = `${len}:${firstId}:${lastId}`;
    if (this.cachedState && this.cachedBranchKey === key) {
      this.cacheHits += 1;
      return this.cachedState;
    }
    const index = buildSessionIndex(branch, {
      trackCommands: config.trackCommands,
      skipCustomTypes: config.skipCustomTypes,
    });
    const ledger = foldMemoryLedger(branch);
    this.cachedBranchKey = key;
    this.cachedState = { index, ledger };
    return this.cachedState;
  }
}

export default function pigMemoryExtension(pi: any): void {
  const runtime = new PigMemoryRuntime();

  // 1. Layer 1 Live Soft-Pruning (zero-LLM token savings on every turn)
  pi.on("context", (event: any, ctx?: any) => {
    const config = runtime.getConfig(ctx?.cwd);
    const { messages, stats } = softPruneContextMessages(event.messages, {
      enabled: config.softPruneEnabled,
      keepRecentTurns: config.softPruneKeepRecentTurns,
      minChars: config.softPruneMinChars,
      skipCustomTypes: config.skipCustomTypes,
    });
    runtime.lastPruneStats = stats;
    if (messages !== event.messages) {
      return { messages };
    }
  });

  // 2. Layer 2 Background Observer & Reflector (single-shot, non-blocking)
  const maybeConsolidate = (ctx: any, force = false): void => {
    if (runtime.consolidationInFlight) return;
    const branch = ctx?.sessionManager?.getBranch?.() as SessionEntryLike[] | undefined;
    if (!branch || branch.length === 0) return;

    const config = runtime.getConfig(ctx.cwd);
    const { index, ledger } = runtime.getBranchSnapshot(branch, config);

    const uncoveredObs = uncoveredEntriesAfter(index, ledger.lastObservedIndex);
    const uncoveredRef = uncoveredEntriesAfter(index, ledger.lastReflectedIndex);

    const observerDue = force
      ? uncoveredObs.entries.length > 0
      : uncoveredObs.estTokens >= config.observeAfterTokens;
    const reflectorDue = force
      ? ledger.activeObservations.length >= 3
      : (uncoveredRef.estTokens >= config.reflectAfterTokens && ledger.activeObservations.length >= 4) ||
        ledger.activeObservations.length > config.maxActiveObservations;

    if (!observerDue && !reflectorDue) return;

    runtime.consolidationInFlight = true;
    void (async () => {
      try {
        let activeObs = ledger.activeObservations;

        if (observerDue) {
          const res = await runObserverPass({
            entries: uncoveredObs.entries,
            existingObservations: activeObs,
            config,
            ctx,
          });
          if (res) {
            pi.appendEntry(ENTRY_TYPE_OBS, {
              observations: res.observations,
              coveredThroughEntryId: res.coveredThrough.id,
              coveredThroughIndex: res.coveredThrough.num,
              tokensAtRun: index.totalEstTokens,
            });
            activeObs = [...activeObs, ...res.observations];
            if (config.showWorkerNotifications && ctx.hasUI) {
              ctx.ui?.notify?.(
                `pig-memory: observed ${res.observations.length} item(s) through #${res.coveredThrough.num}`,
                "info",
              );
            }
          }
        }

        if (reflectorDue && activeObs.length >= 3) {
          const refRes = await runReflectorPass({
            activeObservations: activeObs,
            existingReflections: ledger.reflections,
            config,
            ctx,
          });
          if (refRes && (refRes.reflections.length > 0 || refRes.supersededObsIds.length > 0)) {
            const lastEntry = index.entries[index.entries.length - 1];
            pi.appendEntry(ENTRY_TYPE_REF, {
              reflections: refRes.reflections,
              supersededObsIds: refRes.supersededObsIds,
              coveredThroughEntryId: lastEntry?.id ?? "",
              coveredThroughIndex: lastEntry?.num ?? 0,
              tokensAtRun: index.totalEstTokens,
            });
            if (config.showWorkerNotifications && ctx.hasUI) {
              ctx.ui?.notify?.(
                `pig-memory: consolidated ${refRes.reflections.length} reflection(s), retired ${refRes.supersededObsIds.length} obs`,
                "info",
              );
            }
          }
        }
      } catch {
        // Background memory workers must never disrupt the foreground session
      } finally {
        runtime.consolidationInFlight = false;
      }
    })();
  };

  pi.on("turn_end", (_event: any, ctx: any) => maybeConsolidate(ctx, false));

  // 3. Idle Auto-Compaction Trigger
  pi.on("agent_settled", (_event: any, ctx: any) => {
    const config = runtime.getConfig(ctx?.cwd);
    if (config.passive || runtime.compactInFlight) return;

    const branch = ctx?.sessionManager?.getBranch?.() as SessionEntryLike[] | undefined;
    if (!branch || branch.length === 0) return;

    const { index } = runtime.getBranchSnapshot(branch, config);
    const progress = tokensSinceLastCompaction(branch, index);
    const contextWindow = typeof ctx?.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
    const threshold = resolveCompactThreshold(config, contextWindow);
    if (progress < threshold) return;

    runtime.compactInFlight = true;
    const hasUI = Boolean(ctx.hasUI);
    const ui = ctx.ui;

    setTimeout(() => {
      try {
        if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
          runtime.compactInFlight = false;
          return;
        }
        ctx.compact({
          onComplete: () => {
            runtime.compactInFlight = false;
            if (hasUI) ui?.notify?.("pig-memory: hybrid compaction complete", "info");
          },
          onError: () => {
            runtime.compactInFlight = false;
          },
        });
      } catch {
        runtime.compactInFlight = false;
      }
    }, 0);
  });

  // 4. Unified Hybrid Compaction Hook (zero conflict between VCC & Observation)
  pi.on("session_before_compact", async (event: any, ctx: any) => {
    if (runtime.compactHookInFlight) {
      return { cancel: true };
    }
    const config = runtime.getConfig(ctx?.cwd);
    const provider = ctx?.model?.provider;
    if (
      typeof provider === "string" &&
      config.skipForProviders.some((p) => p.toLowerCase() === provider.toLowerCase())
    ) {
      return;
    }

    runtime.compactHookInFlight = true;
    try {
      const branchEntries = (event?.branchEntries ?? []) as SessionEntryLike[];
      const firstKeptEntryId = event?.preparation?.firstKeptEntryId;
      const tokensBefore = event?.preparation?.tokensBefore ?? 0;

      const { index, ledger } = runtime.getBranchSnapshot(branchEntries, config);
      const summary = renderHybridCompactionSummary(index, ledger, {
        firstKeptEntryId,
        maxActiveObservations: config.maxActiveObservations,
      });

      if (!summary) return;

      return {
        compaction: {
          summary,
          firstKeptEntryId,
          tokensBefore,
          details: {
            engine: "pig-memory",
            reflections: ledger.reflections.length,
            observations: ledger.activeObservations.length,
            touchedFiles: index.touchedFiles.size,
            commands: index.commands.length,
          },
        },
      };
    } finally {
      runtime.compactHookInFlight = false;
    }
  });

  // 5. Single Unified Recall Tool (replaces both `recall` and `vcc_recall`)
  pi.registerTool({
    name: "memory_recall",
    label: "Memory Recall",
    description: [
      "Unified session memory & transcript recall (combines Observational Memory + VCC).",
      "Use before saying earlier context is gone or when you need exact source details.",
      "",
      "Pass one per call:",
      "- id: 'obs_...' or 'ref_...' — recover full observation/reflection AND its linked #N source entries.",
      "- query: keyword or regex search across both memories and raw #N entries.",
      "- range: [from, to] — entries #from..#to in chronological order.",
      "- expand: [N, ...] — full lossless text of #N entries.",
      "- mode: 'touched' (files worked on), 'commands' (tracked shell commands), or 'memories' (all observations/reflections).",
      "",
      "Optional modifiers: page (1-based), scope ('lineage' default | 'all' branches).",
    ].join("\n"),
    promptSnippet:
      "Unified memory recall (Observations + VCC). One per call: id ('obs_...'/'ref_...'), " +
      "query (search memories + transcript), range:[from,to], expand:[N], mode:'touched'|'commands'|'memories'.",
    parameters: MEMORY_RECALL_SCHEMA,
    async execute(_toolCallId: string, params: RecallParams, _signal: any, _onUpdate: any, ctx: any) {
      const config = runtime.getConfig(ctx?.cwd);
      const branch = (ctx?.sessionManager?.getBranch?.() ?? []) as SessionEntryLike[];
      const sessionFile = ctx?.sessionManager?.getSessionFile?.() as string | undefined;
      const text = executeMemoryRecall(params ?? {}, branch, sessionFile, config);
      return {
        content: [{ type: "text", text }],
        details: undefined,
      };
    },
  });

  // 6. /memory Slash Command
  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("memory", {
      description: "Inspect or control pig-memory (status | observe | compact | recall <query> | reload)",
      handler: async (args: string, ctx: any) => {
        const sub = (args ?? "").trim();
        const [cmd, ...rest] = sub.split(/\s+/);
        const config = runtime.getConfig(ctx?.cwd);
        const branch = (ctx?.sessionManager?.getBranch?.() ?? []) as SessionEntryLike[];
        const { index, ledger } = runtime.getBranchSnapshot(branch, config);

        if (cmd === "reload") {
          runtime.reloadConfig(ctx?.cwd);
          ctx?.ui?.notify?.("pig-memory: config reloaded", "info");
          return;
        }
        if (cmd === "observe") {
          maybeConsolidate(ctx, true);
          ctx?.ui?.notify?.("pig-memory: triggered observer/reflector pass", "info");
          return;
        }
        if (cmd === "compact") {
          ctx?.compact?.({});
          return;
        }
        if (cmd === "recall" && rest.length > 0) {
          const out = executeMemoryRecall(
            { query: rest.join(" ") },
            branch,
            ctx?.sessionManager?.getSessionFile?.(),
            config,
          );
          ctx?.ui?.notify?.(out.slice(0, 600), "info");
          return;
        }

        const progress = tokensSinceLastCompaction(branch, index);
        const threshold = resolveCompactThreshold(
          config,
          typeof ctx?.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined,
        );
        const modelLabel = config.model
          ? `override (${config.model.provider}/${config.model.id})`
          : `session (${ctx?.model?.provider ?? "?"}/${ctx?.model?.id ?? "?"})`;
        const msg = [
          `pig-memory status:`,
          `• Worker model: ${modelLabel}`,
          `• Entries: ${index.entries.length} (~${index.totalEstTokens.toLocaleString()} est tokens, cache hits: ${runtime.cacheHits})`,
          `• Compaction budget: ~${progress.toLocaleString()} / ${threshold.toLocaleString()} tokens`,
          `• Live soft-prune saved: ${runtime.lastPruneStats.prunedCount} outputs (~${Math.round(runtime.lastPruneStats.savedChars / 4).toLocaleString()} tokens)`,
          `• Memories: ${ledger.reflections.length} reflections, ${ledger.activeObservations.length} active observations`,
          `• Ledgers: ${index.touchedFiles.size} touched files, ${index.commands.length} tracked commands`,
        ].join("\n");
        ctx?.ui?.notify?.(msg, "info");
      },
    });
  }
}
