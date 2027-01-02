# TeamHub HTTP, Security, Previews, and Gateways

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering `internal/app`, document previews, URL framing probes, browser takeover, Mobile Gateway, session retention, permission cards, and V2 upgrade write fence.

- `internal/app`: routing, authentication, request decoding, response encoding,
  and error mapping. `app.go` and `feature*.go` build the domain services.
  `POST /v0/tenants/:tenantId/local-computers/:computerId/local-plugins/:pluginId`
  forwards the owner's reviewed package `fingerprint` with enable, credential
  and uninstall changes to the target Computer through Agent Management.
  An empty request refreshes discovery. `local-policy` accepts only the
  Computer-wide execution policy, and only its reply reports that policy. Keep secret values out of storage and logs.
  Check that the owner retains the target Computer before reopening a paused
  plugin Channel Room. A removed target requires a new pairing. Saving or
  resuming a binding advances the `state_revision` of its Room's Context, because
  the Room and its Context are created before the binding.
  Reject duplicate credential clear keys before dispatch. On reload, omit
  channels and connectors with unknown enum values from the public inventory.
  Store the redacted `plugin_inventory` on the Computer in the same update
  as its Runtime diagnostics. A new hello resets it, heartbeats preserve it.
  Expose `local_plugins: []` for an empty snapshot and omit the property until
  reported. Connector-only and Skill-only packages cannot create a placement.
- Document previews (`internal/app/handlers_document_preview.go`,
  `cmd/teamhub/shutdown.go`, `internal/config/config.go`): when
  `TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS` is configured (bound synchronously
  before the main listener and drained in parallel on shutdown), TeamHub
  exposes a dedicated read-only preview listener (`App.DocumentPreviewHandler`)
  serving only `GET/HEAD /healthz` and `GET/HEAD /v0/document-previews/:token/*previewPath`
  with zero authenticated API routes and zero CORS middleware. When
  `TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN` is isolated from `WEB_PUBLIC_ORIGIN`
  (distinct normalized hostnames, and distinct ports when both are loopback)
  AND the incoming `Host` header on the dedicated preview listener matches that
  configured authority, preview responses omit the opaque `CSP: sandbox` and
  blanket `Permissions-Policy` while preserving `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`,
  `Cross-Origin-Resource-Policy: cross-origin`, and non-credentialed
  `Access-Control-Allow-Origin: null`. The main HTTP listener ALWAYS fails
  closed with full sandbox headers (preventing `/v0` proxy Host rewrites such
  as `apps/web/static-host.mjs` from stripping the sandbox on the authenticated
  Web origin), and mismatched host aliases hitting the dedicated socket also
  fail closed. `cors.go` strips the isolated preview origin from
  `CORSAllowedOrigins`, rejects non-safe requests (`POST`/`PUT`/`PATCH`/
  `DELETE`) carrying that `Origin`, and rejects cookie-authenticated
  state-changing requests carrying opaque (`Origin: null`) or untrusted origins
  with `403 Forbidden` to prevent same-site `SameSite=Lax` cookie CSRF.

- `internal/urlpreview`: `GET /v0/url-preview/framing` reads a page's
  framing rules (`X-Frame-Options`, CSP `frame-ancestors`) for the Web link
  preview panel, which cannot read a cross-origin frame's headers. It sends
  a cookieless HEAD (GET only when the server refuses HEAD, which may spend
  a one-time link), follows up to five redirects itself and answers
  `allowed`, `refused` or `unknown` within five seconds. It requests only
  public addresses, checked at connection time, on ports 80 and 443, reads
  at most 64 KiB of headers and runs at most eight probes at once; others
  answer `unknown` at once. Through the environment's HTTP(S) proxy it checks
  every address the name resolves to before asking; the proxy resolves the
  name again, so only certificates guard https against a name that changes
  its answer in between.

- Browser takeover (`internal/app/handlers_browser_takeover.go`) requires
  the Computer owner's paired phone on its current Noise connection. Check
  the running context and Room in `ListBrowserTakeoverRuns` on every call.
  The optional same-host Daemon socket only carries transient commands and
  bounded responses. Never persist requests, frames, or leases in a command
  ledger, log, or Room. The Mobile Gateway listens on the private socket
  even when the job queue is disabled. A new request wakes the listener.
  Recheck at delivery deadlines and after one minute of silence. `internal/mobilepush` rechecks each
  phone's grant, decision preference and presence until it sends a
  content-free verification alert or the request ends. A desktop left
  open defers the alert for at most 30 seconds. Notification handles
  never contain Run or takeover IDs. See `mobile/README.md` for the protocol.
- Mobile Gateway (`internal/mobilegateway`) runs whenever `LINGER_SECRET_SEED`
  supplies a static key secret (without one, pairing and relay endpoints answer
  `503 MOBILE_UNAVAILABLE`). It keeps one Relay control link per
  enabled node in `mobile_relay_nodes` (`internal/mobilerelay`): the official
  nodes TeamHub adds at start, a node `TEAMHUB_MOBILE_RELAY_URL` adds, and
  custom nodes from `/v0/mobile/relays`, gated deployment-wide by the persisted
  `mobile_relay_settings.enabled` master switch (`PATCH /v0/mobile/relays`).
  After any list or master-switch change call `syncMobileRelays`, which hands
  the enabled nodes (or an empty list when the master switch is off) to
  `Gateway.SetRelays`; unchanged links stay up. `TEAMHUB_MOBILE_RELAY_URL` set
  empty keeps no Relay link. `mobile/README.md` and docs/adr/0005 describe the
  protocol.
- Session retention detaches expired or revoked device Sessions before deleting
  unreferenced Sessions. It skips locked phones until a later sweep. Approval and
  removal belong to the phone key. Only approved, non-removed phones can obtain
  a replacement Session on resume.
- Permission cards store the owner selected from the Computer's status before
  creation. Embedded Computer Use cards target Linger. Cards settle on grants
  for their stored subject. The request response returns the permission groups
  used to select that subject. CLI `--wait` checks the same Computer and
  subject throughout polling.
- Per-app macOS Computer Use runtime permission cards (`internal/permissionreview`,
  `internal/typedcard`) support three approval scopes: `once` (single-use per
  `ComputerActionDigest`), `task` (covers all Runs of an `alter_ego` Task, or in
  a Meta Room is atomically bound on first use to one Run via
  `ClaimRuntimeComputerTaskApproval` so an approval decided after the asking Run
  ends covers the resumed Run without leaking to later unrelated Runs), and
  `always` (persisted in `local_computer_app_grants` after verifying Computer
  ownership in `local_computers`). Computer owners inspect and revoke active
  persistent app grants via
  `GET /v0/tenants/{tenantId}/local-computers/{computerId}/app-grants` and
  `DELETE /v0/tenants/{tenantId}/local-computers/{computerId}/app-grants/{grantId}`
  (`internal/app/handlers_local_computer_app_grants.go`,
  `internal/typedcard/local_computer_app_grants.go`).

- V2 upgrade write fence: when `TEAMHUB_WRITE_FENCE_FILE` is configured and the
  file exists on disk, TeamHub rejects non-health mutating HTTP requests with
  `503 Service Unavailable`, error code `service_upgrading`, and a `Retry-After`
  header, and defers River background workers until the fence file is cleared so
  pre-commit rollbacks can restore a consistent database snapshot with zero
  lost writes.
