# Simplifications & decisions: faster felt startup, Kata, OpenShift-native features, dynamic models

Everything below keeps the invariants from the handover deck. The theme:
**fewer moving parts, no new machinery.**

---

## 1. Reducing the *felt* startup time (warm pool dropped)

The warm pool stays dormant (`WARM_POOL_SIZE=0` default — one env var if you
ever revisit it). Felt latency comes from four independent costs; fix them in
this order, biggest lever first:

| Lever | Cost | Effect |
|---|---|---|
| **Fast storage class for the PVC** | a storage-class decision, zero code | PVC attach is usually the single largest cold-start chunk (5–20 s). A Ceph-RBD-class or local-path class cuts it hard. |
| **Pre-pulled images on every node** | `imagePullPolicy: IfNotPresent` (already the default behavior once images are local) + one optional preloader DaemonSet | removes pull time entirely after first use; no new code |
| **Portal progress page** | ~20 lines in portal.py | perceived latency: stream real steps ("attaching your volume… starting workspace…") instead of a silent redirect — the cheapest UX win |
| **Session replay cost** | enable compaction/retention defaults | DSH replays the session JSONL on resume; huge unpruned sessions make restore slower — compaction keeps the active surface small |
| **Idle-timeout knob** | already per-user (`spec.idleTimeoutMinutes`) | a user who hates cold starts raises their own timeout; the default stays 30 min |

Realistic result: cold start ≈ 10–20 s, of which the portal progress page
makes the user see continuous progress. That is usually "fast enough"
without any warm state.

---

## 2. Kata as the runtime (OpenShift Sandboxed Containers)

For *agents* Kata is the right instinct: the dsh container is the component
that runs **model-written code**, so a VM boundary around it is defense in
depth beyond the NetworkPolicy.

Setup (one operator, one line per pod):

1. OperatorHub → install **OpenShift sandboxed containers** operator →
   create a `KataConfig` (installs the `kata` RuntimeClass on the nodes).
2. In the user pod spec:
   ```yaml
   spec:
     template:
       spec:
         runtimeClassName: kata    # ← the whole change
   ```
   (added to `manifests/05-deployment.yaml`, commented until the operator is
   installed — the pod will not schedule without the RuntimeClass.)

What changes / what does not:

- **Unchanged**: NetworkPolicy/EgressFirewall apply normally, Route/WebSocket
  fine, PVC works (overlay/RBD-class volumes; avoid NFS with Kata), the
  operator's `exec cat` for the idler state still works.
- **Costs**: +~2–4 s pod boot (slightly longer cold start), +~160 Mi memory
  per pod, slight CPU overhead. Size the nodes for it.
- **Verdict**: recommended for the dsh container's pod — the isolation
  benefit for agent workloads outweighs ~2 s. Keep oauth2-proxy/egress in
  the same pod (they are all in the one Kata VM; fine).

---

## 3. What OpenShift gives you for free (drop parts of the design)

| OpenShift feature | Replaces | Decision |
|---|---|---|
| **Built-in OAuth server + LDAP identity provider** (AD federation) | Keycloak, entirely | Strong candidate: OAuth → *User federation → Add LDAP provider (Active Directory)*; oauth2-proxy then uses `--provider=openshift` with an SA for token review. Drops the Keycloak install + realm. Tradeoff: cluster-scoped IdP and different group-claim handling — verify `--allowed-group` against OpenShift group sync (LDAP group sync via the group-sync operator). |
| **Bound ServiceAccount tokens (audience-scoped)** | per-user Keycloak egress clients + Secrets | Strong candidate (Tier-B lite): the operator creates SA `dsh-egress-<user>` at onboarding; the egress sidecar requests a bound token from the TokenRequest API with `audiences: [kong]` at boot; Kong validates via the API server's service-account-token JWKS (paste the signer key into the `jwt` consumer, or Enterprise OIDC with the API server's `jwks_uri`). Identity: token `sub` = `system:serviceaccount:dsh-apps:dsh-egress-alice` ↔ the CR that created it. Removes the Keycloak client management *and* the Secrets. |
| **EgressFirewall** (OVN-Kubernetes) | the egress NetworkPolicy | Simpler mental model — one namespace-wide object: allow DNS + Kong, final deny-all rule. Keep the ingress NetworkPolicy (EgressFirewall is egress-only). Drop-in alternative in `manifests/07-networkpolicies.yaml`. |
| **OpenShift GitOps (ArgoCD)** | console-typed objects | already in the plan (`scale/argocd-applicationset.yaml`) |
| **Knative/Serverless scale-to-zero** | the operator's idle timer | **Rejected for this shape**: Knative does queue-while-starting + scale-to-zero, but per-user revisions, WS long-lived sessions, sidecars and per-user PVCs fight it. The explicit operator is simpler and matches the PVC ownership. |

If you adopt the two "strong candidates", the IdP layer shrinks to: OpenShift
OAuth (AD via LDAP) + group sync, oauth2-proxy `--provider=openshift`, and
per-user bound tokens for Kong. That deletes Keycloak, the kcadm script, and
the per-user Secret handling from the example — verify those two integration
points (group claim for `--allowed-group`, Kong offline validation of the SA
token JWKS) before switching.

---

## 4. Dynamic model list at runtime via Kong — already works

Grounded in the installed providers guide:

- **Fetch available models** (Settings → Models → custom provider → Model
  catalog) sends `GET {baseURL}/models` using the provider's saved key.
- Our chain forwards that request unchanged: DSH → `127.0.0.1:3128` (nginx,
  1:1 path, JWT injected) → Kong route `/llm/openai` (strip_path) → upstream
  `GET /v1/models`. An upstream that lists models (DeepSeek does) therefore
  answers through Kong.
- So the model list is **dynamic at runtime with zero extra code**:
  open the provider in Settings → **Fetch available models** → tick the
  models Kong serves → Update list. "Configured models the endpoint does not
  list stay", so hand-pinned models survive.
- Two more runtime mechanisms, both restart-free:
  - **Portal-driven**: DSH's adapters re-read `cordis.patch.yml` on the next
    request (documented) — the portal can sync the model list periodically
    by rewriting the provider's `models` block on the PVC. No restart, ever.
  - **Built-in-provider refresh**: a built-in provider follows the published
    list in the background (~10 min refresh) — but for Kong-fronted gateways
    use a *custom* provider, because built-ins answer from the installed
    catalog even when pointed at a gateway.
- If an upstream has no `/models` endpoint, serve the list from Kong itself
  (a static route returning an OpenAI-style `{"data": [...]}`) — the only
  Kong-side addition this feature ever needs.
- Verify in one line from a pod:
  `curl -s http://127.0.0.1:3128/llm/openai/v1/models | head -c 400`
