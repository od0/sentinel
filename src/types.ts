import { z } from "zod";

export type TriageMode = "quarantine" | "post_inbox";
export type LlmProviderName = "gemini" | "anthropic" | "openai" | "mock";
export type GeminiThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
export type Verdict = "important" | "filtered";
export type BucketColor = "green" | "blue" | "violet" | "amber" | "red";

export interface TriageBucket {
  id: string;
  name: string;
  gmailLabel: string;
  keepInInbox: boolean;
  markRead: boolean;
  sidebarVisibility: "show" | "hide";
  color: BucketColor;
  description: string;
  criteria: string[];
  senders: string[];
  domains: string[];
  isDefaultFailOpen?: boolean;
}

export const EmailCategorySchema = z.enum([
  "direct_human",
  "work_thread",
  "warm_intro",
  "calendar",
  "security_auth",
  "transactional_urgent",
  "ai_cold_outreach",
  "newsletter",
  "marketing_promo",
  "automated_noise",
  "prompt_injection_spam",
  "other",
]);

export type EmailCategory = z.infer<typeof EmailCategorySchema>;

export const LlmClassificationSchema = z.object({
  verdict: z.enum(["important", "filtered"]),
  bucket: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1),
  category: EmailCategorySchema,
  reason: z.string().min(1).max(600),
  signals: z.array(z.string().max(160)).max(10).default([]),
});

export type LlmClassification = z.infer<typeof LlmClassificationSchema>;

export interface ParsedEmail {
  id: string;
  threadId: string;
  internalDateMs: number;
  fromRaw: string;
  fromName: string;
  fromEmail: string;
  fromDomain: string;
  replyToEmail?: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
  bodyText: string;
  labelIds: string[];
  headers: {
    listUnsubscribe?: string;
    listId?: string;
    sender?: string;
    googleCalendarNotification?: string;
    originalSender?: string;
    originalFrom?: string;
    googleGroupId?: string;
    precedence?: string;
    autoSubmitted?: string;
    authenticationResults?: string;
    returnPath?: string;
    inReplyTo?: string;
    references?: string;
    mailer?: string;
  };
  hasCalendarInvite: boolean;
  userParticipatedInThread: boolean;
  threadMessageCount: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  thinkingTokens?: number;
}

export interface LlmResult {
  classification: LlmClassification;
  provider: LlmProviderName;
  model: string;
  latencyMs: number;
  usage: TokenUsage;
  estimatedCostUsd: number;
}

export type DecisionSource =
  | "rule:vip_sender"
  | "rule:vip_domain"
  | "rule:org_domain"
  | "rule:participated_thread"
  | "rule:calendar_invite"
  | "rule:calendar_notification"
  | "rule:important_subject"
  | "rule:blocked_sender"
  | "rule:blocked_domain"
  | "rule:filtered_subject"
  | "rule:bucket_sender"
  | "rule:bucket_domain"
  | "llm"
  | "llm:fail_open_low_confidence"
  | "llm:fail_open_error"
  | "watchdog:fail_open";

export interface TriageDecision {
  messageId: string;
  threadId: string;
  decidedAt: string;
  mode: TriageMode;
  finalVerdict: Verdict;
  rawVerdict: Verdict;
  bucketId?: string;
  bucketName?: string;
  targetGmailLabel?: string;
  rawBucketId?: string;
  confidence: number;
  category: EmailCategory;
  reason: string;
  signals: string[];
  source: DecisionSource;
  criteriaVersion: string;
  criteriaHash: string;
  provider?: LlmProviderName;
  model?: string;
  latencyMs: number;
  usage?: TokenUsage;
  estimatedCostUsd?: number;
  emailSummary: {
    fromEmail: string;
    fromName: string;
    subject: string;
    snippet: string;
  };
}

export interface FeedbackRecord {
  id: string;
  messageId: string;
  threadId: string;
  capturedAt: string;
  expectedVerdict: Verdict;
  expectedBucketId?: string;
  previousVerdict?: Verdict;
  previousBucketId?: string;
  email: EvalEmailInput;
  notes?: string;
  exported?: boolean;
}

export interface EvalEmailInput {
  fromRaw: string;
  fromName?: string;
  fromEmail?: string;
  fromDomain?: string;
  replyToEmail?: string;
  to?: string[];
  cc?: string[];
  subject: string;
  bodyText: string;
  headers?: ParsedEmail["headers"];
  hasCalendarInvite?: boolean;
  userParticipatedInThread?: boolean;
  threadMessageCount?: number;
}

export interface EvalCase {
  id: string;
  description: string;
  expectedVerdict: Verdict;
  expectedBucketId?: string;
  tags: string[];
  email: EvalEmailInput;
}

export const LABEL_NAMES = {
  PRIMARY: "Primary",
  SECONDARY: "Secondary",
} as const;

export const LEGACY_LABEL_NAMES = [
  "_triage/pending",
  "_triage/filtered",
  "_triage/important",
  "_triage/uncertain",
  "_triage/feedback-important",
  "_triage/feedback-secondary",
  "_triage/feedback-filtered",
  "_triage",
  "Sentinel/Review",
  "Sentinel/Reading",
  "Sentinel/Secondary",
  "Sentinel",
] as const;

export type TriageLabelKey = keyof typeof LABEL_NAMES;
export type LabelIdMap = Record<TriageLabelKey, string>;
