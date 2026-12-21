import { logger } from "../logger.js";
import type { ParsedEmail, TriageDecision } from "../types.js";

export interface NotifierConfig {
  pushoverAppToken?: string;
  pushoverUserKey?: string;
  ntfyUrl?: string;
  ntfyToken?: string;
  slackWebhookUrl?: string;
}

export interface Notifier {
  notifyImportantEmail(email: ParsedEmail, decision: TriageDecision): Promise<void>;
}

/**
 * Dispatches optional push notifications when an important email is promoted to Inbox.
 * Particularly useful in `quarantine` mode if native Gmail iOS doesn't push on
 * retroactive API-applied INBOX labels.
 */
export class MultiChannelNotifier implements Notifier {
  private readonly cfg: NotifierConfig;

  constructor(cfg: NotifierConfig) {
    this.cfg = cfg;
  }

  hasChannels(): boolean {
    return Boolean(
      (this.cfg.pushoverAppToken && this.cfg.pushoverUserKey) ||
        this.cfg.ntfyUrl ||
        this.cfg.slackWebhookUrl,
    );
  }

  async notifyImportantEmail(email: ParsedEmail, decision: TriageDecision): Promise<void> {
    if (!this.hasChannels()) return;

    const sender = email.fromName ? `${email.fromName} <${email.fromEmail}>` : email.fromEmail;
    const title = `Important: ${email.fromName || email.fromEmail}`;
    const body = `${email.subject}\n${email.snippet.slice(0, 180)}`;
    const gmailUrl = `https://mail.google.com/mail/u/0/#inbox/${email.threadId}`;

    const tasks: Promise<void>[] = [];

    if (this.cfg.pushoverAppToken && this.cfg.pushoverUserKey) {
      tasks.push(
        this.sendPushover({
          token: this.cfg.pushoverAppToken,
          user: this.cfg.pushoverUserKey,
          title,
          message: body,
          url: gmailUrl,
          urlTitle: "Open in Gmail",
        }),
      );
    }

    if (this.cfg.ntfyUrl) {
      tasks.push(
        this.sendNtfy({
          url: this.cfg.ntfyUrl,
          token: this.cfg.ntfyToken,
          title,
          message: `${body}\n\n[${decision.category} · ${Math.round(decision.confidence * 100)}%]`,
          clickUrl: gmailUrl,
        }),
      );
    }

    if (this.cfg.slackWebhookUrl) {
      tasks.push(
        this.sendSlack({
          webhookUrl: this.cfg.slackWebhookUrl,
          sender,
          subject: email.subject,
          snippet: email.snippet.slice(0, 220),
          reason: decision.reason,
          category: decision.category,
          gmailUrl,
        }),
      );
    }

    const results = await Promise.allSettled(tasks);
    for (const r of results) {
      if (r.status === "rejected") {
        logger.warn("Push notification delivery failed (non-fatal)", {
          messageId: email.id,
          error: r.reason instanceof Error ? r.reason.message : String(r.reason),
        });
      }
    }
  }

  private async sendPushover(p: {
    token: string;
    user: string;
    title: string;
    message: string;
    url: string;
    urlTitle: string;
  }): Promise<void> {
    const res = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: p.token,
        user: p.user,
        title: p.title,
        message: p.message,
        url: p.url,
        url_title: p.urlTitle,
      }),
    });
    if (!res.ok) {
      throw new Error(`Pushover HTTP ${res.status}: ${await res.text()}`);
    }
  }

  private async sendNtfy(p: {
    url: string;
    token?: string;
    title: string;
    message: string;
    clickUrl: string;
  }): Promise<void> {
    const headers: Record<string, string> = {
      Title: p.title,
      Click: p.clickUrl,
      Tags: "envelope",
    };
    if (p.token) {
      headers.Authorization = `Bearer ${p.token}`;
    }
    const res = await fetch(p.url, {
      method: "POST",
      headers,
      body: p.message,
    });
    if (!res.ok) {
      throw new Error(`ntfy HTTP ${res.status}: ${await res.text()}`);
    }
  }

  private async sendSlack(p: {
    webhookUrl: string;
    sender: string;
    subject: string;
    snippet: string;
    reason: string;
    category: string;
    gmailUrl: string;
  }): Promise<void> {
    const res = await fetch(p.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `*${p.subject}* — ${p.sender}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*<${p.gmailUrl}|${p.subject}>*\nFrom: ${p.sender}\n>${p.snippet}`,
            },
          },
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `Category: \`${p.category}\` · ${p.reason}`,
              },
            ],
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Slack webhook HTTP ${res.status}: ${await res.text()}`);
    }
  }
}
