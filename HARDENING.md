# Hardening review: what to simplify, what to harden, what remains

"Absolutely safe" does not exist; what exists is a **bounded, monitored,
least-privilege system**. This review makes the boundary explicit and cheap.
Two principles throughout: *deleting* an attack surface beats hardening one,
and the agent (model-written code) is the principal to design against.

Two hardenings are already implemented in this repo (see "Done now" below).

---

## A. Simplify — delete attack surface

| # | Change | Why it is a security win |
|---|---|---|
| A1 | **Turn generic HTTP egress OFF by default** — remove the squid sidecar + `HTTPS_PROXY` unless web fetch/search is actually needed | The pod then has exactly **one** egress path: nginx `/llm/*` → Kong. No CONNECT tunnels, no per-pod-identity class, no second proxy to patch. Re-enable per decision, never by default. |
| A2 | **The pod-side JWT is identity, not a path capability** (revised) | The user wanted *all* APIs through Kong (LLMs, MCP servers, company services) — so nginx forwards everything to the Kong **data plane**, and per-route policy (ACLs, quotas, guardrails) is enforced in Kong, once, centrally. The boundary that remains: the data plane only exposes configured routes and **never** the admin/management API (separate listener; guard it). Pod-side path allowlists would only add per-pod config drag for every new API type. |
| A3 | **Adopt OpenShift OAuth + bound SA tokens** (SIMPLIFY.md §3) | Deletes Keycloak, the kcadm script and per-user Secrets — fewer credential stores to protect. The egress token becomes an audience-restricted bound SA token (`aud=kong`) minted per pod boot. |
| A4 | **Pin images by digest**, minimal bases, no shells/package-managers in the final dsh image beyond what it needs | Supply chain is a top-3 real risk; digests make the fleet reproducible and the audit meaningful. |
| A5 | **One Kong route per protocol actually used** — delete the `internal-api` example route if unused | Every route is a policy decision; an unused route is an unowned one. |
| A6 | **Keep the portal stateless and tiny** — it stores no credentials, holds no state beyond the in-memory OIDC state map | Smallest possible standing attack surface for the internet-facing component. |

## B. Harden — cheap, high-value additions

| # | Change | Notes |
|---|---|---|
| B1 | **Org-default approval policy for the agent** | Verified fact: DSH's `ApprovalPolicy` is `'ask' \| 'never'`, and the permission-presets service sets a composition default (`approval` + `sandbox`). Ship the org default as `ask` + sandboxed file policy via the agent preset — the agent then asks before executing commands by default, per-session override stays possible. Keys: `docs/config-catalog.md` (PermissionPresetService). |
| B2 | **Kong as the content-policy enforcement point** | The architectural payoff of "only via Kong": conversation content reaches the model provider **by design** — that is the product. Kong (Enterprise AI plugins: prompt guards / PII redaction) can scan/redact request bodies centrally. Decide the org policy there, once — not per pod. |
| B3 | **Encryption at rest** | etcd encryption (OpenShift: API server `encryption` patch), encrypted PVCs (storage class with volume encryption), encrypted backups/snapshots. Session JSONLs contain everything the user ever typed. |
| B4 | **Launch-token hygiene** (verify + constrain) | The `dsh web:` URL is a process credential in the pod log. Keep pod logs out of central aggregation (or redact the line in the collector); verify whether the token is single-use/short-lived in the installed version and document the answer; the portal re-reads it fresh per start (already). |
| B5 | **oauth2-proxy session hardening** | Short session TTL (≤ working day), rotate the cookie secret on schedule, keep `--cookie-secure` + SameSite=lax (already), group check enforced in the portal too (already). |
| B6 | **Kong namespace hardened like production** | Kong is the single trust anchor: admin API on loopback/RBAC only, own NetworkPolicy for its egress to upstreams, its own Kata decision, access logs → SIEM with the per-user claim. |
| B7 | **Audit trail** | API-server audit for `pods/exec` (note: the idler's `exec cat` is the same verb — filter it, don't deafen the SIEM), Kong access logs (user identity per call), portal login audit. |
| B8 | **DNS exfiltration — the known residual channel** | Model-written scripts get no proxy variables and NetworkPolicy denies direct egress — **but DNS to the cluster resolver is allowed**, and a malicious script can encode data in DNS queries. Options: (a) accept + alert on DNS anomaly (network observability), (b) restrict CoreDNS forwarding policies, (c) Kata + no external resolvers. Decide explicitly; do not pretend the channel is closed. |
| B9 | **mTLS pod→Kong (optional second factor)** | Only if an org mesh exists; otherwise JWT + TLS-verify + path restriction stands. Do not add a mesh just for this. |
| B10 | **SCC/containment details** | `restricted-v2` SCC (no privilege escalation, seccomp `RuntimeDefault`, dropped caps — OpenShift defaults), Kata for the dsh pod (decided), container resource limits (present). |

## C. Already implemented in this pass

- **Portal PKCE (S256)** added to the authorization-code flow (was a TODO);
  `code_verifier` travels with the state map, challenge goes to the IdP.
- **A2 revised**: nginx forwards everything to the Kong data plane (the JWT
  is identity, not a path capability) — see `kong/ALL-APIS-THROUGH-KONG.md`
  for the pattern and the DNS/IP decision.

## D. Residual risks — the honest list

1. **DNS exfiltration** (B8) — closed only by policy decision, not by default.
2. **Kong as single trust anchor** — compromise of Kong compromises
   attribution and content policy for everyone; treat its namespace as prod.
3. **Conversation content reaches the model provider** — inherent to the
   product; the mitigation is organizational (provider contract) plus B2.
4. **The launch token in pod logs** (B4) — bounded by RBAC + log handling;
   verify token lifetime in the installed DSH version.
5. **Supply chain & insiders** — A4 + the portal's minimal RBAC bound these;
   they never reach zero.

## E. Priority

| Now (free) | Next (decisions) | Accept + monitor |
|---|---|---|
| A2, C (done) | A1 (feature call: web fetch/search) | B8 DNS policy |
| A4 pin digests | A3 IdP switch (verify 2 integration points) | B2 guardrails scope |
| B1 org-default `ask` preset | B3 encryption-at-rest rollout | D3 provider contract |
| B5 session TTLs | B6 Kong prod-hardening | B4 token-lifetime verify |
