# pig-memory

Unified **VCC + Observational Memory** extension package for **PiG** — combining deterministic zero-LLM structural compression with cross-linked semantic observations/reflections in a single conflict-free extension.

## Why Unified?

Running `pi-vcc` and `pi-observational-memory` separately means two compaction hooks, two separate recall tools (`recall` + `vcc_recall`), and unlinked memory layers. `pig-memory` merges them into one lean, faster 2-tier architecture:

1. **Layer 1 — Deterministic VCC Engine (zero LLM cost):**
   - **Live lossless soft-pruning (`context` hook):** trims stale oversized `toolResult` payloads older than recent turns into compact 1-line stubs without touching the JSONL session file.
   - **Single-pass `#N` indexing:** tracks every message entry sequentially (`#1`, `#2`, ...), builds a **Touched Files** ledger (`read`, `write`, `edit`, `apply_patch`), and builds a **Key Commands** ledger (`git`, `npm`, `go`, `docker`, etc.).
2. **Layer 2 — Single-Shot Observational Memory (cross-linked to `#N`):**
   - Non-blocking background **Observer** and **Reflector** passes using fast single-shot structured JSON calls (instead of heavy multi-turn worker loops).
   - Every `obs_xxxxxxxx` and `ref_xxxxxxxx` cites exact `#N` entry refs and is stored natively via `pi.appendEntry(...)` so it follows session branching.
   - Works gracefully offline/without a worker model — Layer 1 deterministic compaction & recall still function 100%.
3. **One Unified `session_before_compact` Hook:**
   - Zero compaction hook conflicts. Emits Reflections + Active Observations + Uncovered Turn Highlights + Touched Files + Key Commands.
4. **One Unified `memory_recall` Tool:**
   - Replaces both `recall` and `vcc_recall` with one tool (`id`, `query`, `range`, `expand`, `mode: 'touched'|'commands'|'memories'`, `scope: 'lineage'|'all'`, `page`).

## Setup

Add `/home/informatika-25/tools/pig-memory` to `packages` in `~/.pig/agent/settings.json` (and remove `npm:pi-observational-memory` + `npm:@sting8k/pi-vcc` to avoid duplicate hooks).

Optional config in `~/.pig/agent/settings.json` under `"pig-memory"` (automatically inherits legacy `"observational-memory"` and `pi-vcc-config.json` values if unset):

```json
{
  "pig-memory": {
    "softPruneEnabled": true,
    "softPruneKeepRecentTurns": 3,
    "softPruneMinChars": 4000,
    "model": {
      "provider": "getvibe",
      "id": "deepseek-v4.1-flash-1017",
      "thinking": "medium"
    },
    "observeAfterTokens": 16000,
    "reflectAfterTokens": 32000,
    "compactAfterTokensMode": "ratio",
    "compactAfterTokensRatio": 0.55,
    "passive": false
  }
}
```

## Slash Command

- `/memory` (or `/memory status`) — inspect entries, token budget, live prune savings, observations/reflections, touched files, commands.
- `/memory observe` — manually trigger an Observer/Reflector pass.
- `/memory compact` — manually trigger hybrid compaction.
- `/memory recall <query>` — quick search from the prompt.
- `/memory reload` — reload config from `settings.json`.

## Testing

```bash
npm test
```
