# One image: the API also serves the built web app (KSSO_STATIC_ROOT=/app/web).
FROM node:24-slim AS api-build
WORKDIR /src
COPY api/package.json api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY api/ ./
RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS web-build
WORKDIR /src
COPY app/package.json app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY app/ ./
RUN npm run build

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=api-build /src/package.json ./
COPY --from=api-build /src/node_modules ./node_modules
COPY --from=api-build /src/dist ./dist
COPY --from=web-build /src/dist ./web
USER node
CMD ["node", "dist/main.js"]
