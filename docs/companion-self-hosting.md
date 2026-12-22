# LingerX Companion Self-Hosting & Zero-Knowledge Architecture Guide

This guide explains how to self-host **LingerX Companion Cloud** (`services/companion-cloud`) on your own hardware, how its zero-knowledge client-side encryption protects your workspace data, how it maintains strict Modified Apache 2.0 Section 1(a) clean-room isolation, and how to connect LingerX Desktop, Mobile App, and Remote Browser (`/remote`) clients with cryptographic key pinning.

> **Local-first guarantee**: All local LingerX features — Rooms, Personal Wiki, Memory, Local Models, Voice, LAN direct pairing, and Tailscale direct pairing — remain permanently free and require zero cloud account or Companion server. Companion Cloud is strictly optional.

## Table of Contents

1. [Architecture & Clean-Room Isolation Boundary](#1-architecture--clean-room-isolation-boundary)
2. [Zero-Knowledge Encryption Model](#2-zero-knowledge-encryption-model)
3. [Single-Binary SQLite Self-Hosting (NAS, VPS, Mac mini, Raspberry Pi)](#3-single-binary-sqlite-self-hosting-nas-vps-mac-mini-raspberry-pi)
4. [Production Docker Compose (PostgreSQL, S3/R2, Caddy TLS & Public Garden DNS)](#4-production-docker-compose-postgresql-s3r2-caddy-tls--public-garden-dns)
5. [Connecting LingerX & Cryptographic Key / SPKI Pinning](#5-connecting-lingerx--cryptographic-key--spki-pinning)
6. [Mobile App & Remote Browser (`/remote`) Pairing & Troubleshooting](#6-mobile-app--remote-browser-remote-pairing--troubleshooting)
7. [Environment Variable Reference](#7-environment-variable-reference)

---

## 1. Architecture & Clean-Room Isolation Boundary

### Four Generic Infrastructure Primitives

[`services/companion-cloud`](../services/companion-cloud/README.md) is an independent Go service (`github.com/oldwinter/lingerx-companion-cloud`) that implements exactly four generic, zero-knowledge infrastructure primitives:

| Primitive                                               | Endpoints                                                                              | What It Stores or Forwards                                                                                                                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Accounts & Offline Ed25519 Entitlements (`LGRENT1`)** | `/v1/auth/*`, `/v1/entitlements/*`, `/v1/billing/*`                                    | Account credentials (salted password hashes), device session tokens, and signed offline entitlement tokens (`LGRENT1`) with a 14-day grace period.                                       |
| **Zero-Knowledge E2EE Sync Store**                      | `/v1/sync/vaults/{vault_id}/*`                                                         | Opaque vault headers (`salt`, `wrapped_master_key`, `verify_tag`), content-addressed encrypted blobs, CAS commit log (`(vault_id, server_seq)`), and encrypted Time Machine snapshots.   |
| **Blind WebSocket Relay (`linger-mobile/1`)**           | `/v1/relay/info`, `WS /v1/host`, `WS /v1/host/data/{conn}`, `WS /v1/connect/{host_id}` | Pure in-memory forwarding of binary `Noise_XK` frames (`<= 70,000` bytes) with Ed25519 challenge signatures (`linger-relay-challenge/1`) and X25519 host proofs (`linger-relay-host/1`). |
| **Public Garden Static Hosting**                        | `/v1/gardens/*`, `GET /g/{slug}/*`, verified custom-domain `Host` routing              | Pre-sanitized, script-free static HTML/CSS/JSON bundles served with strict `Content-Security-Policy: script-src 'none'` and instant one-click withdrawal (`404`).                        |

### Modified Apache 2.0 Section 1(a) Compliance Boundary

Under [`LICENSE`](../LICENSE) Section 1(a), Linger's own source code may not be offered to third parties as a hosted or managed service without explicit written authorization from the producer (`SIMPLEX AI TECHNOLOGIES PTE. LTD.`).

LingerX Companion Cloud enforces a verifiable structural separation so that Companion Cloud never embeds or executes Linger runtime code:

- **Independent Go module**: `services/companion-cloud/go.mod` declares `module github.com/oldwinter/lingerx-companion-cloud` with **zero imports** from `github.com/simplexai-labs/linger/*` (`apps/teamhub`, `apps/relay`, `apps/computer`, `packages/secguard-go`, or `contracts/generated/go`) and no relative `replace` directives.
- **Zero Linger runtime logic**: Companion Cloud contains no `TeamHub`, `AgentRunner`, `RoomService`, `LLMClient`, `ModelQueue`, `RunnerGateway`, `BuiltInSkill`, or prompt/chat execution logic. Every user runs their own LingerX client and TeamHub locally; Companion Cloud only stores ciphertext blobs, relays opaque `Noise_XK` packets, signs `LGRENT1` tokens, and serves static HTML files.
- **Automated CI enforcement**: Every local `make check-companion-cloud` run and the GitHub Actions `check (companion-cloud)` job execute [`services/companion-cloud/internal/compliance/isolation_test.go`](../services/companion-cloud/internal/compliance/isolation_test.go) (`TestGoModCleanRoomIsolation` and `TestASTZeroUpstreamImportsAndZeroLingerRuntimeSymbols`) alongside `go test -race -count=1 ./...`.

---

## 2. Zero-Knowledge Encryption Model

### How the 24-Word Recovery Phrase Protects Your Data

All Companion Sync encryption and decryption happen exclusively inside your local LingerX client (`apps/teamhub/internal/companioncrypto` and `apps/teamhub/internal/companionclient`) before any byte leaves your device:

1. **24-Word BIP-39 Recovery Phrase (256-bit entropy)**:
   - Generated locally from 32 bytes (256 bits) of OS CSPRNG entropy plus an 8-bit SHA-256 checksum, normalized with Unicode NFKD.
   - Displayed **once** during vault initialization in `Settings › Companion`. On LingerX Desktop, you can also export a `0600`-permission offline Recovery Kit (`companion-recovery.txt`) via the Desktop IPC bridge.
   - The phrase is never sent to Companion Cloud and cannot be reset by any server operator.
2. **Layer 1 — Key Wrapping (`Argon2id` + `XChaCha20-Poly1305`)**:
   - LingerX generates a random 32-byte `salt` and a random 32-byte **Vault Master Key (VMK)**.
   - The wrapping key is derived locally using `Argon2id(normalized_mnemonic, salt, t=3, m=64 MiB, p=4)`.
   - The VMK is sealed under the wrapping key with `XChaCha20-Poly1305` (version byte `0x01`, random 192-bit nonce, mandatory vault-scoped AAD) to produce `wrapped_master_key`.
   - Only `(salt, wrapped_master_key, verify_tag)` is uploaded to `PUT /v1/sync/vaults/{vault_id}/header`.
3. **Layer 2 — Domain-Separated Subkeys (`HKDF-SHA256`)**:
   - Using HKDF-SHA256 with salt `lingerx-companion/v1/hkdf-salt`, LingerX expands the VMK into five independent 256-bit subkeys:
     - `K_blob_enc` (`lingerx-companion/v1/K_blob_enc`): Encrypts zstd-compressed 256 KiB content chunks with `XChaCha20-Poly1305` + AAD.
     - `K_chunk_mac` (`lingerx-companion/v1/K_chunk_mac`): Computes vault-scoped convergent identifiers `ChunkID = HMAC-SHA256(K_chunk_mac, plaintext_chunk)`, enabling per-vault deduplication without exposing cross-tenant plaintext hashes.
     - `K_meta_enc` (`lingerx-companion/v1/K_meta_enc`): Encrypts commit manifests (`CommitPayload`: relative paths, chunk IDs, vector clock, timestamps).
     - `K_sync_verify` (`lingerx-companion/v1/K_sync_verify`): Produces `VerifyTag = HMAC-SHA256(K_sync_verify, "lingerx-companion/v1/vault-verify:" || vault_id)` so a new device validates the 24-word phrase locally before downloading or uploading data.
     - `K_relay_backup` (`lingerx-companion/v1/K_relay_backup`): Domain-separated key reserved for encrypted relay metadata backup.
4. **Local Key Protection & OS Keychain**:
   - LingerX Desktop caches the VMK encrypted with Electron `safeStorage` (macOS Keychain, Windows DPAPI, or Linux `libsecret`/`kwallet`) in a `0700` directory with `0600` files, and refuses to write keys if the OS falls back to `basic_text`.
   - TeamHub seals active session tokens and vault keys in its local `secretbox` and zeroizes derived key material (`KeySet.Zeroize()`) when a sync pass completes.

### Why the Server Cannot See Plaintext

| Artifact                    | Visible to Companion Cloud                                                                                                       | Hidden on Client Only                                                                              |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Vault key material**      | `vault_id`, random 32-byte `salt`, AEAD `wrapped_master_key`, HMAC `verify_tag`                                                  | 24-word BIP-39 phrase, Argon2id wrapping key, 32-byte VMK, all 5 HKDF subkeys                      |
| **Synced notes & wiki**     | Vault-scoped HMAC `blob_id`, AEAD ciphertext chunks, encrypted `ciphertext_commit`, aggregate file count & byte count            | File names, directory paths, Markdown/JSON contents, plaintext SHA-256 hashes                      |
| **Remote Relay sessions**   | Host ID (truncated hash of host X25519 pubkey), ephemeral WebSocket timing, opaque `Noise_XK` binary packets (`<= 70,000` bytes) | Room messages, approvals, API paths, HTTP headers, SSE events, `Noise_XK` session keys             |
| **Public Gardens (opt-in)** | Intentionally public static HTML/CSS/JSON bundle after local allowlist filtering and secret scanning                             | Private collections, unapproved pages, and any file blocked by `ScanSecretsForGarden` (HTTP `422`) |

### Lossless Conflicts, Pre-Upload Secret Blocking & Air-Gapped 0 B Guarantee

- **Lossless conflict preservation**: Commits use optimistic CAS concurrency (`(vault_id, server_seq)`). If two devices edit the same file concurrently, Companion Cloud returns `409 COMMIT_CONFLICT` with the remote head and delta commits. LingerX preserves both versions without silent overwrite, writing `<stem>.conflict-<device>-<ts>.md` and surfacing a side-by-side / inline diff dialog in `Settings › Companion`.
- **Mandatory secret scanning (`HTTP 422`)**: Before uploading synced content or publishing a Public Garden, TeamHub scans every page for credentials (API keys, private keys, bearer/JWT tokens, cookies, URL credentials). Detections abort the upload with `422 COMPANION_SECRET_SCAN_BLOCKED` or `422 GARDEN_SECRET_SCAN_BLOCKED` and display masked findings.
- **Air-Gapped Mode (`0 B` egress)**: Turning on the Air-Gapped switch in `Settings › Companion` (or setting `TEAMHUB_COMPANION_AIR_GAPPED=true` in TeamHub's environment) hard-blocks all Companion Sync, Blind Relay, and Public Garden transports via `airgap.WrapTransport` + `networkactivity.GuardedServerTransport` with zero outbound bytes.
- **Offline Ed25519 Entitlements (`LGRENT1`)**: Tokens use the format `LGRENT1.<base64url_no_pad(canonical_json)>.<base64url_no_pad(ed25519_sig)>`, verified completely offline against built-in official keys or your pinned self-hosted Ed25519 public key, with a 14-day grace period (`grace_until`) after `exp`. In `--mode self-hosted`, Companion Cloud automatically issues unlimited `self_hosted` entitlements.

---

## 3. Single-Binary SQLite Self-Hosting (NAS, VPS, Mac mini, Raspberry Pi)

In `--mode self-hosted`, `companion-cloud` runs as a single static binary backed by pure-Go SQLite (`modernc.org/sqlite`, requiring **no CGo** and **no external database**) plus local disk blob storage.

### 3.1 Build the Static Binary

Build directly on the target host or cross-compile from any workstation with Go 1.26+:

```bash
cd services/companion-cloud

# Native build (Mac mini, Linux VPS, or local workstation)
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/companion-cloud ./cmd/companion-cloud

# Cross-compile for Linux x86_64 (VPS / x86 NAS)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" \
  -o bin/companion-cloud-linux-amd64 ./cmd/companion-cloud

# Cross-compile for Linux ARM64 (Raspberry Pi 4/5 / ARM NAS / Oracle & AWS Graviton VPS)
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" \
  -o bin/companion-cloud-linux-arm64 ./cmd/companion-cloud

# Cross-compile for macOS Apple Silicon (Mac mini M1-M4)
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags="-s -w" \
  -o bin/companion-cloud-darwin-arm64 ./cmd/companion-cloud
```

### 3.2 One-Command Launch

For a quick local or LAN test (creates `./data/companion.db`, `./data/blobs/`, and `0600` Ed25519 keys under `./data/keys/` automatically):

```bash
./bin/companion-cloud serve \
  --mode self-hosted \
  --listen :8080 \
  --data-dir ./data
```

Behind an HTTPS reverse proxy (recommended for public VPS, NAS, or Mac mini deployments):

```bash
./bin/companion-cloud serve \
  --mode self-hosted \
  --listen 127.0.0.1:8080 \
  --data-dir /var/lib/companion-cloud \
  --public-url https://companion.example.com \
  --relay-public-url wss://companion.example.com \
  --trust-proxy-headers
```

On first start, `companion-cloud` logs structured JSON containing your active entitlement `kid` and Relay static Ed25519 public key:

```json
{
  "level": "INFO",
  "msg": "companion_cloud.listening",
  "addr": "127.0.0.1:8080",
  "mode": "self-hosted",
  "driver": "sqlite",
  "entitlement_kid": "kid_...",
  "relay_static_public_key": "..."
}
```

You can also pre-generate keys explicitly before starting the server:

```bash
# Print both entitlement and relay Ed25519 key pairs as JSON
./bin/companion-cloud keygen --purpose all

# Or write 0600 key files directly to your data directory
mkdir -p /var/lib/companion-cloud/keys
./bin/companion-cloud keygen --purpose entitlement --kid selfhost-2026-v1 \
  --out /var/lib/companion-cloud/keys/entitlement-keys.json
./bin/companion-cloud keygen --purpose relay \
  --out /var/lib/companion-cloud/keys/relay-identity.key
```

Verify health and public key discovery immediately:

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS http://127.0.0.1:8080/v1/entitlements/keys
curl -fsS http://127.0.0.1:8080/v1/relay/info
```

### 3.3 Linux `systemd` Service (VPS / NAS / Raspberry Pi)

1. Install the binary and create a dedicated unprivileged user:

```bash
sudo install -m 0755 bin/companion-cloud /usr/local/bin/companion-cloud
sudo useradd --system --home-dir /var/lib/companion-cloud --shell /usr/sbin/nologin companion
sudo install -d -o companion -g companion -m 0750 /var/lib/companion-cloud
```

2. Create `/etc/companion-cloud/env` (mode `0640`, owned by `root:companion`):

```bash
COMPANION_MODE=self-hosted
COMPANION_LISTEN_ADDR=127.0.0.1:8080
COMPANION_DATA_DIR=/var/lib/companion-cloud
COMPANION_PUBLIC_URL=https://companion.example.com
COMPANION_RELAY_PUBLIC_URL=wss://companion.example.com
COMPANION_RELAY_PUBLIC_HOST=companion.example.com
COMPANION_TRUST_PROXY_HEADERS=true
# Optional: advertise SHA-256 SPKI pins of your TLS proxy certificate + backup CA/leaf
# COMPANION_RELAY_SPKI_PINS=sha256/<primary-pin>,sha256/<backup-pin>
# Optional: require X-Companion-Entitlement on relay sockets
# COMPANION_RELAY_REQUIRE_ENTITLEMENT=true
```

3. Create `/etc/systemd/system/companion-cloud.service`:

```ini
[Unit]
Description=LingerX Companion Cloud (Zero-Knowledge Sync, Blind Relay & Public Garden)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=companion
Group=companion
EnvironmentFile=/etc/companion-cloud/env
WorkingDirectory=/var/lib/companion-cloud
ExecStart=/usr/local/bin/companion-cloud serve
Restart=on-failure
RestartSec=3s
LimitNOFILE=65536

# Security hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/companion-cloud
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
```

4. Enable and start the unit:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now companion-cloud.service
sudo systemctl status companion-cloud.service
sudo journalctl -u companion-cloud.service -n 50 --no-pager
```

### 3.4 macOS `launchd` Agent (Mac mini Always-On Host)

1. Install the binary and prepare the data and log directories:

```bash
sudo install -m 0755 bin/companion-cloud /usr/local/bin/companion-cloud
mkdir -p "$HOME/Library/Application Support/LingerXCompanion" "$HOME/Library/Logs/LingerXCompanion"
chmod 700 "$HOME/Library/Application Support/LingerXCompanion"
```

2. Create `~/Library/LaunchAgents/io.lingerx.companion-cloud.plist` (replace `/Users/youruser` and `companion.example.com`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.lingerx.companion-cloud</string>

  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/companion-cloud</string>
    <string>serve</string>
    <string>--mode</string>
    <string>self-hosted</string>
    <string>--listen</string>
    <string>127.0.0.1:8080</string>
    <string>--data-dir</string>
    <string>/Users/youruser/Library/Application Support/LingerXCompanion</string>
    <string>--public-url</string>
    <string>https://companion.example.com</string>
    <string>--relay-public-url</string>
    <string>wss://companion.example.com</string>
    <string>--trust-proxy-headers</string>
  </array>

  <key>EnvironmentVariables</key>
  <dict>
    <key>COMPANION_RELAY_PUBLIC_HOST</key>
    <string>companion.example.com</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>

  <key>StandardOutPath</key>
  <string>/Users/youruser/Library/Logs/LingerXCompanion/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/youruser/Library/Logs/LingerXCompanion/stderr.log</string>
</dict>
</plist>
```

3. Load and verify the LaunchAgent:

```bash
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/io.lingerx.companion-cloud.plist"
launchctl kickstart -k "gui/$(id -u)/io.lingerx.companion-cloud"
curl -fsS http://127.0.0.1:8080/healthz
```

To back up a single-binary SQLite node safely, stop the service (or run SQLite `.backup`) and archive both `<data-dir>/companion.db`, `<data-dir>/blobs/`, and `<data-dir>/keys/`. Remember that backed-up sync blobs are already E2EE ciphertext; protect `<data-dir>/keys/` with `0600` permissions so your Ed25519 entitlement and relay identities stay intact across restores.

---

## 4. Production Docker Compose (PostgreSQL, S3/R2, Caddy TLS & Public Garden DNS)

### 4.1 Single-Container SQLite Quick Start

If you want Docker without PostgreSQL or S3, run the bundled manifest [`services/companion-cloud/docker-compose.selfhost.yml`](../services/companion-cloud/docker-compose.selfhost.yml):

```bash
COMPANION_PUBLIC_URL=https://companion.example.com \
COMPANION_RELAY_PUBLIC_URL=wss://companion.example.com \
COMPANION_TRUST_PROXY_HEADERS=true \
docker compose -f services/companion-cloud/docker-compose.selfhost.yml up -d --build
```

### 4.2 Production Stack: PostgreSQL 17 + S3/R2/MinIO + Caddy Automatic TLS

For multi-device production hosting, high durability, and automatic Let's Encrypt TLS (including custom Public Garden domains), deploy PostgreSQL + S3-compatible object storage (AWS S3, Cloudflare R2, or self-hosted MinIO) behind Caddy.

> **Mode choice**: Set `COMPANION_MODE=self-hosted` even with PostgreSQL and S3 if this deployment is for yourself or your household and you want unlimited `self_hosted` entitlements automatically. Set `COMPANION_MODE=cloud` only if you want quota enforcement (`free`, `companion_sync`, `companion_pro`) and redemption codes (`companion-cloud redeem-create`) or external billing webhooks.

1. Create a deployment directory (for example `/opt/companion-cloud`) with `.env`:

```bash
# Domains
COMPANION_DOMAIN=companion.example.com
GARDEN_CUSTOM_DOMAIN=notes.example.com
ACME_EMAIL=admin@example.com

# Mode: self-hosted (unlimited entitlements) or cloud (plan quotas)
COMPANION_MODE=self-hosted

# PostgreSQL
POSTGRES_DB=companion_cloud
POSTGRES_USER=companion
POSTGRES_PASSWORD=replace-with-strong-random-password

# S3 / Cloudflare R2 / MinIO object storage (SigV4)
COMPANION_BLOB_BACKEND=s3
COMPANION_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
COMPANION_S3_REGION=auto
COMPANION_S3_BUCKET=lingerx-companion-blobs
COMPANION_S3_PREFIX=prod
COMPANION_S3_ACCESS_KEY_ID=replace-with-access-key-id
COMPANION_S3_SECRET_ACCESS_KEY=replace-with-secret-access-key
COMPANION_S3_FORCE_PATH_STYLE=true

# Optional: pinned Ed25519 keys from `companion-cloud keygen --purpose all`
# Leave blank to auto-generate and persist in /var/lib/companion-cloud/keys
# COMPANION_SIGNING_KEYS=selfhost-2026-v1:<base64url-64byte-ed25519-privkey>
# COMPANION_RELAY_IDENTITY_KEY=<base64url-32byte-ed25519-seed>

# Optional: TLS SPKI SHA-256 pins advertised by GET /v1/relay/info
# COMPANION_RELAY_SPKI_PINS=sha256/<primary-pin>,sha256/<backup-pin>
```

2. Create `docker-compose.prod.yml` (adjust the build context path to `services/companion-cloud` in your checkout):

```yaml
services:
  postgres:
    image: postgres:17-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: "${POSTGRES_DB:-companion_cloud}"
      POSTGRES_USER: "${POSTGRES_USER:-companion}"
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"
    volumes:
      - companion_pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]
      interval: 10s
      timeout: 5s
      retries: 10
    networks:
      - companion_internal

  companion-cloud:
    build:
      context: ./services/companion-cloud
      dockerfile: Dockerfile
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      COMPANION_MODE: "${COMPANION_MODE:-self-hosted}"
      COMPANION_LISTEN_ADDR: ":8080"
      COMPANION_DATA_DIR: /var/lib/companion-cloud
      COMPANION_DATABASE_URL: "postgres://${POSTGRES_USER:-companion}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-companion_cloud}?sslmode=disable"
      COMPANION_BLOB_BACKEND: "${COMPANION_BLOB_BACKEND:-s3}"
      COMPANION_S3_ENDPOINT: "${COMPANION_S3_ENDPOINT:-}"
      COMPANION_S3_REGION: "${COMPANION_S3_REGION:-auto}"
      COMPANION_S3_BUCKET: "${COMPANION_S3_BUCKET:-}"
      COMPANION_S3_PREFIX: "${COMPANION_S3_PREFIX:-}"
      COMPANION_S3_ACCESS_KEY_ID: "${COMPANION_S3_ACCESS_KEY_ID:-}"
      COMPANION_S3_SECRET_ACCESS_KEY: "${COMPANION_S3_SECRET_ACCESS_KEY:-}"
      COMPANION_S3_FORCE_PATH_STYLE: "${COMPANION_S3_FORCE_PATH_STYLE:-true}"
      COMPANION_PUBLIC_URL: "https://${COMPANION_DOMAIN:?COMPANION_DOMAIN is required}"
      COMPANION_RELAY_PUBLIC_URL: "wss://${COMPANION_DOMAIN}"
      COMPANION_RELAY_PUBLIC_HOST: "${COMPANION_DOMAIN}"
      COMPANION_GARDEN_BASE_DOMAIN: "${COMPANION_DOMAIN}"
      COMPANION_TRUST_PROXY_HEADERS: "true"
      COMPANION_RELAY_REQUIRE_ENTITLEMENT: "${COMPANION_RELAY_REQUIRE_ENTITLEMENT:-false}"
      COMPANION_RELAY_SPKI_PINS: "${COMPANION_RELAY_SPKI_PINS:-}"
      COMPANION_SIGNING_KEYS: "${COMPANION_SIGNING_KEYS:-}"
      COMPANION_RELAY_IDENTITY_KEY: "${COMPANION_RELAY_IDENTITY_KEY:-}"
    volumes:
      - companion_state:/var/lib/companion-cloud
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8080/healthz"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
    networks:
      - companion_internal

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    depends_on:
      companion-cloud:
        condition: service_healthy
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    environment:
      COMPANION_DOMAIN: "${COMPANION_DOMAIN}"
      GARDEN_CUSTOM_DOMAIN: "${GARDEN_CUSTOM_DOMAIN:-}"
      ACME_EMAIL: "${ACME_EMAIL:-}"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    networks:
      - companion_internal

volumes:
  companion_pgdata:
  companion_state:
  caddy_data:
  caddy_config:

networks:
  companion_internal:
    driver: bridge
```

3. Create `Caddyfile` alongside `docker-compose.prod.yml`:

```caddyfile
{
	email {$ACME_EMAIL}
}

# Primary Companion API, E2EE Sync Store, Blind Noise_XK Relay, and /g/{slug} Gardens
{$COMPANION_DOMAIN} {
	encode zstd gzip

	# Preserve Host and X-Forwarded-Proto so companion-cloud computes the exact
	# canonical host endpoint for Ed25519 linger-relay-challenge/1 signatures.
	reverse_proxy companion-cloud:8080 {
		header_up Host {host}
		header_up X-Forwarded-Proto {scheme}
		flush_interval -1
	}
}

# Custom Public Garden domain (add one block per verified custom domain)
# Host header is passed directly to gardenhost.WrapCustomDomain.
{$GARDEN_CUSTOM_DOMAIN} {
	encode zstd gzip
	reverse_proxy companion-cloud:8080 {
		header_up Host {host}
		header_up X-Forwarded-Proto {scheme}
	}
}
```

> **WebSocket & proxy note**: Caddy automatically upgrades HTTP/1.1 WebSockets for `/v1/host`, `/v1/host/data/{conn}`, and `/v1/connect/{host_id}`. Keeping `COMPANION_TRUST_PROXY_HEADERS=true` and `COMPANION_RELAY_PUBLIC_HOST=companion.example.com` ensures `CanonicalHostEndpoint` strips `:443` and signs `companion.example.com/v1/host` consistently.

4. Launch and verify the stack:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps
curl -fsS "https://${COMPANION_DOMAIN}/healthz"
curl -fsS "https://${COMPANION_DOMAIN}/v1/relay/info"
```

### 4.3 Custom Public Garden Domain & DNS TXT Verification

Every Public Garden is served immediately at `https://companion.example.com/g/<slug>/` with strict security headers (`Content-Security-Policy: default-src 'none'; script-src 'none'; ...`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`). To bind a custom domain such as `notes.example.com`:

1. **Publish the Garden**:
   - In LingerX, open your Personal Wiki's **Public Garden** dialog (or `Settings › Companion › Public Garden`) and click **Publish to Companion**.
   - TeamHub applies the fail-closed publish allowlist, runs `ScanSecretsForGarden` (blocking with `HTTP 422` if any credential matches), strips raw HTML/scripts, and uploads the static bundle.
2. **Bind the custom domain**:
   - Switch to **Expert Mode** and open `Settings › Companion › Public Garden`.
   - Enter `notes.example.com` in the garden's **Custom domain** input and click **Bind domain** (or call `POST /v1/gardens/{slug}/custom-domain`).
   - Companion Cloud returns the DNS TXT host and token:
     - **TXT Host**: `_linger-garden.notes.example.com`
     - **TXT Value**: `linger-garden-verify=<random-hex-token>`
3. **Create DNS records at your DNS provider**:

| Record Type             | Host / Name                        | Value / Target                         | Purpose                                                                                |
| ----------------------- | ---------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------- |
| `TXT`                   | `_linger-garden.notes.example.com` | `linger-garden-verify=<token>`         | Ownership proof (`companion-cloud` also checks apex `notes.example.com` as a fallback) |
| `CNAME` (or `A`/`AAAA`) | `notes.example.com`                | `companion.example.com` (or server IP) | Routes HTTPS traffic to your Caddy + `companion-cloud` host                            |

4. **Verify DNS propagation and activate**:

```bash
dig TXT _linger-garden.notes.example.com +short
# Expected: "linger-garden-verify=<token>"
```

Then click **Verify DNS** in `Settings › Companion › Public Garden` (or call `POST /v1/gardens/{slug}/custom-domain/verify`). Once verified, `gardenhost.WrapCustomDomain` matches incoming `Host: notes.example.com` requests and serves your active release directly from `/`. Clicking **Unpublish** (`DELETE /v1/gardens/{slug}`) immediately returns `404` on both `/g/<slug>/*` and `notes.example.com`.

---

## 5. Connecting LingerX & Cryptographic Key / SPKI Pinning

### 5.1 Switch `Settings › Companion` to Your Self-Hosted Endpoint

By default, LingerX runs in **Local Only** mode (`local_only`) with no cloud endpoint configured.

1. Open **Settings › Companion** (`/t/<tenantId>/settings/companion`).
   - If your workspace is in **Simple Mode**, switch to **Expert Mode** so the **Endpoint & Self-Hosted Server**, **Entitlement Inspector**, **Sync Conflicts**, **Cloud Time Machine**, and **Custom Domain DNS** controls are visible.
2. Confirm the **Air-Gapped Mode** protection bar at the top of `Settings › Companion` is **Off** (when On, LingerX enforces 0 B outbound egress and disables Sync, Relay, and hosted Garden publish).
3. Scroll to **Plan & Server › Companion Server Endpoint**:
   - Set **Mode** to **Self-hosted** (`self_hosted`).
   - Enter **Companion Endpoint URL**: `https://companion.example.com`.
   - Optionally set **Device Name** (for example `Studio Mac mini`).
   - Enter your **Custom Ed25519 Public Key Pin** (see Section 5.2 below).
   - Click **Save Endpoint Settings**.
4. Scroll to **E2EE Cross-Device Sync**:
   - Register or sign in to your self-hosted Companion account (`POST /v1/auth/register` or `/v1/auth/login`).
   - Click **Initialize Vault** to generate your 24-word BIP-39 recovery phrase on the first device (or **Unlock Vault** to enter your existing 24 words on additional devices).
   - Save your Recovery Kit offline (`Save Recovery Kit` on Desktop writes `0600` `companion-recovery.txt`), then enable **E2EE Sync** and click **Sync Now**.

> **Operator / environment-level configuration**: For headless TeamHub or Docker Compose Linger servers, you can pre-configure defaults in `.env` using `TEAMHUB_COMPANION_ENDPOINT=https://companion.example.com` and `TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY=<kid>:<base64url_pubkey>`. To enforce hard zero-egress air-gapping across the entire process (locking the UI switch), set `TEAMHUB_COMPANION_AIR_GAPPED=true`.

### 5.2 Pinning the Ed25519 Entitlement Public Key

LingerX verifies `LGRENT1` entitlement tokens offline using Ed25519. For a self-hosted server, pin your server's own Ed25519 signing public key so LingerX rejects forged or mismatched tokens:

1. Fetch your server's published public key ring:

```bash
curl -fsS https://companion.example.com/v1/entitlements/keys
```

Example response:

```json
{
  "active_kid": "selfhost-2026-v1",
  "keys": [
    {
      "kid": "selfhost-2026-v1",
      "public_key": "Base64UrlEncoded32ByteEd25519PublicKey"
    }
  ]
}
```

2. Format the pin as `<kid>:<public_key>` (for example `selfhost-2026-v1:Base64UrlEncoded32ByteEd25519PublicKey`) — or a bare 32-byte base64/base64url public key as a fallback key.
3. Paste it into **Settings › Companion › Plan & Server › Custom Ed25519 Public Key Pin** and click **Save Endpoint Settings**, or export `TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY` in TeamHub's environment.
4. Click **Refresh Entitlement** under **Offline Entitlement Inspector** and confirm the status pill reads **Self-hosted**, matching your `kid`.

### Switching paired phones to a self-hosted Companion Relay

There is no bundled LingerX production origin. All hostnames in the examples are placeholders. Use only a deployment you control. The hosted service is `services/companion-cloud`. The old `apps/relay/deploy` provisioning scripts are unrelated to this deployment.

1. Follow section 3.2 with a persistent data directory and an approved TLS hostname. Set `COMPANION_PUBLIC_URL` to its HTTPS origin and `COMPANION_RELAY_PUBLIC_URL` to the same origin with the `wss` scheme. Preserve the external Host header and WebSocket upgrades for `/v1/host`, `/v1/host/data/{conn}` and `/v1/connect/{host_id}`. Serve `/readyz` and `/v1/relay/info` over HTTPS. Back up the identity key with the database. Never publish private keys.
2. In TeamHub, set the **Companion** self-hosted endpoint in Settings. `TEAMHUB_COMPANION_ENDPOINT` provides the initial default for a new account. Change existing accounts through Settings. Sign in to this deployment for owner-scoped revocation. A change of endpoint invalidates the old session and discovery data. Discovery is public. Only the same HTTPS/WSS origin receives the session on the host control socket. A separate WSS origin receives no bearer and must support host proof without a session. This procedure targets self-hosted mode. Clients do not supply the optional `X-Companion-Entitlement` header.
3. Enable Companion Relay, select **Refresh Relay Info**, and verify the identity as described below. Enable the deployment Relay switch in **Settings › Phones**. It works with an empty custom list or all custom nodes disabled. **On** indicates permission to connect. Check the Companion routing section for connection status. Keep `TEAMHUB_MOBILE_RELAY_URL` unset unless using an explicit custom node. Setting it to `off` disables all links. A public development seed also disables them. No migration or re-pairing is required. Reconnect upgraded phones via LAN or Tailscale once to receive the new routes. A disabled custom node stays off, including when advertised by Companion.
4. On an approved Ubuntu monitoring host with Bash, curl 7.75 or later, getent, Python 3 and jq, run `apps/relay/deploy/healthcheck.sh` with the public WSS origin above. Optional `COMPANION_RELAY_CA_CERT` and `COMPANION_RELAY_SPKI_PINS` configure curl verification. The script rejects the entire DNS answer if any address is unsafe. It gives curl all validated addresses for connection failover. Only two verified HTTPS 200 responses with matching identity and advertised origin signal readiness. An unset URL skips all probes. Configure scheduled monitoring only after its workflow checks the explicit recovery output. Readiness does not prove a WebSocket splice.
5. Before rollout, verify an encrypted request from a paired phone on a different network, then check LAN failback and Air-Gapped mode. Configure push delivery separately. A Relay advertisement grants no permission to forward push tokens.

For rollback, turn off the Relay switch, remove the monitoring URL and reconnect phones locally. Restore a previously verified self-hosted endpoint through Settings, sign in again and refresh the identity before enabling links. Legacy built-in rows remain inert. Untagged old phone caches cannot distinguish a hand-entered copy of a retired address from the former default. These cache entries are excluded from retries and native edit forms. TeamHub rejects new nodes at retired addresses on both clean and upgraded installations. Existing explicit custom rows, phone keys and route preferences are preserved. Clearing a manual phone override restores the discovered list.

### 5.3 Verifying the Relay Ed25519 Identity & Configuring TLS SPKI Pins

Your Companion server exposes its Relay cryptographic identity at `GET /v1/relay/info`:

```bash
curl -fsS https://companion.example.com/v1/relay/info
```

```json
{
  "relay_url": "wss://companion.example.com",
  "static_public_key": "<base64url-32-byte-ed25519-pubkey>",
  "spki_pins": [
    "sha256/<primary-leaf-or-intermediate-spki-pin>",
    "sha256/<backup-pin>"
  ]
}
```

- **Relay static Ed25519 public key**:
  - Persisted at `<data-dir>/keys/relay-identity.key` (or supplied via `COMPANION_RELAY_IDENTITY_KEY`).
  - Signs every host registration challenge (`linger-relay-challenge/1`) bound to `<canonical_host>/v1/host`.
  - In **Settings › Companion › Remote Access & Relay**, click **Refresh Relay Info** (Simple or Expert mode) and compare the displayed `Ed25519 Pin` digest against `static_public_key` from `/v1/relay/info` or your server startup log.
- **Computing TLS SPKI SHA-256 pins**:
  - Extract the SubjectPublicKeyInfo (SPKI) SHA-256 digest from your TLS certificate or live endpoint:

```bash
# From a local PEM certificate
openssl x509 -in cert.pem -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl enc -base64

# Or directly from your live HTTPS endpoint
openssl s_client -servername companion.example.com -connect companion.example.com:443 </dev/null 2>/dev/null \
  | openssl x509 -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl enc -base64
```

- Prefix each base64 digest with `sha256/` and set `COMPANION_RELAY_SPKI_PINS="sha256/<primary>,sha256/<backup>"` on `companion-cloud`.
- **Rotation best practice**: Always advertise **at least two pins** (for example, your current intermediate/leaf SPKI pin plus a backup pin) when using automated ACME/Let's Encrypt renewals, otherwise certificate rotation will invalidate clients pinned strictly to a single leaf key. After updating `COMPANION_RELAY_SPKI_PINS`, click **Refresh Relay Info** in `Settings › Companion` so Desktop and newly generated pairing QR codes pick up the updated pin set.

---

## 6. Mobile App & Remote Browser (`/remote`) Pairing & Troubleshooting

### 6.1 Transparent Three-Tier Routing

LingerX Mobile App and Remote Browser (`/remote`) always prefer the most direct, private path and display the active transport badge clearly:

1. **Tier 1 — LAN Direct**: Local network addresses (`192.168.x.x`, `10.x.x.x`, `.local`), zero internet traversal.
2. **Tier 2 — Tailscale Direct**: Peer-to-peer WireGuard addresses (`100.64.0.0/10` or `*.ts.net`), zero relay traversal.
3. **Tier 3 — Blind E2EE Relay (`Noise_XK`)**: End-to-end encrypted WebSocket tunnel via `wss://companion.example.com/v1/connect/<host_id>` when off-LAN and off-Tailscale.

You can audit every outbound Companion connection live in **Settings › System › Network Activity** (`sync`, `relay`, and `garden` source labels), and confirm **0 B** when Air-Gapped Mode is enabled.

### 6.2 Pairing LingerX Mobile App or Remote Browser (`/remote`)

1. On your host Desktop, open **Settings › Companion › Remote Access & Relay** (ensure **Blind E2EE Relay** is enabled if connecting over the internet).
2. Click **Pair Device (QR)** to generate a short-lived pairing QR code and `lingerx://pair?d=<base64url_json>` URI (the legacy `linger://pair?d=...` scheme is also accepted).
3. Connect from either client:
   - **Mobile App (Android)**: Scan the QR code from the Connect screen. The app tries LAN -> Tailscale -> E2EE Relay automatically and displays the active route badge.
   - **Remote Browser (`/remote`)**: Open `https://<your-web-origin>/remote` in any modern desktop or mobile browser, paste the `lingerx://pair?d=...` URI, choose a device name and route preference (`Auto`, `Relay only`, or `LAN only`), and click **Connect**.
4. **Verify the 6-digit Confirmation Code**:
   - Both `/remote` (or Mobile App) and Desktop (`Settings › Companion › Paired Devices`) display a 6-digit confirmation code bound to the `Noise_XK` handshake hash.
   - Confirm both codes match exactly, then click **Approve** on Desktop.
   - Once approved, `/remote` shows the **E2EE Locked** badge, active route badge (`LAN` / `Tailscale` / `E2EE Relay`), your Rooms, and your **Needs You** approval inbox.
5. **Instant revocation**: Clicking **Revoke** on a paired device (or calling `POST /v1/relay/hosts/{host_id}/revoke`) immediately disconnects every active relay splice.

### 6.3 Troubleshooting Guide

| Symptom / Error Code                                                    | Root Cause                                                                                                                                                                                | Resolution                                                                                                                                                                |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST_OFFLINE` (`4404`) on `/remote` or Mobile                          | Host Desktop is asleep, Air-Gapped, or not registered on `WS /v1/host`.                                                                                                                   | Confirm Desktop is running, Air-Gapped Mode is Off, **Blind E2EE Relay** is enabled in `Settings › Companion`, and `GET /v1/relay/info` succeeds.                         |
| `HOST_SILENT` (`4408`)                                                  | Host connected to Relay control socket, but failed to open a data splice in time (proxy buffering or idle timeout).                                                                       | Check reverse proxy WebSocket timeouts and `flush_interval -1` in Caddy; verify host outbound TCP/443 stability.                                                          |
| Host fails to register on Relay behind Caddy/Nginx                      | `linger-relay-challenge/1` Ed25519 signature binds `CanonicalHostEndpoint` (`<host>/v1/host`); missing `X-Forwarded-Proto: https` or host mismatch causes signature verification failure. | Set `COMPANION_TRUST_PROXY_HEADERS=true` and `COMPANION_RELAY_PUBLIC_HOST=companion.example.com`, and forward `Host` + `X-Forwarded-Proto` in your proxy.                 |
| Browser `/remote` cannot connect to `ws://`                             | Modern browsers block insecure `ws://` WebSockets from an `https://` page (mixed content).                                                                                                | Serve `companion-cloud` behind TLS (Caddy) and advertise `COMPANION_RELAY_PUBLIC_URL=wss://companion.example.com`.                                                        |
| `PAIRING_EXPIRED` or `INVITE_INVALID`                                   | Pairing QR/URI expired or was already consumed.                                                                                                                                           | Generate a fresh QR / `lingerx://pair?d=...` URI in Desktop **Settings › Companion › Pair Device (QR)**.                                                                  |
| `PHONE_REMOVED`                                                         | Device was revoked on Desktop or host identity was reset.                                                                                                                                 | Re-pair the device from Desktop; revocation intentionally invalidates old client keys.                                                                                    |
| `RATE_LIMITED` (`4429`) or `TOO_LARGE` (`4413`)                         | Rapid reconnect loop or frame exceeding the `70,000`-byte binary relay limit.                                                                                                             | Wait a few seconds before reconnecting; ensure no intermediate proxy re-chunks WebSocket binary frames above 70 KiB.                                                      |
| SPKI pin verification failure after TLS renewal                         | Reverse proxy renewed its certificate with a new keypair not listed in `COMPANION_RELAY_SPKI_PINS`.                                                                                       | Compute the new pin + backup intermediate pin, update `COMPANION_RELAY_SPKI_PINS`, restart `companion-cloud`, and click **Refresh Relay Info** in LingerX.                |
| `UNKNOWN_ENTITLEMENT_KEY` or `INVALID_ENTITLEMENT_SIGNATURE`            | LingerX does not trust the `kid` that signed the `LGRENT1` token.                                                                                                                         | Fetch `GET /v1/entitlements/keys`, pin `<kid>:<public_key>` in `Settings › Companion` (or `TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY`), and click **Refresh Entitlement**. |
| `422 COMPANION_SECRET_SCAN_BLOCKED` or `422 GARDEN_SECRET_SCAN_BLOCKED` | Local secret scanner found a token, API key, or private key in a page queued for sync or Public Garden publish.                                                                           | Remove or redact the flagged credential in the listed file/line, then retry Sync or Publish. Never disable secret scanning for public exports.                            |
| `409 COMMIT_CONFLICT` / open sync conflict badge                        | Two devices edited the same note concurrently before syncing.                                                                                                                             | Open **Settings › Companion › Sync Conflicts**, inspect the side-by-side / inline diff, and choose **Keep Local**, **Keep Remote**, or **Edit & Save Merged**.            |
| Air-Gapped switch is disabled (`locked by env`)                         | TeamHub started with `TEAMHUB_COMPANION_AIR_GAPPED=true`.                                                                                                                                 | Remove or set `TEAMHUB_COMPANION_AIR_GAPPED=false` in TeamHub's environment and restart TeamHub if you intend to allow Companion traffic.                                 |

---

## 7. Environment Variable Reference

### Companion Cloud Server (`services/companion-cloud`)

| Variable                              | Default                                 | Description                                                                                                                 |
| ------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `COMPANION_MODE`                      | `self-hosted`                           | `self-hosted` (SQLite default, unlimited `self_hosted` entitlements) or `cloud` (requires PostgreSQL, enforces plan tiers). |
| `COMPANION_LISTEN_ADDR`               | `:8080`                                 | HTTP/WebSocket listen address (`127.0.0.1:8080` behind Caddy).                                                              |
| `COMPANION_PUBLIC_URL`                | `http://localhost:8080`                 | External HTTP(S) base URL used for Public Garden URLs and billing redirects.                                                |
| `COMPANION_DATA_DIR`                  | `./data`                                | Directory for default SQLite DB (`companion.db`), local blobs, and auto-generated `0600` keys.                              |
| `COMPANION_DATABASE_URL`              | `sqlite://<data-dir>/companion.db`      | `sqlite://...` or `postgres://...` connection string (required in `cloud` mode).                                            |
| `COMPANION_BLOB_BACKEND`              | `local`                                 | `local` (disk under `COMPANION_DATA_DIR`) or `s3` (AWS S3, Cloudflare R2, or MinIO via SigV4).                              |
| `COMPANION_S3_ENDPOINT`               | _(empty)_                               | S3/R2/MinIO endpoint URL (required when `COMPANION_BLOB_BACKEND=s3`).                                                       |
| `COMPANION_S3_REGION`                 | `auto`                                  | SigV4 signing region (`auto` for Cloudflare R2, or AWS region such as `us-east-1`).                                         |
| `COMPANION_S3_BUCKET`                 | _(empty)_                               | Target bucket name for encrypted sync blobs and Public Garden static assets.                                                |
| `COMPANION_S3_PREFIX`                 | _(empty)_                               | Optional object key prefix inside the bucket.                                                                               |
| `COMPANION_S3_ACCESS_KEY_ID`          | _(empty)_                               | S3/R2 access key ID.                                                                                                        |
| `COMPANION_S3_SECRET_ACCESS_KEY`      | _(empty)_                               | S3/R2 secret access key.                                                                                                    |
| `COMPANION_S3_FORCE_PATH_STYLE`       | `true`                                  | Use path-style S3 URLs (`endpoint/bucket/key`, recommended for R2 and MinIO).                                               |
| `COMPANION_ISSUER`                    | `companion-cloud`                       | `iss` claim embedded in signed `LGRENT1` tokens.                                                                            |
| `COMPANION_SIGNING_KEY_FILE`          | `<data-dir>/keys/entitlement-keys.json` | Path to persisted Ed25519 entitlement signing key ring (`0600`).                                                            |
| `COMPANION_SIGNING_KEYS`              | _(empty)_                               | Inline Ed25519 entitlement signing key(s) (`kid:base64url_privkey`, overrides key file).                                    |
| `COMPANION_RELAY_KEY_FILE`            | `<data-dir>/keys/relay-identity.key`    | Path to persisted Ed25519 Relay static identity seed (`0600`).                                                              |
| `COMPANION_RELAY_IDENTITY_KEY`        | _(empty)_                               | Inline Ed25519 Relay identity seed/private key (overrides key file).                                                        |
| `COMPANION_RELAY_PUBLIC_URL`          | _(derived)_                             | Advertised `ws://` or `wss://` Relay origin returned by `GET /v1/relay/info`.                                               |
| `COMPANION_RELAY_PUBLIC_HOST`         | _(request `Host`)_                      | Canonical `host[:port]` bound into `linger-relay-challenge/1` signatures.                                                   |
| `COMPANION_RELAY_SPKI_PINS`           | _(empty)_                               | Comma-separated `sha256/...` TLS SPKI pins advertised by `GET /v1/relay/info`.                                              |
| `COMPANION_RELAY_REQUIRE_ENTITLEMENT` | `false`                                 | When `true`, requires a valid `X-Companion-Entitlement` header on Relay sockets.                                            |
| `COMPANION_GARDEN_BASE_DOMAIN`        | _(empty)_                               | Base domain used when constructing Public Garden URLs.                                                                      |
| `COMPANION_TRUST_PROXY_HEADERS`       | `false`                                 | Trust `X-Forwarded-Proto` from Caddy/Nginx when determining TLS scheme.                                                     |
| `COMPANION_MAX_BLOB_BYTES`            | `67108864` (64 MiB)                     | Maximum single encrypted blob upload size.                                                                                  |
| `COMPANION_MAX_GARDEN_BYTES`          | `67108864` (64 MiB)                     | Maximum Public Garden static bundle upload size.                                                                            |
| `COMPANION_GRACE_DAYS`                | `14`                                    | Offline entitlement grace window after `exp` (in days).                                                                     |
| `COMPANION_BILLING_PROVIDER`          | `self_hosted` / `redeem_code`           | Active billing adapter (`self_hosted`, `redeem_code`, `lemon_squeezy`, `paddle`, `stripe`).                                 |

### LingerX TeamHub Client (`apps/teamhub`)

| Variable                                   | Default   | Description                                                                                                                                      |
| ------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TEAMHUB_COMPANION_ENDPOINT`               | _(empty)_ | Optional default self-hosted or official Companion Cloud HTTP(S) origin (also documented in [`.env.example`](../.env.example)).                  |
| `TEAMHUB_COMPANION_AIR_GAPPED`             | `false`   | Enforces process-wide zero-egress blocking for Companion Sync, Relay, and Public Garden publishing, locking the UI Air-Gapped toggle.            |
| `TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY` | _(empty)_ | Registers a self-hosted 32-byte base64/base64url Ed25519 public key (optionally `<kid>:<key>`) trusted for offline `LGRENT1` token verification. |

## Related Documentation

- [Companion Cloud Service README](../services/companion-cloud/README.md)
- [Self-Hosting Linger (Docker Compose)](./self-hosting.md)
- [Enterprise On-Premises Operations Runbook](./enterprise-onprem-runbook.md)
- [Always-On Daemon & Headless VPS Service](./headless-service.md)
- [Mobile Companion Architecture](../mobile/README.md)
