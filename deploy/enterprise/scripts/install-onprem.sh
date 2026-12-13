#!/usr/bin/env bash
set -euo pipefail

# One-click idempotent on-premises installer for Linger Enterprise.
# Tested targets: macOS (Mac Studio / Apple Silicon), Ubuntu 22.04/24.04, RHEL 8/9.
#
# Responsibilities:
#   1. Verify host OS, Docker Engine, and Docker Compose v2+.
#   2. Verify SHA256SUMS and load offline images.tar.zst when present.
#   3. Initialize .env.enterprise from .env.enterprise.example and generate
#      cryptographically strong random secrets for all CHANGE_ME placeholders.
#   4. Validate read-only .lingerx-license mount target.
#   5. Start PostgreSQL, run database migrations (teamhub-migrate), bring up
#      the full stack with optional profiles, and wait for health checks.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.enterprise.yml"
ENV_EXAMPLE="${DEPLOY_DIR}/.env.enterprise.example"
ENV_FILE="${DEPLOY_DIR}/.env.enterprise"

BUNDLE_DIR="$DEPLOY_DIR"
PROFILES=""
LICENSE_SOURCE=""
HOSTNAME_OVERRIDE=""
SKIP_LOAD=false
SKIP_MIGRATE=false
DRY_RUN=false
HEALTH_TIMEOUT_SECONDS=180

usage() {
  cat <<'EOF'
Usage: install-onprem.sh [options]

Options:
  --deploy-dir <dir>        Deployment directory containing docker-compose.enterprise.yml
  --bundle-dir <dir>        Offline bundle directory containing images.tar.zst and SHA256SUMS
  --env-file <path>         Target environment file (default: <deploy-dir>/.env.enterprise)
  --profiles <csv>          Optional compose profiles to activate (e.g. tls,ollama,vllm,voice)
  --license-file <path>     Path to signed .lingerx-license file to install read-only
  --hostname <fqdn>         Set LINGER_HOSTNAME and WEB_PUBLIC_ORIGIN in .env.enterprise
  --skip-load               Skip loading images.tar.zst even if present
  --skip-migrate            Skip explicit teamhub-migrate execution
  --health-timeout <secs>   Max seconds to wait for stack health checks (default: 180)
  --dry-run                 Validate config and print planned actions without modifying services
  -h, --help                Show this help message
EOF
}

log() {
  printf '[install-onprem] %s\n' "$*"
}

die() {
  printf '[install-onprem] ERROR: %s\n' "$*" >&2
  exit 1
}

detect_host() {
  local uname_s uname_m os_label
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"
  case "$uname_s" in
    Darwin)
      os_label="macOS $(sw_vers -productVersion 2>/dev/null || echo unknown) (${uname_m})"
      ;;
    Linux)
      if [[ -r /etc/os-release ]]; then
        # shellcheck disable=SC1091
        source /etc/os-release
        os_label="${PRETTY_NAME:-Linux} (${uname_m})"
      else
        os_label="Linux (${uname_m})"
      fi
      ;;
    *)
      die "unsupported host OS: ${uname_s} (supported: macOS, Ubuntu, RHEL/Rocky/AlmaLinux)"
      ;;
  esac
  log "Detected host: ${os_label}"
}

verify_prerequisites() {
  command -v docker >/dev/null 2>&1 || die "docker CLI is required; install Docker Engine (Ubuntu/RHEL) or Docker Desktop/OrbStack (macOS)"
  docker compose version >/dev/null 2>&1 || die "docker compose v2 plugin is required"
  if [[ "$DRY_RUN" == false ]]; then
    docker info >/dev/null 2>&1 || die "docker daemon is not reachable; start Docker and re-run"
  fi
}

verify_sha256sums() {
  local dir="$1"
  [[ -f "${dir}/SHA256SUMS" ]] || return 0
  log "Verifying bundle integrity via ${dir}/SHA256SUMS..."
  (
    cd "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -c SHA256SUMS
    else
      die "neither sha256sum nor shasum is installed to verify SHA256SUMS"
    fi
  )
}

generate_hex_secret() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    LC_ALL=C od -An -tx1 -N "$bytes" /dev/urandom | tr -d ' \n'
  fi
}

generate_base64_secret() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$bytes" | tr -d '\n'
  else
    head -c "$bytes" /dev/urandom | base64 | tr -d '\n'
  fi
}

replace_env_key() {
  local file="$1"
  local key="$2"
  local value="$3"
  local tmp
  tmp="$(mktemp "${file}.XXXXXX")"
  awk -v k="$key" -v v="$value" '
    BEGIN { replaced = 0 }
    index($0, k "=") == 1 {
      print k "=" v
      replaced = 1
      next
    }
    { print }
    END {
      if (!replaced) print k "=" v
    }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
}

read_env_key() {
  local file="$1"
  local key="$2"
  awk -v k="$key" '
    index($0, k "=") == 1 {
      val = substr($0, length(k) + 2)
      print val
      exit
    }
  ' "$file"
}

while (($# > 0)); do
  case "$1" in
    --deploy-dir)
      DEPLOY_DIR="$(cd "${2:?missing value for --deploy-dir}" && pwd)"
      COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.enterprise.yml"
      ENV_EXAMPLE="${DEPLOY_DIR}/.env.enterprise.example"
      ENV_FILE="${DEPLOY_DIR}/.env.enterprise"
      shift 2
      ;;
    --bundle-dir)
      BUNDLE_DIR="$(cd "${2:?missing value for --bundle-dir}" && pwd)"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:?missing value for --env-file}"
      shift 2
      ;;
    --profiles)
      PROFILES="${2:?missing value for --profiles}"
      shift 2
      ;;
    --license-file)
      LICENSE_SOURCE="${2:?missing value for --license-file}"
      shift 2
      ;;
    --hostname)
      HOSTNAME_OVERRIDE="${2:?missing value for --hostname}"
      shift 2
      ;;
    --skip-load)
      SKIP_LOAD=true
      shift
      ;;
    --skip-migrate)
      SKIP_MIGRATE=true
      shift
      ;;
    --health-timeout)
      HEALTH_TIMEOUT_SECONDS="${2:?missing value for --health-timeout}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=true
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

detect_host
verify_prerequisites

[[ -f "$COMPOSE_FILE" ]] || die "compose file not found: ${COMPOSE_FILE}"
[[ -f "$ENV_EXAMPLE" ]] || die "env template not found: ${ENV_EXAMPLE}"

if [[ "$DRY_RUN" == false ]]; then
  mkdir -p "${DEPLOY_DIR}/secrets" "${DEPLOY_DIR}/certs" "${DEPLOY_DIR}/models"
fi

if [[ "$SKIP_LOAD" == false && -f "${BUNDLE_DIR}/images.tar.zst" ]]; then
  verify_sha256sums "$BUNDLE_DIR"
  command -v zstd >/dev/null 2>&1 || die "zstd is required to unpack ${BUNDLE_DIR}/images.tar.zst"
  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] Would load offline images from ${BUNDLE_DIR}/images.tar.zst"
  else
    log "Loading offline container images from ${BUNDLE_DIR}/images.tar.zst..."
    zstd -dc "${BUNDLE_DIR}/images.tar.zst" | docker load
  fi
fi

if [[ ! -f "$ENV_FILE" ]]; then
  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] Would initialize ${ENV_FILE} from ${ENV_EXAMPLE} and generate random secrets"
  else
    log "Initializing ${ENV_FILE} from template..."
    cp "$ENV_EXAMPLE" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
fi

if [[ "$DRY_RUN" == false ]]; then
  chmod 600 "$ENV_FILE"

  pg_pass="$(read_env_key "$ENV_FILE" "POSTGRES_PASSWORD")"
  if [[ -z "$pg_pass" || "$pg_pass" == CHANGE_ME_* ]]; then
    log "Generating strong random POSTGRES_PASSWORD..."
    replace_env_key "$ENV_FILE" "POSTGRES_PASSWORD" "$(generate_hex_secret 24)"
  fi

  secret_seed="$(read_env_key "$ENV_FILE" "LINGER_SECRET_SEED")"
  if [[ -z "$secret_seed" || "$secret_seed" == CHANGE_ME_* ]]; then
    log "Generating strong random LINGER_SECRET_SEED..."
    replace_env_key "$ENV_FILE" "LINGER_SECRET_SEED" "$(generate_base64_secret 32)"
  fi

  lk_key="$(read_env_key "$ENV_FILE" "LIVEKIT_API_KEY")"
  if [[ -z "$lk_key" || "$lk_key" == CHANGE_ME_* ]]; then
    replace_env_key "$ENV_FILE" "LIVEKIT_API_KEY" "lk_$(generate_hex_secret 12)"
  fi

  lk_secret="$(read_env_key "$ENV_FILE" "LIVEKIT_API_SECRET")"
  if [[ -z "$lk_secret" || "$lk_secret" == CHANGE_ME_* ]]; then
    replace_env_key "$ENV_FILE" "LIVEKIT_API_SECRET" "$(generate_hex_secret 32)"
  fi

  if [[ -n "$HOSTNAME_OVERRIDE" ]]; then
    log "Setting LINGER_HOSTNAME and WEB_PUBLIC_ORIGIN for ${HOSTNAME_OVERRIDE}..."
    replace_env_key "$ENV_FILE" "LINGER_HOSTNAME" "$HOSTNAME_OVERRIDE"
    replace_env_key "$ENV_FILE" "WEB_PUBLIC_ORIGIN" "https://${HOSTNAME_OVERRIDE}"
    replace_env_key "$ENV_FILE" "TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN" "https://${HOSTNAME_OVERRIDE}"
    replace_env_key "$ENV_FILE" "AGENT_RUNNER_PUBLIC_GATEWAY_URL" "wss://${HOSTNAME_OVERRIDE}/v1/runner-gateway"
  fi
fi

LICENSE_TARGET="${DEPLOY_DIR}/secrets/.lingerx-license"
if [[ -f "$ENV_FILE" ]]; then
  configured_license="$(read_env_key "$ENV_FILE" "LINGERX_LICENSE_FILE")"
  if [[ -n "$configured_license" ]]; then
    if [[ "$configured_license" == /* ]]; then
      LICENSE_TARGET="$configured_license"
    else
      LICENSE_TARGET="${DEPLOY_DIR}/${configured_license#./}"
    fi
  fi
fi

if [[ -n "$LICENSE_SOURCE" ]]; then
  [[ -f "$LICENSE_SOURCE" ]] || die "specified --license-file does not exist: ${LICENSE_SOURCE}"
  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] Would install read-only license to ${LICENSE_TARGET}"
  else
    mkdir -p "$(dirname "$LICENSE_TARGET")"
    cp "$LICENSE_SOURCE" "$LICENSE_TARGET"
    chmod 444 "$LICENSE_TARGET"
    log "Installed read-only license at ${LICENSE_TARGET}"
  fi
elif [[ ! -f "$LICENSE_TARGET" ]]; then
  if [[ "$DRY_RUN" == true ]]; then
    log "[dry-run] WARNING: license file not found at ${LICENSE_TARGET}"
  else
    die "signed enterprise license file missing at ${LICENSE_TARGET}; pass --license-file <path> or place it there before starting"
  fi
fi

COMPOSE_ARGS=(
  -f "$COMPOSE_FILE"
  --env-file "$ENV_FILE"
)

if [[ -n "$PROFILES" ]]; then
  IFS=',' read -r -a PROFILE_LIST <<< "$PROFILES"
  for p in "${PROFILE_LIST[@]}"; do
    p="$(echo "$p" | tr -d '[:space:]')"
    [[ -n "$p" ]] && COMPOSE_ARGS+=(--profile "$p")
  done
fi

if [[ "$DRY_RUN" == true ]]; then
  log "[dry-run] Validating compose configuration..."
  if [[ -f "$ENV_FILE" ]]; then
    docker compose "${COMPOSE_ARGS[@]}" config --quiet
  else
    docker compose -f "$COMPOSE_FILE" config --quiet
  fi
  log "[dry-run] Validation passed. No containers were modified."
  exit 0
fi

log "Validating Docker Compose configuration..."
docker compose "${COMPOSE_ARGS[@]}" config --quiet

log "Starting PostgreSQL and waiting for healthy status..."
docker compose "${COMPOSE_ARGS[@]}" up -d --wait postgres

if [[ "$SKIP_MIGRATE" == false ]]; then
  log "Running database migrations (teamhub-migrate)..."
  docker compose "${COMPOSE_ARGS[@]}" run --rm teamhub-migrate
fi

log "Starting Linger Enterprise stack..."
docker compose "${COMPOSE_ARGS[@]}" up -d

wait_for_service_healthy() {
  local svc="$1"
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  while ((SECONDS < deadline)); do
    local cid status
    cid="$(docker compose "${COMPOSE_ARGS[@]}" ps -q "$svc" | head -n 1)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo "unknown")"
      if [[ "$status" == "healthy" || "$status" == "running" ]]; then
        if [[ "$status" == "healthy" ]]; then
          log "Service ${svc} is healthy."
          return 0
        fi
      elif [[ "$status" == "unhealthy" || "$status" == "exited" ]]; then
        docker compose "${COMPOSE_ARGS[@]}" logs --tail=50 "$svc" >&2 || true
        die "service ${svc} entered state: ${status}"
      fi
    fi
    sleep 3
  done
  docker compose "${COMPOSE_ARGS[@]}" logs --tail=50 "$svc" >&2 || true
  die "timed out waiting for service ${svc} to become healthy after ${HEALTH_TIMEOUT_SECONDS}s"
}

for svc in postgres teamhub node-services web; do
  wait_for_service_healthy "$svc"
done

if [[ ",${PROFILES}," == *",tls,"* ]]; then
  wait_for_service_healthy caddy
fi

PUBLIC_ORIGIN="$(read_env_key "$ENV_FILE" "WEB_PUBLIC_ORIGIN")"
log "Linger Enterprise installation complete."
log "  Endpoint: ${PUBLIC_ORIGIN:-http://127.0.0.1:3000}"
log "  Create initial owner account (if not using OIDC SSO exclusively):"
log "    printf '%s\n' '<strong-password>' | docker compose -f ${COMPOSE_FILE} --env-file ${ENV_FILE} exec -T teamhub teamhub-account create-owner --email admin@corp.local --password-stdin"
