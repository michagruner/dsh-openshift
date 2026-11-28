# DSH + vLLM on a laptop (Docker Compose)

A standalone local deployment of the same DSH web image used by the OpenShift
recipe. It keeps DSH's persistent home/workspace layout and launch-token
authentication, but deliberately omits the Kubernetes-only pieces (DshUser
operator, portal, oauth2-proxy, idler, Kong, and egress sidecars).

```text
Browser ──http://localhost:3080──▶ DSH container
                                      │ OpenAI Chat Completions (SSE)
                                      ▼
                         existing vLLM / OpenAI-compatible server
```

## What is included

- `compose.yaml` — DSH service, one-shot volume-permission initializer, and an
  optional GPU-backed vLLM service
- `entrypoint.sh` — selects a concrete container IP (DSH rejects wildcard binds)
  and starts the web profile
- `render-config.js` — writes the first-boot `cordis.patch.yml` with a vLLM route
- `.env.example` — endpoint, model, capacity, port, and image settings

The provider schema and compatibility switches below are for DSH
`0.2.2-rc.3`, the version pinned by `../dsh-image/Dockerfile`.

## 1. Configure

```sh
cd laptop-compose
cp .env.example .env
```

Edit `.env`:

| Setting | Meaning |
|---|---|
| `DSH_HOST_PORT` | Host port, bound to `127.0.0.1` only |
| `DSH_TRUSTED_HOST` | Browser authority; must include the port if non-default |
| `VLLM_BASE_URL` | OpenAI API root, normally ending in `/v1` |
| `VLLM_API_KEY` | Key passed as Bearer auth; a non-empty placeholder is required even if vLLM ignores it |
| `VLLM_MODEL` | Exact model id returned by `GET $VLLM_BASE_URL/models` |
| `VLLM_CONTEXT_WINDOW` | Must not exceed vLLM's `--max-model-len` |
| `VLLM_MAX_TOKENS` | Output capability DSH assumes for the model |
| `VLLM_TIMEOUT_MS` | Request and stream-idle timeout |
| `NODE_EXTRA_CA_CERTS` | Optional container path to a PEM CA bundle for HTTPS vLLM |

If you change `DSH_HOST_PORT`, change `DSH_TRUSTED_HOST` to match, for example:

```dotenv
DSH_HOST_PORT=13080
DSH_TRUSTED_HOST=localhost:13080
```

## 2. Point DSH at an existing vLLM

Start vLLM with an OpenAI-compatible server, for example:

```sh
vllm serve Qwen/Qwen2.5-7B-Instruct \
  --host 0.0.0.0 --port 8000 \
  --api-key local-vllm-key \
  --max-model-len 32768
```

Then check the endpoint from the laptop:

```sh
curl http://localhost:8000/v1/models \
  -H "Authorization: Bearer local-vllm-key"
```

Set `VLLM_MODEL` to one of the returned ids. On Linux, a process bound only to
`127.0.0.1` is not reachable through `host.docker.internal`; either bind vLLM to
a Docker-accessible interface and firewall port 8000, or use the optional vLLM
container below. Docker Desktop commonly reaches a host-loopback server through
`host.docker.internal`.

The model must support tool calling if you want DSH's agent to use tools. A
text-only or non-tool-calling model can still answer ordinary chat prompts.

### HTTPS vLLM with a private or self-signed CA

Copy the CA certificate—not its private key—into the read-only `certs` mount:

```sh
mkdir -p certs
cp /path/to/root-ca.pem certs/root-ca.pem
chmod 0644 certs/root-ca.pem
```

Set `.env`:

```dotenv
VLLM_BASE_URL=https://host.docker.internal:8000/v1
NODE_EXTRA_CA_CERTS=/etc/dsh/certs/root-ca.pem
```

Recreate DSH so Node reads the additional trust anchors at process startup:

```sh
docker compose up -d --force-recreate dsh
```

Then run the container-side `/v1/models` check below. The PEM must contain the
CA certificate, and the hostname/IP in `VLLM_BASE_URL` must match a Subject
Alternative Name in vLLM's server certificate. A trusted CA does not disable
hostname verification. See [certs/README.md](certs/README.md) for the short version.

Do **not** use `NODE_TLS_REJECT_UNAUTHORIZED=0`; it disables certificate
verification for every HTTPS request made by DSH.

## 3. Start DSH

```sh
docker compose up -d --build
docker compose logs -f dsh
```

Wait for a line like:

```text
dsh web: http://localhost:3080/?token=...
```

Open that URL in a browser. In DSH `0.2.2-rc.3` the launch token is a
**process-lifetime credential**, not a one-shot token: it remains reusable until
DSH restarts, and each exchange mints an independent signed session cookie with
a default 30-day lifetime. Treat the URL like a password; do not paste it into
chat, issue trackers, or shell history. Every DSH restart prints a fresh token:

```sh
docker compose restart dsh
docker compose logs --since=1m dsh
```

DSH may start before vLLM is ready; the provider fails only when a model is
selected or queried. To test connectivity from inside the DSH container:

```sh
docker compose exec dsh node -e '
  fetch(process.env.VLLM_BASE_URL + "/models", {
    headers: { authorization: "Bearer " + process.env.VLLM_API_KEY }
  }).then(r => { console.log(r.status); return r.text(); })
    .then(t => console.log(t)).catch(e => { console.error(e); process.exit(1); });
'
```

## Optional: run vLLM in Compose too

This requires Docker with NVIDIA GPU support and the NVIDIA Container Toolkit.
Pin `VLLM_IMAGE` to a version tested with your GPU and model.

```sh
VLLM_BASE_URL=http://vllm:8000/v1 \
  docker compose --profile vllm up -d --build
```

DSH reaches vLLM over the Compose network at `http://vllm:8000/v1`. The vLLM
port is also published on host loopback for checks. The first model download can
take a while; watch `docker compose logs -f vllm`.

The optional service is a convenience, not a tuned inference deployment. Adjust
its image, tensor parallelism, memory settings, and model flags for your hardware.

## Generated provider configuration

On first boot the entrypoint creates:

```text
/data/dsh/profiles/web/cordis.patch.yml
```

The important route is equivalent to:

```yaml
- id: llm-pi-ai
  config:
    providers:
      vllm:
        api: openai-completions
        baseURL: http://host.docker.internal:8000/v1
        apiKeyEnv: VLLM_API_KEY
        transport: sse
        compat:
          supportsDeveloperRole: false
          supportsStore: false
          supportsStrictMode: false
          supportsReasoningEffort: false
          supportsUsageInStreaming: true
          maxTokensField: max_tokens
        models:
          - id: Qwen/Qwen2.5-7B-Instruct
            contextWindow: 32768
            maxTokens: 8192
            reasoningEfforts: false
```

These compatibility defaults suit generic vLLM Chat Completions servers:

- SSE transport avoids assuming WebSocket support.
- System prompts use `system`, not `developer`.
- Output is capped with `max_tokens`, not `max_completion_tokens`.
- Unsupported `store`, strict tool schemas, and `reasoning_effort` are omitted.
- The model is declared non-reasoning; configure reasoning explicitly for a
  reasoning model and a chat template/gateway that supports it.

The inherited DeepSeek routes are disabled so this local-only example cannot
accidentally send prompts elsewhere. The pi-ai adapter remains available for
additional OpenAI-compatible routes through **Settings → Models**.

### Changing the endpoint later

Like the OpenShift first-boot rule, the volume copy is authoritative after it
exists. Changing `.env` does **not** rewrite it. Prefer **Settings → Models**;
provider changes are resolved per request without a restart. Alternatively edit
`/data/dsh/profiles/web/cordis.patch.yml` in the volume.

To deliberately regenerate only the provider file from `.env`:

```sh
docker compose exec dsh rm /data/dsh/profiles/web/cordis.patch.yml
docker compose restart dsh
```

That removes any other settings stored in the same profile patch file. Use the
Models page if you have made unrelated settings changes.

## Persistence and files

Two named volumes persist across `docker compose down`:

- `dsh-home` — sessions, credentials, settings, and profile configuration
- `workspace` — the agent's working directory (`/data/workspace`)

Copy files in or out with Docker:

```sh
docker cp ./report.pdf dsh-laptop-dsh-1:/data/workspace/
docker cp dsh-laptop-dsh-1:/data/workspace/report.pdf ./report.pdf
```

Container names can vary; find the exact name with `docker compose ps`.

For a host bind mount instead of the workspace volume, replace the workspace
volume mount in `compose.yaml` with:

```yaml
- ./workspace:/data/workspace
```

Create it with ownership matching the container user:

```sh
sudo install -d -o 1001 -g 1001 -m 0755 workspace
```

**Do not run `docker compose down -v` unless you intend to delete sessions,
credentials, settings, workspace files, and the optional vLLM model cache.**

## Security boundary and differences from OpenShift

- The browser leg is plain HTTP on host loopback. This is a single-user laptop
  example, not a remote-access design.
- DSH authenticates API requests and WebSocket streams with a reusable
  process-lifetime launch token and signed session cookies. Restarting DSH
  rotates the launch token but does not revoke already-issued cookies.
- DSH binds one concrete container IP because Docker NAT cannot reach a
  loopback-only process. Its wildcard-bind rejection is intentional.
- The host port is bound to `127.0.0.1`; do not publish it on a LAN interface
  without TLS and a proper remote authentication design.
- No TLS listener or reverse proxy is configured. If you add an HTTPS proxy, it
  must preserve `Host`, forward WebSocket upgrades, and add `Secure` to DSH's
  `Set-Cookie` response; merely advertising an HTTPS `publicUrl` does not do so.
- Model traffic is direct. There is no Kong identity injection, quota plugin,
  audit gateway, or NetworkPolicy in this local mode.
- Proxy environment variables are unset so a workstation proxy cannot intercept
  local vLLM traffic. General web access is therefore direct as well.
- The API key is a container environment value and can be seen by users who can
  inspect the container. Use a local placeholder for local vLLM; do not reuse a
  production credential.
- The container runs as UID/GID 1001, drops Linux capabilities, and enables
  `no-new-privileges`.

For the production topology, return to [the scalable OpenShift recipe](../README.md).

## Validation performed for this example

- Docker Compose 2.26.1 accepted both the default and `vllm` profile configs.
- Installed DSH `0.2.2-rc.3` composed the generated provider patch successfully.
- The Node 24 image built and reported DSH `0.2.2-rc.3` with required native
  install scripts enabled.
- A live Compose smoke test verified UID/GID 1001, named-volume ownership,
  mode-0600 provider config, absence of the API key from that file, loopback port
  publishing, and authenticated `GET /v1/models` against a temporary
  OpenAI-compatible server.
- A separate auth check verified that the same launch token is accepted twice
  during one DSH process lifetime and mints distinct signed session cookies.
- A temporary HTTPS vLLM mock failed with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`
  without the CA and succeeded through DSH with the mounted
  `NODE_EXTRA_CA_CERTS` bundle.

The optional GPU-backed vLLM service was configuration-checked but not started;
that requires a compatible NVIDIA GPU and container runtime.

## Troubleshooting

| Symptom | Check |
|---|---|
| Browser API calls return 403 | `DSH_TRUSTED_HOST` does not exactly match the browser host/port |
| Launch URL says authentication required | URL belongs to an older DSH process or wrong authority; read the newest log line |
| DSH cannot reach vLLM | vLLM bind address, firewall, `VLLM_BASE_URL`, and `host.docker.internal` resolution |
| 401 from vLLM | `VLLM_API_KEY` differs from vLLM's `--api-key` |
| Model not found | `VLLM_MODEL` differs from the served id in `/v1/models` |
| Context/output errors | `VLLM_CONTEXT_WINDOW`/`VLLM_MAX_TOKENS` exceed server limits |
| Tool calls fail | Model/chat template does not support tools, or vLLM was started without tool-call parsing |
| Port already in use | Change both `DSH_HOST_PORT` and `DSH_TRUSTED_HOST` |
