#!/usr/bin/env bash
set -euo pipefail

# Enterprise backup, checksum verification, disaster-recovery restore, and
# post-restore audit hash-chain verification for Linger On-Premises.
#
# Subcommands:
#   backup   Create PostgreSQL pg_dump + attachments/agent volume archives + SHA256SUMS
#   verify   Verify SHA256SUMS integrity of an existing backup directory
#   restore  Verify SHA256SUMS, restore PostgreSQL + volumes, run migrations,
#            restart services, and invoke lingerx-license-tool verify-audit

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.enterprise.yml"
ENV_FILE="${DEPLOY_DIR}/.env.enterprise"

PROJECT_NAME="${COMPOSE_PROJECT_NAME:-linger-enterprise}"
BACKUP_ROOT="${BACKUP_DIR:-${DEPLOY_DIR}/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
LICENSE_TOOL_BIN="${LICENSE_TOOL_BIN:-lingerx-license-tool}"
AUDIT_EXPORT_PATH=""
SKIP_AUDIT_VERIFY=false
PROFILES=""

usage() {
  cat <<'EOF'
Usage: backup-restore.sh <backup|verify|restore> [options]

Subcommands:
  backup                  Create timestamped PostgreSQL + volume backup with SHA256SUMS
  verify <backup-dir>     Verify SHA256SUMS of a backup directory without altering state
  restore <backup-dir>    Verify checksums, restore DB + attachments, restart stack, and
                          run lingerx-license-tool verify-audit to confirm audit chain integrity

Options:
  --deploy-dir <dir>         Deployment directory (default: deploy/enterprise)
  --env-file <path>          Environment file (default: <deploy-dir>/.env.enterprise)
  --backup-dir <dir>         Root directory for backups (default: BACKUP_DIR or <deploy-dir>/backups)
  --retention-days <days>    Prune backups older than N days after backup (0 disables, default: 30)
  --profiles <csv>           Optional compose profiles active in this deployment (e.g. tls,ollama)
  --license-tool-bin <path>  Path to lingerx-license-tool binary (default: lingerx-license-tool)
  --audit-export <path>      Optional exported audit JSONL bundle for verify-audit
  --skip-audit-verify        Skip post-restore lingerx-license-tool verify-audit (not recommended)
  -h, --help                 Show this help message
EOF
}

log() {
  printf '[backup-restore] %s\n' "$*"
}

die() {
  printf '[backup-restore] ERROR: %s\n' "$*" >&2
  exit 1
}

read_env_key() {
  local file="$1"
  local key="$2"
  [[ -f "$file" ]] || return 0
  awk -v k="$key" '
    index($0, k "=") == 1 {
      print substr($0, length(k) + 2)
      exit
    }
  ' "$file"
}

compute_sha256sums() {
  local dir="$1"
  local files=()
  while IFS= read -r rel; do
    files+=("$rel")
  done < <(cd "$dir" && find . -maxdepth 2 -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort)

  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "${files[@]}" > SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 "${files[@]}" > SHA256SUMS
    else
      die "neither sha256sum nor shasum is installed"
    fi
  )
}

verify_sha256sums() {
  local dir="$1"
  [[ -d "$dir" ]] || die "backup directory does not exist: ${dir}"
  [[ -f "${dir}/SHA256SUMS" ]] || die "missing SHA256SUMS in backup directory: ${dir}"
  log "Verifying SHA256SUMS in ${dir}..."
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -c SHA256SUMS
    else
      die "neither sha256sum nor shasum is installed"
    fi
  )
}

if (($# == 0)); then
  usage
  exit 1
fi

COMMAND="$1"
shift
TARGET_BACKUP=""

if [[ "$COMMAND" == "-h" || "$COMMAND" == "--help" ]]; then
  usage
  exit 0
fi

if [[ "$COMMAND" == "verify" || "$COMMAND" == "restore" ]]; then
  if (($# > 0)) && [[ "$1" != --* ]]; then
    TARGET_BACKUP="$1"
    shift
  fi
fi

while (($# > 0)); do
  case "$1" in
    --deploy-dir)
      DEPLOY_DIR="$(cd "${2:?missing value for --deploy-dir}" && pwd)"
      COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.enterprise.yml"
      ENV_FILE="${DEPLOY_DIR}/.env.enterprise"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:?missing value for --env-file}"
      shift 2
      ;;
    --backup-dir)
      BACKUP_ROOT="${2:?missing value for --backup-dir}"
      shift 2
      ;;
    --retention-days)
      RETENTION_DAYS="${2:?missing value for --retention-days}"
      shift 2
      ;;
    --profiles)
      PROFILES="${2:?missing value for --profiles}"
      shift 2
      ;;
    --license-tool-bin)
      LICENSE_TOOL_BIN="${2:?missing value for --license-tool-bin}"
      shift 2
      ;;
    --audit-export)
      AUDIT_EXPORT_PATH="${2:?missing value for --audit-export}"
      shift 2
      ;;
    --skip-audit-verify)
      SKIP_AUDIT_VERIFY=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

COMPOSE_ARGS=(-f "$COMPOSE_FILE")
[[ -f "$ENV_FILE" ]] && COMPOSE_ARGS+=(--env-file "$ENV_FILE")
if [[ -n "$PROFILES" ]]; then
  IFS=',' read -r -a PROFILE_LIST <<< "$PROFILES"
  for p in "${PROFILE_LIST[@]}"; do
    p="$(echo "$p" | tr -d '[:space:]')"
    [[ -n "$p" ]] && COMPOSE_ARGS+=(--profile "$p")
  done
fi

PG_USER="$(read_env_key "$ENV_FILE" "POSTGRES_USER")"
PG_USER="${PG_USER:-linger}"
PG_DB="$(read_env_key "$ENV_FILE" "POSTGRES_DB")"
PG_DB="${PG_DB:-linger_enterprise}"
PG_PASS="$(read_env_key "$ENV_FILE" "POSTGRES_PASSWORD")"

archive_volume() {
  local volume_name="$1"
  local dest_file="$2"
  local full_vol="${PROJECT_NAME}_${volume_name}"

  if ! docker volume inspect "$full_vol" >/dev/null 2>&1; then
    log "Volume ${full_vol} not found; skipping."
    return 0
  fi

  log "Archiving Docker volume ${full_vol} -> $(basename "$dest_file")..."
  if [[ "$dest_file" == *.tar.zst ]]; then
    docker run --rm -v "${full_vol}:/source:ro" alpine:3.22 \
      tar -C /source -cf - . | zstd -T0 -6 --force -o "$dest_file"
  else
    docker run --rm -v "${full_vol}:/source:ro" alpine:3.22 \
      tar -C /source -czf - . > "$dest_file"
  fi
}

restore_volume() {
  local volume_name="$1"
  local src_file="$2"
  local full_vol="${PROJECT_NAME}_${volume_name}"

  [[ -f "$src_file" ]] || return 0
  docker volume create "$full_vol" >/dev/null
  log "Restoring Docker volume ${full_vol} from $(basename "$src_file")..."
  if [[ "$src_file" == *.tar.zst ]]; then
    zstd -dc "$src_file" | docker run --rm -i -v "${full_vol}:/target" alpine:3.22 \
      sh -c 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -C /target -xf -'
  else
    docker run --rm -i -v "${full_vol}:/target" alpine:3.22 \
      sh -c 'find /target -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -C /target -xzf -' < "$src_file"
  fi
}

resolve_license_tool() {
  if [[ -x "$LICENSE_TOOL_BIN" ]]; then
    printf '%s\n' "$LICENSE_TOOL_BIN"
    return 0
  fi
  if command -v "$LICENSE_TOOL_BIN" >/dev/null 2>&1; then
    command -v "$LICENSE_TOOL_BIN"
    return 0
  fi
  if [[ -x "${DEPLOY_DIR}/bin/lingerx-license-tool" ]]; then
    printf '%s\n' "${DEPLOY_DIR}/bin/lingerx-license-tool"
    return 0
  fi
  return 1
}

run_audit_chain_verification() {
  local backup_dir="$1"
  local audit_file="$AUDIT_EXPORT_PATH"
  if [[ -z "$audit_file" && -f "${backup_dir}/audit-export.jsonl" ]]; then
    audit_file="${backup_dir}/audit-export.jsonl"
  fi

  local tool_bin=""
  if tool_bin="$(resolve_license_tool)"; then
    log "Running audit hash-chain verification via ${tool_bin} verify-audit..."
    if [[ -n "$audit_file" ]]; then
      "$tool_bin" verify-audit --input "$audit_file"
    else
      "$tool_bin" verify-audit --database-url "postgres://${PG_USER}:${PG_PASS}@127.0.0.1:5432/${PG_DB}?sslmode=disable"
    fi
    log "Audit hash-chain verification PASSED."
    return 0
  fi

  # Fallback: check whether teamhub container ships lingerx-license-tool.
  if docker compose "${COMPOSE_ARGS[@]}" exec -T teamhub sh -c 'command -v lingerx-license-tool >/dev/null 2>&1'; then
    log "Running audit hash-chain verification inside teamhub container..."
    docker compose "${COMPOSE_ARGS[@]}" exec -T teamhub lingerx-license-tool verify-audit
    log "Audit hash-chain verification PASSED."
    return 0
  fi

  die "lingerx-license-tool not found on host or in teamhub container; install it or pass --license-tool-bin <path> (or --skip-audit-verify to bypass)"
}

do_backup() {
  command -v docker >/dev/null 2>&1 || die "docker CLI is required"
  local stamp dest ext
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dest="${BACKUP_ROOT}/linger-backup-${stamp}"
  mkdir -p "$dest"
  chmod 700 "$dest"

  if command -v zstd >/dev/null 2>&1; then
    ext="tar.zst"
  else
    ext="tar.gz"
  fi

  log "Dumping PostgreSQL database (${PG_DB})..."
  docker compose "${COMPOSE_ARGS[@]}" exec -T postgres \
    pg_dump -U "$PG_USER" -d "$PG_DB" -Fc --no-owner --no-acl > "${dest}/database.dump"

  archive_volume "linger-teamhub-data" "${dest}/artifacts.${ext}"
  archive_volume "linger-agent-data" "${dest}/agent-data.${ext}"

  cat > "${dest}/metadata.json" <<EOF
{
  "created_at_utc": "${stamp}",
  "project_name": "${PROJECT_NAME}",
  "postgres_user": "${PG_USER}",
  "postgres_db": "${PG_DB}",
  "archive_format": "${ext}"
}
EOF

  compute_sha256sums "$dest"
  log "Backup complete and verified with SHA256SUMS: ${dest}"

  if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && ((RETENTION_DAYS > 0)); then
    log "Pruning backups older than ${RETENTION_DAYS} days under ${BACKUP_ROOT}..."
    find "$BACKUP_ROOT" -maxdepth 1 -type d -name 'linger-backup-*' -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +
  fi
}

do_restore() {
  [[ -n "$TARGET_BACKUP" ]] || die "restore requires <backup-dir>"
  command -v docker >/dev/null 2>&1 || die "docker CLI is required"

  verify_sha256sums "$TARGET_BACKUP"
  [[ -f "${TARGET_BACKUP}/database.dump" ]] || die "database.dump missing from ${TARGET_BACKUP}"

  log "Stopping application services before restore (keeping postgres running)..."
  docker compose "${COMPOSE_ARGS[@]}" stop web node-services teamhub || true
  docker compose "${COMPOSE_ARGS[@]}" up -d --wait postgres

  log "Restoring PostgreSQL database (${PG_DB}) from ${TARGET_BACKUP}/database.dump..."
  docker compose "${COMPOSE_ARGS[@]}" exec -T postgres \
    pg_restore -U "$PG_USER" -d "$PG_DB" --clean --if-exists --no-owner --no-acl < "${TARGET_BACKUP}/database.dump"

  if [[ -f "${TARGET_BACKUP}/artifacts.tar.zst" ]]; then
    restore_volume "linger-teamhub-data" "${TARGET_BACKUP}/artifacts.tar.zst"
  elif [[ -f "${TARGET_BACKUP}/artifacts.tar.gz" ]]; then
    restore_volume "linger-teamhub-data" "${TARGET_BACKUP}/artifacts.tar.gz"
  fi

  if [[ -f "${TARGET_BACKUP}/agent-data.tar.zst" ]]; then
    restore_volume "linger-agent-data" "${TARGET_BACKUP}/agent-data.tar.zst"
  elif [[ -f "${TARGET_BACKUP}/agent-data.tar.gz" ]]; then
    restore_volume "linger-agent-data" "${TARGET_BACKUP}/agent-data.tar.gz"
  fi

  log "Running migrations and restarting full enterprise stack..."
  docker compose "${COMPOSE_ARGS[@]}" run --rm teamhub-migrate
  docker compose "${COMPOSE_ARGS[@]}" up -d --wait

  if [[ "$SKIP_AUDIT_VERIFY" == false ]]; then
    run_audit_chain_verification "$TARGET_BACKUP"
  else
    log "WARNING: skipped post-restore audit hash-chain verification (--skip-audit-verify)."
  fi

  log "Restore completed successfully from ${TARGET_BACKUP}."
}

case "$COMMAND" in
  backup)
    do_backup
    ;;
  verify)
    [[ -n "$TARGET_BACKUP" ]] || die "verify requires <backup-dir>"
    verify_sha256sums "$TARGET_BACKUP"
    log "Backup checksum verification PASSED: ${TARGET_BACKUP}"
    ;;
  restore)
    do_restore
    ;;
  *)
    die "unknown subcommand: ${COMMAND} (expected: backup, verify, restore)"
    ;;
esac
