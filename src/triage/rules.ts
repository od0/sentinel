import type { DecisionSource, EmailCategory, ParsedEmail, TriageBucket, Verdict } from "../types.js";
import type { LoadedCriteria } from "./criteria.js";

export interface DeterministicMatch {
  verdict: Verdict;
  bucket: TriageBucket;
  category: EmailCategory;
  source: DecisionSource;
  reason: string;
  signals: string[];
}

function matchesDomain(emailDomain: string, ruleDomains: string[]): string | undefined {
  if (!emailDomain) return undefined;
  const lower = emailDomain.toLowerCase();
  return ruleDomains.find((d) => lower === d || lower.endsWith(`.${d}`));
}

/**
 * Detects Google Groups / mailing-list DMARC From-header rewriting (e.g.
 * "'External Spammer' via Contact" <contact@yourorg.com>) so external mail
 * relayed through a company group alias never gets a free VIP pass via org_domain.
 */
function isUntrustedGroupRelay(email: ParsedEmail, orgDomains: string[]): boolean {
  const hasViaName = /\bvia\s+\S/i.test(email.fromName);
  const hasListMarkers = Boolean(
    email.headers.listId ||
      email.headers.googleGroupId ||
      email.headers.precedence?.toLowerCase() === "list",
  );
  if (!hasViaName && !hasListMarkers) return false;

  // If Google Groups explicitly verified an internal org X-Original-Sender, trust it
  const origRaw = email.headers.originalSender ?? email.headers.originalFrom;
  if (origRaw) {
    const origDomain = (origRaw.match(/@([^<>\s]+)/)?.[1] ?? "").toLowerCase();
    if (origDomain && matchesDomain(origDomain, orgDomains)) {
      return false;
    }
    return true;
  }

  // If Reply-To points to an external non-org domain, it's definitely an external sender
  if (email.replyToEmail) {
    const replyDomain = (email.replyToEmail.split("@")[1] ?? "").toLowerCase();
    if (replyDomain && !matchesDomain(replyDomain, orgDomains)) {
      return true;
    }
  }

  // DMARC-munged "'Name' via Group" without verified internal X-Original-Sender -> send to LLM
  if (hasViaName) return true;

  return false;
}

/**
 * Evaluates fast, deterministic rules before spending tokens on an LLM call.
 */
export function evaluateDeterministicRules(
  email: ParsedEmail,
  criteria: LoadedCriteria,
): DeterministicMatch | null {
  const { rules } = criteria.config;
  const { compiled, defaultInboxBucket, defaultSpamBucket } = criteria;
  const sender = email.fromEmail.toLowerCase();
  const domain = email.fromDomain.toLowerCase();

  if (sender && compiled.importantSenders.has(sender)) {
    return {
      verdict: "important",
      bucket: defaultInboxBucket,
      category: "direct_human",
      source: "rule:vip_sender",
      reason: `Sender ${sender} is on always_important_senders allowlist.`,
      signals: ["vip_sender"],
    };
  }

  if (sender && compiled.filterSenders.has(sender)) {
    return {
      verdict: "filtered",
      bucket: defaultSpamBucket,
      category: "other",
      source: "rule:blocked_sender",
      reason: `Sender ${sender} is on always_filter_senders blocklist.`,
      signals: ["blocked_sender"],
    };
  }

  if (sender && compiled.bucketSenders.has(sender)) {
    const bucket = compiled.bucketSenders.get(sender)!;
    return {
      verdict: bucket.keepInInbox ? "important" : "filtered",
      bucket,
      category: bucket.keepInInbox ? "direct_human" : "automated_noise",
      source: "rule:bucket_sender",
      reason: `Sender ${sender} is routed directly to ${bucket.name} (${bucket.gmailLabel}).`,
      signals: [`bucket_sender:${bucket.id}`],
    };
  }

  if (rules.allow_participated_threads && email.userParticipatedInThread) {
    return {
      verdict: "important",
      bucket: defaultInboxBucket,
      category: "work_thread",
      source: "rule:participated_thread",
      reason: "You have previously replied in this email thread.",
      signals: ["user_participated_thread"],
    };
  }

  if (rules.allow_calendar_invites && email.hasCalendarInvite) {
    return {
      verdict: "important",
      bucket: defaultInboxBucket,
      category: "calendar",
      source: "rule:calendar_invite",
      reason: "Email contains a calendar invitation (.ics / text/calendar).",
      signals: ["calendar_invite"],
    };
  }

  if (rules.allow_organization_domains && !isUntrustedGroupRelay(email, compiled.orgDomains)) {
    const matchedOrg = matchesDomain(domain, compiled.orgDomains);
    if (matchedOrg) {
      return {
        verdict: "important",
        bucket: defaultInboxBucket,
        category: "work_thread",
        source: "rule:org_domain",
        reason: `Sender domain ${domain} matches organization domain ${matchedOrg}.`,
        signals: ["organization_domain"],
      };
    }
  }

  const matchedVipDomain = matchesDomain(domain, compiled.importantDomains);
  if (matchedVipDomain) {
    return {
      verdict: "important",
      bucket: defaultInboxBucket,
      category: "direct_human",
      source: "rule:vip_domain",
      reason: `Sender domain ${domain} matches VIP domain ${matchedVipDomain}.`,
      signals: ["vip_domain"],
    };
  }

  const matchedBlockedDomain = matchesDomain(domain, compiled.filterDomains);
  if (matchedBlockedDomain) {
    return {
      verdict: "filtered",
      bucket: defaultSpamBucket,
      category: "other",
      source: "rule:blocked_domain",
      reason: `Sender domain ${domain} matches blocked domain ${matchedBlockedDomain}.`,
      signals: ["blocked_domain"],
    };
  }

  if (domain && compiled.bucketDomains.length > 0) {
    const hit = compiled.bucketDomains.find(
      (entry) => domain === entry.domain || domain.endsWith(`.${entry.domain}`),
    );
    if (hit) {
      return {
        verdict: hit.bucket.keepInInbox ? "important" : "filtered",
        bucket: hit.bucket,
        category: hit.bucket.keepInInbox ? "direct_human" : "automated_noise",
        source: "rule:bucket_domain",
        reason: `Domain ${domain} is routed directly to ${hit.bucket.name} (${hit.bucket.gmailLabel}).`,
        signals: [`bucket_domain:${hit.bucket.id}`],
      };
    }
  }

  for (const regex of compiled.importantSubjectRegexes) {
    if (regex.test(email.subject)) {
      return {
        verdict: "important",
        bucket: defaultInboxBucket,
        category: "other",
        source: "rule:important_subject",
        reason: `Subject matched important pattern /${regex.source}/i.`,
        signals: ["important_subject_pattern"],
      };
    }
  }

  for (const regex of compiled.filterSubjectRegexes) {
    if (regex.test(email.subject)) {
      return {
        verdict: "filtered",
        bucket: defaultSpamBucket,
        category: "other",
        source: "rule:filtered_subject",
        reason: `Subject matched filter pattern /${regex.source}/i.`,
        signals: ["filtered_subject_pattern"],
      };
    }
  }

  return null;
}
