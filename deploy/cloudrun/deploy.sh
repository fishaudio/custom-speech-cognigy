#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
dry_run=false
if [[ $# -eq 1 && "$1" == --dry-run ]]; then
  dry_run=true
elif [[ $# -ne 0 ]]; then
  echo "Usage: $0 [--dry-run]" >&2
  exit 2
fi
: "${GCP_PROJECT_ID:?Set GCP_PROJECT_ID}"
if [[ ${ALLOW_DIRTY:-0} != 1 ]]; then
  changes=$(git status --porcelain)
  if [[ -n "$changes" ]]; then
    echo 'Working tree is dirty. Set ALLOW_DIRTY=1 to include local changes.' >&2
    exit 1
  fi
fi

COMMIT_SHA=$(git rev-parse HEAD)
GCP_REGION=${GCP_REGION:-us-east4}
SERVICE_NAME=${SERVICE_NAME:-cognigy-tts}
ARTIFACT_REPO=${ARTIFACT_REPO:-cognigy-tts}
RUNTIME_SA=${RUNTIME_SA:-"${SERVICE_NAME}-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com"}
IMAGE="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${ARTIFACT_REPO}/${SERVICE_NAME}:${COMMIT_SHA}"

case "${ALLOW_UNAUTHENTICATED:-true}" in
  true) auth_flag=--allow-unauthenticated ;;
  false) auth_flag=--no-allow-unauthenticated ;;
  *) echo 'ALLOW_UNAUTHENTICATED must be true or false' >&2; exit 2 ;;
esac
case "${DISABLE_DEFAULT_URL:-true}" in
  true) url_flag=--no-default-url ;;
  false) url_flag=--default-url ;;
  *) echo 'DISABLE_DEFAULT_URL must be true or false' >&2; exit 2 ;;
esac

print_command() {
  local arg
  for arg in "$@"; do
    if [[ "$arg" =~ ^[a-zA-Z0-9_./:@,=-]+$ ]]; then
      printf '%s ' "$arg"
    else
      printf '%q ' "$arg"
    fi
  done
  printf '\n'
}

run() {
  if "$dry_run"; then
    print_command "$@"
  else
    "$@"
  fi
}

build=(gcloud builds submit --project "$GCP_PROJECT_ID")
if [[ -n ${CLOUDBUILD_REGION:-} ]]; then
  build+=(--region "$CLOUDBUILD_REGION")
fi
run "${build[@]}" --config deploy/cloudrun/cloudbuild.yaml --substitutions "_IMAGE=${IMAGE}" .

target=("$SERVICE_NAME" --project "$GCP_PROJECT_ID" --region "$GCP_REGION")
env_vars="FISH_URL=${FISH_URL:-https://api.fish.audio/v1/tts},FISH_MODEL=${FISH_MODEL:-s3-pro}"
env_vars+=",FISH_TIMEOUT_MS=${FISH_TIMEOUT_MS:-30000},FISH_STREAM_TIMEOUT_MS=${FISH_STREAM_TIMEOUT_MS:-115000}"
env_vars+=",FISH_MAX_BUFFER_BYTES=${FISH_MAX_BUFFER_BYTES:-8388608},FISH_MAX_TOTAL_BUFFER_BYTES=${FISH_MAX_TOTAL_BUFFER_BYTES:-209715200}"
env_vars+=",LOGLEVEL=${LOGLEVEL:-info}"

previous=""
if ! "$dry_run"; then
  previous=$(gcloud run services describe "${target[@]}" --format='value(status.traffic[0].revisionName)' 2>/dev/null || true)
fi

run gcloud run deploy "${target[@]}" --quiet \
  --image "$IMAGE" --service-account "$RUNTIME_SA" --port=8080 \
  --execution-environment=gen2 --cpu-boost \
  --min-instances="${MIN_INSTANCES:-0}" --max-instances="${MAX_INSTANCES:-10}" \
  --concurrency="${CONCURRENCY:-20}" --memory="${MEMORY:-512Mi}" --cpu="${CPU:-1}" --timeout="${TIMEOUT:-120}" \
  --ingress="${INGRESS:-internal-and-cloud-load-balancing}" "$auth_flag" "$url_flag" \
  --startup-probe=httpGet.path=/healthz,httpGet.port=8080,periodSeconds=5,timeoutSeconds=2,failureThreshold=12 \
  --liveness-probe=httpGet.path=/healthz,httpGet.port=8080,periodSeconds=30,timeoutSeconds=2,failureThreshold=3 \
  --labels="managed-by=deploy-script,commit-sha=${COMMIT_SHA}" --set-env-vars="$env_vars"

echo 'Latest ready revision'
run gcloud run services describe "${target[@]}" --format='value(status.latestReadyRevisionName)'
echo 'Rollback command (choose a previous revision if needed)'
print_command gcloud run services update-traffic "${target[@]}" --to-revisions="${previous:-PREVIOUS_REVISION}=100"
