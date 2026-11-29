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

DELETED_PATHS=()

load_deleted_paths() {
  DELETED_PATHS=()
  if [[ -f "$DELETED_PATHS_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%%#*}"
      line="$(printf '%s' "$line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      if [[ -n "$line" ]]; then
        DELETED_PATHS+=("$line")
      fi
    done < "$DELETED_PATHS_FILE"
  fi
}

# Mid-sync: settle only the conflicted tracked files that live under a deleted path, as deletions.
# Everything else (other conflicts, clean changes, untracked or ignored local files) is left alone.
resolve_deleted_conflicts() {
  if [[ "${#DELETED_PATHS[@]}" -eq 0 ]]; then
    return 0
  fi
  local count
  count="$(git diff --name-only --diff-filter=U -- "${DELETED_PATHS[@]}" | wc -l | tr -d ' ')"
  if [[ "$count" -eq 0 ]]; then
    return 0
  fi
  git diff --name-only --diff-filter=U -z -- "${DELETED_PATHS[@]}" \
    | git rm -q -f --pathspec-from-file=- --pathspec-file-nul
  echo "==> Kept $count conflicted file(s) under fork/deleted-paths.txt deleted."
}

# After sync: drop files upstream added under a deleted path. Only tracked files are removed, so
# ignored build output and other local files in those directories survive.
prune_tracked_deleted_paths() {
  if [[ "${#DELETED_PATHS[@]}" -eq 0 ]]; then
    return 0
  fi
  local count
  count="$(git ls-files -- "${DELETED_PATHS[@]}" | wc -l | tr -d ' ')"
  if [[ "$count" -eq 0 ]]; then
    return 0
  fi
  git ls-files -z -- "${DELETED_PATHS[@]}" \
    | git rm -q --pathspec-from-file=- --pathspec-file-nul
  git commit -q -m "chore(fork): prune upstream files matching deleted-paths"
  echo "==> Pruned $count upstream file(s) under fork/deleted-paths.txt."
}

rebase_state() {
  local git_dir
  git_dir="$(git rev-parse --git-dir)"
  echo "$(git rev-parse HEAD) $(cat "$git_dir/rebase-merge/msgnum" 2>/dev/null || true)"
}

load_deleted_paths

if [[ "$MODE" == "merge" ]]; then
  echo "==> Merging upstream/main ($UPSTREAM_HEAD) into main ($BEFORE_HEAD)..."
  set +e
  git merge --no-edit upstream/main
  MERGE_STATUS=$?
  set -e
  if [[ "$MERGE_STATUS" -ne 0 ]]; then
    if ! git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
      exit "$MERGE_STATUS"
    fi
    resolve_deleted_conflicts
    REMAINING_CONFLICTS="$(git diff --name-only --diff-filter=U)"
    if [[ -n "$REMAINING_CONFLICTS" ]]; then
      echo "Error: merge conflicts remain outside fork/deleted-paths.txt:" >&2
      echo "$REMAINING_CONFLICTS" >&2
      echo "Resolve them, commit the merge, then rerun this script." >&2
      exit 1
    fi
    git commit -q --no-edit
  fi
  prune_tracked_deleted_paths
else
  echo "==> Rebasing main ($BEFORE_HEAD) onto upstream/main ($UPSTREAM_HEAD)..."
  set +e
  git rebase upstream/main
  REBASE_STATUS=$?
  set -e
  while [[ "$REBASE_STATUS" -ne 0 ]]; do
    GIT_DIR_PATH="$(git rev-parse --git-dir)"
    if [[ ! -d "$GIT_DIR_PATH/rebase-merge" && ! -d "$GIT_DIR_PATH/rebase-apply" ]]; then
      exit "$REBASE_STATUS"
    fi
    resolve_deleted_conflicts
    REMAINING_CONFLICTS="$(git diff --name-only --diff-filter=U)"
    if [[ -n "$REMAINING_CONFLICTS" ]]; then
      echo "Error: rebase conflicts remain outside fork/deleted-paths.txt:" >&2
      echo "$REMAINING_CONFLICTS" >&2
      echo "Resolve them, run 'git rebase --continue' until it finishes, then rerun this script." >&2
      exit 1
    fi
    STATE_BEFORE="$(rebase_state)"
    set +e
    if git diff --cached --quiet; then
      GIT_EDITOR=true git rebase --skip
    else
      GIT_EDITOR=true git rebase --continue
    fi
    REBASE_STATUS=$?
    set -e
    if [[ "$REBASE_STATUS" -ne 0 && "$(rebase_state)" == "$STATE_BEFORE" ]]; then
      echo "Error: the rebase did not advance. Finish it by hand, then rerun this script." >&2
      exit 1
    fi
  done
  prune_tracked_deleted_paths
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
