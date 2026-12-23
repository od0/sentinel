import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { runEvalSuite } from "./evals/runner.js";
import type { GmailGateway } from "./gmail/client.js";
import type { MailProcessor } from "./gmail/processor.js";
import { createLlmClassifier } from "./llm/providers.js";
import { logger } from "./logger.js";
import type { LiveRuntimeOverride, StateStore } from "./state/store.js";
import { parseCriteriaObject } from "./triage/criteria.js";
import type { TriageEngine } from "./triage/engine.js";
import type { EvalCase } from "./types.js";

const PubSubEnvelopeSchema = z.object({
  message: z.object({
    data: z.string(),
    messageId: z.string().optional(),
    publishTime: z.string().optional(),
  }),
  subscription: z.string().optional(),
});

const GmailPushPayloadSchema = z.object({
  emailAddress: z.string(),
  historyId: z.union([z.string(), z.number()]).transform((v) => String(v)),
});

const RuntimeUpdateSchema = z.object({
  triageMode: z.enum(["quarantine", "post_inbox"]).optional(),
  llmModel: z.string().min(1).optional(),
  geminiThinkingLevel: z.enum(["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"]).optional(),
  minFilterConfidence: z.number().min(0.5).max(0.99).optional(),
  markFilteredAsRead: z.boolean().optional(),
  watchdogTimeoutSeconds: z.number().min(30).max(900).optional(),
});

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isOriginAllowed(origin: string, patterns: string[]): boolean {
  if (!origin) return false;
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p === "*" || p === origin) return true;
    if (p.includes("*")) {
      const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+");
      if (new RegExp(`^${escaped}$`, "i").test(origin)) return true;
    }
  }
  return false;
}

export interface ServerDeps {
  config: AppConfig;
  processor: MailProcessor;
  store: StateStore;
  criteriaMeta: { version: string; hash: string; minFilterConfidence: number };
  gmail?: GmailGateway;
  engine?: TriageEngine;
  oidcClient?: OAuth2Client;
}

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();
  const oidcClient = deps.oidcClient ?? new OAuth2Client();

  // CORS for Clax dashboard (clax.dev & localhost) on /health and /admin/*
  const corsPatterns = deps.config.auth.corsAllowedOrigins ?? [];
  app.use("/admin/*", async (c, next) => {
    const origin = c.req.header("origin") ?? "";
    const allowed = isOriginAllowed(origin, corsPatterns);
    if (c.req.method === "OPTIONS") {
      if (allowed) {
        c.header("Access-Control-Allow-Origin", origin);
        c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
        c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Admin-Token");
        c.header("Access-Control-Max-Age", "86400");
        c.header("Vary", "Origin");
      }
      return c.body(null, 204);
    }
    await next();
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
  });
  app.use("/health", async (c, next) => {
    const origin = c.req.header("origin") ?? "";
    const allowed = isOriginAllowed(origin, corsPatterns);
    await next();
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
  });

  async function verifyPushAuth(c: Context): Promise<boolean> {
    const { verifyOidc, webhookAudience, pubsubVerificationToken } = deps.config.auth;

    if (pubsubVerificationToken) {
      const provided =
        c.req.query("token") ?? c.req.header("x-pubsub-token") ?? "";
      if (!timingSafeEquals(provided, pubsubVerificationToken)) {
        return false;
      }
    }

    if (!verifyOidc) {
      return true;
    }

    const authHeader = c.req.header("authorization") ?? "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) {
      return false;
    }

    try {
      const ticket = await oidcClient.verifyIdToken({
        idToken: match[1],
        audience: webhookAudience,
      });
      const expectedEmail = deps.config.auth.webhookInvokerEmail?.trim().toLowerCase();
      if (expectedEmail) {
        const payload = ticket.getPayload();
        const actualEmail = payload?.email?.toLowerCase();
        if (!payload?.email_verified || actualEmail !== expectedEmail) {
          logger.warn("OIDC token email mismatch", {
            path: c.req.path,
            actualEmail,
            expectedEmail,
          });
          return false;
        }
      }
      return true;
    } catch (err) {
      logger.warn("OIDC token verification failed", {
        path: c.req.path,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  function verifyAdminAuth(c: Context): boolean {
    const expected = deps.config.auth.adminToken;
    if (!expected) return false;
    const authHeader = c.req.header("authorization") ?? "";
    const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1] ?? "";
    const headerToken = c.req.header("x-admin-token") ?? bearer;
    return timingSafeEquals(headerToken, expected);
  }

  app.get("/health", (c) => {
    const meta = deps.engine?.getCriteriaMeta() ?? deps.criteriaMeta;
    const clf = deps.engine?.getClassifier();
    return c.json({
      status: "ok",
      mode: deps.config.triageMode,
      provider: clf?.provider ?? deps.config.llm.provider,
      model: clf?.model ?? deps.config.llm.model,
      criteria: meta,
      buckets: deps.engine?.getCriteria().buckets ?? [],
    });
  });

  app.post("/webhook/gmail", async (c) => {
    if (!(await verifyPushAuth(c))) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    const envelope = PubSubEnvelopeSchema.safeParse(body);
    if (!envelope.success) {
      logger.warn("Malformed Pub/Sub envelope", { issues: envelope.error.issues });
      return c.json({ ok: false, error: "malformed_envelope" }, 200);
    }

    let payloadJson: unknown;
    try {
      const decoded = Buffer.from(envelope.data.message.data, "base64").toString("utf8");
      payloadJson = JSON.parse(decoded);
    } catch {
      logger.warn("Malformed base64 Gmail payload in Pub/Sub message");
      return c.json({ ok: false, error: "malformed_payload" }, 200);
    }

    const payload = GmailPushPayloadSchema.safeParse(payloadJson);
    if (!payload.success) {
      logger.warn("Unexpected Gmail payload schema", { issues: payload.error.issues });
      return c.json({ ok: false, error: "invalid_gmail_payload" }, 200);
    }

    if (
      deps.config.gmail.userEmail &&
      payload.data.emailAddress.toLowerCase() !==
        deps.config.gmail.userEmail.toLowerCase()
    ) {
      logger.warn("Ignoring notification for different emailAddress", {
        received: payload.data.emailAddress,
        expected: deps.config.gmail.userEmail,
      });
      return c.json({ ok: true, ignored: true }, 200);
    }

    try {
      const summary = await deps.processor.processPubSubNotification(
        payload.data.historyId,
      );
      return c.json({ ok: true, summary }, 200);
    } catch (err) {
      logger.error("Error processing Gmail webhook", {
        historyId: payload.data.historyId,
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ ok: false, error: "internal_error" }, 500);
    }
  });

  app.post("/cron/watchdog", async (c) => {
    if (!(await verifyPushAuth(c))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    try {
      const summary = await deps.processor.runWatchdog();
      return c.json({ ok: true, summary }, 200);
    } catch (err) {
      logger.error("Watchdog cron failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ ok: false, error: "watchdog_failed" }, 500);
    }
  });

  app.post("/cron/renew-watch", async (c) => {
    if (!(await verifyPushAuth(c))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    try {
      const watch = await deps.processor.renewWatch();
      return c.json({ ok: true, watch }, 200);
    } catch (err) {
      logger.error("Watch renewal cron failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ ok: false, error: "renew_watch_failed" }, 500);
    }
  });

  // =========================================================================
  // ADMIN CONTROL PLANE (called directly by the Clax Sense dashboard via net)
  // =========================================================================

  app.get("/admin/status", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let gmailConnected = false;
    let gmailEmail = deps.config.gmail.userEmail;
    let gmailError: string | null = null;

    if (deps.gmail) {
      try {
        const profile = await deps.gmail.getProfile();
        gmailConnected = true;
        gmailEmail = profile.emailAddress || gmailEmail;
      } catch (err) {
        gmailError = err instanceof Error ? err.message : String(err);
      }
    }

    const watch = await deps.store.getWatchMeta();
    const liveRuntime = await deps.store.getLiveRuntime();
    const meta = deps.engine?.getCriteriaMeta() ?? deps.criteriaMeta;
    const clf = deps.engine?.getClassifier();

    return c.json({
      ok: true,
      gcp: {
        projectId: deps.config.state.gcpProjectId ?? "",
      },
      gmail: {
        connected: gmailConnected,
        email: gmailEmail,
        error: gmailError,
        authMode: deps.config.gmail.dwdServiceAccountEmail
          ? "keyless_dwd"
          : deps.config.gmail.serviceAccountJson
            ? "service_account_dwd"
            : "oauth2",
      },
      watch: watch
        ? {
            historyId: watch.historyId,
            expiresAt: new Date(watch.expirationMs).toISOString(),
          }
        : null,
      runtime: {
        triageMode: liveRuntime?.triageMode ?? deps.config.triageMode,
        llmProvider: clf?.provider ?? deps.config.llm.provider,
        llmModel: liveRuntime?.llmModel ?? clf?.model ?? deps.config.llm.model,
        geminiThinkingLevel:
          liveRuntime?.geminiThinkingLevel ?? deps.config.llm.geminiThinkingLevel,
        minFilterConfidence: meta.minFilterConfidence,
        markFilteredAsRead:
          liveRuntime?.markFilteredAsRead ?? deps.config.markFilteredAsRead,
        watchdogTimeoutSeconds:
          liveRuntime?.watchdogTimeoutSeconds ?? deps.config.watchdogTimeoutSeconds,
      },
      criteria: meta,
      buckets: deps.engine?.getCriteria().buckets ?? [],
    });
  });

  app.post("/admin/setup/gmail", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.gmail) {
      return c.json({ error: "gmail_unavailable" }, 500);
    }

    try {
      const profile = await deps.gmail.getProfile();
      const labels = await deps.gmail.ensureLabels();
      const bucketLabels = deps.engine
        ? await deps.gmail.ensureBucketLabels(deps.engine.getCriteria().buckets)
        : new Map<string, string>();
      const liveRuntime = await deps.store.getLiveRuntime();
      const mode = liveRuntime?.triageMode ?? deps.config.triageMode;

      let filterResult: { filterId: string; alreadyExisted: boolean } | null = null;
      if (mode === "quarantine") {
        filterResult = await deps.gmail.createQuarantineFilter();
      }

      let watch: { historyId: string; expiresAt: string } | null = null;
      let watchNote: string | null = null;
      try {
        const w = await deps.processor.renewWatch();
        watch = {
          historyId: w.historyId,
          expiresAt: new Date(w.expirationMs).toISOString(),
        };
      } catch (err) {
        watchNote =
          "Cloud Scheduler 1-minute polling active (Gmail Pub/Sub push skipped: " +
          (err instanceof Error ? err.message : String(err)).slice(0, 140) +
          ")";
      }

      return c.json({
        ok: true,
        email: profile.emailAddress,
        labelsProvisioned: Object.keys(labels).length,
        bucketLabelsProvisioned: [...bucketLabels.keys()],
        filter: filterResult,
        watch,
        watchNote,
      });
    } catch (err) {
      logger.error("Admin Gmail setup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/admin/cleanup/legacy-labels", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.gmail?.cleanupLegacyLabelsAndMigrate) {
      return c.json({ ok: false, error: "cleanup_unavailable" }, 500);
    }
    try {
      const result = await deps.gmail.cleanupLegacyLabelsAndMigrate();
      return c.json({ ok: true, ...result });
    } catch (err) {
      logger.error("Legacy label cleanup failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/admin/inbox/list", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.gmail) {
      return c.json({ error: "gmail_unavailable" }, 500);
    }
    let body: { limit?: number; query?: string } = {};
    try {
      body = (await c.req.json()) as { limit?: number; query?: string };
    } catch {
      // defaults
    }
    const limit = Math.min(30, Math.max(1, Number(body.limit ?? 20)));
    const query = body.query?.trim() || "in:inbox -from:me";
    try {
      const ids = await deps.gmail.listMessageIds(query, limit);
      return c.json({ ok: true, count: ids.length, ids });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/admin/replay", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.gmail || !deps.engine) {
      return c.json({ error: "replay_unavailable" }, 500);
    }

    let body: { limit?: number; query?: string; messageIds?: string[] } = {};
    try {
      body = (await c.req.json()) as { limit?: number; query?: string; messageIds?: string[] };
    } catch {
      // default options
    }

    const limit = Math.min(30, Math.max(1, Number(body.limit ?? 15)));
    const query = body.query?.trim() || "in:inbox -from:me";

    try {
      const ids =
        Array.isArray(body.messageIds) && body.messageIds.length > 0
          ? body.messageIds.slice(0, 10)
          : await deps.gmail.listMessageIds(query, limit);

      const concurrency = 5;
      const results: Array<{
        email: {
          id: string;
          threadId: string;
          fromRaw: string;
          fromName: string;
          fromEmail: string;
          subject: string;
          snippet: string;
          bodyText: string;
          headers: Record<string, string | undefined>;
          hasCalendarInvite: boolean;
          userParticipatedInThread: boolean;
        };
        decision: Awaited<ReturnType<TriageEngine["triage"]>>;
      }> = new Array(ids.length);

      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < ids.length) {
          const idx = cursor++;
          const id = ids[idx]!;
          const email = await deps.gmail!.getMessage(id);
          const decision = await deps.engine!.triage(email);
          results[idx] = {
            email: {
              id: email.id,
              threadId: email.threadId,
              fromRaw: email.fromRaw,
              fromName: email.fromName,
              fromEmail: email.fromEmail,
              subject: email.subject,
              snippet: email.snippet,
              bodyText: email.bodyText.slice(0, 1200),
              headers: email.headers,
              hasCalendarInvite: email.hasCalendarInvite,
              userParticipatedInThread: email.userParticipatedInThread,
            },
            decision,
          };
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, ids.length)) }, () => worker()),
      );

      return c.json({ ok: true, count: results.length, results });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/admin/classify", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.engine) {
      return c.json({ error: "engine_unavailable" }, 500);
    }
    try {
      const body = (await c.req.json()) as {
        fromRaw?: string;
        fromName?: string;
        fromEmail?: string;
        subject?: string;
        bodyText?: string;
        headers?: Record<string, string | undefined>;
        hasCalendarInvite?: boolean;
        userParticipatedInThread?: boolean;
      };
      const fromRaw = (body.fromRaw || body.fromEmail || "").trim();
      const emailMatch = fromRaw.match(/<([^>]+)>/);
      const fromEmail = (body.fromEmail || emailMatch?.[1] || fromRaw).trim().toLowerCase();
      const fromDomain = fromEmail.includes("@") ? fromEmail.split("@")[1] ?? "" : "";
      const fromName =
        body.fromName ||
        (emailMatch ? fromRaw.slice(0, emailMatch.index).replace(/^["'\s]+|["'\s]+$/g, "") : "");
      const bodyText = String(body.bodyText ?? "");
      const parsed = {
        id: `live-test-${Date.now()}`,
        threadId: `live-test-thread-${Date.now()}`,
        internalDateMs: Date.now(),
        labelIds: [],
        fromRaw,
        fromName,
        fromEmail,
        fromDomain,
        to: [deps.config.gmail.userEmail || "you@example.com"],
        cc: [],
        subject: String(body.subject ?? "(no subject)"),
        snippet: bodyText.slice(0, 180),
        bodyText,
        headers: body.headers ?? {},
        hasCalendarInvite: Boolean(body.hasCalendarInvite),
        userParticipatedInThread: Boolean(body.userParticipatedInThread),
        threadMessageCount: body.userParticipatedInThread ? 2 : 1,
      };
      const decision = await deps.engine.triage(parsed);
      return c.json({ ok: true, decision });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/admin/eval", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.engine) {
      return c.json({ error: "engine_unavailable" }, 500);
    }

    try {
      const body = (await c.req.json()) as { cases?: EvalCase[] };
      const cases = body.cases ?? [];
      if (!Array.isArray(cases) || cases.length === 0) {
        return c.json({ ok: false, error: "No eval cases provided" }, 400);
      }

      const clf = deps.engine.getClassifier();
      const result = await runEvalSuite({
        label: `${clf.provider}:${clf.model}`,
        cases: cases.slice(0, 40),
        criteria: deps.engine.getCriteria(),
        classifier: clf,
        minFilterConfidenceOverride: deps.engine.getCriteriaMeta().minFilterConfidence,
        concurrency: 4,
      });
      return c.json({ ok: true, result });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.put("/admin/policy", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.engine) {
      return c.json({ error: "engine_unavailable" }, 500);
    }
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      const loaded = parseCriteriaObject(raw, "<admin-api>");
      await deps.store.saveLivePolicyJson(loaded.config as unknown as Record<string, unknown>);
      deps.engine.updateCriteria(loaded);
      let gmailLabelsSynced = false;
      if (deps.gmail) {
        try {
          await deps.gmail.ensureBucketLabels(loaded.buckets);
          gmailLabelsSynced = true;
        } catch (err) {
          logger.warn("Could not immediately sync custom Gmail labels during policy update", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return c.json({
        ok: true,
        criteria: deps.engine.getCriteriaMeta(),
        buckets: loaded.buckets.length,
        gmailLabelsSynced,
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.put("/admin/runtime", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!deps.engine) {
      return c.json({ error: "engine_unavailable" }, 500);
    }
    const parsed = RuntimeUpdateSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: "invalid_runtime", issues: parsed.error.issues }, 400);
    }

    const update: LiveRuntimeOverride = parsed.data;
    await deps.store.saveLiveRuntime(update);

    let nextClassifier = undefined;
    if (update.llmModel || update.geminiThinkingLevel) {
      const current = await deps.store.getLiveRuntime();
      nextClassifier = createLlmClassifier({
        provider: deps.config.llm.provider,
        model: current?.llmModel ?? deps.config.llm.model,
        thinkingLevel: current?.geminiThinkingLevel ?? deps.config.llm.geminiThinkingLevel,
        geminiApiKey: deps.config.llm.geminiApiKey,
        anthropicApiKey: deps.config.llm.anthropicApiKey,
        openaiApiKey: deps.config.llm.openaiApiKey,
      });
    }

    deps.engine.updateRuntime({
      mode: update.triageMode,
      minFilterConfidence: update.minFilterConfidence,
      classifier: nextClassifier,
    });
    deps.processor.updateRuntime({
      mode: update.triageMode,
      markFilteredAsRead: update.markFilteredAsRead,
      watchdogTimeoutSeconds: update.watchdogTimeoutSeconds,
    });

    return c.json({ ok: true, updated: update });
  });

  app.post("/admin/relabel", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const parsed = z
      .object({
        messageId: z.string().min(1),
        bucketId: z.string().min(1),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ ok: false, error: "invalid_body", issues: parsed.error.issues }, 400);
    }
    try {
      const result = await deps.processor.relabelMessage(
        parsed.data.messageId,
        parsed.data.bucketId,
      );
      return c.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.startsWith("Unknown bucketId") ? 400 : 500;
      return c.json({ ok: false, error: msg }, status);
    }
  });

  app.get("/admin/decisions", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50)));
    const decisions = await deps.store.listDecisions(limit);
    return c.json({ count: decisions.length, decisions });
  });

  app.get("/admin/feedback", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 100)));
    const onlyUnexported = c.req.query("unexported") === "true";
    const feedback = await deps.store.listFeedback({ limit, onlyUnexported });
    return c.json({ count: feedback.length, feedback });
  });

  app.post("/admin/feedback/ack", async (c) => {
    if (!verifyAdminAuth(c)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const body = z.object({ ids: z.array(z.string()) }).safeParse(await c.req.json());
    if (!body.success) {
      return c.json({ error: "invalid_body" }, 400);
    }
    await deps.store.markFeedbackExported(body.data.ids);
    return c.json({ ok: true, marked: body.data.ids.length });
  });

  return app;
}
