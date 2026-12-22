import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PigMemoryConfig } from "./types.ts";

export const DEFAULT_CONFIG: PigMemoryConfig = {
  softPruneEnabled: true,
  softPruneKeepRecentTurns: 3,
  softPruneMinChars: 4000,

  trackCommands: [
    "git",
    "gh",
    "docker",
    "ssh",
    "kubectl",
    "npm",
    "bun",
    "pnpm",
    "go",
    "cargo",
    "python",
    "python3",
    "php",
    "artisan",
    "adb",
    "gradle",
    "pytest",
    "vitest",
  ],
  skipCustomTypes: [
    "agy-background-task",
    "ask-antigravity-result",
  ],
  skipForProviders: [],

  observeAfterTokens: 16_000,
  reflectAfterTokens: 32_000,
  maxActiveObservations: 40,
  observerChunkMaxTokens: 80_000,

  compactAfterTokensMode: "ratio",
  compactAfterTokensRatio: 0.55,
  compactAfterTokensFixed: 80_000,
  passive: false,
  showWorkerNotifications: false,
};

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function stringArray(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return fallback;
  return val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/**
 * Load unified config from:
 * 1. Global ~/.pig/agent/settings.json ("pig-memory", falling back to "observational-memory")
 * 2. Legacy ~/.pig/agent/pi-vcc-config.json (for trackCommands / skipCustomTypes / skipForProviders)
 * 3. Project <cwd>/.pig/settings.json ("pig-memory") if present
 */
export function loadConfig(cwd?: string): PigMemoryConfig {
  const pigDir = path.join(os.homedir(), ".pig", "agent");
  const globalSettings = readJsonSafe(path.join(pigDir, "settings.json")) ?? {};
  const legacyVcc = readJsonSafe(path.join(pigDir, "pi-vcc-config.json")) ?? {};
  const projectSettings = cwd ? (readJsonSafe(path.join(cwd, ".pig", "settings.json")) ?? {}) : {};

  const legacyOm =
    globalSettings["observational-memory"] && typeof globalSettings["observational-memory"] === "object"
      ? (globalSettings["observational-memory"] as Record<string, unknown>)
      : {};
  const globalMem =
    globalSettings["pig-memory"] && typeof globalSettings["pig-memory"] === "object"
      ? (globalSettings["pig-memory"] as Record<string, unknown>)
      : {};
  const projectMem =
    projectSettings["pig-memory"] && typeof projectSettings["pig-memory"] === "object"
      ? (projectSettings["pig-memory"] as Record<string, unknown>)
      : {};

  // Merge priority: defaults < legacyOm/legacyVcc < global pig-memory < project pig-memory
  const merged: Record<string, unknown> = {
    ...legacyOm,
    trackCommands: legacyVcc.trackCommands ?? DEFAULT_CONFIG.trackCommands,
    skipCustomTypes: legacyVcc.skipCustomTypes ?? DEFAULT_CONFIG.skipCustomTypes,
    skipForProviders: legacyVcc.skipForProviders ?? DEFAULT_CONFIG.skipForProviders,
    ...globalMem,
    ...projectMem,
  };

  let model: PigMemoryConfig["model"] = undefined;
  const rawModel = merged.model;
  if (rawModel && typeof rawModel === "object") {
    const m = rawModel as Record<string, unknown>;
    if (typeof m.provider === "string" && typeof m.id === "string") {
      model = {
        provider: m.provider,
        id: m.id,
        thinking: typeof m.thinking === "string" ? m.thinking : undefined,
      };
    }
  } else if (rawModel === "session" || rawModel === null) {
    model = undefined;
  }

  return {
    softPruneEnabled:
      typeof merged.softPruneEnabled === "boolean"
        ? merged.softPruneEnabled
        : DEFAULT_CONFIG.softPruneEnabled,
    softPruneKeepRecentTurns: clampNumber(
      merged.softPruneKeepRecentTurns,
      1,
      20,
      DEFAULT_CONFIG.softPruneKeepRecentTurns,
    ),
    softPruneMinChars: clampNumber(
      merged.softPruneMinChars,
      500,
      200_000,
      DEFAULT_CONFIG.softPruneMinChars,
    ),
    trackCommands: stringArray(merged.trackCommands, DEFAULT_CONFIG.trackCommands),
    skipCustomTypes: stringArray(merged.skipCustomTypes, DEFAULT_CONFIG.skipCustomTypes),
    skipForProviders: stringArray(merged.skipForProviders, DEFAULT_CONFIG.skipForProviders),
    model,
    observeAfterTokens: clampNumber(
      merged.observeAfterTokens,
      2_000,
      500_000,
      DEFAULT_CONFIG.observeAfterTokens,
    ),
    reflectAfterTokens: clampNumber(
      merged.reflectAfterTokens,
      4_000,
      1_000_000,
      DEFAULT_CONFIG.reflectAfterTokens,
    ),
    maxActiveObservations: clampNumber(
      merged.maxActiveObservations,
      5,
      200,
      DEFAULT_CONFIG.maxActiveObservations,
    ),
    observerChunkMaxTokens: clampNumber(
      merged.observerChunkMaxTokens,
      8_000,
      300_000,
      DEFAULT_CONFIG.observerChunkMaxTokens,
    ),
    compactAfterTokensMode:
      merged.compactAfterTokensMode === "fixed" ? "fixed" : "ratio",
    compactAfterTokensRatio: clampNumber(
      merged.compactAfterTokensRatio,
      0.2,
      0.92,
      DEFAULT_CONFIG.compactAfterTokensRatio,
    ),
    compactAfterTokensFixed: clampNumber(
      merged.compactAfterTokensFixed,
      8_000,
      1_000_000,
      DEFAULT_CONFIG.compactAfterTokensFixed,
    ),
    passive:
      typeof merged.passive === "boolean" ? merged.passive : DEFAULT_CONFIG.passive,
    showWorkerNotifications:
      typeof merged.showWorkerNotifications === "boolean"
        ? merged.showWorkerNotifications
        : DEFAULT_CONFIG.showWorkerNotifications,
  };
}

export function resolveCompactThreshold(config: PigMemoryConfig, contextWindow?: number): number {
  if (config.compactAfterTokensMode === "fixed") {
    return config.compactAfterTokensFixed;
  }
  const win = typeof contextWindow === "number" && contextWindow > 0 ? contextWindow : 128_000;
  return Math.max(12_000, Math.floor(win * config.compactAfterTokensRatio));
}
