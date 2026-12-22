import { describe, expect, it, vi } from "vitest";
import type { GmailGateway, HistoryListResult, WatchResult } from "../src/gmail/client.js";
import { MailProcessor } from "../src/gmail/processor.js";
import { MockClassifier } from "../src/llm/providers.js";
import type { Notifier } from "../src/notify/notifier.js";
import { MemoryStateStore } from "../src/state/store.js";
import { loadCriteriaFile } from "../src/triage/criteria.js";
import { normalizeEvalEmail } from "../src/triage/email-parser.js";
import { TriageEngine } from "../src/triage/engine.js";
import type { LabelIdMap, ParsedEmail, TriageMode } from "../src/types.js";

const LABELS: LabelIdMap = {
  PENDING: "LBL_PENDING",
  FILTERED: "LBL_FILTERED",
  IMPORTANT: "LBL_IMPORTANT",
  UNCERTAIN: "LBL_UNCERTAIN",
  FEEDBACK_IMPORTANT: "LBL_FB_IMP",
  FEEDBACK_SECONDARY: "LBL_FB_SEC",
  FEEDBACK_FILTERED: "LBL_FB_FLT",
};

class FakeGmailGateway implements GmailGateway {
  readonly messages = new Map<string, ParsedEmail>();
  historyResult: HistoryListResult = { records: [], expired: false };
  readonly modifyCalls: Array<{
    messageId: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }> = [];

  addMessage(msg: ParsedEmail): void {
    this.messages.set(msg.id, msg);
  }

  async ensureLabels(): Promise<LabelIdMap> {
    return LABELS;
  }

  async ensureBucketLabels(buckets: Array<{ gmailLabel: string }>): Promise<Map<string, string>> {
    const map = new Map<string, string>([
      ["_triage/filtered", LABELS.FILTERED],
      ["_triage/important", LABELS.IMPORTANT],
      ["CHAT", "CHAT"],
      ["STARRED", "STARRED"],
      ["SENT", "SENT"],
    ]);
    for (const b of buckets) {
      if (b.gmailLabel !== "INBOX" && !map.has(b.gmailLabel)) {
        map.set(b.gmailLabel, `LBL_${b.gmailLabel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`);
      }
    }
    return map;
  }

  async getProfile() {
    return { emailAddress: "you@yourdomain.com", historyId: "100" };
  }

  async listHistory(): Promise<HistoryListResult> {
    return this.historyResult;
  }

  async getMessage(messageId: string): Promise<ParsedEmail> {
    const m = this.messages.get(messageId);
    if (!m) throw new Error(`Missing message ${messageId}`);
    return { ...m, labelIds: [...m.labelIds] };
  }

  async listMessageIds(query: string): Promise<string[]> {
    const out: string[] = [];
    for (const [id, msg] of this.messages.entries()) {
      if (query.includes("_triage/pending") && msg.labelIds.includes(LABELS.PENDING)) {
        out.push(id);
      } else if (
        query.includes("_triage/feedback-important") &&
        msg.labelIds.includes(LABELS.FEEDBACK_IMPORTANT)
      ) {
        out.push(id);
      } else if (
        query.includes("_triage/feedback-secondary") &&
        msg.labelIds.includes(LABELS.FEEDBACK_SECONDARY)
      ) {
        out.push(id);
      } else if (
        query.includes("_triage/feedback-filtered") &&
        msg.labelIds.includes(LABELS.FEEDBACK_FILTERED)
      ) {
        out.push(id);
      }
    }
    return out;
  }

  async modifyMessageLabels(
    messageId: string,
    opts: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void> {
    this.modifyCalls.push({ messageId, ...opts });
    const msg = this.messages.get(messageId);
    if (!msg) return;
    const set = new Set(msg.labelIds);
    for (const r of opts.removeLabelIds ?? []) set.delete(r);
    for (const a of opts.addLabelIds ?? []) set.add(a);
    msg.labelIds = [...set];
  }

  async startWatch(): Promise<WatchResult> {
    return { historyId: "999", expirationMs: Date.now() + 7 * 86_400_000 };
  }

  async createQuarantineFilter() {
    return { filterId: "flt-1", alreadyExisted: false };
  }
}

function buildProcessor(mode: TriageMode) {
  const gmail = new FakeGmailGateway();
  const store = new MemoryStateStore();
  const criteria = loadCriteriaFile("config/criteria.yaml");
  const classifier = new MockClassifier();
  const classifySpy = vi.spyOn(classifier, "classify");
  const engine = new TriageEngine({ criteria, classifier, mode });
  const notifySpy = vi.fn<Notifier["notifyImportantEmail"]>(async () => {});
  const processor = new MailProcessor({
    gmail,
    engine,
    store,
    notifier: { notifyImportantEmail: notifySpy },
    mode,
    markFilteredAsRead: true,
    watchdogTimeoutSeconds: 120,
    pubsubTopic: "projects/test/topics/gmail",
  });
  return { gmail, store, processor, classifySpy, notifySpy };
}

describe("MailProcessor", () => {
  it("quarantine mode promotes important mail to INBOX and hides AI slop without touching INBOX", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    await store.setHistoryId("100");

    const importantEmail = {
      ...normalizeEvalEmail("m-imp", {
        fromRaw: "Friend <samira@gmail.com>",
        subject: "Dinner tonight?",
        bodyText: "Want to grab ramen at 7pm?",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    };
    const slopEmail = {
      ...normalizeEvalEmail("m-slop", {
        fromRaw: "SDR <tyler@tryrevscale.co>",
        subject: "Quick question about your pipeline",
        bodyText: "Bumping this to the top of your inbox! Worth a 15-minute chat?",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    };

    gmail.addMessage(importantEmail);
    gmail.addMessage(slopEmail);
    gmail.historyResult = {
      expired: false,
      latestHistoryId: "105",
      records: [
        {
          messagesAdded: [
            { messageId: "m-imp", labelIds: [LABELS.PENDING, "UNREAD"] },
            { messageId: "m-slop", labelIds: [LABELS.PENDING, "UNREAD"] },
          ],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("105");
    expect(summary).toMatchObject({ processed: 2, important: 1, filtered: 1, errors: 0 });

    // Important email promoted to INBOX + _triage/important, removed from _triage/pending
    expect(gmail.messages.get("m-imp")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-imp")?.labelIds).toContain(LABELS.IMPORTANT);
    expect(gmail.messages.get("m-imp")?.labelIds).not.toContain(LABELS.PENDING);
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // Slop moved to hidden _triage/filtered and marked read, never enters INBOX
    expect(gmail.messages.get("m-slop")?.labelIds).toContain(LABELS.FILTERED);
    expect(gmail.messages.get("m-slop")?.labelIds).not.toContain("INBOX");
    expect(gmail.messages.get("m-slop")?.labelIds).not.toContain("UNREAD");
    expect(gmail.messages.get("m-slop")?.labelIds).not.toContain(LABELS.PENDING);
  });

  it("post_inbox mode sweeps spam out of INBOX and keeps important mail in INBOX", async () => {
    const { gmail, store, processor } = buildProcessor("post_inbox");
    await store.setHistoryId("200");

    gmail.addMessage({
      ...normalizeEvalEmail("m-spam", {
        fromRaw: "Newsletter <news@bulk.io>",
        subject: "Weekly digest",
        bodyText: "Read our latest blog post",
        headers: { listUnsubscribe: "<https://bulk.io/unsub>" },
      }),
      labelIds: ["INBOX", "UNREAD"],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "201",
      records: [
        {
          messagesAdded: [{ messageId: "m-spam", labelIds: ["INBOX", "UNREAD"] }],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("201");
    expect(summary.filtered).toBe(1);
    expect(gmail.messages.get("m-spam")?.labelIds).not.toContain("INBOX");
    expect(gmail.messages.get("m-spam")?.labelIds).toContain("LBL_SENTINEL_SECONDARY");
  });

  it("enforces idempotency so duplicate Pub/Sub deliveries never double-call the LLM", async () => {
    const { gmail, store, processor, classifySpy } = buildProcessor("quarantine");
    await store.setHistoryId("300");

    gmail.addMessage({
      ...normalizeEvalEmail("m-dup", {
        fromRaw: "Friend <a@gmail.com>",
        subject: "Hey",
        bodyText: "Let's catch up soon",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "301",
      records: [
        {
          messagesAdded: [{ messageId: "m-dup", labelIds: [LABELS.PENDING, "UNREAD"] }],
          labelsAdded: [],
        },
      ],
    };

    await processor.processPubSubNotification("301");
    // Simulate a duplicate webhook re-delivering the exact same messageId
    await processor.processPubSubNotification("302");
    expect(classifySpy).toHaveBeenCalledTimes(1);
  });

  it("captures user feedback labels and immediately corrects Gmail labels", async () => {
    const { gmail, store, processor } = buildProcessor("quarantine");
    await store.setHistoryId("400");

    gmail.addMessage({
      ...normalizeEvalEmail("m-mistake", {
        fromRaw: "Important Lead <lead@enterprise.com>",
        subject: "Interested in 200 seats",
        bodyText: "Would love to buy your enterprise plan.",
      }),
      labelIds: [LABELS.FILTERED, LABELS.FEEDBACK_IMPORTANT],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "401",
      records: [
        {
          messagesAdded: [],
          labelsAdded: [
            {
              messageId: "m-mistake",
              addedLabelIds: [LABELS.FEEDBACK_IMPORTANT],
              labelIds: [LABELS.FILTERED, LABELS.FEEDBACK_IMPORTANT],
            },
          ],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("401");
    expect(summary.feedbackCaptured).toBe(1);

    const updated = gmail.messages.get("m-mistake")!;
    expect(updated.labelIds).toContain("INBOX");
    expect(updated.labelIds).toContain(LABELS.IMPORTANT);
    expect(updated.labelIds).not.toContain(LABELS.FILTERED);
    expect(updated.labelIds).not.toContain(LABELS.FEEDBACK_IMPORTANT);

    const feedback = await store.listFeedback({ onlyUnexported: true });
    expect(feedback).toHaveLength(1);
    expect(feedback[0]?.expectedVerdict).toBe("important");
    expect(feedback[0]?.expectedBucketId).toBe("primary");
    expect(feedback[0]?.email.subject).toBe("Interested in 200 seats");
  });

  it("captures _triage/feedback-secondary, moves email to Sentinel/Secondary (unread), and records bucket feedback", async () => {
    const { gmail, store, processor } = buildProcessor("quarantine");
    await store.setHistoryId("450");

    gmail.addMessage({
      ...normalizeEvalEmail("m-sec-fb", {
        fromRaw: "Linear <notifications@linear.app>",
        subject: "[EMP-412] Assigned to you",
        bodyText: "Issue update from Linear workspace.",
      }),
      labelIds: ["INBOX", LABELS.IMPORTANT, LABELS.FEEDBACK_SECONDARY],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "451",
      records: [
        {
          messagesAdded: [],
          labelsAdded: [
            {
              messageId: "m-sec-fb",
              addedLabelIds: [LABELS.FEEDBACK_SECONDARY],
              labelIds: ["INBOX", LABELS.IMPORTANT, LABELS.FEEDBACK_SECONDARY],
            },
          ],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("451");
    expect(summary.feedbackCaptured).toBe(1);

    const updated = gmail.messages.get("m-sec-fb")!;
    expect(updated.labelIds).toContain("LBL_SENTINEL_SECONDARY");
    expect(updated.labelIds).toContain("UNREAD");
    expect(updated.labelIds).not.toContain("INBOX");
    expect(updated.labelIds).not.toContain(LABELS.IMPORTANT);
    expect(updated.labelIds).not.toContain(LABELS.FEEDBACK_SECONDARY);

    const feedback = await store.listFeedback({ onlyUnexported: true });
    expect(feedback).toHaveLength(1);
    expect(feedback[0]?.expectedVerdict).toBe("filtered");
    expect(feedback[0]?.expectedBucketId).toBe("secondary");
  });

  it("watchdog fails open stranded pending emails older than timeout and triages fresh ones", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    const now = Date.now();

    // Stranded email (5 minutes old > 120s timeout) -> must fail open immediately!
    gmail.addMessage({
      ...normalizeEvalEmail("m-old", {
        fromRaw: "Unknown <x@example.org>",
        subject: "Maybe urgent",
        bodyText: "Bumping this to the top of your inbox", // even if spam-like, timeout fails open
      }),
      internalDateMs: now - 300_000,
      labelIds: [LABELS.PENDING, "UNREAD"],
    });

    // Fresh missed email (15s old) -> should be triaged normally!
    gmail.addMessage({
      ...normalizeEvalEmail("m-fresh", {
        fromRaw: "Spammer <sdr@cold.io>",
        subject: "Quick question about your Q1",
        bodyText: "Worth a 15-minute chat?",
      }),
      internalDateMs: now - 15_000,
      labelIds: [LABELS.PENDING, "UNREAD"],
    });

    const res = await processor.runWatchdog(now);
    expect(res).toMatchObject({ pendingFound: 2, failedOpen: 1, triaged: 1 });

    expect(gmail.messages.get("m-old")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-old")?.labelIds).toContain(LABELS.UNCERTAIN);
    expect(gmail.messages.get("m-old")?.labelIds).not.toContain(LABELS.PENDING);
    expect((await store.getDecision("m-old"))?.source).toBe("watchdog:fail_open");
    expect(notifySpy).toHaveBeenCalledTimes(1);

    expect(gmail.messages.get("m-fresh")?.labelIds).toContain(LABELS.FILTERED);
    expect(gmail.messages.get("m-fresh")?.labelIds).not.toContain("INBOX");
  });

  it("routes multi-label buckets with distinct Gmail labels and unread behavior (Review stays UNREAD, AI Slop marked READ)", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    await store.setHistoryId("500");

    const ghActions = {
      ...normalizeEvalEmail("m-gh", {
        fromRaw: "github-actions[bot] <notifications@github.com>",
        subject: "Re: [acme/webapp] PR #210 preview deployed",
        bodyText: "GitHub Actions workflow deployed preview build.",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    };

    const newsletter = {
      ...normalizeEvalEmail("m-news", {
        fromRaw: "Lenny <lenny@substack.com>",
        subject: "My predictions for B2B in 2027",
        bodyText: "Weekly newsletter issue on B2B growth.",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    };

    const coldSlop = {
      ...normalizeEvalEmail("m-cold", {
        fromRaw: "Tyler <tyler@tryrevscale.co>",
        subject: "Quick question about your Q1",
        bodyText: "Bumping this to the top of your inbox — worth a 15-minute chat?",
      }),
      labelIds: [LABELS.PENDING, "UNREAD"],
    };

    gmail.addMessage(ghActions);
    gmail.addMessage(newsletter);
    gmail.addMessage(coldSlop);

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "505",
      records: [
        {
          messagesAdded: [
            { messageId: "m-gh", labelIds: [LABELS.PENDING, "UNREAD"] },
            { messageId: "m-news", labelIds: [LABELS.PENDING, "UNREAD"] },
            { messageId: "m-cold", labelIds: [LABELS.PENDING, "UNREAD"] },
          ],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("505");
    expect(summary).toMatchObject({ processed: 3, important: 0, filtered: 3, errors: 0 });
    expect(notifySpy).not.toHaveBeenCalled();

    // GitHub Actions -> Sentinel/Secondary, NOT in INBOX, stays UNREAD for batch review!
    const ghState = gmail.messages.get("m-gh")!;
    expect(ghState.labelIds).toContain("LBL_SENTINEL_SECONDARY");
    expect(ghState.labelIds).toContain("UNREAD");
    expect(ghState.labelIds).not.toContain("INBOX");
    expect((await store.getDecision("m-gh"))?.bucketId).toBe("secondary");

    // Newsletter -> Sentinel/Secondary, NOT in INBOX, stays UNREAD!
    const newsState = gmail.messages.get("m-news")!;
    expect(newsState.labelIds).toContain("LBL_SENTINEL_SECONDARY");
    expect(newsState.labelIds).toContain("UNREAD");
    expect(newsState.labelIds).not.toContain("INBOX");
    expect((await store.getDecision("m-news"))?.bucketId).toBe("secondary");

    // AI Slop -> _triage/filtered, NOT in INBOX, marked READ silently!
    const slopState = gmail.messages.get("m-cold")!;
    expect(slopState.labelIds).toContain(LABELS.FILTERED);
    expect(slopState.labelIds).not.toContain("UNREAD");
    expect(slopState.labelIds).not.toContain("INBOX");
    expect((await store.getDecision("m-cold"))?.bucketId).toBe("spam");
  });

  it("relabelMessage immediately moves Gmail labels between Primary, Secondary, and Spam and updates stored decisions", async () => {
    const { gmail, store, processor } = buildProcessor("quarantine");

    gmail.addMessage({
      ...normalizeEvalEmail("m-rel", {
        fromRaw: "github-actions[bot] <notifications@github.com>",
        subject: "PR preview deployed",
        bodyText: "Preview ready.",
      }),
      labelIds: ["INBOX", LABELS.IMPORTANT, "UNREAD"],
    });
    await store.saveDecision({
      messageId: "m-rel",
      threadId: "thread-m-rel",
      decidedAt: new Date().toISOString(),
      mode: "quarantine",
      finalVerdict: "important",
      rawVerdict: "important",
      bucketId: "primary",
      bucketName: "Primary",
      targetGmailLabel: "INBOX",
      confidence: 0.9,
      category: "automated_noise",
      reason: "Initial decision",
      signals: [],
      source: "llm",
      criteriaVersion: "1",
      criteriaHash: "h1",
      latencyMs: 100,
      emailSummary: {
        fromEmail: "notifications@github.com",
        fromName: "github-actions[bot]",
        subject: "PR preview deployed",
        snippet: "Preview ready.",
      },
    });

    // Move Primary -> Secondary (removes INBOX, adds Sentinel/Secondary, stays UNREAD)
    const secRes = await processor.relabelMessage("m-rel", "secondary");
    expect(secRes).toMatchObject({
      bucketId: "secondary",
      targetGmailLabel: "Sentinel/Secondary",
      keepInInbox: false,
      markRead: false,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("LBL_SENTINEL_SECONDARY");
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("UNREAD");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("INBOX");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain(LABELS.IMPORTANT);
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("CHAT");
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("STARRED");
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("SENT");
    expect((await store.getDecision("m-rel"))?.bucketId).toBe("secondary");

    // Move Secondary -> Spam (removes Sentinel/Secondary & UNREAD, adds _triage/filtered)
    const spamRes = await processor.relabelMessage("m-rel", "spam");
    expect(spamRes).toMatchObject({
      bucketId: "spam",
      targetGmailLabel: "_triage/filtered",
      markRead: true,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).toContain(LABELS.FILTERED);
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("UNREAD");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("LBL_SENTINEL_SECONDARY");

    // Move Spam -> Primary (restores INBOX + _triage/important + UNREAD, removes _triage/filtered)
    const priRes = await processor.relabelMessage("m-rel", "primary");
    expect(priRes).toMatchObject({
      bucketId: "primary",
      targetGmailLabel: "INBOX",
      keepInInbox: true,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-rel")?.labelIds).toContain(LABELS.IMPORTANT);
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("UNREAD");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain(LABELS.FILTERED);
  });
});
