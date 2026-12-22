---
name: memory
description: Unified session memory & transcript recall combining Observational Memory (reflections/observations) and VCC (#N indexing, touched files, command ledger). Use when recovering earlier decisions, files touched, or pruned/compacted tool outputs.
---

# Unified Memory (`memory_recall`)

Use `memory_recall` before saying earlier session context is gone.

## Modes (pick one per call)

- **Recover a memory + linked source:** `memory_recall({ id: "obs_..." })` or `{ id: "ref_..." }`
- **Search memories & raw transcript:** `memory_recall({ query: "auth middleware" })` (keywords or regex)
- **Read chronological entries:** `memory_recall({ range: [10, 20] })`
- **Expand exact full text:** `memory_recall({ expand: [12, 15] })`
- **List files worked on:** `memory_recall({ mode: "touched" })`
- **List tracked shell commands:** `memory_recall({ mode: "commands" })`
- **List all observations & reflections:** `memory_recall({ mode: "memories" })`

## Optional Modifiers

- `page`: 1-based page number for paginated results.
- `scope`: `"lineage"` (default, active branch) or `"all"` (all branches in the session file).
