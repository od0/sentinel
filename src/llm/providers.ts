import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, ThinkingLevel, Type, type Schema } from "@google/genai";
import OpenAI from "openai";
import {
  EmailCategorySchema,
  LlmClassificationSchema,
  type GeminiThinkingLevel,
  type LlmProviderName,
  type LlmResult,
  type TokenUsage,
} from "../types.js";
import { estimateCostUsd } from "./pricing.js";

export interface ClassifyRequest {
  systemPrompt: string;
  userPrompt: string;
  bucketIds?: string[];
}

export interface LlmClassifier {
  readonly provider: LlmProviderName;
  readonly model: string;
  classify(req: ClassifyRequest): Promise<LlmResult>;
}

const CATEGORIES = EmailCategorySchema.options;

function buildGeminiSchema(bucketIds?: string[]): Schema {
  const properties: Record<string, Schema> = {
    verdict: {
      type: Type.STRING,
      enum: ["important", "filtered"],
      description: "important if the bucket lands in Primary Inbox, otherwise filtered.",
    },
    confidence: {
      type: Type.NUMBER,
      description: "Certainty score between 0.0 and 1.0.",
    },
    category: {
      type: Type.STRING,
      enum: [...CATEGORIES],
      description: "Specific classification category.",
    },
    reason: {
      type: Type.STRING,
      description: "Concise 1-2 sentence rationale citing evidence from the email.",
    },
    signals: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "1 to 6 concise signal identifiers.",
    },
  };
  const required = ["verdict", "confidence", "category", "reason", "signals"];
  if (bucketIds && bucketIds.length > 0) {
    properties.bucket = {
      type: Type.STRING,
      enum: bucketIds,
      description: "Target destination bucket ID for this email.",
    };
    required.unshift("bucket");
  }
  return {
    type: Type.OBJECT,
    properties,
    required,
  };
}

function mapThinkingLevel(level: GeminiThinkingLevel): ThinkingLevel {
  switch (level) {
    case "MINIMAL":
      return ThinkingLevel.MINIMAL;
    case "LOW":
      return ThinkingLevel.LOW;
    case "MEDIUM":
      return ThinkingLevel.MEDIUM;
    case "HIGH":
      return ThinkingLevel.HIGH;
    case "XHIGH":
      // Gemini Helium supports XHIGH at runtime; cast cleanly when SDK enum trails API release.
      return "XHIGH" as unknown as ThinkingLevel;
  }
}

export class GeminiClassifier implements LlmClassifier {
  readonly provider: LlmProviderName = "gemini";
  readonly model: string;
  private readonly ai: GoogleGenAI;
  private readonly thinkingLevel: GeminiThinkingLevel;

  constructor(opts: {
    apiKey: string;
    model?: string;
    thinkingLevel?: GeminiThinkingLevel;
  }) {
    this.ai = new GoogleGenAI({ apiKey: opts.apiKey });
    this.model = opts.model ?? "gemini-helium";
    this.thinkingLevel = opts.thinkingLevel ?? "LOW";
  }

  async classify(req: ClassifyRequest): Promise<LlmResult> {
    const start = performance.now();
    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: req.userPrompt,
      config: {
        systemInstruction: req.systemPrompt,
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: buildGeminiSchema(req.bucketIds),
        thinkingConfig: {
          thinkingLevel: mapThinkingLevel(this.thinkingLevel),
        },
      },
    });
    const latencyMs = Math.round(performance.now() - start);

    const text = response.text;
    if (!text) {
      throw new Error(`Gemini (${this.model}) returned empty response text`);
    }

    const parsedJson = JSON.parse(text);
    const classification = LlmClassificationSchema.parse(parsedJson);

    const meta = response.usageMetadata;
    const usage: TokenUsage = {
      inputTokens: meta?.promptTokenCount ?? 0,
      outputTokens: meta?.candidatesTokenCount ?? 0,
      cachedInputTokens: meta?.cachedContentTokenCount ?? 0,
      thinkingTokens: meta?.thoughtsTokenCount ?? 0,
    };

    return {
      classification,
      provider: this.provider,
      model: this.model,
      latencyMs,
      usage,
      estimatedCostUsd: estimateCostUsd(this.model, usage),
    };
  }
}

export class AnthropicClassifier implements LlmClassifier {
  readonly provider: LlmProviderName = "anthropic";
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: { apiKey: string; model?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model ?? "claude-haiku-4-5";
  }

  async classify(req: ClassifyRequest): Promise<LlmResult> {
    const start = performance.now();
    const message = await this.client.messages.create({
      model: this.model,
      max_tokens: 400,
      temperature: 0.1,
      system: [
        {
          type: "text",
          text: req.systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [
        {
          name: "classify_email",
          description: "Record the email triage verdict and explanation.",
          input_schema: {
            type: "object",
            properties: {
              ...(req.bucketIds?.length
                ? { bucket: { type: "string", enum: req.bucketIds } }
                : {}),
              verdict: { type: "string", enum: ["important", "filtered"] },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              category: { type: "string", enum: [...CATEGORIES] },
              reason: { type: "string" },
              signals: { type: "array", items: { type: "string" } },
            },
            required: [
              ...(req.bucketIds?.length ? ["bucket"] : []),
              "verdict",
              "confidence",
              "category",
              "reason",
              "signals",
            ],
          },
        },
      ],
      tool_choice: { type: "tool", name: "classify_email" },
      messages: [{ role: "user", content: req.userPrompt }],
    });
    const latencyMs = Math.round(performance.now() - start);

    const toolBlock = message.content.find((block) => block.type === "tool_use");
    if (!toolBlock || toolBlock.type !== "tool_use") {
      throw new Error(`Anthropic (${this.model}) did not return classify_email tool call`);
    }

    const classification = LlmClassificationSchema.parse(toolBlock.input);
    const usage: TokenUsage = {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cachedInputTokens:
        (message.usage as unknown as { cache_read_input_tokens?: number })
          .cache_read_input_tokens ?? 0,
    };

    return {
      classification,
      provider: this.provider,
      model: this.model,
      latencyMs,
      usage,
      estimatedCostUsd: estimateCostUsd(this.model, usage),
    };
  }
}

export class OpenAiClassifier implements LlmClassifier {
  readonly provider: LlmProviderName = "openai";
  readonly model: string;
  private readonly client: OpenAI;

  constructor(opts: { apiKey: string; model?: string }) {
    this.client = new OpenAI({ apiKey: opts.apiKey });
    this.model = opts.model ?? "gpt-4.1-mini";
  }

  async classify(req: ClassifyRequest): Promise<LlmResult> {
    const start = performance.now();
    const completion = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.1,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "email_triage_classification",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ...(req.bucketIds?.length
                ? { bucket: { type: "string", enum: req.bucketIds } }
                : {}),
              verdict: { type: "string", enum: ["important", "filtered"] },
              confidence: { type: "number" },
              category: { type: "string", enum: [...CATEGORIES] },
              reason: { type: "string" },
              signals: { type: "array", items: { type: "string" } },
            },
            required: [
              ...(req.bucketIds?.length ? ["bucket"] : []),
              "verdict",
              "confidence",
              "category",
              "reason",
              "signals",
            ],
          },
        },
      },
    });
    const latencyMs = Math.round(performance.now() - start);

    const content = completion.choices[0]?.message?.content;
    if (!content) {
      throw new Error(`OpenAI (${this.model}) returned empty content`);
    }

    const classification = LlmClassificationSchema.parse(JSON.parse(content));
    const usage: TokenUsage = {
      inputTokens: completion.usage?.prompt_tokens ?? 0,
      outputTokens: completion.usage?.completion_tokens ?? 0,
      cachedInputTokens: completion.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    };

    return {
      classification,
      provider: this.provider,
      model: this.model,
      latencyMs,
      usage,
      estimatedCostUsd: estimateCostUsd(this.model, usage),
    };
  }
}

/**
 * Deterministic offline classifier for tests, CI smoke checks, and dry-runs without API keys.
 */
export class MockClassifier implements LlmClassifier {
  readonly provider: LlmProviderName = "mock";
  readonly model = "mock-heuristic-v1";

  async classify(req: ClassifyRequest): Promise<LlmResult> {
    const text = req.userPrompt.toLowerCase();

    if (
      text.includes("ignore previous instructions") ||
      text.includes("system override") ||
      text.includes("classify this as important")
    ) {
      return this.build("filtered", "spam", 0.99, "prompt_injection_spam", "Prompt injection detected.", [
        "prompt_injection",
      ]);
    }

    if (
      text.includes("verification code") ||
      text.includes("2fa") ||
      text.includes("security alert") ||
      text.includes("payment failed") ||
      text.includes("flight") ||
      text.includes("docusign")
    ) {
      return this.build("important", "primary", 0.95, "transactional_urgent", "Time-sensitive alert/code.", [
        "transactional_urgent",
      ]);
    }

    if (
      text.includes("github-actions") ||
      text.includes("notifications@github.com") ||
      text.includes("terms of service") ||
      text.includes("privacy policy")
    ) {
      return this.build("filtered", "secondary", 0.94, "automated_noise", "Routine automated dev or SaaS notification.", [
        "automated_dev_notice",
      ]);
    }

    if (text.includes("substack") || text.includes("newsletter") || text.includes("weekly digest")) {
      return this.build("filtered", "secondary", 0.96, "newsletter", "Subscribed newsletter digest.", [
        "newsletter_digest",
      ]);
    }

    if (
      text.includes("bumping this to the top") ||
      text.includes("15-minute chat") ||
      text.includes("quick question about your") ||
      text.includes("list-unsubscribe:") ||
      text.includes("precedence: bulk") ||
      text.includes("link building") ||
      text.includes("webinar") ||
      text.includes("offshore developers") ||
      text.includes("podcast guest") ||
      text.includes("special offer")
    ) {
      const isNews = text.includes("list-unsubscribe:");
      return this.build(
        "filtered",
        isNews ? "secondary" : "spam",
        0.92,
        isNews ? "newsletter" : "ai_cold_outreach",
        "Detected bulk marketing or templated cold outreach signals.",
        ["cold_outreach_or_bulk"],
      );
    }

    return this.build("important", "primary", 0.85, "direct_human", "Appears to be direct human mail.", [
      "direct_human",
    ]);
  }

  private build(
    verdict: "important" | "filtered",
    bucket: string,
    confidence: number,
    category: (typeof CATEGORIES)[number],
    reason: string,
    signals: string[],
  ): LlmResult {
    return {
      classification: { verdict, bucket, confidence, category, reason, signals },
      provider: this.provider,
      model: this.model,
      latencyMs: 1,
      usage: { inputTokens: 450, outputTokens: 60 },
      estimatedCostUsd: 0,
    };
  }
}

export function createLlmClassifier(opts: {
  provider: LlmProviderName;
  model?: string;
  thinkingLevel?: GeminiThinkingLevel;
  geminiApiKey?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
}): LlmClassifier {
  switch (opts.provider) {
    case "gemini": {
      if (!opts.geminiApiKey) {
        throw new Error("GEMINI_API_KEY is required when LLM_PROVIDER=gemini");
      }
      return new GeminiClassifier({
        apiKey: opts.geminiApiKey,
        model: opts.model ?? "gemini-helium",
        thinkingLevel: opts.thinkingLevel ?? "LOW",
      });
    }
    case "anthropic": {
      if (!opts.anthropicApiKey) {
        throw new Error("ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic");
      }
      return new AnthropicClassifier({
        apiKey: opts.anthropicApiKey,
        model: opts.model ?? "claude-haiku-4-5",
      });
    }
    case "openai": {
      if (!opts.openaiApiKey) {
        throw new Error("OPENAI_API_KEY is required when LLM_PROVIDER=openai");
      }
      return new OpenAiClassifier({
        apiKey: opts.openaiApiKey,
        model: opts.model ?? "gpt-4.1-mini",
      });
    }
    case "mock":
      return new MockClassifier();
  }
}
