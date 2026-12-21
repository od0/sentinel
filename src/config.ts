import { z } from "zod";
import type { GeminiThinkingLevel, LlmProviderName, TriageMode } from "./types.js";

const BooleanEnv = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined || v === "") return undefined;
    return v.toLowerCase() === "true" || v === "1";
  });

const NumberEnv = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined || v === "") return undefined;
    const n = Number(v);
    if (Number.isNaN(n)) throw new Error(`Invalid number env value: ${v}`);
    return n;
  });

const EnvSchema = z.object({
  PORT: NumberEnv.default("8080"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  TRIAGE_MODE: z.enum(["quarantine", "post_inbox"]).default("quarantine"),
  MARK_FILTERED_AS_READ: BooleanEnv.transform((v) => v ?? true),
  MIN_FILTER_CONFIDENCE: NumberEnv,
  WATCHDOG_TIMEOUT_SECONDS: NumberEnv.transform((v) => v ?? 120),
  CRITERIA_PATH: z.string().default("config/criteria.yaml"),

  GMAIL_USER_EMAIL: z.string().default(""),
  GMAIL_DWD_SERVICE_ACCOUNT_EMAIL: z.string().optional(),
  GMAIL_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GMAIL_CLIENT_ID: z.string().default(""),
  GMAIL_CLIENT_SECRET: z.string().default(""),
  GMAIL_REFRESH_TOKEN: z.string().default(""),
  GMAIL_PUBSUB_TOPIC: z.string().default(""),

  LLM_PROVIDER: z.enum(["gemini", "anthropic", "openai", "mock"]).default("gemini"),
  LLM_MODEL: z.string().default("gemini-helium"),
  GEMINI_THINKING_LEVEL: z
    .enum(["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"])
    .default("LOW"),

  GEMINI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),

  STATE_BACKEND: z.enum(["firestore", "memory"]).default("firestore"),
  GCP_PROJECT_ID: z.string().optional(),
  FIRESTORE_COLLECTION_PREFIX: z.string().default("inbox_sentinel"),

  AUTH_VERIFY_OIDC: BooleanEnv.transform((v) => v ?? true),
  WEBHOOK_AUDIENCE: z.string().optional(),
  WEBHOOK_INVOKER_EMAIL: z.string().optional(),
  ADMIN_TOKEN: z.string().optional(),
  PUBSUB_VERIFICATION_TOKEN: z.string().optional(),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default(
      "https://clax.dev,https://*.clax.dev,http://localhost:7480,http://*.localhost:7480,http://127.0.0.1:7480",
    ),

  PUSHOVER_APP_TOKEN: z.string().optional(),
  PUSHOVER_USER_KEY: z.string().optional(),
  NTFY_URL: z.string().optional(),
  NTFY_TOKEN: z.string().optional(),
  SLACK_WEBHOOK_URL: z.string().optional(),
});

export interface AppConfig {
  port: number;
  nodeEnv: "development" | "production" | "test";
  logLevel: "debug" | "info" | "warn" | "error";

  triageMode: TriageMode;
  markFilteredAsRead: boolean;
  minFilterConfidenceOverride?: number;
  watchdogTimeoutSeconds: number;
  criteriaPath: string;

  gmail: {
    userEmail: string;
    dwdServiceAccountEmail?: string;
    serviceAccountJson?: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    pubsubTopic: string;
  };

  llm: {
    provider: LlmProviderName;
    model: string;
    geminiThinkingLevel: GeminiThinkingLevel;
    geminiApiKey?: string;
    anthropicApiKey?: string;
    openaiApiKey?: string;
  };

  state: {
    backend: "firestore" | "memory";
    gcpProjectId?: string;
    collectionPrefix: string;
  };

  auth: {
    verifyOidc: boolean;
    webhookAudience?: string;
    webhookInvokerEmail?: string;
    adminToken?: string;
    pubsubVerificationToken?: string;
    corsAllowedOrigins: string[];
  };

  notify: {
    pushoverAppToken?: string;
    pushoverUserKey?: string;
    ntfyUrl?: string;
    ntfyToken?: string;
    slackWebhookUrl?: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.parse(env);
  return {
    port: parsed.PORT ?? 8080,
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    triageMode: parsed.TRIAGE_MODE,
    markFilteredAsRead: parsed.MARK_FILTERED_AS_READ,
    minFilterConfidenceOverride: parsed.MIN_FILTER_CONFIDENCE,
    watchdogTimeoutSeconds: parsed.WATCHDOG_TIMEOUT_SECONDS,
    criteriaPath: parsed.CRITERIA_PATH,
    gmail: {
      userEmail: parsed.GMAIL_USER_EMAIL,
      dwdServiceAccountEmail: parsed.GMAIL_DWD_SERVICE_ACCOUNT_EMAIL || undefined,
      serviceAccountJson: parsed.GMAIL_SERVICE_ACCOUNT_JSON || undefined,
      clientId: parsed.GMAIL_CLIENT_ID,
      clientSecret: parsed.GMAIL_CLIENT_SECRET,
      refreshToken: parsed.GMAIL_REFRESH_TOKEN,
      pubsubTopic: parsed.GMAIL_PUBSUB_TOPIC,
    },
    llm: {
      provider: parsed.LLM_PROVIDER,
      model: parsed.LLM_MODEL,
      geminiThinkingLevel: parsed.GEMINI_THINKING_LEVEL,
      geminiApiKey: parsed.GEMINI_API_KEY || undefined,
      anthropicApiKey: parsed.ANTHROPIC_API_KEY || undefined,
      openaiApiKey: parsed.OPENAI_API_KEY || undefined,
    },
    state: {
      backend: parsed.STATE_BACKEND,
      gcpProjectId: parsed.GCP_PROJECT_ID || undefined,
      collectionPrefix: parsed.FIRESTORE_COLLECTION_PREFIX,
    },
    auth: {
      verifyOidc: parsed.AUTH_VERIFY_OIDC,
      webhookAudience: parsed.WEBHOOK_AUDIENCE || undefined,
      webhookInvokerEmail: parsed.WEBHOOK_INVOKER_EMAIL || undefined,
      adminToken: parsed.ADMIN_TOKEN || undefined,
      pubsubVerificationToken: parsed.PUBSUB_VERIFICATION_TOKEN || undefined,
      corsAllowedOrigins: parsed.CORS_ALLOWED_ORIGINS.split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    },
    notify: {
      pushoverAppToken: parsed.PUSHOVER_APP_TOKEN || undefined,
      pushoverUserKey: parsed.PUSHOVER_USER_KEY || undefined,
      ntfyUrl: parsed.NTFY_URL || undefined,
      ntfyToken: parsed.NTFY_TOKEN || undefined,
      slackWebhookUrl: parsed.SLACK_WEBHOOK_URL || undefined,
    },
  };
}
