# TeamHub Agents, Rooms, Documents, and Collaboration

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering feature packages (`imchannel`, `document`), Another Me, starter/general Agents, Tracking Items, Routines, Skills, Context Rooms, generation language, Personal Profile sync, duplicate message guard, activity, background tasks, and presence.

- `internal/<feature>`: business behavior, transactions and data access with
  package tests: `collaboration` (Human Rooms and Messages),
  `agentregistry` (Agents, starter Agents, Skill bindings, Another Me),
  `voice` (voice features), `imchannel` (network IM channel bindings, sealed
  credentials via `secretbox`, server plugin manifests from the channels
  role, owner-bound pairing challenges, and inbound/outbound Another Me
  routing), and the older feature packages. Local pairing reserves a single
  owner/provider slot and a sealed cleanup record before contacting the
  Computer. Confirmation consumes both in the binding write. Lock the
  Computer before the existing binding and the binding before the pairing,
  including concurrent pause and disconnect operations. Abandoned
  attempts become eligible for cleanup after the pairing deadline, even if
  a start response was lost. Replacing or deleting a binding queues its sealed
  session handle for cleanup, independent of the new binding. Only a successful
  toggle or disconnect cancels pending pairing. Removing a Computer pauses
  its local bindings and retires its pairing reservations in the same transaction.
- `internal/document` owns Library batch moves and trash. The caller supplies
  one view, the expected folder (omitted for root), and 1–500 unique Document
  IDs. Recheck the entire selection in a single transaction. Personal moves
  lock Document rows first, then acquire the full set of Document event locks
  in canonical order before writing placement events. Moving in Shared
  with me only changes the Human's private mappings. Trashing affects the
  originals and must use the same lifecycle as single-Document trash.

- `another_me_background_failures` counts an Another Me's background model
  calls that failed in a row, as the Agent Service reports them; a completed
  call, a change to the Another Me's Computer, workspace grant, Runtime, model,
  or reasoning effort, or a model-source reapply on its Computer deletes the
  row. `GET /v0/tenants/{tenantId}/another-me` carries `background_failure`
  from the third failure on. The `another-me` hint goes out when it appears,
  when its reason changes and when it clears; a higher count alone shows on the
  next fetch. Reason codes TeamHub does not know are stored as `unknown`.
- The Human's default Another Me Agent is named `Linger`. Changing the Human's
  name updates the delegate description, never the Agent's display name.
  A forward migration renames generated names; custom Agent names stay.
  The instruction template describes the delegate's role without overriding
  its display name. Template migrations preserve custom instructions and
  advance only the profile configuration revision.
- Starter Agents (`insertStarterAgent`) and General Agents spawned from Another
  Me or another follower (`CreateSponsorAgent`) set
  `agent_registrations.follows_another_me_runtime = true` while Web-created
  Agents default to `false`. An in-place Runtime update to Another Me
  (`ExecuteTenantAgentUpdate` on the same Computer and workspace grant) syncs
  its idle followers on that placement in the same transaction (skipping busy
  followers without failing Another Me's update, and keeping their follower
  flag so they catch up on a later update). A Computer-wide model-source switch
  (`SwitchComputerRuntime`) preserves the flag and locks Another Me before
  General Agents in `actor_id` order to match `ExecuteTenantAgentUpdate`. An
  explicit Runtime `PATCH` on a follower clears the flag; a stale runtime-only
  `PATCH` whose target Runtime already matches the synced row settles as a
  no-op so concurrent multi-Agent switches do not fail with a revision conflict.

- Tracking Item lists, proactive previews and plan lookups select open items
  regardless of age or due date. Lists and idle review count only enabled
  Routines in active Rooms.
  For outside events TeamHub sends the trimmed summary's Unicode code point
  count in the optional `X-Linger-Event-Summary-Runes` header. The Agent
  Service reserves that space when previewing open items. Without the header
  it reserves 12,000 characters. TeamHub keeps the final wake within 20,000
  characters by marking any truncation inside the event data fences.
  A change to kind, content, due time or due text on an open item, or a status
  change, advances `updated_at`. A vague deadline includes the source date
  and timezone. A citation change alone leaves the clock unchanged.
  Proactive previews and planning use `due_at` when present. Otherwise pair
  `due_text` with its original `source_date` and omit the date if the item
  has no timing words.
  Treat `revision` as an opaque version. Use the value returned by TeamHub
  for the next change. PostgreSQL assigns revisions from a shared sequence
  on creation and versioned writes, including writes from older instances.
  Recreating an item with the same key cannot validate an earlier send.
  A direct AnotherMe Message can name open items at their current revisions.
  Its commit appends only that Message ID to each named item's
  `notified_message_ids`. This leaves the revision and inactivity clock alone.
  A conflict rolls back the entire send. A replay returns the original receipt.
  Closing an item deletes linked Routines and undelivered single-item wakes
  in the same transaction. Only active Rooms receive deletion events.
  Closed IDs reject further edits and scheduling. Quiet plans carry their
  IDs and reload open items before delivery. A legacy plan without IDs
  rebuilds the owner's current open set once per delivery batch. Follow the
  [worker cutover](../../proactive.md#rolling-upgrades) on upgrade and
  rollback. Legacy consumers publish a plan snapshot without rechecking.
  Memory requests plans for committed batches even if a later write fails.
  It sends `close_if_idle` separately so a legacy replica cannot reject other edits.
  TeamHub rechecks the revision, deadline and enabled Routines under lock.
  Notification sends lock the named items before allocating a Room sequence.
  Quiet delivery locks items in ID order and publishes in queue order.
  Memory uses non-key update locks while removing linked Routines so that
  an in-flight scheduled fire can complete its foreign key check.
  Closing an item stops future checks. It does not revoke running Tasks or
  unlinked messages. An explicit link to a closed item fails with
  `tracking_item_conflict`.
  Nightly cleanup repairs leftover schedules and deletes completions after
  three calendar months. Both the legacy `prune` body flag and the
  `X-TeamHub-Prune-Closed` header select this policy. Pocket Note
  retractions delete the item explicitly.
- A Room permits 100 Routines: recurring ones count while they exist, and
  one-shot ones count until they fire. There is no separate one-shot limit.
  Interval Routines store `interval_minutes` (10 to 10080 in 10-minute
  increments), advance on a fixed `dueAt + k * interval` grid without drift or
  catch-up, and skip overlapping scheduled fires while an undelivered quiet
  wake or non-terminal trigger Message from the last 24 hours remains
  unfinished. Agent API, CLI, and Live Voice standardize on `every_n_minutes` +
  `interval_minutes` (and still accept `every_n_hours` + `interval_hours` on
  input for compatibility with older CLI/Desktop builds); Web API keeps
  `every_n_hours` + `interval_hours` for whole-hour intervals and uses
  `every_n_minutes` + `interval_minutes` for non-whole-hour intervals.
  Daily and weekly Routines retain their configured local clock when advancing
  to another date; normalization of a nonexistent clock on a daylight-saving
  transition day must not shift the scheduled hour or weekday on later dates.
  Daily Routines advance to a later occurrence even when a midnight gap
  normalizes the scheduled slot onto the preceding local date.

- Room input acceptance: Runtime State validates canonical
  conversation/targeted agent_runtime inputs atomically with Local Run and cursor.
  Document reads are live-latest and mutations retain CAS. CLI business
  operations use current Agent/resource authority, not Context/Run prerequisites.

- `teamhub task create --skill <name>` selects effective Skills by name.
  Delegation resolves the list under the Skill policy lock and freezes each
  selected manifest's identity, description, and effort in the Task
  generation's run spec. It also stores the highest selected effort there.
  `thinking-effort` takes precedence over `effort` when both are set.
  Uploads validate both fields and store canonical lowercase values with
  `off` stored as `none`. An AlterEgo reads the frozen selection with its
  Execution Context. Skill bindings still govern access to projected files.

- An Agent writes only in its Context Room. To act in another Room, an
  AnotherMe in its direct chat uses Room handoff (`internal/agentroomhandoff`,
  `teamhub room handoff`): TeamHub posts a hidden `agent_runtime` message,
  authored by the Human and mentioning the AnotherMe, in another live Room
  where both are members, and it wakes the AnotherMe's Context there, which
  then speaks for itself. `teamhub message read --list-inboxes` returns each
  authorized Room's display `name` alongside `inbox_id` so AnotherMe can
  resolve a natural-language Room name to `room:<room-id>` before handing off.
  Only a Run whose inputs carry a message the Human
  wrote, or a card they decided, in the direct chat may hand off
  (`X-TeamHub-Run-Id`); proactive wakes, Routines and Task callbacks may not,
  because they often carry outside content. A refusal names its reason in an
  error issue, which the CLI shows the Agent. The handoff body is hidden from the Web timeline but other
  Agents in that Room can read it. Results come back through
  `send_direct_message`. Live in the AnotherMe private chat uses the same
  handoff transaction once the user told it to or said yes, with its active session's
  identity and lease instead of a direct-chat Meta Run. Live-created Rooms
  include the call's Agent through ordinary member admission. Existing groups
  require both members before handoff; a missing Agent is invited explicitly.
  `room_handoffs` binds each request to its Human, AnotherMe, origin and target;
  `handoff_id` continues that request. Agent message history exposes the
  report's `room_handoff` routing metadata to its owning AnotherMe, so text
  follow-ups preserve the same target. Target-room `send_direct_message` reports
  carry `handoff_id` and `handoff_state` (`working`, `waiting_for_user`, or
  `completed`), remain visible in private chat after the call, and wake the
  existing Live task-update stream. Live reads only reports created during
  its private call, scoped to both identities and current target membership.
  `ack_room_reports` records completed speech for restart deduplication;
  interrupted or unspoken updates stay unacknowledged. The private Message is
  the durable fallback, not an audio-heard receipt. Task delegation still
  creates AlterEgo Tasks; it does not perform Room coordination. No additional
  network round trip or file walk is added before `provider_ready`.

- `PUT /v0/account/generation-language` saves an explicit interface language
  for the signed-in Account. A restored device choice only fills an unset
  preference. Profile supplements, activity sync and Another Me's
  `personal-profile show` use the owner's choice (English by default).
  Wiki dispatch sends the Wiki owner's explicit choice to Node Services in
  `X-Linger-Output-Language`. An unset preference leaves Wiki generation in
  the source language. The `memory_source.report_subjects` view exposes
  the same optional choice for new Daily and Weekly reports. An unset
  choice keeps source-language inference. Changing the setting starts
  no jobs or revisions.
  Each generated Profile revision records its output language separately from
  the Account setting. A substantive update preserves unaffected prose if the
  tags match and translates the full Profile if they differ. For an untagged
  revision the same call infers the baseline language. The Agent reads
  `current.language` and `current.translate_on_update` and echoes the selected
  `output_language` on write. Changed prose from older clients that omit this
  tag stays untagged until a later update can infer its language.
  Human Markdown edits, timeline backfills and
  source-only writes preserve the prior tag. No existing revisions are retagged.
  Activity sync permits translation of read-only modules while preserving
  their structure and verified timeline identities. `memory.md` stays English.
  Only new Wiki pages and personal meeting summaries take the owner's current
  setting. Published pages keep their language on subsequent updates.
  Shared Quick Notes use the recording creator's setting at generation time
  for the title, headings and bullets, falling back to the meeting language.
  For `zh-CN`, TeamHub uses Hanconv with the OpenCC T2S dictionaries on new
  Quick Notes before saving. It preserves paired quotations, code and links.
  Reading a recording leaves stored notes and transcripts unchanged.
- Temporary legacy Personal Profile timeline backfill
  (`internal/personalprofile/timeline_backfill.go`) runs a 10-minute sweep over
  online Another Me owners whose current revision has untyped timeline entries
  (excluding human-edited `human-edit-v1` revisions), classifies each entry by
  immutable input index (`keep`/`remove`/`defer`), reconstructs kept entries
  verbatim in Go, and publishes via revision CAS without enqueueing a new
  `personal_profile.memory_sync` job.
- Dual-channel Personal Profile activity sync
  (`internal/personalprofile/activity_sync.go`) runs a 10-minute sweep over
  online Another Me owners (including chat-only owners who have no Profile
  Revision yet once they have at least one `daily`/`weekly`/`rollback`
  `user_memory_revisions` row) with either unsynced `user_memory_revisions`
  (computing the exact net non-profile diff between
  `personal_profile_activity_sync_state.synced_memory_version` and the latest
  `sections` snapshot while subtracting intervening `source = 'profile'`
  transitions so large revisions never drop tail edits, unrelated profile
  syncs preserve pending daily edits, and partial/cross-page rollbacks stay
  accurate) or, for owners with an existing Profile Revision, accumulated
  substantive Human-authored `public.messages` (trimmed UTF-8 length `>= 24`
  bytes, routine threshold `>= 25` messages and `>= 2400` capped bytes, or
  weekly floor `>= 10` messages and `>= 1200` bytes in `(synced_style_at,
newest_at]`, sampled newest first up to `600` bytes/message and `16 KiB`
  total). It merges incremental changes via `KindProfile` structured output
  with deterministic Go preservation guards (preserving `name`, `background`,
  and `preferences` on style-only runs, preserving `writing_style` when no
  Human messages were sampled, and rejecting compaction that drops verified
  `background.timeline` entries without correction evidence) and a compaction
  budget (`target_bytes` `10 KiB`, `max_bytes` `12 KiB`, `<= 3` points per
  non-background module, and empty `background.points`; existing larger
  manual/imported Profiles may shrink or stay within their baseline size). It
  allows partial Profiles (at least one non-empty module; empty modules are
  omitted in rendered Markdown and on the Web Profile page, while the Agent
  full-replace JSON API still requires all five module keys explicitly),
  publishes with `ActivitySyncPromptVersion` (`activity-sync-v1`) and
  `syncMemory = false`, persists durable watermarks in
  `personal_profile_activity_sync_state` even on cold-start `changed = false`
  or name-only seed runs, and advances
  `user_memory_revisions.base_profile_revision_id` under CAS when `memory.md`
  either already points at `baseRevisionID` or lags behind only via earlier
  `activity-sync-v1` revisions (never swallowing pending human edits or Profile
  generations).
- Runtime presentation event reads include the Room ID of a bound output
  Message. An Agent can publish into the Run's Room, its parent, or a Thread
  in the same collaboration Room.
- Same-Run duplicate visible message guard (`internal/messagecreation/duplicate.go`):
  for an Agent send whose `X-TeamHub-Run-Id` resolves to an active `running`
  Local Run in the target collaboration Room (`POST /api/agent/v1/messages/commit`,
  `/api/agent/v1/direct-messages`, and `/api/agent/v1/presentation-sequences`),
  TeamHub acquires a per-`(run_id, room_id)` advisory transaction lock
  (`LockRunMessageDedup`) at transaction start before any `FOR SHARE`/`FOR UPDATE`
  row locks, then after exact idempotency replay checks rejects a new
  invocation whose normalized visible text, mentions, card metadata, and
  resource fingerprints (including native-imported Markdown source versions)
  match an earlier visible conversation Message or pending presentation bubble
  in that same Run and Inbox (including Thread vs parent Room separation) with
  `409 Conflict`, code `duplicate_message`, and optional
  `details.existing_message_id`. Different Runs, different Rooms/Inboxes,
  distinct reply targets, distinct text, or attachment/document/fragment
  differences are not rejected.
- Tenant Room activity (`GET /v0/tenants/{tenantId}/room-activity`,
  `ListRunningRoomIDsForTenantAccount` and `ListFailedRoomIDsForTenantAccount`):
  `running_room_ids` includes both active unreplied Meta Local Runs and visible
  non-quiet `running` background Tasks (delegated Tasks via `origin` room links
  and Voice Live Tasks via `home_room_id`, rolling Thread origins to their
  parent Room, excluding `waiting_for_approval`, and excluding pending Tasks
  whose Local Computer is offline unless an AlterEgo Local Run is already
  `running`). Both `running_room_ids` and `failed_room_ids` enforce active
  Human participation (`room_actor_participating`) and non-deleted Room/Thread
  visibility.
- Background Task live status (`GET /v0/rooms/{roomId}/background-tasks` in
  `internal/collaboration/room_control.go` and `background_task_status.go`):
  each visible (non-quiet) active Task is read with its primary active Local
  Run (executing Run first, otherwise next claimable Run in chat-first arrival
  order) and live presentation events inside one `RepeatableRead` `ReadOnly`
  transaction (`ListRoomVisibleBackgroundTasks` +
  `ListBackgroundTaskRunLiveEvents`). Each summary includes optional `status`
  (`pending`, `queued`, `loading_local_model`, `yielded`,
  `waiting_for_approval`, `waiting_background`, `running`), `active_run_id`,
  `event_ordinal`, `queue_ahead`, `activity_phase`, and `activity_kind`; a
  post-wait activity/plan/output watermark prevents completed steps from
  resurrecting obsolete waiting states. `OfferRuntimePresentationEvents`
  accepts `stage: "yielded"` on `status: "queued"`; `RequeueLocalRun` appends
  an attempt-scoped `queued` status event and republishes status; and visible
  Task Run status/activity/plan changes, `RequeueLocalRun`, and Task execution
  status transitions publish lightweight `room-background-tasks`
  (`InvalidateRoomBackgroundTasks`, registered in `human-events.yaml`) hints to
  every origin/home Room (`ListTaskOriginRoomIDs`, excluding quiet Tasks)
  without adding origin `room_events` rows or locks.
- Computer Use progress screenshots (`POST /api/agent/v1/computer/progress-screenshot`,
  `internal/agentsendmessage/computer_screenshot.go`, `agentauth` action
  `post_computer_screenshot`): accepts one multipart image upload
  (`image/jpeg`, `image/png`, or `image/webp`, up to 5 MiB, verified by magic
  bytes and SHA-256, with server-derived filename and an optional single-line
  plain-text `summary` up to 120 runes that rejects URLs, `@mentions`, and
  Markdown formatting; omitted `summary` posts image-only) from either a Room Meta (`room`) or
  delegated Task (`task`) context without opening `send_message` to Tasks.
  TeamHub locks `agent_registrations FOR UPDATE` before `AuthorizeInTx`
  (preventing `FOR SHARE -> FOR UPDATE` upgrade deadlocks with concurrent `Send`
  or parallel Operations), restricts delivery strictly to the Agent's direct
  chat with its owner/sponsor (rejecting group Rooms, Threads, and non-owner
  chats with `403`, so desktop screenshots never leak to other members or wake
  other Agents), enforces a server-side 10 s minimum interval and
  20-per-10-minute burst cap (`429 rate_limited`), omits Task document bindings
  and `local_run_id`, and publishes an inline image attachment message with
  `continues=true`.
- Room presence (`POST /v0/rooms/{roomId}/presence`) accepts an optional JSON
  body `{"intent": "browse" | "compose"}` (default `"browse"` when the body or
  `intent` field is omitted, `400 INVALID_REQUEST` on malformed JSON, unknown
  fields, or empty/null/unknown intent). `compose` uses a separate per-process
  throttle (`roomComposePresence`) so active drafting penetrates the 15-second
  browse throttle without affecting `roomPresence.recentlyPresent` /
  `presentFor`, emits cursorless `realtime.ContextPrepareComposeKind`
  (`context.prepare.compose`, keeping `Notification` fields unchanged for
  rolling deploys) only when the Room has exactly one matched recipient and one
  preparable Context (multi-Agent Rooms downgrade to browse-only
  `ContextPrepareKind` even if only one Agent is active/preparable), and
  streams SSE `event: context.prepare` with
  `{"context_key": ..., "warm_prefix": true}`.
  `openDirectRoom` (`POST /v0/tenants/{tenantId}/direct-rooms`) also triggers
  best-effort presence prewarm without polluting `roomPresence` push
  suppression: `201 Created` sends `RoomPresenceIntentCompose` throttled on
  `roomComposePresence`, and `200 OK` sends browse-only
  `PrepareRoomPresenceContexts` throttled on `directRoomOpenPresence` when
  `!roomPresence.presentFor(accountID, roomID, now)`, forgetting the throttle
  key on error or when `sent == 0`.
