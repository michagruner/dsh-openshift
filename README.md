# DSH on OpenShift — the full recipe

A concrete, deployable recipe for running [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) (DSH) on OpenShift with:

- **AD/OIDC login** on a portal → per-user pod → **PVC-persisted sessions** → **Kong-only egress** with per-user identity attribution
- **Scale-to-zero**: no running pod by default, spin-up on login, down after idle
- **All APIs through Kong**: LLMs, MCP servers, internal company services — per-request identity, quotas, audit
- An optional **brand skin** (palette, fonts, logo, name) via a DSH client plugin
- Production scaling: **DshUser CRD + operator + GitOps**, network policies, hardening review

## Start here

| Doc | What it covers |
|---|---|
| [README.md](README.md) | Component map + apply order |
| [SIMPLIFY.md](SIMPLIFY.md) | Felt-startup levers, Kata runtime, OpenShift-native simplifications, dynamic model list via Kong |
| [HARDENING.md](HARDENING.md) | Security review: what to delete, what to harden, honest residual risks |
| [kong/ALL-APIS-THROUGH-KONG.md](kong/ALL-APIS-THROUGH-KONG.md) | Routing all APIs through Kong + the configurability table |
| [kong/API-CATALOG.md](kong/API-CATALOG.md) | How DSH learns its per-user API surface |
| [kong/SCALE-1000-USERS.md](kong/SCALE-1000-USERS.md) | Kong at organisation scale (1000 users) |
| [scale/README-scaling.md](scale/README-scaling.md) | DshUser CRD, operator, GitOps — the control plane |
| [scale/idle-lifecycle.md](scale/idle-lifecycle.md) | Scale-to-zero lifecycle design |
| [scale/ONE-GROUP-RECIPE.md](scale/ONE-GROUP-RECIPE.md) | One AD group → portal login → per-user pod |
| [kong/OPTION-B-MCP-GATEWAY.md](kong/OPTION-B-MCP-GATEWAY.md) | Identity-filtering MCP gateway behind Kong |

## Architecture

```
Browser ──HTTPS──▶ OpenShift Route (TLS edge)
                      │
                      ▼
        ┌─────────── User pod (1 per user) ────────────┐
        │ oauth2-proxy  →  idler  →  dsh (loopback)    │
        │   (AD/OIDC)      (activity)   (web GUI)       │
        │ egress sidecar (nginx→Kong, squid allowlist) │
        └──────────────┬───────────────────────────────┘
                       │ NetworkPolicy: only Kong + DNS
                       ▼
                    Kong (JWT validation, per-user quotas)
                       ▼
              LLM APIs / MCP / company services
```

## Layout

```
├── manifests/          OpenShift YAML (namespace → secrets → PVC → pod → netpol → route)
├── dsh-image/           DSH container (Dockerfile, entrypoint, idler)
├── dsh-board-image/    Board-work image (+ LibreOffice, fonts, python-pptx)
├── dsh-brand-plugin/    Brand skin plugin (palette, fonts, logo, name slots)
├── egress-image/       Egress sidecar (nginx + squid)
├── brand-web/          Corporate-styled landing page (portal front)
├── kong/               Kong declarative config + scaling docs + MCP gateway
├── portal/             Portal app (OIDC login, provisioning, launch-token handoff)
├── idp/                Keycloak setup (clients, per-user egress credentials)
├── mcp-gateway/        Identity-filtering MCP gateway (Option B)
├── scale/              DshUser CRD, operator, GitOps, lifecycle
├── dsh-config/         DSH provider configuration reference
├── verify/             Acceptance tests
├── SIMPLIFY.md         Simplifications & decisions
└── HARDENING.md        Security review & residual risks
```

## Prerequisites

- OpenShift 4.x cluster with OVN-Kubernetes (NetworkPolicy, EgressFirewall)
- Kong (OSS or Enterprise) installed
- Keycloak (or OpenShift built-in OAuth with AD LDAP federation)
- A container registry for the images

## License

Use at your own risk. All branding placeholders are deliberately neutral —
replace with your own assets. Only use trademarks you own or have licensed.
