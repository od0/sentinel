import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { loadEvalDataset, runEvalSuite, type EvalRunResult } from "../evals/runner.js";
import { createLlmClassifier } from "../llm/providers.js";
import { loadCriteriaFile } from "../triage/criteria.js";
import type { GeminiThinkingLevel, LlmProviderName } from "../types.js";

interface CliArgs {
  datasets: string[];
  criteriaPath: string;
  provider?: LlmProviderName;
  model?: string;
  thinking?: GeminiThinkingLevel;
  compare: string[];
  minConfidence?: number;
  concurrency: number;
  gate: boolean;
  maxFnr: number;
  minSpamCatch: number;
  save: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    datasets: [],
    criteriaPath: process.env.CRITERIA_PATH ?? "config/criteria.yaml",
    compare: [],
    concurrency: 4,
    gate: false,
    maxFnr: 0.0,
    minSpamCatch: 0.85,
    save: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case "--dataset":
      case "-d":
        if (next) {
          args.datasets.push(next);
          i++;
        }
        break;
      case "--criteria":
      case "-c":
        if (next) {
          args.criteriaPath = next;
          i++;
        }
        break;
      case "--provider":
      case "-p":
        if (next) {
          args.provider = next as LlmProviderName;
          i++;
        }
        break;
      case "--model":
      case "-m":
        if (next) {
          args.model = next;
          i++;
        }
        break;
      case "--thinking":
      case "-t":
        if (next) {
          args.thinking = next.toUpperCase() as GeminiThinkingLevel;
          i++;
        }
        break;
      case "--compare":
        if (next) {
          args.compare.push(...next.split(",").map((s) => s.trim()).filter(Boolean));
          i++;
        }
        break;
      case "--min-confidence":
        if (next) {
          args.minConfidence = Number(next);
          i++;
        }
        break;
      case "--concurrency":
        if (next) {
          args.concurrency = Number(next);
          i++;
        }
        break;
      case "--gate":
        args.gate = true;
        break;
      case "--max-fnr":
        if (next) {
          args.maxFnr = Number(next);
          i++;
        }
        break;
      case "--min-spam-catch":
        if (next) {
          args.minSpamCatch = Number(next);
          i++;
        }
        break;
      case "--save":
        args.save = true;
        break;
      case "--mock":
        args.provider = "mock";
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
    }
  }

  if (args.datasets.length === 0) {
    args.datasets.push("evals/dataset.jsonl");
    if (fs.existsSync(path.resolve("evals/private-feedback.jsonl"))) {
      args.datasets.push("evals/private-feedback.jsonl");
    }
  }

  return args;
}

function printHelp(): void {
  console.log(`
Inbox Sentinel Eval Harness

Usage:
  npm run eval -- [options]

Options:
  -d, --dataset <path>       JSONL dataset path (repeatable; defaults to evals/dataset.jsonl + evals/private-feedback.jsonl)
  -c, --criteria <path>      Criteria YAML path (default: config/criteria.yaml)
  -p, --provider <name>      LLM provider: gemini | anthropic | openai | mock
  -m, --model <id>           Model ID (default: gemini-helium for gemini)
  -t, --thinking <level>     Gemini thinking level: MINIMAL | LOW | MEDIUM | HIGH | XHIGH
  --mock                     Shortcut for --provider mock (offline dry check)
  --compare <specs>          Comma-separated specs: provider:model[:thinking]
                             Example: gemini:gemini-helium:MINIMAL,gemini:gemini-helium:LOW,anthropic:claude-haiku-4-5
  --min-confidence <0..1>    Override min_filter_confidence threshold
  --concurrency <n>          Parallel LLM calls (default: 4)
  --gate                     Exit non-zero if FNR > --max-fnr or Spam Catch < --min-spam-catch
  --max-fnr <0..1>           Max allowed False Negative Rate for --gate (default: 0.0)
  --min-spam-catch <0..1>    Min required Spam Catch Rate for --gate (default: 0.85)
  --save                     Save detailed JSON report under evals/results/
`);
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function printResult(res: EvalRunResult): void {
  const m = res.metrics;
  console.log(`\n=== ${res.label} (${res.provider}/${res.model}) ===`);
  console.log(`Criteria: v${res.criteriaVersion} (hash ${res.criteriaHash}) | Cases: ${m.total}`);
  console.log(
    `Important Recall: ${pct(m.importantRecall)} (FNR: ${pct(m.falseNegativeRate)}, FN=${m.fn}) | ` +
      `Spam Catch: ${pct(m.spamCatchRate)} (FP=${m.fp}) | Accuracy: ${pct(m.accuracy)} | F1: ${pct(m.f1)}`,
  );
  console.log(
    `Rules fast-path: ${m.deterministicHits}/${m.total} | Fail-open rescues: ${m.failOpenRescues} | ` +
      `LLM Latency p50/p95: ${m.p50LatencyMs}ms / ${m.p95LatencyMs}ms | Est. Cost/1k: $${m.estimatedCostPer1kUsd.toFixed(3)}`,
  );

  const failures = res.outcomes.filter((o) => !o.correct);
  if (failures.length === 0) {
    console.log("All cases passed.");
  } else {
    console.log(`\nMisclassifications (${failures.length}):`);
    for (const f of failures) {
      const severity = f.errorType === "false_negative" ? "CRITICAL FN (MISSED IMPORTANT)" : "FP (SPAM LEAKED)";
      console.log(
        `  - [${severity}] ${f.evalCase.id}: ${f.evalCase.description}\n` +
          `    Expected: ${f.evalCase.expectedVerdict} | Got: ${f.decision.finalVerdict} ` +
          `(raw=${f.decision.rawVerdict}, conf=${f.decision.confidence.toFixed(2)}, cat=${f.decision.category}, src=${f.decision.source})\n` +
          `    Reason: ${f.decision.reason}`,
      );
    }
  }
}

function printComparisonTable(results: EvalRunResult[]): void {
  console.log("\n=== Side-by-Side Model / Policy Comparison ===");
  const rows = results.map((r) => ({
    Run: r.label,
    "Imp Recall": pct(r.metrics.importantRecall),
    "FNR (↓)": pct(r.metrics.falseNegativeRate),
    "Spam Catch": pct(r.metrics.spamCatchRate),
    Accuracy: pct(r.metrics.accuracy),
    "p50 ms": r.metrics.p50LatencyMs,
    "p95 ms": r.metrics.p95LatencyMs,
    "$/1k mail": `$${r.metrics.estimatedCostPer1kUsd.toFixed(3)}`,
  }));
  console.table(rows);
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const criteria = loadCriteriaFile(cli.criteriaPath);
  const cases = loadEvalDataset(cli.datasets);

  if (cases.length === 0) {
    console.error(`No eval cases found in: ${cli.datasets.join(", ")}`);
    process.exit(1);
  }

  console.log(`Loaded ${cases.length} eval cases from: ${cli.datasets.join(", ")}`);

  interface TargetSpec {
    label: string;
    provider: LlmProviderName;
    model?: string;
    thinking?: GeminiThinkingLevel;
  }

  const targets: TargetSpec[] =
    cli.compare.length > 0
      ? cli.compare.map((spec) => {
          const [provider, model, thinking] = spec.split(":");
          return {
            label: spec,
            provider: provider as LlmProviderName,
            model: model || undefined,
            thinking: (thinking?.toUpperCase() as GeminiThinkingLevel) || undefined,
          };
        })
      : [
          {
            label: `${cli.provider ?? cfg.llm.provider}:${
              cli.model ?? (cli.provider === "mock" ? "mock-heuristic-v1" : cli.provider ? "default" : cfg.llm.model)
            }${
              (cli.provider ?? cfg.llm.provider) === "gemini"
                ? `:${cli.thinking ?? cfg.llm.geminiThinkingLevel}`
                : ""
            }`,
            provider: cli.provider ?? cfg.llm.provider,
            model: cli.model ?? (cli.provider ? undefined : cfg.llm.model),
            thinking: cli.thinking ?? cfg.llm.geminiThinkingLevel,
          },
        ];

  const results: EvalRunResult[] = [];
  for (const target of targets) {
    const classifier = createLlmClassifier({
      provider: target.provider,
      model: target.model,
      thinkingLevel: target.thinking,
      geminiApiKey: cfg.llm.geminiApiKey,
      anthropicApiKey: cfg.llm.anthropicApiKey,
      openaiApiKey: cfg.llm.openaiApiKey,
    });

    const result = await runEvalSuite({
      label: target.label,
      cases,
      criteria,
      classifier,
      minFilterConfidenceOverride: cli.minConfidence ?? cfg.minFilterConfidenceOverride,
      concurrency: cli.concurrency,
    });
    results.push(result);
    printResult(result);

    if (cli.save) {
      const outDir = path.resolve("evals/results");
      fs.mkdirSync(outDir, { recursive: true });
      const safeName = target.label.replace(/[^a-zA-Z0-9._-]/g, "_");
      const outPath = path.join(outDir, `${Date.now()}_${safeName}.json`);
      fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
      console.log(`Saved report to ${outPath}`);
    }
  }

  if (results.length > 1) {
    printComparisonTable(results);
  }

  if (cli.gate) {
    let failed = false;
    for (const r of results) {
      if (r.metrics.falseNegativeRate > cli.maxFnr) {
        console.error(
          `[GATE FAILED] ${r.label}: FNR ${pct(r.metrics.falseNegativeRate)} > max ${pct(cli.maxFnr)}`,
        );
        failed = true;
      }
      if (r.metrics.spamCatchRate < cli.minSpamCatch) {
        console.error(
          `[GATE FAILED] ${r.label}: Spam Catch ${pct(r.metrics.spamCatchRate)} < min ${pct(cli.minSpamCatch)}`,
        );
        failed = true;
      }
    }
    if (failed) process.exit(2);
    console.log("\n[GATE PASSED] All thresholds met.");
  }
}

main().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
