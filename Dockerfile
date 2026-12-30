# CI resolves this base to its immutable digest; use NODE_IMAGE=...@sha256:...
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
# Codex uses the operating-system trust store for the OAuth token exchange.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY vendor/codex/package*.json /opt/codex-cli/
RUN npm ci --prefix /opt/codex-cli --omit=dev --ignore-scripts --no-fund --no-audit \
    && ln -s /opt/codex-cli/node_modules/.bin/codex /usr/local/bin/codex \
    && test "$(codex --version)" = "codex-cli 0.180.0" \
    && mkdir -p /data/codex /data/state \
    && chmod 700 /data /data/codex /data/state \
    && touch /data/.volume \
    && chown -R node:node /data \
    && npm cache clean --force
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY --chown=node:node src/ ./src/
ENV NODE_ENV=production CODEX_HOME=/data/codex SESSIONS_DATA_DIR=/data SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
USER node
EXPOSE 8080 1456
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8080/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node","/app/src/container.mjs"]
