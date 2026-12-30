#!/usr/bin/env bash
set -euo pipefail

cmd="${1:-node}"

# Pass through metadata commands or when the OSS sidecar is disabled / unconfigured.
if [[ "$cmd" == "version" || "$cmd" == "healthcheck" || -z "${OSS_UPSTREAM_ENDPOINT:-}" || "${OSS_PROXY_ENABLED:-true}" == "false" ]]; then
  exec coworkerd-entrypoint "$@"
fi

export OSS_PROXY_LISTEN_ADDR="${OSS_PROXY_LISTEN_ADDR:-127.0.0.1:8333}"

# Propagate standard Coworkerd / AWS credential env vars when OSS_* aliases are unset.
if [[ -z "${OSS_ACCESS_KEY_ID:-}" && -n "${AWS_ACCESS_KEY_ID:-}" ]]; then
  export OSS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID"
fi
if [[ -z "${OSS_SECRET_ACCESS_KEY:-}" && -n "${AWS_SECRET_ACCESS_KEY:-}" ]]; then
  export OSS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY"
fi
if [[ -z "${OSS_READ_ACCESS_KEY_ID:-}" && -n "${COWORKERD_READ_ACCESS_KEY:-}" ]]; then
  export OSS_READ_ACCESS_KEY_ID="$COWORKERD_READ_ACCESS_KEY"
fi
if [[ -z "${OSS_READ_SECRET_ACCESS_KEY:-}" && -n "${COWORKERD_READ_SECRET_KEY:-}" ]]; then
  export OSS_READ_SECRET_ACCESS_KEY="$COWORKERD_READ_SECRET_KEY"
fi

# Normalize listen address for loopback client endpoint.
probe_addr="$OSS_PROXY_LISTEN_ADDR"
if [[ "$probe_addr" =~ ^:([0-9]+)$ ]]; then
  probe_addr="127.0.0.1:${BASH_REMATCH[1]}"
elif [[ "$probe_addr" =~ ^0\.0\.0\.0:([0-9]+)$ ]]; then
  probe_addr="127.0.0.1:${BASH_REMATCH[1]}"
elif [[ "$probe_addr" =~ ^\[::\]:([0-9]+)$ ]]; then
  probe_addr="127.0.0.1:${BASH_REMATCH[1]}"
fi

export COWORKERD_STORAGE_ENDPOINT="${COWORKERD_STORAGE_ENDPOINT:-http://${probe_addr}}"

PROXY_PID=""
APP_PID=""

stop_children() {
  local sig="${1:-TERM}"
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -"$sig" "$APP_PID" 2>/dev/null || true
  fi
  if [[ -n "$PROXY_PID" ]] && kill -0 "$PROXY_PID" 2>/dev/null; then
    kill -"$sig" "$PROXY_PID" 2>/dev/null || true
  fi
}

trap 'stop_children TERM' SIGTERM
trap 'stop_children INT' SIGINT

/usr/local/bin/coworkerd-oss-proxy &
PROXY_PID=$!

timeout_sec="${OSS_PROXY_STARTUP_TIMEOUT_SEC:-15}"
deadline=$((SECONDS + timeout_sec))
ready=0
while (( SECONDS < deadline )); do
  if ! kill -0 "$PROXY_PID" 2>/dev/null; then
    echo "coworkerd-oss-entrypoint: OSS proxy exited before becoming ready" >&2
    wait "$PROXY_PID" || true
    exit 1
  fi
  if /usr/local/bin/coworkerd-oss-proxy --healthcheck >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done

if (( ready == 0 )); then
  echo "coworkerd-oss-entrypoint: OSS proxy failed healthcheck within ${timeout_sec}s" >&2
  stop_children TERM
  wait "$PROXY_PID" 2>/dev/null || true
  exit 1
fi

coworkerd-entrypoint "$@" &
APP_PID=$!

set +e
wait -n "$APP_PID" "$PROXY_PID"
first_rc=$?
set -e

if ! kill -0 "$APP_PID" 2>/dev/null; then
  # Coworkerd exited first: shut down proxy and preserve Coworkerd exit code.
  if kill -0 "$PROXY_PID" 2>/dev/null; then
    kill -TERM "$PROXY_PID" 2>/dev/null || true
    wait "$PROXY_PID" 2>/dev/null || true
  fi
  wait "$APP_PID" 2>/dev/null || true
  exit "$first_rc"
fi

# Proxy exited unexpectedly while Coworkerd is still running: tear down and fail loudly.
echo "coworkerd-oss-entrypoint: OSS proxy exited unexpectedly (status ${first_rc}); stopping coworkerd" >&2
kill -TERM "$APP_PID" 2>/dev/null || true
wait "$APP_PID" 2>/dev/null || true
exit 1
