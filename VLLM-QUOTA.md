# vLLM quotas in DSH

This deployment keeps vLLM unchanged. Kong and Redis are the quota authority;
a pinned fork of `@goodandready/dsh-opencode-provider` supplies DSH login,
branding, dual-metric display and a 30-second refresh.

## Request path

```text
Browser -> Route -> oauth2-proxy -> DSH -> nginx :3128 -> Kong -> vLLM
                                                  |              |
                                                  +-> Redis <----+
```

The egress sidecar replaces the marker credential with the user's Kong JWT.
The quota plugin accepts identity only from a validated JWT whose `azp` is
`dsh-egress-<user>` and whose issuer matches `expected_issuer`.

Kong exposes three routes:

| Route | Charge |
|---|---|
| `GET /llm/vllm/v1/models` | none |
| `POST /llm/vllm/v1/chat/completions` | request + reserved tokens |
| `GET /dsh/quota/usage` | none; answered by Kong |

## Policy

The example in `kong/kong-scale-1000-users.yaml` is a uniform starting policy.
Change the six limits in **both** `dsh-quota` plugin blocks (chat and status) and
reload Kong; `0` means unlimited.

| Window | Requests | Tokens |
|---|---:|---:|
| epoch-aligned 5 hours | 1,000 | 1,000,000 |
| epoch-aligned 7 days | 5,000 | 5,000,000 |
| epoch-aligned 30 days | 15,000 | 15,000,000 |

Admission requires `stream: true`, `stream_options.include_usage: true`, `n`
absent or `1`, and a positive `max_tokens` no larger than
`max_output_tokens_ceiling`. It atomically reserves:

```text
ceil(raw_body_bytes / input_bytes_per_token)
+ max_tokens
+ template_overhead_tokens
```

The defaults are 3 bytes/token and 1,024 template tokens. They are deliberately
conservative and are not an exact tokenizer preflight.

Kong parses uncompressed SSE in `body_filter`. The nginx sidecar forces
`Accept-Encoding: identity`. A final OpenAI usage chunk settles the reservation
to `prompt_tokens + completion_tokens`. Missing, malformed, aborted or uncertain
usage keeps the full reservation. Proven pre-generation 400/404/422 responses
release it. A timer retries settlement; a reaper charges reservations whose
timer was lost after the reservation TTL. Redis keys use the hash tag
`{dsh-quota:<user>:vllm}`.

Failure behavior is fail-closed: Redis admission failure returns 503, request
exhaustion returns 429/`request_limit_exceeded`, and token exhaustion returns
402/`token_quota_exceeded`. Quota denials include `Retry-After`. Status returns
200 even when exhausted, 503 when Redis is unavailable, and `Cache-Control:
no-store`.

## Build and deploy

1. Build the DSH image from the repository root:
   `podman build -f dsh-image/Dockerfile -t registry.example.com/dsh/dsh-web:0.2.2-vllm.1 .`
2. Install `kong/dsh-quota-plugin/` as a Kong plugin named `dsh-quota` on every
   data-plane node. Its schema is `handler.schema`.
3. Replace the Kong issuer, Redis host and vLLM API-key placeholders. Never
   commit the real vLLM key.
4. Apply `manifests/03-configmaps.yaml`, `manifests/05-deployment.yaml`, and
   `manifests/06-vllm-networkpolicy.yaml` after adjusting names, labels, image
   references, model length and output policy.
5. Set `ownerEmail` on every DshUser. The portal persists it from OIDC and the
   operator emits an exact oauth2-proxy email allowlist. Existing routes must not
   use `--email-domain=*`.

The image vendors the built provider under DSH's global `node_modules`; users do
not install plugins. `/opt/dsh-bootstrap/vllm.patch.yml` is applied with
`--patch` after the PVC profile, preserving unrelated PVC settings. Keep the
ConfigMap copy in sync. Console is disabled and `usageDisplay` is `always`.

## Security prerequisites

- Restrict every DSH Route to its owner with an oauth2-proxy email allowlist.
- Persist `ownerEmail` and stable `ownerSubject`; the portal adds a subject hash
  to a workspace key on collision.
- Block direct vLLM access with NetworkPolicy; only Kong may connect.
- Disable vLLM shared prefix caching, or use a per-user cache salt, so one user
  cannot observe another user's cached prefix timing/content.

## Local verification

```sh
cd dsh-opencode-vllm
npm test
npm run build
npm_config_cache=/tmp/dsh-npm-cache npm run pack:check

cd ..
kong/tests/test-plugin.sh
sh -n dsh-image/entrypoint.sh
python3 -m py_compile portal/portal.py scale/operator.py
```

The Kong test starts an ephemeral Redis container and checks admission,
denial-without-writes, settlement, release, duplicate settlement and status.
OpenResty containers compile all Lua files and exercise split CRLF SSE usage.
Provider tests cover additive metrics, legacy compatibility, coalescing and
Connection admission.

## Cluster/browser acceptance (not executed locally)

- Two users get isolated Redis buckets; user B cannot open user A's Route.
- A forged public Host/Origin is rejected; the signed browser cookie works.
- `/models` and `/usage` never increment counters.
- Exhaust a request and token limit independently; verify 429/402, `Retry-After`,
  dual bars and reset times in light and dark themes.
- Split the final usage SSE chunk across writes; verify exact settlement. Abort
  a stream and verify the full reservation remains.
- Stop Redis and verify 503/fail-closed behavior, then recovery.
- Kill a Kong worker after admission and verify reaper recovery.
- Confirm no Console slot appears or crashes with `consoleEnabled: false`.
