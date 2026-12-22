#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Build, Test, and Deploy Sentinel to Google Cloud Run
# Also idempotently configures Pub/Sub push & Cloud Scheduler cron jobs.
#
# Usage:
#   export GCP_PROJECT_ID="your-project-id"
#   export GMAIL_USER_EMAIL="you@yourdomain.com"
#   ./deploy/deploy.sh
#
# Optional:
#   export AUTH_MODE="dwd"   # Use Keyless DWD instead of OAuth2 secrets
#   export GCP_REGION="us-central1"
# =============================================================================

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID}"
GMAIL_USER_EMAIL="${GMAIL_USER_EMAIL:?Set GMAIL_USER_EMAIL}"
REGION="${GCP_REGION:-us-central1}"
AUTH_MODE="${AUTH_MODE:-oauth}"
SERVICE_NAME="${SERVICE_NAME:-sentinel}"
TOPIC_NAME="${TOPIC_NAME:-gmail-triage-events}"
SUB_NAME="${SUB_NAME:-gmail-triage-push}"
TRIAGE_MODE="${TRIAGE_MODE:-quarantine}"
LLM_PROVIDER="${LLM_PROVIDER:-gemini}"
LLM_MODEL="${LLM_MODEL:-gemini-helium}"
GEMINI_THINKING_LEVEL="${GEMINI_THINKING_LEVEL:-LOW}"
MARK_FILTERED_AS_READ="${MARK_FILTERED_AS_READ:-true}"
WATCHDOG_TIMEOUT_SECONDS="${WATCHDOG_TIMEOUT_SECONDS:-120}"
SKIP_EVAL_GATE="${SKIP_EVAL_GATE:-false}"
CORS_ALLOWED_ORIGINS="${CORS_ALLOWED_ORIGINS:-https://clax.dev,https://*.clax.dev,http://localhost:7480,http://*.localhost:7480,http://127.0.0.1:7480}"

RUN_SA_NAME="${RUN_SA_NAME:-sentinel-run}"
INVOKER_SA_NAME="${INVOKER_SA_NAME:-sentinel-invoker}"
RUN_SA="${RUN_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="${INVOKER_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
PUBSUB_TOPIC="projects/${PROJECT_ID}/topics/${TOPIC_NAME}"

export CLOUDSDK_BILLING_QUOTA_PROJECT="${PROJECT_ID}"

echo "==> Running typecheck & unit tests before deploy..."
npm run typecheck
npm test

if [[ "${SKIP_EVAL_GATE}" != "true" ]]; then
  if [[ -n "${GEMINI_API_KEY:-}" ]]; then
    echo "==> Running live eval regression gate (--max-fnr 0.0)..."
    npm run eval -- --gate --max-fnr 0.0
  else
    echo "==> Running offline mock eval check..."
    npm run eval -- --mock --gate --max-fnr 0.0 --min-spam-catch 0.80
  fi
fi

# Build env vars & secret bindings cleanly (use ^|^ delimiter so commas in CORS_ALLOWED_ORIGINS are preserved)
ENV_VARS="^|^NODE_ENV=production|STATE_BACKEND=firestore|GCP_PROJECT_ID=${PROJECT_ID}|FIRESTORE_COLLECTION_PREFIX=sentinel|GMAIL_USER_EMAIL=${GMAIL_USER_EMAIL}|GMAIL_PUBSUB_TOPIC=${PUBSUB_TOPIC}|TRIAGE_MODE=${TRIAGE_MODE}|LLM_PROVIDER=${LLM_PROVIDER}|LLM_MODEL=${LLM_MODEL}|GEMINI_THINKING_LEVEL=${GEMINI_THINKING_LEVEL}|MARK_FILTERED_AS_READ=${MARK_FILTERED_AS_READ}|WATCHDOG_TIMEOUT_SECONDS=${WATCHDOG_TIMEOUT_SECONDS}|AUTH_VERIFY_OIDC=true|WEBHOOK_INVOKER_EMAIL=${INVOKER_SA}|CORS_ALLOWED_ORIGINS=${CORS_ALLOWED_ORIGINS}"
SECRETS="GEMINI_API_KEY=GEMINI_API_KEY:latest,ADMIN_TOKEN=ADMIN_TOKEN:latest"

if [[ "${AUTH_MODE}" == "dwd" ]]; then
  ENV_VARS="${ENV_VARS}|GMAIL_DWD_SERVICE_ACCOUNT_EMAIL=${RUN_SA}"
else
  SECRETS="${SECRETS},GMAIL_CLIENT_ID=GMAIL_CLIENT_ID:latest,GMAIL_CLIENT_SECRET=GMAIL_CLIENT_SECRET:latest,GMAIL_REFRESH_TOKEN=GMAIL_REFRESH_TOKEN:latest"
fi

echo "==> Deploying ${SERVICE_NAME} to Cloud Run (${REGION}, auth=${AUTH_MODE})..."
gcloud run deploy "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --source=. \
  --service-account="${RUN_SA}" \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=5 \
  --memory=512Mi \
  --cpu=1 \
  --timeout=60 \
  --set-env-vars="${ENV_VARS}" \
  --set-secrets="${SECRETS}"

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --format='value(status.url)')"

echo "==> Updating WEBHOOK_AUDIENCE=${SERVICE_URL}..."
gcloud run services update "${SERVICE_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --update-env-vars="WEBHOOK_AUDIENCE=${SERVICE_URL}" >/dev/null

echo "==> Ensuring Pub/Sub push subscription (${SUB_NAME}) points to ${SERVICE_URL}/webhook/gmail..."
if gcloud pubsub subscriptions describe "${SUB_NAME}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud pubsub subscriptions modify-push-config "${SUB_NAME}" \
    --project="${PROJECT_ID}" \
    --push-endpoint="${SERVICE_URL}/webhook/gmail" \
    --push-auth-service-account="${INVOKER_SA}" \
    --push-auth-token-audience="${SERVICE_URL}"
else
  gcloud pubsub subscriptions create "${SUB_NAME}" \
    --project="${PROJECT_ID}" \
    --topic="${TOPIC_NAME}" \
    --push-endpoint="${SERVICE_URL}/webhook/gmail" \
    --push-auth-service-account="${INVOKER_SA}" \
    --push-auth-token-audience="${SERVICE_URL}" \
    --ack-deadline=60 \
    --min-retry-delay=10s \
    --max-retry-delay=300s
fi

echo "==> Ensuring Cloud Scheduler fail-open watchdog job (every 2 minutes)..."
if gcloud scheduler jobs describe sentinel-watchdog --project="${PROJECT_ID}" --location="${REGION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http sentinel-watchdog \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="*/2 * * * *" \
    --uri="${SERVICE_URL}/cron/watchdog" \
    --http-method=POST \
    --oidc-service-account-email="${INVOKER_SA}" \
    --oidc-token-audience="${SERVICE_URL}"
else
  gcloud scheduler jobs create http sentinel-watchdog \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="*/2 * * * *" \
    --uri="${SERVICE_URL}/cron/watchdog" \
    --http-method=POST \
    --oidc-service-account-email="${INVOKER_SA}" \
    --oidc-token-audience="${SERVICE_URL}"
fi

echo "==> Ensuring Cloud Scheduler daily Gmail watch renewal job..."
if gcloud scheduler jobs describe sentinel-renew-watch --project="${PROJECT_ID}" --location="${REGION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http sentinel-renew-watch \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="0 8 * * *" \
    --uri="${SERVICE_URL}/cron/renew-watch" \
    --http-method=POST \
    --oidc-service-account-email="${INVOKER_SA}" \
    --oidc-token-audience="${SERVICE_URL}"
else
  gcloud scheduler jobs create http sentinel-renew-watch \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --schedule="0 8 * * *" \
    --uri="${SERVICE_URL}/cron/renew-watch" \
    --http-method=POST \
    --oidc-service-account-email="${INVOKER_SA}" \
    --oidc-token-audience="${SERVICE_URL}"
fi

echo ""
echo "============================================================================="
echo "Sentinel is deployed!"
echo ""
echo "  Cloud Run URL: ${SERVICE_URL}"
echo "  Health check:  curl ${SERVICE_URL}/health"
echo ""
echo "Connect your forked Sentinel dashboard on clax.dev:"
echo "  1. Open https://clax.dev/a/z16k3e2grwv0 and click Fork."
echo "  2. Paste the Cloud Run URL above into Sentinel's Connect card."
echo "  3. Retrieve your private ADMIN_TOKEN with:"
echo "       gcloud secrets versions access latest --secret=ADMIN_TOKEN --project=${PROJECT_ID}"
echo "  4. Click 'Connect & Verify', then click 'Activate Gmail' to create labels,"
echo "     install the 0ms quarantine filter, and start real-time Gmail push."
echo "============================================================================="
