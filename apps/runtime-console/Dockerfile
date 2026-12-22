# syntax=docker/dockerfile:1.7

# --------- base -----------
FROM --platform=$BUILDPLATFORM node:22.23.2-alpine AS base
WORKDIR /app

ENV CI=true
ENV HUSKY=0
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable pnpm

# --------- deps -----------
FROM base AS deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/runtime-console/package.json apps/runtime-console/package.json

RUN --mount=type=cache,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile --ignore-scripts --filter @fastgpt-plugin/runtime-console...

# --------- builder -----------
FROM deps AS builder

COPY apps/runtime-console apps/runtime-console

RUN pnpm --filter @fastgpt-plugin/runtime-console build

# --------- runner -----------
FROM --platform=$TARGETPLATFORM node:22.23.2-alpine AS runner
WORKDIR /app

RUN addgroup -S fastgpt \
    && adduser -S -G fastgpt fastgpt

COPY --from=builder --chown=fastgpt:fastgpt /app/apps/runtime-console/dist/client ./dist/client
COPY --from=builder --chown=fastgpt:fastgpt /app/apps/runtime-console/dist/server ./dist/server

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
ENV CONSOLE_READ_ONLY=false
ENV CONSOLE_POLL_INTERVAL_MS=5000
ENV CONSOLE_UPSTREAM_TIMEOUT_MS=15000

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/health || exit 1

USER fastgpt
CMD ["node", "dist/server/index.mjs"]
