FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

WORKDIR /opt/codegraph
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && mkdir -p /workspace/.codegraph /tmp/home \
  && chown -R 65532:65532 /workspace/.codegraph /tmp/home

USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/env", "-i", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/tmp/home", "TMPDIR=/tmp", "LANG=C.UTF-8", "node", "/opt/codegraph/node_modules/@colbymchenry/codegraph/npm-shim.js"]
