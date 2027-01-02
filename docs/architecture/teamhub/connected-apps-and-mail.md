# TeamHub Connected Apps, Mail, and Web Search

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering connector authorization, Google Calendar, Feishu Mail, Slack/Composio, Gmail/Outlook mail canvases, web search, and delegated Connected App grants.

- Connector authorization defaults to the public Web callback. For a desktop
  request, pass only a validated one-time loopback address to Composio. For a
  paired phone session, omit loopback callbacks so Composio renders its own
  completion page instead of redirecting the phone to `localhost`. TeamHub
  verifies connection status independently under the signed-in Account.
- Google Calendar imports group events by their start day. A recurring
  instance without a current start uses its original start, including the
  date of an all-day occurrence.
- Feishu Mail is the one connected app TeamHub runs itself
  (`internal/feishu`, `externalsource/feishu.go`): Composio has no Feishu
  toolkit. Every call runs through the owner's own lark-cli on the online
  Computer that runs their active Another Me
  (`store.GetFeishuMailComputerTarget`): TeamHub sends a `feishu_mail` Computer
  tool call through Node Services (`roomagent.CallLocalComputerToolResult`),
  and the Daemon runs lark-cli against the owner's mailbox API paths only.
  TeamHub keeps no Feishu credentials and needs no Feishu app of its own; the
  Feishu app behind lark-cli must enable the mail scopes the Daemon's
  `localtools.FeishuMailScopes` names. The Apps page never shows Feishu Mail,
  not even under Connected: a person shares it by asking their Another Me, whose
  `teamhub apps connect feishu_mail` posts the chat's `connection_auth` card,
  and the account then shows among Another Me's connectors. Connect checks the
  owner's lark-cli: one already logged in with every mail scope needs no page,
  and otherwise the Computer starts a device login named after the upstream and
  keeps its device code, whose Feishu page is the connect URL. The connection's
  pending checks wait on that login, then read the mailbox address as its
  identity. Without an online Computer, lark-cli, or a scope the app enables,
  connecting answers `FEISHU_COMPUTER_OFFLINE`, `LARK_CLI_NOT_INSTALLED`,
  `LARK_CLI_NOT_CONFIGURED` (installed but never set up with a Feishu app) or
  `FEISHU_SCOPES_NOT_ENABLED`, which the Web shows as steps the Human can
  follow. The install and setup commands live only in `internal/feishu`
  (`InstallCommand`, `SetupCommand`) and reach the Web as `command` error
  details. The connection card and the Feishu Mail management dialog check
  and recheck setup through the same account-scoped endpoint. The check neither
  starts a login nor creates a connection. Connect rechecks readiness before
  creating one. A lark-cli that is only logged out is ready to start OAuth. Any other Computer
  failure is logged with the status and detail the Computer sent. Disconnecting leaves the owner's lark-cli login
  alone. While the Computer is offline, polls, syncs and tool calls fail
  without changing the connection, and a listener catches up from its
  watermark later. An Agent tool call does not check the login first: the
  six-hourly reconcile does, and a call that finds it broken fails as not
  active. lark-cli acts as whoever is logged in to it now, so an identified
  connection is bound to its mailbox address: its first mail call of an
  operation reads the logged-in address, and another mailbox refuses every
  call (`feishu.ErrMailboxChanged`) before anything is read or sent and
  expires the connection at its next check. Its Agent tools (`FEISHU_MAIL_*`) run in
  `externalsource/feishu_mail_tools.go` behind
  `agentconnectedapps.WithNativeToolkit`, so admission, confirmation cards and
  operation IDs match Composio's tools; a confirmed send runs on the Computer
  when the card is approved. A Feishu Mail connection imports no mail from
  before it: its snapshot completes empty and the nightly sync reads the inbox
  and sent folders from the connection time on. Its listener polls the inbox
  against a received-time watermark; a backlog larger than one poll reads is
  read on from its page over the next polls, and the watermark moves past it
  only once all of it is read. Email canvases target `gmail`, `outlook` or
  `feishu_mail`. Gmail and Feishu take one RFC 5322 message; Outlook uses
  Graph JSON drafts with CID inline images and attachment upload sessions.
  Outlook updates replace all attachments and invalidate the old source binding
  before the first write, so partial uploads cannot use an old confirmation.
  Graph's empty 202 acknowledges sending without supplying a sent message ID;
  an uncertain send is never replayed automatically. All three share draft
  bindings and delivery receipts.

- Slack imports with thread replies enabled expand history messages with
  replies when their thread ID is absent or matches their message ID.
- Composio requests preserve context cancellation when waiting for headers or
  reading a response body, so callers can distinguish stopped work from an
  upstream transport or response failure.

- Gmail canvas drafts persist their source digest alongside the provider draft ID.
  Preparing and executing a send confirmation both check the current authorized
  canvas against that source; changed recipients, body, or attachments require a
  refreshed draft and a new confirmation. Delivery status and link bookkeeping
  do not change the source digest. Draft saves run one at a time per connection under a
  `gmail_canvas_draft_leases` lease that holds no database connection during
  the upload; a save whose lease expired leaves its draft unbound. A save
  waits at most 30 seconds for the lease, then fails as retryable; a lease a
  crashed process left blocks that connection's saves until it expires
  (10 minutes).
  Large MIME drafts use Gmail resumable uploads in bounded chunks through the
  authenticated proxy, avoiding its request-body limit. Each chunk must be fully
  acknowledged; transport failures do not replay a possibly completed write.
- A Human sends a Gmail canvas from its chat card (`internal/mailcanvas`):
  editing only saves the Document; `POST /v0/documents/{id}/mail` carries the
  source digest of the email the card last showed and queues one River
  delivery that uploads the draft and sends it, refusing a canvas that changed
  since. Each canvas has one `mail_canvas_deliveries` row: a `failed` or
  `unknown` delivery may be sent again or declined (an unknown one only after
  the Human checked Gmail), while `declined` (Don't send) and `sent` are final.
  A rejected or interrupted upload is `failed` (it sent nothing); only an
  interrupted or unconfirmed send becomes `unknown`, which is never replayed
  on its own. Sending an `unknown` delivery again whose earlier Gmail draft
  is gone (404; Gmail deletes a draft once it is sent) fails with a
  may-have-been-sent message and starts a new draft next time; other upload
  errors keep the draft. A delivery that is in flight, `sent` or `unknown`
  blocks Voice Live and Agent sends of that canvas, and an Agent's confirmed
  send of a canvas-bound draft records a `sent` (or `unknown`) row, so the
  card cannot send it again. `GET` reports `sent` whenever the header says so, and
  `can_edit`; only editors may send or decline. While the latest content is
  still rendering these routes answer 503 with `Retry-After`.

- Web search: `internal/websearch` runs Agent searches and page reads through
  Tavily, Brave, Firecrawl and Exa with deployment-wide keys in
  `web_search_keys` (sealed with `TEAMHUB_SECRET_ENCRYPTION_KEY`, read at each
  call) and settings (`default_backend`, `allow_provider_open` default false) in
  `web_search_settings`. Per-Human local search preferences (`enabled`,
  1–7 browser `sources`, `free_sources`, `result_limit`) live in
  `web_local_search_preferences` and 24-hour search tip notice throttles live in
  `web_search_notice_throttles` (migration `00929`); `GET /v0/web-search/backends`
  and `PUT /v0/web-search/local-search` scope reads/writes to the caller's
  Human actor (`tenant_id` rejected with `400` when unrecognized), and
  `POST /api/agent/v1/web/local-search/config` reads preferences or mutates them
  only during a live Human-initiated direct-chat Run (emitting a non-waking
  `web_local_search_updated` Room notice). Retired backends (`duckduckgo`, `you`)
  are removed from active lists and answer `400 invalid_input` with `details.next`;
  persisted retired defaults are treated as unset and cleaned up by migration `00927`.
  TeamHub calls only the providers' fixed API hosts; the CLI reads `direct`
  pages itself. Without a named backend, search picks the chosen default when
  usable else the first usable key (`tavily` → `brave` → `firecrawl` → `exa`).
  Default searches never return `409 search_key_requested`: when no usable
  provider key succeeds and the sponsor Human's `local_search.enabled` is true,
  TeamHub first tries the managed RustXNG metasearch sidecar when `RUSTXNG_URL`
  is configured (L1 SWR cache 3m/15m + detached `singleflight`, circuit breaker
  opening for 30s after 3 consecutive failures with a single half-open probe,
  Unicode script language routing, URL canonicalization + `plainText`/`webURL`
  sanitization + weighted RRF + per-host diversity cap bypassed on `--site`,
  honoring `local_search.limit` when `--limit` is omitted, and a quality gate).
  When `RUSTXNG_URL` is unset or RustXNG misses the quality gate/fails, no
  usable key makes no provider call, includes `details.local_search`, and either
  returns `503 local_search_disabled` (when local search is disabled) or posts
  at most one non-waking `setup_tip` card per Human every 24 hours (suppressed
  when the caller passes `client_fallback_receipt: true`, which instead posts a
  throttled lightweight `web_search_tip` Room notice via
  `POST /api/agent/v1/web/search-notices`) and returns `503 dependency_unavailable`
  with `details.next: ["browser_search"]`; provider failures (quota exhaustion,
  rate limits, unsupported filters, or unavailability) keep their provider
  status/code and details, omitting `details.next` and skipping RustXNG when
  `local_search.enabled` is false.
  Non-waking tip cards never overwrite pending blocking cards and never wake
  any Agent when dismissed, expired, or settled by a key save. Named
  `--backend` and `web connect` keep blocking `search_key` cards (`409
search_key_requested`) with request replay on key save. `include_quota=false`
  lists active backends, `allow_provider_open`, and `local_search` without
  calling providers. AnotherMe onboarding skips the legacy
  `profile_setup_web_search` card (`SetOnboardingWebSearchNeeded` returns false)
  and advances directly from apps to `profile_setup_sources` since local browser
  search works out of the box. Effective Agent resources (`GET /v0/agents/{agentId}/effective-resources`)
  expose usable saved key backend IDs in `web_search_key_backends` and granted
  app keys in `connected_app_keys`. For rolling-deploy and rollback safety,
  `effective_sha256` keeps the legacy digest folding Skills, `connected_apps`,
  `connected_app_keys`, and `web_search_key_backends` (for older Agent Services
  that still bake them into developer instructions), while
  `runtime_effective_sha256` hashes only the Skill digest and deployment-level
  `connected_apps` capability so newer Agent Services deliver per-user app and
  web search key changes via turn context without replacing a live Runtime.
  Execution Contexts persist lightweight SHA-256 prompt delivery watermarks,
  mutually exclusive `*_resend_required` flags, and `confirmed_run_id` coverage
  anchors on `agent_execution_contexts.prompt_delivery_state`
  (`POST /v0/agent-runtime/contexts/prompt-delivery`, fenced by `epoch` and
  `expected_session_revision`, returning `409 CONTEXT_TERMINAL` on terminal
  Contexts), alongside `agent_execution_contexts.last_claimed_run_id` stamped
  atomically by `ClaimLocalRun` (`RecordAgentExecutionContextClaimedRun`); both
  `prompt_delivery_state` and `last_claimed_run_id` are cleared atomically with
  `compaction_state` when `ClearRuntimeSession` clears the session.
  Provider titles and snippets strip HTML with a tokenizer, preserving literal
  comparisons and quoted attribute boundaries. The formatter decodes entities
  once after tokenization and then applies the character limit.
  Signed-in local browser reading is authorized per `(tenant, human, agent,
registrable domain)` in `web_site_authorizations` (migration `00928`):
  `POST /api/agent/v1/web/site-authorizations/check` verifies active grants
  and, when `request_if_missing` is true, posts a blocking `web_site_auth`
  decision card (30-minute TTL; `once` grants expire after 1 hour, `always`
  grants persist until revoked via `GET/DELETE /v0/web-search/site-authorizations`).
  `POST /api/agent/v1/web/site-receipts` records per-Run aggregated
  `web_site_access` Room notices in `web_site_access_receipts`, emitting a
  `message.notice.updated` Room Event in the same transaction when incrementing
  an existing receipt message.

- Delegated Connected App grants (`external_connection_agent_grants.write_policy`)
  enforce a 3-tier confirmation model (`internal/agentconnectedapps/access.go`):
  known reads (`readTools`, Composio `readOnlyHint` without destructive
  hints/verbs, and read-only Linear/GitHub GraphQL queries via
  `LINEAR_RUN_QUERY_OR_MUTATION` and `GITHUB_RUN_GRAPH_QL_QUERY`) run
  immediately, and safe preparatory writes (`directWriteTools`) run unless
  `write_policy` is `always_ask`; rememberable workspace writes
  (`workspaceWriteTools`, plus argument-checked non-delete, non-`force`
  `GITHUB_COMMIT_MULTIPLE_FILES` and non-DELETE `GOOGLECALENDAR_BATCH_EVENTS`)
  follow `write_policy` (`auto` posts a card with `can_remember: true`,
  `always_allow` runs immediately, `always_ask` posts without remember); strict
  actions (`strictConfirmTools`, destructive hints/verbs, and all unlisted
  tools) always require confirmation with `can_remember: false`. Approving a
  rememberable `connector_write` card with `remember: true` updates
  `write_policy` to `always_allow` atomically via
  `SetAgentConnectionWritePolicyInTx` (forward-only: existing pending
  `connector_write` cards are never auto-executed). Approving an already-active
  connection on a `connection_auth` card may pass `remember: true` (signaled by
  `can_remember_active: true`) to grant access and set `write_policy` to
  `always_allow` atomically via `GrantAgentConnectionWithPolicyInTx`, while
  sibling pending `connection_auth` cards settle asynchronously.
  `LookupConnectorWriteDecisionReplay` replays an existing `connector_write`
  card (or rejects mismatched retries with `409 idempotency_conflict`) under
  `X-TeamHub-Operation-Id` even after `write_policy` flips to `always_allow`,
  without reserving or persisting direct executions or read responses. Agents
  can withdraw their own pending `connector_write` or `connection_auth` cards
  via `POST /api/agent/v1/apps/confirmations/withdraw` (CLI:
  `teamhub apps cancel-confirmation`), and an explicit Human Stop
  (`CancelLocalRun`, setting `agent_local_runs.cancellation_requested = true`
  for both `running` and `queued` Runs) synchronously blocks late approval or
  card creation and expires remaining pending `connector_write` cards for that
  Run with `status = 'expired'` and `result.outcome_code`
  (`withdrawn_by_agent` or `stopped_by_user`).
