// A model's starting profile: its tier and what help it gets. Facts about the
// model (size, tool support) are only a prior: a manual override in config
// always wins, and SessionMonitor adjusts help live from what the model does.

import type { ModelInfo, Sampling } from "../providers/types.ts";
import type { MonitorThresholds } from "./monitor.ts";

export type Tier = "small" | "standard" | "large";

export interface ModelOverride {
  tier?: Tier;
  /** Force text tool calls (true) or native tool calls (false). */
  textTools?: boolean;
  contextWindow?: number;
  temperature?: number;
  /** Sampling settings for this model, over the ones Athena knows (top_p and so on). */
  sampling?: Sampling;
  /** Default thinking level for this model. */
  thinking?: "off" | "low" | "medium" | "high";
}

export interface ModelProfile {
  tier: Tier;
  /** Billions of parameters actually active per token, when known. */
  activeParamsB?: number;
  /** Billions of parameters in all, when known (more than the active ones for a mixture of experts). */
  totalParamsB?: number;
  textTools: boolean;
  thresholds: MonitorThresholds;
  why: string;
}

export const THRESHOLDS: Record<Tier, MonitorThresholds> = {
  small: { sameFailure: 2, malformed: 1, editMiss: 2 },
  standard: { sameFailure: 3, malformed: 2, editMiss: 2 },
  large: { sameFailure: 3, malformed: 2, editMiss: 3 },
};

const HOSTED = new Set(["anthropic", "gemini", "openrouter"]);

/** Active parameters in billions: MoE names like "35b-a3b" count the active part. */
export function activeParams(id: string, parameterCount?: number): number | undefined {
  const moe = id.match(/(\d+(?:\.\d+)?)b[-_]a(\d+(?:\.\d+)?)b/i);
  if (moe) return Number(moe[2]);
  if (parameterCount) return parameterCount / 1e9;
  const named = id.match(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?:$|[^a-z0-9])/i);
  return named ? Number(named[1]) : undefined;
}

/** All parameters in billions, active or not. */
export function totalParams(id: string, parameterCount?: number): number | undefined {
  if (parameterCount) return parameterCount / 1e9;
  const moe = id.match(/(\d+(?:\.\d+)?)b[-_]a(\d+(?:\.\d+)?)b/i);
  return moe ? Number(moe[1]) : activeParams(id);
}

export function buildProfile(providerName: string, info: ModelInfo, override: ModelOverride = {}): ModelProfile {
  const active = activeParams(info.id, info.parameterCount);
  const total = totalParams(info.id, info.parameterCount);
  let tier: Tier;
  let why: string;
  if (override.tier) {
    tier = override.tier;
    why = "set in config";
  } else if (active !== undefined) {
    // A mixture of experts knows what its whole size can hold but thinks with its active part: it behaves like
    // something in between (the geometric mean). For any other model the two are the same.
    const size = Math.sqrt(active * Math.max(total ?? active, active));
    tier = size <= 9 ? "small" : size <= 40 ? "standard" : "large";
    why = total && total > active * 1.2 ? `${total.toFixed(1)}B parameters, ${active.toFixed(1)}B active` : `${active.toFixed(1)}B active parameters`;
  } else if (HOSTED.has(providerName)) {
    tier = "large";
    why = "hosted model of unknown size";
  } else {
    tier = "standard";
    why = "size unknown";
  }
  const textTools = override.textTools ?? info.supportsTools === false;
  return { tier, activeParamsB: active, totalParamsB: total, textTools, thresholds: THRESHOLDS[tier], why };
}
