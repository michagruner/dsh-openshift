# DSH container image with the organization-managed vLLM quota provider.
#
# Build from the repository root so the pinned provider source is in context:
#   podman build -f dsh-image/Dockerfile -t registry.example.com/dsh/dsh-web:0.2.2-vllm.1 .
FROM node:24-bookworm-slim AS provider-build
WORKDIR /build
COPY dsh-opencode-vllm/package.json dsh-opencode-vllm/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY dsh-opencode-vllm/ ./
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim
ARG DSH_VERSION=0.2.2-rc.3

# DSH is distributed as an npm package; install the exact running version.
RUN npm install -g \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs \
      "@deepseek-ai/dsh@${DSH_VERSION}" \
    && dsh --version

# Vendor the built bundle into the image. Users cannot install or replace it,
# and the managed --patch overlay below remains authoritative for configuration.
COPY --from=provider-build /build/package.json /build/lib /build/locale /build/docs /build/icon.svg \
  /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@local/dsh-opencode-vllm/
COPY --from=provider-build /build/node_modules/undici \
  /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@local/dsh-opencode-vllm/node_modules/undici

COPY dsh-image/entrypoint.sh /entrypoint.sh
RUN chmod 0555 /entrypoint.sh
COPY dsh-image/idler.js /opt/dsh-idler/idler.js
COPY dsh-image/vllm.patch.yml /opt/dsh-bootstrap/vllm.patch.yml

# Never run as root: OpenShift's restricted SCC assigns an arbitrary UID.
USER 1001
ENTRYPOINT ["/entrypoint.sh"]
