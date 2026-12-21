import { Firestore } from "@google-cloud/firestore";
import type { FeedbackRecord, TriageDecision } from "../types.js";

export interface WatchMeta {
  historyId: string;
  expirationMs: number;
  updatedAt: string;
}

export interface LiveRuntimeOverride {
  triageMode?: "quarantine" | "post_inbox";
  llmModel?: string;
  geminiThinkingLevel?: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
  minFilterConfidence?: number;
  markFilteredAsRead?: boolean;
  watchdogTimeoutSeconds?: number;
  updatedAt?: string;
}

export interface StateStore {
  getHistoryId(): Promise<string | null>;
  setHistoryId(historyId: string): Promise<void>;
  /**
   * Atomically claims a message ID for triage. Returns true only on the first
   * claim; subsequent concurrent or duplicate deliveries receive false.
   */
  tryClaimMessage(messageId: string): Promise<boolean>;
  releaseClaim(messageId: string): Promise<void>;
  saveDecision(decision: TriageDecision): Promise<void>;
  getDecision(messageId: string): Promise<TriageDecision | null>;
  listDecisions(limit?: number): Promise<TriageDecision[]>;
  saveFeedback(record: FeedbackRecord): Promise<void>;
  listFeedback(opts?: { limit?: number; onlyUnexported?: boolean }): Promise<FeedbackRecord[]>;
  markFeedbackExported(ids: string[]): Promise<void>;
  saveWatchMeta(meta: WatchMeta): Promise<void>;
  getWatchMeta(): Promise<WatchMeta | null>;
  getLivePolicyJson(): Promise<Record<string, unknown> | null>;
  saveLivePolicyJson(policy: Record<string, unknown>): Promise<void>;
  getLiveRuntime(): Promise<LiveRuntimeOverride | null>;
  saveLiveRuntime(runtime: LiveRuntimeOverride): Promise<void>;
}

/**
 * Google Cloud Firestore implementation for Cloud Run production deployments.
 */
export class FirestoreStateStore implements StateStore {
  private readonly db: Firestore;
  private readonly prefix: string;

  constructor(opts: { projectId?: string; collectionPrefix?: string }) {
    this.db = new Firestore({
      projectId: opts.projectId,
      ignoreUndefinedProperties: true,
    });
    this.prefix = opts.collectionPrefix ?? "inbox_sentinel";
  }

  private col(name: string) {
    return this.db.collection(`${this.prefix}_${name}`);
  }

  async getHistoryId(): Promise<string | null> {
    const doc = await this.col("meta").doc("gmail_sync").get();
    const val = doc.data()?.historyId;
    return typeof val === "string" ? val : null;
  }

  async setHistoryId(historyId: string): Promise<void> {
    const ref = this.col("meta").doc("gmail_sync");
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.data()?.historyId;
      // Only move historyId forward monotonically
      if (typeof current === "string" && BigInt(current) >= BigInt(historyId)) {
        return;
      }
      tx.set(
        ref,
        { historyId, updatedAt: new Date().toISOString() },
        { merge: true },
      );
    });
  }

  async tryClaimMessage(messageId: string): Promise<boolean> {
    try {
      await this.col("claims").doc(messageId).create({
        claimedAt: new Date().toISOString(),
      });
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: number | string })?.code;
      // gRPC ALREADY_EXISTS = 6
      if (code === 6 || code === "ALREADY_EXISTS") {
        return false;
      }
      throw err;
    }
  }

  async releaseClaim(messageId: string): Promise<void> {
    await this.col("claims").doc(messageId).delete();
  }

  async saveDecision(decision: TriageDecision): Promise<void> {
    await this.col("decisions").doc(decision.messageId).set(decision);
  }

  async getDecision(messageId: string): Promise<TriageDecision | null> {
    const snap = await this.col("decisions").doc(messageId).get();
    return snap.exists ? (snap.data() as TriageDecision) : null;
  }

  async listDecisions(limit = 50): Promise<TriageDecision[]> {
    const snap = await this.col("decisions")
      .orderBy("decidedAt", "desc")
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as TriageDecision);
  }

  async saveFeedback(record: FeedbackRecord): Promise<void> {
    await this.col("feedback").doc(record.id).set(record);
  }

  async listFeedback(opts?: {
    limit?: number;
    onlyUnexported?: boolean;
  }): Promise<FeedbackRecord[]> {
    const limit = opts?.limit ?? 100;
    // Use single-field orderBy so Firestore never requires a manual composite index
    const fetchLimit = opts?.onlyUnexported ? Math.min(limit * 3, 500) : limit;
    const snap = await this.col("feedback")
      .orderBy("capturedAt", "desc")
      .limit(fetchLimit)
      .get();
    const docs = snap.docs.map((d) => d.data() as FeedbackRecord);
    if (opts?.onlyUnexported) {
      return docs.filter((d) => !d.exported).slice(0, limit);
    }
    return docs.slice(0, limit);
  }

  async markFeedbackExported(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const batch = this.db.batch();
    for (const id of ids) {
      batch.set(this.col("feedback").doc(id), { exported: true }, { merge: true });
    }
    await batch.commit();
  }

  async saveWatchMeta(meta: WatchMeta): Promise<void> {
    await this.col("meta").doc("gmail_watch").set(meta);
  }

  async getWatchMeta(): Promise<WatchMeta | null> {
    const snap = await this.col("meta").doc("gmail_watch").get();
    return snap.exists ? (snap.data() as WatchMeta) : null;
  }

  async getLivePolicyJson(): Promise<Record<string, unknown> | null> {
    const snap = await this.col("meta").doc("live_policy").get();
    return snap.exists ? (snap.data() as Record<string, unknown>) : null;
  }

  async saveLivePolicyJson(policy: Record<string, unknown>): Promise<void> {
    await this.col("meta").doc("live_policy").set({
      ...policy,
      updatedAt: new Date().toISOString(),
    });
  }

  async getLiveRuntime(): Promise<LiveRuntimeOverride | null> {
    const snap = await this.col("meta").doc("live_runtime").get();
    return snap.exists ? (snap.data() as LiveRuntimeOverride) : null;
  }

  async saveLiveRuntime(runtime: LiveRuntimeOverride): Promise<void> {
    await this.col("meta").doc("live_runtime").set(
      { ...runtime, updatedAt: new Date().toISOString() },
      { merge: true },
    );
  }
}

/**
 * In-memory implementation for unit tests and local development without Firestore.
 */
export class MemoryStateStore implements StateStore {
  private historyId: string | null = null;
  private readonly claims = new Set<string>();
  private readonly decisions = new Map<string, TriageDecision>();
  private readonly feedback = new Map<string, FeedbackRecord>();
  private watchMeta: WatchMeta | null = null;
  private livePolicy: Record<string, unknown> | null = null;
  private liveRuntime: LiveRuntimeOverride | null = null;

  async getHistoryId(): Promise<string | null> {
    return this.historyId;
  }

  async setHistoryId(historyId: string): Promise<void> {
    if (this.historyId && BigInt(this.historyId) >= BigInt(historyId)) {
      return;
    }
    this.historyId = historyId;
  }

  async tryClaimMessage(messageId: string): Promise<boolean> {
    if (this.claims.has(messageId)) return false;
    this.claims.add(messageId);
    return true;
  }

  async releaseClaim(messageId: string): Promise<void> {
    this.claims.delete(messageId);
  }

  async saveDecision(decision: TriageDecision): Promise<void> {
    this.decisions.set(decision.messageId, decision);
  }

  async getDecision(messageId: string): Promise<TriageDecision | null> {
    return this.decisions.get(messageId) ?? null;
  }

  async listDecisions(limit = 50): Promise<TriageDecision[]> {
    return [...this.decisions.values()]
      .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
      .slice(0, limit);
  }

  async saveFeedback(record: FeedbackRecord): Promise<void> {
    this.feedback.set(record.id, record);
  }

  async listFeedback(opts?: {
    limit?: number;
    onlyUnexported?: boolean;
  }): Promise<FeedbackRecord[]> {
    const limit = opts?.limit ?? 100;
    return [...this.feedback.values()]
      .filter((f) => (!opts?.onlyUnexported ? true : !f.exported))
      .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
      .slice(0, limit);
  }

  async markFeedbackExported(ids: string[]): Promise<void> {
    for (const id of ids) {
      const existing = this.feedback.get(id);
      if (existing) {
        this.feedback.set(id, { ...existing, exported: true });
      }
    }
  }

  async saveWatchMeta(meta: WatchMeta): Promise<void> {
    this.watchMeta = meta;
  }

  async getWatchMeta(): Promise<WatchMeta | null> {
    return this.watchMeta;
  }

  async getLivePolicyJson(): Promise<Record<string, unknown> | null> {
    return this.livePolicy;
  }

  async saveLivePolicyJson(policy: Record<string, unknown>): Promise<void> {
    this.livePolicy = { ...policy, updatedAt: new Date().toISOString() };
  }

  async getLiveRuntime(): Promise<LiveRuntimeOverride | null> {
    return this.liveRuntime;
  }

  async saveLiveRuntime(runtime: LiveRuntimeOverride): Promise<void> {
    this.liveRuntime = { ...(this.liveRuntime ?? {}), ...runtime, updatedAt: new Date().toISOString() };
  }
}
