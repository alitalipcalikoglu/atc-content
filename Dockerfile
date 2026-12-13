# Build from this directory: docker build -t atc-content .
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production DB_PATH=/data/content.db PORT=3013
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY openapi.yaml ./
COPY src ./src
USER node
VOLUME ["/data"]
EXPOSE 3013
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- --no-check-certificate "$( [ -n "$TLS_CERT_PATH" ] && echo https || echo http )://127.0.0.1:3013/health" || exit 1
# Graceful shutdown: SIGTERM starts the ordered steps (docs/READINESS.md); give the container at least
# 25 s to stop (`docker stop -t 25`, compose `stop_grace_period: 25s`), the same budget as PM2's kill_timeout
# (raise both when MT_TIMEOUT_MS, WEBHOOK_OUT_TIMEOUT_MS or AUDIT_DRAIN_MS go above their defaults).
STOPSIGNAL SIGTERM
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
