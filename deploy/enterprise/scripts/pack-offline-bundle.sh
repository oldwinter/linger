#!/usr/bin/env bash
set -euo pipefail

# Packages an air-gapped Linger Enterprise on-premises deployment bundle:
#   - Compressed container images (docker save | zstd -> images.tar.zst)
#   - Enterprise Compose manifest, Caddy internal TLS config, env template, scripts
#   - Enterprise IT runbook
#   - Offline license & audit verification CLI (lingerx-license-tool)
#   - manifest.json and SHA256SUMS covering every artifact in the bundle

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${DEPLOY_DIR}/../.." && pwd)"

VERSION="${LINGER_VERSION:-latest}"
REGISTRY="${LINGER_IMAGE_REGISTRY:-lingerx}"
PLATFORM="${TARGET_PLATFORM:-linux/amd64}"
OUTPUT_ROOT="${DEPLOY_DIR}/dist"
INCLUDE_PROFILES="tls"
ZSTD_LEVEL=15
LICENSE_TOOL_BIN="${LICENSE_TOOL_BIN:-}"
ALLOW_MISSING_LICENSE_TOOL=false
BUILD_IMAGES=false
PULL_IMAGES=false

POSTGRES_IMAGE="${POSTGRES_IMAGE:-pgvector/pgvector:0.8.6-pg17-bookworm@sha256:cf134a767f474095eeba57e0117be8e568e011a63f33fbf252f14c9b760f8e6f}"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.9.1-alpine}"
LIVEKIT_IMAGE="${LIVEKIT_IMAGE:-livekit/livekit-server:v1.13.6}"
OLLAMA_IMAGE="${OLLAMA_IMAGE:-ollama/ollama:0.6.5}"
VLLM_IMAGE="${VLLM_IMAGE:-vllm/vllm-openai:v0.8.2}"

usage() {
  cat <<'EOF'
Usage: pack-offline-bundle.sh [options]

Options:
  --version <tag>               Release tag for Linger images (default: latest)
  --registry <prefix>           Image registry/namespace prefix (default: lingerx)
  --platform <os/arch>          Target platform for builds/pulls (default: linux/amd64)
  --output <dir>                Output directory for staged bundle (default: deploy/enterprise/dist)
  --include-profiles <csv>      Optional compose profiles to include: tls,ollama,vllm,voice (default: tls)
  --license-tool-bin <path>     Path to prebuilt lingerx-license-tool binary
  --allow-missing-license-tool  Continue with a warning if lingerx-license-tool is not found
  --zstd-level <1-19>           Zstd compression level (default: 15)
  --build                       Build Linger service images from this checkout before saving
  --pull                        Pull third-party images before saving
  -h, --help                    Show this help message
EOF
}

log() {
  printf '[pack-offline] %s\n' "$*"
}

die() {
  printf '[pack-offline] ERROR: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

compute_sha256_tree() {
  local dir="$1"
  local files=()
  while IFS= read -r rel; do
    files+=("$rel")
  done < <(cd "$dir" && find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort)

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

while (($# > 0)); do
  case "$1" in
    --version)
      VERSION="${2:?missing value for --version}"
      shift 2
      ;;
    --registry)
      REGISTRY="${2:?missing value for --registry}"
      shift 2
      ;;
    --platform)
      PLATFORM="${2:?missing value for --platform}"
      shift 2
      ;;
    --output)
      OUTPUT_ROOT="${2:?missing value for --output}"
      shift 2
      ;;
    --include-profiles)
      INCLUDE_PROFILES="${2:?missing value for --include-profiles}"
      shift 2
      ;;
    --license-tool-bin)
      LICENSE_TOOL_BIN="${2:?missing value for --license-tool-bin}"
      shift 2
      ;;
    --allow-missing-license-tool)
      ALLOW_MISSING_LICENSE_TOOL=true
      shift
      ;;
    --zstd-level)
      ZSTD_LEVEL="${2:?missing value for --zstd-level}"
      shift 2
      ;;
    --build)
      BUILD_IMAGES=true
      shift
      ;;
    --pull)
      PULL_IMAGES=true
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

require_cmd docker
require_cmd zstd
require_cmd tar

BUNDLE_NAME="linger-enterprise-${VERSION}-$(echo "$PLATFORM" | tr '/' '-')"
BUNDLE_DIR="${OUTPUT_ROOT}/${BUNDLE_NAME}"
rm -rf "$BUNDLE_DIR"
mkdir -p "${BUNDLE_DIR}/caddy" "${BUNDLE_DIR}/scripts" "${BUNDLE_DIR}/docs" "${BUNDLE_DIR}/bin" "${BUNDLE_DIR}/secrets" "${BUNDLE_DIR}/certs"

TEAMHUB_IMAGE="${REGISTRY}/teamhub:${VERSION}"
NODE_SERVICES_IMAGE="${REGISTRY}/node-services:${VERSION}"
WEB_IMAGE="${REGISTRY}/web:${VERSION}"

IMAGES=(
  "$POSTGRES_IMAGE"
  "$TEAMHUB_IMAGE"
  "$NODE_SERVICES_IMAGE"
  "$WEB_IMAGE"
)

IFS=',' read -r -a PROFILES_ARR <<< "$INCLUDE_PROFILES"
for profile in "${PROFILES_ARR[@]}"; do
  profile="$(echo "$profile" | tr -d '[:space:]')"
  case "$profile" in
    "") ;;
    tls) IMAGES+=("$CADDY_IMAGE") ;;
    voice) IMAGES+=("$LIVEKIT_IMAGE") ;;
    ollama) IMAGES+=("$OLLAMA_IMAGE") ;;
    vllm) IMAGES+=("$VLLM_IMAGE") ;;
    *) die "unsupported profile in --include-profiles: $profile" ;;
  esac
done

if [[ "$BUILD_IMAGES" == true ]]; then
  log "Building Linger images for platform ${PLATFORM}..."
  docker build --platform "$PLATFORM" -f "${REPO_ROOT}/apps/teamhub/Dockerfile" -t "$TEAMHUB_IMAGE" "$REPO_ROOT"
  docker build --platform "$PLATFORM" -f "${REPO_ROOT}/apps/node-services/Dockerfile" -t "$NODE_SERVICES_IMAGE" "$REPO_ROOT"
  docker build --platform "$PLATFORM" -f "${REPO_ROOT}/apps/web/Dockerfile" -t "$WEB_IMAGE" "$REPO_ROOT"
fi

if [[ "$PULL_IMAGES" == true ]]; then
  for img in "$POSTGRES_IMAGE" "${IMAGES[@]}"; do
    case "$img" in
      "${REGISTRY}/"*) continue ;;
    esac
    log "Pulling ${img} (${PLATFORM})..."
    docker pull --platform "$PLATFORM" "$img"
  done
fi

for img in "${IMAGES[@]}"; do
  docker image inspect "$img" >/dev/null 2>&1 || die "Docker image not present locally: ${img} (pass --build / --pull or load image first)"
done

log "Saving ${#IMAGES[@]} Docker images to images.tar.zst (zstd level ${ZSTD_LEVEL})..."
docker save "${IMAGES[@]}" | zstd -T0 "-${ZSTD_LEVEL}" --force -o "${BUNDLE_DIR}/images.tar.zst"

log "Staging deployment manifests, scripts, and runbook..."
cp "${DEPLOY_DIR}/docker-compose.enterprise.yml" "${BUNDLE_DIR}/docker-compose.enterprise.yml"
cp "${DEPLOY_DIR}/.env.enterprise.example" "${BUNDLE_DIR}/.env.enterprise.example"
cp "${DEPLOY_DIR}/caddy/Caddyfile.internal" "${BUNDLE_DIR}/caddy/Caddyfile.internal"
cp "${DEPLOY_DIR}/scripts/pack-offline-bundle.sh" "${BUNDLE_DIR}/scripts/pack-offline-bundle.sh"
cp "${DEPLOY_DIR}/scripts/install-onprem.sh" "${BUNDLE_DIR}/scripts/install-onprem.sh"
cp "${DEPLOY_DIR}/scripts/backup-restore.sh" "${BUNDLE_DIR}/scripts/backup-restore.sh"
chmod +x "${BUNDLE_DIR}/scripts/"*.sh

if [[ -f "${REPO_ROOT}/docs/enterprise-onprem-runbook.md" ]]; then
  cp "${REPO_ROOT}/docs/enterprise-onprem-runbook.md" "${BUNDLE_DIR}/docs/enterprise-onprem-runbook.md"
fi

# Package lingerx-license-tool binary (prebuilt path, repo build, or PATH lookup).
RESOLVED_TOOL=""
if [[ -n "$LICENSE_TOOL_BIN" ]]; then
  [[ -x "$LICENSE_TOOL_BIN" ]] || die "specified --license-tool-bin is not executable: ${LICENSE_TOOL_BIN}"
  RESOLVED_TOOL="$LICENSE_TOOL_BIN"
elif [[ -d "${REPO_ROOT}/apps/teamhub/cmd/lingerx-license-tool" ]] && command -v go >/dev/null 2>&1; then
  TARGET_OS="${PLATFORM%%/*}"
  TARGET_ARCH="${PLATFORM##*/}"
  log "Building lingerx-license-tool for ${TARGET_OS}/${TARGET_ARCH}..."
  (
    cd "${REPO_ROOT}/apps/teamhub"
    CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$TARGET_ARCH" \
      go build -trimpath -o "${BUNDLE_DIR}/bin/lingerx-license-tool" ./cmd/lingerx-license-tool
  )
  RESOLVED_TOOL="${BUNDLE_DIR}/bin/lingerx-license-tool"
elif command -v lingerx-license-tool >/dev/null 2>&1; then
  RESOLVED_TOOL="$(command -v lingerx-license-tool)"
fi

if [[ -n "$RESOLVED_TOOL" ]]; then
  if [[ "$RESOLVED_TOOL" != "${BUNDLE_DIR}/bin/lingerx-license-tool" ]]; then
    cp "$RESOLVED_TOOL" "${BUNDLE_DIR}/bin/lingerx-license-tool"
  fi
  chmod +x "${BUNDLE_DIR}/bin/lingerx-license-tool"
  log "Included lingerx-license-tool in bundle/bin/."
elif [[ "$ALLOW_MISSING_LICENSE_TOOL" == true ]]; then
  log "WARNING: lingerx-license-tool not found; continuing because --allow-missing-license-tool was set."
else
  die "lingerx-license-tool not found (pass --license-tool-bin <path> or --allow-missing-license-tool)"
fi

BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
IMAGES_JSON="$(printf '"%s",' "${IMAGES[@]}" | sed 's/,$//')"
cat > "${BUNDLE_DIR}/manifest.json" <<EOF
{
  "bundle": "${BUNDLE_NAME}",
  "version": "${VERSION}",
  "registry": "${REGISTRY}",
  "platform": "${PLATFORM}",
  "profiles": "${INCLUDE_PROFILES}",
  "built_at_utc": "${BUILT_AT}",
  "images": [${IMAGES_JSON}]
}
EOF

log "Computing SHA256SUMS..."
compute_sha256_tree "$BUNDLE_DIR"

ARCHIVE_PATH="${OUTPUT_ROOT}/${BUNDLE_NAME}.tar.zst"
log "Creating outer offline transfer archive ${ARCHIVE_PATH}..."
tar -C "$OUTPUT_ROOT" -cf - "$BUNDLE_NAME" | zstd -T0 -6 --force -o "$ARCHIVE_PATH"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$ARCHIVE_PATH" > "${ARCHIVE_PATH}.sha256"
else
  shasum -a 256 "$ARCHIVE_PATH" > "${ARCHIVE_PATH}.sha256"
fi

log "Offline bundle ready:"
log "  Directory: ${BUNDLE_DIR}"
log "  Archive:   ${ARCHIVE_PATH}"
log "  Checksum:  ${ARCHIVE_PATH}.sha256"
