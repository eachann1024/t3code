#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST_PATH="$ROOT_DIR/release/desktop-artifact.json"

resolve_canonical_path() {
  node -e '
    const path = require("node:path");
    const home = process.env.HOME || require("node:os").homedir();
    const raw = (process.argv[1] || "").trim();
    const expanded = raw === "~"
      ? home
      : (raw.startsWith("~/") || raw.startsWith("~\\"))
        ? path.join(home, raw.slice(2))
        : raw;
    process.stdout.write(path.resolve(expanded));
  ' "$1"
}

APP_CANDIDATE=""
if [[ -f "$MANIFEST_PATH" ]]; then
  APP_CANDIDATE="$(node -e '
    const fs = require("node:fs");
    try {
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (typeof m.appBundlePath === "string" && fs.existsSync(m.appBundlePath)) {
        process.stdout.write(m.appBundlePath);
      }
    } catch {}
  ' "$MANIFEST_PATH" || true)"
fi

if [[ -z "${APP_CANDIDATE:-}" ]]; then
  ARCH="$(uname -m)"
  if [[ -d "$ROOT_DIR/release/mac-$ARCH/Cooool Agent.app" ]]; then
    APP_CANDIDATE="$ROOT_DIR/release/mac-$ARCH/Cooool Agent.app"
  else
    APP_CANDIDATE="$(find "$ROOT_DIR/release" -maxdepth 2 -type d -name "Cooool Agent*.app" 2>/dev/null | head -n 1 || true)"
  fi
fi

if [[ -z "${APP_CANDIDATE:-}" || ! -d "$APP_CANDIDATE" ]]; then
  echo "Packaged Cooool Agent app bundle not found under $ROOT_DIR/release." >&2
  echo "Build it first with:" >&2
  echo "  PATH=\"$ROOT_DIR/node_modules/.bin:\$PATH\" node \"$ROOT_DIR/scripts/build-desktop-artifact.ts\" --platform mac --target dir --arch arm64" >&2
  exit 1
fi

RAW_HOME="${T3CODE_HOME:-$HOME/.t3-cooool-agent}"
if [[ -z "${RAW_HOME//[[:space:]]/}" ]]; then
  echo "Refusing empty T3CODE_HOME." >&2
  exit 1
fi

ISOLATED_HOME="$(resolve_canonical_path "$RAW_HOME")"
OFFICIAL_HOME="$(resolve_canonical_path "$HOME/.t3")"
if [[ "$ISOLATED_HOME" == "$OFFICIAL_HOME" || "$ISOLATED_HOME" == "$OFFICIAL_HOME/"* ]]; then
  echo "Refusing to launch Cooool Agent with official T3 Code home: $ISOLATED_HOME" >&2
  echo "Please unset T3CODE_HOME or point it to an isolated directory such as ~/.t3-cooool-agent." >&2
  exit 1
fi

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
exec env -u ELECTRON_RUN_AS_NODE -u T3CODE_DESKTOP_HOST_SCOPE -u __CFBundleIdentifier open -n \
  --env "T3CODE_HOME=$ISOLATED_HOME" \
  --env "T3CODE_PORT=$PORT" \
  "$APP_CANDIDATE"
