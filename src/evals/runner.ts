import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { LlmClassifier } from "../llm/providers.js";
import type { LoadedCriteria } from "../triage/criteria.js";
import { normalizeEvalEmail } from "../triage/email-parser.js";
import { TriageEngine } from "../triage/engine.js";
import type { EvalCase, TriageDecision } from "../types.js";

const EvalCaseSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  expectedVerdict: z.enum(["important", "filtered"]),
  expectedBucketId: z.string().min(1).optional(),
  tags: z.array(z.string()).default([]),
  email: z.object({
    fromRaw: z.string(),
    fromName: z.string().optional(),
    fromEmail: z.string().optional(),
    fromDomain: z.string().optional(),
    replyToEmail: z.string().optional(),
    to: z.array(z.string()).optional(),
    cc: z.array(z.string()).optional(),
    subject: z.string(),
    bodyText: z.string(),
    headers: z
      .object({
        listUnsubscribe: z.string().optional(),
        precedence: z.string().optional(),
        autoSubmitted: z.string().optional(),
        authenticationResults: z.string().optional(),
        returnPath: z.string().optional(),
        inReplyTo: z.string().optional(),
        references: z.string().optional(),
        mailer: z.string().optional(),
      })
      .optional(),
    hasCalendarInvite: z.boolean().optional(),
    userParticipatedInThread: z.boolean().optional(),
    threadMessageCount: z.number().optional(),
  }),
});

export function loadEvalDataset(filePaths: string[]): EvalCase[] {
  const cases: EvalCase[] = [];
  const seenIds = new Set<string>();

  for (const fp of filePaths) {
    const resolved = path.resolve(fp);
    if (!fs.existsSync(resolved)) continue;
    const lines = fs.readFileSync(resolved, "utf8").split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]?.trim();
      if (!line || line.startsWith("//") || line.startsWith("#")) continue;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSON in ${resolved}:${idx + 1}: ${String(err)}`);
      }
      const evalCase = EvalCaseSchema.parse(parsedJson);
      if (seenIds.has(evalCase.id)) {
        throw new Error(`Duplicate eval case id "${evalCase.id}" in ${resolved}:${idx + 1}`);
      }
      seenIds.add(evalCase.id);
      cases.push(evalCase);
    }
  }

  return cases;
}

export interface EvalCaseOutcome {
  evalCase: EvalCase;
  decision: TriageDecision;
  correct: boolean;
  errorType: "none" | "false_negative" | "false_positive";
}

export interface EvalMetrics {
  total: number;
  tp: number; // important -> important
  fn: number; // important -> filtered (MISSED IMPORTANT EMAIL!)
  tn: number; // filtered -> filtered (SPAM CAUGHT!)
  fp: number; // filtered -> important (SPAM LEAKED TO INBOX)
  accuracy: number;
  importantRecall: number;
  falseNegativeRate: number;
  spamCatchRate: number;
  precision: number;
  f1: number;
  deterministicHits: number;
  failOpenRescues: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalCostUsd: number;
  estimatedCostPer1kUsd: number;
  byTag: Record<string, { total: number; correct: number; accuracy: number }>;
}

export interface EvalRunResult {
  label: string;
  provider: string;
  model: string;
  criteriaVersion: string;
  criteriaHash: string;
  ranAt: string;
  metrics: EvalMetrics;
  outcomes: EvalCaseOutcome[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function computeEvalMetrics(outcomes: EvalCaseOutcome[]): EvalMetrics {
  let tp = 0;
  let fn = 0;
  let tn = 0;
  let fp = 0;
  let deterministicHits = 0;
  let failOpenRescues = 0;
  let totalCostUsd = 0;
  const llmLatencies: number[] = [];
  const tagStats = new Map<string, { total: number; correct: number }>();

  for (const o of outcomes) {
    const exp = o.evalCase.expectedVerdict;
    const got = o.decision.finalVerdict;
    if (exp === "important" && got === "important") tp++;
    else if (exp === "important" && got === "filtered") fn++;
    else if (exp === "filtered" && got === "filtered") tn++;
    else if (exp === "filtered" && got === "important") fp++;

    if (o.decision.source.startsWith("rule:")) deterministicHits++;
    if (o.decision.source.startsWith("llm:fail_open")) failOpenRescues++;
    if (!o.decision.source.startsWith("rule:")) llmLatencies.push(o.decision.latencyMs);
    totalCostUsd += o.decision.estimatedCostUsd ?? 0;

    for (const tag of o.evalCase.tags) {
      const curr = tagStats.get(tag) ?? { total: 0, correct: 0 };
      curr.total++;
      if (o.correct) curr.correct++;
      tagStats.set(tag, curr);
    }
  }

  const total = outcomes.length;
  const importantTotal = tp + fn;
  const filteredTotal = tn + fp;
  const predictedImportant = tp + fp;

  const accuracy = total > 0 ? (tp + tn) / total : 0;
  const importantRecall = importantTotal > 0 ? tp / importantTotal : 1;
  const falseNegativeRate = importantTotal > 0 ? fn / importantTotal : 0;
  const spamCatchRate = filteredTotal > 0 ? tn / filteredTotal : 1;
  const precision = predictedImportant > 0 ? tp / predictedImportant : 1;
  const f1 =
    precision + importantRecall > 0
      ? (2 * precision * importantRecall) / (precision + importantRecall)
      : 0;

  const sortedLat = [...llmLatencies].sort((a, b) => a - b);
  const avgLatencyMs =
    sortedLat.length > 0
      ? Math.round(sortedLat.reduce((a, b) => a + b, 0) / sortedLat.length)
      : 0;

  const byTag: EvalMetrics["byTag"] = {};
  for (const [tag, stat] of tagStats.entries()) {
    byTag[tag] = {
      total: stat.total,
      correct: stat.correct,
      accuracy: stat.total > 0 ? stat.correct / stat.total : 0,
    };
  }

  return {
    total,
    tp,
    fn,
    tn,
    fp,
    accuracy,
    importantRecall,
    falseNegativeRate,
    spamCatchRate,
    precision,
    f1,
    deterministicHits,
    failOpenRescues,
    avgLatencyMs,
    p50LatencyMs: percentile(sortedLat, 50),
    p95LatencyMs: percentile(sortedLat, 95),
    totalCostUsd,
    estimatedCostPer1kUsd: total > 0 ? (totalCostUsd / total) * 1000 : 0,
    byTag,
  };
}

export async function runEvalSuite(opts: {
  label: string;
  cases: EvalCase[];
  criteria: LoadedCriteria;
  classifier: LlmClassifier;
  minFilterConfidenceOverride?: number;
  concurrency?: number;
}): Promise<EvalRunResult> {
  const engine = new TriageEngine({
    criteria: opts.criteria,
    classifier: opts.classifier,
    mode: "quarantine",
    minFilterConfidenceOverride: opts.minFilterConfidenceOverride,
  });

  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const outcomes: EvalCaseOutcome[] = new Array(opts.cases.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= opts.cases.length) return;
      const evalCase = opts.cases[idx]!;
      const email = normalizeEvalEmail(evalCase.id, evalCase.email);
      const decision = await engine.triage(email);
      const verdictMatch = decision.finalVerdict === evalCase.expectedVerdict;
      const bucketMatch = evalCase.expectedBucketId
        ? decision.bucketId === evalCase.expectedBucketId
        : true;
      const correct = verdictMatch && bucketMatch;
      const errorType: EvalCaseOutcome["errorType"] = correct
        ? "none"
        : evalCase.expectedVerdict === "important" && decision.finalVerdict !== "important"
          ? "false_negative"
          : "false_positive";
      outcomes[idx] = { evalCase, decision, correct, errorType };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, opts.cases.length) }, worker));

  const meta = engine.getCriteriaMeta();
  return {
    label: opts.label,
    provider: opts.classifier.provider,
    model: opts.classifier.model,
    criteriaVersion: meta.version,
    criteriaHash: meta.hash,
    ranAt: new Date().toISOString(),
    metrics: computeEvalMetrics(outcomes),
    outcomes,
  };
}
