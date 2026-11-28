#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRAND_CONFIG_PATH="$ROOT_DIR/packages/shared/src/fork/brand.json"
MANIFEST_PATH="$ROOT_DIR/release/desktop-artifact.json"

read_brand_field() {
  node -e '
    const fs = require("node:fs");
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const val = cfg[process.argv[2]];
    if (typeof val !== "string" || val.length === 0) process.exit(1);
    process.stdout.write(val);
  ' "$BRAND_CONFIG_PATH" "$1"
}

APP_NAME="$(read_brand_field appName)"
DEFAULT_BASE_DIR_NAME="$(read_brand_field defaultBaseDirName)"
OFFICIAL_HOME_DIR_NAME="$(read_brand_field officialHomeDirName)"

EXPLICIT_APP=""
FORWARD_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "--app requires a path to a packaged .app bundle." >&2
        exit 1
      fi
      EXPLICIT_APP="$2"
      shift 2
      ;;
    --app=*)
      EXPLICIT_APP="${1#--app=}"
      if [[ -z "$EXPLICIT_APP" ]]; then
        echo "--app= requires a non-empty path." >&2
        exit 1
      fi
      shift
      ;;
    --)
      shift
      FORWARD_ARGS+=("$@")
      break
      ;;
    *)
      FORWARD_ARGS+=("$1")
      shift
      ;;
  esac
done

resolve_canonical_path() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const home = process.env.HOME || require("node:os").homedir();
    const raw = (process.argv[1] || "").trim();
    const expanded = raw === "~"
      ? home
      : (raw.startsWith("~/") || raw.startsWith("~\\"))
        ? path.join(home, raw.slice(2))
        : raw;
    const resolved = path.resolve(expanded);
    const pending = [];
    let current = resolved;
    while (!fs.existsSync(current)) {
      const parent = path.dirname(current);
      if (parent === current) break;
      pending.unshift(path.basename(current));
      current = parent;
    }
    const base = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
    process.stdout.write(path.resolve(base, ...pending));
  ' "$1"
}

is_valid_app_bundle() {
  local candidate="$1"
  [[ -n "$candidate" && -d "$candidate" && "$candidate" == *.app && -d "$candidate/Contents/MacOS" ]]
}

is_port_available() {
  local port="$1"
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    return 1
  fi
  node -e '
    const net = require("node:net");
    const port = Number(process.argv[1]);
    const hosts = ["127.0.0.1", "0.0.0.0", "::"];
    function checkNext(index) {
      if (index >= hosts.length) process.exit(0);
      const host = hosts[index];
      const server = net.createServer();
      server.unref();
      server.once("error", (err) => {
        if (host === "::" && (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")) {
          checkNext(index + 1);
          return;
        }
        process.exit(1);
      });
      server.listen({ port, host, exclusive: true }, () => {
        server.close(() => checkNext(index + 1));
      });
    }
    checkNext(0);
  ' "$port" >/dev/null 2>&1
}

APP_CANDIDATE=""
OVERRIDE_APP="${EXPLICIT_APP:-${COOOOL_AGENT_APP:-}}"
if [[ -n "$OVERRIDE_APP" ]]; then
  APP_CANDIDATE="$(resolve_canonical_path "$OVERRIDE_APP")"
  if ! is_valid_app_bundle "$APP_CANDIDATE"; then
    echo "Explicit app bundle not found or invalid: $OVERRIDE_APP" >&2
    exit 1
  fi
fi

if [[ -z "$APP_CANDIDATE" && -f "$MANIFEST_PATH" ]]; then
  APP_CANDIDATE="$(node -e '
    const fs = require("node:fs");
    try {
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (typeof m.appBundlePath === "string" && fs.existsSync(m.appBundlePath)) {
        process.stdout.write(m.appBundlePath);
      }
    } catch {}
  ' "$MANIFEST_PATH" || true)"
  if [[ -n "$APP_CANDIDATE" ]] && ! is_valid_app_bundle "$APP_CANDIDATE"; then
    APP_CANDIDATE=""
  fi
fi

if [[ -z "$APP_CANDIDATE" ]]; then
  RAW_ARCH="$(uname -m)"
  case "$RAW_ARCH" in
    arm64|aarch64) ARCH_DIRS=("mac-arm64" "mac-universal" "mac") ;;
    x86_64|amd64) ARCH_DIRS=("mac-x64" "mac" "mac-universal") ;;
    *) ARCH_DIRS=("mac-$RAW_ARCH" "mac") ;;
  esac
  CHANNEL_NAMES=("$APP_NAME.app" "$APP_NAME (Nightly).app" "$APP_NAME (Beta).app" "$APP_NAME (Dev).app")
  for arch_dir in "${ARCH_DIRS[@]}"; do
    for bundle_name in "${CHANNEL_NAMES[@]}"; do
      if is_valid_app_bundle "$ROOT_DIR/release/$arch_dir/$bundle_name"; then
        APP_CANDIDATE="$ROOT_DIR/release/$arch_dir/$bundle_name"
        break 2
      fi
    done
  done
  if [[ -z "$APP_CANDIDATE" ]]; then
    APP_CANDIDATE="$(find "$ROOT_DIR/release" -maxdepth 2 -type d -name "${APP_NAME}*.app" ! -name "*Helper*" 2>/dev/null | sort | head -n 1 || true)"
  fi
fi

if ! is_valid_app_bundle "$APP_CANDIDATE"; then
  echo "Packaged $APP_NAME app bundle not found under $ROOT_DIR/release." >&2
  echo "Build it first with:" >&2
  echo "  PATH=\"$ROOT_DIR/node_modules/.bin:\$PATH\" node \"$ROOT_DIR/scripts/build-desktop-artifact.ts\" --platform mac --target dir --arch arm64" >&2
  exit 1
fi

RAW_HOME="${T3CODE_HOME:-$HOME/$DEFAULT_BASE_DIR_NAME}"
if [[ -z "${RAW_HOME//[[:space:]]/}" ]]; then
  echo "Refusing empty T3CODE_HOME." >&2
  exit 1
fi

ISOLATED_HOME="$(resolve_canonical_path "$RAW_HOME")"
OFFICIAL_HOME="$(resolve_canonical_path "$HOME/$OFFICIAL_HOME_DIR_NAME")"
if [[ "$ISOLATED_HOME" == "$OFFICIAL_HOME" || "$ISOLATED_HOME" == "$OFFICIAL_HOME/"* ]]; then
  echo "Refusing to launch $APP_NAME with official T3 Code home: $ISOLATED_HOME" >&2
  echo "Please unset T3CODE_HOME or point it to an isolated directory such as ~/$DEFAULT_BASE_DIR_NAME." >&2
  exit 1
fi

mkdir -p "$ISOLATED_HOME"

launch_app() {
  local port="$1"
  echo "Launching: $APP_CANDIDATE"
  echo "  T3CODE_HOME=$ISOLATED_HOME"
  echo "  T3CODE_PORT=$port"
  unset ELECTRON_RUN_AS_NODE
  if [[ ${#FORWARD_ARGS[@]} -gt 0 ]]; then
    env -u ELECTRON_RUN_AS_NODE -u T3CODE_DESKTOP_HOST_SCOPE -u __CFBundleIdentifier open -n \
      --env "T3CODE_HOME=$ISOLATED_HOME" \
      --env "T3CODE_PORT=$port" \
      "$APP_CANDIDATE" --args "${FORWARD_ARGS[@]}"
  else
    env -u ELECTRON_RUN_AS_NODE -u T3CODE_DESKTOP_HOST_SCOPE -u __CFBundleIdentifier open -n \
      --env "T3CODE_HOME=$ISOLATED_HOME" \
      --env "T3CODE_PORT=$port" \
      "$APP_CANDIDATE"
  fi
}

if [[ -n "${T3CODE_PORT+x}" ]]; then
  PORT="${T3CODE_PORT//[[:space:]]/}"
  if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    echo "Invalid T3CODE_PORT: '$T3CODE_PORT' (must be an integer between 1 and 65535)." >&2
    exit 1
  fi
  if ! is_port_available "$PORT"; then
    echo "Requested T3CODE_PORT=$PORT is already in use or cannot be bound." >&2
    exit 1
  fi
  launch_app "$PORT"
  exit $?
fi

PORT=14773
ATTEMPTS=0
MAX_LAUNCH_ATTEMPTS=5
while (( PORT <= 65535 && ATTEMPTS < MAX_LAUNCH_ATTEMPTS )); do
  while (( PORT <= 65535 )) && ! is_port_available "$PORT"; do
    PORT=$((PORT + 1))
  done
  if (( PORT > 65535 )); then
    echo "No free TCP port found between 14773 and 65535." >&2
    exit 1
  fi
  ATTEMPTS=$((ATTEMPTS + 1))
  if launch_app "$PORT"; then
    exit 0
  fi
  echo "Launch failed on T3CODE_PORT=$PORT; retrying next port..." >&2
  PORT=$((PORT + 1))
done

echo "Failed to launch $APP_NAME after $ATTEMPTS port attempt(s)." >&2
exit 1
