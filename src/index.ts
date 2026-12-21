import "dotenv/config";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { GoogleGmailGateway } from "./gmail/client.js";
import { MailProcessor } from "./gmail/processor.js";
import { createLlmClassifier } from "./llm/providers.js";
import { logger } from "./logger.js";
import { MultiChannelNotifier } from "./notify/notifier.js";
import { createApp } from "./server.js";
import { FirestoreStateStore, MemoryStateStore } from "./state/store.js";
import { loadCriteriaFile, parseCriteriaObject } from "./triage/criteria.js";
import { TriageEngine } from "./triage/engine.js";

async function main(): Promise<void> {
  const config = loadConfig();
  let criteria = loadCriteriaFile(config.criteriaPath);

  const store =
    config.state.backend === "memory"
      ? new MemoryStateStore()
      : new FirestoreStateStore({
          projectId: config.state.gcpProjectId,
          collectionPrefix: config.state.collectionPrefix,
        });

  // Load any live policy/runtime overrides edited via the Clax dashboard
  let activeMode = config.triageMode;
  let activeModel = config.llm.model;
  let activeThinking = config.llm.geminiThinkingLevel;
  let activeMinConf = config.minFilterConfidenceOverride;
  let activeMarkRead = config.markFilteredAsRead;
  let activeWatchdogSec = config.watchdogTimeoutSeconds;

  try {
    const [livePolicy, liveRuntime] = await Promise.all([
      store.getLivePolicyJson(),
      store.getLiveRuntime(),
    ]);
    if (livePolicy) {
      criteria = parseCriteriaObject(livePolicy, "<firestore>");
    }
    if (liveRuntime) {
      if (liveRuntime.triageMode) activeMode = liveRuntime.triageMode;
      if (liveRuntime.llmModel) activeModel = liveRuntime.llmModel;
      if (liveRuntime.geminiThinkingLevel) activeThinking = liveRuntime.geminiThinkingLevel;
      if (typeof liveRuntime.minFilterConfidence === "number") {
        activeMinConf = liveRuntime.minFilterConfidence;
      }
      if (typeof liveRuntime.markFilteredAsRead === "boolean") {
        activeMarkRead = liveRuntime.markFilteredAsRead;
      }
      if (typeof liveRuntime.watchdogTimeoutSeconds === "number") {
        activeWatchdogSec = liveRuntime.watchdogTimeoutSeconds;
      }
    }
  } catch (err) {
    logger.warn("Could not load live Firestore overrides at startup; using defaults", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const classifier = createLlmClassifier({
    provider: config.llm.provider,
    model: activeModel,
    thinkingLevel: activeThinking,
    geminiApiKey: config.llm.geminiApiKey,
    anthropicApiKey: config.llm.anthropicApiKey,
    openaiApiKey: config.llm.openaiApiKey,
  });

  const engine = new TriageEngine({
    criteria,
    classifier,
    mode: activeMode,
    minFilterConfidenceOverride: activeMinConf,
  });

  const gmail = new GoogleGmailGateway({
    userEmail: config.gmail.userEmail,
    dwdServiceAccountEmail: config.gmail.dwdServiceAccountEmail,
    serviceAccountJson: config.gmail.serviceAccountJson,
    clientId: config.gmail.clientId,
    clientSecret: config.gmail.clientSecret,
    refreshToken: config.gmail.refreshToken,
  });

  const notifier = new MultiChannelNotifier(config.notify);

  const processor = new MailProcessor({
    gmail,
    engine,
    store,
    notifier,
    mode: activeMode,
    markFilteredAsRead: activeMarkRead,
    watchdogTimeoutSeconds: activeWatchdogSec,
    pubsubTopic: config.gmail.pubsubTopic,
  });

  const app = createApp({
    config,
    processor,
    store,
    gmail,
    engine,
    criteriaMeta: engine.getCriteriaMeta(),
  });

  serve({ fetch: app.fetch, port: config.port }, (info) => {
    logger.info("Inbox Sentinel server listening", {
      port: info.port,
      mode: activeMode,
      provider: config.llm.provider,
      model: activeModel,
      thinkingLevel: activeThinking,
      gmailAuthMode: config.gmail.dwdServiceAccountEmail
        ? "keyless_dwd"
        : config.gmail.serviceAccountJson
          ? "service_account_dwd"
          : "oauth2",
      stateBackend: config.state.backend,
      criteriaVersion: criteria.config.version,
      criteriaHash: criteria.hash,
      pushNotificationsEnabled: notifier.hasChannels(),
    });
  });
}

main().catch((err) => {
  logger.error("Fatal startup error", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
