#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MODE="rebase"
PUSH_AFTER=0

for arg in "$@"; do
  case "$arg" in
    --merge) MODE="merge" ;;
    --rebase) MODE="rebase" ;;
    --push) PUSH_AFTER=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./fork/sync-upstream.sh [--rebase|--merge] [--push]

Fetch upstream (pingdotgg/t3code) and update local main on top of upstream/main.
  --rebase   Rebase local main onto upstream/main (default)
  --merge    Merge upstream/main into local main instead of rebasing
  --push     Push updated main to origin after syncing
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" != "main" ]]; then
  echo "Error: expected to be on branch 'main', currently on '$CURRENT_BRANCH'." >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean. Commit or stash changes before syncing." >&2
  exit 1
fi

if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "Adding upstream remote https://github.com/pingdotgg/t3code.git..."
  git remote add upstream https://github.com/pingdotgg/t3code.git
fi

echo "==> Fetching upstream/main..."
git fetch upstream main

ORIGIN_SHA=""
if git remote get-url origin >/dev/null 2>&1; then
  echo "==> Fetching origin/main..."
  git fetch origin main
  ORIGIN_SHA="$(git rev-parse --verify refs/remotes/origin/main 2>/dev/null || true)"
  if [[ -n "$ORIGIN_SHA" ]]; then
    REMOTE_ONLY="$(git cherry HEAD "$ORIGIN_SHA" | grep '^+' || true)"
    if [[ -n "$REMOTE_ONLY" ]]; then
      echo "Error: origin/main contains commits missing from local main:" >&2
      echo "$REMOTE_ONLY" >&2
      echo "Pull or integrate origin/main before syncing upstream." >&2
      exit 1
    fi
  fi
fi

BEFORE_HEAD="$(git rev-parse --short HEAD)"
UPSTREAM_HEAD="$(git rev-parse --short upstream/main)"

if [[ "$MODE" == "merge" ]]; then
  echo "==> Merging upstream/main ($UPSTREAM_HEAD) into main ($BEFORE_HEAD)..."
  git merge --no-edit upstream/main
else
  echo "==> Rebasing main ($BEFORE_HEAD) onto upstream/main ($UPSTREAM_HEAD)..."
  git rebase upstream/main
fi

AFTER_HEAD="$(git rev-parse --short HEAD)"
echo "==> Sync complete: $BEFORE_HEAD -> $AFTER_HEAD (upstream/main: $UPSTREAM_HEAD)"

if [[ "$PUSH_AFTER" -eq 1 ]] && git remote get-url origin >/dev/null 2>&1; then
  if [[ -z "$ORIGIN_SHA" ]]; then
    echo "==> Pushing main to origin and setting upstream..."
    git push -u origin main
  elif git merge-base --is-ancestor "$ORIGIN_SHA" HEAD; then
    echo "==> Pushing fast-forward main to origin..."
    git push origin main
  else
    echo "==> Pushing rebased main to origin (--force-with-lease=refs/heads/main:${ORIGIN_SHA})..."
    git push --force-with-lease="refs/heads/main:${ORIGIN_SHA}" origin main
  fi
fi
