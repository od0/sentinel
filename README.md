# Sentinel

Cloud-hosted LLM email triage for **Gmail & Superhuman**. Sentinel intercepts incoming mail in real time (~1 s), creates only **two** clean Gmail labels (**`Primary`** and **`Secondary`**), moves high-volume legitimate mail to `Secondary` (unread, zero alerts), silently archives AI cold outreach ("AI slop") as read with zero extra labels, and pairs with a forkable **Clax** dashboard to evolve your criteria, examples, and `<1 ms` rules live.

---

## How It Works

```
Incoming Email (SMTP)
  │
  ▼  [Quarantine mode: Label-free Native Gmail Filter @ 0ms → Skip INBOX]
Gmail Mailbox ──► Cloud Pub/Sub (users.watch) ──► Cloud Run (/webhook/gmail)
                                                      │
                     ┌────────────────────────────────┼────────────────────────────────┐
                     ▼                                ▼                                ▼
             Fast Rules (<1ms, $0)           LLM Classifier (Gemini Helium)     Fail-Open Safety
             - Replied threads               - Nonce-wrapped anti-injection     - Confidence < 78% → Primary
             - Calendar invites (.ics)       - Live few-shot examples           - LLM error → Primary
             - Org teammates                 - Structured multi-label JSON      - 2-min Watchdog → Primary
             - Per-label senders/domains
                     │
       ┌─────────────┼──────────────────┐
       ▼             ▼                  ▼
    PRIMARY      SECONDARY             SPAM
  - INBOX +     - Secondary label    - Silent Archive
    Primary     - Strips INBOX &       (All Mail only,
  - Unread        IMPORTANT             no custom label)
  - Notifies    - Unread, NO alert   - Auto-marked Read
                - Clear 1–2×/day     - Never deleted
```

### Key Features
- **Zero-Noise 0 ms Quarantine (Label-Free):** A native server-side Gmail filter holds external mail out of `INBOX` at SMTP arrival with zero staging labels, so AI spam never flashes or buzzes Gmail mobile or Superhuman.
- **Only 2 Clean Gmail Labels (`Primary` & `Secondary`):**
  - **Primary (`INBOX` + `Primary`):** Real humans, active threads, urgent security/billing/travel alerts, and the fail-open default.
  - **Secondary (`Secondary`):** GitHub Actions, PR bots, Linear/SaaS digests, receipts, and subscribed newsletters — strips `INBOX` and Gmail's `IMPORTANT` marker so it stays **unread** with **zero push alerts** (batch-clear via `G` then `L` → `Secondary`).
  - **Spam (Silent Archive):** AI cold outreach, fake `Re:` pitches, and unwanted promos — auto-marked read and archived in All Mail with **zero extra Gmail label** (never deleted).
- **Zero-Extra-Label Closed-Loop Feedback & Live Gmail Relabeling:**
  - Press `L` in Superhuman or Gmail to move a mistake onto `Primary` or `Secondary` (or `!` for Spam). Cloud Run detects the label change against Firestore, fixes `INBOX`/`UNREAD`, and queues the email in your dashboard — zero extra feedback labels cluttering your sidebar.
  - Relabeling in the dashboard's **Live Dry-Run**, **Recent Live Triage**, or **Feedback Queue** immediately moves the email on Gmail (`POST /admin/relabel`), saves it as a live Gemini Helium few-shot example, or promotes the sender/domain to a `<1 ms` deterministic rule.
- **Zero Shared Credentials:** Each person deploys Sentinel to their own GCP project with their own Gemini API key and Gmail auth, and forks the **Sentinel** Clax dashboard (which stores their Cloud Run URL and `ADMIN_TOKEN` strictly in their own `admin`-only Clax DB).

---

## Quickstart (~5 Minutes)

### Fastest Path: Let Your Coding Agent Set It Up

If you use **Claude Code**, **Antigravity**, or **Codex** with the [Clax](https://clax.dev) plugin, clone the repo and paste this prompt into your agent:

> Set up Sentinel from this repo for my Gmail (`you@yourdomain.com`) in my GCP project (`your-gcp-project`):
> 1. Run `./deploy/setup-gcp.sh` and `./deploy/deploy.sh` (walk me through adding my `GEMINI_API_KEY` and Gmail OAuth or Workspace Keyless DWD credentials into Secret Manager — never commit or print secrets).
> 2. Publish `dashboard/` to my Clax as a new artifact titled `Sentinel` with `db` (`read: "admin", write: "admin"`), `downloads`, and `net` pinned to my deployed Cloud Run host.
> 3. Populate `config/connection` in my Clax DB with my Cloud Run URL and `ADMIN_TOKEN` from Secret Manager, then activate Gmail labels, the 0 ms quarantine filter, and real-time `users.watch()`.

*(Want to preview the UI first without cloning? Open [https://clax.dev/a/z16k3e2grwv0](https://clax.dev/a/z16k3e2grwv0).)*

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

Choose either option:

- **Option A — Publish `dashboard/` directly to your own Clax (Recommended):**
  Publish `dashboard/index.html` (with supporting files `app.js`, `live-api.js`, `styles.css`, `seed-data.js`, `icon.svg`) to your local Clax or `clax.dev` with these capabilities:
  ```json
  {
    "db": { "rules": [{ "path": "", "read": "admin", "write": "admin" }] },
    "downloads": {},
    "net": { "hosts": ["your-service-xxxxx-uc.a.run.app"] }
  }
  ```
  This keeps Clax's strict CSP intact and lets you customize the UI directly in your local repo.
- **Option B — Fork on `clax.dev`:**
  Open **[https://clax.dev/a/z16k3e2grwv0](https://clax.dev/a/z16k3e2grwv0)** and click **Fork**. Allow your Cloud Run hostname in your fork's `clax.json` (`net.hosts`) **or** enable unrestricted CSP on your fork's site (Sentinel's Cloud Run server already allows CORS from `*.clax.dev` and `localhost:7480`).

Then finish setup in the dashboard:

1. Retrieve your auto-generated 256-bit `ADMIN_TOKEN`:
   ```bash
   gcloud secrets versions access latest --secret=ADMIN_TOKEN --project="$GCP_PROJECT_ID"
   ```
2. Paste your **Cloud Run URL** and **Admin Token** into Sentinel's **Connect Your Backend** card and click **Connect & Verify**. *(Credentials are saved strictly in your own `admin`-only Clax DB — never committed to Git or shared across forks.)*
3. Click **Activate Gmail** (or `Settings → Sync Labels & Renew Watch`) to create your Gmail labels, install the 0 ms quarantine filter, and start real-time Gmail `users.watch()`.
4. Run **Dry-Run Inbox** to test against your last 20 real emails, relabel anything you want, and jump to `Secondary` anytime in Superhuman with `G` then `L` (avoid adding a `label:Secondary` Split Inbox if you want archived Secondary mail completely out of your Superhuman Inbox tab bar).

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
| `GET /admin/feedback` | `ADMIN_TOKEN` | Pull Gmail/Superhuman relabel corrections (`Primary`, `Secondary`, `SPAM`) |
| `POST /admin/cleanup/legacy-labels` | `ADMIN_TOKEN` | Migrate & remove legacy `_triage/*` / `Sentinel/*` labels if upgrading |
| `POST /admin/feedback/ack` | `ADMIN_TOKEN` | Mark feedback records acknowledged |
