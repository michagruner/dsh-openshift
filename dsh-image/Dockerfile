# DSH container image
#
# Build & push (from this directory):
#   podman build -t registry.example.com/dsh/dsh-web:0.2.2 . && \
#   podman push  registry.example.com/dsh/dsh-web:0.2.2
#
# Then set the image in manifests/05-deployment.yaml.
FROM node:24-bookworm-slim

ARG DSH_VERSION=0.2.2-rc.3

# DSH is distributed as an npm package; install the exact running version.
# DSH 0.2.2 requires Node >=24.9.0, hence the Node 24 base image.
RUN npm install -g \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs \
      "@deepseek-ai/dsh@${DSH_VERSION}" \
  && dsh --version

COPY entrypoint.sh /entrypoint.sh
RUN chmod 0555 /entrypoint.sh
# Activity-tracking proxy: oauth2-proxy -> idler :3081 -> dsh :3080
COPY idler.js /opt/dsh-idler/idler.js

# Never run as root: OpenShift's restricted SCC assigns an arbitrary UID.
USER 1001

ENTRYPOINT ["/entrypoint.sh"]
