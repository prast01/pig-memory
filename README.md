# pig-memory

Unified **VCC (Virtual Context Compression) + Observational Memory** extension package for **PiG** — zero external npm dependencies, single compaction hook, and one unified `memory_recall` tool.

## Architecture

`pig-memory` merges deterministic structural compression (VCC) and semantic session memory (Observations & Reflections) into a single 2-tier engine:

```text
Session Branch (JSONL)
 ├── Layer 1: Deterministic VCC Engine (0 LLM cost)
 │    ├── Live lossless soft-pruning (`context` hook, zero-alloc fast path)
 │    ├── Single-pass `#N` sequential entry index + O(1) branch snapshot cache
 │    ├── Touched Files ledger (`read`, `write`, `edit`, `apply_patch`)
 │    └── Key Commands ledger (`git`, `npm`, `go`, `docker`, etc.)
 │
 ├── Layer 2: Observational Memory (single-shot JSON worker)
 │    ├── Background Observer & Reflector (`turn_end`, non-blocking)
 │    ├── Follows active session model dynamically (`"model": "session"`) with `reasoning: "low"`
 │    ├── Cross-linked `obs_xxxxxxxx` / `ref_xxxxxxxx` IDs citing exact `#N` refs
 │    └── Stored natively via `pi.appendEntry` (follows session branching)
 │
 └── Unified Surface
      ├── Single `session_before_compact` hook (hybrid summary, zero conflicts)
      ├── Idle auto-compaction trigger (`agent_settled`)
      ├── Single `memory_recall` tool (replaces both `recall` & `vcc_recall`)
      └── `/memory` slash command + `skills/memory`
```

## Key Features

- **Live lossless soft-pruning:** Replaces stale oversized `toolResult` outputs (older than the last N user turns) with a 1-line stub in the transient LLM payload without modifying the JSONL session file.
- **Cross-linked hybrid memory:** Every Observation and Reflection links directly to `#N` transcript entries, so `memory_recall({ id })` expands both the summary and exact source context in one call.
- **Dynamic session model:** Set `"model": "session"` (default) to automatically use whichever model is active in your PiG session, with lightweight `reasoning: "low"` for background consolidation.
- **Offline/fallback resilient:** Even without a worker model or auth, Layer 1 deterministic indexing, soft-pruning, touched files, command ledger, hybrid compaction, and `memory_recall` work 100%.
- **Zero npm runtime dependencies:** Pure TypeScript using Node built-ins (`node:fs`, `node:crypto`, `node:test`).

## Measured Performance

Benchmarked on a 500-entry (~1.5 MB) synthetic session with 100 oversized tool outputs (15 KB each):

| Operation | Latency | Impact |
| --- | --- | --- |
| `buildSessionIndex` (500 entries) | `~4.9 ms` | Cached O(1) across `turn_end` → `agent_settled` |
| `foldMemoryLedger` | `~0.3 ms` | Folds all `obs` / `ref` entries along branch |
| `searchIndex` | `~1.8 ms` | Ranked keyword + regex search |
| `softPrune` (first pass) | `~25.8 ms` | Pruned 97 stale outputs (**~88.9% token reduction**) |
| `softPrune` (already pruned) | `~0.08 ms` | Zero-allocation fast path |
| `renderHybridCompactionSummary` | `~0.5 ms` | Reflections + Observations + Files + Commands |

## Requirements

- **PiG** (Pi-in-Go) with extension support
- **Node.js** (tested on Node 22+ / 26+)

## Installation

1. Clone into your PiG tools directory:

```bash
git clone https://github.com/prast01/pig-memory.git ~/tools/pig-memory
```

2. Add the path to `packages` in `~/.pig/agent/settings.json` (remove `npm:pi-observational-memory` and `npm:@sting8k/pi-vcc` if previously installed):

```json
{
  "packages": [
    "/home/YOUR_USER/tools/pig-memory"
  ],
  "pig-memory": {
    "softPruneEnabled": true,
    "softPruneKeepRecentTurns": 3,
    "softPruneMinChars": 4000,
    "model": "session",
    "compactAfterTokensMode": "ratio",
    "compactAfterTokensRatio": 0.55,
    "observeAfterTokens": 16000,
    "reflectAfterTokens": 32000,
    "maxActiveObservations": 40,
    "observerChunkMaxTokens": 80000,
    "showWorkerNotifications": false,
    "passive": false
  }
}
```

3. Reload PiG with `/reload` (or start a new session).

## Configuration Reference

Configure globally in `~/.pig/agent/settings.json` under `"pig-memory"`, or per-project in `<cwd>/.pig/settings.json`:

| Option | Default | Description |
| --- | --- | --- |
| `softPruneEnabled` | `true` | Enable live lossless soft-pruning in `context` hook |
| `softPruneKeepRecentTurns` | `3` | Number of most recent user turns protected from pruning |
| `softPruneMinChars` | `4000` | Minimum `toolResult` character length eligible for soft-pruning |
| `model` | `"session"` | `"session"` (follows active session model) or `{ "provider", "id", "thinking" }` |
| `observeAfterTokens` | `16000` | Estimated uncovered tokens before triggering background Observer |
| `reflectAfterTokens` | `32000` | Estimated uncovered tokens before triggering background Reflector |
| `maxActiveObservations` | `40` | Max active observations kept before consolidation/trimming |
| `observerChunkMaxTokens` | `80000` | Max serialized tokens sent to Observer per pass |
| `compactAfterTokensMode` | `"ratio"` | `"ratio"` (fraction of context window) or `"fixed"` |
| `compactAfterTokensRatio` | `0.55` | Auto-compaction trigger ratio on `agent_settled` |
| `compactAfterTokensFixed` | `80000` | Fixed token threshold when mode is `"fixed"` |
| `passive` | `false` | Set `true` to disable automatic idle compaction |
| `trackCommands` | `["git", "npm", ...]` | Shell executables tracked in the deterministic command ledger |
| `skipCustomTypes` | `["agy-background-task", ...]` | Custom message types excluded from indexing/pruning |
| `skipForProviders` | `[]` | Providers where compaction defers to provider-native compaction |
| `showWorkerNotifications` | `false` | Show UI notifications when background Observer/Reflector runs |

## Tool: `memory_recall`

Single-door recall tool available to the agent:

- `memory_recall({ id: "obs_a1b2c3d4" })` — recover an observation/reflection and its linked `#N` source entries
- `memory_recall({ query: "redis timeout" })` — search both memories and raw `#N` entries (keywords or regex)
- `memory_recall({ range: [10, 25] })` — list chronological entries `#10..#25`
- `memory_recall({ expand: [12, 15] })` — return full lossless content of entries `#12` and `#15`
- `memory_recall({ mode: "touched" })` — list all files read/written/edited with `#N` refs
- `memory_recall({ mode: "commands" })` — list tracked shell commands with `#N` refs
- `memory_recall({ mode: "memories" })` — list all active observations and reflections
- Optional modifiers: `page` (1-based), `scope` (`"lineage"` default | `"all"` branches)

## Slash Command: `/memory`

- `/memory` or `/memory status` — show worker model, entries, cache hits, token budget, soft-prune savings, and memory/ledger counts
- `/memory observe` — manually trigger an Observer/Reflector pass
- `/memory compact` — manually trigger hybrid compaction
- `/memory recall <query>` — quick search from the prompt
- `/memory reload` — reload `pig-memory` config from `settings.json`

## Development & Testing

```bash
# Run unit tests
npm test

# Validate extension registration with PiG
pig install . --validate-only --json
```

## License

MIT
