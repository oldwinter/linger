# Linger Enterprise On-Premises IT Operations Runbook

This runbook covers sizing, identity provider (OIDC SSO) integration, shared LAN inference pool operations, air-gapped offline installation and upgrades, cryptographic compliance verification, and disaster recovery drills for Linger Enterprise self-hosted deployments.

All deployment manifests and operational scripts live under [`deploy/enterprise/`](../deploy/enterprise/docker-compose.enterprise.yml). For single-machine developer self-hosting, see [Self-hosting](self-hosting.md) and [Local Inference](local-inference.md).

## 1. Architecture & Air-Gapped Security Posture

The enterprise Docker Compose stack ([`docker-compose.enterprise.yml`](../deploy/enterprise/docker-compose.enterprise.yml)) runs on an isolated internal bridge network (`linger-internal`):

| Service           | Profile  | Role                                                                         | Default Resource Cap |
| ----------------- | -------- | ---------------------------------------------------------------------------- | -------------------- |
| `postgres`        | core     | PostgreSQL 17 + `pgvector` for control plane state, memory, and audit chains | 2 vCPU / 4 GiB RAM   |
| `teamhub-migrate` | core     | One-shot database schema migration job (`teamhub-migrate`)                   | 1 vCPU / 512 MiB RAM |
| `teamhub`         | core     | Control plane API, OIDC SSO verifier, shared inference pool router & quotas  | 2 vCPU / 2 GiB RAM   |
| `node-services`   | core     | Agent Service, Memory projection, LLM Wiki, and Document Runtime             | 2 vCPU / 4 GiB RAM   |
| `web`             | core     | Web UI static host and reverse proxy gateway (`:3000`)                       | 1 vCPU / 512 MiB RAM |
| `caddy`           | `tls`    | Internal HTTPS termination (Caddy internal CA or corporate PKI certs)        | 0.5 vCPU / 256 MiB   |
| `ollama`          | `ollama` | Optional containerized Ollama OpenAI-compatible local inference node         | 8 vCPU / 32 GiB RAM  |
| `vllm`            | `vllm`   | Optional NVIDIA GPU vLLM OpenAI-compatible inference node                    | 8 vCPU / 48 GiB RAM  |
| `livekit`         | `voice`  | Optional on-premises LiveKit SFU for LAN voice sessions                      | 1 vCPU / 512 MiB RAM |

### Hardened Defaults

- **Air-gapped by default**: `LINGER_AIRGAPPED_MODE=true`, `LINGER_DISABLE_TELEMETRY=true`, and `LINGER_DISABLE_AUTO_UPDATE=true` are enabled in [`docker-compose.enterprise.yml`](../deploy/enterprise/docker-compose.enterprise.yml) and [`.env.enterprise.example`](../deploy/enterprise/.env.enterprise.example).
- **Read-only license enforcement**: The host enterprise license file is mounted read-only into `teamhub` at `/etc/lingerx/.lingerx-license:ro`.
- **Container privilege hardening**: Application containers run with `no-new-privileges:true` and `cap_drop: [ALL]`. PostgreSQL is never exposed to host ports by default.
- **SSRF & Cloud IMDS protection**: Both the OIDC SSO client and the Shared LAN Inference Pool validate URLs and resolved IP addresses right before dialing (mitigating DNS rebinding and open redirects). Even with `SSO_ALLOW_PRIVATE_LAN_ISSUER=true`, cloud metadata endpoints (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, link-local `169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`) and non-HTTP(S) schemes are unconditionally blocked.

## 2. Hardware Sizing Guide (10-50 Seats)

Size the **control plane** (PostgreSQL + TeamHub + Node Services + Web + Caddy) separately from **shared LAN inference nodes** (Mac Studio or NVIDIA GPU servers running oMLX, PolyStrata, Ollama, or vLLM).

### 2.1 Control Plane Host Sizing

| Seat Band   | CPU (vCPU / Cores) | RAM       | Disk (NVMe SSD)                         | Network    | PostgreSQL Tuning (`shared_buffers` / `max_connections`) |
| ----------- | ------------------ | --------- | --------------------------------------- | ---------- | -------------------------------------------------------- |
| 10-20 seats | 4 cores            | 16 GiB    | 250 GiB NVMe (data + 30d local backups) | 1 GbE LAN  | `1GB` / `150`                                            |
| 20-35 seats | 8 cores            | 32 GiB    | 500 GiB NVMe (RAID-1 recommended)       | 1 GbE LAN  | `2GB` / `200`                                            |
| 35-50 seats | 8-12 cores         | 32-64 GiB | 1 TiB NVMe (RAID-1 + offsite backup)    | 2.5/10 GbE | `4GB` / `300`                                            |

### 2.2 Shared LAN Inference Pool Sizing (10-50 Seats)

Assuming an average active concurrency ratio of 15-25% of seats (2-4 concurrent completions for 10-20 seats; 6-12 concurrent completions for 35-50 seats):

| Seat Band   | Recommended Local Inference Topology                                                       | Recommended Runtime               | Max Concurrency / Node | Target Model Class              |
| ----------- | ------------------------------------------------------------------------------------------ | --------------------------------- | ---------------------- | ------------------------------- |
| 10-20 seats | 1x Mac Studio M2/M3/M4 Ultra (128-192 GB unified RAM) **or** 1x Dual RTX 4090 (48 GB VRAM) | oMLX / PolyStrata / Ollama / vLLM | 4-6 slots              | 32B-70B Q4/FP8 (128K context)   |
| 20-35 seats | 2x Mac Studio Ultra (192 GB each) **or** 1x Linux 2x L40S / A100 80 GB                     | oMLX / PolyStrata / vLLM          | 4-8 slots per node     | 32B-72B + dedicated fast 8B/14B |
| 35-50 seats | 2x Linux 2x L40S (4x 48 GB VRAM total) or 1x 4x A100 80 GB + 1x standby Mac Studio         | vLLM (tensor-parallel) + oMLX     | 8-16 slots per node    | 70B+ primary + high-speed 32B   |

> **High-availability rule**: Always register at least **two** inference nodes serving the primary model so pre-first-byte circuit-breaker failover keeps teams uninterrupted during GPU driver restarts or model reloads.

## 3. Enterprise OIDC SSO Configuration

Linger's OIDC engine (`apps/teamhub/internal/enterprise/sso`) uses only Go standard library cryptography (`RS256`, `ES256`, `EdDSA`), enforces PKCE `S256` with constant-time `state` and `nonce` verification, rejects `alg=none` and symmetric `HS*` algorithm confusion, and maps IdP group claims to RBAC roles (`owner`, `security_admin`, `auditor`, `member`) with a safe fallback to `member`.

### 3.1 Common Callback & Security Parameters

- **Redirect URI**: `https://<LINGER_HOSTNAME>/auth/oidc/callback`
- **Grant Type**: Authorization Code with **PKCE `S256`**
- **Allowed ID Token Algorithms**: `RS256`, `ES256`, `EdDSA` (never `HS256` or `none`)
- **Required Claims**: `iss`, `sub`, `aud` (matching `SSO_CLIENT_ID`), `exp`, `nonce`
- **Private LAN IdPs**: Set `SSO_ALLOW_PRIVATE_LAN_ISSUER=true` for internal RFC1918/ULA issuers.

### 3.2 Keycloak (On-Premises)

1. In Keycloak Admin Console, select your enterprise realm (for example `corp`) and create an OpenID Connect client:
   - **Client ID**: `linger-enterprise`
   - **Client authentication**: `On` (confidential client) or `Off` (public PKCE client)
   - **Valid redirect URIs**: `https://linger.corp.local/auth/oidc/callback`
   - **Advanced -> Proof Key for Code Exchange Code Challenge Method**: `S256`
2. Add a **Group Membership** or **Realm Roles** protocol mapper to the ID token (`realm_access.roles` or `groups`).
3. Configure `.env.enterprise`:

```bash
SSO_ENABLED=true
SSO_ISSUER_URL=https://keycloak.corp.local/realms/corp
SSO_CLIENT_ID=linger-enterprise
SSO_CLIENT_SECRET=<keycloak-client-secret>
SSO_REDIRECT_URL=https://linger.corp.local/auth/oidc/callback
SSO_ALLOW_PRIVATE_LAN_ISSUER=true
```

4. Map Keycloak roles in enterprise policy (`PresetKeycloak` inspects `realm_access.roles`, `resource_access.<client_id>.roles`, `groups`, and `roles`):
   - `linger-owners` -> `owner`
   - `linger-secops` -> `security_admin`
   - `linger-auditors` -> `auditor`
   - All other authenticated users -> `member` (automatic safe fallback)

### 3.3 Feishu (Lark)

1. In the Feishu Open Platform console, create an internal Enterprise App and enable **OIDC / OAuth 2.0 Web Login**.
2. Register redirect URI `https://linger.corp.local/auth/oidc/callback`.
3. Configure `.env.enterprise` with Feishu's issuer (or manual endpoint overrides if routing through an internal API gateway):
   - Issuer: `https://open.feishu.cn` (or internal private Feishu deployment URL)
   - Authorization endpoint override: `https://open.feishu.cn/open-apis/authen/v1/authorize`
   - Token endpoint override: `https://open.feishu.cn/open-apis/authen/v2/oauth/token`
   - Preset `feishu` inspects `groups`, `roles`, `department_ids`, and `open_department_ids` claims for RBAC role mapping.

### 3.4 WeCom (WeChat Work)

1. In the WeCom Admin Console (or Private WeCom deployment), register a self-built enterprise app and authorize the callback domain `linger.corp.local`.
2. When integrating through an enterprise OIDC bridge (or Private WeCom OIDC gateway), configure manual `AuthorizationEndpoint`, `TokenEndpoint`, and `JWKSEndpoint` overrides if `.well-known/openid-configuration` is not exposed.
3. Preset `wecom` inspects `groups`, `roles`, `department`, and `departments` (including numeric department IDs) for RBAC role mapping.

### 3.5 Okta & Microsoft Entra ID (Azure AD)

- **Okta**:
  - Create an OIDC Web Application with PKCE `S256` and redirect URI `https://linger.corp.local/auth/oidc/callback`.
  - Add a **Groups** claim filter (for example `Matches regex: ^linger-.*`) in the Authorization Server or Application Sign-On settings.
  - Set `SSO_ISSUER_URL=https://<your-org>.okta.com/oauth2/default` and `SSO_ALLOW_PRIVATE_LAN_ISSUER=false`.
- **Microsoft Entra ID (Azure AD)**:
  - Register an application in **App registrations** with Web redirect URI `https://linger.corp.local/auth/oidc/callback`.
  - Configure **App Roles** (`owner`, `security_admin`, `auditor`, `member`) or emit **Security Groups** in Token Configuration.
  - Set `SSO_ISSUER_URL=https://login.microsoftonline.com/<tenant-id>/v2.0`. Preset `azure_ad` checks `roles`, `groups`, and `wids`.
- **Authing**:
  - Create a Standard OIDC Application, enable PKCE `S256`, and set `SSO_ISSUER_URL=https://<app-domain>.authing.cn/oidc`. Preset `authing` checks `roles`, `groups`, and `role_codes`.

### 3.6 Air-Gapped Static JWKS Workflow (`SSO_STATIC_JWKS_JSON`)

When the Linger server runs in a strictly air-gapped VLAN that cannot dial the IdP's `jwks_uri` at runtime:

1. Export the IdP's public JWKS JSON from a management jump host:

```bash
curl -fsSL https://keycloak.corp.local/realms/corp/protocol/openid-connect/certs | jq -c .
```

2. Verify the exported JSON contains only asymmetric signing keys (`RSA` >= 2048-bit, `EC P-256`, or `OKP Ed25519`). Any symmetric `oct` keys are automatically ignored/rejected.
3. Set `SSO_STATIC_JWKS_JSON` in `.env.enterprise` (compact single-line JSON) and configure manual `AuthorizationEndpoint` / `TokenEndpoint` overrides if discovery is also unreachable.
4. **Key rotation SOP**: Before rotating the IdP signing key, append the upcoming public JWK alongside the current JWK in `SSO_STATIC_JWKS_JSON`, restart `teamhub`, activate the new signing key on the IdP, and remove the retired JWK after existing ID tokens expire.

## 4. Shared LAN Local Inference Pool Operations

Linger's Shared Inference Pool (`apps/teamhub/internal/enterprise/inferencepool`) exposes unified OpenAI-compatible endpoints (`GET /v1/models` and `POST /v1/chat/completions`) backed by internal LAN inference nodes (`omlx`, `polystrata`, `ollama`, `vllm`, `openai_compat`).

### 4.1 Routing, Scheduling & Quota Behavior

- **Health probing**: Every 15 seconds (`INFERENCE_POOL_HEALTH_INTERVAL`), TeamHub probes each enabled node's `GET /v1/models` endpoint, updating EWMA latency and live model inventory.
- **Circuit breaker**: Consecutive probe or pre-first-byte transport/5xx failures open the node circuit for `CircuitOpenCooldown` (default 30s), after which a single half-open canary probe/request tests recovery.
- **Weighted routing & automatic failover**: Candidate nodes serving the requested model are scored by `(active_slots / max_concurrency + latency_weight * latency) / weight`. If a node fails before delivering the first byte (including connection refused, 5xx, or stream reset before the first SSE chunk), the pool trips/records failure on that node and seamlessly fails over to the next healthy backup node.
- **Priority fair queue**: Enforces per-member concurrency and per-node concurrency simultaneously. Waiters are dispatched in strict `priority_tier` (`1=high > 2=normal > 3=low`) and FIFO order without head-of-line blocking across members. Queue timeouts return HTTP `503` with code `POOL_BUSY` and roll back the member's quota reservation.
- **Quota precedence**: Effective quotas resolve as **`account > role > org_default`** for daily/monthly request and token limits. Violations return HTTP `429` with code `QUOTA_EXCEEDED` and an exact `Retry-After` header targeting the next UTC day or month boundary.
- **Streaming SSE metering**: For `stream: true` requests, the proxy automatically ensures `stream_options.include_usage: true` on upstream calls, streams SSE events without buffering, and records exact prompt/completion/total tokens plus TTFT.

### 4.2 Connecting External Mac Studio / GPU Nodes

When running oMLX or PolyStrata directly on a dedicated LAN Mac Studio (`192.168.10.20:8080`) or vLLM on an RTX server (`10.0.2.15:8000`):

1. Ensure the node listens on the internal LAN interface with a static bearer token and firewall rules restricting ingress to the Linger server IP.
2. Verify `GET http://<node-ip>:<port>/v1/models` returns an OpenAI-compatible `data` array.
3. Register the node with `kind` (`omlx`, `polystrata`, `ollama`, `vllm`, or `openai_compat`), `max_concurrency` matching your VRAM/KV budget, and `weight`.

## 5. Air-Gapped Offline Packaging, Installation & Upgrades

### 5.1 Step 1: Build Offline Transfer Bundle (Connected Build Host)

Run [`pack-offline-bundle.sh`](../deploy/enterprise/scripts/pack-offline-bundle.sh) on a build machine with Docker and `zstd`:

```bash
./deploy/enterprise/scripts/pack-offline-bundle.sh \
  --version v2026.12.1 \
  --platform linux/amd64 \
  --include-profiles tls,ollama \
  --license-tool-bin /path/to/lingerx-license-tool \
  --build \
  --pull
```

This outputs:

- `deploy/enterprise/dist/linger-enterprise-v2026.12.1-linux-amd64.tar.zst`
- `deploy/enterprise/dist/linger-enterprise-v2026.12.1-linux-amd64.tar.zst.sha256`

Transfer both files across the air-gap (USB media or internal artifact diode) to the target server.

### 5.2 Step 2: Verify Checksums & One-Click Install (Air-Gapped Target Host)

Supported target hosts: **macOS (Mac Studio / Apple Silicon)**, **Ubuntu 22.04/24.04**, and **RHEL 8/9 (Rocky/AlmaLinux)**.

```bash
# 1. Verify outer transfer checksum
sha256sum -c linger-enterprise-v2026.12.1-linux-amd64.tar.zst.sha256

# 2. Extract bundle
zstd -dc linger-enterprise-v2026.12.1-linux-amd64.tar.zst | tar -xf -
cd linger-enterprise-v2026.12.1-linux-amd64

# 3. Run idempotent one-click installer
./scripts/install-onprem.sh \
  --bundle-dir "$(pwd)" \
  --hostname linger.corp.local \
  --profiles tls \
  --license-file /mnt/secure/company.lingerx-license
```

`install-onprem.sh` automatically verifies `SHA256SUMS`, loads `images.tar.zst` via `docker load`, initializes `.env.enterprise` (`chmod 600`) with freshly generated cryptographic secrets, installs the read-only license, executes `teamhub-migrate`, starts the stack, and polls all `/healthz` probes until green.

### 5.3 Internal TLS Trust Setup

- **Caddy Internal PKI (default)**: After `caddy` is healthy, export the root certificate and deploy it to employee machines via corporate MDM:

```bash
docker compose -f docker-compose.enterprise.yml --env-file .env.enterprise --profile tls \
  cp caddy:/data/caddy/pki/authorities/local/root.crt ./linger-internal-root-ca.crt
```

- **Corporate PKI certificate**: Copy `server.crt` (full chain) and `server.key` into `./certs/`, set `CADDY_TLS_DIRECTIVE=/etc/caddy/certs/server.crt /etc/caddy/certs/server.key` in `.env.enterprise`, and reload Caddy (`docker compose ... up -d caddy`).

### 5.4 Air-Gapped Upgrade & Rollback Procedure

1. Take a pre-upgrade verified backup (`./scripts/backup-restore.sh backup`).
2. Extract the new offline bundle and load images (`zstd -dc images.tar.zst | docker load`).
3. Update `LINGER_VERSION` in `.env.enterprise`.
4. Stop `node-services` gracefully first so in-flight agent turns return cleanly to the queue:

```bash
docker compose -f docker-compose.enterprise.yml --env-file .env.enterprise stop node-services
docker compose -f docker-compose.enterprise.yml --env-file .env.enterprise run --rm teamhub-migrate
docker compose -f docker-compose.enterprise.yml --env-file .env.enterprise --profile tls up -d --wait
```

5. **Rollback**: If smoke tests fail after upgrade, revert `LINGER_VERSION` to the previous tag and restore the pre-upgrade snapshot via `./scripts/backup-restore.sh restore <backup-dir>`.

## 6. Compliance Report Verification & Offline License Renewal

### 6.1 Verifying Exported Audit Chains

Enterprise compliance exports include a cryptographic hash chain covering every administrative, SSO, policy, and inference quota event. Auditors can independently verify tamper evidence offline using `lingerx-license-tool` (bundled under `bin/lingerx-license-tool`):

```bash
# Verify an exported audit compliance bundle (JSONL)
./bin/lingerx-license-tool verify-audit --input /path/to/audit-export.jsonl

# Inspect offline license entitlements, seat cap, and expiration
./bin/lingerx-license-tool inspect --license ./secrets/.lingerx-license
```

A zero exit code confirms every event hash links cleanly to its predecessor and no records were altered, inserted, or deleted.

### 6.2 Offline License Renewal

1. Verify the new `.lingerx-license` file with `lingerx-license-tool inspect`.
2. Atomically replace `./secrets/.lingerx-license` (`chmod 444`).
3. Restart `teamhub` (`docker compose -f docker-compose.enterprise.yml --env-file .env.enterprise restart teamhub`) and confirm `/healthz` returns HTTP 200.

## 7. Backup, Restore & Disaster Recovery Drill Playbook

### 7.1 Automated Daily Backups

Schedule [`backup-restore.sh`](../deploy/enterprise/scripts/backup-restore.sh) via `cron` or `systemd` timer (recommended RPO <= 24h; RTO <= 30 min):

```bash
# Example daily 02:00 UTC cron entry
0 2 * * * /opt/linger-enterprise/scripts/backup-restore.sh backup \
  --deploy-dir /opt/linger-enterprise \
  --backup-dir /var/backups/linger-enterprise \
  --retention-days 30 >> /var/log/linger-backup.log 2>&1
```

Each backup directory contains:

- `database.dump` (`pg_dump -Fc --no-owner --no-acl`)
- `artifacts.tar.zst` (TeamHub attachments & artifact storage volume)
- `agent-data.tar.zst` (Node Services agent mirror, memory & wiki state volume)
- `metadata.json`
- `SHA256SUMS`

Copy completed backup directories (plus encrypted copies of `.env.enterprise` and `./secrets/.lingerx-license`) to immutable offsite/air-gapped storage.

### 7.2 Backup Verification & Full Restore

```bash
# Non-destructive integrity check
./scripts/backup-restore.sh verify /var/backups/linger-enterprise/linger-backup-20261213T020000Z

# Full restore + automatic post-restore audit hash-chain verification
./scripts/backup-restore.sh restore /var/backups/linger-enterprise/linger-backup-20261213T020000Z \
  --deploy-dir /opt/linger-enterprise \
  --profiles tls \
  --license-tool-bin /opt/linger-enterprise/bin/lingerx-license-tool
```

`restore` refuses to proceed if `SHA256SUMS` fails, cleanly stops `web`, `node-services`, and `teamhub`, restores PostgreSQL and data volumes, re-runs `teamhub-migrate`, restarts the stack, and automatically invokes `lingerx-license-tool verify-audit` to confirm zero audit-chain corruption.

### 7.3 Quarterly Disaster Recovery (DR) Drill Checklist

Execute quarterly on an isolated staging host:

1. Provision a clean host with Docker Engine and transfer the latest offline bundle + most recent encrypted backup archive + `.env.enterprise` + `.lingerx-license`.
2. Run `install-onprem.sh --skip-migrate` to load images and stage configuration.
3. Run `backup-restore.sh verify <backup-dir>` and record verification pass time.
4. Run `backup-restore.sh restore <backup-dir>` and measure elapsed RTO from start to healthy `/healthz`.
5. Confirm `lingerx-license-tool verify-audit` reports `PASSED` with zero hash-chain gaps.
6. Verify OIDC SSO login (including static JWKS verification if air-gapped), `GET /v1/models` on the shared LAN inference pool, and one streaming `/v1/chat/completions` request.
7. Archive the signed DR drill report alongside the backup `SHA256SUMS` for compliance audits.
