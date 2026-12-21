#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# One-time GCP Infrastructure Provisioning for Sentinel
#
# Usage (OAuth2 — works for Google Workspace & personal @gmail.com):
#   export GCP_PROJECT_ID="your-project-id"
#   export GCP_REGION="us-central1"
#   ./deploy/setup-gcp.sh
#
# Usage (Keyless Domain-Wide Delegation — Google Workspace admins, zero keys):
#   export GCP_PROJECT_ID="your-project-id"
#   export AUTH_MODE="dwd"
#   ./deploy/setup-gcp.sh
# =============================================================================

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID}"
REGION="${GCP_REGION:-us-central1}"
AUTH_MODE="${AUTH_MODE:-oauth}"
TOPIC_NAME="${TOPIC_NAME:-gmail-triage-events}"

RUN_SA_NAME="${RUN_SA_NAME:-sentinel-run}"
INVOKER_SA_NAME="${INVOKER_SA_NAME:-sentinel-invoker}"
RUN_SA="${RUN_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="${INVOKER_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

export CLOUDSDK_BILLING_QUOTA_PROJECT="${PROJECT_ID}"

echo "==> Configuring gcloud project: ${PROJECT_ID} (${REGION}, auth=${AUTH_MODE})"
gcloud config set project "${PROJECT_ID}"

echo "==> Enabling required GCP APIs..."
gcloud services enable \
  gmail.googleapis.com \
  pubsub.googleapis.com \
  run.googleapis.com \
  firestore.googleapis.com \
  cloudscheduler.googleapis.com \
  secretmanager.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com

echo "==> Ensuring Firestore Native database exists..."
if ! gcloud firestore databases describe --database="(default)" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud firestore databases create --project="${PROJECT_ID}" --location="${REGION}" --type=firestore-native
else
  echo "    Firestore (default) database already exists."
fi

echo "==> Creating service accounts..."
gcloud iam service-accounts describe "${RUN_SA}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "${RUN_SA_NAME}" --project="${PROJECT_ID}" --display-name="Sentinel Cloud Run Runtime"

gcloud iam service-accounts describe "${INVOKER_SA}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "${INVOKER_SA_NAME}" --project="${PROJECT_ID}" --display-name="Sentinel PubSub & Scheduler Invoker"

echo "==> Granting IAM roles..."
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${RUN_SA}" \
  --role="roles/datastore.user" --quiet >/dev/null

gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${RUN_SA}" \
  --role="roles/secretmanager.secretAccessor" --quiet >/dev/null

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')"

# Ensure Pub/Sub service agent can mint OIDC tokens for push delivery
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator" --quiet >/dev/null

# Ensure default Compute SA has permissions required by Cloud Build source deploys
COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for role in roles/cloudbuild.builds.builder roles/storage.objectViewer roles/artifactregistry.writer roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${COMPUTE_SA}" \
    --role="${role}" --quiet >/dev/null
done

if [[ "${AUTH_MODE}" == "dwd" ]]; then
  echo "==> Enabling Keyless Domain-Wide Delegation (self signJwt) on ${RUN_SA}..."
  gcloud iam service-accounts add-iam-policy-binding "${RUN_SA}" \
    --project="${PROJECT_ID}" \
    --member="serviceAccount:${RUN_SA}" \
    --role="roles/iam.serviceAccountTokenCreator" --quiet >/dev/null
fi

echo "==> Creating Pub/Sub topic and granting Gmail publish permissions..."
gcloud pubsub topics describe "${TOPIC_NAME}" --project="${PROJECT_ID}" >/dev/null 2>&1 || \
  gcloud pubsub topics create "${TOPIC_NAME}" --project="${PROJECT_ID}"

gcloud pubsub topics add-iam-policy-binding "${TOPIC_NAME}" \
  --project="${PROJECT_ID}" \
  --member="serviceAccount:gmail-api-push@system.gserviceaccount.com" \
  --role="roles/pubsub.publisher" --quiet >/dev/null

echo "==> Creating Secret Manager secrets..."
SECRETS=("GEMINI_API_KEY" "ADMIN_TOKEN")
if [[ "${AUTH_MODE}" != "dwd" ]]; then
  SECRETS+=("GMAIL_CLIENT_ID" "GMAIL_CLIENT_SECRET" "GMAIL_REFRESH_TOKEN")
fi

for secret in "${SECRETS[@]}"; do
  if ! gcloud secrets describe "${secret}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud secrets create "${secret}" --project="${PROJECT_ID}" --replication-policy="automatic"
    echo "    Created secret: ${secret}"
  else
    echo "    Secret already exists: ${secret}"
  fi
done

# Auto-generate a 256-bit ADMIN_TOKEN if no secret version exists yet
if ! gcloud secrets versions list ADMIN_TOKEN --project="${PROJECT_ID}" --format='value(name)' | grep -q .; then
  openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add ADMIN_TOKEN --project="${PROJECT_ID}" --data-file=- >/dev/null
  echo "    Generated 256-bit ADMIN_TOKEN in Secret Manager."
fi

echo ""
echo "============================================================================="
echo "GCP infrastructure for Sentinel is ready!"
echo ""
if [[ "${AUTH_MODE}" == "dwd" ]]; then
  DWD_CLIENT_ID="$(gcloud iam service-accounts describe "${RUN_SA}" --project="${PROJECT_ID}" --format='value(uniqueId)')"
  echo "Next steps (Keyless Domain-Wide Delegation):"
  echo "  1. In Google Workspace Admin -> Security -> API controls -> Domain-wide Delegation,"
  echo "     add a new API client:"
  echo "       Client ID: ${DWD_CLIENT_ID}"
  echo "       Scopes:    https://www.googleapis.com/auth/gmail.modify,https://www.googleapis.com/auth/gmail.settings.basic"
  echo ""
  echo "  2. Add your Gemini API key to Secret Manager:"
  echo "       printf '%s' \"\$GEMINI_API_KEY\" | gcloud secrets versions add GEMINI_API_KEY --project=${PROJECT_ID} --data-file=-"
  echo ""
  echo "  3. Deploy Sentinel to Cloud Run:"
  echo "       AUTH_MODE=dwd GMAIL_USER_EMAIL=you@yourdomain.com ./deploy/deploy.sh"
else
  echo "Next steps (OAuth2):"
  echo "  1. Run 'npm run auth' locally (after putting GMAIL_CLIENT_ID & GMAIL_CLIENT_SECRET in .env)"
  echo "     to obtain your GMAIL_REFRESH_TOKEN, then load your secrets into Secret Manager:"
  echo "       printf '%s' \"\$GMAIL_CLIENT_ID\"     | gcloud secrets versions add GMAIL_CLIENT_ID --project=${PROJECT_ID} --data-file=-"
  echo "       printf '%s' \"\$GMAIL_CLIENT_SECRET\" | gcloud secrets versions add GMAIL_CLIENT_SECRET --project=${PROJECT_ID} --data-file=-"
  echo "       printf '%s' \"\$GMAIL_REFRESH_TOKEN\" | gcloud secrets versions add GMAIL_REFRESH_TOKEN --project=${PROJECT_ID} --data-file=-"
  echo "       printf '%s' \"\$GEMINI_API_KEY\"      | gcloud secrets versions add GEMINI_API_KEY --project=${PROJECT_ID} --data-file=-"
  echo ""
  echo "  2. Deploy Sentinel to Cloud Run:"
  echo "       GMAIL_USER_EMAIL=you@yourdomain.com ./deploy/deploy.sh"
fi
echo "============================================================================="
