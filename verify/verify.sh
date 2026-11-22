#!/bin/sh
# Acceptance tests (deck slide 16). Run from a machine with `oc` logged in,
# or follow the console hints in the comments. Expected user: alice.
set -euo pipefail

NS=dsh-apps
USER=alice
ROUTE_HOST=dsh-${USER}.apps.example.com
POD=$(oc get pod -n "$NS" -l "dsh.user=${USER}" -o jsonpath='{.items[0].metadata.name}')

echo "== 1. login flow: unauthenticated request must redirect to AD =="
code=$(curl -s -o /dev/null -w '%{http_code}' "https://${ROUTE_HOST}/oauth2/start")
echo "oauth2/start -> HTTP ${code} (expect 302/303 to the IdP)"

echo "== 2. persistence: delete the pod, portal restarts it, sessions survive =="
oc delete pod -n "$NS" "$POD"
oc wait -n "$NS" --for=condition=ready -l "dsh.user=${USER}" pod --timeout=300s
echo "open https://portal-dsh.apps.example.com/dsh — expect a FRESH deep-link"
echo "and the previous sessions in the DSH UI (JSONL replay from the PVC)."

echo "== 3. egress lockdown from inside the user pod =="
oc exec -n "$NS" "$POD" -c dsh -- \
  sh -c 'curl -s -m 5 -o /dev/null -w "%{http_code}\n" https://example.com || echo BLOCKED'
# expect: BLOCKED / timeout (NetworkPolicy default-deny; no proxy vars on purpose)
oc exec -n "$NS" "$POD" -c dsh -- \
  sh -c 'curl -s -m 10 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3128/llm/openai/v1/models'
# expect: a Kong answer (401 without auth would be wrong; nginx injects the JWT)

echo "== 4. identity at Kong =="
echo "Check Kong's access log: the /llm/openai hit must carry the JWT consumer"
echo "claim mapped to ${USER} and no anonymous hits. With deck:"
#   deck gateway dump | grep -A5 rate-limiting   # quota counters per consumer

echo "== 5. user isolation =="
echo "User A's pod must not reach user B's pod:"
POD_B=$(oc get pod -n "$NS" -l "dsh.user=bob" -o jsonpath='{.items[0].metadata.name}')
BIP=$(oc get pod -n "$NS" "$POD_B" -o jsonpath='{.status.podIP}')
oc exec -n "$NS" "$POD" -c dsh -- \
  sh -c "curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://${BIP}:8080/ping || echo BLOCKED"
# expect: BLOCKED (no ingress rule allows pod-to-pod)

echo "== 6. script probe: model-written scripts get no proxy by design =="
oc exec -n "$NS" "$POD" -c dsh -- sh -c 'env | grep -ci proxy || true'
# bash tool children inherit HTTPS_PROXY=3129 — but a script the MODEL writes
# runs without proxy vars; NetworkPolicy then blocks direct egress (test 3).
