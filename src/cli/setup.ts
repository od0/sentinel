import "dotenv/config";
import http from "node:http";
import { google } from "googleapis";
import { loadConfig } from "../config.js";
import { GoogleGmailGateway } from "../gmail/client.js";
import { LABEL_NAMES } from "../types.js";

const OAUTH_PORT = 42813;
const REDIRECT_URI = `http://127.0.0.1:${OAUTH_PORT}/oauth2callback`;
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
];

async function runAuth(): Promise<void> {
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      "Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first (create a Desktop or Web OAuth client in your Google Workspace GCP project with Internal consent screen).",
    );
  }

  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, REDIRECT_URI);
  const authUrl = oauth2.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
  });

  console.log("\n=== Gmail OAuth2 Setup (Google Workspace Internal App) ===");
  console.log(`Make sure ${REDIRECT_URI} is allowed (automatic for Desktop OAuth clients).\n`);
  console.log("Open this URL in your browser and authorize your Workspace account:\n");
  console.log(`  ${authUrl}\n`);
  console.log(`Waiting for OAuth callback on ${REDIRECT_URI} ...`);

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT_URI);
      if (url.pathname !== "/oauth2callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const errParam = url.searchParams.get("error");
      if (errParam) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(`OAuth error: ${errParam}`);
        server.close();
        reject(new Error(`OAuth authorization failed: ${errParam}`));
        return;
      }
      const authCode = url.searchParams.get("code");
      if (!authCode) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Missing code parameter");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h2>Authorization successful!</h2><p>You can close this tab and return to your terminal.</p>");
      server.close();
      resolve(authCode);
    });

    server.listen(OAUTH_PORT, "127.0.0.1");
  });

  const { tokens } = await oauth2.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      "Google did not return a refresh_token. Revoke previous access at https://myaccount.google.com/permissions and re-run `npm run auth`.",
    );
  }

  console.log("\nSuccess! Add this line to your .env (and GCP Secret Manager):\n");
  console.log(`GMAIL_REFRESH_TOKEN=${tokens.refresh_token}\n`);
}

function buildGateway() {
  const cfg = loadConfig();
  if (!cfg.gmail.clientId || !cfg.gmail.clientSecret || !cfg.gmail.refreshToken) {
    throw new Error(
      "Missing GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, or GMAIL_REFRESH_TOKEN. Run `npm run auth` first.",
    );
  }
  return {
    cfg,
    gmail: new GoogleGmailGateway({
      clientId: cfg.gmail.clientId,
      clientSecret: cfg.gmail.clientSecret,
      refreshToken: cfg.gmail.refreshToken,
    }),
  };
}

async function runLabels(): Promise<void> {
  const { gmail } = buildGateway();
  const profile = await gmail.getProfile();
  console.log(`Connected to Gmail mailbox: ${profile.emailAddress}`);
  const labels = await gmail.ensureLabels();
  console.log("\nProvisioned Gmail labels:");
  for (const [key, id] of Object.entries(labels)) {
    const name = LABEL_NAMES[key as keyof typeof LABEL_NAMES];
    console.log(`  ${name.padEnd(28)} -> ${id}`);
  }
}

async function runFilter(): Promise<void> {
  const { gmail } = buildGateway();
  const labels = await gmail.ensureLabels();
  const res = await gmail.createQuarantineFilter(labels.PENDING);
  if (res.alreadyExisted) {
    console.log(`Quarantine filter already exists (id=${res.filterId}).`);
  } else {
    console.log(
      `Created Gmail quarantine filter (id=${res.filterId}): incoming external mail now skips Inbox into ${LABEL_NAMES.PENDING} at 0ms.`,
    );
  }
}

async function runWatch(): Promise<void> {
  const { cfg, gmail } = buildGateway();
  if (!cfg.gmail.pubsubTopic) {
    throw new Error("Set GMAIL_PUBSUB_TOPIC in .env before running setup:watch.");
  }
  const watch = await gmail.startWatch(cfg.gmail.pubsubTopic);
  console.log(
    `Started Gmail Pub/Sub watch on ${cfg.gmail.pubsubTopic}\n` +
      `  historyId:  ${watch.historyId}\n` +
      `  expiresAt:  ${new Date(watch.expirationMs).toISOString()} (renewed daily by Cloud Scheduler)`,
  );
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? "help";
  switch (cmd) {
    case "auth":
      await runAuth();
      break;
    case "labels":
      await runLabels();
      break;
    case "filter":
      await runFilter();
      break;
    case "watch":
      await runWatch();
      break;
    case "all": {
      const cfg = loadConfig();
      await runLabels();
      if (cfg.triageMode === "quarantine") {
        await runFilter();
      } else {
        console.log("Skipping quarantine filter creation because TRIAGE_MODE=post_inbox.");
      }
      await runWatch();
      break;
    }
    default:
      console.log("Usage: tsx src/cli/setup.ts <auth|labels|filter|watch|all>");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Setup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
