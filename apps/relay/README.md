# Linger Relay

The Relay lets the Linger Mobile App reach your computer when the phone is not
on the same network. Your computer keeps one outbound WebSocket open to the
Relay. When a phone dials the Relay, the computer opens a second outbound
socket for it, and the Relay forwards bytes between the two.

Everything the Relay forwards is end-to-end encrypted between the phone and
your computer. The Relay cannot read it, keeps no logs of it, and stores
nothing on disk. You can use the official Relay or run your own. Linger's own
nodes are described in `deploy/OPERATIONS.md`.

## Run it

The Relay is one static binary with no dependencies.

From source (Go 1.26):

```sh
cd apps/relay
make build
./bin/relay
```

As a container:

```sh
docker build -t linger-relay -f apps/relay/Dockerfile .
docker run -d --name linger-relay -p 127.0.0.1:8090:8090 linger-relay
```

`GET /healthz` answers `200 ok` when the process is up.

## Configuration

| Variable                  | Default        | Meaning                                                                                                                                                                      |
| ------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_HTTP_ADDRESS`      | `0.0.0.0:8090` | Address the HTTP/HTTPS server listens on.                                                                                                                                    |
| `RELAY_TRUSTED_PROXIES`   | empty          | Comma-separated CIDR prefixes or IP addresses of your reverse proxies. The Relay reads `X-Forwarded-For` only from these, to rate-limit by the real client address.          |
| `RELAY_TLS_CERT_FILE`     | empty          | Path to PEM-encoded TLS certificate chain for native TLS 1.2+ termination on `RELAY_HTTP_ADDRESS`. Must be paired with `RELAY_TLS_KEY_FILE`.                                 |
| `RELAY_TLS_KEY_FILE`      | empty          | Path to PEM-encoded TLS private key for native TLS 1.2+ termination on `RELAY_HTTP_ADDRESS`. Must be paired with `RELAY_TLS_CERT_FILE`.                                      |
| `RELAY_IDENTITY_KEY_FILE` | empty          | Path to a `0600`/`0400` persistent Ed25519 private key (PKCS#8 PEM, base64url/base64, or hex) used to sign `/v1/host` challenges against MITM forwarding and slot hijacking. |

Logs are JSON lines on standard output.

### Push Service (Expo, direct APNs, and direct FCM HTTP v1)

The same binary runs the Push Service (`/v1/push/grants`, `/v1/push/send`) when
`RELAY_PUSH_SEAL_KEY` and at least one delivery backend (Expo, direct APNs, or
direct FCM HTTP v1) are configured. A self-hosted Relay that relies on the
official Push Service leaves all of these empty.

Self-hosted Relay + Mobile deployments that want zero Expo dependency can enable
direct APNs (HTTP/2 ES256 JWT) for iOS and/or direct FCM HTTP v1 (Google Service
Account RS256 OAuth2) for Android. All three backends may also run side by side:
the Push Service routes each grant by token scheme (`ExponentPushToken[...]`,
`apns:<hex-device-token>`, `fcm:<registration-token>`, or structured `token` +
`platform` on grant creation).

| Variable                       | Default                                | Meaning                                                                                                                          |
| ------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_PUSH_SEAL_KEY`          | empty                                  | 32 random bytes in base64 that seal push grants. Rotating it voids every grant; phones renew.                                    |
| `RELAY_PUSH_EXPO_ACCESS_TOKEN` | empty                                  | Expo access token (with enhanced push security enabled). Optional when direct APNs or FCM is configured.                         |
| `RELAY_PUSH_EXPO_URL`          | `https://exp.host/--/api/v2/push/send` | Expo's push endpoint.                                                                                                            |
| `RELAY_APNS_KEY_ID`            | empty                                  | 10-character Apple Developer APNs Auth Key ID (`kid`). Required for direct APNs.                                                 |
| `RELAY_APNS_TEAM_ID`           | empty                                  | 10-character Apple Developer Team ID (`iss`). Required for direct APNs.                                                          |
| `RELAY_APNS_BUNDLE_ID`         | empty                                  | iOS app bundle identifier sent as `apns-topic`. Required for direct APNs.                                                        |
| `RELAY_APNS_PRIVATE_KEY_PEM`   | empty                                  | Inline PEM-encoded P-256 `.p8` key (supports escaped `\n`). Mutually exclusive with `RELAY_APNS_PRIVATE_KEY_FILE`.               |
| `RELAY_APNS_PRIVATE_KEY_FILE`  | empty                                  | Path to the `.p8` P-256 private key file on disk. Mutually exclusive with `RELAY_APNS_PRIVATE_KEY_PEM`.                          |
| `RELAY_APNS_SANDBOX`           | `false`                                | Set `true` to send to `api.sandbox.push.apple.com` instead of production `api.push.apple.com`.                                   |
| `RELAY_FCM_PROJECT_ID`         | empty                                  | Firebase / Google Cloud project ID. Required for direct FCM HTTP v1.                                                             |
| `RELAY_FCM_CLIENT_EMAIL`       | empty                                  | Google Service Account email (`client_email`) granted Firebase Cloud Messaging send permission. Required for direct FCM HTTP v1. |
| `RELAY_FCM_PRIVATE_KEY_PEM`    | empty                                  | Inline PEM-encoded RSA service-account key (supports escaped `\n`). Mutually exclusive with `RELAY_FCM_PRIVATE_KEY_FILE`.        |
| `RELAY_FCM_PRIVATE_KEY_FILE`   | empty                                  | Path to the PEM-encoded RSA service-account key file on disk. Mutually exclusive with `RELAY_FCM_PRIVATE_KEY_PEM`.               |

Example self-hosted direct APNs + FCM startup (no Expo token required):

```sh
export RELAY_PUSH_SEAL_KEY="$(openssl rand -base64 32)"
export RELAY_APNS_KEY_ID="ABC123DEF4"
export RELAY_APNS_TEAM_ID="TEAM123456"
export RELAY_APNS_BUNDLE_ID="com.example.linger"
export RELAY_APNS_PRIVATE_KEY_FILE="/etc/linger-relay/AuthKey_ABC123DEF4.p8"
export RELAY_FCM_PROJECT_ID="my-linger-project"
export RELAY_FCM_CLIENT_EMAIL="fcm-sender@my-linger-project.iam.gserviceaccount.com"
export RELAY_FCM_PRIVATE_KEY_FILE="/etc/linger-relay/fcm-service-account.pem"
./bin/relay
```

### Connector Ingress (self-hostable external channel webhooks)

Set `RELAY_CONNECTOR_INGRESS_SECRET` to turn on stateless Slack Events API,
GitHub App, and Linear webhook verification with a bounded 24-hour per-host
offline queue delivered over outbound WebSocket or HTTP long-poll tunnels (zero
public inbound ports on the user's machine).

| Variable                         | Default | Meaning                                                                                                |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `RELAY_CONNECTOR_INGRESS_SECRET` | empty   | 32 random bytes in base64 used to derive and verify per-host bearer tokens for connector-ingress APIs. |

## TLS

The Relay supports both **native TLS 1.2+ termination** (`RELAY_TLS_CERT_FILE`
and `RELAY_TLS_KEY_FILE`) and termination behind a reverse proxy. Official
nodes always serve `wss://` (never plaintext `ws://` on the public internet),
and can additionally configure `RELAY_IDENTITY_KEY_FILE` (mode `0600`) so host
control-link challenges are signed with a persistent Ed25519 static identity
key. With a domain behind Caddy, which obtains certificates automatically:

```caddyfile
relay.example.com {
	reverse_proxy 127.0.0.1:8090
}
```

Caddy forwards WebSocket upgrades without extra settings. Start the Relay with
`RELAY_HTTP_ADDRESS=127.0.0.1:8090` and `RELAY_TRUSTED_PROXIES=127.0.0.1` so
rate limits use the address Caddy reports. For an IP-only host without a filed
domain, configure `RELAY_TLS_CERT_FILE` and `RELAY_TLS_KEY_FILE` with an IP-SAN
certificate and pin its DER `SubjectPublicKeyInfo` SHA-256 digests on clients.
If you use another proxy, make sure it passes `Upgrade` and `Connection`
headers and does not time out idle WebSockets in under 90 seconds; the Relay
pings every 20 seconds.

## Add it as a node

The computer keeps one link to every Relay node in its list: the official
nodes plus any you add. Add yours from the phone (Settings, Relay, Add a node)
or from Settings › Phones on the computer, for example
`ws://203.0.113.7:7787` or `wss://relay.example.com`. The computer dials
`<node>/v1/host` at once, and phones learn the node on their next session and
pick the fastest node where they are (docs/adr/0005).

`TEAMHUB_MOBILE_RELAY_URL` also adds a node when TeamHub starts; set empty, it
turns every Relay link off.

## Spare data sockets

A computer that offers it keeps one idle data socket open to the Relay, so a
phone that connects is spliced at once instead of waiting for the computer to
dial in. Older computers and Relays skip this and use the `open` flow.

## Limits

- 70,000 bytes per message.
- 256 KiB held for a phone before the computer's socket arrives.
- 16 open phone links per computer.
- 30 phone dials and 10 computer dials per minute per client address.
- A socket silent for 60 seconds is closed.
