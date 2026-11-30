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
FORK_FEATURES_FILE="$ROOT_DIR/packages/shared/src/fork/features.json"

DELETED_PATHS=()
ALLOWED_I18N_LOCALES=()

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

load_allowed_i18n_locales() {
  ALLOWED_I18N_LOCALES=()
  if [[ -f "$FORK_FEATURES_FILE" ]] && command -v node >/dev/null 2>&1; then
    while IFS= read -r locale; do
      if [[ -n "$locale" ]]; then
        ALLOWED_I18N_LOCALES+=("$locale")
      fi
    done < <(node -e '
      const fs = require("node:fs");
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      for (const locale of cfg?.i18n?.allowedLocales ?? []) {
        if (typeof locale === "string" && locale.length > 0) console.log(locale);
      }
    ' "$FORK_FEATURES_FILE")
  fi
  if [[ "${#ALLOWED_I18N_LOCALES[@]}" -eq 0 ]]; then
    ALLOWED_I18N_LOCALES=(en zh)
  fi
}

is_allowed_i18n_locale() {
  local locale="$1"
  local allowed
  for allowed in "${ALLOWED_I18N_LOCALES[@]}"; do
    if [[ "$locale" == "$allowed" ]]; then
      return 0
    fi
  done
  return 1
}

is_disallowed_translation_file() {
  local path="$1"
  if [[ "$path" == apps/*/src/i18n/translations/*.json ]]; then
    local filename locale
    filename="${path##*/}"
    locale="${filename%.json}"
    if ! is_allowed_i18n_locale "$locale"; then
      return 0
    fi
  fi
  return 1
}

collect_matching_deleted_paths() {
  local mode="$1"
  local -a matches=()
  if [[ "${#DELETED_PATHS[@]}" -gt 0 ]]; then
    if [[ "$mode" == "unmerged" ]]; then
      while IFS= read -r -d '' file; do
        matches+=("$file")
      done < <(git diff --name-only --diff-filter=U -z -- "${DELETED_PATHS[@]}")
    else
      while IFS= read -r -d '' file; do
        matches+=("$file")
      done < <(git ls-files -z -- "${DELETED_PATHS[@]}")
    fi
  fi
  local candidate
  if [[ "$mode" == "unmerged" ]]; then
    while IFS= read -r -d '' candidate; do
      if is_disallowed_translation_file "$candidate"; then
        matches+=("$candidate")
      fi
    done < <(git diff --name-only --diff-filter=U -z)
  else
    while IFS= read -r -d '' candidate; do
      if is_disallowed_translation_file "$candidate"; then
        matches+=("$candidate")
      fi
    done < <(git ls-files -z -- 'apps/*/src/i18n/translations/*.json')
  fi
  if [[ "${#matches[@]}" -gt 0 ]]; then
    printf '%s\0' "${matches[@]}" | node -e '
      const fs = require("node:fs");
      const seen = new Set();
      for (const item of fs.readFileSync(0, "utf8").split("\0")) {
        if (item.length > 0 && !seen.has(item)) {
          seen.add(item);
          process.stdout.write(item + "\0");
        }
      }
    '
  fi
}

merge_gt_config_conflict() {
  local path="$1"
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  if ! git show ":1:$path" >"$tmp_dir/base.json" 2>/dev/null \
    || ! git show ":2:$path" >"$tmp_dir/ours.json" 2>/dev/null \
    || ! git show ":3:$path" >"$tmp_dir/theirs.json" 2>/dev/null; then
    rm -rf "$tmp_dir"
    return 1
  fi
  local allowed_json
  allowed_json="$(printf '%s\n' "${ALLOWED_I18N_LOCALES[@]}" | node -e '
    const fs = require("node:fs");
    const locales = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
    console.log(JSON.stringify(locales));
  ')"
  if ! node -e '
    const fs = require("node:fs");
    const allowed = new Set(JSON.parse(process.argv[1]));
    const files = process.argv.slice(2);
    function replaceTopLevelKey(text, keyName, replacementJson) {
      let i = 0;
      const n = text.length;
      const skipWs = () => { while (i < n && /\s/.test(text[i])) i++; };
      const readString = () => {
        const start = i++;
        while (i < n) {
          if (text[i] === "\\") i += 2;
          else if (text[i] === "\"") { i++; return text.slice(start, i); }
          else i++;
        }
        throw new Error("unterminated string");
      };
      const skipValue = () => {
        skipWs();
        const ch = text[i];
        if (ch === "\"") { readString(); return; }
        if (ch === "{" || ch === "[") {
          const close = ch === "{" ? "}" : "]";
          i++;
          while (i < n) {
            skipWs();
            if (text[i] === close) { i++; return; }
            if (ch === "{") { readString(); skipWs(); if (text[i] === ":") i++; }
            skipValue();
            skipWs();
            if (text[i] === ",") i++;
          }
          throw new Error("unterminated container");
        }
        while (i < n && !/[,\]\}\s]/.test(text[i])) i++;
      };
      skipWs();
      if (text[i] !== "{") return null;
      i++;
      while (i < n) {
        skipWs();
        if (text[i] === "}") break;
        const key = JSON.parse(readString());
        skipWs();
        if (text[i] !== ":") return null;
        i++;
        skipWs();
        const valStart = i;
        skipValue();
        const valEnd = i;
        if (key === keyName) {
          return text.slice(0, valStart) + replacementJson + text.slice(valEnd);
        }
        skipWs();
        if (text[i] === ",") i++;
      }
      return null;
    }
    const parsedDocs = files.map((file) => {
      const raw = fs.readFileSync(file, "utf8");
      return { file, raw, json: JSON.parse(raw) };
    });
    const defaults = new Set(parsedDocs.map((doc) => doc.json.defaultLocale));
    if (defaults.size !== 1) process.exit(1);
    const defaultLocale = parsedDocs[0].json.defaultLocale;
    const targetLocales = [...allowed].filter((locale) => locale !== defaultLocale);
    const targetText = JSON.stringify(targetLocales);
    for (const doc of parsedDocs) {
      if (!Array.isArray(doc.json.locales)) process.exit(1);
      const updated = replaceTopLevelKey(doc.raw, "locales", targetText);
      if (updated === null) process.exit(1);
      fs.writeFileSync(doc.file, updated);
    }
  ' "$allowed_json" "$tmp_dir/base.json" "$tmp_dir/ours.json" "$tmp_dir/theirs.json"; then
    rm -rf "$tmp_dir"
    return 1
  fi
  if ! git merge-file -p "$tmp_dir/ours.json" "$tmp_dir/base.json" "$tmp_dir/theirs.json" >"$tmp_dir/merged.json" 2>/dev/null; then
    rm -rf "$tmp_dir"
    return 1
  fi
  if ! node -e '
    const fs = require("node:fs");
    JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  ' "$tmp_dir/merged.json" 2>/dev/null; then
    rm -rf "$tmp_dir"
    return 1
  fi
  cp "$tmp_dir/merged.json" "$ROOT_DIR/$path"
  rm -rf "$tmp_dir"
  git add -- "$path"
  return 0
}

prune_tracked_gt_config_locales() {
  if ! command -v node >/dev/null 2>&1; then
    return 0
  fi
  local allowed_json changed=0 path
  allowed_json="$(printf '%s\n' "${ALLOWED_I18N_LOCALES[@]}" | node -e '
    const fs = require("node:fs");
    const locales = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
    console.log(JSON.stringify(locales));
  ')"
  while IFS= read -r -d '' path; do
    if node -e '
      const fs = require("node:fs");
      const allowed = new Set(JSON.parse(process.argv[1]));
      const file = process.argv[2];
      const raw = fs.readFileSync(file, "utf8");
      const json = JSON.parse(raw);
      if (!Array.isArray(json.locales)) process.exit(1);
      const filtered = json.locales.filter((locale) => allowed.has(locale));
      if (filtered.length === json.locales.length) process.exit(1);
      let i = 0;
      const n = raw.length;
      const skipWs = () => { while (i < n && /\s/.test(raw[i])) i++; };
      const readString = () => {
        const start = i++;
        while (i < n) {
          if (raw[i] === "\\") i += 2;
          else if (raw[i] === "\"") { i++; return raw.slice(start, i); }
          else i++;
        }
        throw new Error("unterminated string");
      };
      const skipValue = () => {
        skipWs();
        const ch = raw[i];
        if (ch === "\"") { readString(); return; }
        if (ch === "{" || ch === "[") {
          const close = ch === "{" ? "}" : "]";
          i++;
          while (i < n) {
            skipWs();
            if (raw[i] === close) { i++; return; }
            if (ch === "{") { readString(); skipWs(); if (raw[i] === ":") i++; }
            skipValue();
            skipWs();
            if (raw[i] === ",") i++;
          }
          throw new Error("unterminated container");
        }
        while (i < n && !/[,\]\}\s]/.test(raw[i])) i++;
      };
      skipWs();
      if (raw[i] !== "{") process.exit(1);
      i++;
      while (i < n) {
        skipWs();
        if (raw[i] === "}") break;
        const key = JSON.parse(readString());
        skipWs();
        if (raw[i] !== ":") process.exit(1);
        i++;
        skipWs();
        const valStart = i;
        skipValue();
        const valEnd = i;
        if (key === "locales") {
          const updated = raw.slice(0, valStart) + JSON.stringify(filtered) + raw.slice(valEnd);
          fs.writeFileSync(file, updated);
          process.exit(0);
        }
        skipWs();
        if (raw[i] === ",") i++;
      }
      process.exit(1);
    ' "$allowed_json" "$ROOT_DIR/$path"; then
      git add -- "$path"
      changed=$((changed + 1))
    fi
  done < <(git ls-files -z -- 'apps/*/gt.config.json')
  return "$changed"
}

# Mid-sync: settle only conflicted files under fork/deleted-paths.txt, disallowed i18n JSONs,
# and gt.config.json files whose only conflict is the locales list.
# Everything else (real code conflicts, en/zh translations, clean changes, untracked files) stops normally.
resolve_deleted_conflicts() {
  local tmp_list count gt_resolved=0 gt_path
  tmp_list="$(mktemp)"
  collect_matching_deleted_paths unmerged >"$tmp_list"
  count="$(tr -dc '\0' <"$tmp_list" | wc -c | tr -d ' ')"
  if [[ "$count" -gt 0 ]]; then
    git rm -q -f --pathspec-from-file="$tmp_list" --pathspec-file-nul
    echo "==> Kept $count conflicted deleted-path / disallowed-locale file(s) deleted."
  fi
  rm -f "$tmp_list"

  while IFS= read -r -d '' gt_path; do
    if merge_gt_config_conflict "$gt_path"; then
      gt_resolved=$((gt_resolved + 1))
    fi
  done < <(git diff --name-only --diff-filter=U -z -- 'apps/*/gt.config.json')
  if [[ "$gt_resolved" -gt 0 ]]; then
    echo "==> Auto-resolved locales in $gt_resolved conflicted gt.config.json file(s)."
  fi
}

# After sync: drop files upstream added under deleted-paths or disallowed i18n locales,
# and strip any newly added disallowed locales from tracked gt.config.json files.
prune_tracked_deleted_paths() {
  local tmp_list count gt_count=0
  tmp_list="$(mktemp)"
  collect_matching_deleted_paths tracked >"$tmp_list"
  count="$(tr -dc '\0' <"$tmp_list" | wc -c | tr -d ' ')"
  if [[ "$count" -gt 0 ]]; then
    git rm -q --pathspec-from-file="$tmp_list" --pathspec-file-nul
  fi
  rm -f "$tmp_list"

  set +e
  prune_tracked_gt_config_locales
  gt_count=$?
  set -e

  if [[ "$count" -gt 0 || "$gt_count" -gt 0 ]]; then
    git commit -q -m "chore(fork): prune disallowed upstream paths and locales"
    echo "==> Pruned $count upstream file(s) and $gt_count gt.config.json locale list(s)."
  fi
}

rebase_state() {
  local git_dir
  git_dir="$(git rev-parse --git-dir)"
  echo "$(git rev-parse HEAD) $(cat "$git_dir/rebase-merge/msgnum" 2>/dev/null || true)"
}

load_deleted_paths
load_allowed_i18n_locales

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
