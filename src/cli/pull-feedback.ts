import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { FirestoreStateStore } from "../state/store.js";
import type { EvalCase, FeedbackRecord } from "../types.js";

function parseArgs(argv: string[]) {
  const opts = {
    outPath: "evals/private-feedback.jsonl",
    serverUrl: process.env.WEBHOOK_AUDIENCE ?? "",
    useFirestore: false,
    redact: false,
    ack: true,
    limit: 100,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    switch (a) {
      case "-o":
      case "--out":
        if (next) {
          opts.outPath = next;
          i++;
        }
        break;
      case "--server":
        if (next) {
          opts.serverUrl = next;
          i++;
        }
        break;
      case "--firestore":
        opts.useFirestore = true;
        break;
      case "--redact":
        opts.redact = true;
        break;
      case "--no-ack":
        opts.ack = false;
        break;
      case "--limit":
        if (next) {
          opts.limit = Number(next);
          i++;
        }
        break;
      case "--help":
      case "-h":
        console.log(`
Pull live Gmail/Superhuman feedback corrections into your local eval dataset.

Usage:
  npm run feedback:pull -- [--server https://your-service.run.app | --firestore] [-o evals/private-feedback.jsonl] [--redact] [--no-ack]
`);
        process.exit(0);
    }
  }
  return opts;
}

function redactText(text: string): string {
  return text
    .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[REDACTED_PHONE]")
    .replace(/\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g, "[REDACTED_CARD]");
}

function feedbackToEvalCase(rec: FeedbackRecord, redact: boolean): EvalCase {
  const bodyText = redact ? redactText(rec.email.bodyText) : rec.email.bodyText;
  const subject = redact ? redactText(rec.email.subject) : rec.email.subject;

  const tags = ["live_feedback"];
  if (rec.previousVerdict && rec.previousVerdict !== rec.expectedVerdict) {
    tags.push(
      rec.expectedVerdict === "important" ? "missed_important_regression" : "leaked_spam_regression",
    );
  }

  return {
    id: `fb-${rec.messageId}`,
    description: `Live feedback (${rec.expectedBucketId ?? rec.expectedVerdict}): ${subject.slice(0, 80)}`,
    expectedVerdict: rec.expectedVerdict,
    expectedBucketId: rec.expectedBucketId,
    tags,
    email: {
      ...rec.email,
      subject,
      bodyText,
    },
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();

  let records: FeedbackRecord[] = [];
  let ackFn: (ids: string[]) => Promise<void>;

  if (opts.useFirestore || !opts.serverUrl) {
    const store = new FirestoreStateStore({
      projectId: cfg.state.gcpProjectId,
      collectionPrefix: cfg.state.collectionPrefix,
    });
    records = await store.listFeedback({ limit: opts.limit, onlyUnexported: true });
    ackFn = (ids) => store.markFeedbackExported(ids);
  } else {
    if (!cfg.auth.adminToken) {
      throw new Error("ADMIN_TOKEN must be set to pull feedback from Cloud Run /admin/feedback");
    }
    const base = opts.serverUrl.replace(/\/$/, "");
    const res = await fetch(`${base}/admin/feedback?unexported=true&limit=${opts.limit}`, {
      headers: { Authorization: `Bearer ${cfg.auth.adminToken}` },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching feedback: ${await res.text()}`);
    }
    const data = (await res.json()) as { feedback: FeedbackRecord[] };
    records = data.feedback;
    ackFn = async (ids) => {
      const ackRes = await fetch(`${base}/admin/feedback/ack`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.auth.adminToken}`,
        },
        body: JSON.stringify({ ids }),
      });
      if (!ackRes.ok) {
        throw new Error(`HTTP ${ackRes.status} acknowledging feedback`);
      }
    };
  }

  if (records.length === 0) {
    console.log("No new unexported feedback records found.");
    return;
  }

  const outFile = path.resolve(opts.outPath);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const existingIds = new Set<string>();
  if (fs.existsSync(outFile)) {
    for (const line of fs.readFileSync(outFile, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { id?: string };
        if (parsed.id) existingIds.add(parsed.id);
      } catch {
        // ignore malformed lines
      }
    }
  }

  const linesToAppend: string[] = [];
  const exportedIds: string[] = [];

  for (const rec of records) {
    const evalCase = feedbackToEvalCase(rec, opts.redact);
    if (!existingIds.has(evalCase.id)) {
      linesToAppend.push(JSON.stringify(evalCase));
      existingIds.add(evalCase.id);
    }
    exportedIds.push(rec.id);
  }

  if (linesToAppend.length > 0) {
    fs.appendFileSync(outFile, `${linesToAppend.join("\n")}\n`, "utf8");
  }

  if (opts.ack && exportedIds.length > 0) {
    await ackFn(exportedIds);
  }

  console.log(
    `Appended ${linesToAppend.length} new eval case(s) to ${outFile} (${exportedIds.length} marked exported).`,
  );
  console.log("Run `npm run eval` now to test your criteria against the newly captured cases!");
}

main().catch((err) => {
  console.error("Feedback pull failed:", err);
  process.exit(1);
});
