ARG GO_VERSION=1.24
ARG COWORKERD_IMAGE=ghcr.io/coworkerd/coworkerd:0.7.17

# ---------------------------------------------------------------------------
# Builder stage: compile static Go binary with zero external dependencies
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-alpine AS builder

ARG TARGETOS=linux
ARG TARGETARCH
ARG VERSION=dev

RUN apk add --no-cache ca-certificates

WORKDIR /src
COPY sidecars/coworkerd-oss-proxy/go.mod ./
COPY sidecars/coworkerd-oss-proxy/cmd ./cmd
COPY sidecars/coworkerd-oss-proxy/internal ./internal

RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" \
    -o /out/coworkerd-oss-proxy ./cmd/coworkerd-oss-proxy

# ---------------------------------------------------------------------------
# Target 1: standalone minimal Sidecar image (for dual-container Pods)
# ---------------------------------------------------------------------------
FROM scratch AS sidecar

COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=builder /out/coworkerd-oss-proxy /usr/local/bin/coworkerd-oss-proxy

LABEL org.opencontainers.image.title="coworkerd-oss-proxy" \
      org.opencontainers.image.description="Lightweight Alibaba Cloud OSS S3 protocol-adapting sidecar for Coworkerd 0.7"

USER 10001:10001
EXPOSE 8333

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/usr/local/bin/coworkerd-oss-proxy", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/coworkerd-oss-proxy"]

# ---------------------------------------------------------------------------
# Target 2: all-in-one wrapper image (Coworkerd + built-in OSS sidecar)
# ---------------------------------------------------------------------------
FROM ${COWORKERD_IMAGE} AS coworkerd-oss

USER root

COPY --from=builder /out/coworkerd-oss-proxy /usr/local/bin/coworkerd-oss-proxy
COPY sidecars/coworkerd-oss-proxy/docker/coworkerd-oss-entrypoint.sh /usr/local/bin/coworkerd-oss-entrypoint
RUN chmod 0755 /usr/local/bin/coworkerd-oss-proxy /usr/local/bin/coworkerd-oss-entrypoint

LABEL org.opencontainers.image.title="coworkerd-oss" \
      org.opencontainers.image.description="Coworkerd 0.7 packaged with built-in Alibaba Cloud OSS protocol-adapting proxy"

USER 10001:10001
ENTRYPOINT ["/usr/local/bin/coworkerd-oss-entrypoint"]
CMD ["node"]
