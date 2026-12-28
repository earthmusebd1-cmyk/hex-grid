# EVE Hex Grid — external server (zero-dependency Node)
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY public ./public
COPY examples ./examples
COPY scripts ./scripts

# Persistent world data lives on a mounted volume at /data
RUN mkdir -p /data && chown -R node:node /data /app
VOLUME ["/data"]

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# SIGTERM -> server flushes world.json before exiting
STOPSIGNAL SIGTERM
CMD ["node", "server.js"]
