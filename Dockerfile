# syntax=docker/dockerfile:1.7

# --------- base -----------
FROM node:22.23.2-alpine AS base
WORKDIR /app

ENV CI=true
ENV HUSKY=0
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable pnpm

# --------- deps -----------
FROM base AS deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/server/package.json apps/server/package.json
COPY packages/connection-gateway-protocol/package.json packages/connection-gateway-protocol/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/usecase/package.json packages/usecase/package.json
COPY packages/interface-adapter/package.json packages/interface-adapter/package.json
COPY packages/infrastructure/package.json packages/infrastructure/package.json
COPY sdk/client/package.json sdk/client/package.json
COPY sdk/factory/package.json sdk/factory/package.json

RUN --mount=type=cache,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile --ignore-scripts \
      --filter @fastgpt-plugin/server... \
      --filter @fastgpt-plugin/sdk-factory

# --------- builder -----------
FROM deps AS builder

COPY . .

RUN pnpm --filter @fastgpt-plugin/server build

# --------- production dependencies -----------
FROM base AS prod-deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/server/package.json apps/server/package.json
COPY packages/connection-gateway-protocol/package.json packages/connection-gateway-protocol/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/usecase/package.json packages/usecase/package.json
COPY packages/interface-adapter/package.json packages/interface-adapter/package.json
COPY packages/infrastructure/package.json packages/infrastructure/package.json
COPY sdk/client/package.json sdk/client/package.json
COPY sdk/factory/package.json sdk/factory/package.json

RUN --mount=type=cache,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile --prod --ignore-scripts --filter @fastgpt-plugin/server...

# --------- runner -----------
FROM node:22.23.2-alpine AS runner
WORKDIR /app/apps/server

RUN apk add --no-cache \
    curl ca-certificates \
    && update-ca-certificates \
    && addgroup -S fastgpt \
    && adduser -S -G fastgpt fastgpt \
    && mkdir -p /runtime/cache \
    && chown fastgpt:fastgpt /runtime/cache \
    && chmod 0700 /runtime/cache

COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=prod-deps /app/apps/server/node_modules ./node_modules
COPY --from=prod-deps /app/apps/server/package.json ./package.json
COPY --from=builder /app/apps/server/dist ./dist

RUN chmod -R go-w /app

ARG PLUGIN_SERVER_VERSION=""
ENV PLUGIN_SERVER_VERSION=${PLUGIN_SERVER_VERSION}
ENV NODE_ENV=production
ENV PORT=3000
ENV LOCAL_FILE_BASE_PATH=/runtime/cache/fastgpt-plugin
EXPOSE 3000

ENV serverPath=./dist/main.js
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

USER fastgpt
CMD ["node", "dist/main.js"]
