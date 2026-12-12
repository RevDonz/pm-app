# syntax=docker/dockerfile:1
# Build context: collab/. The build needs neither the api nor any secret.
#
# Pinned by digest (Node 22.24.0, 2026-12-09): the same commit always builds on the same base. It gets
# no security fixes by itself. Update it with every release, and at once for a Node or Alpine advisory:
#   docker buildx imagetools inspect node:22-alpine --format '{{.Manifest.Digest}}'
# then put the digest and the version here, run `make test-collab` and build.
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No package here needs an install script, so none gets to run one.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
# Owned by root: the server (user `node`) cannot change its own code.
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
# 1234: WebSocket, for Caddy. 1235: controls from the api and /healthz.
EXPOSE 1234 1235
# No shell in between: SIGTERM reaches the server, which stores unsaved pages.
CMD ["node", "dist/index.js"]
