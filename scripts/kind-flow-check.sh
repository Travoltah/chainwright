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

bootstrap=$(kubectl -n "$ns" get secret "$release-chainwright" -o jsonpath='{.data.bootstrap-token}' | base64 -d)
token=$(curl -fs -X POST "$api/v1/tokens" -H "Authorization: Bearer $bootstrap" -H 'content-type: application/json' \
  -d '{"name": "kind-check", "role": "admin"}' | jq -r .token)
auth="Authorization: Bearer $token"

# A project with its flows in the shared folder, and a flow that calls the API's own health check from the worker.
kubectl -n "$ns" exec "deploy/$api_service" -c api -- mkdir -p /data/flows/kind
curl -fs -X POST "$api/v1/projects" -H "$auth" -H 'content-type: application/json' \
  -d '{"slug": "kind", "name": "Kind check", "flowsPath": "kind"}' > /dev/null
curl -fs -X PUT "$api/v1/projects/kind/environments/cluster" -H "$auth" -H 'content-type: application/json' \
  -d "{\"env\": {\"apiUrl\": \"http://$api_service:3000\"}}" > /dev/null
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
jq -n --arg c "$flow" '{file: "health.flow.yaml", content: $c}' \
  | curl -fs -X PUT "$api/v1/projects/kind/flows/source" -H "$auth" -H 'content-type: application/json' -d @- > /dev/null

id=$(curl -fs -X POST "$api/v1/projects/kind/runs" -H "$auth" -H 'content-type: application/json' \
  -d '{"paths": ["health.flow.yaml"], "environment": "cluster", "wait": true}' | jq -r .id)
run=$(curl -fs "$api/v1/runs/$id" -H "$auth")
echo "$run" | jq '{id, status, steps: [.steps[]? | {stepId, status}]}'
status=$(echo "$run" | jq -r .status)
if [ "$status" != passed ]; then
  echo "$run" | jq .
  echo "The flow run through the API on kind ended $status; it must pass."
  exit 1
fi
echo "The flow run through the API on kind passed."
