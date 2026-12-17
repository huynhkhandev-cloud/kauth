#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
API_ENV="$ROOT_DIR/api/.env"
PIDS=()

read_env() {
  local key="$1"
  local fallback="$2"
  if [ -f "$API_ENV" ]; then
    local val
    val="$(grep -E "^[[:space:]]*${key}=" "$API_ENV" | tail -n 1 | cut -d'=' -f2- | sed -E 's/^[[:space:]]*"?//; s/"?[[:space:]]*$//' || true)"
    if [ -n "$val" ]; then
      printf '%s' "$val"
      return
    fi
  fi
  printf '%s' "$fallback"
}

API_HOST="$(read_env HOST 127.0.0.1)"
API_PORT="$(read_env PORT 3011)"
PUBLIC_ORIGIN="$(read_env KSSO_PUBLIC_ORIGIN http://localhost:5173)"
DB_NAME="$(read_env MONGODB_NAME sso_local)"

kill_tree() {
  local pid="$1"
  local child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

cleanup() {
  trap - INT TERM EXIT
  echo ""
  echo "==> Stopping K-SSO local services..."
  for pid in "${PIDS[@]:-}"; do
    kill_tree "$pid"
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "==> Starting K-SSO Local Dev Stack"
echo "    Frontend (open in browser): ${PUBLIC_ORIGIN}"
echo "    Backend API (proxied):      http://${API_HOST}:${API_PORT}"
echo "    Database (isolated local):  ${DB_NAME}"
echo "    Press Ctrl+C to stop all services."
echo ""

(cd "$ROOT_DIR/api" && npm run start:dev) &
API_PID=$!
PIDS+=("$API_PID")

echo "==> Waiting for API to compile & listen on http://${API_HOST}:${API_PORT} ..."
API_READY=0
for _ in $(seq 1 90); do
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "==> API exited before becoming ready." >&2
    exit 1
  fi
  if curl -fsS "http://${API_HOST}:${API_PORT}/api/v1/health/ready" >/dev/null 2>&1; then
    API_READY=1
    break
  fi
  sleep 1
done

if [ "$API_READY" -ne 1 ]; then
  echo "==> API did not become ready within 90s." >&2
  exit 1
fi

echo "==> API ready! Starting Mail Worker & Frontend (${PUBLIC_ORIGIN})..."
(cd "$ROOT_DIR/api" && npm run worker:mail) &
PIDS+=($!)

(cd "$ROOT_DIR/app" && npm run dev) &
PIDS+=($!)

wait
