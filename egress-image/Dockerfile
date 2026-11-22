# egress sidecar image: nginx (reverse path + JWT injection) and squid
# (CONNECT allowlist) in one small container.
#
# Build & push:
#   podman build -t registry.example.com/dsh/egress:1.0 . && \
#   podman push  registry.example.com/dsh/egress:1.0
FROM alpine:3.20

RUN apk add --no-cache nginx squid gettext ca-certificates \
  && mkdir -p /etc/pki/tls /etc/nginx/templates /var/log/nginx /var/cache/nginx \
              /var/lib/squid/cache /var/lib/squid/logs /tmp \
  && addgroup -g 1001 app && adduser -D -u 1001 -G app app \
  && chown -R 1001:1001 /var/log/nginx /var/cache/nginx /var/lib/squid

COPY nginx.conf.template /etc/nginx/templates/nginx.conf.template
COPY squid.conf /etc/squid/squid.conf
COPY start.sh /start.sh
RUN chmod 0555 /start.sh

USER 1001

ENTRYPOINT ["/start.sh"]
