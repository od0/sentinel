import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { loadEvalDataset, runEvalSuite } from "../src/evals/runner.js";
import type { MailProcessor } from "../src/gmail/processor.js";
import { MockClassifier } from "../src/llm/providers.js";
import { createApp } from "../src/server.js";
import { MemoryStateStore } from "../src/state/store.js";
import { loadCriteriaFile } from "../src/triage/criteria.js";

describe("HTTP server routes & auth", () => {
  const store = new MemoryStateStore();
  const processor = {
    processPubSubNotification: vi.fn(async () => ({
      processed: 1,
      important: 1,
      filtered: 0,
      feedbackCaptured: 0,
      skipped: 0,
      errors: 0,
    })),
    runWatchdog: vi.fn(async () => ({
      pendingFound: 0,
      triaged: 0,
      failedOpen: 0,
      feedbackRecovered: 0,
    })),
    renewWatch: vi.fn(async () => ({
      historyId: "1234",
      expirationMs: Date.now() + 86_400_000,
    })),
    relabelMessage: vi.fn(async (messageId: string, bucketId: string) => ({
      messageId,
      bucketId,
      bucketName: bucketId === "secondary" ? "Secondary" : "Primary",
      targetGmailLabel: bucketId === "secondary" ? "Sentinel/Secondary" : "INBOX",
      keepInInbox: bucketId === "primary",
      markRead: false,
    })),
  } as unknown as MailProcessor;

  const config = loadConfig({
    TRIAGE_MODE: "quarantine",
    LLM_PROVIDER: "gemini",
    LLM_MODEL: "gemini-helium",
    GMAIL_USER_EMAIL: "you@yourdomain.com",
    AUTH_VERIFY_OIDC: "false",
    ADMIN_TOKEN: "super-secret-admin",
    PUBSUB_VERIFICATION_TOKEN: "pubsub-secret",
  });

  const app = createApp({
    config,
    processor,
    store,
    criteriaMeta: { version: "2026-12-18.1", hash: "abc123", minFilterConfidence: 0.78 },
  });

  it("serves /health", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.model).toBe("gemini-helium");
    expect(body.mode).toBe("quarantine");
  });

  it("validates Pub/Sub token and dispatches Gmail webhook payload", async () => {
    const gmailData = Buffer.from(
      JSON.stringify({ emailAddress: "you@yourdomain.com", historyId: "55555" }),
    ).toString("base64");

    // Unauthorized without token
    const unauth = await app.request("/webhook/gmail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: { data: gmailData } }),
    });
    expect(unauth.status).toBe(401);

    // Authorized with token
    const ok = await app.request("/webhook/gmail?token=pubsub-secret", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: { data: gmailData } }),
    });
    expect(ok.status).toBe(200);
    expect(processor.processPubSubNotification).toHaveBeenCalledWith("55555");
  });

  it("protects /admin/feedback and marks acknowledged records exported", async () => {
    await store.saveFeedback({
      id: "fb-1",
      messageId: "m-1",
      threadId: "t-1",
      capturedAt: new Date().toISOString(),
      expectedVerdict: "important",
      exported: false,
      email: { fromRaw: "a@b.com", subject: "Hi", bodyText: "Hello" },
    });

    const denied = await app.request("/admin/feedback");
    expect(denied.status).toBe(401);

    const listRes = await app.request("/admin/feedback?unexported=true", {
      headers: { Authorization: "Bearer super-secret-admin" },
    });
    expect(listRes.status).toBe(200);
    const data = (await listRes.json()) as { count: number };
    expect(data.count).toBe(1);

    const ackRes = await app.request("/admin/feedback/ack", {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ids: ["fb-1"] }),
    });
    expect(ackRes.status).toBe(200);

    const afterAck = await store.listFeedback({ onlyUnexported: true });
    expect(afterAck).toHaveLength(0);
  });

  it("protects /admin/relabel and dispatches Gmail label updates", async () => {
    const denied = await app.request("/admin/relabel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "m-123", bucketId: "secondary" }),
    });
    expect(denied.status).toBe(401);

    const ok = await app.request("/admin/relabel", {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret-admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messageId: "m-123", bucketId: "secondary" }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      messageId: "m-123",
      bucketId: "secondary",
      targetGmailLabel: "Sentinel/Secondary",
    });
    expect(processor.relabelMessage).toHaveBeenCalledWith("m-123", "secondary");
  });

  it("allows CORS preflight from clax.dev artifact subdomains and blocks unknown origins", async () => {
    const allowedPreflight = await app.request("/admin/status", {
      method: "OPTIONS",
      headers: { Origin: "https://abcd1234.clax.dev" },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe(
      "https://abcd1234.clax.dev",
    );
    expect(allowedPreflight.headers.get("access-control-allow-headers")).toContain("Authorization");

    const blockedPreflight = await app.request("/admin/status", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    });
    expect(blockedPreflight.status).toBe(204);
    expect(blockedPreflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("Eval harness & starter dataset", () => {
  it("loads all 24 golden cases and computes accurate metrics with MockClassifier", async () => {
    const cases = loadEvalDataset(["evals/dataset.jsonl"]);
    expect(cases.length).toBe(24);

    const criteria = loadCriteriaFile("config/criteria.yaml");
    const result = await runEvalSuite({
      label: "mock-smoke",
      cases,
      criteria,
      classifier: new MockClassifier(),
    });

    expect(result.metrics.total).toBe(24);
    expect(result.metrics.deterministicHits).toBeGreaterThanOrEqual(2);
    expect(result.metrics.importantRecall).toBe(1);
    expect(result.metrics.falseNegativeRate).toBe(0);
    expect(result.metrics.spamCatchRate).toBeGreaterThanOrEqual(0.75);
  });
});
