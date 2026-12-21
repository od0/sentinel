import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { google, type gmail_v1 } from "googleapis";
import { logger } from "../logger.js";
import { parseGmailMessage } from "../triage/email-parser.js";
import {
  LABEL_NAMES,
  type LabelIdMap,
  type ParsedEmail,
  type TriageBucket,
  type TriageLabelKey,
} from "../types.js";

export interface HistoryRecord {
  messagesAdded: Array<{ messageId: string; labelIds: string[] }>;
  labelsAdded: Array<{ messageId: string; addedLabelIds: string[]; labelIds: string[] }>;
}

export interface HistoryListResult {
  records: HistoryRecord[];
  latestHistoryId?: string;
  expired: boolean;
}

export interface WatchResult {
  historyId: string;
  expirationMs: number;
}

export interface GmailGateway {
  ensureLabels(): Promise<LabelIdMap>;
  ensureBucketLabels(buckets: TriageBucket[]): Promise<Map<string, string>>;
  getProfile(): Promise<{ emailAddress: string; historyId: string }>;
  listHistory(startHistoryId: string): Promise<HistoryListResult>;
  getMessage(messageId: string): Promise<ParsedEmail>;
  listMessageIds(query: string, maxResults?: number): Promise<string[]>;
  modifyMessageLabels(
    messageId: string,
    opts: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void>;
  startWatch(topicName: string): Promise<WatchResult>;
  createQuarantineFilter(pendingLabelId: string): Promise<{ filterId: string; alreadyExisted: boolean }>;
}

export interface GoogleGmailConfig {
  userEmail?: string;
  dwdServiceAccountEmail?: string;
  serviceAccountJson?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
}

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
];

function createKeylessDwdAuth(serviceAccountEmail: string, userEmail: string): OAuth2Client {
  const googleAuth = new GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  const oauth2 = new OAuth2Client({ forceRefreshOnFailure: true });
  oauth2.refreshHandler = async () => {
    const adcClient = await googleAuth.getClient();
    const adcTokenRes = await adcClient.getAccessToken();
    const adcToken = typeof adcTokenRes === "string" ? adcTokenRes : adcTokenRes?.token;
    if (!adcToken) {
      throw new Error("Failed to acquire ADC access token for keyless DWD signJwt");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const jwtPayload = JSON.stringify({
      iss: serviceAccountEmail,
      sub: userEmail,
      scope: GMAIL_SCOPES.join(" "),
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600,
    });

    const signRes = await fetch(
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccountEmail)}:signJwt`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${adcToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ payload: jwtPayload }),
      },
    );

    if (!signRes.ok) {
      const txt = await signRes.text();
      throw new Error(`IAM signJwt failed (${signRes.status}): ${txt.slice(0, 300)}`);
    }

    const { signedJwt } = (await signRes.json()) as { signedJwt?: string };
    if (!signedJwt) {
      throw new Error("IAM signJwt returned no signedJwt");
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: signedJwt,
      }).toString(),
    });

    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      throw new Error(`DWD token exchange failed (${tokenRes.status}): ${txt.slice(0, 300)}`);
    }

    const data = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error("DWD token exchange returned no access_token");
    }

    return {
      access_token: data.access_token,
      expiry_date: Date.now() + Math.max(60, (data.expires_in ?? 3600) - 120) * 1000,
    };
  };
  return oauth2;
}

export class GoogleGmailGateway implements GmailGateway {
  private readonly gmail: gmail_v1.Gmail;
  private cachedLabels: LabelIdMap | null = null;
  private readonly cachedCustomLabelIds = new Map<string, string>();

  constructor(cfg: GoogleGmailConfig) {
    if (cfg.dwdServiceAccountEmail) {
      if (!cfg.userEmail) {
        throw new Error("GMAIL_USER_EMAIL is required for Keyless Domain-Wide Delegation");
      }
      const auth = createKeylessDwdAuth(cfg.dwdServiceAccountEmail, cfg.userEmail);
      this.gmail = google.gmail({ version: "v1", auth });
    } else if (cfg.serviceAccountJson) {
      const creds = JSON.parse(cfg.serviceAccountJson) as {
        client_email: string;
        private_key: string;
      };
      if (!cfg.userEmail) {
        throw new Error("GMAIL_USER_EMAIL is required for Service Account Domain-Wide Delegation");
      }
      const auth = new google.auth.JWT({
        email: creds.client_email,
        key: creds.private_key,
        scopes: GMAIL_SCOPES,
        subject: cfg.userEmail,
      });
      this.gmail = google.gmail({ version: "v1", auth });
    } else {
      const auth = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret);
      if (cfg.refreshToken) {
        auth.setCredentials({ refresh_token: cfg.refreshToken });
      }
      this.gmail = google.gmail({ version: "v1", auth });
    }
  }

  async getProfile(): Promise<{ emailAddress: string; historyId: string }> {
    const res = await this.gmail.users.getProfile({ userId: "me" });
    return {
      emailAddress: res.data.emailAddress ?? "",
      historyId: res.data.historyId ?? "0",
    };
  }

  async ensureLabels(): Promise<LabelIdMap> {
    if (this.cachedLabels) return this.cachedLabels;

    const existingRes = await this.gmail.users.labels.list({ userId: "me" });
    const byName = new Map<string, string>();
    for (const lbl of existingRes.data.labels ?? []) {
      if (lbl.name && lbl.id) {
        byName.set(lbl.name, lbl.id);
      }
    }

    // Ensure parent "_triage" container label exists (hidden from sidebar)
    if (!byName.has("_triage")) {
      const created = await this.gmail.users.labels.create({
        userId: "me",
        requestBody: {
          name: "_triage",
          labelListVisibility: "labelHide",
          messageListVisibility: "hide",
        },
      });
      if (created.data.id) {
        byName.set("_triage", created.data.id);
      }
    }

    const result = {} as LabelIdMap;

    for (const [key, name] of Object.entries(LABEL_NAMES) as Array<[TriageLabelKey, string]>) {
      const existingId = byName.get(name);
      if (existingId) {
        result[key] = existingId;
        continue;
      }

      // Feedback labels stay selectable in Gmail/Superhuman UI; internal & filtered labels stay hidden
      const isFeedbackLabel =
        key === "FEEDBACK_IMPORTANT" ||
        key === "FEEDBACK_SECONDARY" ||
        key === "FEEDBACK_FILTERED";
      const created = await this.gmail.users.labels.create({
        userId: "me",
        requestBody: {
          name,
          labelListVisibility: isFeedbackLabel ? "labelShow" : "labelHide",
          messageListVisibility: isFeedbackLabel ? "show" : "hide",
        },
      });

      if (!created.data.id) {
        throw new Error(`Failed to create Gmail label ${name}`);
      }
      result[key] = created.data.id;
      logger.info("Created Gmail label", { name, id: created.data.id });
    }

    this.cachedLabels = result;
    for (const [key, name] of Object.entries(LABEL_NAMES) as Array<[TriageLabelKey, string]>) {
      this.cachedCustomLabelIds.set(name, result[key]);
    }
    return result;
  }

  async ensureBucketLabels(buckets: TriageBucket[]): Promise<Map<string, string>> {
    const needed = buckets
      .map((b) => ({
        name: b.gmailLabel.trim(),
        show: b.sidebarVisibility === "show",
      }))
      .filter((b) => b.name && b.name.toUpperCase() !== "INBOX");

    const allCached = needed.every((b) => this.cachedCustomLabelIds.has(b.name));
    if (allCached) {
      return new Map(this.cachedCustomLabelIds);
    }

    const existingRes = await this.gmail.users.labels.list({ userId: "me" });
    for (const lbl of existingRes.data.labels ?? []) {
      if (lbl.name && lbl.id) {
        this.cachedCustomLabelIds.set(lbl.name, lbl.id);
      }
    }

    // Ensure parent container labels exist first (e.g. "Sentinel" for "Sentinel/Review")
    const parents = new Map<string, boolean>();
    for (const item of needed) {
      const slash = item.name.indexOf("/");
      if (slash > 0) {
        const parentName = item.name.slice(0, slash);
        parents.set(parentName, (parents.get(parentName) ?? false) || item.show);
      }
    }

    for (const [parentName, show] of parents) {
      if (this.cachedCustomLabelIds.has(parentName)) continue;
      const created = await this.gmail.users.labels.create({
        userId: "me",
        requestBody: {
          name: parentName,
          labelListVisibility: show ? "labelShow" : "labelHide",
          messageListVisibility: show ? "show" : "hide",
        },
      });
      if (created.data.id) {
        this.cachedCustomLabelIds.set(parentName, created.data.id);
        logger.info("Created parent Gmail label", { name: parentName, id: created.data.id });
      }
    }

    for (const item of needed) {
      if (this.cachedCustomLabelIds.has(item.name)) continue;
      const created = await this.gmail.users.labels.create({
        userId: "me",
        requestBody: {
          name: item.name,
          labelListVisibility: item.show ? "labelShow" : "labelHide",
          messageListVisibility: item.show ? "show" : "hide",
        },
      });
      if (!created.data.id) {
        throw new Error(`Failed to create Gmail label ${item.name}`);
      }
      this.cachedCustomLabelIds.set(item.name, created.data.id);
      logger.info("Created custom bucket Gmail label", { name: item.name, id: created.data.id });
    }

    return new Map(this.cachedCustomLabelIds);
  }

  async listHistory(startHistoryId: string): Promise<HistoryListResult> {
    const records: HistoryRecord[] = [];
    let pageToken: string | undefined;
    let latestHistoryId: string | undefined;

    try {
      do {
        const res = await this.gmail.users.history.list({
          userId: "me",
          startHistoryId,
          historyTypes: ["messageAdded", "labelAdded"],
          pageToken,
        });

        if (res.data.historyId) {
          latestHistoryId = res.data.historyId;
        }

        for (const h of res.data.history ?? []) {
          const messagesAdded = (h.messagesAdded ?? [])
            .filter((item) => item.message?.id)
            .map((item) => ({
              messageId: item.message!.id!,
              labelIds: item.message!.labelIds ?? [],
            }));

          const labelsAdded = (h.labelsAdded ?? [])
            .filter((item) => item.message?.id)
            .map((item) => ({
              messageId: item.message!.id!,
              addedLabelIds: item.labelIds ?? [],
              labelIds: item.message!.labelIds ?? [],
            }));

          if (messagesAdded.length > 0 || labelsAdded.length > 0) {
            records.push({ messagesAdded, labelsAdded });
          }
        }

        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);

      return { records, latestHistoryId, expired: false };
    } catch (err: unknown) {
      const status = (err as { code?: number; status?: number })?.code ??
        (err as { status?: number })?.status;
      if (status === 404) {
        logger.warn("Gmail historyId expired (404); caller will perform catch-up scan", {
          startHistoryId,
        });
        return { records: [], expired: true };
      }
      throw err;
    }
  }

  async getMessage(messageId: string): Promise<ParsedEmail> {
    const msgRes = await this.gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "full",
    });
    const msg = msgRes.data;

    let userParticipatedInThread = false;
    let threadMessageCount = 1;

    if (msg.threadId) {
      try {
        const threadRes = await this.gmail.users.threads.get({
          userId: "me",
          id: msg.threadId,
          format: "minimal",
        });
        const threadMsgs = threadRes.data.messages ?? [];
        threadMessageCount = Math.max(1, threadMsgs.length);
        // Check if any OTHER message in the thread has the SENT label
        userParticipatedInThread = threadMsgs.some(
          (m) => m.id !== messageId && (m.labelIds ?? []).includes("SENT"),
        );
      } catch (err) {
        logger.debug("Could not fetch thread metadata (continuing without thread context)", {
          messageId,
          threadId: msg.threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return parseGmailMessage(msg, { userParticipatedInThread, threadMessageCount });
  }

  async listMessageIds(query: string, maxResults = 50): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;

    do {
      const remaining = maxResults - ids.length;
      if (remaining <= 0) break;
      const res = await this.gmail.users.messages.list({
        userId: "me",
        q: query,
        maxResults: Math.min(remaining, 100),
        pageToken,
      });
      for (const m of res.data.messages ?? []) {
        if (m.id) ids.push(m.id);
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken && ids.length < maxResults);

    return ids;
  }

  async modifyMessageLabels(
    messageId: string,
    opts: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void> {
    const addLabelIds = opts.addLabelIds?.filter(Boolean) ?? [];
    const removeLabelIds = opts.removeLabelIds?.filter(Boolean) ?? [];
    if (addLabelIds.length === 0 && removeLabelIds.length === 0) return;

    await this.gmail.users.messages.modify({
      userId: "me",
      id: messageId,
      requestBody: {
        addLabelIds: addLabelIds.length > 0 ? addLabelIds : undefined,
        removeLabelIds: removeLabelIds.length > 0 ? removeLabelIds : undefined,
      },
    });
  }

  async startWatch(topicName: string): Promise<WatchResult> {
    // Intentionally omit labelIds filter so both new incoming mail AND user-applied
    // feedback labels trigger reliable Pub/Sub history notifications.
    const res = await this.gmail.users.watch({
      userId: "me",
      requestBody: {
        topicName,
      },
    });
    return {
      historyId: res.data.historyId ?? "0",
      expirationMs: Number(res.data.expiration ?? Date.now() + 7 * 86_400_000),
    };
  }

  /**
   * Creates the native Gmail filter that intercepts all incoming external mail
   * at SMTP delivery time (0ms latency): Skip Inbox + Apply _triage/pending.
   */
  async createQuarantineFilter(
    pendingLabelId: string,
  ): Promise<{ filterId: string; alreadyExisted: boolean }> {
    const existing = await this.gmail.users.settings.filters.list({ userId: "me" });
    for (const f of existing.data.filter ?? []) {
      const addsPending = (f.action?.addLabelIds ?? []).includes(pendingLabelId);
      const skipsInbox = (f.action?.removeLabelIds ?? []).includes("INBOX");
      if (addsPending && skipsInbox && f.id) {
        return { filterId: f.id, alreadyExisted: true };
      }
    }

    const created = await this.gmail.users.settings.filters.create({
      userId: "me",
      requestBody: {
        criteria: {
          size: 1,
          sizeComparison: "larger",
          negatedQuery: "from:me",
        },
        action: {
          addLabelIds: [pendingLabelId],
          removeLabelIds: ["INBOX"],
        },
      },
    });

    return {
      filterId: created.data.id ?? "unknown",
      alreadyExisted: false,
    };
  }
}
