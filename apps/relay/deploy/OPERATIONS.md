# Operating the official Relay nodes

Linger runs two official Relay nodes. TeamHub lists both in
`apps/teamhub/internal/mobilerelay`, and every computer keeps a link to each.
This page covers where they run, how to deploy, TLS & static key provisioning,
pin rotation, and zero-downtime migration. Self-hosting is in `../README.md`.

## Nodes

| Node     | Address                     | Where                                                                                                              |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| global   | `wss://relay.heylinger.com` | AWS `us-west-2`, EC2 instance named `linger-relay-global` (t4g.small, arm64, Amazon Linux 2023)                    |
| mainland | `wss://120.26.232.218:7787` | Aliyun `cn-hangzhou`, ECS instance named `linger-relay-mainland` (ecs.e-c1m2.large, x86_64, Alibaba Cloud Linux 3) |

- **global** has no inbound ports. Its `cloudflared` service dials out to a
  Cloudflare Tunnel that serves `relay.heylinger.com` and forwards to the
  Relay on `127.0.0.1:8090`. This node also runs the Push Service.
- **mainland** serves `wss://` (TLS 1.2+, preferring TLS 1.3) on port 7787 of
  an Elastic IP named `linger-relay-mainland`, authenticated by leaf SPKI
  pinning and a persistent static Ed25519 identity keypair. The IP is the
  address TeamHub ships, so a replacement machine takes over the same EIP. The
  node has its own VPC and a security group, both named `linger-relay`, that
  allows only TCP 7787 in. Never expose plaintext `0.0.0.0:7787` to the public
  internet.

On both machines the Relay is the systemd service `linger-relay`, running
`/opt/linger-relay/relay` with the unit in `linger-relay.service`.

## Secrets and access

The repository holds no credentials and no machine access.

- The global node's secrets are SecureString parameters under `/linger/relay/`
  in AWS SSM Parameter Store, `us-west-2`: `tunnel-token`, `push-seal-key`
  and `expo-access-token`. The instance role `linger-relay-ec2` reads them
  once at provisioning time.
- On the mainland node, `/etc/linger-relay/` (mode `0700`, owned by `root`)
  holds:
  - `/etc/linger-relay/env` (`0600`)
  - `/etc/linger-relay/tls.crt` and `/etc/linger-relay/tls.key` (`0600`) when
    using native TLS termination (`RELAY_MAINLAND_TLS_MODE=native`)
  - `/etc/linger-relay/identity.key` (`0600`), the persistent static Ed25519
    private key used to sign host `/v1/host` challenges
  - Systemd drop-in `/etc/systemd/system/linger-relay.service.d/tls.conf`
    passes these files into the `DynamicUser=yes` process via
    `LoadCredential=` (mounted read-only at `%d/...` with mode `0400`).
- On the global node, the Relay's settings are in `/etc/linger-relay/env`, and
  the tunnel token is in `/etc/cloudflared/env`. Both files are readable by
  root only.
- No machine has SSH keys or open SSH. Shell access goes through AWS Systems
  Manager and Aliyun Cloud Assistant, under the operator's cloud account.

Only someone whose own CLI credentials allow these actions can deploy:

- AWS: `ec2:DescribeInstances`, `s3:PutObject` and `s3:GetObject` on the
  `linger-relay-deploy-<account>` bucket, and `ssm:SendCommand`.
- Aliyun: ECS `DescribeInstances` and `RunCommand`, and OSS write on the
  `linger-relay-deploy-cn` bucket.

Both buckets are private and delete objects after one day.

## Deploy

Install Go, the AWS CLI and the Aliyun CLI, and sign both CLIs in. Then, from
any checkout:

```sh
apps/relay/deploy/deploy.sh            # both nodes
apps/relay/deploy/deploy.sh global     # or one node: global, mainland
```

For each node the script:

1. builds the binary for the node's architecture from the checkout;
2. uploads it to the node cloud's deploy bucket;
3. tells the machine, through SSM or Cloud Assistant, to fetch it with a
   10-minute signed URL and check its SHA-256;
4. installs `linger-relay.service`, swaps the binary in, and restarts the
   service (preserving any drop-in under `linger-relay.service.d/`);
5. waits for the local `/healthz` (probing `https://127.0.0.1:<port>/healthz`
   over TLS 1.2+ when `RELAY_TLS_CERT_FILE` is configured, or plain loopback
   `http://` behind a local proxy), and on the global node makes sure
   `cloudflared` runs;
6. restores the previous binary when the new one does not come up healthy.

It ends with `healthcheck.sh` against the public addresses.

### What an update does

The Relay is one Go binary, so an update replaces it and restarts the service.
During the restart, phones connected through that node drop their Relay
session and reconnect by themselves, and computers relink within seconds.
Phones on the same network as their computer are not affected. The two nodes
are independent and the protocol stays compatible between versions, so you can
update one node and leave the other.

## Zero-downtime TLS migration for mainland (`120.26.232.218`)

Follow this checklist when upgrading `120.26.232.218` from legacy plaintext
`ws://120.26.232.218:7787` to `wss://120.26.232.218:7787`:

1. **Generate the static Ed25519 identity keypair** on the mainland ECS host
   (root-only `0600`):

   ```sh
   umask 077
   install -d -m 700 /etc/linger-relay
   openssl genpkey -algorithm ED25519 -out /etc/linger-relay/identity.key
   chmod 600 /etc/linger-relay/identity.key
   ```

   Extract the unpadded base64url 32-byte Ed25519 public key to populate
   `StaticPublicKey` in `apps/teamhub/internal/mobilerelay/mobilerelay.go`:

   ```sh
   openssl pkey -in /etc/linger-relay/identity.key -pubout -outform DER \
     | tail -c 32 | base64 | tr '+/' '-_' | tr -d '='
   ```

2. **Provision the primary TLS certificate and backup keypair** for
   `IP:120.26.232.218` (either a CA-signed IP-SAN certificate or a dedicated
   SPKI-pinned IP-SAN certificate; keep the backup keypair offline in your
   secret manager so zero-downtime rotation never requires an emergency client
   release):

   Compute the canonical 43-character unpadded base64url DER
   `SubjectPublicKeyInfo` SHA-256 pin for both the active and backup keys:

   ```sh
   openssl x509 -in /etc/linger-relay/tls.crt -pubkey -noout \
     | openssl pkey -pubin -outform DER \
     | openssl dgst -sha256 -binary \
     | base64 | tr '+/' '-_' | tr -d '='
   ```

3. **Install the systemd credential drop-in** at
   `/etc/systemd/system/linger-relay.service.d/tls.conf` (or run
   `provision-mainland.sh` on a fresh instance):

   ```ini
   [Service]
   LoadCredential=tls.crt:/etc/linger-relay/tls.crt
   LoadCredential=tls.key:/etc/linger-relay/tls.key
   LoadCredential=identity.key:/etc/linger-relay/identity.key
   Environment=RELAY_TLS_CERT_FILE=%d/tls.crt
   Environment=RELAY_TLS_KEY_FILE=%d/tls.key
   Environment=RELAY_IDENTITY_KEY_FILE=%d/identity.key
   ```

   If you run a TLS-terminating reverse proxy (Caddy/Nginx/SLB) instead of
   native TLS, set `RELAY_HTTP_ADDRESS=127.0.0.1:7787` and
   `RELAY_TRUSTED_PROXIES=127.0.0.1` in `/etc/linger-relay/env` and pass only
   `identity.key` in the drop-in.

4. **Deploy and verify TLS + SPKI pinning**:

   ```sh
   apps/relay/deploy/deploy.sh mainland
   RELAY_MAINLAND_REQUIRE_TLS=1 \
     RELAY_MAINLAND_SPKI_PINS="<primary_pin>,<backup_pin>" \
     apps/relay/deploy/healthcheck.sh mainland
   ```

5. **Publish pins and close the transition window**:
   - Record `SPKIPins: []string{"<primary_pin>", "<backup_pin>"}` and
     `StaticPublicKey: "<ed25519_pub_b64url>"` on `relay_official_mainland` in
     `apps/teamhub/internal/mobilerelay/mobilerelay.go`.
   - Ship the desktop/TeamHub release. `mobilerelay.Service.Prepare` upgrades
     existing databases from `ws://120.26.232.218:7787` to
     `wss://120.26.232.218:7787` in place while preserving each user's
     `enabled` preference, and paired phones pick up the new URL and
     `spki_pins` from their next encrypted `Welcome` payload.
   - Once cutover completes, set `RELAY_MAINLAND_REQUIRE_TLS=1` (and
     `RELAY_MAINLAND_SPKI_PINS` if using an IP-SAN self-signed cert) in
     `.github/workflows/relay-health.yml` and remove any temporary plaintext
     port forwarding.

## Dual-SPKI and static identity key rotation SOP

### Rotating TLS certificates (zero downtime)

Both the host Gateway (`mobilegateway`) and Mobile client (`relaytransport`)
accept any certificate matching either the primary or backup pin in `SPKIPins`:

1. Confirm `SPKIPins` in `mobilerelay.Officials` already carries
   `[current_pin, backup_pin]` and that active clients have received the list
   (desktop release + one mobile session `Welcome`).
2. Replace `/etc/linger-relay/tls.crt` and `/etc/linger-relay/tls.key` (`0600`)
   with the certificate issued for `backup_pin`, then run:
   ```sh
   sudo systemctl restart linger-relay
   RELAY_MAINLAND_REQUIRE_TLS=1 \
     RELAY_MAINLAND_SPKI_PINS="<current_pin>,<backup_pin>" \
     apps/relay/deploy/healthcheck.sh mainland
   ```
3. Generate a fresh offline `next_backup` keypair, compute its SPKI pin, and
   update `SPKIPins` to `[backup_pin, next_backup_pin]` in the next release.
4. Retire the old `current_pin` private key after clients have updated.

### Rotating the static Ed25519 identity key

- **Planned rotation**: Provision a replacement node or temporary endpoint with
  the new `identity.key`, update `StaticPublicKey` in `mobilerelay.Officials`,
  and migrate after clients ship.
- **Compromise recovery**: Immediately generate a new `/etc/linger-relay/identity.key`
  (`0600`), restart `linger-relay`, and publish an emergency release updating
  `StaticPublicKey` (and rotating TLS cert/SPKI pins if the host was
  compromised). Because clients fail closed on signature mismatch, hosts will
  not leak valid proofs to an attacker holding the revoked key.

## Logs and restarts

Open a shell first:

- global: `aws ssm start-session --region us-west-2 --target <instance-id>`
  (find the id by the instance name), or Session Manager in the AWS console.
- mainland: Workbench or Cloud Assistant on the instance in the Aliyun ECS
  console.

Then, on either machine:

```sh
journalctl -u linger-relay -f                              # Relay logs, JSON lines
journalctl -u cloudflared -f                               # tunnel logs, global only
sudo systemctl restart linger-relay                        # restart the Relay
sudo systemctl status linger-relay
curl -s http://127.0.0.1:8090/healthz                      # global
curl -sk --tlsv1.2 https://127.0.0.1:7787/healthz          # mainland (native TLS)
```

The logs carry `relay.*` events with host IDs and byte counts only, never
payloads, keys, or client addresses.

## Health check

`healthcheck.sh` checks both public `/healthz` endpoints over TLS 1.2+. The
`Relay health` GitHub workflow runs it every five minutes. On failure it opens
an issue named `Relay node down`, and it closes the issue once both nodes
answer again.

## Replace a machine

1. Give the old machine another name, because the deploy script picks the
   one running instance with the node's name and refuses when there are
   several.
2. Launch the new machine with the node's name and role. Pass
   `provision-global.sh` or `provision-mainland.sh` as its user data.
3. For the global node, run `deploy.sh global` while the old machine still
   runs. The new machine joins the tunnel once its Relay is healthy. Then stop
   the old machine's `cloudflared` and Relay at once, so computers and phones
   do not land on different machines for long.
4. For the mainland node, stage the active `tls.crt`, `tls.key`, and
   `identity.key` (`0600`) onto the new machine, run `deploy.sh mainland`,
   verify local TLS `/healthz`, then move the `linger-relay-mainland` EIP to
   the new machine.
5. Stop the old machine.

## Change a node's address

Moving the EIP or the tunnel keeps the address, and nothing else changes. A
new address is a release: change the node's URL in
`apps/teamhub/internal/mobilerelay` (adding the retired URL to `LegacyURLs` so
`Service.Prepare` upgrades existing databases in place) and ship a desktop.
Keep the old address serving until then. Computers on an older desktop still
link to the old address only, and a phone that pinned the node dials only its
stored copy until a welcome through any node brings the new list. Stop the old
address once the desktops have upgraded and their phones have connected once.
