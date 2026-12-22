import { logger } from "../logger.js";
import type { Notifier } from "../notify/notifier.js";
import type { StateStore } from "../state/store.js";
import type { TriageEngine } from "../triage/engine.js";
import {
  LABEL_NAMES,
  type FeedbackRecord,
  type LabelIdMap,
  type ParsedEmail,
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
      // Catch up any pending messages waiting right now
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
    const feedbackActions = new Map<string, "primary" | "secondary" | "spam">();

    for (const rec of history.records) {
      for (const added of rec.messagesAdded) {
        if (this.shouldConsiderForTriage(added.labelIds, labels)) {
          candidateTriageIds.add(added.messageId);
        }
      }

      for (const lblEvent of rec.labelsAdded) {
        if (lblEvent.addedLabelIds.includes(labels.FEEDBACK_IMPORTANT)) {
          feedbackActions.set(lblEvent.messageId, "primary");
          continue;
        }
        if (lblEvent.addedLabelIds.includes(labels.FEEDBACK_SECONDARY)) {
          feedbackActions.set(lblEvent.messageId, "secondary");
          continue;
        }
        if (lblEvent.addedLabelIds.includes(labels.FEEDBACK_FILTERED)) {
          feedbackActions.set(lblEvent.messageId, "spam");
          continue;
        }
        // In quarantine mode, native filter may surface via labelsAdded(_triage/pending)
        if (
          this.mode === "quarantine" &&
          lblEvent.addedLabelIds.includes(labels.PENDING) &&
          this.shouldConsiderForTriage(lblEvent.labelIds, labels)
        ) {
          candidateTriageIds.add(lblEvent.messageId);
        }
      }
    }

    // 1. Handle explicit user feedback labels first
    for (const [messageId, targetBucketId] of feedbackActions) {
      candidateTriageIds.delete(messageId);
      try {
        await this.handleFeedbackLabel(messageId, targetBucketId, labels);
        summary.feedbackCaptured++;
      } catch (err) {
        summary.errors++;
        logger.error("Failed processing feedback label", {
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
   * - Recovers any feedback labels whose Pub/Sub event may have been dropped
   * - Triages recent _triage/pending messages missed by Pub/Sub
   * - Immediately fails open to INBOX if any _triage/pending message is older than watchdogTimeoutSeconds
   */
  async runWatchdog(nowMs = Date.now()): Promise<WatchdogSummary> {
    const labels = await this.gmail.ensureLabels();
    const result: WatchdogSummary = {
      pendingFound: 0,
      triaged: 0,
      failedOpen: 0,
      feedbackRecovered: 0,
    };

    // Recover any unprocessed feedback labels
    const fbImportant = await this.gmail.listMessageIds(
      `label:${LABEL_NAMES.FEEDBACK_IMPORTANT}`,
      25,
    );
    for (const id of fbImportant) {
      await this.handleFeedbackLabel(id, "primary", labels);
      result.feedbackRecovered++;
    }

    const fbSecondary = await this.gmail.listMessageIds(
      `label:${LABEL_NAMES.FEEDBACK_SECONDARY}`,
      25,
    );
    for (const id of fbSecondary) {
      await this.handleFeedbackLabel(id, "secondary", labels);
      result.feedbackRecovered++;
    }

    const fbFiltered = await this.gmail.listMessageIds(
      `label:${LABEL_NAMES.FEEDBACK_FILTERED}`,
      25,
    );
    for (const id of fbFiltered) {
      await this.handleFeedbackLabel(id, "spam", labels);
      result.feedbackRecovered++;
    }

    // Inspect quarantine staging queue
    const pendingIds = await this.gmail.listMessageIds(`label:${LABEL_NAMES.PENDING}`, 50);
    result.pendingFound = pendingIds.length;

    for (const messageId of pendingIds) {
      let email: ParsedEmail;
      try {
        email = await this.gmail.getMessage(messageId);
      } catch (err) {
        logger.warn("Watchdog could not fetch pending message", {
          messageId,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const ageSeconds = (nowMs - email.internalDateMs) / 1000;
      if (ageSeconds >= this.watchdogTimeoutSeconds) {
        // Fail open so no important email is ever stranded in quarantine!
        await this.gmail.modifyMessageLabels(messageId, {
          addLabelIds: ["INBOX", labels.UNCERTAIN],
          removeLabelIds: [labels.PENDING],
        });

        const meta = this.engine.getCriteriaMeta();
        const decision: TriageDecision = {
          messageId: email.id,
          threadId: email.threadId,
          decidedAt: new Date(nowMs).toISOString(),
          mode: this.mode,
          finalVerdict: "important",
          rawVerdict: "important",
          confidence: 0,
          category: "other",
          reason: `Watchdog fail-open: message waited ${Math.round(ageSeconds)}s in _triage/pending (limit ${this.watchdogTimeoutSeconds}s).`,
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
        await this.notifier?.notifyImportantEmail(email, decision);
        result.failedOpen++;
        logger.warn("Watchdog failed open stranded pending email to INBOX", {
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

    // In post_inbox mode, sweep any recent untriaged INBOX messages too
    if (this.mode === "post_inbox") {
      const inboxIds = await this.gmail.listMessageIds(
        `in:inbox -from:me -label:${LABEL_NAMES.IMPORTANT} -label:${LABEL_NAMES.FILTERED} newer_than:2h`,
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

    const allFeedbackAndStaging = [
      labels.PENDING,
      labels.UNCERTAIN,
      labels.FEEDBACK_IMPORTANT,
      labels.FEEDBACK_SECONDARY,
      labels.FEEDBACK_FILTERED,
    ];
    const allManagedNonInbox = criteria.buckets
      .filter((b) => b.gmailLabel.toUpperCase() !== "INBOX")
      .map((b) => bucketLabelMap.get(b.gmailLabel))
      .filter((id): id is string => Boolean(id && id !== labels.IMPORTANT));

    const shouldMarkRead = bucket.keepInInbox
      ? false
      : typeof bucket.markRead === "boolean"
        ? bucket.markRead
        : this.markFilteredAsRead;

    if (bucket.keepInInbox) {
      const addLabelIds = ["INBOX", labels.IMPORTANT, "UNREAD"];
      if (bucket.gmailLabel.toUpperCase() !== "INBOX") {
        const extraId = bucketLabelMap.get(bucket.gmailLabel);
        if (extraId) addLabelIds.push(extraId);
      }
      const removeSet = new Set<string>([
        labels.FILTERED,
        ...allManagedNonInbox,
        ...allFeedbackAndStaging,
      ]);
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    } else {
      const targetLabelId = bucketLabelMap.get(bucket.gmailLabel) ?? labels.FILTERED;
      const addLabelIds = shouldMarkRead ? [targetLabelId] : [targetLabelId, "UNREAD"];
      const removeSet = new Set<string>([
        "INBOX",
        labels.IMPORTANT,
        labels.FILTERED,
        ...allManagedNonInbox,
        ...allFeedbackAndStaging,
      ]);
      if (shouldMarkRead) {
        removeSet.add("UNREAD");
      }
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    }

    // Update stored decision record in Firestore so recent history reflects the user's fix
    const existing = await this.store.getDecision(messageId);
    if (existing) {
      const updatedDecision: TriageDecision = {
        ...existing,
        finalVerdict: bucket.keepInInbox ? "important" : "filtered",
        bucketId: bucket.id,
        bucketName: bucket.name,
        targetGmailLabel: bucket.gmailLabel,
        confidence: 1,
        reason: `Manually moved to ${bucket.name} (${bucket.gmailLabel}) from dashboard`,
      };
      await this.store.saveDecision(updatedDecision);
    }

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
        ? `label:${LABEL_NAMES.PENDING}`
        : `in:inbox -label:${LABEL_NAMES.IMPORTANT} -label:${LABEL_NAMES.FILTERED} newer_than:1d`;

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
    map.set(LABEL_NAMES.FILTERED, labels.FILTERED);
    map.set(LABEL_NAMES.IMPORTANT, labels.IMPORTANT);
    return map;
  }

  private shouldConsiderForTriage(
    labelIds: string[],
    labels: LabelIdMap,
    extraManagedIds?: Set<string>,
  ): boolean {
    if (labelIds.some((l) => IGNORED_SYSTEM_LABELS.has(l))) return false;
    // Already triaged — never re-process (prevents infinite Pub/Sub loops)
    if (labelIds.includes(labels.IMPORTANT) || labelIds.includes(labels.FILTERED)) {
      return false;
    }
    if (extraManagedIds && labelIds.some((l) => extraManagedIds.has(l))) {
      return false;
    }

    if (this.mode === "quarantine") {
      return labelIds.includes(labels.PENDING);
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
    const managedNonInboxIds = new Set<string>();
    for (const b of this.engine.getCriteria().buckets) {
      if (!b.keepInInbox) {
        const lid = bucketLabelMap.get(b.gmailLabel);
        if (lid) managedNonInboxIds.add(lid);
      }
    }

    if (!this.shouldConsiderForTriage(email.labelIds, labels, managedNonInboxIds)) {
      return null;
    }

    const claimed = await this.store.tryClaimMessage(email.id);
    if (!claimed) {
      logger.debug("Skipping already-claimed message", { messageId: email.id });
      return null;
    }

    try {
      const decision = await this.engine.triage(email);
      await this.applyGmailAction(email, decision, labels, bucketLabelMap);
      await this.store.saveDecision(decision);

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
      // Release claim if applying the Gmail label failed so watchdog can retry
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
    const isFailOpen = decision.source.startsWith("llm:fail_open");
    const criteria = this.engine.getCriteria();
    const bucket =
      (decision.bucketId ? criteria.bucketsById.get(decision.bucketId) : undefined) ??
      (decision.finalVerdict === "important"
        ? criteria.defaultInboxBucket
        : criteria.defaultSpamBucket);

    if (bucket.keepInInbox) {
      const addLabelIds = [labels.IMPORTANT];
      const removeLabelIds: string[] = [];

      if (bucket.gmailLabel.toUpperCase() !== "INBOX") {
        const extraId = bucketLabelMap.get(bucket.gmailLabel);
        if (extraId) addLabelIds.push(extraId);
      }

      if (this.mode === "quarantine") {
        addLabelIds.push("INBOX");
        removeLabelIds.push(labels.PENDING);
      }
      if (isFailOpen) {
        addLabelIds.push(labels.UNCERTAIN);
      }

      await this.gmail.modifyMessageLabels(email.id, { addLabelIds, removeLabelIds });
    } else {
      const targetId = bucketLabelMap.get(bucket.gmailLabel) ?? labels.FILTERED;
      const addLabelIds = [targetId];
      const removeLabelIds: string[] =
        this.mode === "quarantine" ? [labels.PENDING, "INBOX"] : ["INBOX"];

      // Respect per-bucket markRead (Review/Reading stay UNREAD; AI Slop is marked READ)
      const shouldMarkRead =
        typeof bucket.markRead === "boolean" ? bucket.markRead : this.markFilteredAsRead;
      if (shouldMarkRead) {
        removeLabelIds.push("UNREAD");
      }

      await this.gmail.modifyMessageLabels(email.id, { addLabelIds, removeLabelIds });
    }
  }

  private async handleFeedbackLabel(
    messageId: string,
    targetKey: "primary" | "secondary" | "spam",
    labels: LabelIdMap,
  ): Promise<void> {
    const email = await this.gmail.getMessage(messageId);
    const previous = await this.store.getDecision(messageId);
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
      previousVerdict: previous?.finalVerdict,
      previousBucketId: previous?.bucketId,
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

    const allFeedbackAndStaging = [
      labels.PENDING,
      labels.UNCERTAIN,
      labels.FEEDBACK_IMPORTANT,
      labels.FEEDBACK_SECONDARY,
      labels.FEEDBACK_FILTERED,
    ];
    const allManagedNonInbox = criteria.buckets
      .filter((b) => b.gmailLabel.toUpperCase() !== "INBOX")
      .map((b) => bucketLabelMap.get(b.gmailLabel))
      .filter((id): id is string => Boolean(id && id !== labels.IMPORTANT));

    if (bucket.keepInInbox) {
      const addLabelIds = ["INBOX", labels.IMPORTANT, "UNREAD"];
      if (bucket.gmailLabel.toUpperCase() !== "INBOX") {
        const extraId = bucketLabelMap.get(bucket.gmailLabel);
        if (extraId) addLabelIds.push(extraId);
      }
      const removeSet = new Set<string>([
        labels.FILTERED,
        ...allManagedNonInbox,
        ...allFeedbackAndStaging,
      ]);
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    } else {
      const targetLabelId = bucketLabelMap.get(bucket.gmailLabel) ?? labels.FILTERED;
      const shouldMarkRead =
        typeof bucket.markRead === "boolean" ? bucket.markRead : this.markFilteredAsRead;
      const addLabelIds = shouldMarkRead ? [targetLabelId] : [targetLabelId, "UNREAD"];
      const removeSet = new Set<string>([
        "INBOX",
        labels.IMPORTANT,
        labels.FILTERED,
        ...allManagedNonInbox,
        ...allFeedbackAndStaging,
      ]);
      if (shouldMarkRead) {
        removeSet.add("UNREAD");
      }
      for (const a of addLabelIds) removeSet.delete(a);

      await this.gmail.modifyMessageLabels(messageId, {
        addLabelIds,
        removeLabelIds: [...removeSet],
      });
    }

    logger.info("Captured user feedback and applied inbox correction", {
      messageId,
      from: email.fromEmail,
      subject: email.subject,
      expectedBucketId: bucket.id,
      expectedVerdict,
      previousBucketId: previous?.bucketId,
      previousVerdict: previous?.finalVerdict,
    });
  }
}
