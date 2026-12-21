import type { TokenUsage } from "../types.js";

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
}

/**
 * Approximate paid-tier API pricing per 1M tokens for eval cost estimation.
 * Override or extend as pricing evolves.
 */
const MODEL_PRICING: Record<string, ModelPricing> = {
  // Gemini 4 / Periodic Table series (Dec 2026)
  "gemini-helium": {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedInputPerMillionUsd: 0.075, // 95% implicit cache discount
  },
  "gemini-4-hydrogen": {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedInputPerMillionUsd: 0.15,
  },
  "gemini-2.5-flash": {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
    cachedInputPerMillionUsd: 0.03,
  },
  "gemini-2.5-flash-lite": {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    cachedInputPerMillionUsd: 0.01,
  },
  // Anthropic Claude
  "claude-haiku-4-5": {
    inputPerMillionUsd: 1.0,
    outputPerMillionUsd: 5.0,
    cachedInputPerMillionUsd: 0.1,
  },
  "claude-3-5-haiku-latest": {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.08,
  },
  "claude-sonnet-4-5": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
  },
  // OpenAI
  "gpt-4.1-mini": {
    inputPerMillionUsd: 0.4,
    outputPerMillionUsd: 1.6,
    cachedInputPerMillionUsd: 0.1,
  },
  "gpt-4o-mini": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cachedInputPerMillionUsd: 0.075,
  },
  "gpt-5-mini": {
    inputPerMillionUsd: 0.25,
    outputPerMillionUsd: 2.0,
    cachedInputPerMillionUsd: 0.025,
  },
};

export function estimateCostUsd(model: string, usage: TokenUsage): number {
  const key = Object.keys(MODEL_PRICING).find(
    (k) => model === k || model.startsWith(`${k}-`),
  );
  const pricing = key ? MODEL_PRICING[key] : undefined;
  if (!pricing) return 0;

  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const uncachedInput = Math.max(0, usage.inputTokens - cached);
  const outputTotal = usage.outputTokens + (usage.thinkingTokens ?? 0);

  return (
    (uncachedInput * pricing.inputPerMillionUsd +
      cached * pricing.cachedInputPerMillionUsd +
      outputTotal * pricing.outputPerMillionUsd) /
    1_000_000
  );
}
