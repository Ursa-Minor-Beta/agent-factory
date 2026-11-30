#!/usr/bin/env bash
# End-to-end test of human nodes against a running server.
# Usage: API_KEY=af_live_... ./run.sh [approve|reject]   (BASE_URL defaults to http://localhost:3000)
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
CHOICE="${1:-approve}"
DIR="$(cd "$(dirname "$0")" && pwd)"
auth=(-H "X-API-Key: ${API_KEY:?set API_KEY}" -H "Content-Type: application/json")

echo "== Create agent"
AGENT_ID=$(curl -sf "${auth[@]}" -X POST "$BASE_URL/api/agents" -d @"$DIR/agent.json" | jq -r '.data.id')
echo "agentId=$AGENT_ID"

echo "== Start run"
RUN_ID=$(curl -sf "${auth[@]}" -X POST "$BASE_URL/api/agents/$AGENT_ID/chat/start" \
  -d '{"input": {"customer": "Alice", "amount": 42}, "incognito": true}' | jq -r '.data.runId')
echo "runId=$RUN_ID"

echo "== Follow events in the background (stays open across the pause)"
curl -sN "${auth[@]}" "$BASE_URL/api/runs/$RUN_ID/events" | sed 's/^/   [sse] /' &
SSE_PID=$!
trap 'kill $SSE_PID 2>/dev/null || true' EXIT

echo "== Wait for the pause"
for _ in $(seq 1 30); do
  [[ "$(curl -sf "${auth[@]}" "$BASE_URL/api/runs/$RUN_ID" | jq -r '.data.status')" == "waiting" ]] && break
  sleep 1
done

echo "== Run while waiting"
curl -sf "${auth[@]}" "$BASE_URL/api/runs/$RUN_ID" \
  | jq '.data | {status, waitingFor, nodes: (.nodeStates | map_values(.status))}'

REQ_ID=$(curl -sf "${auth[@]}" "$BASE_URL/api/runs/$RUN_ID" | jq -r '.data.waitingFor[0].id')
echo "requestId=$REQ_ID"

echo "== Invalid choice (expect 400)"
curl -s "${auth[@]}" -X POST "$BASE_URL/api/runs/$RUN_ID/human-input/$REQ_ID" -d '{"choice": "maybe"}' | jq -c '.error'

echo "== Answer: $CHOICE"
curl -sf "${auth[@]}" -X POST "$BASE_URL/api/runs/$RUN_ID/human-input/$REQ_ID" \
  -d "{\"choice\": \"$CHOICE\", \"data\": {\"note\": \"checked by script\"}}" | jq -c '.data.status'

echo "== Second answer (expect 409)"
curl -s "${auth[@]}" -X POST "$BASE_URL/api/runs/$RUN_ID/human-input/$REQ_ID" -d "{\"choice\": \"$CHOICE\"}" | jq -c '.error'

echo "== Wait for completion"
for _ in $(seq 1 30); do
  RUN=$(curl -sf "${auth[@]}" "$BASE_URL/api/runs/$RUN_ID")
  STATUS=$(echo "$RUN" | jq -r '.data.status')
  [[ "$STATUS" == "running" ]] || break
  sleep 1
done
echo "$RUN" | jq '.data | {status, error, output: .nodeStates.output.output, nodes: (.nodeStates | map_values(.status))}'
sleep 1 # let the SSE stream print its 'done'
