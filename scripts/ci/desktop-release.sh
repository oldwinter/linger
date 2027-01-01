#!/usr/bin/env bash
set -euo pipefail

# Builds the desktop release files for one target and publishes a release.
# The packaging scripts make the macOS DMG and the Windows installer on Linux
# (Docker images for the disk image and NSIS, rcodesign for signatures), so
# every target builds on a Linux x64 host. .github/workflows/desktop-release.yml
# calls this to publish releases in simplexai-labs/linger;
# docs/desktop-release.md describes it.
#
#   desktop-release.sh version <tag>              print tag=, version= and prerelease= lines
#   desktop-release.sh fetch-native <target>      put the pinned PostgreSQL and voice tools
#                                                 archives in LINGER_NATIVE_POSTGRES_DIR
#   desktop-release.sh compile <target>           node build.mjs for the target (Node, pnpm, Go)
#   desktop-release.sh package <target>           package.py for the target (Python, Docker)
#   desktop-release.sh fetch-kit <target>         put the pinned localmodels kit archive in
#                                                 LINGER_BUNDLED_LOCALMODELS_KIT_DIR (when set)
#   desktop-release.sh build <target>             fetch-native, fetch-kit, compile and package
#   desktop-release.sh manifest <dir> <version>   write the signed update manifest
#                                                 (manifest.json and .sig) into <dir>
#   desktop-release.sh partition <staging> <main> <packs> <version>
#                                                 split staged Plan A assets into
#                                                 main (vX.Y.Z) and packs (packs-vX.Y.Z)
#   desktop-release.sh checksums <dir> <version>  write <dir>/SHA256SUMS.txt
#   desktop-release.sh checksums-packs <dir> <version>
#                                                 write companion packs <dir>/SHA256SUMS.txt
#   desktop-release.sh gitlab-upload <dir> <version>
#                                                 upload <dir>'s files to a GitLab generic
#                                                 package from a GitLab CI job (test builds only)
#   desktop-release.sh github-release <dir> <tag> <version>
#                                                 create or update the GitHub Release of <tag>
#                                                 in RELEASE_REPO with <dir>'s files (gh);
#                                                 stable releases are created as drafts
#   desktop-release.sh github-packs-release <dir> <packs-tag> <version>
#                                                 create or update the companion prerelease
#                                                 packs-v<version> (never Latest) in RELEASE_REPO
#   desktop-release.sh publish <tag> [--notes-file <file>] [--sync-channel-stable]
#                                                 attach release notes (auto-rendered from
#                                                 docs/changelog/releases.json when --notes-file
#                                                 is omitted), publish a stable draft release as
#                                                 latest, remove matching desktop-v<version>-rc.*
#                                                 prereleases, and optionally sync the legacy
#                                                 channel-stable pointer during the 0.2.4 cutover
#
# Inputs (environment):
#   DESKTOP_VERSION              release version, as printed by `version` (compile, package)
#   LINGER_PACKAGE_PROFILE       Wave 2B desktop package profile: `slim` or `offline-full`
#                                (default: `offline-full`)
#   LINGER_EMIT_OFFLINE_FULL     when `true` with `LINGER_PACKAGE_PROFILE=slim`, also emits
#                                companion `-offline-full` installers from the same compiled
#                                `dist/` tree without recompiling Go/Node/Web
#   DESKTOP_REQUIRE_MACOS_SIGNING
#                                when `true`, fail darwin-arm64 packaging instead of ad-hoc signing
#                                if Developer ID or notary credentials are missing
#   DESKTOP_REQUIRE_UPDATE_KEY   when `true`, fail `manifest` instead of warning if
#                                DESKTOP_UPDATE_KEY is unset
#   LINGER_NATIVE_POSTGRES_DIR   where build.mjs reads the bundled archives
#                                (~/.cache/linger-desktop)
#   LINGER_BUNDLED_LOCALMODELS_KIT_DIR
#                                optional directory holding the <target>.tgz localmodels kit
#                                archive matching distribution/<target>.json; when set, `build`
#                                downloads a missing archive from the pinned url or mirrors,
#                                verifies it and stages it as
#                                dist/installer/bundled-localmodels-kit.tgz, so first setup
#                                does not download the kit (desktop-release.yml sets it)
#   LINGER_NATIVE_DEPS_URL       folder serving those archives by file name; in a GitLab
#                                CI job it defaults to the project's linger-native-deps package
#   LINGER_DIAGNOSTICS_UPLOAD_URL
#                                hosted diagnostics receiver that build.mjs builds in (https);
#                                without it Send Diagnostics is hidden
#   LINGER_SETUP_TELEMETRY_URL   hosted anonymous setup telemetry receiver that build.mjs builds
#                                in (https); without it the post-update opt-in prompt stays hidden
#   RELEASE_OUT                  output root (.linger-runtime/desktop-release); release
#                                files go to $RELEASE_OUT/assets/
#   DESKTOP_PACKAGING_IMAGE_PREFIX
#                                optional container image prefix (such as
#                                ghcr.io/simplexai-labs/linger/desktop); when
#                                set, ensure_docker_image tries pulling
#                                <prefix>-<tag>:<dockerfile-sha256> before
#                                building locally
#   RCODESIGN                    rcodesign executable for darwin-arm64 (PATH)
#   MACOS_DEVELOPER_ID_P12, MACOS_DEVELOPER_ID_PASSWORD_FILE
#                                Developer ID Application .p12 and a file with its
#                                password; without them the app falls back to
#                                MACOS_SELF_SIGNED_P12 or an ad-hoc signature
#   MACOS_SELF_SIGNED_P12, MACOS_SELF_SIGNED_PASSWORD_FILE
#                                optional persistent self-signed Code Signing .p12
#                                and password file for fork builds without an Apple
#                                Developer ID (preserves macOS TCC permissions
#                                across updates; ignored when Developer ID is set)
#   MACOS_NOTARY_KEY             App Store Connect API key JSON; notarizes and staples
#   DESKTOP_UPDATE_KEY           Ed25519 PEM file that signs the update manifest; without
#                                it the release has no manifest and offers no update
#   WINDOWS_SIGNING_P12, WINDOWS_SIGNING_PASSWORD_FILE
#                                Authenticode .p12 and a file with its password for
#                                the setup program (osslsigncode); unsigned without
#   CI_API_V4_URL, CI_PROJECT_ID, CI_JOB_TOKEN
#                                GitLab CI's own variables for gitlab-upload
#   DESKTOP_PACKAGE_NAME         generic package of the dry-run files (linger-desktop-dry-run)
#   RELEASE_REPO                 GitHub repository of the release (simplexai-labs/linger)
#   GITHUB_REPOSITORY, GITHUB_SHA, GH_TOKEN
#                                the workflow's repository and commit, and the token gh
#                                publishes with

app_name="${DESKTOP_APP_NAME:-LingerX}"
tag_prefix="${DESKTOP_TAG_PREFIX:-v}"
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
desktop="$repo_root/apps/desktop"
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$'
targets='darwin-arm64 linux-x64 win32-x64'
package_name="${DESKTOP_PACKAGE_NAME:-linger-desktop-dry-run}"
default_release_repo=oldwinter/linger

die() {
  echo "desktop-release: $*" >&2
  exit 1
}

usage() {
  echo "Usage: $0 version <tag> | fetch-native|fetch-kit|compile|package|build <target>" \
    "| manifest|checksums|checksums-packs <dir> <version> | partition <staging> <main> <packs> <version>" \
    "| github-release <dir> <tag> <version> | github-packs-release <dir> <packs-tag> <version>" \
    "| publish <tag> [--notes-file <file>] [--sync-channel-stable] | gitlab-upload <dir> <version>" >&2
  exit 2
}

sha256_of() {
  # Hash stdin: sha256sum escapes a name holding a backslash (a Windows path)
  # by prefixing the line with one.
  if command -v sha256sum >/dev/null; then
    sha256sum <"$1" | cut -d' ' -f1
  else
    shasum -a 256 <"$1" | cut -d' ' -f1
  fi
}

check_target() {
  [[ " $targets " == *" ${1:-} "* ]] || die "needs one of: $targets"
}

release_version() {
  [[ "${DESKTOP_VERSION:-}" =~ $version_pattern ]] ||
    die "set DESKTOP_VERSION to the release version (see: $0 version <tag>)"
  echo "$DESKTOP_VERSION"
}

package_profile() {
  local profile="${LINGER_PACKAGE_PROFILE:-offline-full}"
  case "$profile" in
    slim|offline-full) echo "$profile" ;;
    *) die "LINGER_PACKAGE_PROFILE must be slim or offline-full, not $profile" ;;
  esac
}

archive_format() {
  local format="${LINGER_ARCHIVE_FORMAT:-both}"
  case "$format" in
    both|gz|zst) echo "$format" ;;
    *) die "LINGER_ARCHIVE_FORMAT must be both, gz, or zst, not $format" ;;
  esac
}

# Tags are v<semver> (avoiding upstream desktop-v<semver> collisions).
# A bare version (a manual run) gets the tag it would be released under.
cmd_version() {
  local input="${1:-}" version
  [[ -n "$input" ]] || die "version needs a tag such as ${tag_prefix}0.1.0"
  version="${input#"$tag_prefix"}"
  if [[ "$version" == "$input" && "$input" =~ ^[A-Za-z][A-Za-z0-9._-]*-v ]]; then
    die "$input is not a ${app_name} release tag; use ${tag_prefix}<version>"
  fi
  [[ "$version" =~ $version_pattern ]] || die "$input does not hold a version like 0.1.0 or 0.1.0-rc.1"
  echo "tag=${tag_prefix}${version}"
  echo "version=$version"
  if [[ "$version" == *-* ]]; then
    echo "prerelease=true"
  else
    echo "prerelease=false"
  fi
}

native_dir() {
  echo "${LINGER_NATIVE_POSTGRES_DIR:-$HOME/.cache/linger-desktop}"
}

# build.mjs bundles every PostgreSQL and voice tools archive that
# distribution/<target>.json pins by `file`; a download is checked against the
# pinned size and sha256 before it is kept.
cmd_fetch_native() {
  local target="${1:-}" dir base name sha bytes path part pins header=()
  check_target "$target"
  dir="$(native_dir)"
  base="${LINGER_NATIVE_DEPS_URL:-}"
  if [[ -z "$base" && -n "${CI_API_V4_URL:-}" && -n "${CI_PROJECT_ID:-}" ]]; then
    base="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/linger-native-deps/1"
  fi
  if [[ -n "${CI_JOB_TOKEN:-}" && -n "${CI_API_V4_URL:-}" && "$base" == "$CI_API_V4_URL"/* ]]; then
    header=(--header "JOB-TOKEN: $CI_JOB_TOKEN")
  fi
  pins="$(node -e '
    const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const s of [...d.nativeSources, ...(d.voiceTools ?? []), ...(d.searchTools ?? [])])
      if (s.file) console.log(require("path").basename(s.file), s.sha256, s.bytes);
  ' "$desktop/distribution/$target.json")"
  mkdir -p "$dir"
  while read -r name sha bytes; do
    [[ -n "$name" ]] || continue
    path="$dir/$name"
    if [[ -f "$path" && "$(wc -c <"$path" | tr -d ' ')" == "$bytes" && "$(sha256_of "$path")" == "$sha" ]]; then
      echo "desktop-release: $name is cached"
      continue
    fi
    [[ -n "$base" ]] ||
      die "$name is not in $dir; set LINGER_NATIVE_DEPS_URL to the folder that serves it (docs/desktop-release.md)"
    part="$path.part.$$"
    echo "desktop-release: downloading $name"
    # The folder's address stays out of the log, which a public repository shows to anyone.
    # ${header[@]+"${header[@]}"} keeps an empty header from reading as unbound under
    # set -u on macOS's stock bash 3.2, which a contributor's machine runs.
    curl -fsSL --retry 3 ${header[@]+"${header[@]}"} -o "$part" "${base%/}/$name" 2>/dev/null ||
      { rm -f "$part"; die "cannot download $name from LINGER_NATIVE_DEPS_URL (upload it there; see docs/desktop-release.md)"; }
    [[ -f "$part" ]] ||
      die "cannot download $name from LINGER_NATIVE_DEPS_URL (upload it there; see docs/desktop-release.md)"
    if [[ "$(wc -c <"$part" | tr -d ' ')" != "$bytes" || "$(sha256_of "$part")" != "$sha" ]]; then
      rm -f "$part"
      die "$name from LINGER_NATIVE_DEPS_URL does not match distribution/$target.json"
    fi
    mv "$part" "$path"
  done <<<"$pins"
}

# package.json carries the version into the app; the commit keeps its own.
saved_package_json=""
restore_package_json() {
  if [[ -n "$saved_package_json" ]]; then
    mv "$saved_package_json" "$desktop/package.json"
    saved_package_json=""
  fi
}
set_package_version() {
  if [[ -z "$saved_package_json" ]]; then
    saved_package_json="$(mktemp)"
    cp "$desktop/package.json" "$saved_package_json"
    trap restore_package_json EXIT
  fi
  node -e '
    const fs = require("fs");
    const file = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    pkg.version = process.argv[2];
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  ' "$desktop/package.json" "$1"
}

out_dir() {
  echo "${RELEASE_OUT:-$repo_root/.linger-runtime/desktop-release}"
}

bundled_localmodels_kit_pin() {
  local target="$1"
  local dist_file="$desktop/distribution/$target.json"
  [[ -f "$dist_file" ]] || die "missing distribution metadata: $dist_file"
  node -e '
    const fs = require("fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const t = d && d.localmodelsTool;
    if (!t || typeof t.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(t.sha256) || !Number.isSafeInteger(t.bytes) || t.bytes <= 0) {
      process.stderr.write("invalid localmodelsTool pin in " + process.argv[1] + "\n");
      process.exit(1);
    }
    console.log(t.sha256, t.bytes);
  ' "$dist_file"
}

verify_bundled_localmodels_kit_pin_match() {
  local target="$1" file="$2" pin expected_sha expected_bytes actual_bytes actual_sha
  pin="$(bundled_localmodels_kit_pin "$target")"
  read -r expected_sha expected_bytes <<<"$pin"
  if [[ -L "$file" || ! -f "$file" ]]; then
    die "bundled localmodels kit must be a regular non-symlink file: $file"
  fi
  actual_bytes="$(wc -c <"$file" | tr -d ' ')"
  if [[ "$actual_bytes" != "$expected_bytes" ]]; then
    die "bundled localmodels kit $file size mismatch for $target: expected $expected_bytes bytes, got $actual_bytes"
  fi
  actual_sha="$(sha256_of "$file")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "bundled localmodels kit $file sha256 mismatch for $target: expected $expected_sha, got $actual_sha"
  fi
}

bundled_localmodels_runtime_pin() {
  local target="$1"
  local dist_file="$desktop/distribution/$target.json"
  [[ -f "$dist_file" ]] || die "missing distribution metadata: $dist_file"
  node -e '
    const fs = require("fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const rt = d && d.localmodelsTool && d.localmodelsTool.pythonRuntime;
    if (rt === undefined) process.exit(0);
    if (!rt || typeof rt !== "object" || typeof rt.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(rt.sha256) || !Number.isSafeInteger(rt.bytes) || rt.bytes <= 0) {
      process.stderr.write("invalid localmodelsTool.pythonRuntime pin in " + process.argv[1] + "\n");
      process.exit(1);
    }
    console.log(rt.sha256, rt.bytes);
  ' "$dist_file"
}

verify_bundled_localmodels_runtime_pin_match() {
  local target="$1" file="$2" pin expected_sha expected_bytes actual_bytes actual_sha
  pin="$(bundled_localmodels_runtime_pin "$target")"
  [[ -n "$pin" ]] || return 0
  read -r expected_sha expected_bytes <<<"$pin"
  if [[ -L "$file" || ! -f "$file" ]]; then
    die "bundled localmodels Python runtime must be a regular non-symlink file: $file"
  fi
  actual_bytes="$(wc -c <"$file" | tr -d ' ')"
  if [[ "$actual_bytes" != "$expected_bytes" ]]; then
    die "bundled localmodels Python runtime $file size mismatch for $target: expected $expected_bytes bytes, got $actual_bytes"
  fi
  actual_sha="$(sha256_of "$file")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "bundled localmodels Python runtime $file sha256 mismatch for $target: expected $expected_sha, got $actual_sha"
  fi
}

verify_bundled_localmodels_kit_contents() {
  local file="$1"
  node "$repo_root/scripts/ci/check-localmodels-kit-downloads.mjs" "$file"
}

verify_bundled_localmodels_kit_file() {
  local target="$1" file="$2"
  verify_bundled_localmodels_kit_pin_match "$target" "$file"
  verify_bundled_localmodels_kit_contents "$file" || exit 1
}

verify_bundled_localmodels_kit() {
  local target="$1" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit rt_pin rt_file
  [[ -n "${kit_dir//[[:space:]]/}" ]] || return 0
  kit="${kit_dir%/}/$target.tgz"
  verify_bundled_localmodels_kit_file "$target" "$kit"
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  if [[ -n "$rt_pin" ]]; then
    rt_file="${kit_dir%/}/runtimes/$target.tgz"
    verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file"
  fi
}

# Downloads the pinned kit (and optional shared Python runtime for npm-package-v2)
# into LINGER_BUNDLED_LOCALMODELS_KIT_DIR when it is set and the archive is not
# already there, trying the url and then each mirror; a kit must match the pin
# and use public HTTPS artifact download hosts.
cmd_fetch_kit() {
  local target="${1:-}" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit part url urls rt_pin rt_file rt_urls
  check_target "$target"
  [[ -n "${kit_dir//[[:space:]]/}" ]] || return 0
  kit="${kit_dir%/}/$target.tgz"
  if [[ -f "$kit" && ! -L "$kit" ]] && (verify_bundled_localmodels_kit_pin_match "$target" "$kit") 2>/dev/null; then
    verify_bundled_localmodels_kit_contents "$kit" || return 1
    echo "desktop-release: localmodels kit for $target is cached"
  else
    urls="$(node -e '
      const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).localmodelsTool ?? {};
      for (const u of [t.url, ...(t.mirrors ?? [])]) if (typeof u === "string" && u.startsWith("https://")) console.log(u);
    ' "$desktop/distribution/$target.json")"
    [[ -n "$urls" ]] || die "distribution/$target.json pins no https url for localmodelsTool"
    mkdir -p "${kit_dir%/}"
    rm -f "$kit"
    part="$kit.part.$$"
    local fetched=false
    while read -r url; do
      [[ -n "$url" ]] || continue
      echo "desktop-release: downloading localmodels kit for $target from $url"
      if curl -fsSL --retry 3 -o "$part" "$url" && (verify_bundled_localmodels_kit_pin_match "$target" "$part"); then
        if ! verify_bundled_localmodels_kit_contents "$part"; then
          rm -f "$part"
          return 1
        fi
        mv "$part" "$kit"
        fetched=true
        break
      fi
      rm -f "$part"
    done <<<"$urls"
    [[ "$fetched" == "true" ]] || die "cannot download a localmodels kit matching distribution/$target.json"
  fi
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  [[ -n "$rt_pin" ]] || return 0
  rt_file="${kit_dir%/}/runtimes/$target.tgz"
  if [[ -f "$rt_file" && ! -L "$rt_file" ]] && (verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file") 2>/dev/null; then
    echo "desktop-release: localmodels Python runtime for $target is cached"
    return 0
  fi
  rt_urls="$(node -e '
    const rt = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).localmodelsTool?.pythonRuntime ?? {};
    for (const u of [rt.url, ...(rt.mirrors ?? [])]) if (typeof u === "string" && u.startsWith("https://")) console.log(u);
  ' "$desktop/distribution/$target.json")"
  [[ -n "$rt_urls" ]] || die "distribution/$target.json pins no https url for localmodelsTool.pythonRuntime"
  mkdir -p "${kit_dir%/}/runtimes"
  rm -f "$rt_file"
  part="$rt_file.part.$$"
  while read -r url; do
    [[ -n "$url" ]] || continue
    echo "desktop-release: downloading localmodels Python runtime for $target from $url"
    if curl -fsSL --retry 3 -o "$part" "$url" && (verify_bundled_localmodels_runtime_pin_match "$target" "$part"); then
      mv "$part" "$rt_file"
      return 0
    fi
    rm -f "$part"
  done <<<"$rt_urls"
  die "cannot download a localmodels Python runtime matching distribution/$target.json"
}

stage_bundled_localmodels_kit() {
  local target="$1" kit_dir="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" kit staged rt_pin rt_file rt_staged
  staged="$desktop/dist/installer/bundled-localmodels-kit.tgz"
  rt_staged="$desktop/dist/installer/bundled-localmodels-runtime.tgz"
  if [[ -z "${kit_dir//[[:space:]]/}" ]]; then
    rm -f "$staged" "$rt_staged"
    return 0
  fi
  kit="${kit_dir%/}/$target.tgz"
  verify_bundled_localmodels_kit_file "$target" "$kit"
  if [[ ! -f "$staged" || -L "$staged" ]]; then
    rm -f "$staged"
    mkdir -p "$desktop/dist/installer"
    cp "$kit" "$staged"
  fi
  verify_bundled_localmodels_kit_file "$target" "$staged"
  rt_pin="$(bundled_localmodels_runtime_pin "$target")"
  if [[ -z "$rt_pin" ]]; then
    rm -f "$rt_staged"
    return 0
  fi
  rt_file="${kit_dir%/}/runtimes/$target.tgz"
  verify_bundled_localmodels_runtime_pin_match "$target" "$rt_file"
  if [[ ! -f "$rt_staged" || -L "$rt_staged" ]]; then
    rm -f "$rt_staged"
    mkdir -p "$desktop/dist/installer"
    cp "$rt_file" "$rt_staged"
  fi
  verify_bundled_localmodels_runtime_pin_match "$target" "$rt_staged"
}

cmd_compile() {
  local target="${1:-}" version profile out commit shipped_source full_source="" build_workspace=""
  check_target "$target"
  version="$(release_version)"
  profile="$(package_profile)"
  verify_bundled_localmodels_kit "$target"
  out="$(out_dir)"
  commit="$(git -C "$repo_root" rev-parse --verify "HEAD^{commit}")"
  rm -rf "$out/source"
  mkdir -p "$out/source/shipped"
  node "$repo_root/scripts/prepare-source-archive.mjs" --ref "$commit" --mode minimal --output "$out/source/shipped"
  shipped_source="$(find "$out/source/shipped" -maxdepth 1 -name '*.tar.gz' | head -1)"
  [[ -n "$shipped_source" ]] || die "prepare-source-archive.mjs wrote no shipped archive"
  if [[ "${LINGER_BUILD_FROM_WORKSPACE:-1}" != "0" ]] \
    && [[ -d "$repo_root/node_modules" && -d "$repo_root/apps/web/node_modules" && -d "$repo_root/apps/node-services/node_modules" ]] \
    && [[ -z "$(git -C "$repo_root" status --porcelain)" ]]; then
    build_workspace="$repo_root"
    echo "desktop-release: reusing clean workspace for TeamHub and native runtime compile"
  else
    mkdir -p "$out/source/full"
    node "$repo_root/scripts/prepare-source-archive.mjs" --ref "$commit" --mode full --output "$out/source/full"
    full_source="$(find "$out/source/full" -maxdepth 1 -name '*.tar.gz' | head -1)"
    [[ -n "$full_source" ]] || die "prepare-source-archive.mjs wrote no full archive"
  fi
  set_package_version "$version"
  (
    cd "$desktop"
    rm -rf dist
    LINGER_PACKAGE_PROFILE="$profile" \
      LINGER_NATIVE_POSTGRES_DIR="$(native_dir)" \
      LINGER_BUNDLED_LOCALMODELS_KIT_DIR="${LINGER_BUNDLED_LOCALMODELS_KIT_DIR:-}" \
      LINGER_SOURCE_ARCHIVE_FILE="$shipped_source" \
      LINGER_BUILD_SOURCE_ARCHIVE_FILE="$full_source" \
      LINGER_BUILD_WORKSPACE_DIR="$build_workspace" \
      LINGER_DESKTOP_DAEMON_TARGETS="$target" \
      node build.mjs
  )
  stage_bundled_localmodels_kit "$target"
}

ensure_docker_image() {
  local tag="$1" dir="$2" sha current remote
  sha="$(sha256_of "$dir/Dockerfile")"
  current="$(docker image inspect --format '{{index .Config.Labels "linger.dockerfile.sha256"}}' "$tag" 2>/dev/null || true)"
  if [[ "$current" == "$sha" ]]; then
    echo "desktop-release: reusing cached Docker image $tag"
    return 0
  fi
  if [[ -n "${DESKTOP_PACKAGING_IMAGE_PREFIX:-}" ]]; then
    remote="${DESKTOP_PACKAGING_IMAGE_PREFIX%/}-${tag}:${sha}"
    echo "desktop-release: pulling prebuilt Docker image $remote"
    if docker pull "$remote" && docker tag "$remote" "$tag"; then
      echo "desktop-release: using prebuilt Docker image $remote as $tag"
      return 0
    fi
    echo "desktop-release: prebuilt image $remote unavailable; building $tag locally" >&2
  fi
  echo "desktop-release: building Docker image $tag from $dir/Dockerfile"
  docker build --label "linger.dockerfile.sha256=$sha" -t "$tag" "$dir"
}

build_optional_packs() {
  local target="$1" version="$2" assets="$3" stage_root pack_args=() expected_packs=() pack_id pack_file
  stage_root="$desktop/dist/optional-packs-staging/$target"
  pack_args=(
    --profile slim
    --target "$target"
    --version "$version"
    --format tar.zst
    --release-assets
    --app-name "$app_name"
    --tag-prefix "$tag_prefix"
    --output "$assets"
  )
  expected_packs=(voice computer-use)
  if [[ "$target" == "win32-x64" ]]; then
    expected_packs+=(windows-shell)
  fi
  for pack_id in "${expected_packs[@]}"; do
    [[ -d "$stage_root/$pack_id" ]] ||
      die "slim packaging for $target is missing staged optional pack directory: $stage_root/$pack_id"
    pack_args+=("--${pack_id}-dir" "$stage_root/$pack_id")
  done
  node "$desktop/scripts/build-optional-packs.mjs" "${pack_args[@]}" >/dev/null
  for pack_id in "${expected_packs[@]}"; do
    pack_file="$assets/$app_name-$version-optional-$pack_id-$target.tar.zst"
    [[ -f "$pack_file" && -s "$pack_file" ]] ||
      die "optional pack build did not emit $pack_file"
  done
}

sign_windows_setup() {
  local setup="$1"
  if [[ -n "${WINDOWS_SIGNING_P12:-}" ]]; then
    command -v osslsigncode >/dev/null || die "WINDOWS_SIGNING_P12 is set but osslsigncode is not installed"
    osslsigncode sign -pkcs12 "$WINDOWS_SIGNING_P12" \
      -readpass "${WINDOWS_SIGNING_PASSWORD_FILE:?WINDOWS_SIGNING_PASSWORD_FILE is required with WINDOWS_SIGNING_P12}" \
      -n "$app_name" -h sha256 -ts http://timestamp.digicert.com \
      -in "$setup" -out "$setup.signed"
    mv "$setup.signed" "$setup"
  else
    echo "desktop-release: no Authenticode certificate; the setup program is unsigned" >&2
  fi
}

package_darwin() {
  local version="$1" pkg="$2" assets="$3" profile="${4:-offline-full}" include_update="${5:-true}" output_suffix="${6:-}" update_format="${7:-both}" dmg_format="${LINGER_MACOS_DMG_FORMAT:-auto}" args=()
  if [[ "${DESKTOP_REQUIRE_MACOS_SIGNING:-}" == true ]]; then
    [[ -n "${MACOS_DEVELOPER_ID_P12:-}" && -n "${MACOS_DEVELOPER_ID_PASSWORD_FILE:-}" && -n "${MACOS_NOTARY_KEY:-}" ]] ||
      die "MACOS_DEVELOPER_ID_P12, MACOS_DEVELOPER_ID_PASSWORD_FILE, and MACOS_NOTARY_KEY are required when DESKTOP_REQUIRE_MACOS_SIGNING=true (docs/desktop-release.md)"
  fi
  if [[ "$dmg_format" == "udbz" ]] || [[ "$dmg_format" == "auto" && "$(uname -s)" != "Darwin" ]]; then
    ensure_docker_image dmgtool "$desktop/packaging/mac"
  fi
  args+=(--arch arm64 --profile "$profile" --dmg-format "$dmg_format" --rcodesign "${RCODESIGN:-rcodesign}" --out "$pkg")
  if [[ -n "${MACOS_DEVELOPER_ID_P12:-}" ]]; then
    args+=(--developer-id "$MACOS_DEVELOPER_ID_P12" --developer-id-password "${MACOS_DEVELOPER_ID_PASSWORD_FILE:?MACOS_DEVELOPER_ID_PASSWORD_FILE is required with MACOS_DEVELOPER_ID_P12}")
    [[ -n "${MACOS_NOTARY_KEY:-}" ]] && args+=(--notary-key "$MACOS_NOTARY_KEY")
  elif [[ -n "${MACOS_SELF_SIGNED_P12:-}" ]]; then
    echo "desktop-release: signing macOS app with persistent self-signed certificate" >&2
    args+=(--self-signed-cert "$MACOS_SELF_SIGNED_P12" --self-signed-password "${MACOS_SELF_SIGNED_PASSWORD_FILE:?MACOS_SELF_SIGNED_PASSWORD_FILE is required with MACOS_SELF_SIGNED_P12}")
  else
    echo "desktop-release: no Developer ID or self-signed certificate; the app gets an ad-hoc signature" >&2
  fi
  if [[ "$include_update" == "true" ]]; then
    args+=(--update-archive --update-archive-format "$update_format")
  fi
  (cd "$desktop" && python3 packaging/mac/package.py "${args[@]}")
  mv "$pkg/$app_name-$version-arm64.dmg" "$assets/$app_name-$version-macos-arm64${output_suffix}.dmg"
  if [[ "$include_update" == "true" ]]; then
    # The installed app replaces itself with this archive (updater.ts).
    if [[ -f "$pkg/$app_name-$version-arm64.app.tar.zst" ]]; then
      mv "$pkg/$app_name-$version-arm64.app.tar.zst" "$assets/$app_name-$version-macos-arm64.app.tar.zst"
    fi
    if [[ -f "$pkg/$app_name-$version-arm64.app.tar.gz" ]]; then
      mv "$pkg/$app_name-$version-arm64.app.tar.gz" "$assets/$app_name-$version-macos-arm64.app.tar.gz"
    fi
  fi
}

package_linux() {
  local version="$1" pkg="$2" assets="$3" profile="${4:-offline-full}" archive_format="${5:-both}" output_suffix="${6:-}"
  (cd "$desktop" && python3 packaging/linux/package.py --out "$pkg" --profile "$profile" --archive-format "$archive_format")
  if [[ -f "$pkg/$app_name-$version-linux-x64.tar.zst" ]]; then
    mv "$pkg/$app_name-$version-linux-x64.tar.zst" "$assets/$app_name-$version-linux-x64${output_suffix}.tar.zst"
  fi
  if [[ -f "$pkg/$app_name-$version-linux-x64.tar.gz" ]]; then
    mv "$pkg/$app_name-$version-linux-x64.tar.gz" "$assets/$app_name-$version-linux-x64${output_suffix}.tar.gz"
  fi
}

package_windows() {
  local version="$1" pkg="$2" assets="$3" profile="${4:-offline-full}" setup_only="${5:-false}" output_suffix="${6:-}" setup args=()
  ensure_docker_image wintool "$desktop/packaging/win"
  args=(--out "$pkg" --profile "$profile")
  if [[ "$profile" == "slim" ]]; then
    args+=(--windows-shell-out "$desktop/dist/optional-packs-staging/win32-x64/windows-shell")
  fi
  if [[ "$setup_only" == "true" ]]; then
    args+=(--setup-only)
  fi
  (cd "$desktop" && python3 packaging/win/package.py "${args[@]}")
  setup="$pkg/$app_name-$version-x64-setup.exe"
  sign_windows_setup "$setup"
  mv "$setup" "$assets/$app_name-$version-windows-x64${output_suffix}-setup.exe"
  if [[ "$setup_only" != "true" ]]; then
    mv "$pkg/$app_name-$version-x64.zip" "$assets/$app_name-$version-windows-x64-portable.zip"
  fi
}

cmd_package() {
  local target="${1:-}" version profile fmt out pkg assets
  check_target "$target"
  version="$(release_version)"
  profile="$(package_profile)"
  fmt="$(archive_format)"
  [[ -d "$desktop/dist/installer" ]] || die "run '$0 compile $target' first"
  out="$(out_dir)"
  pkg="$out/package-$target"
  assets="$out/assets"
  rm -rf "$pkg"
  mkdir -p "$assets"
  set_package_version "$version"
  if [[ "${LINGER_COMPANION_OFFLINE_FULL:-false}" == "true" ]]; then
    case "$target" in
      darwin-arm64) package_darwin "$version" "$pkg" "$assets" offline-full false "-offline-full" ;;
      linux-x64) package_linux "$version" "$pkg" "$assets" offline-full zst "-offline-full" ;;
      win32-x64) package_windows "$version" "$pkg" "$assets" offline-full true "-offline-full" ;;
    esac
  else
    case "$target" in
      darwin-arm64) package_darwin "$version" "$pkg" "$assets" "$profile" true "" "$fmt" ;;
      linux-x64) package_linux "$version" "$pkg" "$assets" "$profile" "$fmt" "" ;;
      win32-x64) package_windows "$version" "$pkg" "$assets" "$profile" false "" ;;
    esac
    if [[ "$profile" == "slim" ]]; then
      build_optional_packs "$target" "$version" "$assets"
      if [[ "${LINGER_EMIT_OFFLINE_FULL:-false}" == "true" ]]; then
        echo "desktop-release: overlaying offline-full companion payload for $target (no recompilation)"
        node "$desktop/scripts/overlay-offline-full.mjs" \
          --target "$target" \
          --native-dir "$(native_dir)"
        rm -rf "$pkg"
        case "$target" in
          darwin-arm64) package_darwin "$version" "$pkg" "$assets" offline-full false "-offline-full" ;;
          linux-x64) package_linux "$version" "$pkg" "$assets" offline-full zst "-offline-full" ;;
          win32-x64) package_windows "$version" "$pkg" "$assets" offline-full true "-offline-full" ;;
        esac
      fi
    fi
  fi
  rm -rf "$pkg"
  ls -l "$assets"
}

cmd_build() {
  local target="${1:-}"
  check_target "$target"
  cmd_fetch_kit "$@"
  verify_bundled_localmodels_kit "$target"
  cmd_fetch_native "$@"
  cmd_compile "$@"
  cmd_package "$@"
}

# The package each platform's installed app updates from, keyed like
# packageFor, archivePackageFor, and zstPackageFor in apps/desktop/src/main/.
# Base keys stay pointed at legacy .tar.gz / setup.exe for v0.5.0 compatibility;
# *-zst keys point at solid .tar.zst (-19 --long=27) archives when present so
# Wave 2A+ clients and web installers prefer them automatically, and
# win32-x64-archive points at the portable zip for background pre-staging.
update_packages='darwin-arm64:macos-arm64.app.tar.gz linux-x64:linux-x64.tar.gz win32-x64:windows-x64-setup.exe'
optional_update_packages='darwin-arm64-zst:macos-arm64.app.tar.zst linux-x64-zst:linux-x64.tar.zst win32-x64-archive:windows-x64-portable.zip'
required_installers='macos-arm64.dmg linux-x64.tar.gz windows-x64-setup.exe'

# manifest.json lists every platform's package with its size and sha256, and
# manifest.json.sig is its Ed25519 signature, made with DESKTOP_UPDATE_KEY.
# Installed apps read both from the latest release and download the package
# from the release of the version it names. Without the key the release goes
# out without them, and no installed app is offered it.
cmd_manifest() {
  local dir="${1:-}" version="${2:-}" entry target suffix packages=() unsigned_dry_run=false packs_tag="${DESKTOP_PACKS_TAG:-}"
  [[ -d "$dir" ]] || die "manifest needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "manifest needs the release version"
  if [[ -n "$packs_tag" ]]; then
    [[ "$packs_tag" =~ ^packs-[A-Za-z0-9._-]+$ ]] ||
      die "DESKTOP_PACKS_TAG must look like packs-${tag_prefix}<version>, not $packs_tag"
  fi
  rm -f "$dir/manifest.json" "$dir/manifest.json.sig"
  if [[ "${DESKTOP_REQUIRE_UPDATE_KEY:-}" == true && "${DESKTOP_DRY_RUN_UNSIGNED_MANIFEST:-false}" == true ]]; then
    die "DESKTOP_DRY_RUN_UNSIGNED_MANIFEST cannot be combined with DESKTOP_REQUIRE_UPDATE_KEY=true"
  fi
  if [[ -z "${DESKTOP_UPDATE_KEY:-}" ]]; then
    if [[ "${DESKTOP_REQUIRE_UPDATE_KEY:-}" == true ]]; then
      die "DESKTOP_UPDATE_KEY_PEM is required when DESKTOP_REQUIRE_UPDATE_KEY=true (docs/desktop-release.md)"
    fi
    if [[ "${DESKTOP_DRY_RUN_UNSIGNED_MANIFEST:-false}" == true ]]; then
      unsigned_dry_run=true
    else
      echo "::warning::DESKTOP_UPDATE_KEY_PEM is not set: this release has no update manifest, so installed apps will not update to $version (docs/desktop-release.md)."
      return 0
    fi
  else
    [[ -f "$DESKTOP_UPDATE_KEY" ]] || die "DESKTOP_UPDATE_KEY names no file"
  fi
  for entry in $update_packages; do
    target="${entry%%:*}"
    suffix="${entry#*:}"
    [[ -f "$dir/$app_name-$version-$suffix" ]] || die "$dir has no $app_name-$version-$suffix"
    packages+=("$target" "$app_name-$version-$suffix")
  done
  for entry in $optional_update_packages; do
    target="${entry%%:*}"
    suffix="${entry#*:}"
    # In Plan A split mode (`DESKTOP_PACKS_TAG=packs-vX.Y.Z`), `.tar.zst` archives
    # live on the companion `packs-vX.Y.Z` prerelease rather than `vX.Y.Z`.
    # Omit `*-zst` keys from `packages` so shipped v0.6.0-v0.8.0 auto-updaters
    # (which ignore `url` and always construct `download/vX.Y.Z/<file>`) cleanly
    # use the `.tar.gz` entries on `vX.Y.Z` with zero 404s, while `components[core]`
    # advertises `download/packs-vX.Y.Z/*.tar.zst` for Web Installer and v0.9.0+ updaters.
    if [[ -n "$packs_tag" && "$target" == *-zst ]]; then
      continue
    fi
    if [[ -f "$dir/$app_name-$version-$suffix" ]]; then
      packages+=("$target" "$app_name-$version-$suffix")
    fi
  done
  # The key file is read only here; the built-in public key decides whether
  # installed apps would accept the signature.
  node - "$dir" "$version" "${DESKTOP_UPDATE_KEY:-}" "$desktop/src/main/update-manifest.ts" "$app_name" "$tag_prefix" "$desktop/scripts/optional-packs-catalog.mjs" "$unsigned_dry_run" "$packs_tag" "${packages[@]}" <<'NODE' ||
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const [dir, version, keyFile, source, appName, tagPrefix, catalogPath, unsignedDryRunRaw, packsTag, ...pairs] = process.argv.slice(2);
const unsignedDryRun = unsignedDryRunRaw === "true";
const mainTag = `${tagPrefix}${version}`;
const packsReleaseTag = packsTag || mainTag;
const CORE_ZST_FILES = {
  "darwin-arm64": `${appName}-${version}-macos-arm64.app.tar.zst`,
  "linux-x64": `${appName}-${version}-linux-x64.tar.zst`,
};
const FALLBACK_CATALOG = {
  voice: {
    id: "voice",
    label: "Voice Calls & Meeting Recorder",
    description: "LiveKit SFU, audio-minimal FFmpeg/FFprobe, @livekit/rtc-ffi-bindings, sharp/libvips, and @linger/voice-runtime.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/voice",
    platforms: ["darwin-arm64", "linux-x64", "win32-x64"],
  },
  "computer-use": {
    id: "computer-use",
    label: "Computer-Use & Browser Agent",
    description: "CuaDriver desktop GUI automation, Playwright MCP browser agent, photon-node, and quickjs-wasi.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/computer-use",
    platforms: ["darwin-arm64", "linux-x64", "win32-x64"],
  },
  "windows-shell": {
    id: "windows-shell",
    label: "Windows Expert Shell Pack",
    description: "Pruned PortableGit and PowerShell 7 runtime when native Windows Git Bash or pwsh is unavailable.",
    mode: "expert",
    required: false,
    defaultSelected: false,
    extractTo: "extensions/windows-shell",
    platforms: ["win32-x64"],
  },
};
const CORE_TARGETS = ["darwin-arm64", "linux-x64", "win32-x64"];
function inferFormat(file) {
  const lower = file.toLowerCase();
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) return "tar.zst";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".exe")) return "exe";
  return "tar.gz";
}
async function sha256Stream(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}
async function loadCatalog() {
  if (catalogPath && fs.existsSync(catalogPath)) {
    const mod = await import(pathToFileURL(catalogPath).href);
    if (mod && mod.OPTIONAL_PACK_CATALOG) return mod.OPTIONAL_PACK_CATALOG;
  }
  return FALLBACK_CATALOG;
}
(async () => {
  const digestCache = new Map();
  const cachedSha256 = (filePath) => {
    let pending = digestCache.get(filePath);
    if (!pending) {
      pending = sha256Stream(filePath);
      digestCache.set(filePath, pending);
    }
    return pending;
  };
  const packageJobs = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const key = pairs[i];
    const file = pairs[i + 1];
    const filePath = path.join(dir, file);
    packageJobs.push(
      cachedSha256(filePath).then((sha256) => [
        key,
        { file, sha256, size: fs.statSync(filePath).size },
      ]),
    );
  }
  const catalog = await loadCatalog();
  const optionalPackJobs = ["voice", "computer-use", "windows-shell"].map(
    async (packId) => {
      const meta = catalog[packId];
      if (!meta) return null;
      const entries = await Promise.all(
        meta.platforms.map(async (target) => {
          const fileName = `${appName}-${version}-optional-${packId}-${target}.tar.zst`;
          const fullPath = path.join(dir, fileName);
          if (!fs.existsSync(fullPath)) return null;
          return [
            target,
            {
              url: `download/${packsReleaseTag}/${fileName}`,
              sizeBytes: fs.statSync(fullPath).size,
              sha256: await cachedSha256(fullPath),
              format: "tar.zst",
              extractTo: meta.extractTo,
            },
          ];
        }),
      );
      const targetMap = Object.fromEntries(entries.filter(Boolean));
      const availablePlatforms = Object.keys(targetMap);
      if (availablePlatforms.length === 0) return null;
      return {
        id: meta.id,
        label: meta.label,
        description: meta.description,
        mode: meta.mode,
        required: Boolean(meta.required),
        defaultSelected: Boolean(meta.defaultSelected),
        platforms: availablePlatforms,
        extractTo: meta.extractTo,
        targets: targetMap,
      };
    },
  );
  const [resolvedPackages, resolvedOptional] = await Promise.all([
    Promise.all(packageJobs),
    Promise.all(optionalPackJobs),
  ]);
  const packages = Object.fromEntries(resolvedPackages);
  const optionalComponents = resolvedOptional.filter(Boolean);
  const payload = { schema: 2, version, packages };
  if (optionalComponents.length > 0) {
    const coreEntries = await Promise.all(
      CORE_TARGETS.map(async (target) => {
        const zstFile = CORE_ZST_FILES[target];
        const zstPath = zstFile ? path.join(dir, zstFile) : null;
        if (zstFile && zstPath && fs.existsSync(zstPath)) {
          return [
            target,
            {
              url: `download/${packsReleaseTag}/${zstFile}`,
              sizeBytes: fs.statSync(zstPath).size,
              sha256: await cachedSha256(zstPath),
              format: "tar.zst",
              extractTo: ".",
            },
          ];
        }
        const candidates = target.startsWith("win32-")
          ? [`${target}-zst`, `${target}-archive`, target]
          : [`${target}-zst`, target];
        const chosenKey = candidates.find((candidate) => packages[candidate]);
        if (!chosenKey) return null;
        const pkg = packages[chosenKey];
        return [
          target,
          {
            url: `download/${mainTag}/${pkg.file}`,
            sizeBytes: pkg.size,
            sha256: pkg.sha256,
            format: inferFormat(pkg.file),
            extractTo: ".",
          },
        ];
      }),
    );
    const coreTargets = Object.fromEntries(coreEntries.filter(Boolean));
    payload.components = [
      {
        id: "core",
        label: `${appName} Core`,
        description: "Desktop shell, local TeamHub backend, embedded Postgres, and Pi agent runtime (Simple Mode).",
        mode: "simple",
        required: true,
        defaultSelected: true,
        platforms: Object.keys(coreTargets),
        extractTo: ".",
        targets: coreTargets,
      },
      ...optionalComponents,
    ];
  }
  const manifest = Buffer.from(JSON.stringify(payload, null, 2) + "\n");
  const componentSummary = payload.components
    ? ` components=[${payload.components.map((c) => c.id).join(",")}]`
    : "";
  if (unsignedDryRun) {
    fs.writeFileSync(path.join(dir, "manifest.json"), manifest);
    console.log(`desktop-release: dry-run wrote unsigned manifest.json for ${version}: ${Object.keys(packages).sort().join(", ")}${componentSummary}`);
    return;
  }
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
  const signature = crypto.sign(null, manifest, key);
  let builtIn = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
    fs.readFileSync(source, "utf8"),
  );
  if (!builtIn) {
    const sharedSource = path.resolve(
      path.dirname(source),
      "../../../..",
      "packages/local-installation/src/desktop-app-manifest.ts",
    );
    if (fs.existsSync(sharedSource)) {
      builtIn = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
        fs.readFileSync(sharedSource, "utf8"),
      );
    }
  }
  if (!builtIn || !crypto.verify(null, manifest, crypto.createPublicKey(builtIn[0]), signature)) {
    console.error("desktop-release: DESKTOP_UPDATE_KEY is not the key of UPDATE_PUBLIC_KEY in update-manifest.ts; installed apps would refuse this manifest");
    process.exit(1);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), manifest);
  fs.writeFileSync(path.join(dir, "manifest.json.sig"), signature.toString("base64") + "\n");
  console.log(`desktop-release: signed manifest.json for ${version}: ${Object.keys(packages).sort().join(", ")}${componentSummary}`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
NODE
    die "could not write the update manifest"
}

# Plan A release partitioning: splits the 24 staged deliverables + metadata into
# two clean directories:
#   - <main_dir>  (vX.Y.Z): 6 core binaries + manifest.json + optional .sig + changelog.json
#   - <packs_dir> (packs-vX.Y.Z): 18 auxiliary deliverables (web installers,
#     offline-full installers, optional capability packs, .tar.zst core archives,
#     and Android voice pack split + manifest).
cmd_partition() {
  local staging="${1:-}" main_dir="${2:-}" packs_dir="${3:-}" version="${4:-}"
  local main_required=() main_optional=() packs_required=() missing=() unexpected=() file base known
  [[ -d "$staging" ]] || die "partition needs the staging folder holding all release files"
  [[ -n "$main_dir" && -n "$packs_dir" ]] || die "partition needs <main_dir> and <packs_dir>"
  [[ "$version" =~ $version_pattern ]] || die "partition needs the release version"
  main_required=(
    "$app_name-$version-macos-arm64.dmg"
    "$app_name-$version-macos-arm64.app.tar.gz"
    "$app_name-$version-windows-x64-setup.exe"
    "$app_name-$version-windows-x64-portable.zip"
    "$app_name-$version-linux-x64.tar.gz"
    "$app_name-$version-android-arm64.apk"
  )
  main_optional=(
    "manifest.json"
    "manifest.json.sig"
    "changelog.json"
  )
  packs_required=(
    "$app_name-Installer-$version-macos-arm64.dmg"
    "$app_name-Installer-$version-windows-x64.exe"
    "$app_name-Installer-$version-linux-x64"
    "$app_name-$version-macos-arm64-offline-full.dmg"
    "$app_name-$version-windows-x64-offline-full-setup.exe"
    "$app_name-$version-linux-x64-offline-full.tar.zst"
    "$app_name-$version-android-arm64-offline-full.apk"
    "$app_name-$version-optional-voice-darwin-arm64.tar.zst"
    "$app_name-$version-optional-voice-linux-x64.tar.zst"
    "$app_name-$version-optional-voice-win32-x64.tar.zst"
    "$app_name-$version-optional-computer-use-darwin-arm64.tar.zst"
    "$app_name-$version-optional-computer-use-linux-x64.tar.zst"
    "$app_name-$version-optional-computer-use-win32-x64.tar.zst"
    "$app_name-$version-optional-windows-shell-win32-x64.tar.zst"
    "$app_name-$version-macos-arm64.app.tar.zst"
    "$app_name-$version-linux-x64.tar.zst"
    "$app_name-$version-android-arm64-voice-pack.apk"
    "voice-pack-manifest-arm64-v8a.json"
  )
  for file in "${main_required[@]}" "${packs_required[@]}"; do
    if [[ ! -s "$staging/$file" ]]; then
      missing+=("$file")
    fi
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    die "partition missing required staged deliverables: ${missing[*]}"
  fi
  for file in "$staging"/*; do
    [[ -f "$file" ]] || continue
    base="$(basename "$file")"
    [[ "$base" == "SHA256SUMS.txt" ]] && continue
    known=false
    for item in "${main_required[@]}" "${main_optional[@]}" "${packs_required[@]}"; do
      if [[ "$base" == "$item" ]]; then
        known=true
        break
      fi
    done
    if [[ "$known" != true ]]; then
      unexpected+=("$base")
    fi
  done
  if [[ ${#unexpected[@]} -gt 0 ]]; then
    die "partition encountered unclassified staged files: ${unexpected[*]}"
  fi
  rm -rf "$main_dir" "$packs_dir"
  mkdir -p "$main_dir" "$packs_dir"
  for file in "${main_required[@]}"; do
    ln "$staging/$file" "$main_dir/$file" 2>/dev/null || cp -p "$staging/$file" "$main_dir/$file"
  done
  for file in "${main_optional[@]}"; do
    if [[ -f "$staging/$file" ]]; then
      ln "$staging/$file" "$main_dir/$file" 2>/dev/null || cp -p "$staging/$file" "$main_dir/$file"
    fi
  done
  for file in "${packs_required[@]}"; do
    ln "$staging/$file" "$packs_dir/$file" 2>/dev/null || cp -p "$staging/$file" "$packs_dir/$file"
  done
  echo "desktop-release: partitioned ${version} into main ($(find "$main_dir" -maxdepth 1 -type f | wc -l | tr -d ' ') files) and packs ($(find "$packs_dir" -maxdepth 1 -type f | wc -l | tr -d ' ') files)"
}

write_sha256sums_parallel() {
  local dir="$1" out="$2"
  shift 2
  if command -v node >/dev/null 2>&1; then
    node - "$dir" "$out" "$@" <<'NODE'
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const [dir, out, ...files] = process.argv.slice(2);
async function hashOne(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(path.join(dir, file))) {
    hash.update(chunk);
  }
  return `${hash.digest("hex")}  ${file}\n`;
}
Promise.all(files.map(hashOne))
  .then((lines) => fs.writeFileSync(out, lines.join("")))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
NODE
    return
  fi
  : >"$out"
  local file
  for file in "$@"; do
    printf '%s  %s\n' "$(sha256_of "$dir/$file")" "$file" >>"$out"
  done
}

# Every release ships the three installers; SHA256SUMS.txt covers each file
# of the version, extra ones such as the portable zip, app archives, optional
# capability packs, web installers, Android voice pack metadata, 2+1 incremental
# .tar.zst bundles, and the update manifests, signatures, summary, and changelog
# when present.
cmd_checksums() {
  local dir="${1:-}" version="${2:-}" required file files=()
  [[ -d "$dir" ]] || die "checksums needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "checksums needs the release version"
  for required in $required_installers; do
    [[ -f "$dir/$app_name-$version-$required" ]] || die "$dir has no $app_name-$version-$required"
  done
  while IFS= read -r file; do
    files+=("$(basename "$file")")
  done < <(find "$dir" -maxdepth 1 -type f \( -name "$app_name-$version-*" -o -name "$app_name-Installer-$version-*" -o -name "voice-pack-manifest-*.json" -o -name manifest.json -o -name manifest.json.sig -o -name app-manifest.json -o -name app-manifest.json.sig -o -name manifest-summary.json -o -name changelog.json -o -name '*.tar.zst' \) | LC_ALL=C sort)
  write_sha256sums_parallel "$dir" "$dir/SHA256SUMS.txt.part" ${files[@]+"${files[@]}"}
  mv "$dir/SHA256SUMS.txt.part" "$dir/SHA256SUMS.txt"
  cat "$dir/SHA256SUMS.txt"
}

# Companion packs prerelease (packs-vX.Y.Z) ships its own isolated SHA256SUMS.txt
# covering only the auxiliary assets present in <dir>.
cmd_checksums_packs() {
  local dir="${1:-}" version="${2:-}" file files=()
  [[ -d "$dir" ]] || die "checksums-packs needs the folder holding the companion packs files"
  [[ "$version" =~ $version_pattern ]] || die "checksums-packs needs the release version"
  while IFS= read -r file; do
    files+=("$(basename "$file")")
  done < <(find "$dir" -maxdepth 1 -type f \( -name "$app_name-$version-*" -o -name "$app_name-Installer-$version-*" -o -name "voice-pack-manifest-*.json" \) | LC_ALL=C sort)
  [[ ${#files[@]} -gt 0 ]] || die "checksums-packs found no companion files for $version in $dir"
  write_sha256sums_parallel "$dir" "$dir/SHA256SUMS.txt.part" "${files[@]}"
  mv "$dir/SHA256SUMS.txt.part" "$dir/SHA256SUMS.txt"
  cat "$dir/SHA256SUMS.txt"
}

gitlab_env() {
  local name
  for name in CI_API_V4_URL CI_PROJECT_ID CI_JOB_TOKEN; do
    [[ -n "${!name:-}" ]] || die "$name is not set; gitlab-upload runs in GitLab CI"
  done
}

package_url() {
  echo "$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/$package_name/$1"
}

# Uploading a file name again adds a newer copy that the same URL then serves,
# so a retried job replaces what it published before.
cmd_gitlab_upload() {
  local dir="${1:-}" version="${2:-}" file
  [[ -d "$dir" ]] || die "gitlab-upload needs the folder holding the release files"
  [[ "$version" =~ $version_pattern ]] || die "gitlab-upload needs the release version"
  gitlab_env
  for file in "$dir"/*; do
    [[ -f "$file" ]] || continue
    echo "desktop-release: uploading $(basename "$file")"
    curl -fsS --retry 3 --header "JOB-TOKEN: $CI_JOB_TOKEN" --upload-file "$file" \
      "$(package_url "$version/$(basename "$file")")" >/dev/null
  done
}

# RELEASE_REPO defaults to the public simplexai-labs/linger. In that
# repository the workflow's own GITHUB_TOKEN publishes; from any other one,
# GH_TOKEN must be LINGER_RELEASE_TOKEN with contents write
# access there. A tag must point at a commit of the repository holding it, so
# only a release in the workflow's own repository is tied to GITHUB_SHA; in
# another one gh creates the tag at that repository's default branch.
cmd_github_release() {
  local dir="${1:-}" tag="${2:-}" version="${3:-}" repo notes notes_file="${RELEASE_NOTES_FILE:-}" flags=() notes_args=()
  [[ "${RELEASE_DRY_RUN:-false}" != "true" ]] ||
    die "refusing to create or update a GitHub Release when RELEASE_DRY_RUN=true"
  [[ -d "$dir" && "$tag" == "${tag_prefix}${version}" && "$version" =~ $version_pattern ]] ||
    die "github-release needs the folder of release files, a ${tag_prefix}<version> tag and its version"
  [[ -f "$dir/SHA256SUMS.txt" ]] || die "run '$0 checksums $dir $version' first"
  repo="${RELEASE_REPO:-$default_release_repo}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "RELEASE_REPO must be owner/name, not $repo"
  if [[ -z "${GH_TOKEN:-}" ]]; then
    if [[ "$repo" == "${GITHUB_REPOSITORY:-}" ]]; then
      die "GH_TOKEN is not set; the workflow passes GITHUB_TOKEN"
    fi
    die "publishing to $repo from ${GITHUB_REPOSITORY:-this repository} needs the LINGER_RELEASE_TOKEN secret: a token with contents write access to $repo (docs/desktop-release.md)"
  fi
  command -v gh >/dev/null || die "github-release needs the GitHub CLI (gh)"
  if [[ -n "$notes_file" ]]; then
    [[ -f "$notes_file" ]] || die "RELEASE_NOTES_FILE does not exist: $notes_file"
    grep -q '[^[:space:]]' "$notes_file" || die "RELEASE_NOTES_FILE is empty: $notes_file"
    notes_args=(--notes-file "$notes_file")
  else
    notes="$app_name $version. Verify downloads against SHA256SUMS.txt."
    if [[ "$repo" == "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" ]]; then
      notes="$app_name $version, built from $GITHUB_SHA. Verify downloads against SHA256SUMS.txt."
    fi
    if [[ "$version" == *-* ]]; then
      notes="**Prerelease** for testing, not for general use. $notes"
    fi
    notes_args=(--notes "$notes")
  fi
  if [[ "$repo" == "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" ]]; then
    flags+=(--target "$GITHUB_SHA")
  fi
  if [[ "$version" == *-* ]]; then
    flags+=(--prerelease)
  elif [[ "${RELEASE_DRAFT:-false}" == true ]]; then
    flags+=(--draft)
  elif [[ -n "$notes_file" ]]; then
    flags+=(--latest)
  else
    flags+=(--latest --generate-notes)
  fi
  if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
    gh release upload "$tag" "$dir"/* --repo "$repo" --clobber
    if [[ -n "$notes_file" ]]; then
      gh release edit "$tag" --repo "$repo" --title "$app_name $version" --notes-file "$notes_file"
    fi
    echo "desktop-release: updated the $tag release of $repo"
  else
    gh release create "$tag" "$dir"/* --repo "$repo" --title "$app_name $version" "${notes_args[@]}" ${flags[@]+"${flags[@]}"}
    if [[ "$version" == *-* ]]; then
      echo "desktop-release: created the $tag prerelease of $repo"
    elif [[ "${RELEASE_DRAFT:-false}" == true ]]; then
      echo "desktop-release: created draft release $tag of $repo (publish with: $0 publish $tag --notes-file <file>)"
    else
      echo "desktop-release: published $tag as latest in $repo"
    fi
  fi
  echo "desktop-release: https://github.com/$repo/releases/tag/$tag"
}

# Publishes the Plan A companion prerelease (`packs-vX.Y.Z`, always marked
# `--prerelease --latest=false` so it never occupies Latest and never triggers
# minor-release video webhooks matching `^v\d+\.\d+\.0$`).
cmd_github_packs_release() {
  local dir="${1:-}" packs_tag="${2:-}" version="${3:-}" repo notes notes_file="${RELEASE_NOTES_FILE:-}" flags=() notes_args=() title
  [[ "${RELEASE_DRY_RUN:-false}" != "true" ]] ||
    die "refusing to create or update a GitHub Packs Release when RELEASE_DRY_RUN=true"
  [[ -d "$dir" && "$packs_tag" == "packs-${tag_prefix}${version}" && "$version" =~ $version_pattern ]] ||
    die "github-packs-release needs the folder of packs files, a packs-${tag_prefix}<version> tag and its version"
  [[ -f "$dir/SHA256SUMS.txt" ]] || die "run '$0 checksums-packs $dir $version' first"
  repo="${RELEASE_REPO:-$default_release_repo}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "RELEASE_REPO must be owner/name, not $repo"
  if [[ -z "${GH_TOKEN:-}" ]]; then
    if [[ "$repo" == "${GITHUB_REPOSITORY:-}" ]]; then
      die "GH_TOKEN is not set; the workflow passes GITHUB_TOKEN"
    fi
    die "publishing to $repo from ${GITHUB_REPOSITORY:-this repository} needs the LINGER_RELEASE_TOKEN secret: a token with contents write access to $repo (docs/desktop-release.md)"
  fi
  command -v gh >/dev/null || die "github-packs-release needs the GitHub CLI (gh)"
  title="$app_name $version Packs & Offline Installers"
  if [[ -n "$notes_file" ]]; then
    [[ -f "$notes_file" ]] || die "RELEASE_NOTES_FILE does not exist: $notes_file"
    grep -q '[^[:space:]]' "$notes_file" || die "RELEASE_NOTES_FILE is empty: $notes_file"
    notes_args=(--notes-file "$notes_file")
  else
    notes="Companion pre-release asset archive for ${tag_prefix}${version} (not Latest). Verify downloads against SHA256SUMS.txt."
    notes_args=(--notes "$notes")
  fi
  if [[ "$repo" == "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" ]]; then
    flags+=(--target "$GITHUB_SHA")
  fi
  flags+=(--prerelease --latest=false)
  if gh release view "$packs_tag" --repo "$repo" >/dev/null 2>&1; then
    gh release upload "$packs_tag" "$dir"/* --repo "$repo" --clobber
    gh release edit "$packs_tag" --repo "$repo" --title "$title" "${notes_args[@]}" --prerelease --latest=false
    echo "desktop-release: updated the $packs_tag companion prerelease of $repo"
  else
    gh release create "$packs_tag" "$dir"/* --repo "$repo" --title "$title" "${notes_args[@]}" "${flags[@]}"
    echo "desktop-release: created the $packs_tag companion prerelease of $repo"
  fi
  echo "desktop-release: https://github.com/$repo/releases/tag/$packs_tag"
}

generated_notes_file=""
channel_sync_dir=""
cleanup_publish_temps() {
  if [[ -n "$generated_notes_file" ]]; then
    rm -f "$generated_notes_file"
    generated_notes_file=""
  fi
  if [[ -n "$channel_sync_dir" ]]; then
    rm -rf "$channel_sync_dir"
    channel_sync_dir=""
  fi
}

sync_legacy_channel_stable() {
  local repo="$1" tag="$2" version="$3" assets="$4"
  local file synced_files=() notes_file
  if ! grep -qxF "app-manifest.json" <<<"$assets" || ! grep -qxF "app-manifest.json.sig" <<<"$assets"; then
    die "refusing --sync-channel-stable for $tag: release is missing app-manifest.json or app-manifest.json.sig"
  fi
  channel_sync_dir="$(mktemp -d)"
  trap cleanup_publish_temps EXIT
  mkdir -p "$channel_sync_dir/pointer"
  local patterns=(-p app-manifest.json -p app-manifest.json.sig)
  synced_files=(app-manifest.json app-manifest.json.sig)
  for optional in changelog.json manifest-summary.json; do
    if grep -qxF "$optional" <<<"$assets"; then
      patterns+=(-p "$optional")
      synced_files+=("$optional")
    fi
  done
  gh release download "$tag" --repo "$repo" "${patterns[@]}" -D "$channel_sync_dir/pointer"
  : >"$channel_sync_dir/pointer/SHA256SUMS.txt"
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    printf '%s  %s\n' "$(sha256_of "$channel_sync_dir/pointer/$file")" "$file" >>"$channel_sync_dir/pointer/SHA256SUMS.txt"
  done < <(printf '%s\n' "${synced_files[@]}" | LC_ALL=C sort)

  notes_file="$channel_sync_dir/CHANNEL_NOTES.md"
  cat >"$notes_file" <<EOF
Legacy **stable** channel pointer synced from unified release [\`${tag}\`](https://github.com/${repo}/releases/tag/${tag}) for pre-cutover clients (e.g. \`0.2.4\`).

- Active App Version: \`${version}\`
- Unified Release: \`https://github.com/${repo}/releases/latest\`

> Temporary transition pointer (1-2 releases). Newer clients read \`releases/latest/download/app-manifest.json\` directly; delete \`channel-stable\` once legacy clients have upgraded.
EOF

  if gh release view channel-stable --repo "$repo" >/dev/null 2>&1; then
    gh release upload channel-stable "$channel_sync_dir/pointer"/* --repo "$repo" --clobber
    gh release edit channel-stable --repo "$repo" \
      --title "Linger Update Channel: stable (legacy pointer)" \
      --notes-file "$notes_file" \
      --prerelease
  else
    gh release create channel-stable "$channel_sync_dir/pointer"/* --repo "$repo" \
      --title "Linger Update Channel: stable (legacy pointer)" \
      --notes-file "$notes_file" \
      --prerelease
  fi
  echo "desktop-release: synced legacy channel-stable pointer from $tag (temporary transition switch)"
}

cmd_publish() {
  local tag="${1:-}" notes_file="" sync_channel_stable=false version repo assets required missing=() rc_jq rc_tags rc_tag
  shift || true
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --notes-file)
        [[ $# -ge 2 ]] || die "publish --notes-file needs a file path"
        notes_file="$2"
        shift 2
        ;;
      --sync-channel-stable)
        sync_channel_stable=true
        shift
        ;;
      *) die "unknown publish argument: $1" ;;
    esac
  done
  [[ -n "$tag" && "$tag" == "${tag_prefix}"* ]] ||
    die "publish needs a stable ${tag_prefix}<version> tag (and optional --notes-file <file> / --sync-channel-stable)"
  version="${tag#"$tag_prefix"}"
  [[ "$version" =~ $version_pattern ]] ||
    die "$tag does not hold a valid version"
  [[ "$version" != *-* ]] ||
    die "publish is for stable ${tag_prefix}<version> releases, not prereleases ($tag)"
  repo="${RELEASE_REPO:-$default_release_repo}"
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "RELEASE_REPO must be owner/name, not $repo"
  if [[ -z "$notes_file" ]]; then
    local changelog_script="$repo_root/scripts/ci/changelog.mjs"
    local changelog_source="${CHANGELOG_SOURCE:-$repo_root/docs/changelog/releases.json}"
    local render_args=()
    [[ -f "$changelog_script" && -f "$changelog_source" ]] ||
      die "publish needs --notes-file <file> or docs/changelog/releases.json"
    node "$changelog_script" validate --file "$changelog_source" --require-version "$version" >/dev/null ||
      die "version $version is missing from $changelog_source; add it there or pass --notes-file <file>"
    generated_notes_file="$(mktemp)"
    trap cleanup_publish_temps EXIT
    render_args=(--file "$changelog_source" --version "$version" --out "$generated_notes_file")
    if [[ "$repo" == "$default_release_repo" && "$tag_prefix" == "v" ]]; then
      render_args+=(--format lingerx --repo "$repo" --tag "$tag" --app-name "$app_name")
    fi
    node "$changelog_script" render-notes "${render_args[@]}" >/dev/null
    notes_file="$generated_notes_file"
  fi
  [[ -f "$notes_file" ]] ||
    die "publish needs an existing --notes-file <file>"
  grep -q '[^[:space:]]' "$notes_file" ||
    die "release notes file is empty: $notes_file"
  command -v gh >/dev/null || die "publish needs the GitHub CLI (gh)"

  assets="$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')" ||
    die "could not read release $tag in $repo"
  for required in $required_installers; do
    grep -qxF "$app_name-$version-$required" <<<"$assets" || missing+=("$app_name-$version-$required")
  done
  grep -qxF "SHA256SUMS.txt" <<<"$assets" || missing+=("SHA256SUMS.txt")
  if [[ "$sync_channel_stable" == true ]]; then
    grep -qxF "app-manifest.json" <<<"$assets" || missing+=("app-manifest.json")
    grep -qxF "app-manifest.json.sig" <<<"$assets" || missing+=("app-manifest.json.sig")
  fi
  if [[ ${#missing[@]} -gt 0 ]]; then
    die "refusing to publish $tag: missing required assets: ${missing[*]}"
  fi

  gh release edit "$tag" --repo "$repo" --notes-file "$notes_file" --draft=false --latest
  echo "desktop-release: published $tag as latest in $repo"
  echo "desktop-release: https://github.com/$repo/releases/tag/$tag"

  if [[ "$sync_channel_stable" == true ]]; then
    sync_legacy_channel_stable "$repo" "$tag" "$version" "$assets"
  fi

  rc_jq=".[] | select(.isPrerelease and (.isDraft | not) and (.tagName | startswith(\"${tag_prefix}${version}-rc.\"))) | .tagName"
  if rc_tags="$(gh release list --repo "$repo" --limit 100 --json tagName,isPrerelease,isDraft --jq "$rc_jq" 2>/dev/null)"; then
    while IFS= read -r rc_tag; do
      [[ -n "$rc_tag" ]] || continue
      if gh release delete "$rc_tag" --repo "$repo" --cleanup-tag --yes; then
        echo "desktop-release: removed graduated prerelease $rc_tag"
      else
        echo "desktop-release: warning: could not remove graduated prerelease $rc_tag" >&2
      fi
    done <<<"$rc_tags"
  else
    echo "desktop-release: warning: could not list prereleases for RC cleanup" >&2
  fi
}

command="${1:-}"
shift || true
case "$command" in
  version) cmd_version "$@" ;;
  fetch-native) cmd_fetch_native "$@" ;;
  fetch-kit) cmd_fetch_kit "$@" ;;
  compile) cmd_compile "$@" ;;
  package) cmd_package "$@" ;;
  build) cmd_build "$@" ;;
  manifest) cmd_manifest "$@" ;;
  partition) cmd_partition "$@" ;;
  checksums) cmd_checksums "$@" ;;
  checksums-packs) cmd_checksums_packs "$@" ;;
  gitlab-upload) cmd_gitlab_upload "$@" ;;
  github-release) cmd_github_release "$@" ;;
  github-packs-release) cmd_github_packs_release "$@" ;;
  publish) cmd_publish "$@" ;;
  *) usage ;;
esac
