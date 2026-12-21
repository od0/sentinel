import type { LlmClassifier } from "../llm/providers.js";
import { logger } from "../logger.js";
import type { ParsedEmail, TriageDecision, TriageMode, Verdict } from "../types.js";
import { buildEmailUserPrompt, buildSystemPrompt, type LoadedCriteria } from "./criteria.js";
import { evaluateDeterministicRules } from "./rules.js";

export interface TriageEngineOptions {
  criteria: LoadedCriteria;
  classifier: LlmClassifier;
  mode: TriageMode;
  minFilterConfidenceOverride?: number;
}

export class TriageEngine {
  private criteria: LoadedCriteria;
  private classifier: LlmClassifier;
  private mode: TriageMode;
  private minFilterConfidence: number;
  private systemPrompt: string;

  constructor(opts: TriageEngineOptions) {
    this.criteria = opts.criteria;
    this.classifier = opts.classifier;
    this.mode = opts.mode;
    this.minFilterConfidence =
      opts.minFilterConfidenceOverride ?? opts.criteria.config.llm_policy.min_filter_confidence;
    this.systemPrompt = buildSystemPrompt(opts.criteria);
  }

  getCriteria(): LoadedCriteria {
    return this.criteria;
  }

  getClassifier(): LlmClassifier {
    return this.classifier;
  }

  updateCriteria(criteria: LoadedCriteria, minFilterConfidenceOverride?: number): void {
    this.criteria = criteria;
    this.minFilterConfidence =
      minFilterConfidenceOverride ?? criteria.config.llm_policy.min_filter_confidence;
    this.systemPrompt = buildSystemPrompt(criteria);
  }

  updateRuntime(opts: {
    mode?: TriageMode;
    minFilterConfidence?: number;
    classifier?: LlmClassifier;
  }): void {
    if (opts.mode) this.mode = opts.mode;
    if (typeof opts.minFilterConfidence === "number") {
      this.minFilterConfidence = opts.minFilterConfidence;
    }
    if (opts.classifier) this.classifier = opts.classifier;
  }

  getCriteriaMeta(): { version: string; hash: string; minFilterConfidence: number } {
    return {
      version: this.criteria.config.version,
      hash: this.criteria.hash,
      minFilterConfidence: this.minFilterConfidence,
    };
  }

  async triage(email: ParsedEmail): Promise<TriageDecision> {
    const decidedAt = new Date().toISOString();
    const emailSummary = {
      fromEmail: email.fromEmail,
      fromName: email.fromName,
      subject: email.subject,
      snippet: email.snippet.slice(0, 180),
    };

    // 1. Fast deterministic rules (<1ms, $0)
    const ruleStart = performance.now();
    const ruleMatch = evaluateDeterministicRules(email, this.criteria);
    if (ruleMatch) {
      return {
        messageId: email.id,
        threadId: email.threadId,
        decidedAt,
        mode: this.mode,
        finalVerdict: ruleMatch.verdict,
        rawVerdict: ruleMatch.verdict,
        bucketId: ruleMatch.bucket.id,
        bucketName: ruleMatch.bucket.name,
        targetGmailLabel: ruleMatch.bucket.gmailLabel,
        rawBucketId: ruleMatch.bucket.id,
        confidence: 1.0,
        category: ruleMatch.category,
        reason: ruleMatch.reason,
        signals: ruleMatch.signals,
        source: ruleMatch.source,
        criteriaVersion: this.criteria.config.version,
        criteriaHash: this.criteria.hash,
        latencyMs: Math.max(0, Math.round(performance.now() - ruleStart)),
        emailSummary,
      };
    }

    // 2. LLM multi-bucket evaluation with fail-open safety
    const userPrompt = buildEmailUserPrompt(email);
    const bucketIds = this.criteria.buckets.map((b) => b.id);
    const inboxBucket = this.criteria.defaultInboxBucket;
    const spamBucket = this.criteria.defaultSpamBucket;

    try {
      const llmRes = await this.classifier.classify({
        systemPrompt: this.systemPrompt,
        userPrompt,
        bucketIds,
      });

      const { classification } = llmRes;
      const requestedId = classification.bucket?.trim().toLowerCase();
      const rawBucket =
        (requestedId ? this.criteria.bucketsById.get(requestedId) : undefined) ??
        (classification.verdict === "important" ? inboxBucket : spamBucket);

      const rawVerdict: Verdict = rawBucket.keepInInbox ? "important" : "filtered";
      let finalBucket = rawBucket;
      let finalVerdict: Verdict = rawVerdict;
      let source: TriageDecision["source"] = "llm";

      if (!rawBucket.keepInInbox && classification.confidence < this.minFilterConfidence) {
        finalBucket = inboxBucket;
        finalVerdict = "important";
        source = "llm:fail_open_low_confidence";
      }

      return {
        messageId: email.id,
        threadId: email.threadId,
        decidedAt,
        mode: this.mode,
        finalVerdict,
        rawVerdict,
        bucketId: finalBucket.id,
        bucketName: finalBucket.name,
        targetGmailLabel: finalBucket.gmailLabel,
        rawBucketId: rawBucket.id,
        confidence: classification.confidence,
        category: classification.category,
        reason: classification.reason,
        signals: classification.signals,
        source,
        criteriaVersion: this.criteria.config.version,
        criteriaHash: this.criteria.hash,
        provider: llmRes.provider,
        model: llmRes.model,
        latencyMs: llmRes.latencyMs,
        usage: llmRes.usage,
        estimatedCostUsd: llmRes.estimatedCostUsd,
        emailSummary,
      };
    } catch (err) {
      logger.error("LLM classification failed; failing open to INBOX", {
        messageId: email.id,
        error: err instanceof Error ? err.message : String(err),
      });

      return {
        messageId: email.id,
        threadId: email.threadId,
        decidedAt,
        mode: this.mode,
        finalVerdict: "important",
        rawVerdict: "important",
        bucketId: inboxBucket.id,
        bucketName: inboxBucket.name,
        targetGmailLabel: inboxBucket.gmailLabel,
        rawBucketId: inboxBucket.id,
        confidence: 0,
        category: "other",
        reason: `LLM error (${err instanceof Error ? err.message : String(err)}); failed open to Inbox for safety.`,
        signals: ["llm_error_fail_open"],
        source: "llm:fail_open_error",
        criteriaVersion: this.criteria.config.version,
        criteriaHash: this.criteria.hash,
        provider: this.classifier.provider,
        model: this.classifier.model,
        latencyMs: 0,
        emailSummary,
      };
    }
  }
}
