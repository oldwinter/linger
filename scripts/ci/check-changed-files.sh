#!/usr/bin/env bash
set -euo pipefail

# Formats, lints and checks the English-only rule on the files a change adds
# or modifies. Published built-in Skill versions are immutable and never
# reformatted. Translation catalogs under apps/{web,desktop}/src/i18n/locales/,
# the bilingual release changelog at docs/changelog/releases.json, and the
# Simplified Chinese LingerX user manual under docs/manual/ are formatted like
# any other file and are the only places the English-only rule does not apply.
#
# Usage: check-changed-files.sh <base> <head>   diff two commits (the gate)
#        check-changed-files.sh <base> --worktree
#          diff the working tree, plus untracked files (local make check)
#        check-changed-files.sh <base> <head> <app-linted-paths>
#          also skip ESLint under the prefixes listed one per line in the
#          file; prettier and the English-only check still cover them

if (($# != 2 && $# != 3)); then
  echo "Usage: $0 <base> (<head> [<app-linted-paths>] | --worktree)" >&2
  exit 2
fi
base=$1
app_linted=()
if (($# == 3)); then
  [[ "$2" != --worktree ]] || {
    echo "Usage: $0 <base> (<head> [<app-linted-paths>] | --worktree)" >&2
    exit 2
  }
  while IFS= read -r prefix; do
    if [[ -n "$prefix" ]]; then app_linted+=("$prefix"); fi
  done <"$3"
fi
# When GitHub Actions runs or reruns a pull_request job, refs/pull/<n>/merge is
# a synthetic 2-parent merge commit (parent1 = merged target branch commit,
# parent2 = PR head). On reruns, pull_request.base.sha can stay frozen behind
# parent1, while a moving branch ref such as origin/<base_ref> can move ahead
# of parent1 (and select a newer merge-base if a PR commit was merged and later
# reverted on main). When head is provably a verified synthetic 2-parent PR
# merge commit, bind the effective base directly to parent1; otherwise fail
# closed to raw_base.
resolve_effective_base() {
  local raw_base=$1
  local target_head=$2

  local base_commit head_commit parent1 parent2
  base_commit="$(git rev-parse --verify --quiet "${raw_base}^{commit}" 2>/dev/null || true)"
  head_commit="$(git rev-parse --verify --quiet "${target_head}^{commit}" 2>/dev/null || true)"
  if [[ -z "$base_commit" || -z "$head_commit" || "$base_commit" == "$head_commit" ]]; then
    printf '%s\n' "$raw_base"
    return 0
  fi

  # Must be an exact 2-parent merge commit (never single-parent or octopus).
  parent1="$(git rev-parse --verify --quiet "${head_commit}^1^{commit}" 2>/dev/null || true)"
  parent2="$(git rev-parse --verify --quiet "${head_commit}^2^{commit}" 2>/dev/null || true)"
  if [[ -z "$parent1" || -z "$parent2" ]] || git rev-parse --verify --quiet "${head_commit}^3^{commit}" >/dev/null 2>&1; then
    printf '%s\n' "$raw_base"
    return 0
  fi

  # Already aligned with parent1.
  if [[ "$base_commit" == "$parent1" ]]; then
    printf '%s\n' "$raw_base"
    return 0
  fi

  # Never rewrite base on non-pull_request CI events (e.g. push or merge_group).
  if [[ -n "${GITHUB_EVENT_NAME:-}" && "${GITHUB_EVENT_NAME}" != "pull_request" ]]; then
    printf '%s\n' "$raw_base"
    return 0
  fi

  # If GITHUB_REF is set, it must be a synthetic PR merge ref; any other ref
  # conflicts with a synthetic PR merge.
  local github_ref="${GITHUB_REF:-}"
  if [[ -n "$github_ref" ]] && [[ ! "$github_ref" =~ ^refs/pull/[0-9]+/merge$ ]]; then
    printf '%s\n' "$raw_base"
    return 0
  fi

  # Proof 1: if PR_HEAD_SHA is provided, it MUST be a strict 40-hex commit OID
  # (never a symbolic ref such as `main`) matching parent2 and distinct from
  # parent1. Any malformed or mismatched PR_HEAD_SHA fails closed immediately.
  local pr_head_matched=false
  if [[ -n "${PR_HEAD_SHA:-}" ]]; then
    if [[ ! "${PR_HEAD_SHA}" =~ ^[0-9a-fA-F]{40}$ ]]; then
      printf '%s\n' "$raw_base"
      return 0
    fi
    local pr_head_lower
    pr_head_lower="$(printf '%s' "${PR_HEAD_SHA}" | tr '[:upper:]' '[:lower:]')"
    if [[ "$parent2" != "$pr_head_lower" || "$parent1" == "$pr_head_lower" ]]; then
      printf '%s\n' "$raw_base"
      return 0
    fi
    pr_head_matched=true
  fi

  # Verify all present head-binding signals (local/remote pull merge refs and
  # strict 40-hex GITHUB_SHA). Any malformed value or mismatch conflicts and
  # fails closed; Proof 2 (without PR_HEAD_SHA) requires at least one positive
  # binding match.
  local head_binding_matches=0
  if [[ -n "$github_ref" ]]; then
    local local_pull_sha remote_pull_sha remote_merge_ref
    local_pull_sha="$(git rev-parse --verify --quiet "${github_ref}^{commit}" 2>/dev/null || true)"
    if [[ -n "$local_pull_sha" ]]; then
      if [[ "$local_pull_sha" != "$head_commit" ]]; then
        printf '%s\n' "$raw_base"
        return 0
      fi
      head_binding_matches=$((head_binding_matches + 1))
    fi
    remote_merge_ref="refs/remotes/${github_ref#refs/}"
    remote_pull_sha="$(git rev-parse --verify --quiet "${remote_merge_ref}^{commit}" 2>/dev/null || true)"
    if [[ -n "$remote_pull_sha" ]]; then
      if [[ "$remote_pull_sha" != "$head_commit" ]]; then
        printf '%s\n' "$raw_base"
        return 0
      fi
      head_binding_matches=$((head_binding_matches + 1))
    fi
  fi

  if [[ -n "${GITHUB_SHA:-}" ]]; then
    if [[ ! "${GITHUB_SHA}" =~ ^[0-9a-fA-F]{40}$ ]]; then
      printf '%s\n' "$raw_base"
      return 0
    fi
    local gh_sha_lower
    gh_sha_lower="$(printf '%s' "${GITHUB_SHA}" | tr '[:upper:]' '[:lower:]')"
    if [[ "$gh_sha_lower" != "$head_commit" ]]; then
      printf '%s\n' "$raw_base"
      return 0
    fi
    head_binding_matches=$((head_binding_matches + 1))
  fi

  if [[ "$pr_head_matched" == true ]] || { [[ -z "${PR_HEAD_SHA:-}" && -n "$github_ref" ]] && ((head_binding_matches >= 1)); }; then
    printf '%s\n' "$parent1"
  else
    printf '%s\n' "$raw_base"
  fi
}

tmp_dir="${TMPDIR:-/tmp}"
tmp_dir="${tmp_dir%/}"
changed_list_file="$(mktemp "${tmp_dir}/check-changed-files.XXXXXX")"
trap 'rm -f "${changed_list_file:-}"' EXIT

if [[ "$2" == --worktree ]]; then
  head_commit="$(git rev-parse --verify --quiet "HEAD^{commit}" 2>/dev/null || true)"
  effective_base="$(resolve_effective_base "$base" "HEAD")"
  git -c core.quotePath=false diff -z --name-only --no-renames --diff-filter=ACMRT "$effective_base" >"$changed_list_file"
  git -c core.quotePath=false ls-files -z --others --exclude-standard >>"$changed_list_file"
else
  head=$2
  head_commit="$(git rev-parse --verify --quiet "${head}^{commit}" 2>/dev/null || true)"
  effective_base="$(resolve_effective_base "$base" "$head")"
  git -c core.quotePath=false diff -z --name-only --no-renames --diff-filter=ACMRT "$effective_base" "$head" >"$changed_list_file"
fi

changed_file_count=0
prettier_files=()
eslint_files=()
english_only_files=()
while IFS= read -r -d '' file; do
  [[ "$file" =~ ^skills/builtin/[^/]+/[^/]+/ ]] && continue
  [[ -f "$file" ]] || continue
  changed_file_count=$((changed_file_count + 1))
  case "$file" in
    *.cjs | *.css | *.html | *.js | *.json | *.jsonc | *.jsx | *.md | *.mdx | *.mjs | *.mts | *.scss | *.ts | *.tsx | *.yaml | *.yml)
      prettier_files+=("$file")
      ;;
  esac
  case "$file" in
    *.cjs | *.cts | *.js | *.jsx | *.mjs | *.mts | *.ts | *.tsx)
      app_lints=false
      for prefix in ${app_linted[@]+"${app_linted[@]}"}; do
        if [[ "$file" == "$prefix"* ]]; then
          app_lints=true
          break
        fi
      done
      if [[ "$app_lints" == false ]]; then eslint_files+=("$file"); fi
      ;;
  esac
  # Translation catalogs (Web, desktop shell, CLI synonyms, mobile), the bilingual release changelog, and the Simplified Chinese LingerX user manual.
  case "$file" in
    apps/web/src/i18n/locales/* | apps/desktop/src/i18n/locales/* | apps/teamhub-cli/src/i18n/locales/* | mobile/internal/i18n/locales/* | mobile/android/app/src/main/res/values-zh-rCN/* | mobile/ios/*/zh-Hans.lproj/* | docs/changelog/releases.json | docs/manual/*) ;;
    *) english_only_files+=("$file") ;;
  esac
done <"$changed_list_file"
rm -f "$changed_list_file"
changed_list_file=""

if [[ "$2" == --worktree ]]; then
  head_label="${head_commit:-worktree}"
  if [[ "$effective_base" != "$base" ]]; then
    echo "check-changed-files: BASE=$base EFFECTIVE_BASE=$effective_base HEAD=$head_label mode=worktree changed_file_count=$changed_file_count"
  else
    echo "check-changed-files: BASE=$base HEAD=$head_label mode=worktree changed_file_count=$changed_file_count"
  fi
else
  head_label="${head_commit:-$head}"
  if [[ "$effective_base" != "$base" ]]; then
    echo "check-changed-files: BASE=$base EFFECTIVE_BASE=$effective_base HEAD=$head_label changed_file_count=$changed_file_count"
  else
    echo "check-changed-files: BASE=$base HEAD=$head_label changed_file_count=$changed_file_count"
  fi
fi

# Keep large merge ranges within the Node heap budget by checking files in
# bounded batches while preserving the same formatter and linter arguments.
if [[ -n "${CHECK_FILES_BATCH_SIZE:-}" && ! "$CHECK_FILES_BATCH_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "CHECK_FILES_BATCH_SIZE must be a positive integer" >&2
  exit 2
fi
CHECK_FILES_MAX_PARALLEL="${CHECK_FILES_MAX_PARALLEL:-4}"
if [[ ! "$CHECK_FILES_MAX_PARALLEL" =~ ^[1-9][0-9]*$ ]]; then
  echo "CHECK_FILES_MAX_PARALLEL must be a positive integer" >&2
  exit 2
fi
CHECK_FILES_PRETTIER_BATCH_SIZE="${CHECK_FILES_PRETTIER_BATCH_SIZE:-128}"
if [[ ! "$CHECK_FILES_PRETTIER_BATCH_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "CHECK_FILES_PRETTIER_BATCH_SIZE must be a positive integer" >&2
  exit 2
fi

stop_batches() {
  trap '' INT TERM HUP
  local pid
  local -a groups=()
  # Include a job interrupted between launch and recording $! in the queue.
  for pid in $(jobs -p); do
    groups+=("$pid")
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  if ((${#groups[@]})); then
    sleep 1
    for pid in "${groups[@]}"; do
      kill -KILL -- "-$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    done
  fi
  exit "$1"
}

run_batched_checks() {
  local batch_size=$1
  local max_parallel=$2
  shift 2
  local -a files=()
  while (($# > 0)) && [[ "$1" != "--" ]]; do
    files+=("$1")
    shift
  done
  if (($# == 0)); then
    echo "run_batched_checks requires a command after --" >&2
    return 2
  fi
  shift
  local -a command=("$@")
  local -a sizes=()
  if [[ "$batch_size" == auto ]]; then
    # Git lists files in path order. Keep every apps/* and packages/* workspace
    # in its own ESLint process so one process never loads multiple TypeScript
    # projects into the same Node heap while still reusing the project within
    # each workspace. Non-workspace files (outside typedFiles) share mixed
    # batches.
    local -a grouped=() mixed=()
    local start=0 end prefix count parts size
    while ((start < ${#files[@]})); do
      end=$((start + 1))
      if [[ "${files[start]}" =~ ^(apps|packages)/[^/]+/ ]]; then
        prefix=${BASH_REMATCH[0]}
        while ((end < ${#files[@]})) && [[ "${files[end]}" == "$prefix"* ]]; do
          ((end += 1))
        done
        count=$((end - start))
        grouped+=("${files[@]:start:count}")
        parts=$(((count + 159) / 160))
        while ((parts > 0)); do
          size=$(((count + parts - 1) / parts))
          sizes+=("$size")
          count=$((count - size))
          parts=$((parts - 1))
        done
      else
        mixed+=("${files[start]}")
      fi
      start=$end
    done
    files=(${grouped[@]+"${grouped[@]}"} ${mixed[@]+"${mixed[@]}"})
    batch_size=96
  fi
  local -a pids=()
  local failed=0
  local offset=0 batch=0 length
  # Give each pnpm invocation its own process group so a signal sent only
  # to this script reaches both the wrapper and its formatter/linter.
  set -m
  trap 'stop_batches 130' INT
  trap 'stop_batches 143' TERM
  trap 'stop_batches 129' HUP
  while ((offset < ${#files[@]})); do
    while ((${#pids[@]} >= max_parallel)); do
      if ! wait "${pids[0]}"; then failed=1; fi
      pids=("${pids[@]:1}")
    done
    length=${sizes[batch]:-$batch_size}
    "${command[@]}" "${files[@]:offset:length}" </dev/null &
    pids+=("$!")
    ((offset += length))
    ((batch += 1))
  done
  for pid in "${pids[@]}"; do
    if ! wait "$pid"; then failed=1; fi
  done
  trap - INT TERM HUP
  set +m
  return "$failed"
}

if ((${#prettier_files[@]} > 0)); then
  run_batched_checks "$CHECK_FILES_PRETTIER_BATCH_SIZE" "$CHECK_FILES_MAX_PARALLEL" "${prettier_files[@]}" -- pnpm exec prettier --check
fi
if ((${#eslint_files[@]} > 0)); then
  run_batched_checks "${CHECK_FILES_BATCH_SIZE:-auto}" "$CHECK_FILES_MAX_PARALLEL" "${eslint_files[@]}" -- pnpm exec eslint
fi

# The repository is English-only. Only CJK ideographs are rejected, so tests
# may still use kana, Hangul, and full-width punctuation as unspaced scripts.
# git grep exits 1 when nothing matches; any other non-zero status is an error
# (for example a git without PCRE), which must fail the check rather than pass
# it. --untracked lets the local run see files not yet added.
if ((${#english_only_files[@]} > 0)); then
  cjk_status=0
  LC_ALL=C git grep --untracked -nIP '(*UTF)[\x{3400}-\x{4DBF}\x{4E00}-\x{9FFF}\x{F900}-\x{FAFF}]' -- "${english_only_files[@]}" || cjk_status=$?
  if ((cjk_status == 0)); then
    echo "Changed files contain Chinese characters; the repository is English-only (see AGENTS.md)." >&2
    exit 1
  elif ((cjk_status != 1)); then
    echo "The English-only check could not run (git grep exited $cjk_status)." >&2
    exit 1
  fi
fi
