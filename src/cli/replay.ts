import "dotenv/config";
import { loadConfig } from "../config.js";
import { GoogleGmailGateway } from "../gmail/client.js";
import { createLlmClassifier } from "../llm/providers.js";
import { loadCriteriaFile } from "../triage/criteria.js";
import { TriageEngine } from "../triage/engine.js";
import type { GeminiThinkingLevel, LlmProviderName } from "../types.js";

function parseArgs(argv: string[]) {
  const opts = {
    limit: 25,
    query: "in:inbox -from:me",
    criteriaPath: process.env.CRITERIA_PATH ?? "config/criteria.yaml",
    provider: undefined as LlmProviderName | undefined,
    model: undefined as string | undefined,
    thinking: undefined as GeminiThinkingLevel | undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case "-n":
      case "--limit":
        if (next) {
          opts.limit = Number(next);
          i++;
        }
        break;
      case "-q":
      case "--query":
        if (next) {
          opts.query = next;
          i++;
        }
        break;
      case "-c":
      case "--criteria":
        if (next) {
          opts.criteriaPath = next;
          i++;
        }
        break;
      case "-p":
      case "--provider":
        if (next) {
          opts.provider = next as LlmProviderName;
          i++;
        }
        break;
      case "-m":
      case "--model":
        if (next) {
          opts.model = next;
          i++;
        }
        break;
      case "-t":
      case "--thinking":
        if (next) {
          opts.thinking = next.toUpperCase() as GeminiThinkingLevel;
          i++;
        }
        break;
      case "--help":
      case "-h":
        console.log(`
Inbox Sentinel Dry-Run Replay (Strictly Read-Only)

Usage:
  npm run replay -- [-n 25] [-q "in:inbox -from:me"] [-c config/criteria.yaml] [-p gemini] [-m gemini-helium]
`);
        process.exit(0);
    }
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const criteria = loadCriteriaFile(opts.criteriaPath);

  const gmail = new GoogleGmailGateway({
    clientId: cfg.gmail.clientId,
    clientSecret: cfg.gmail.clientSecret,
    refreshToken: cfg.gmail.refreshToken,
  });

  const classifier = createLlmClassifier({
    provider: opts.provider ?? cfg.llm.provider,
    model: opts.model ?? cfg.llm.model,
    thinkingLevel: opts.thinking ?? cfg.llm.geminiThinkingLevel,
    geminiApiKey: cfg.llm.geminiApiKey,
    anthropicApiKey: cfg.llm.anthropicApiKey,
    openaiApiKey: cfg.llm.openaiApiKey,
  });

  const engine = new TriageEngine({
    criteria,
    classifier,
    mode: cfg.triageMode,
    minFilterConfidenceOverride: cfg.minFilterConfidenceOverride,
  });

  console.log(
    `Fetching up to ${opts.limit} Gmail messages matching: ${opts.query} (READ-ONLY DRY RUN)...`,
  );
  const ids = await gmail.listMessageIds(opts.query, opts.limit);
  if (ids.length === 0) {
    console.log("No messages matched query.");
    return;
  }

  let kept = 0;
  let filtered = 0;
  let totalCost = 0;

  for (const id of ids) {
    const email = await gmail.getMessage(id);
    const decision = await engine.triage(email);
    totalCost += decision.estimatedCostUsd ?? 0;

    if (decision.finalVerdict === "important") kept++;
    else filtered++;

    const tag = decision.finalVerdict === "important" ? "[KEEP INBOX] " : "[HIDE SLOP]  ";
    console.log(
      `${tag} (${(decision.confidence * 100).toFixed(0).padStart(3)}% · ${decision.category} · ${decision.source}) ` +
        `From: ${email.fromEmail} | Subject: ${email.subject}`,
    );
    console.log(`             Reason: ${decision.reason}`);
  }

  console.log("\n=== Dry-Run Summary (No Gmail labels were modified) ===");
  console.log(
    `Total: ${ids.length} | Keep in Inbox: ${kept} | Move to _triage/filtered: ${filtered} | ` +
      `Est. cost: $${totalCost.toFixed(5)} ($${((totalCost / ids.length) * 1000).toFixed(3)}/1k emails)`,
  );
}

main().catch((err) => {
  console.error("Replay failed:", err);
  process.exit(1);
});
