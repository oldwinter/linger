#!/bin/bash
# ECS user data for the mainland Relay node (Alibaba Cloud Linux 3).
#
# Never exposes plaintext HTTP/WebSocket on 0.0.0.0:7787. Supports two modes
# selected by RELAY_MAINLAND_TLS_MODE:
#   - native (default): native TLS 1.2+ termination via RELAY_TLS_CERT_FILE and
#     RELAY_TLS_KEY_FILE plus a persistent static Ed25519 identity keypair
#     (RELAY_IDENTITY_KEY_FILE, mode 0600). If TLS cert/key files are not yet
#     staged under /etc/linger-relay/, binds loopback 127.0.0.1:7787 fail-closed
#     until the operator stages them per OPERATIONS.md.
#   - proxy: binds loopback 127.0.0.1:7787 behind a local TLS-terminating
#     reverse proxy (Caddy/Nginx/SLB) with RELAY_TRUSTED_PROXIES=127.0.0.1 and
#     a persistent static Ed25519 identity keypair.
#
# The first deploy.sh run installs and starts the Relay.
set -euo pipefail

TLS_MODE=${RELAY_MAINLAND_TLS_MODE:-native}
PUBLIC_IP=${RELAY_MAINLAND_PUBLIC_IP:-120.26.232.218}
GENERATE_SELF_SIGNED=${RELAY_MAINLAND_GENERATE_SELF_SIGNED:-0}

umask 077
install -d -m 700 /etc/linger-relay
install -d -m 755 /etc/systemd/system/linger-relay.service.d

# Provision persistent static Ed25519 identity keypair (0600) for host
# challenge authentication if not already staged.
if [ ! -f /etc/linger-relay/identity.key ]; then
  openssl genpkey -algorithm ED25519 -out /etc/linger-relay/identity.key
  chmod 600 /etc/linger-relay/identity.key
fi

case "$TLS_MODE" in
  native)
    if [ "$GENERATE_SELF_SIGNED" = "1" ] && { [ ! -f /etc/linger-relay/tls.crt ] || [ ! -f /etc/linger-relay/tls.key ]; }; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
        -nodes -days 365 \
        -subj "/CN=${PUBLIC_IP}" \
        -addext "subjectAltName=IP:${PUBLIC_IP}" \
        -addext "keyUsage=digitalSignature" \
        -addext "extendedKeyUsage=serverAuth" \
        -keyout /etc/linger-relay/tls.key \
        -out /etc/linger-relay/tls.crt
      chmod 600 /etc/linger-relay/tls.key /etc/linger-relay/tls.crt
    fi

    if [ -f /etc/linger-relay/tls.crt ] && [ -f /etc/linger-relay/tls.key ]; then
      chmod 600 /etc/linger-relay/tls.key
      echo "RELAY_HTTP_ADDRESS=0.0.0.0:7787" >/etc/linger-relay/env
      cat >/etc/systemd/system/linger-relay.service.d/tls.conf <<'EOF'
[Service]
LoadCredential=tls.crt:/etc/linger-relay/tls.crt
LoadCredential=tls.key:/etc/linger-relay/tls.key
LoadCredential=identity.key:/etc/linger-relay/identity.key
Environment=RELAY_TLS_CERT_FILE=%d/tls.crt
Environment=RELAY_TLS_KEY_FILE=%d/tls.key
Environment=RELAY_IDENTITY_KEY_FILE=%d/identity.key
EOF
    else
      # Fail closed: never bind plaintext 0.0.0.0:7787 before TLS cert/key are staged.
      echo "RELAY_HTTP_ADDRESS=127.0.0.1:7787" >/etc/linger-relay/env
      cat >/etc/systemd/system/linger-relay.service.d/tls.conf <<'EOF'
[Service]
LoadCredential=identity.key:/etc/linger-relay/identity.key
Environment=RELAY_IDENTITY_KEY_FILE=%d/identity.key
EOF
      echo "WARN: /etc/linger-relay/tls.{crt,key} not staged; bound 127.0.0.1:7787 until TLS files are installed per OPERATIONS.md" >&2
    fi
    ;;
  proxy)
    {
      echo "RELAY_HTTP_ADDRESS=127.0.0.1:7787"
      echo "RELAY_TRUSTED_PROXIES=127.0.0.1"
    } >/etc/linger-relay/env
    cat >/etc/systemd/system/linger-relay.service.d/tls.conf <<'EOF'
[Service]
LoadCredential=identity.key:/etc/linger-relay/identity.key
Environment=RELAY_IDENTITY_KEY_FILE=%d/identity.key
EOF
    ;;
  *)
    echo "unsupported RELAY_MAINLAND_TLS_MODE: $TLS_MODE (use native or proxy)" >&2
    exit 2
    ;;
esac

chmod 600 /etc/linger-relay/env
systemctl daemon-reload
