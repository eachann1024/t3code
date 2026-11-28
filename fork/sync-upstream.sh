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
DELETED_PATHS_FILE="$ROOT_DIR/fork/deleted-paths.txt"

load_deleted_paths() {
  DELETED_PATHS=()
  if [[ -f "$DELETED_PATHS_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%%#*}"
      line="$(printf '%s' "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      [[ -n "$line" ]] && DELETED_PATHS+=("$line")
    done < "$DELETED_PATHS_FILE"
  fi
}

prune_deleted_paths() {
  if [[ "${#DELETED_PATHS[@]}" -eq 0 ]]; then
    return 0
  fi
  local existing=()
  local tracked=()
  for p in "${DELETED_PATHS[@]}"; do
    if [[ -e "$p" || -L "$p" ]]; then
      existing+=("$p")
    fi
    if git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || git ls-files -u -- "$p" | grep -q .; then
      tracked+=("$p")
    fi
  done
  if [[ "${#tracked[@]}" -gt 0 ]]; then
    git rm -rf --ignore-unmatch -q -- "${tracked[@]}"
  fi
  for p in "${existing[@]}"; do
    rm -rf -- "$p"
  done
}

load_deleted_paths

if [[ "$MODE" == "merge" ]]; then
  echo "==> Merging upstream/main ($UPSTREAM_HEAD) into main ($BEFORE_HEAD)..."
  set +e
  git merge --no-edit upstream/main
  MERGE_STATUS=$?
  set -e
  if [[ "$MERGE_STATUS" -ne 0 ]]; then
    prune_deleted_paths
    REMAINING_CONFLICTS="$(git diff --name-only --diff-filter=U)"
    if [[ -n "$REMAINING_CONFLICTS" ]]; then
      echo "Error: merge conflicts remain outside fork/deleted-paths.txt:" >&2
      echo "$REMAINING_CONFLICTS" >&2
      exit 1
    fi
    git commit --no-edit
  fi
  prune_deleted_paths
  if [[ -n "$(git status --porcelain)" ]]; then
    git commit -m "chore(fork): prune upstream files matching deleted-paths"
  fi
else
  echo "==> Rebasing main ($BEFORE_HEAD) onto upstream/main ($UPSTREAM_HEAD)..."
  set +e
  git rebase upstream/main
  REBASE_STATUS=$?
  set -e
  while [[ "$REBASE_STATUS" -ne 0 ]]; do
    if [[ ! -d "$(git rev-parse --git-dir)/rebase-merge" && ! -d "$(git rev-parse --git-dir)/rebase-apply" ]]; then
      exit "$REBASE_STATUS"
    fi
    prune_deleted_paths
    REMAINING_CONFLICTS="$(git diff --name-only --diff-filter=U)"
    if [[ -n "$REMAINING_CONFLICTS" ]]; then
      echo "Error: rebase conflicts remain outside fork/deleted-paths.txt:" >&2
      echo "$REMAINING_CONFLICTS" >&2
      exit 1
    fi
    set +e
    if git diff --cached --quiet; then
      GIT_EDITOR=true git rebase --skip
    else
      GIT_EDITOR=true git rebase --continue
    fi
    REBASE_STATUS=$?
    set -e
  done
  prune_deleted_paths
  if [[ -n "$(git status --porcelain)" ]]; then
    git commit -m "chore(fork): prune upstream files matching deleted-paths"
  fi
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
