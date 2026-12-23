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
  PRIMARY: "LBL_PRIMARY",
  SECONDARY: "LBL_SECONDARY",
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
      ["Primary", LABELS.PRIMARY],
      ["Secondary", LABELS.SECONDARY],
      ["CHAT", "CHAT"],
      ["STARRED", "STARRED"],
      ["SENT", "SENT"],
    ]);
    for (const b of buckets) {
      const upper = b.gmailLabel.toUpperCase();
      if (upper && upper !== "INBOX" && upper !== "ARCHIVE" && upper !== "SPAM" && !map.has(b.gmailLabel)) {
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
      if (query.includes("-in:inbox") && query.includes("is:unread")) {
        if (
          msg.labelIds.includes("UNREAD") &&
          !msg.labelIds.includes("INBOX") &&
          !msg.labelIds.includes(LABELS.PRIMARY) &&
          !msg.labelIds.includes(LABELS.SECONDARY)
        ) {
          out.push(id);
        }
      } else if (query.includes("in:inbox") && msg.labelIds.includes("INBOX")) {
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

describe("MailProcessor (clean 2-label architecture: Primary & Secondary)", () => {
  it("quarantine mode promotes Primary to INBOX + Primary and archives AI slop silently with zero extra labels", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    await store.setHistoryId("100");

    const importantEmail = {
      ...normalizeEvalEmail("m-imp", {
        fromRaw: "Friend <samira@gmail.com>",
        subject: "Dinner tonight?",
        bodyText: "Want to grab ramen at 7pm?",
      }),
      labelIds: ["UNREAD"],
    };
    const slopEmail = {
      ...normalizeEvalEmail("m-slop", {
        fromRaw: "SDR <tyler@tryrevscale.co>",
        subject: "Quick question about your pipeline",
        bodyText: "Bumping this to the top of your inbox! Worth a 15-minute chat?",
      }),
      labelIds: ["UNREAD", "IMPORTANT"],
    };

    gmail.addMessage(importantEmail);
    gmail.addMessage(slopEmail);
    gmail.historyResult = {
      expired: false,
      latestHistoryId: "105",
      records: [
        {
          messagesAdded: [
            { messageId: "m-imp", labelIds: ["UNREAD"] },
            { messageId: "m-slop", labelIds: ["UNREAD", "IMPORTANT"] },
          ],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("105");
    expect(summary).toMatchObject({ processed: 2, important: 1, filtered: 1, errors: 0 });

    // Primary email promoted to INBOX + Primary, stays UNREAD
    expect(gmail.messages.get("m-imp")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-imp")?.labelIds).toContain(LABELS.PRIMARY);
    expect(gmail.messages.get("m-imp")?.labelIds).toContain("UNREAD");
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // Slop archived silently as read with zero custom labels and IMPORTANT stripped
    const slopLabels = gmail.messages.get("m-slop")?.labelIds ?? [];
    expect(slopLabels).not.toContain("INBOX");
    expect(slopLabels).not.toContain("UNREAD");
    expect(slopLabels).not.toContain("IMPORTANT");
    expect(slopLabels).not.toContain(LABELS.PRIMARY);
    expect(slopLabels).not.toContain(LABELS.SECONDARY);
  });

  it("post_inbox mode sweeps Secondary out of INBOX and removes IMPORTANT while keeping UNREAD", async () => {
    const { gmail, store, processor } = buildProcessor("post_inbox");
    await store.setHistoryId("200");

    gmail.addMessage({
      ...normalizeEvalEmail("m-news", {
        fromRaw: "Newsletter <news@bulk.io>",
        subject: "Weekly digest",
        bodyText: "Read our latest blog post",
        headers: { listUnsubscribe: "<https://bulk.io/unsub>" },
      }),
      labelIds: ["INBOX", "UNREAD", "IMPORTANT"],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "201",
      records: [
        {
          messagesAdded: [{ messageId: "m-news", labelIds: ["INBOX", "UNREAD", "IMPORTANT"] }],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("201");
    expect(summary.filtered).toBe(1);
    const lbls = gmail.messages.get("m-news")?.labelIds ?? [];
    expect(lbls).not.toContain("INBOX");
    expect(lbls).not.toContain("IMPORTANT");
    expect(lbls).toContain(LABELS.SECONDARY);
    expect(lbls).toContain("UNREAD");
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
      labelIds: ["UNREAD"],
    });

    gmail.historyResult = {
      expired: false,
      latestHistoryId: "301",
      records: [
        {
          messagesAdded: [{ messageId: "m-dup", labelIds: ["UNREAD"] }],
          labelsAdded: [],
        },
      ],
    };

    await processor.processPubSubNotification("301");
    await processor.processPubSubNotification("302");
    expect(classifySpy).toHaveBeenCalledTimes(1);
  });

  it("captures user relabeling to Primary or Secondary directly (zero feedback labels) and ignores own echoes", async () => {
    const { gmail, store, processor } = buildProcessor("quarantine");
    await store.setHistoryId("400");

    // Suppose m-mistake was previously archived as spam, and user manually applies Primary in Superhuman
    await store.saveDecision({
      messageId: "m-mistake",
      threadId: "thread-m-mistake",
      decidedAt: new Date().toISOString(),
      mode: "quarantine",
      finalVerdict: "filtered",
      rawVerdict: "filtered",
      bucketId: "spam",
      bucketName: "Spam",
      targetGmailLabel: "ARCHIVE",
      confidence: 0.9,
      category: "ai_cold_outreach",
      reason: "Initial spam",
      signals: [],
      source: "llm",
      criteriaVersion: "1",
      criteriaHash: "h1",
      latencyMs: 50,
      emailSummary: {
        fromEmail: "lead@enterprise.com",
        fromName: "Important Lead",
        subject: "Interested in 200 seats",
        snippet: "Would love to buy",
      },
    });
    gmail.addMessage({
      ...normalizeEvalEmail("m-mistake", {
        fromRaw: "Important Lead <lead@enterprise.com>",
        subject: "Interested in 200 seats",
        bodyText: "Would love to buy your enterprise plan.",
      }),
      labelIds: [LABELS.PRIMARY],
    });

    // Suppose m-sec-fb was previously Primary, and user manually applies Secondary in Superhuman
    await store.saveDecision({
      messageId: "m-sec-fb",
      threadId: "thread-m-sec-fb",
      decidedAt: new Date().toISOString(),
      mode: "quarantine",
      finalVerdict: "important",
      rawVerdict: "important",
      bucketId: "primary",
      bucketName: "Primary",
      targetGmailLabel: "Primary",
      confidence: 0.9,
      category: "automated_noise",
      reason: "Initial primary",
      signals: [],
      source: "llm",
      criteriaVersion: "1",
      criteriaHash: "h1",
      latencyMs: 50,
      emailSummary: {
        fromEmail: "notifications@linear.app",
        fromName: "Linear",
        subject: "[EMP-412] Assigned to you",
        snippet: "Issue update",
      },
    });
    gmail.addMessage({
      ...normalizeEvalEmail("m-sec-fb", {
        fromRaw: "Linear <notifications@linear.app>",
        subject: "[EMP-412] Assigned to you",
        bodyText: "Issue update from Linear workspace.",
      }),
      labelIds: ["INBOX", "IMPORTANT", LABELS.PRIMARY, LABELS.SECONDARY],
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
              addedLabelIds: [LABELS.PRIMARY],
              labelIds: [LABELS.PRIMARY],
            },
            {
              messageId: "m-sec-fb",
              addedLabelIds: [LABELS.SECONDARY],
              labelIds: ["INBOX", "IMPORTANT", LABELS.PRIMARY, LABELS.SECONDARY],
            },
          ],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("401");
    expect(summary.feedbackCaptured).toBe(2);

    const fixedPrimary = gmail.messages.get("m-mistake")!;
    expect(fixedPrimary.labelIds).toContain("INBOX");
    expect(fixedPrimary.labelIds).toContain(LABELS.PRIMARY);
    expect(fixedPrimary.labelIds).toContain("UNREAD");

    const fixedSecondary = gmail.messages.get("m-sec-fb")!;
    expect(fixedSecondary.labelIds).toContain(LABELS.SECONDARY);
    expect(fixedSecondary.labelIds).toContain("UNREAD");
    expect(fixedSecondary.labelIds).not.toContain("INBOX");
    expect(fixedSecondary.labelIds).not.toContain("IMPORTANT");
    expect(fixedSecondary.labelIds).not.toContain(LABELS.PRIMARY);

    // Repeating the same labelsAdded echo must NOT re-capture feedback
    const echoSummary = await processor.processPubSubNotification("402");
    expect(echoSummary.feedbackCaptured).toBe(0);

    const feedback = await store.listFeedback({ onlyUnexported: true });
    expect(feedback).toHaveLength(2);
    expect(feedback.map((f) => f.expectedBucketId).sort()).toEqual(["primary", "secondary"]);
  });

  it("watchdog fails open stranded untriaged emails older than timeout and triages fresh ones without pending label", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    const now = Date.now();

    // Stranded untriaged email (5 minutes old > 120s timeout) -> must fail open to INBOX + Primary!
    gmail.addMessage({
      ...normalizeEvalEmail("m-old", {
        fromRaw: "Unknown <x@example.org>",
        subject: "Maybe urgent",
        bodyText: "Bumping this to the top of your inbox",
      }),
      internalDateMs: now - 300_000,
      labelIds: ["UNREAD"],
    });

    // Fresh missed email (15s old) -> should be triaged normally!
    gmail.addMessage({
      ...normalizeEvalEmail("m-fresh", {
        fromRaw: "Spammer <sdr@cold.io>",
        subject: "Quick question about your Q1",
        bodyText: "Worth a 15-minute chat?",
      }),
      internalDateMs: now - 15_000,
      labelIds: ["UNREAD"],
    });

    const res = await processor.runWatchdog(now);
    expect(res).toMatchObject({ pendingFound: 2, failedOpen: 1, triaged: 1 });

    expect(gmail.messages.get("m-old")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-old")?.labelIds).toContain(LABELS.PRIMARY);
    expect((await store.getDecision("m-old"))?.source).toBe("watchdog:fail_open");
    expect(notifySpy).toHaveBeenCalledTimes(1);

    expect(gmail.messages.get("m-fresh")?.labelIds).not.toContain("INBOX");
    expect(gmail.messages.get("m-fresh")?.labelIds).not.toContain("UNREAD");
  });

  it("routes Secondary (UNREAD, no INBOX/IMPORTANT) and Spam (archived read, zero custom labels) cleanly", async () => {
    const { gmail, store, processor, notifySpy } = buildProcessor("quarantine");
    await store.setHistoryId("500");

    const ghActions = {
      ...normalizeEvalEmail("m-gh", {
        fromRaw: "github-actions[bot] <notifications@github.com>",
        subject: "Re: [acme/webapp] PR #210 preview deployed",
        bodyText: "GitHub Actions workflow deployed preview build.",
      }),
      labelIds: ["UNREAD", "IMPORTANT"],
    };

    const newsletter = {
      ...normalizeEvalEmail("m-news", {
        fromRaw: "Lenny <lenny@substack.com>",
        subject: "My predictions for B2B in 2027",
        bodyText: "Weekly newsletter issue on B2B growth.",
      }),
      labelIds: ["UNREAD"],
    };

    const coldSlop = {
      ...normalizeEvalEmail("m-cold", {
        fromRaw: "Tyler <tyler@tryrevscale.co>",
        subject: "Quick question about your Q1",
        bodyText: "Bumping this to the top of your inbox — worth a 15-minute chat?",
      }),
      labelIds: ["UNREAD", "IMPORTANT"],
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
            { messageId: "m-gh", labelIds: ["UNREAD", "IMPORTANT"] },
            { messageId: "m-news", labelIds: ["UNREAD"] },
            { messageId: "m-cold", labelIds: ["UNREAD", "IMPORTANT"] },
          ],
          labelsAdded: [],
        },
      ],
    };

    const summary = await processor.processPubSubNotification("505");
    expect(summary).toMatchObject({ processed: 3, important: 0, filtered: 3, errors: 0 });
    expect(notifySpy).not.toHaveBeenCalled();

    const ghState = gmail.messages.get("m-gh")!;
    expect(ghState.labelIds).toContain(LABELS.SECONDARY);
    expect(ghState.labelIds).toContain("UNREAD");
    expect(ghState.labelIds).not.toContain("INBOX");
    expect(ghState.labelIds).not.toContain("IMPORTANT");
    expect((await store.getDecision("m-gh"))?.bucketId).toBe("secondary");

    const newsState = gmail.messages.get("m-news")!;
    expect(newsState.labelIds).toContain(LABELS.SECONDARY);
    expect(newsState.labelIds).toContain("UNREAD");
    expect(newsState.labelIds).not.toContain("INBOX");
    expect((await store.getDecision("m-news"))?.bucketId).toBe("secondary");

    const slopState = gmail.messages.get("m-cold")!;
    expect(slopState.labelIds).not.toContain("UNREAD");
    expect(slopState.labelIds).not.toContain("INBOX");
    expect(slopState.labelIds).not.toContain("IMPORTANT");
    expect(slopState.labelIds).not.toContain(LABELS.PRIMARY);
    expect(slopState.labelIds).not.toContain(LABELS.SECONDARY);
    expect((await store.getDecision("m-cold"))?.bucketId).toBe("spam");
  });

  it("relabelMessage moves cleanly between Primary, Secondary, and Spam without touching system labels like CHAT/STARRED", async () => {
    const { gmail, store, processor } = buildProcessor("quarantine");

    gmail.addMessage({
      ...normalizeEvalEmail("m-rel", {
        fromRaw: "github-actions[bot] <notifications@github.com>",
        subject: "PR preview deployed",
        bodyText: "Preview ready.",
      }),
      labelIds: ["INBOX", "IMPORTANT", LABELS.PRIMARY, "UNREAD", "STARRED"],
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
      targetGmailLabel: "Primary",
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

    // Primary -> Secondary
    const secRes = await processor.relabelMessage("m-rel", "secondary");
    expect(secRes).toMatchObject({
      bucketId: "secondary",
      targetGmailLabel: "Secondary",
      keepInInbox: false,
      markRead: false,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).toContain(LABELS.SECONDARY);
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("UNREAD");
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("STARRED");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("INBOX");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("IMPORTANT");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain(LABELS.PRIMARY);
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("CHAT");
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("STARRED");
    expect(gmail.modifyCalls.at(-1)?.removeLabelIds).not.toContain("SENT");
    expect((await store.getDecision("m-rel"))?.bucketId).toBe("secondary");

    // Secondary -> Spam (archived silently, zero custom labels)
    const spamRes = await processor.relabelMessage("m-rel", "spam");
    expect(spamRes).toMatchObject({
      bucketId: "spam",
      targetGmailLabel: "ARCHIVE",
      markRead: true,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain("UNREAD");
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain(LABELS.SECONDARY);
    expect(gmail.messages.get("m-rel")?.labelIds).not.toContain(LABELS.PRIMARY);

    // Spam -> Primary
    const priRes = await processor.relabelMessage("m-rel", "primary");
    expect(priRes).toMatchObject({
      bucketId: "primary",
      targetGmailLabel: "Primary",
      keepInInbox: true,
    });
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("INBOX");
    expect(gmail.messages.get("m-rel")?.labelIds).toContain(LABELS.PRIMARY);
    expect(gmail.messages.get("m-rel")?.labelIds).toContain("UNREAD");
  });
});
