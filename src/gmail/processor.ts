import { logger } from "../logger.js";
import type { Notifier } from "../notify/notifier.js";
import type { StateStore } from "../state/store.js";
import type { TriageEngine } from "../triage/engine.js";
import {
  LABEL_NAMES,
  type FeedbackRecord,
  type LabelIdMap,
  type ParsedEmail,
  type TriageBucket,
  type TriageDecision,
  type TriageMode,
  type Verdict,
} from "../types.js";
import type { GmailGateway } from "./client.js";

export interface MailProcessorOptions {
  gmail: GmailGateway;
  engine: TriageEngine;
  store: StateStore;
  notifier?: Notifier;
  mode: TriageMode;
  markFilteredAsRead: boolean;
  watchdogTimeoutSeconds: number;
  pubsubTopic: string;
}

export interface ProcessSummary {
  processed: number;
  important: number;
  filtered: number;
  feedbackCaptured: number;
  skipped: number;
  errors: number;
}

export interface WatchdogSummary {
  pendingFound: number;
  triaged: number;
  failedOpen: number;
  feedbackRecovered: number;
}

const IGNORED_SYSTEM_LABELS = new Set(["SENT", "DRAFT", "SPAM", "TRASH"]);
const WATCHDOG_MAX_AGE_SECONDS = 15 * 60; // Only rescue recently arrived mail (never touch old archived mail)

export class MailProcessor {
  private readonly gmail: GmailGateway;
  private readonly engine: TriageEngine;
  private readonly store: StateStore;
  private readonly notifier?: Notifier;
  private mode: TriageMode;
  private markFilteredAsRead: boolean;
  private watchdogTimeoutSeconds: number;
  private readonly pubsubTopic: string;

  constructor(opts: MailProcessorOptions) {
    this.gmail = opts.gmail;
    this.engine = opts.engine;
    this.store = opts.store;
    this.notifier = opts.notifier;
    this.mode = opts.mode;
    this.markFilteredAsRead = opts.markFilteredAsRead;
    this.watchdogTimeoutSeconds = opts.watchdogTimeoutSeconds;
    this.pubsubTopic = opts.pubsubTopic;
  }

  updateRuntime(opts: {
    mode?: TriageMode;
    markFilteredAsRead?: boolean;
    watchdogTimeoutSeconds?: number;
  }): void {
    if (opts.mode) this.mode = opts.mode;
    if (typeof opts.markFilteredAsRead === "boolean") {
      this.markFilteredAsRead = opts.markFilteredAsRead;
    }
    if (typeof opts.watchdogTimeoutSeconds === "number") {
      this.watchdogTimeoutSeconds = opts.watchdogTimeoutSeconds;
    }
  }

  /**
   * Handles a Gmail Pub/Sub push notification containing the mailbox's latest historyId.
   */
  async processPubSubNotification(notificationHistoryId: string): Promise<ProcessSummary> {
    const labels = await this.gmail.ensureLabels();
    const summary: ProcessSummary = {
      processed: 0,
      important: 0,
      filtered: 0,
      feedbackCaptured: 0,
      skipped: 0,
      errors: 0,
    };

    const previousHistoryId = await this.store.getHistoryId();
    if (!previousHistoryId) {
      logger.info("Initializing Gmail historyId cursor on first notification", {
        notificationHistoryId,
      });
      await this.store.setHistoryId(notificationHistoryId);
      await this.catchUpScan(labels, summary);
      return summary;
    }

    const history = await this.gmail.listHistory(previousHistoryId);
    if (history.expired) {
      await this.catchUpScan(labels, summary);
      await this.store.setHistoryId(notificationHistoryId);
      return summary;
    }

    const candidateTriageIds = new Set<string>();
    const feedbackCandidates = new Map<string, "primary" | "secondary" | "spam">();

    for (const rec of history.records) {
      for (const added of rec.messagesAdded) {
        if (this.shouldConsiderForTriage(added.labelIds, labels)) {
          candidateTriageIds.add(added.messageId);
        }
      }

      // Zero-extra-label closed-loop feedback: if the user manually applies
      // Primary, Secondary, or SPAM to an already-triaged email in Superhuman/Gmail,
      // detect the change against Firestore's stored decision.
      for (const lblEvent of rec.labelsAdded) {
        if (lblEvent.addedLabelIds.includes(labels.PRIMARY)) {
          feedbackCandidates.set(lblEvent.messageId, "primary");
          continue;
        }
        if (lblEvent.addedLabelIds.includes(labels.SECONDARY)) {
          feedbackCandidates.set(lblEvent.messageId, "secondary");
          continue;
        }
        if (lblEvent.addedLabelIds.includes("SPAM")) {
          feedbackCandidates.set(lblEvent.messageId, "spam");
          continue;
        }
      }
    }

    // 1. Check user-applied Primary/Secondary/SPAM corrections against stored decisions
    for (const [messageId, targetBucketId] of feedbackCandidates) {
      try {
        const captured = await this.handleFeedbackLabel(messageId, targetBucketId, labels);
        if (captured) {
          candidateTriageIds.delete(messageId);
          summary.feedbackCaptured++;
        }
      } catch (err) {
        summary.errors++;
        logger.error("Failed processing user relabel feedback", {
          messageId,
          targetBucketId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 2. Triage new candidate messages
    for (const messageId of candidateTriageIds) {
      try {
        const outcome = await this.triageMessageById(messageId, labels);
        if (!outcome) {
          summary.skipped++;
        } else {
          summary.processed++;
          if (outcome.finalVerdict === "important") summary.important++;
          else summary.filtered++;
        }
      } catch (err) {
        summary.errors++;
        logger.error("Failed triaging message", {
          messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const nextHistoryId = history.latestHistoryId ?? notificationHistoryId;
    await this.store.setHistoryId(nextHistoryId);

    logger.info("Processed Gmail Pub/Sub batch", {
      previousHistoryId,
      nextHistoryId,
      ...summary,
    });
    return summary;
  }

  /**
   * Fail-open safety net invoked on a 2-minute Cloud Scheduler cron:
   * - Sweeps recent untriaged quarantined emails missed by Pub/Sub (no _triage/pending label needed)
   * - Fails open to INBOX + Primary if any untriaged email is older than watchdogTimeoutSeconds
   */
  async runWatchdog(nowMs = Date.now()): Promise<WatchdogSummary> {
    const labels = await this.gmail.ensureLabels();
    const result: WatchdogSummary = {
      pendingFound: 0,
      triaged: 0,
      failedOpen: 0,
      feedbackRecovered: 0,
    };

    if (this.mode === "quarantine") {
      const candidateIds = await this.gmail.listMessageIds(
        `is:unread -in:inbox -from:me -in:sent -in:drafts -in:spam -in:trash -label:${LABEL_NAMES.PRIMARY} -label:${LABEL_NAMES.SECONDARY} newer_than:1h`,
        30,
      );

      for (const messageId of candidateIds) {
        // Skip anything already triaged by Sentinel
        const existingDecision = await this.store.getDecision(messageId);
        if (existingDecision) continue;

        let email: ParsedEmail;
        try {
          email = await this.gmail.getMessage(messageId);
        } catch (err) {
          logger.warn("Watchdog could not fetch untriaged message", {
            messageId,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        const ageSeconds = (nowMs - email.internalDateMs) / 1000;
        if (ageSeconds > WATCHDOG_MAX_AGE_SECONDS) {
          continue;
        }

        result.pendingFound++;

        if (ageSeconds >= this.watchdogTimeoutSeconds) {
          const claimed = await this.store.tryClaimMessage(email.id);
          if (!claimed) continue;

          const meta = this.engine.getCriteriaMeta();
          const decision: TriageDecision = {
            messageId: email.id,
            threadId: email.threadId,
            decidedAt: new Date(nowMs).toISOString(),
            mode: this.mode,
            finalVerdict: "important",
            rawVerdict: "important",
            bucketId: "primary",
            bucketName: "Primary",
            targetGmailLabel: LABEL_NAMES.PRIMARY,
            confidence: 0,
            category: "other",
            reason: `Watchdog fail-open: message waited ${Math.round(ageSeconds)}s without triage (limit ${this.watchdogTimeoutSeconds}s).`,
            signals: ["watchdog_fail_open"],
            source: "watchdog:fail_open",
            criteriaVersion: meta.version,
            criteriaHash: meta.hash,
            latencyMs: 0,
            emailSummary: {
              fromEmail: email.fromEmail,
              fromName: email.fromName,
              subject: email.subject,
              snippet: email.snippet.slice(0, 180),
            },
          };

          await this.store.saveDecision(decision);
          await this.gmail.modifyMessageLabels(messageId, {
            addLabelIds: ["INBOX", labels.PRIMARY],
          });
          await this.notifier?.notifyImportantEmail(email, decision);
          result.failedOpen++;
          logger.warn("Watchdog failed open stranded email to INBOX + Primary", {
            messageId,
            ageSeconds: Math.round(ageSeconds),
          });
        } else {
          const decision = await this.triageMessage(email, labels);
          if (decision) {
            result.triaged++;
          }
        }
      }
    } else {
      // post_inbox mode sweep
      const inboxIds = await this.gmail.listMessageIds(
        `in:inbox -from:me -label:${LABEL_NAMES.PRIMARY} -label:${LABEL_NAMES.SECONDARY} newer_than:2h`,
        25,
      );
      for (const messageId of inboxIds) {
        try {
          const decision = await this.triageMessageById(messageId, labels);
          if (decision) result.triaged++;
        } catch (err) {
          logger.warn("Watchdog post_inbox sweep error", {
            messageId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    logger.info("Watchdog run complete", { ...result });
    return result;
  }

  /**
   * Immediately moves an existing Gmail message to a chosen triage bucket
   * (called by the dashboard's /admin/relabel endpoint when the user corrects a label).
   */
  async relabelMessage(
    messageId: string,
    bucketId: string,
  ): Promise<{
    messageId: string;
    bucketId: string;
    bucketName: string;
    targetGmailLabel: string;
    keepInInbox: boolean;
    markRead: boolean;
  }> {
    const criteria = this.engine.getCriteria();
    const bucket = criteria.bucketsById.get(bucketId);
    if (!bucket) {
      throw new Error(`Unknown bucketId: ${bucketId}`);
    }

    const labels = await this.gmail.ensureLabels();
    const bucketLabelMap = await this.getManagedBucketLabelIds(labels);

    const shouldMarkRead = bucket.keepInInbox
      ? false
      : typeof bucket.markRead === "boolean"
        ? bucket.markRead
        : this.markFilteredAsRead;

    // Save updated Firestore decision BEFORE modifying Gmail labels so the Pub/Sub echo is ignored
    const existing = await this.store.getDecision(messageId);
    if (existing) {
      const updatedDecision: TriageDecision = {
        ...existing,
        finalVerdict: bucket.keepInInbox ? "important" : "filtered",
        bucketId: bucket.id,
        bucketName: bucket.name,
        targetGmailLabel: bucket.gmailLabel,
        confidence: 1,
        reason: `Manually moved to ${bucket.name} from dashboard`,
      };
      await this.store.saveDecision(updatedDecision);
    }

    await this.applyBucketTransition(messageId, bucket, labels, bucketLabelMap, {
      forceUnreadWhenKeepingUnread: true,
      shouldMarkRead,
    });

    logger.info("Relabeled Gmail message from dashboard", {
      messageId,
      bucketId: bucket.id,
      targetGmailLabel: bucket.gmailLabel,
      keepInInbox: bucket.keepInInbox,
      markRead: shouldMarkRead,
    });

    return {
      messageId,
      bucketId: bucket.id,
      bucketName: bucket.name,
      targetGmailLabel: bucket.gmailLabel,
      keepInInbox: bucket.keepInInbox,
      markRead: shouldMarkRead,
    };
  }

  /**
   * Renews Gmail API users.watch() (expires every 7 days; call daily via Cloud Scheduler).
   */
  async renewWatch(): Promise<{ historyId: string; expirationMs: number }> {
    if (!this.pubsubTopic) {
      throw new Error("GMAIL_PUBSUB_TOPIC is not configured");
    }
    const watch = await this.gmail.startWatch(this.pubsubTopic);
    await this.store.saveWatchMeta({
      historyId: watch.historyId,
      expirationMs: watch.expirationMs,
      updatedAt: new Date().toISOString(),
    });
    const existingHistory = await this.store.getHistoryId();
    if (!existingHistory) {
      await this.store.setHistoryId(watch.historyId);
    }
    logger.info("Renewed Gmail Pub/Sub watch", {
      historyId: watch.historyId,
      expiresAt: new Date(watch.expirationMs).toISOString(),
    });
    return watch;
  }

  private async catchUpScan(labels: LabelIdMap, summary: ProcessSummary): Promise<void> {
    const query =
      this.mode === "quarantine"
        ? `is:unread -in:inbox -from:me -in:sent -in:drafts -in:spam -in:trash -label:${LABEL_NAMES.PRIMARY} -label:${LABEL_NAMES.SECONDARY} newer_than:1h`
        : `in:inbox -from:me -label:${LABEL_NAMES.PRIMARY} -label:${LABEL_NAMES.SECONDARY} newer_than:1d`;

    const ids = await this.gmail.listMessageIds(query, 25);
    for (const id of ids) {
      try {
        const decision = await this.triageMessageById(id, labels);
        if (!decision) summary.skipped++;
        else {
          summary.processed++;
          if (decision.finalVerdict === "important") summary.important++;
          else summary.filtered++;
        }
      } catch (err) {
        summary.errors++;
        logger.error("Catch-up scan error", {
          messageId: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async getManagedBucketLabelIds(labels: LabelIdMap): Promise<Map<string, string>> {
    const buckets = this.engine.getCriteria().buckets;
    const map = await this.gmail.ensureBucketLabels(buckets);
    map.set(LABEL_NAMES.PRIMARY, labels.PRIMARY);
    map.set(LABEL_NAMES.SECONDARY, labels.SECONDARY);
    return map;
  }

  private shouldConsiderForTriage(
    labelIds: string[],
    labels: LabelIdMap,
    extraManagedIds?: Set<string>,
  ): boolean {
    if (labelIds.some((l) => IGNORED_SYSTEM_LABELS.has(l))) return false;
    // Already triaged — never re-process (prevents infinite Pub/Sub loops)
    if (labelIds.includes(labels.PRIMARY) || labelIds.includes(labels.SECONDARY)) {
      return false;
    }
    if (extraManagedIds && labelIds.some((l) => extraManagedIds.has(l))) {
      return false;
    }

    if (this.mode === "quarantine") {
      return true;
    }
    return labelIds.includes("INBOX");
  }

  private async triageMessageById(
    messageId: string,
    labels: LabelIdMap,
  ): Promise<TriageDecision | null> {
    const email = await this.gmail.getMessage(messageId);
    return this.triageMessage(email, labels);
  }

  private async triageMessage(
    email: ParsedEmail,
    labels: LabelIdMap,
  ): Promise<TriageDecision | null> {
    const bucketLabelMap = await this.getManagedBucketLabelIds(labels);
    const managedCustomIds = new Set<string>();
    for (const b of this.engine.getCriteria().buckets) {
      const upper = b.gmailLabel.trim().toUpperCase();
      if (upper && upper !== "INBOX" && upper !== "ARCHIVE" && upper !== "SPAM") {
        const lid = bucketLabelMap.get(b.gmailLabel);
        if (lid) managedCustomIds.add(lid);
      }
    }

    if (!this.shouldConsiderForTriage(email.labelIds, labels, managedCustomIds)) {
      return null;
    }

    const claimed = await this.store.tryClaimMessage(email.id);
    if (!claimed) {
      logger.debug("Skipping already-claimed message", { messageId: email.id });
      return null;
    }

    try {
      const decision = await this.engine.triage(email);
      // Persist decision BEFORE modifying Gmail labels so the resulting Pub/Sub
      // labelsAdded echo matches previous.bucketId and never looks like user feedback.
      await this.store.saveDecision(decision);
      await this.applyGmailAction(email, decision, labels, bucketLabelMap);

      if (decision.finalVerdict === "important") {
        await this.notifier?.notifyImportantEmail(email, decision);
      }

      logger.info("Triaged email", {
        messageId: email.id,
        from: email.fromEmail,
        subject: email.subject,
        verdict: decision.finalVerdict,
        bucket: decision.bucketId,
        targetLabel: decision.targetGmailLabel,
        rawVerdict: decision.rawVerdict,
        confidence: decision.confidence,
        category: decision.category,
        source: decision.source,
        latencyMs: decision.latencyMs,
      });

      return decision;
    } catch (err) {
      await this.store.releaseClaim(email.id);
      throw err;
    }
  }

  private async applyGmailAction(
    email: ParsedEmail,
    decision: TriageDecision,
    labels: LabelIdMap,
    bucketLabelMap: Map<string, string>,
  ): Promise<void> {
    const criteria = this.engine.getCriteria();
    const bucket =
      (decision.bucketId ? criteria.bucketsById.get(decision.bucketId) : undefined) ??
      (decision.finalVerdict === "important"
        ? criteria.defaultInboxBucket
        : criteria.defaultSpamBucket);

    const shouldMarkRead = bucket.keepInInbox
      ? false
      : typeof bucket.markRead === "boolean"
        ? bucket.markRead
        : this.markFilteredAsRead;

    await this.applyBucketTransition(email.id, bucket, labels, bucketLabelMap, {
      forceUnreadWhenKeepingUnread: false,
      shouldMarkRead,
    });
  }

  private async applyBucketTransition(
    messageId: string,
    bucket: TriageBucket,
    labels: LabelIdMap,
    bucketLabelMap: Map<string, string>,
    opts: { forceUnreadWhenKeepingUnread: boolean; shouldMarkRead: boolean },
  ): Promise<void> {
    const criteria = this.engine.getCriteria();
    const NON_LABEL = new Set(["", "INBOX", "ARCHIVE", "SPAM", "TRASH"]);

    const allManagedBucketLabelIds = new Set<string>([labels.PRIMARY, labels.SECONDARY]);
    for (const b of criteria.buckets) {
      const upper = b.gmailLabel.trim().toUpperCase();
      if (!NON_LABEL.has(upper)) {
        const lid = bucketLabelMap.get(b.gmailLabel);
        if (lid) allManagedBucketLabelIds.add(lid);
      }
    }

    if (bucket.keepInInbox) {
      const addLabelIds = ["INBOX", labels.PRIMARY];
      if (opts.forceUnreadWhenKeepingUnread) {
        addLabelIds.push("UNREAD");
      }
      const upper = bucket.gmailLabel.trim().toUpperCase();
      if (!NON_LABEL.has(upper) && bucket.gmailLabel !== LABEL_NAMES.PRIMARY) {
        const extraId = bucketLabelMap.get(bucket.gmailLabel);
        if (extraId && !addLabelIds.includes(extraId)) addLabelIds.push(extraId);
      }

      const removeSet = new Set<string>(allManagedBucketLabelIds);
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    } else {
      const upper = bucket.gmailLabel.trim().toUpperCase();
      const addLabelIds: string[] = [];
      if (!NON_LABEL.has(upper)) {
        const targetId =
          bucketLabelMap.get(bucket.gmailLabel) ??
          (bucket.id === "secondary" ? labels.SECONDARY : undefined);
        if (targetId) addLabelIds.push(targetId);
      } else if (upper === "SPAM") {
        addLabelIds.push("SPAM");
      }
      if (!opts.shouldMarkRead && opts.forceUnreadWhenKeepingUnread) {
        addLabelIds.push("UNREAD");
      }

      // Always strip INBOX and Gmail's auto-IMPORTANT flag so Secondary & Spam
      // never show up in Gmail Priority Inbox or Superhuman's Important/Primary view.
      const removeSet = new Set<string>(["INBOX", "IMPORTANT", ...allManagedBucketLabelIds]);
      if (opts.shouldMarkRead) {
        removeSet.add("UNREAD");
      }
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    }
  }

  /**
   * Detects when the user manually moves a previously-triaged email onto Primary,
   * Secondary, or SPAM inside Superhuman or Gmail — immediately harmonizes the
   * Gmail labels and saves a FeedbackRecord for the dashboard.
   */
  private async handleFeedbackLabel(
    messageId: string,
    targetKey: "primary" | "secondary" | "spam",
    labels: LabelIdMap,
  ): Promise<boolean> {
    const previous = await this.store.getDecision(messageId);
    // Ignore untriaged messages and echoes of Sentinel's own label writes
    if (!previous || previous.bucketId === targetKey) {
      return false;
    }

    const email = await this.gmail.getMessage(messageId);
    const criteria = this.engine.getCriteria();
    const bucketLabelMap = await this.getManagedBucketLabelIds(labels);

    const bucket =
      criteria.bucketsById.get(targetKey) ??
      (targetKey === "primary"
        ? criteria.defaultInboxBucket
        : targetKey === "secondary"
          ? criteria.buckets.find((b) => !b.keepInInbox && !b.markRead) ?? criteria.defaultSpamBucket
          : criteria.defaultSpamBucket);

    const expectedVerdict: Verdict = bucket.keepInInbox ? "important" : "filtered";

    const record: FeedbackRecord = {
      id: `${messageId}_${bucket.id}`,
      messageId: email.id,
      threadId: email.threadId,
      capturedAt: new Date().toISOString(),
      expectedVerdict,
      expectedBucketId: bucket.id,
      previousVerdict: previous.finalVerdict,
      previousBucketId: previous.bucketId,
      exported: false,
      email: {
        fromRaw: email.fromRaw,
        fromName: email.fromName,
        fromEmail: email.fromEmail,
        fromDomain: email.fromDomain,
        replyToEmail: email.replyToEmail,
        to: email.to,
        cc: email.cc,
        subject: email.subject,
        bodyText: email.bodyText,
        headers: email.headers,
        hasCalendarInvite: email.hasCalendarInvite,
        userParticipatedInThread: email.userParticipatedInThread,
        threadMessageCount: email.threadMessageCount,
      },
    };

    await this.store.saveFeedback(record);
    await this.store.saveDecision({
      ...previous,
      finalVerdict: expectedVerdict,
      bucketId: bucket.id,
      bucketName: bucket.name,
      targetGmailLabel: bucket.gmailLabel,
      confidence: 1,
      reason: `User corrected to ${bucket.name} in Gmail/Superhuman`,
    });

    // For SPAM, the user already moved it into Gmail's native SPAM folder; just strip Primary/Secondary
    if (targetKey === "spam") {
      await this.gmail.modifyMessageLabels(messageId, {
        removeLabelIds: ["INBOX", "IMPORTANT", "UNREAD", labels.PRIMARY, labels.SECONDARY],
      });
    } else {
      const shouldMarkRead = bucket.keepInInbox
        ? false
        : typeof bucket.markRead === "boolean"
          ? bucket.markRead
          : this.markFilteredAsRead;
      await this.applyBucketTransition(messageId, bucket, labels, bucketLabelMap, {
        forceUnreadWhenKeepingUnread: true,
        shouldMarkRead,
      });
    }

    logger.info("Captured user relabel feedback and harmonized Gmail labels", {
      messageId,
      from: email.fromEmail,
      subject: email.subject,
      expectedBucketId: bucket.id,
      expectedVerdict,
      previousBucketId: previous.bucketId,
    });

    return true;
  }
}
