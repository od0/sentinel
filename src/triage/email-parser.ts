import type { gmail_v1 } from "googleapis";
import type { EvalEmailInput, ParsedEmail } from "../types.js";

const MAX_BODY_CHARS = 4500;

/**
 * Parses a "Display Name <user@domain.com>" or plain "user@domain.com" address.
 */
export function parseAddress(raw: string): { name: string; email: string; domain: string } {
  const trimmed = raw.trim();
  const angleMatch = trimmed.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/);
  if (angleMatch) {
    const name = (angleMatch[1] ?? "").replace(/^["']|["']$/g, "").trim();
    const email = (angleMatch[2] ?? "").trim().toLowerCase();
    const domain = email.split("@")[1] ?? "";
    return { name, email, domain };
  }

  const emailMatch = trimmed.match(/([^\s<>,"']+@[^\s<>,"']+)/);
  const email = (emailMatch?.[1] ?? "").trim().toLowerCase();
  const domain = email.split("@")[1] ?? "";
  return { name: "", email, domain };
}

export function parseAddressList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((part) => parseAddress(part).email)
    .filter(Boolean);
}

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

/**
 * Strips HTML tags, style/script blocks, tracking noise, and zero-width characters
 * (sometimes used by spammers to bypass naive keyword filters).
 */
export function htmlToCleanText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF\u00AD]/g, "") // zero-width / soft hyphen obfuscation
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function sanitizeBodyText(text: string, maxChars = MAX_BODY_CHARS): string {
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF\u00AD]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n...[truncated ${cleaned.length - maxChars} chars]`;
}

interface ExtractedParts {
  plainParts: string[];
  htmlParts: string[];
  hasCalendarInvite: boolean;
}

function walkPayload(part: gmail_v1.Schema$MessagePart | undefined, acc: ExtractedParts): void {
  if (!part) return;
  const mime = (part.mimeType ?? "").toLowerCase();

  if (mime === "text/calendar" || mime === "application/ics") {
    acc.hasCalendarInvite = true;
  }
  if (part.filename && part.filename.toLowerCase().endsWith(".ics")) {
    acc.hasCalendarInvite = true;
  }

  if (mime === "text/plain" && part.body?.data) {
    acc.plainParts.push(decodeBase64Url(part.body.data));
  } else if (mime === "text/html" && part.body?.data) {
    acc.htmlParts.push(decodeBase64Url(part.body.data));
  }

  if (part.parts) {
    for (const child of part.parts) {
      walkPayload(child, acc);
    }
  }
}

function getHeader(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  return headers.find((h) => (h.name ?? "").toLowerCase() === lower)?.value ?? undefined;
}

function resolveEffectiveSender(opts: {
  fromRaw: string;
  fromName: string;
  fromEmail: string;
  fromDomain: string;
  replyToEmail?: string;
  headers: ParsedEmail["headers"];
}): { fromEmail: string; fromDomain: string } {
  const originalSender = opts.headers.originalSender
    ? parseAddress(opts.headers.originalSender)
    : null;
  const originalFrom = opts.headers.originalFrom
    ? parseAddress(opts.headers.originalFrom)
    : null;
  const isViaMunged = /\bvia\s+\S/i.test(opts.fromName);
  const isGroupRelay = Boolean(
    opts.headers.listId || opts.headers.googleGroupId || isViaMunged,
  );

  // Google Groups & mailing lists perform DMARC From-rewriting (e.g.
  // "'External Sender' via Contact" <contact@yourorg.com>) while preserving the
  // true sender in X-Original-Sender / X-Original-From / Reply-To.
  if (isGroupRelay) {
    if (originalSender?.email && originalSender.domain) {
      return { fromEmail: originalSender.email, fromDomain: originalSender.domain };
    }
    if (originalFrom?.email && originalFrom.domain) {
      return { fromEmail: originalFrom.email, fromDomain: originalFrom.domain };
    }
    if (isViaMunged && opts.replyToEmail && opts.replyToEmail.includes("@")) {
      const replyEmail = opts.replyToEmail.toLowerCase();
      const replyDomain = replyEmail.split("@")[1] ?? "";
      if (replyDomain && replyEmail !== opts.fromEmail) {
        return { fromEmail: replyEmail, fromDomain: replyDomain };
      }
    }
  }

  return { fromEmail: opts.fromEmail, fromDomain: opts.fromDomain };
}

export function parseGmailMessage(
  message: gmail_v1.Schema$Message,
  threadContext?: { userParticipatedInThread: boolean; threadMessageCount: number },
): ParsedEmail {
  const headers = message.payload?.headers;
  const fromRaw = getHeader(headers, "From") ?? "";
  const from = parseAddress(fromRaw);
  const replyToRaw = getHeader(headers, "Reply-To");
  const replyToEmail = replyToRaw ? parseAddress(replyToRaw).email || undefined : undefined;

  const parsedHeaders: ParsedEmail["headers"] = {
    listUnsubscribe: getHeader(headers, "List-Unsubscribe"),
    listId: getHeader(headers, "List-ID"),
    sender: getHeader(headers, "Sender"),
    googleCalendarNotification: getHeader(headers, "X-Google-Calendar-Notification"),
    originalSender: getHeader(headers, "X-Original-Sender"),
    originalFrom: getHeader(headers, "X-Original-From"),
    googleGroupId: getHeader(headers, "X-Google-Group-Id"),
    precedence: getHeader(headers, "Precedence"),
    autoSubmitted: getHeader(headers, "Auto-Submitted"),
    authenticationResults: getHeader(headers, "Authentication-Results"),
    returnPath: getHeader(headers, "Return-Path"),
    inReplyTo: getHeader(headers, "In-Reply-To"),
    references: getHeader(headers, "References"),
    mailer: getHeader(headers, "X-Mailer") ?? getHeader(headers, "User-Agent"),
  };

  const effective = resolveEffectiveSender({
    fromRaw,
    fromName: from.name,
    fromEmail: from.email,
    fromDomain: from.domain,
    replyToEmail,
    headers: parsedHeaders,
  });

  const acc: ExtractedParts = {
    plainParts: [],
    htmlParts: [],
    hasCalendarInvite: false,
  };
  walkPayload(message.payload, acc);

  let bodyText = "";
  if (acc.plainParts.length > 0) {
    bodyText = sanitizeBodyText(acc.plainParts.join("\n\n"));
  } else if (acc.htmlParts.length > 0) {
    bodyText = sanitizeBodyText(htmlToCleanText(acc.htmlParts.join("\n\n")));
  } else {
    bodyText = sanitizeBodyText(message.snippet ?? "");
  }

  const contentType = (getHeader(headers, "Content-Type") ?? "").toLowerCase();
  if (contentType.includes("text/calendar")) {
    acc.hasCalendarInvite = true;
  }

  return {
    id: message.id ?? "unknown",
    threadId: message.threadId ?? "unknown",
    internalDateMs: message.internalDate ? Number(message.internalDate) : Date.now(),
    fromRaw,
    fromName: from.name,
    fromEmail: effective.fromEmail,
    fromDomain: effective.fromDomain,
    replyToEmail,
    to: parseAddressList(getHeader(headers, "To")),
    cc: parseAddressList(getHeader(headers, "Cc")),
    subject: getHeader(headers, "Subject") ?? "(no subject)",
    snippet: message.snippet ?? "",
    bodyText,
    labelIds: message.labelIds ?? [],
    headers: parsedHeaders,
    hasCalendarInvite: acc.hasCalendarInvite,
    userParticipatedInThread: threadContext?.userParticipatedInThread ?? false,
    threadMessageCount: threadContext?.threadMessageCount ?? 1,
  };
}

/**
 * Converts a compact eval dataset email into a normalized ParsedEmail.
 */
export function normalizeEvalEmail(id: string, input: EvalEmailInput): ParsedEmail {
  const parsedFrom = parseAddress(input.fromRaw);
  const rawEmail = (input.fromEmail ?? parsedFrom.email).toLowerCase();
  const rawDomain = (input.fromDomain ?? parsedFrom.domain ?? rawEmail.split("@")[1] ?? "").toLowerCase();
  const fromName = input.fromName ?? parsedFrom.name;
  const replyToEmail = input.replyToEmail?.toLowerCase();
  const parsedHeaders = input.headers ?? {};
  const effective = resolveEffectiveSender({
    fromRaw: input.fromRaw,
    fromName,
    fromEmail: rawEmail,
    fromDomain: rawDomain,
    replyToEmail,
    headers: parsedHeaders,
  });

  return {
    id,
    threadId: `thread-${id}`,
    internalDateMs: Date.now(),
    fromRaw: input.fromRaw,
    fromName,
    fromEmail: effective.fromEmail,
    fromDomain: effective.fromDomain,
    replyToEmail,
    to: input.to ?? [],
    cc: input.cc ?? [],
    subject: input.subject,
    snippet: input.bodyText.slice(0, 160),
    bodyText: sanitizeBodyText(input.bodyText),
    labelIds: [],
    headers: parsedHeaders,
    hasCalendarInvite: input.hasCalendarInvite ?? false,
    userParticipatedInThread: input.userParticipatedInThread ?? false,
    threadMessageCount: input.threadMessageCount ?? 1,
  };
}
