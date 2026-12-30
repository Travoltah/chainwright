#!/usr/bin/env bash
# Run by the CI job "kubernetes" (build plan 22.1b) once the Helm chart is installed on kind with
# deploy/helm/chainwright/ci/kind-values.yaml: saves a flow through the API, runs it in the orchestrator's worker and
# requires it to pass. Needs kubectl, curl and jq. NAMESPACE and RELEASE name the install (chainwright, cw).
set -euo pipefail
ns=${NAMESPACE:-chainwright}
release=${RELEASE:-cw}
api_service="$release-chainwright-api"
api=http://127.0.0.1:3000

kubectl -n "$ns" port-forward "svc/$api_service" 3000:3000 > "${RUNNER_TEMP:-/tmp}/port-forward.log" 2>&1 &
forward_pid=$!
trap 'kill "$forward_pid" 2> /dev/null || true' EXIT
for _ in $(seq 1 30); do curl -fs "$api/health" > /dev/null && break; sleep 2; done
curl -fs "$api/health" > /dev/null || { echo "The API did not answer through port-forward"; cat "${RUNNER_TEMP:-/tmp}/port-forward.log"; exit 1; }

# Calls the API and prints its answer; on an error status, prints the status and the answer and stops.
call() {
  local method=$1 path=$2 token=$3 body=${4:-}
  local out status
  out=$(mktemp)
  status=$(curl -s -o "$out" -w '%{http_code}' -X "$method" "$api$path" -H "Authorization: Bearer $token" \
    -H 'content-type: application/json' ${body:+--data-binary "$body"})
  if [ "$status" -ge 400 ]; then
    echo "$method $path answered $status:" >&2
    cat "$out" >&2
    echo >&2
    exit 1
  fi
  cat "$out"
}

bootstrap=$(kubectl -n "$ns" get secret "$release-chainwright" -o jsonpath='{.data.bootstrap-token}' | base64 -d)
token=$(call POST /v1/tokens "$bootstrap" '{"name": "kind-check", "role": "admin"}' | jq -r .token)

# A project with its flows in the shared folder, and a flow that calls the API's own health check from the worker.
kubectl -n "$ns" exec "deploy/$api_service" -c api -- mkdir -p /data/flows/kind
call POST /v1/projects "$token" '{"slug": "kind", "name": "Kind check", "flowsPath": "kind"}' > /dev/null
call PUT /v1/projects/kind/environments/cluster "$token" "{\"env\": {\"apiUrl\": \"http://$api_service:3000\"}}" > /dev/null
flow='flow: Kind check
id: kind.health
steps:
  - id: health
    name: The API answers inside the cluster
    channel: api
    request:
      url: "${env.apiUrl}/health"
    assert:
      status: 200
'
call PUT /v1/projects/kind/flows/source "$token" "$(jq -n --arg c "$flow" '{file: "health.flow.yaml", content: $c, hash: null}')" > /dev/null

id=$(call POST /v1/projects/kind/runs "$token" '{"paths": ["health.flow.yaml"], "environment": "cluster", "wait": true}' | jq -r .id)
run=$(call GET "/v1/runs/$id" "$token")
echo "$run" | jq '{id, status, steps: [.steps[]? | {stepId, status}]}'
status=$(echo "$run" | jq -r .status)
if [ "$status" != passed ]; then
  echo "$run" | jq .
  echo "The flow run through the API on kind ended $status; it must pass."
  exit 1
fi
echo "The flow run through the API on kind passed."
