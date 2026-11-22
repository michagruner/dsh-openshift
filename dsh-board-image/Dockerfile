# DSH board-work image: the most recent DSH + everything for polished
# presentations (office skills need the toolchain in-container), git, and the
# standard entrypoint (loopback dsh + idler, see dsh-image/).
#
# Build (from dsh-openshift-example/, so the entrypoint path resolves):
#   podman build -f dsh-board-image/Dockerfile -t registry.example.com/dsh/dsh-board:0.2.2 .
#
# Size note: LibreOffice adds ~1 GB. For a slim variant that still CREATES
# presentations (but cannot render/visually verify slides in-container),
# drop the libreoffice* packages — the office skills degrade to
# create/edit-only with content checks.
FROM node:22-bookworm-slim

ARG DSH_VERSION=0.2.2-rc.3
# Pin the version you ship; "most recent" is whatever the npm registry names —
# check once per release train and pin it here (reproducible fleet, HARDENING A4).

RUN apt-get update && apt-get install -y --no-install-recommends \
      # office toolchain for the office/office-pptx/office-docx/office-xlsx skills
      python3 python3-pip \
      libreoffice libreoffice-impress libreoffice-writer libreoffice-calc \
      # metric-compatible fonts: Calibri->Carlito, Cambria->Caladea,
      # Arial->Liberation Sans — decks render with correct metrics
      fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea \
      git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" \
    # PEP 668: bookworm's system python is externally managed
    && pip3 install --break-system-packages --no-cache-dir \
         python-pptx python-docx openpyxl \
    && dsh --version

COPY dsh-image/entrypoint.sh /entrypoint.sh
RUN chmod 0555 /entrypoint.sh

# OpenShift restricted SCC: runs as the namespace-assigned arbitrary UID.
# HOME/DSH_HOME live on the PVC (entrypoint sets both).
USER 1001

ENTRYPOINT ["/entrypoint.sh"]
