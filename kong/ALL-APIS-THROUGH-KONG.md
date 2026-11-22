# All APIs through Kong — LLMs, MCP servers, internal services

The requirement: every outbound API call from a user pod goes through Kong —
model calls, internal MCP servers, other company services. Two mechanisms
exist, and they have very different security properties:

| Mechanism | Path | Identity | Kong sees | Use for |
|---|---|---|---|---|
| **Reverse-proxied (explicit endpoints)** | DSH → nginx :3128 → Kong route | per request (JWT header) | method, path, body | everything you can enumerate: LLMs, MCP servers, internal APIs |
| **CONNECT-tunneled (HTTPS_PROXY)** | DSH → squid :3129 → Kong | per pod only | nothing (TLS opaque) | unenumerable traffic (arbitrary web fetch) — keep off by default |

**Route everything through Kong via the FIRST mechanism**: every API you can
name gets an explicit endpoint whose host is the egress sidecar, and the
sidecar forwards to a Kong route. That gives per-request identity, quotas and
audit for the whole API surface — the second mechanism only exists for the
long tail you cannot enumerate, and per HARDENING.md A1 it should stay off
unless needed.

## The three endpoint types (all same chain)

```
DSH → http://127.0.0.1:3128/<route> → nginx (JWT injected) → Kong route → upstream
```

### 1. LLM providers (already configured — `cordis.patch.yml`)

```yaml
- id: llm-pi-ai
  config:
    providers:
      kong-openai:
        api: openai-completions
        baseURL: http://127.0.0.1:3128/llm/openai/v1
        apiKeyEnv: DSH_KONG_MARKER
        models: []          # leave empty + "Fetch available models" -> dynamic
```

### 2. Internal MCP servers

Add the MCP server as an HTTP MCP connection (Settings → MCP, or a
configuration-only MCP bundle) with the **URL through the sidecar**:

```
http://127.0.0.1:3128/mcp/<server-name>
```

Kong route `paths: [/mcp/<server-name>]` → upstream MCP server. Because it is
reverse-proxied, Kong sees every MCP call with the user's identity — per-user
tool-call audit for free.

### 3. Other company services

Any DSH surface that takes a URL (providers, MCP connections, custom tools)
gets a `127.0.0.1:3128/<api>/...` URL backed by a Kong route. The pattern is
identical; there is no fourth mechanism.

## What is configurable where — and when it takes effect

Nothing here is hardcoded in the image. Each layer has a source of truth and
a change latency:

| Layer | Source of truth | Who changes it | When it takes effect |
|---|---|---|---|
| DSH provider endpoints (LLM base URLs) | `$DSH_HOME/profiles/web/cordis.patch.yml` **on the PVC** (Settings → Models writes the same file) | the user at runtime, or the portal/operator at provisioning | **hot** — documented: the adapters re-read the patch on the next request; no restart |
| Model lists | same patch file | user via "Fetch available models" (asks Kong → upstream `/models`) | hot, same mechanism |
| MCP connection URLs | MCP settings (persisted on the PVC) | user at runtime via Settings | applies to new MCP sessions; connections restart cleanly |
| First-boot defaults | `dsh-bootstrap` ConfigMap → copied to the PVC **only if the PVC has no patch yet** | portal/operator at onboarding | per pod boot; the PVC copy is authoritative afterwards (survives restarts) |
| nginx target + JWT injection | pod env (`KONG_UPSTREAM_HOST`, `KONG_JWT`) → rendered at container start | Deployment template / operator | per pod start (config rendered once at boot; zero runtime lookups) |
| Kong routes & policies (which APIs exist, ACLs, quotas) | Kong declarative config / KIC CRs | platform team / GitOps | **immediately, cluster-side** — a new route is callable by every pod as soon as it exists; no pod restart anywhere |
| Egress identity (JWT) | Secret (client credential) or bound SA token request | operator | per pod start |

**The important safety property of this configurability**: a user can freely
point their own provider endpoints anywhere they like — but they cannot
**bypass** the chain. NetworkPolicy makes Kong the only reachable egress, so
whatever URL a user configures still exits through nginx (which injects
*their* identity) and Kong's route policy. Endpoint configurability changes
*which* API is called, never *whether* it is attributed or throttled.

Operational recommendation: the portal/operator renders per-user defaults at
provisioning (first boot), users refine at runtime via Settings (persisted on
their PVC), and the platform team adds new APIs as Kong routes — the two
sides meet when the user adds the matching endpoint. For org-managed
endpoints you can also have the operator re-render the patch on upgrade; the
user's Settings edits would then be overwritten — pick an ownership model
(defaults vs. user-owned) and document it.

## Kong side — policy per route, identity shared

```yaml
services:
  - name: mcp-jira
    protocol: http
    host: jira-mcp.internal.example.com
    port: 80
    routes:
      - name: r-mcp-jira
        paths: [/mcp/jira]
        strip_path: true
    plugins:
      - name: acl            # which consumers may call THIS api
        config:
          allow: [dsh-users-jira]
```

The shared realm credential (or bound SA tokens) validates identity; ACL
groups decide which user may call which API; rate-limiting/guardrails are
route-level. One consumer, N routes, N policies.

## The DNS question — hardcode the Kong IP?

**No — and you almost certainly don't need to.** Count the lookups:

- The model/API path does **zero runtime DNS lookups already**: nginx's
  `proxy_pass https://kong.kong.svc.cluster.local:8443` contains a literal
  hostname, which nginx resolves **once at config load** (start.sh renders
  the config at pod boot) and never again until reload.
- DSH itself never resolves `kong…`: its endpoints point at
  `127.0.0.1:3128` (loopback, always direct).
- The only DNS consumers are the pod boot sequence (resolving nginx's
  literal — via /etc/resolv.conf, cached by the OS) and, if enabled, squid's
  CONNECT allowlist matching (which matches the *authority string*, no
  lookup).

If you still want absolute determinism:

1. **Pin the ClusterIP**: Kubernetes lets a Service declare an explicit
   `spec.clusterIP` inside the service CIDR — pin Kong's once, and even DNS
   disappears from the boot path (nginx can use the IP literal). Tradeoff:
   static IPs make environment promotion and Kong re-creations brittle.
2. **Not this**: hardcoding the IP into DSH endpoints (baseURLs) — that only
   moves the constant around and breaks on any Kong service change.

Recommendation: keep the DNS name (it is the stable contract), accept the
single boot-time lookup, and keep the zero-runtime-lookup property that
already exists. The DNS-exfiltration residual (HARDENING.md B8) is about
arbitrary script lookups, not about this path — it is closed by policy
decision, not by IP pinning.
