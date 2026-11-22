# How DSH learns which APIs a user may use

The direct answer: **DSH never asks Kong.** Its visible API surface is entirely
driven by its own configuration — the model picker lists the *providers*, the
tool list lists the *MCP connections*, and skills come from installed bundles.
So "which APIs are available for that user" must be **rendered into DSH's
config** from the system of record — Kong, where the per-user allowlist lives
as routes + ACL groups.

## The three config surfaces (what the user sees)

| DSH surface | Driven by | Config location | Change latency |
|---|---|---|---|
| Model picker | provider rows in `cordis.patch.yml` | per-user PVC | **hot** — adapters re-read per request (documented) |
| Tools (`mcp__…`) | `@deepseek-ai/dsh-mcp-client` rows (remote: `transport: streamable-http`, `url`) | same patch file | on MCP reload / new sessions (documented trigger points) |
| Skills | installed bundles / agent preset | profile-level, org-managed | per bundle change |

The one exception: **models** are the only API class DSH discovers
natively at runtime ("Fetch available models" → Kong → upstream `/models`).
Everything else must be pushed in.

## Option A (recommended): the operator renders the user's slice

**System of record = Kong**: every route declares which AD groups may use it
(`acl` plugin `allow: [group…]`). The operator bridges:

```
Kong routes (KIC CRs / declarative)  ──┐
                                       ├─► operator ──► user's cordis.patch.yml
DshUser CR  spec.groups (from IdP)  ──┘          (providers + MCP rows)
```

1. **The portal stamps the user's AD groups** onto the DshUser CR at login
   (from the token's `groups` claim — it already has the token).
2. **The operator computes the intersection** (routes whose ACL groups
   intersect the user's groups) and renders the matching rows:
   - LLM provider rows: standard for everyone; model lists via Kong discovery.
   - One MCP row per allowed server route:

```yaml
# appended to $DSH_HOME/profiles/web/cordis.patch.yml by the operator
- insert:
    - id: mcp-jira
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: jira
        transport: streamable-http
        url: http://127.0.0.1:3128/mcp/jira      # nginx injects the user JWT
        headers: {}
```

3. **Visibility**: what the user sees in DSH — model picker + `mcp__…` tools —
   *is* the catalog. No extra UI needed; optionally also render a plain
   "your available APIs" skill/document for humans.
4. **Change behavior**: provider rows hot-reload per request. MCP rows take
   effect at the next MCP reload (or a scale 0→1 cycle, which our lifecycle
   makes cheap). Do not restart a pod under a user to apply a new MCP row.

Ownership model: render-once-at-provisioning (user owns edits afterwards) or
operator-managed (re-rendered on change; user edits get overwritten) — pick
one, per the note in ALL-APIS-THROUGH-KONG.md.

## Option B (fewer moving parts at scale): one MCP gateway behind Kong

Instead of rendering N MCP rows per user, run **one MCP aggregator/gateway
service** behind a single Kong route. The user gets exactly ONE MCP
connection (`…/3128/mcp/catalog`); the gateway receives every tool call with
the user's JWT (injected by nginx) and serves only the tools that identity
may use.

- Pros: zero per-user config rendering for MCP; tool sets change dynamically
  without touching DSH config; per-user tool audit still flows through Kong.
- Cons: one more service to run and trust; the gateway becomes part of the
  policy surface (it must enforce the JWT→tools mapping, not just proxy).
- Fits the "absolutely safe" goal only if the gateway treats Kong's verdict
  as authoritative — e.g., Kong returns the user's ACL groups in a verified
  header, and the gateway serves tools accordingly.

## Recommendation

Start with **Option A** (explicit, auditable, no new service); move MCP
traffic to **Option B** when the number of MCP servers × users makes per-user
rendering noisy. Models need no bridge either way — discovery through Kong is
native.
