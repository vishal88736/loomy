# syntax=docker/dockerfile:1
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS workspace
WORKDIR /app
RUN npm install --global pnpm@11.25.0
COPY --chown=node:node . .
RUN chown node:node /app && install -d -o node -g node /var/lib/loomy
USER node
RUN pnpm install --frozen-lockfile

FROM workspace AS api
USER root
# Local fixtures use actual Chromium, including in credential-free CI.
# Bootstrap apt's HTTPS trust from Node's bundled public CAs in the slim image.
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    node -p "require('node:tls').getCACertificates('bundled').join('\n')" > /tmp/apt-ca.pem && \
    apt-get -o Acquire::https::CaInfo=/tmp/apt-ca.pem update && \
    apt-get -o Acquire::https::CaInfo=/tmp/apt-ca.pem install -y --no-install-recommends chromium ca-certificates && \
    rm -rf /var/lib/apt/lists/* /tmp/apt-ca.pem
ENV LOOMY_CHROMIUM_PATH=/usr/bin/chromium
USER node
EXPOSE 3001
CMD ["sh", "-c", "node deploy/validate-env.mjs api && exec pnpm --filter @loomy/api start"]

FROM workspace AS web
ARG LOOMY_PUBLIC_ORIGIN=""
ENV LOOMY_PUBLIC_ORIGIN=${LOOMY_PUBLIC_ORIGIN}
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @loomy/web build && node deploy/check-public-assets.mjs
ENV NODE_ENV=production
EXPOSE 3000
CMD ["sh", "-c", "node deploy/validate-env.mjs web && exec pnpm --filter @loomy/web start --hostname 0.0.0.0"]
