# Fish TTS on Cloud Run

This image runs one Express process with two endpoints. `GET /healthz` returns
`{"status":"ok"}` without contacting Fish. `POST /synthesize/fish` forwards the
caller's Bearer token to the configured Fish endpoint. Only configure a trusted
HTTPS endpoint in production. Redirects fail with 502. The service has no
server-side Fish credential, WebSocket handler or other speech providers.

Send JSON or URL-encoded form data (64 KiB maximum). Supply `text` and a
`voice` ID, optionally prefixed with `model:`. Language is optional. SSML is
unsupported. Extra fields and query parameters are ignored. The presence of
`encoding` or `sample_rate` selects streaming WAV. The default is mono 16-bit
PCM at 8000 Hz. Streaming starts with the first audio bytes and uses unknown
WAV lengths. Buffered responses have exact WAV and HTTP lengths.

## Test and run locally

Use Node 20 or newer. The tests use loopback HTTP servers and synthetic audio.
No external credentials are needed.

```sh
cd deploy/cloudrun
npm ci
npm test
NODE_PATH=./node_modules npm start
```

`NODE_PATH` lets the shared route find this package's dependencies in a local
checkout. The Dockerfile installs them in `/app/node_modules`, an ancestor of
both modules. Build from the repository root.

```sh
docker build -f deploy/cloudrun/Dockerfile -t cognigy-tts-local-test .
docker run --rm -p 8080:8080 cognigy-tts-local-test
```

## Configuration

| Runtime variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `HTTP_PORT` or `8080` | HTTP listener |
| `FISH_URL` | `https://api.fish.audio/v1/tts` | Upstream POST destination |
| `FISH_MODEL` | `s3-pro` | Model for a bare voice ID |
| `FISH_TIMEOUT_MS` | `30000` | Wait for the first non-empty PCM chunk |
| `FISH_STREAM_TIMEOUT_MS` | `115000` | Independent total deadline, including response writes |
| `FISH_MAX_BUFFER_BYTES` | `8388608` | Buffered PCM per request (502 on overflow) |
| `FISH_MAX_TOTAL_BUFFER_BYTES` | `209715200` | Buffered PCM across one process (503 on overflow) |
| `LOGLEVEL` | `info` | Pino log level |

The process keeps the original PCM chunks and writes them with backpressure.
At the defaults, the memory estimate is
`20 x 8 MiB x 1.25 + ~100 MiB RSS ~= 300 MiB < 512 MiB`. The multiplier
allows for overhead. The independent 200 MiB budget counts buffered PCM only.
Revisit both limits when increasing concurrency. Keep the total deadline below
the Cloud Run timeout. After audio starts, failures close the connection.

Application logs contain operational metadata and validated upstream trace and
error identifiers. Keep credentials and private text out of URLs, which may
appear in infrastructure access logs.

## Deploy and roll back

Enable Cloud Build, Artifact Registry and Cloud Run. Provision a Docker
repository in the service region, a runtime service account and a load balancer
for the default ingress. The build identity needs permission to publish images.
The deployer needs permission to submit builds, deploy the service, configure
invocation access and use the runtime account.

| Deployment variable | Default |
| --- | --- |
| `GCP_PROJECT_ID` | Required |
| `GCP_REGION` | `us-east4` |
| `CLOUDBUILD_REGION` | Leave unset for the gcloud build region default |
| `SERVICE_NAME`, `ARTIFACT_REPO` | `cognigy-tts` each |
| `RUNTIME_SA` | `${SERVICE_NAME}-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com` |
| `MIN_INSTANCES`, `MAX_INSTANCES` | `0`, `10` |
| `CONCURRENCY`, `MEMORY`, `CPU`, `TIMEOUT` | `20`, `512Mi`, `1`, `120` seconds |
| `INGRESS` | `internal-and-cloud-load-balancing` |
| `ALLOW_UNAUTHENTICATED`, `DISABLE_DEFAULT_URL` | `true`, `true` |

Run from the repository root. Cloud Run allows invocation through the configured
ingress. Synthesis still requires the caller's Fish token. The script tags the
image with the full Git SHA and requires a clean tree. Use `ALLOW_DIRTY=1` for
a local preview. An actual dirty build could reuse a tag for different source.

```sh
export GCP_PROJECT_ID=example-project
ALLOW_DIRTY=1 deploy/cloudrun/deploy.sh --dry-run
deploy/cloudrun/deploy.sh
```

The script prints the latest ready revision and a rollback command. Check the
target revision before routing all traffic to it, especially after a traffic
split. To select a different previous revision, set `PREVIOUS_REVISION` and run

```sh
gcloud run revisions list --service "${SERVICE_NAME:-cognigy-tts}" \
  --project "$GCP_PROJECT_ID" --region "${GCP_REGION:-us-east4}"
gcloud run services update-traffic "${SERVICE_NAME:-cognigy-tts}" \
  --project "$GCP_PROJECT_ID" --region "${GCP_REGION:-us-east4}" \
  --to-revisions="${PREVIOUS_REVISION:?Choose a revision}=100"
```
