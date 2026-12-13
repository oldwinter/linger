# LingerX Companion Cloud

Standalone, clean-room, zero-knowledge companion infrastructure service (`github.com/oldwinter/lingerx-companion-cloud`).

## Compliance Boundary

`services/companion-cloud` is an independent Go module (`go 1.26.0`) with zero imports from `github.com/simplexai-labs/linger/*` and zero Linger runtime business logic. It provides strictly four generic, zero-knowledge infrastructure primitives:

1. **Accounts, Offline Ed25519 Entitlements (`LGRENT1`), and Pluggable Billing**: Account/device session auth, offline-verifiable signed entitlement tokens with 14-day grace periods and multi-`kid` rotation, plus `self_hosted`, `redeem_code`, `lemon_squeezy`, `paddle`, and `stripe` adapters.
2. **Zero-Knowledge E2EE Sync Store**: Wrapped-key vault headers, content-addressed deduplicated encrypted blobs with storage quotas, CAS optimistic-concurrency commit log (`(vault_id, server_seq)` uniqueness + `409 COMMIT_CONFLICT` with head and delta commits), and encrypted Time Machine snapshots with retention pruning.
3. **Clean-Room Blind WebSocket Relay**: Wire-compatible with `linger-mobile/1` (`Noise_XK` hosts and mobile clients), featuring Ed25519 `linger-relay-challenge/1` signatures, X25519 `linger-relay-host/1` host proofs, pre-warmed spare data sockets, in-memory binary-only forwarding (`<= 70000` bytes), optional `X-Companion-Entitlement` admission, and instant host revocation disconnecting every active splice.
4. **Public Garden Static Hosting**: Pre-sanitized static bundle publishing, version switching, instant one-click withdrawal (`404`), DNS TXT custom-domain verification (`_linger-garden.<domain>`), Host-header routing, path-traversal defense, and strict no-script CSP headers.

An automated AST and `go.mod` compliance gate in `internal/compliance/isolation_test.go` enforces zero upstream imports and zero Linger runtime symbols on every `go test` run.

## Deployment Modes

- **Self-Hosted (`--mode self-hosted`)**: Single binary backed by pure-Go SQLite (`modernc.org/sqlite`), local disk blob storage, automatic `self_hosted` unlimited entitlements, and zero external dependencies.
- **Cloud (`--mode cloud`)**: PostgreSQL (`pgx/v5`) plus local or S3/Cloudflare R2 SigV4 object storage, enforcing plan tiers:
  - `free`: 100 MiB storage, 2 devices, 7 days history, 0 gardens
  - `companion_sync`: 10 GiB storage, 5 devices, 90 days history, 0 gardens
  - `companion_pro`: 50 GiB storage, 10 devices, 365 days history, 3 gardens, custom domains
  - `self_hosted`: unlimited storage, devices, history, gardens, and custom domains

## CLI Commands

```bash
# Run self-hosted server (SQLite + local blobs)
go run ./cmd/companion-cloud serve --mode self-hosted --listen :8080 --data-dir ./data

# Generate Ed25519 keys for entitlements and relay identity
go run ./cmd/companion-cloud keygen --purpose all

# Batch-generate redemption codes (stored as SHA-256 hashes only)
go run ./cmd/companion-cloud redeem-create \
  --database-url sqlite://./data/companion.db \
  --plan companion_pro \
  --days 365 \
  --count 10 \
  --prefix LGRX
```

### Docker Compose (Self-Hosted)

```bash
docker compose -f services/companion-cloud/docker-compose.selfhost.yml up -d --build
```

## Core Contracts

### `LGRENT1` Offline Entitlement Token

Format:

```text
LGRENT1.<base64url_no_pad(canonical_json)>.<base64url_no_pad(ed25519_sig)>
```

- Ed25519 signs the raw ASCII bytes of the middle unpadded base64url payload segment.
- Claims: `v` (`1`), `kid`, `iss`, `sub`, `plan` (`free|companion_sync|companion_pro|self_hosted`), `features` (`e2ee_sync`, `zero_config_relay`, `public_garden_host`, `custom_domain`), `quotas` (`sync_storage_bytes`, `max_devices`, `max_gardens`, `snapshot_retention_days`), `iat`, `exp`, `grace_until` (default `exp + 14d`), `jti`.

### HTTP and WebSocket API Surface

- **Health**: `GET /healthz`, `GET /readyz`
- **Auth**: `POST /v1/auth/register`, `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me`, `GET /v1/auth/devices`, `DELETE /v1/auth/devices/{device_id}`
- **Entitlements**: `GET /v1/entitlements/current`, `POST /v1/entitlements/verify`, `GET /v1/entitlements/keys`
- **Billing**: `POST /v1/billing/checkout`, `POST /v1/billing/redeem`, `GET /v1/billing/subscription`, `POST /v1/billing/webhooks/{provider}` (`lemon_squeezy`, `paddle`, `stripe`)
- **E2EE Sync Store**:
  - `GET /v1/sync/vaults/{vault_id}/header`, `PUT /v1/sync/vaults/{vault_id}/header`
  - `POST /v1/sync/vaults/{vault_id}/blobs/missing`
  - `PUT /v1/sync/vaults/{vault_id}/blobs/{blob_id}`, `GET /v1/sync/vaults/{vault_id}/blobs/{blob_id}`, `HEAD /v1/sync/vaults/{vault_id}/blobs/{blob_id}`
  - `POST /v1/sync/vaults/{vault_id}/commits`, `GET /v1/sync/vaults/{vault_id}/commits?after_seq=<n>`
  - `GET /v1/sync/vaults/{vault_id}/snapshots`, `POST /v1/sync/vaults/{vault_id}/snapshots`, `GET /v1/sync/vaults/{vault_id}/snapshots/{snapshot_id}`, `POST /v1/sync/vaults/{vault_id}/snapshots/prune`
- **Blind Relay**:
  - `GET /v1/relay/info` (`relay_url`, `static_public_key`, `spki_pins`)
  - `WS /v1/host`, `WS /v1/host/data/{conn}?ticket=...`, `WS /v1/connect/{host_id}`
  - `POST /v1/relay/hosts/{host_id}/revoke`
- **Public Garden**:
  - `GET /v1/gardens`, `POST /v1/gardens`
  - `PUT /v1/gardens/{slug}/publish`, `POST /v1/gardens/{slug}/switch`, `DELETE /v1/gardens/{slug}`
  - `POST /v1/gardens/{slug}/custom-domain`, `POST /v1/gardens/{slug}/custom-domain/verify`
  - `GET /g/{slug}/*` and verified custom-domain Host routing

## Verification

```bash
cd services/companion-cloud
go test -race -count=1 ./...
go vet ./...
docker compose -f docker-compose.selfhost.yml config --quiet
```
