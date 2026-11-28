#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  APP_CANDIDATE="$ROOT_DIR/release/mac-arm64/Cooool Agent.app"
else
  APP_CANDIDATE="$ROOT_DIR/release/mac-$ARCH/Cooool Agent.app"
fi

if [[ ! -d "$APP_CANDIDATE" ]]; then
  APP_CANDIDATE="$(find "$ROOT_DIR/release" -maxdepth 2 -type d -name "Cooool Agent.app" 2>/dev/null | head -n 1 || true)"
fi

if [[ -z "${APP_CANDIDATE:-}" || ! -d "$APP_CANDIDATE" ]]; then
  echo "Packaged Cooool Agent.app not found under $ROOT_DIR/release." >&2
  echo "Build it first with:" >&2
  echo "  PATH=\"$ROOT_DIR/node_modules/.bin:\$PATH\" node \"$ROOT_DIR/scripts/build-desktop-artifact.ts\" --platform mac --target dir --arch arm64" >&2
  exit 1
fi

ISOLATED_HOME="${T3CODE_HOME:-$HOME/.t3-cooool-agent}"
mkdir -p "$ISOLATED_HOME"

if [[ -z "${T3CODE_PORT:-}" ]]; then
  PORT=14773
  while lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; do
    PORT=$((PORT + 1))
  done
else
  PORT="$T3CODE_PORT"
fi

echo "Launching: $APP_CANDIDATE"
echo "  T3CODE_HOME=$ISOLATED_HOME"
echo "  T3CODE_PORT=$PORT"

unset ELECTRON_RUN_AS_NODE
exec env -u ELECTRON_RUN_AS_NODE open -n \
  --env "T3CODE_HOME=$ISOLATED_HOME" \
  --env "T3CODE_PORT=$PORT" \
  "$APP_CANDIDATE" \
  --args --use-mock-keychain
