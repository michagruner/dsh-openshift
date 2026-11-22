# Option B — the MCP catalog gateway, implemented securely

## Goal

One MCP endpoint for every DSH user. The user configures exactly one MCP
connection; the gateway serves only the tools that identity may use. Tool
sets change without touching DSH config; every call is Kong-audited with the
user's identity.

## Trust chain (the part that must be exact)

```
DSH → nginx :3128 (+ Authorization: Bearer <user JWT>, injected)
    → Kong  (validates JWT, ACL/route check, rate limit)     [1st gate]
    → gateway (validates the JWT AGAIN + group→tool map)      [2nd gate]
    → upstream MCP server (gateway-held credentials)          [3rd gate]
```

Non-negotiable rules:

1. **The gateway never trusts identity headers.** It re-validates the JWT
   itself (JWKS, audience `kong`). "Kong already checked" is not a security
   boundary — headers can be misrouted by config mistakes.
2. **Only Kong can reach the gateway.** NetworkPolicy ingress: allow from the
   Kong namespace, deny all else. A user pod (or the internet) cannot even
   connect to the gateway directly, which kills the classic
   header-injection pitfall regardless of rule 1.
3. **Authorization is declarative and audited**: a ConfigMap/Git file maps
   `upstream → required AD groups`. No per-user state in the gateway.
4. **The gateway holds upstream credentials, never the user pod.** Jira PATs
   etc. live in the gateway's Secrets. This is the security *win* of B — but
   it makes the gateway a target: treat its namespace as production (Kata,
   minimal image, read-only rootfs).
5. **No cross-user state.** Tool *metadata* may be cached per upstream (not
   per user); tool *results* are never cached. A user's data never shapes
   another user's response.
6. **Revocation latency = token TTL**, unless you add introspection: with
   JWKS-only checks, a group change in AD takes effect at the next token
   mint (next pod boot / token refresh). For near-real-time revocation, add
   an **introspection call per request** (or cached 5 min) against the IdP's
   introspection endpoint — ~50 ms per tool call, acceptable for tools.
   Kong's ACL layer already revokes per request (route level) in parallel.

## Why a thin custom gateway instead of an off-the-shelf one

- MCP has **no standardized identity propagation** yet (the auth spec work
  assumes OAuth flows between client and server — the wrong shape here: our
  client is DSH, the identity issuer is your IdP, and Kong is in between).
- Existing open-source MCP proxies/gateways (e.g. transport-bridging
  `mcp-proxy` projects, IBM's `mcp-contextforge-gateway`) are worth an
  evaluation round — but multi-tenant *header-identity* authorization with
  group filtering is exactly the piece most of them do not do. The dependable
  path is ~250 lines against plain JSON-RPC (MCP streamable-http is
  JSON-RPC over POST), using only FastAPI + httpx + PyJWT — all
  permissively licensed, all maintained.
- Small code you own beats a big proxy you misconfigure. The skeleton in
  `mcp-gateway/` is the starting point, not production: add tests for the
  authorization matrix (every tool × every group), batch handling, and SSE
  streaming before shipping.

## What the skeleton implements (`mcp-gateway/gateway.py`)

- `POST /mcp` (JSON-RPC): `initialize` (capabilities: tools),
  `tools/list` (merges every allowed upstream's tools, prefixed `srv__`),
  `tools/call` (re-checks authorization, forwards to the owning upstream,
  returns the result), `ping`, notifications → 202.
- JWT: RS256 via JWKS, audience check, `groups` claim extraction; optional
  cached introspection for revocation.
- `tools.yaml` (ConfigMap, Git-versioned): `upstream → url + required groups
  + optional upstream auth headers (from the gateway's own Secrets)`.

## Wiring

- Kong route `paths: [/mcp/catalog]` → Service `mcp-gateway:8080`.
- DSH: one MCP connection — `url: http://127.0.0.1:3128/mcp/catalog`
  (`transport: streamable-http`), no headers (nginx injects the JWT).
- NetworkPolicy: gateway ingress from Kong namespace only; gateway egress
  only to its upstreams + DNS.
- Audit: gateway logs one JSON line per call (user, groups, tool, upstream,
  outcome) → SIEM; Kong logs the request independently.

## What still needs real work before production

1. SSE/streaming tool results (skeleton is request/response only).
2. JSON-RPC batching (MCP allows batch arrays; skeleton handles single).
3. Upstream health handling and timeouts per tool (some tools run minutes —
   set the nginx/Kong/gateway timeouts to the slowest legitimate tool).
4. Load tests: tool *metadata* caching protects the upstreams from
   per-user `tools/list` storms; verify it does.
5. The authorization test matrix (tool × group) in CI — the one test that
   must never regress.
