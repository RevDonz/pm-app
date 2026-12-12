# syntax=docker/dockerfile:1
# Build context: collab/. The build needs neither the api nor any secret.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No package here needs an install script, so none gets to run one.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-alpine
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
