#!/usr/bin/env bash
set -euo pipefail

# Generates a persistent self-signed macOS Code Signing certificate (.p12 + .crt)
# so CI builds sign LingerX.app with a stable designated requirement
# (identifier + certificate root hash) instead of per-build ad-hoc CDHashes.
#
# Never commit the generated .p12, .key, or .password files to git.
#
# Usage:
#   scripts/ci/setup-macos-self-signed-cert.sh [options]
#
# Options:
#   --out-dir DIR             Output directory (default: ~/.lingerx/signing)
#   --name CN                 Certificate Common Name (default: "LingerX Self-Signed")
#   --days N                  Validity in days (default: 3650)
#   --repo OWNER/REPO         GitHub repo for secret upload (default: oldwinter/linger)
#   --upload-github-secrets   Upload MACOS_SELF_SIGNED_P12_BASE64 and
#                             MACOS_SELF_SIGNED_PASSWORD via gh CLI
#   --trust-keychain          Add the public .crt to macOS login keychain for code signing
#   --force                   Overwrite an existing certificate in --out-dir
#   -h, --help                Show this help

out_dir="${HOME}/.lingerx/signing"
cert_cn="LingerX Self-Signed"
validity_days="3650"
github_repo="oldwinter/linger"
upload_secrets=false
trust_keychain=false
force=false

usage() {
  sed -n '3,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

die() {
  echo "setup-macos-self-signed-cert: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      out_dir="${2:-}"
      shift 2
      ;;
    --name)
      cert_cn="${2:-}"
      shift 2
      ;;
    --days)
      validity_days="${2:-}"
      shift 2
      ;;
    --repo)
      github_repo="${2:-}"
      shift 2
      ;;
    --upload-github-secrets)
      upload_secrets=true
      shift
      ;;
    --trust-keychain)
      trust_keychain=true
      shift
      ;;
    --force)
      force=true
      shift
      ;;
    -h|--help)
      usage 0
      ;;
    *)
      die "unknown option: $1 (run with --help)"
      ;;
  esac
done

[[ -n "$out_dir" ]] || die "--out-dir cannot be empty"
[[ -n "$cert_cn" ]] || die "--name cannot be empty"
[[ "$validity_days" =~ ^[0-9]+$ && "$validity_days" -gt 0 ]] || die "--days must be a positive integer"

command -v openssl >/dev/null || die "openssl is required"

umask 077
mkdir -p "$out_dir"
chmod 700 "$out_dir"

p12_file="$out_dir/lingerx-self-signed.p12"
pass_file="$out_dir/lingerx-self-signed.password"
crt_file="$out_dir/lingerx-self-signed.crt"
key_file="$out_dir/lingerx-self-signed.key"

if [[ -f "$p12_file" && "$force" != true ]]; then
  echo "Reusing existing certificate at $p12_file (pass --force to rotate; rotating resets macOS TCC grants)."
else
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT

  cat >"$tmp_dir/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_codesign
prompt = no

[dn]
CN = ${cert_cn}
O = LingerX

[v3_codesign]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

  openssl rand -hex 24 >"$tmp_dir/pass.txt"
  tr -d '\r\n' <"$tmp_dir/pass.txt" >"$pass_file"
  chmod 600 "$pass_file"

  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$key_file" \
    -out "$crt_file" \
    -days "$validity_days" \
    -config "$tmp_dir/openssl.cnf" \
    2>/dev/null
  chmod 600 "$key_file"
  chmod 644 "$crt_file"

  # OpenSSL 3 defaults PKCS#12 to AES-256-CBC which rcodesign's p12 parser rejects;
  # prefer -legacy when supported and fall back cleanly on OpenSSL 1.1 / LibreSSL.
  if openssl pkcs12 -help 2>&1 | grep -q -- "-legacy"; then
    openssl pkcs12 -legacy -export \
      -out "$p12_file" \
      -inkey "$key_file" \
      -in "$crt_file" \
      -passout "file:$pass_file"
  else
    openssl pkcs12 -export \
      -out "$p12_file" \
      -inkey "$key_file" \
      -in "$crt_file" \
      -passout "file:$pass_file"
  fi
  chmod 600 "$p12_file"

  echo "Generated persistent self-signed macOS Code Signing certificate:"
  echo "  Public cert : $crt_file"
  echo "  PKCS#12     : $p12_file (mode 600)"
  echo "  Password    : $pass_file (mode 600)"
fi

[[ -f "$p12_file" && -f "$pass_file" && -f "$crt_file" ]] ||
  die "certificate files in $out_dir are incomplete; rerun with --force"

sha1_fp="$(openssl x509 -in "$crt_file" -noout -fingerprint -sha1 | sed 's/^.*=//' | tr -d ':' | tr '[:upper:]' '[:lower:]')"
echo "Certificate CN         : $(openssl x509 -in "$crt_file" -noout -subject | sed 's/^subject=//')"
echo "Certificate SHA-1 root : $sha1_fp"

if [[ "$trust_keychain" == true ]]; then
  [[ "$(uname -s)" == "Darwin" ]] || die "--trust-keychain is only supported on macOS"
  security add-trusted-cert -p codeSign -k "$HOME/Library/Keychains/login.keychain-db" "$crt_file"
  echo "Trusted public certificate in macOS login keychain for code signing."
fi

if [[ "$upload_secrets" == true ]]; then
  command -v gh >/dev/null || die "gh CLI is required for --upload-github-secrets"
  base64 <"$p12_file" | tr -d '\r\n' | gh secret set MACOS_SELF_SIGNED_P12_BASE64 --repo "$github_repo"
  gh secret set MACOS_SELF_SIGNED_PASSWORD --repo "$github_repo" <"$pass_file"
  echo "Uploaded MACOS_SELF_SIGNED_P12_BASE64 and MACOS_SELF_SIGNED_PASSWORD to $github_repo."
else
  echo ""
  echo "Next steps to enable persistent macOS permissions in CI:"
  echo "  1. Upload GitHub Actions secrets:"
  echo "     ${BASH_SOURCE[0]} --out-dir \"$out_dir\" --repo \"$github_repo\" --upload-github-secrets"
  echo "  2. (Optional) Trust the public certificate in your Mac login keychain:"
  echo "     ${BASH_SOURCE[0]} --out-dir \"$out_dir\" --trust-keychain"
fi
