# Sentinel

Cloud-hosted LLM email triage for **Gmail & Superhuman**. Sentinel intercepts incoming mail in real time (~1 s), routes **Primary** emails to your inbox with notifications, moves high-volume legitimate mail (**Secondary**) to a quiet unread folder for batch clearing, hides AI cold outreach ("AI slop") in a non-destructive **Spam** label, and pairs with a forkable **Clax** dashboard to evolve your criteria, examples, and `<1 ms` rules live.

---

## How It Works

```
Incoming Email (SMTP)
  │
  ▼  [Quarantine mode: Native Gmail Filter @ 0ms → Skip INBOX + _triage/pending]
Gmail Mailbox ──► Cloud Pub/Sub (users.watch) ──► Cloud Run (/webhook/gmail)
                                                      │
                     ┌────────────────────────────────┼────────────────────────────────┐
                     ▼                                ▼                                ▼
             Fast Rules (<1ms, $0)           LLM Classifier (Gemini Helium)     Fail-Open Safety
             - Replied threads               - Nonce-wrapped anti-injection     - Confidence < 78% → INBOX
             - Calendar invites (.ics)       - Live few-shot examples           - LLM error → INBOX
             - Org teammates                 - Structured multi-label JSON      - 2-min Watchdog → INBOX
             - Per-label senders/domains
                     │
       ┌─────────────┼──────────────────┐
       ▼             ▼                  ▼
    PRIMARY      SECONDARY             SPAM
  - INBOX      - Sentinel/Secondary  - _triage/filtered
  - Unread     - Unread, NO alert    - Auto-marked Read
  - Notifies   - Clear 1–2×/day      - Hidden (never deleted)
```

### Key Features
- **Zero-Noise 0 ms Quarantine:** A native server-side Gmail filter holds external mail out of `INBOX` at SMTP arrival, so AI spam never flashes or buzzes Gmail mobile or Superhuman.
- **3 Clean Labels (Plus Custom Labels):**
  - **Primary (`INBOX`):** Real humans, active threads, urgent security/billing/travel alerts, and the fail-open default.
  - **Secondary (`Sentinel/Secondary`):** GitHub Actions, PR bots, Linear/SaaS digests, receipts, and subscribed newsletters — kept **unread** in a sidebar folder / Superhuman Split Inbox with **zero push alerts**.
  - **Spam (`_triage/filtered`):** AI cold outreach, fake `Re:` pitches, and unwanted promos — auto-marked read and hidden under *More ▾* (never deleted).
- **Closed-Loop Feedback & Live Gmail Relabeling:**
  - Press `L` in Superhuman or Gmail to tag mistakes with `_triage/feedback-important`, `_triage/feedback-secondary`, or `_triage/feedback-filtered`. Cloud Run fixes the Gmail labels immediately and queues the email in your dashboard.
  - Relabeling in the dashboard's **Live Dry-Run**, **Recent Live Triage**, or **Feedback Queue** immediately moves the email on Gmail (`POST /admin/relabel`), saves it as a live Gemini Helium few-shot example, or promotes the sender/domain to a `<1 ms` deterministic rule.
- **Zero Shared Credentials:** Each person deploys Sentinel to their own GCP project with their own Gemini API key and Gmail auth, and forks the **Sentinel** Clax dashboard (which stores their Cloud Run URL and `ADMIN_TOKEN` strictly in their own `admin`-only Clax DB).

---

## Quickstart (~5 Minutes)

### Prerequisites
- Node.js 20+
- [Google Cloud CLI (`gcloud`)](https://cloud.google.com/sdk/docs/install) authenticated to your own GCP project (with billing enabled — Cloud Run & Firestore typically stay in the free tier; Gemini Helium costs ~$1–3/month at normal inbox volume)
- A [Gemini API key](https://aistudio.google.com/apikey) (or Anthropic / OpenAI key)

### 1. Clone & Install

```bash
git clone https://github.com/od0/sentinel.git
cd sentinel
npm install
cp .env.example .env
```

### 2. Provision GCP Infrastructure

Choose your Gmail auth mode:

- **Option A — OAuth2 (Google Workspace *or* personal `@gmail.com`):**
  - *Google Workspace users:* Create an **Internal** OAuth app in GCP Console (**APIs & Services → OAuth consent screen → Internal**), create a **Desktop app** OAuth Client ID, put `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` in `.env`, and run `npm run auth`. Internal Workspace refresh tokens do not expire.
  - *Personal `@gmail.com` users:* Create an **External** OAuth app in **Testing** mode, add your own Gmail address under **Test users**, create a **Desktop app** Client ID, and run `npm run auth`. *(Note: Google expires refresh tokens for unverified External Testing apps every 7 days — re-run `npm run auth` and update `GMAIL_REFRESH_TOKEN` when prompted, or use a Google Workspace mailbox for permanent tokens.)*

  ```bash
  export GCP_PROJECT_ID="your-gcp-project"
  export GCP_REGION="us-central1"
  ./deploy/setup-gcp.sh
  ```

  Load your secrets into Secret Manager (the script prints the exact commands):

  ```bash
  printf '%s' "$GMAIL_CLIENT_ID"     | gcloud secrets versions add GMAIL_CLIENT_ID --project="$GCP_PROJECT_ID" --data-file=-
  printf '%s' "$GMAIL_CLIENT_SECRET" | gcloud secrets versions add GMAIL_CLIENT_SECRET --project="$GCP_PROJECT_ID" --data-file=-
  printf '%s' "$GMAIL_REFRESH_TOKEN" | gcloud secrets versions add GMAIL_REFRESH_TOKEN --project="$GCP_PROJECT_ID" --data-file=-
  printf '%s' "$GEMINI_API_KEY"      | gcloud secrets versions add GEMINI_API_KEY --project="$GCP_PROJECT_ID" --data-file=-
  ```

- **Option B — Keyless Domain-Wide Delegation (Google Workspace Admins, zero private keys):**
  ```bash
  export GCP_PROJECT_ID="your-gcp-project"
  export AUTH_MODE="dwd"
  ./deploy/setup-gcp.sh
  ```
  Authorize the printed Service Account Client ID in **Google Workspace Admin → Security → API controls → Domain-wide Delegation** with scopes:
  `https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic`
  Then add `GEMINI_API_KEY` to Secret Manager.

### 3. Deploy to Cloud Run

```bash
export GCP_PROJECT_ID="your-gcp-project"
export GMAIL_USER_EMAIL="you@yourdomain.com"
./deploy/deploy.sh
# (Add AUTH_MODE=dwd if using Keyless Domain-Wide Delegation)
```

This runs typecheck + tests, deploys Cloud Run, locks down `/webhook/gmail` and `/cron/*` to your invoker service account's OIDC identity, wires Pub/Sub push + the 2-minute fail-open watchdog + daily watch renewal, and prints your **Cloud Run URL**.

### 4. Connect Your Clax Dashboard

1. **Fork the Sentinel dashboard on `clax.dev`:** open **[https://clax.dev/a/z16k3e2grwv0](https://clax.dev/a/z16k3e2grwv0)** and click **Fork** (or publish `dashboard/` to your local Clax).
   - *Network note:* To let your forked dashboard talk to your Cloud Run URL, either allow your Cloud Run hostname in your fork's `clax.json` (`"net": { "hosts": ["your-service.a.run.app"] }`) **or** enable unrestricted CSP on your fork's site (Sentinel's Cloud Run server already enables CORS for `*.clax.dev` and `localhost:7480`).
2. Retrieve your auto-generated 256-bit `ADMIN_TOKEN`:
   ```bash
   gcloud secrets versions access latest --secret=ADMIN_TOKEN --project="$GCP_PROJECT_ID"
   ```
3. Paste your **Cloud Run URL** and **Admin Token** into Sentinel's **Connect Your Backend** card and click **Connect & Verify**. *(Credentials are saved strictly in your own `admin`-only Clax DB — never committed to Git or shared on forks.)*
4. Click **Activate Gmail** (or `Settings → Sync Labels & Renew Watch`) to create your Gmail labels, install the 0 ms quarantine filter, and start real-time Gmail `users.watch()`.
5. Run **Dry-Run Inbox** to test against your last 20 real emails, relabel anything you want, and set up a Superhuman Split Inbox for `label:Sentinel/Secondary`.

---

## Local CLI & Eval Harness

```bash
# Run unit tests
npm test

# Dry-run criteria against your last 30 real emails locally (read-only)
npm run replay -- -n 30

# Run the eval suite
npm run eval

# Compare models / thinking levels side-by-side
npm run eval -- --compare gemini:gemini-helium:MINIMAL,gemini:gemini-helium:LOW,anthropic:claude-haiku-4-5,openai:gpt-4.1-mini

# Regression gate (fails if any important email is wrongly filtered)
npm run eval -- --gate --max-fnr 0.0 --min-spam-catch 0.90
```

---

## HTTP API Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Health check, active mode, model, criteria version/hash |
| `POST /webhook/gmail` | Google OIDC JWT | Real-time Pub/Sub push receiver for Gmail `users.watch()` |
| `POST /cron/watchdog` | Google OIDC JWT | 2-minute fail-open safety net & feedback recovery |
| `POST /cron/renew-watch` | Google OIDC JWT | Daily Gmail `users.watch()` renewal |
| `GET /admin/status` | `ADMIN_TOKEN` | Gmail connection status, watch expiry, runtime & buckets |
| `POST /admin/setup/gmail` | `ADMIN_TOKEN` | Provision labels, 0 ms quarantine filter & start `users.watch()` |
| `POST /admin/inbox/list` | `ADMIN_TOKEN` | List recent external inbox message IDs for batched Dry-Run |
| `POST /admin/replay` | `ADMIN_TOKEN` | Read-only batched classification preview |
| `POST /admin/classify` | `ADMIN_TOKEN` | Test a pasted email live against active criteria |
| `POST /admin/eval` | `ADMIN_TOKEN` | Run eval cases against active model & criteria |
| `POST /admin/relabel` | `ADMIN_TOKEN` | Immediately move a Gmail message to a chosen bucket |
| `PUT /admin/policy` | `ADMIN_TOKEN` | Hot-reload labels, rules & live few-shot examples into Firestore |
| `PUT /admin/runtime` | `ADMIN_TOKEN` | Hot-reload model, thinking level, confidence gate & mode |
| `GET /admin/decisions` | `ADMIN_TOKEN` | Recent triage decisions & rationales |
| `GET /admin/feedback` | `ADMIN_TOKEN` | Pull Gmail/Superhuman `_triage/feedback-*` corrections |
| `POST /admin/feedback/ack` | `ADMIN_TOKEN` | Mark feedback records acknowledged |
