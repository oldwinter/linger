# Anarlog Wave 2 Backend & Desktop Contract

- **Status**: Sections B1, B2, and B3 frozen for Wave 2 Track A (`PR-W2-A1` Meeting Full-Lifecycle UI, `PR-W2-A2` Global Dictation UI, `PR-W2-A3` OS Call Auto-Detection & Countdown Banner); all three Section B1 delivery slices sharing dedicated migration `01064` are complete (**Slice 1A**: SQL `01064` + recurring series linkage/history + summary-config/template/preferences compatibility & lock-order hardening; **Slice 1B**: 0-SQL pre-meeting brief synthesis & idempotent replay authorization; **Slice 2**: 0-SQL Resume Listening continuations, `#1937` multi-segment audio clip export, 6-tier audio retention sweeper, and confirmed re-transcription).
- **Scope**: 100% clean-room LingerX implementation on Electron (`apps/desktop`), TeamHub (`apps/teamhub`), Node Services (`apps/node-services`), and Voice Runtime (`apps/voice-runtime`). Zero code, assets, or patterns from non-MIT proprietary trees.

---

## Section B1: Meeting Full-Lifecycle Closure (`PR-W2-B1` — Complete Across Slices 1A, 1B, and 2)

- **Status**: Complete and frozen for `PR-W2-A1` (AN6: recurring series linkage & history, pre-meeting brief preparation, Resume Listening multi-segment continuation + real `#1937` audio clip export, 6-tier local raw-audio retention with `forever` default and honest failure diagnostics, and confirmed idempotent re-transcription).
- **3-PR Delivery Breakdown (All 3 Slices Complete)**:
  - **Slice 1A (Complete — SQL `01064`)**:
    - Full Anarlog W2-B1 schema migration: [01064_anarlog_meeting_lifecycle_lingerx.sql](../apps/teamhub/migrations/01064_anarlog_meeting_lifecycle_lingerx.sql)
    - SQLC queries: [meeting_lifecycle_lingerx.sql](../apps/teamhub/internal/store/queries/meeting_lifecycle_lingerx.sql), [meeting_workspace_lingerx.sql](../apps/teamhub/internal/store/queries/meeting_workspace_lingerx.sql), [voice_settings.sql](../apps/teamhub/internal/store/queries/voice_settings.sql) (read-only `SELECT`/`RETURNING` schema sync preserving `DEFAULT 'forever'`)
    - Artifact metadata existence check: [storage.go](../apps/teamhub/internal/artifact/storage.go) (`ExistenceObjectStore.Exists` via `os.Lstat`, zero file reads)
    - Domain services: [series.go](../apps/teamhub/internal/meetingworkspace/series.go), [summary_config_confirm.go](../apps/teamhub/internal/meetingworkspace/summary_config_confirm.go), [service.go](../apps/teamhub/internal/meetingworkspace/service.go), [agent_preferences_ops.go](../apps/teamhub/internal/meetingworkspace/agent_preferences_ops.go), [agent_template_delete_ops.go](../apps/teamhub/internal/meetingworkspace/agent_template_delete_ops.go)
    - HTTP handlers & routes: [handlers_meeting_lifecycle_lingerx.go](../apps/teamhub/internal/app/handlers_meeting_lifecycle_lingerx.go), [handlers_meeting_workspace_lingerx.go](../apps/teamhub/internal/app/handlers_meeting_workspace_lingerx.go), [feature_meeting_workspace_lingerx.go](../apps/teamhub/internal/app/feature_meeting_workspace_lingerx.go), [routes_public.go](../apps/teamhub/internal/app/routes_public.go)
    - OpenAPI & CLI parity: [meeting-workspace-lingerx.yaml](../contracts/openapi/components/meeting-workspace-lingerx.yaml), [teamhub-public-meeting-workspace-lingerx.yaml](../contracts/openapi/paths/teamhub-public-meeting-workspace-lingerx.yaml), [teamhub-api.openapi.yaml](../contracts/openapi/teamhub-public/teamhub-api.openapi.yaml), [registry.yaml](../contracts/cli-parity/registry.yaml)
  - **Slice 1B (Complete — 0-SQL)**:
    - On-demand and scheduled pre-meeting brief synthesis (`POST /v0/tenants/{tenantId}/meetings/pre-brief`), read-only Personal Wiki attendee context matching with unified Go Unicode NFC/whitespace/case normalization over the uncapped owner corpus, `<untrusted_meeting_evidence>` prompt boundary neutralization, Air-Gap/local-only enforcement, lease-bound work context cancellation with fail-closed pre-call revalidation, and idempotent replay re-authorization ([pre_brief_evidence.go](../apps/teamhub/internal/meetingworkspace/pre_brief_evidence.go), [pre_brief_reservation.go](../apps/teamhub/internal/meetingworkspace/pre_brief_reservation.go), [pre_brief_synthesis.go](../apps/teamhub/internal/meetingworkspace/pre_brief_synthesis.go), [prompt.go](../apps/teamhub/internal/meetingworkspace/prompt.go)).
  - **Slice 2 (Complete — 0-SQL)**:
    - Resume Listening continuation capture & per-requester source re-authorization/redaction ([resume_capture.go](../apps/teamhub/internal/meetingworkspace/resume_capture.go), [transcript.go](../apps/teamhub/internal/meetingworkspace/transcript.go), [agent_ops.go](../apps/teamhub/internal/meetingworkspace/agent_ops.go)), `#1937` multi-segment WAV+VTT audio clip export ([transcript.go](../apps/teamhub/internal/meetingworkspace/transcript.go)), creator-owned River audio retention sweeper with bounded-batch non-audio filtering and snapshot-fenced reconciliation ([audio_retention.go](../apps/teamhub/internal/meetingworkspace/audio_retention.go), [maintenance_jobs.go](../apps/teamhub/internal/app/maintenance_jobs.go)), confirmed re-transcription with lease-fenced reservation and bounded archive STT chunking ([retranscribe.go](../apps/teamhub/internal/meetingworkspace/retranscribe.go), [retranscribe_blocks.go](../apps/teamhub/internal/voicemedia/retranscribe_blocks.go)), 6-tier `voice-settings` policy mutation & non-overwriting package import ([voice_settings.go](../apps/teamhub/internal/voice/voice_settings.go), [handlers_voice_settings.go](../apps/teamhub/internal/app/handlers_voice_settings.go), [service_workspace.go](../apps/teamhub/internal/agentpackage/service_workspace.go)), and Memory effective transcript internal fetch with `X-Content-SHA256` verification ([routes_internal.go](../apps/teamhub/internal/app/routes_internal.go), [handlers_meeting_lifecycle_lingerx.go](../apps/teamhub/internal/app/handlers_meeting_lifecycle_lingerx.go), [recording-collector.ts](../apps/node-services/src/memory/recording-collector.ts), [teamhub-content.ts](../apps/node-services/src/memory/teamhub-content.ts)).

### B1.1 Migration `01064_anarlog_meeting_lifecycle_lingerx.sql` Schema Summary

Reversible Goose migration (`-- +goose Up` / `-- +goose Down`, sequential after `01063_memory_report_subjects.sql`; shipped in full in Slice 1A so both Slice 1B and Slice 2 require zero SQL migrations):

| Table                                     | Columns / Objects Added                                                                                                                                                                                                                                                                                                        | Defaults & Key Constraints                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public.voice_settings`                   | `audio_retention_policy text NOT NULL`                                                                                                                                                                                                                                                                                         | `DEFAULT 'forever'`; `CHECK (audio_retention_policy IN ('dont_save', '1d', '3d', '7d', '30d', 'forever'))` (zero silent deletion on upgrade)                                                                                                                                                                     |
| `public.meeting_workspace_preferences`    | `auto_prepare_meeting_briefs boolean NOT NULL`                                                                                                                                                                                                                                                                                 | `DEFAULT true` (user-toggleable)                                                                                                                                                                                                                                                                                 |
| `public.meeting_series_template_defaults` | `default_folder_id text NULL`                                                                                                                                                                                                                                                                                                  | Optional owner Library folder ID (`<= 64` chars), validated against active `public.document_placements` folders owned by `(tenant_id, owner_actor_id)`                                                                                                                                                           |
| `public.capture_sessions`                 | `calendar_series_id`, `calendar_series_version`, `calendar_series_updated_at`, `base_timeline_duration_ms`, `audio_deleted_at`, `audio_deletion_last_error`, `audio_deletion_failed_at`, `audio_deletion_next_retry_at`, `audio_deletion_attempts`, `audio_deleted_object_keys`, `retranscribe_count`, `last_retranscribed_at` | `CHECK (calendar_series_version >= 0)`; `CHECK (audio_deleted_at IS NULL OR (audio_deletion_last_error IS NULL AND audio_deletion_failed_at IS NULL AND audio_deletion_next_retry_at IS NULL))`; partial indexes `capture_sessions_tenant_series_created_idx` and `capture_sessions_audio_retention_pending_idx` |
| `public.meeting_pre_briefs`               | Persisted pre-meeting briefs (`headline`, `brief_markdown`, `sections`, `suggested_agenda`, `open_action_items`, `attendee_context`, `source_capture_ids`, `generation_mode`, `model_name`, `trigger_kind`, `skipped`, `skip_reason`, `request_hash`)                                                                          | Scoped to `(tenant_id, owner_actor_id, calendar_series_id)`; `generation_mode IN ('local_llm', 'runtime_llm', 'deterministic')`; `trigger_kind IN ('on_demand', 'scheduled')`; hash cache index `meeting_pre_briefs_owner_series_hash_idx`                                                                       |
| `public.meeting_capture_segments`         | Monotonic Resume Listening continuation segments (`segment_index >= 1`, `status`, `timeline_offset_ms`, `duration_ms`, server-derived immutable `audio_*` metadata, `audio_deleted_at`, `transcript_segments`)                                                                                                                 | `UNIQUE (meeting_capture_session_id, segment_index)`; partial unique indexes `meeting_capture_segments_one_active_idx`, `meeting_capture_segments_continuation_uniq_idx`, and `meeting_capture_segments_audio_doc_ver_uniq_idx`                                                                                  |
| `public.voice_transcript_segments`        | `capture_segment_id text NULL` FK to `public.meeting_capture_segments(id)`                                                                                                                                                                                                                                                     | Explicit immutable segment identity preventing conflation with runtime restart `media_epoch` values                                                                                                                                                                                                              |
| `memory_source.meeting_summary_inputs`    | Updated view join (`COALESCE(cfg.calendar_series_id, capture.calendar_series_id)`) + appended `transcript_revision_version`, `capture_retranscribe_count`, `continuation_segment_count`, `effective_transcript_updated_at`                                                                                                     | Preserves `01060`/`01062` `memory_source.subject_recordings` and `capture.hidden_at IS NULL` plus all existing Wave 1 + B2 columns and order; appended effective-transcript version metadata (`::timestamptz`) supports Memory refresh                                                                           |

### B1.2 Public HTTP Endpoints (Tenant-Scoped & Authz-Enforced)

JSON write routes that accept arbitrary user text (`POST .../meetings/pre-brief`, `PUT .../meetings/{meetingId}/series`, `PUT .../me/meetings/preferences`, `POST/PATCH .../me/meetings/templates`, `POST .../meetings/{meetingId}/resume-capture`, `POST .../meetings/{meetingId}/resume-capture/{segmentId}/complete`) apply `rejectJSONNUL(1<<20)` middleware (while ID/enum-only write routes such as `PUT .../me/meetings/series-defaults/{calendarSeriesId}`, `PUT .../me/meetings/templates/{templateId}/favorite`, `POST .../audio-export`, and `POST .../retranscribe` enforce strict JSON decoding + schema validation). All routes enforce tenant membership + capture/owner authorization (`404` on cross-tenant or unauthorized access, `403` on revoked pre-brief replay or unauthorized bound continuation sources).

| Method & Path                                                                          | OperationId                      | Slice    | Idempotency                                                     | Purpose                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | -------------------------------- | -------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v0/tenants/{tenantId}/meetings/series/{seriesId}`                                | `getMeetingSeriesHistory`        | Slice 1A | Safe read                                                       | Reverse-chronological paginated meeting history (`cursor`, `limit` 1..100 default 20) + inherited `series_defaults` (`template_id`, `length_mode`, `default_folder_id`); `has_audio_retained` derived strictly from verified audio objects |
| `PUT /v0/tenants/{tenantId}/meetings/{meetingId}/series`                               | `setMeetingSeries`               | Slice 1A | Idempotent PUT                                                  | Associate or clear `calendar_series_id` on a meeting; returns inherited `series_default_template_id`, `series_default_length_mode`, `series_default_folder_id`                                                                             |
| `POST /v0/tenants/{tenantId}/meetings/pre-brief`                                       | `generateMeetingPreBrief`        | Slice 1B | Optional `Idempotency-Key` header or `idempotency_key` body     | On-demand or scheduled pre-meeting brief synthesized from latest 3–5 published series summaries, open structured action items, and read-only Personal Wiki attendee context; re-authorizes all cached sources on every replay              |
| `POST /v0/tenants/{tenantId}/meetings/{meetingId}/resume-capture`                      | `resumeMeetingCapture`           | Slice 2  | **Required** `Idempotency-Key` header or `idempotency_key` body | Starts (or atomically completes with `complete: true`) continuation segment `N >= 1` on a finalized, transcript-completed, audio-retained, non-archived meeting                                                                            |
| `POST /v0/tenants/{tenantId}/meetings/{meetingId}/resume-capture/{segmentId}/complete` | `completeResumedMeetingCapture`  | Slice 2  | **Required** `Idempotency-Key` header or `idempotency_key` body | Seals an active continuation segment using server-derived capture-bound audio metadata, merges transcript chronologically into the same meeting, and respects `auto_summarize_meetings`                                                    |
| `GET /v0/tenants/{tenantId}/meetings/{meetingId}/audio-retention`                      | `getMeetingAudioRetentionStatus` | Slice 2  | Safe read                                                       | Returns active `policy`, `audio_retained`, `audio_deleted_at`, honest failure fields (`audio_deletion_last_error`, `audio_deletion_failed_at`, `audio_deletion_attempts`), and accurate per-segment retention                              |
| `POST /v0/tenants/{tenantId}/meetings/{meetingId}/audio-export`                        | `exportMeetingAudioClip`         | Slice 2  | Safe derived export                                             | Real `#1937` multi-segment WAV + WebVTT clip export resolving disjoint `[start_offset_ms, end_offset_ms)` ranges across immutable segment 0..N audio objects without mutating stored recordings                                            |
| `POST /v0/tenants/{tenantId}/meetings/{meetingId}/retranscribe`                        | `retranscribeMeeting`            | Slice 2  | **Required** `Idempotency-Key` header or `idempotency_key` body | Re-transcribes 100% of retained segment raw audio via bounded `<=25s`/`<=55s+2s` recovery chunking + `custom_vocabulary` & `spoken_languages`; requires `confirm_replace_transcript: true`                                                 |

Internal workload endpoint (Slice 2, Memory service credential):

- `GET /v0/memory/fetch_session/tenants/{tenantId}/captures/{captureSessionId}/transcript?owner_actor_id=...` (`fetchEffectiveMeetingTranscript`): streams the owner's authoritative effective meeting transcript with `ETag` and `X-Content-SHA256`.

Backward-compatible optional fields extended on existing Wave 1 / Voice endpoints (omitted from legacy `required` lists so existing `@linger/web` callers compile with 0 edits):

- **Slice 1A**:
  - `GET/PUT /v0/tenants/{tenantId}/me/meetings/preferences`: `auto_prepare_meeting_briefs` (`boolean`, default `true`).
  - `GET /v0/tenants/{tenantId}/me/meetings/templates`: returns the template list plus `series_defaults[]` (each carrying optional `default_folder_id`); `POST /v0/tenants/{tenantId}/me/meetings/templates` (`201`): creates and returns a single custom template; `PUT /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}`: sets optional `default_folder_id` (`Id | null`).
- **Slice 2**:
  - `GET/PUT/PATCH /v0/tenants/{tenantId}/voice-settings`: `audio_retention_policy` (`"dont_save" | "1d" | "3d" | "7d" | "30d" | "forever"`, default `"forever"`).
  - `GET /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript`: `capture_segment_index` on each `MeetingTranscriptSegment` and `capture_segments[]` on `MeetingTranscriptWorkspace`.

### B1.3 Idempotency, Status Codes & Error Envelopes

- **Idempotency Key Format (Slice 1B & Slice 2)**: `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`, accepted via `Idempotency-Key` HTTP header or JSON body `idempotency_key` (if both are supplied they must match, else `400 INVALID_IDEMPOTENCY_KEY`). Keys are atomically reserved in PostgreSQL BEFORE invoking any model/STT provider and transitioned to `completed` atomically inside the business commit transaction. Reusing a key with a differing payload (including differing `scheduled_for` or `output_language` on pre-briefs) returns `409 IDEMPOTENCY_KEY_REUSED`.
- **Pre-Brief Replay Visibility Invariant (Slice 1B)**: On EVERY idempotent or hash-cache replay of `POST /v0/tenants/{tenantId}/meetings/pre-brief` (both immediate cache hits and concurrent race-winner replays), TeamHub re-authorizes EVERY `source_meeting_ids[]` entry (and `target_meeting_id` when supplied) against the current requester using the unified `#3194` visibility + personal-hide SQL predicate before returning cached output. If ANY source meeting or target meeting is no longer visible (departed room, rejoined after meeting timestamp, room deleted/deleting, personally hidden, or suspended/offboarded actor), TeamHub rejects the replay fail-closed (`403 FORBIDDEN` or `404 MEETING_NOT_FOUND`) with zero additional synthesis calls and zero stale prose leaked.
- **Canonical Error Status Codes**:
  - `400 INVALID_IDEMPOTENCY_KEY`: missing (where required), malformed, empty/whitespace, multi-header, or mismatched idempotency key.
  - `400 CONFIRMATION_REQUIRED`: `POST .../retranscribe` called without `confirm_replace_transcript: true`.
  - `400 INVALID_TRANSCRIPT_EDIT`: invalid transcript edit payload or cross-segment merge attempt across capture segment boundaries.
  - `403 FORBIDDEN`: post-revocation pre-brief idempotency replay when any cached source meeting is no longer visible to the requester, or continuation capture binding/completion referencing a source capture/document not authorized for the current requester.
  - `403 AIRGAP_BLOCKED`: cloud STT re-transcription requested while Air-Gap / enterprise cloud block is active.
  - `404 MEETING_NOT_FOUND`: unknown, cross-tenant, unauthorized, departed/rejoined pre-floor, or hidden target capture/folder.
  - `409 MEETING_ARCHIVED`: attempting to mutate series linkage, resume capture, or retranscribe on an archived/hidden meeting.
  - `409 MEETING_CAPTURE_IN_PROGRESS`: attempting to start a second concurrent continuation segment or retranscribe while a capture or continuation segment is active (`recording` / `finalizing`).
  - `409 AUDIO_NOT_RETAINED`: attempting to resume capture, export audio clips, or retranscribe when required raw audio has been deleted, is missing from storage, or is not retained.
  - `409 MEETING_TRANSCRIPT_CONFLICT`: optimistic CAS or concurrent transcript/segment mutation detected during re-transcription commit.
  - `409 IDEMPOTENCY_KEY_REUSED`: idempotency key reused with a differing request payload.
  - `409 IDEMPOTENCY_IN_PROGRESS` (with `Retry-After` header): bounded wait expired while an active live worker holds the reservation for the same key and request hash.
  - `503 STT_PROVIDER_UNAVAILABLE`: no configured local or cloud STT provider is available for re-transcription.

### B1.4 Privacy, Air-Gap, Lock-Order & Verification Invariants

1. **Zero Private Memo Leakage**: Neither `GET .../series/{seriesId}` (Slice 1A) nor `POST .../pre-brief` (Slice 1B) ever reads `public.meeting_memos` or exposes any memo-fused summary (`last_summary_memo_fused = true` or `quick_notes_memo_fused = true`) title or excerpt to ANY viewer (including the creator). Personal Wiki attendee context (Slice 1B) is strictly read-only, scoped to `(tenant_id, owner_actor_id)`, and matches explicit bindings or unambiguous exact titles / final slug segments only (never substring directory prefixes).
2. **Air-Gap / Local-Only Safety (Slice 1B)**: When Air-Gap, enterprise cloud block, or `local_only: true` is active, `POST .../pre-brief` sets `offline_enforced: true` and NEVER invokes cloud/runtime LLMs or external web search (using strictly local loopback or deterministic synthesis even if local loopback fails). All untrusted prior summaries, action items, meeting titles, attendee names, and Personal Wiki excerpts are wrapped in `<untrusted_meeting_evidence>` envelopes with CDATA/tag/control-char breakout neutralization.
3. **Strict Global Lock Discipline (Zero Deadlocks)**:
   - **Slice 1A (Series & Summary Config Confirmation)**: `SetMeetingSeries`, `ConfirmWebSummaryConfig`, and `ConfirmAgentSummaryConfig` ALL follow one strict total lock order: `meeting_summary_templates (FOR SHARE, custom Web template only)` -> `capture_sessions (FOR NO KEY UPDATE via LockCaptureSeriesStateForUpdate or non-key UPDATE)` -> `LockMeetingSummaryConfig` (advisory lock) -> `meeting_summary_configs`. Acquiring `capture_sessions (FOR NO KEY UPDATE)` BEFORE `LockMeetingSummaryConfig` across all three writers eliminates the AB/BA foreign-key `FOR KEY SHARE` deadlock cycle (`40P01`) on first confirm when no `meeting_summary_configs` row exists yet.
   - **Slice 2 (Retention, Continuation & Re-transcription)**:
     - **Resume Capture (`resume-capture` & `complete`)**: Acquires `idempotency.Lock` -> `capture_sessions (FOR UPDATE)` (plus target `meeting_capture_segments (FOR UPDATE)` on two-step completion), re-validating effective bound audio source authorization for the current requester inside the lock and forbidding cross-source field mixing before mutating segment or transcript state. Unauthorized continuation sources are redacted completely (empty filename/document/version/object metadata, `audio_retained: false`) on transcript and resume segment responses.
     - **Re-transcription (`retranscribe`)**: Reserves an owner-token-fenced idempotency lease before invoking STT (renewing during bounded chunked transcription), then acquires `idempotency.Lock` -> `capture_sessions (FOR UPDATE)` -> batch `meeting_capture_segments (FOR UPDATE)` on commit to enforce strict CAS + contiguous segment coverage while preserving `public.meeting_memos` untouched.
     - **Audio Retention Sweep & Voice Policy**: Policy switches (`voice.Service.UpdateVoiceSettings`), workspace voice-settings imports (`agentpackage.Service`, non-overwriting), and retention sweeps/reconciliation serialize on the per-`(tenant, account)` advisory lock (`voice_audio_retention_policy:<tenant>:<account>`) -> `capture_sessions (FOR UPDATE)` -> batch `meeting_capture_segments (FOR UPDATE)`. Deletion flags (`audio_deleted_at`, `audio_deleted_object_keys`, `audio_deletion_last_error`, `audio_deletion_failed_at`, `audio_deletion_next_retry_at`, `audio_deletion_attempts`) are maintained strictly by the retention sweep (`audio_deleted_at IS NULL` until 100% of verified creator-owned raw-audio objects are deleted). Sweeps filter non-audio/unverified document rows before `LIMIT 200` to prevent batch starvation, never delete independent continuation captures or other creators' audio documents under a different creator's retention policy, and snapshot originally locked segments before detached reconciliation so newly started continuation segments are never prematurely marked deleted.
4. **Verified Retained Audio (`has_audio_retained`)**: `GET .../series/{seriesId}` (Slice 1A) and `GET .../audio-retention` / `GET .../transcript` (Slice 2) compute retained-audio state strictly from verified retained raw audio objects (`capture.audio_deleted_at IS NULL`, active `audio/*` `capture_media_outputs` or non-transcript active `audio/*` `document_versions` not in `audio_deleted_object_keys`, verified via cheap `artifact.ExistenceObjectStore.Exists` metadata lookup with zero file-body reads / zero SHA-256 hashing when configured, propagating operational I/O errors). Non-audio documents (`text/markdown`), deleted/missing audio objects, and `duration_ms > 0` alone always yield `has_audio_retained: false`.

### B1.5 Track A1 (`PR-W2-A1`) Integration Checklist (All Endpoints Live)

- **Settings > Meetings** (Slice 1A): Bind `auto_prepare_meeting_briefs` toggle (default `true`) to `GET/PUT /v0/tenants/{tenantId}/me/meetings/preferences` and optional `default_folder_id` on `PUT /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}`.
- **Meeting Detail & Series Drawer** (Slice 1A): Render recurring series history via `GET /v0/tenants/{tenantId}/meetings/series/{seriesId}` and bind series association via `PUT /v0/tenants/{tenantId}/meetings/{meetingId}/series` (template/length defaults inherit even before any explicit summary config row exists).
- **Pre-Meeting Brief Cards** (Slice 1B): Render on-demand and scheduled Pre-Meeting Brief cards via `POST /v0/tenants/{tenantId}/meetings/pre-brief` (showing `offline_enforced` badge when local/offline).
- **Settings > Voice** (Slice 2): Bind 6-tier `audio_retention_policy` selector (`dont_save | 1d | 3d | 7d | 30d | forever`, default `forever`) on `GET/PATCH /v0/tenants/{tenantId}/voice-settings`.
- **Meeting Detail Lifecycle Actions** (Slice 2): Resume Listening (`POST .../resume-capture`, `POST .../resume-capture/{segmentId}/complete`), `#1937` multi-segment WAV+VTT clip export (`POST .../audio-export`), audio retention status & retry banner (`GET .../audio-retention`), and confirmed re-transcription (`POST .../retranscribe`).

---

## Section B2: Electron System-Wide Cross-App Offline Global Dictation Capsule (`PR-W2-B2` — Frozen)

- **Status**: Frozen for `PR-W2-A2` (`Settings > Voice` Global Dictation panel & live test box)
- **Source-of-Truth Files**:

- Shared API & IPC contract: [global-dictation-api.ts](../apps/desktop/src/shared/global-dictation-api.ts)
- Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)
- Main-process controller & guards: [controller.ts](../apps/desktop/src/main/global-dictation-lingerx/controller.ts)
- Origin-checked IPC handlers: [ipc.ts](../apps/desktop/src/main/global-dictation-lingerx/ipc.ts)
- Shortcut validation & reserved denylist: [shortcut-policy.ts](../apps/desktop/src/main/global-dictation-lingerx/shortcut-policy.ts)
- Non-activating bottom-center capsule geometry: [capsule-window.ts](../apps/desktop/src/main/global-dictation-lingerx/capsule-window.ts)
- Local-first ASR & cloud attribution client: [asr-client.ts](../apps/desktop/src/main/global-dictation-lingerx/asr-client.ts)
- Platform secure-input probes & injector: [platform-probes.ts](../apps/desktop/src/main/global-dictation-lingerx/platform-probes.ts)
- RAM-only zeroizable fallback buffer: [memory-buffer.ts](../apps/desktop/src/main/global-dictation-lingerx/memory-buffer.ts)

### B2.1 Preload Surface (`window.lingerDesktop.globalDictation`)

Exposed exclusively to the authenticated main-frame LingerX SPA through the sandboxed Desktop preload (`contextBridge.exposeInMainWorld("lingerDesktop", ...)`). All main-SPA calls pass through `DesktopIpcModule`'s origin + `mainFrame` check and `rejectForbiddenKeys(...)`.

```ts
export interface DesktopGlobalDictationApi {
  getSettings(): Promise<GlobalDictationSettings>;
  updateSettings(
    patch: GlobalDictationSettingsPatch,
  ): Promise<GlobalDictationSettings>;
  getState(): Promise<GlobalDictationStateSnapshot>;
  subscribeState(
    listener: (state: GlobalDictationStateSnapshot) => void,
  ): () => void;
  startTestSession(): Promise<GlobalDictationActionResult>;
  stopTestSession(): Promise<GlobalDictationActionResult>;
  cancelSession(): Promise<GlobalDictationActionResult>;
  copyLastDictation(): Promise<GlobalDictationCopyResult>;
  clearLastDictation(): Promise<GlobalDictationStateSnapshot>;
  openAccessibilitySettings(): Promise<GlobalDictationPermissionActionResult>;
  setPreviewExpanded(expanded: boolean): Promise<GlobalDictationStateSnapshot>;
}
```

### B2.2 Electron IPC Channels

#### Main-Window SPA Channels (`GLOBAL_DICTATION_IPC`)

| Preload Method                                 | IPC Channel                                    | Direction          | Input Validation                                                            |
| ---------------------------------------------- | ---------------------------------------------- | ------------------ | --------------------------------------------------------------------------- |
| `globalDictation.getSettings()`                | `global-dictation.get-settings`                | `invoke`           | None                                                                        |
| `globalDictation.updateSettings(patch)`        | `global-dictation.update-settings`             | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys` + reserved shortcut denylist |
| `globalDictation.getState()`                   | `global-dictation.get-state`                   | `invoke`           | None                                                                        |
| `globalDictation.subscribeState(listener)`     | `global-dictation.state.event`                 | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin                       |
| `globalDictation.startTestSession()`           | `global-dictation.start-test-session`          | `invoke`           | None                                                                        |
| `globalDictation.stopTestSession()`            | `global-dictation.stop-test-session`           | `invoke`           | None                                                                        |
| `globalDictation.cancelSession()`              | `global-dictation.cancel-session`              | `invoke`           | None                                                                        |
| `globalDictation.copyLastDictation()`          | `global-dictation.copy-last-dictation`         | `invoke`           | None                                                                        |
| `globalDictation.clearLastDictation()`         | `global-dictation.clear-last-dictation`        | `invoke`           | None                                                                        |
| `globalDictation.openAccessibilitySettings()`  | `global-dictation.open-accessibility-settings` | `invoke`           | None                                                                        |
| `globalDictation.setPreviewExpanded(expanded)` | `global-dictation.set-preview-expanded`        | `invoke`           | `z.boolean()`                                                               |

#### Isolated Floating Capsule Window Channels (`GLOBAL_DICTATION_CAPSULE_IPC`)

Strictly scoped to the non-focusable `app://global-dictation/` BrowserWindow (`linger-global-dictation` non-persistent partition, strict CSP, zero network permissions, sender + mainFrame checked):

| Channel                                  | Direction         | Purpose                                                    |
| ---------------------------------------- | ----------------- | ---------------------------------------------------------- |
| `global-dictation.capsule.state.event`   | `main -> capsule` | Renders live preview, elapsed timer, and cloud/local badge |
| `global-dictation.capsule.toggle-expand` | `capsule -> main` | Toggles compact vs expanded preview capsule height         |
| `global-dictation.capsule.cancel`        | `capsule -> main` | Cancels active dictation without injecting partial text    |
| `global-dictation.capsule.copy-last`     | `capsule -> main` | Copies RAM-buffered fallback text to OS clipboard          |

### B2.3 Settings Schema, Defaults & Reserved Shortcut Denylist

Persisted in `<userData>/config.json` under optional `globalDictation` (non-sensitive preferences only — dictated text and `custom_vocabulary` are never persisted here).

| Field                | Type                             | Default                          | Validation Rules                                                                                                                                                                                                          |
| -------------------- | -------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `boolean`                        | `false`                          | Default disabled on install/upgrade to avoid disturbing users. Setting `false` immediately zeroizes RAM buffer.                                                                                                           |
| `mode`               | `"hold_to_talk" \| "hands_free"` | `"hold_to_talk"`                 | Strict enum.                                                                                                                                                                                                              |
| `shortcut`           | `string \| null` (in patch)      | `"CommandOrControl+Alt+Shift+D"` | Passing `null` resets to default. Non-empty, `<= 64` chars, no whitespace/control chars, requires a primary modifier (not Shift alone), no duplicate canonical modifiers, and fails closed against reserved OS shortcuts. |
| `livePreviewEnabled` | `boolean`                        | `true`                           | Controls whether interim ASR preview text renders while listening.                                                                                                                                                        |
| `autoInject`         | `boolean`                        | `true`                           | When `false`, skips OS text injection and retains the final transcript in the RAM-only copy fallback.                                                                                                                     |

Unknown fields and forbidden keys (`__proto__`, `constructor`, `prototype`) are rejected fail-closed.

#### Reserved Shortcuts (Fail-Closed `RESERVED_SHORTCUT`)

Canonical modifier normalization expands `CommandOrControl`/`CmdOrCtrl` against both `command` and `control`, `Cmd` to `command`, `Ctrl` to `control`, `Option` to `alt`, and `Meta` to `super`. The following bindings are always rejected:

- Spotlight / IME / Launchers: `Cmd+Space`, `Command+Space`, `Ctrl+Space`, `Control+Space`, `CommandOrControl+Space`, `Alt+Space`, `Option+Space`, `Super+Space`
- Quit / Close / Hide / Minimize: `Cmd+Q`, `Ctrl+Q`, `CommandOrControl+Q`, `Cmd+Shift+Q`, `Ctrl+Shift+Q`, `Alt+F4`, `Cmd+W`, `Ctrl+W`, `CommandOrControl+W`, `Cmd+H`, `Cmd+M`
- App Switch / Lock / Task Manager / Force Quit: `Cmd+Tab`, `Alt+Tab`, `Ctrl+Tab`, `Super+Tab`, `CommandOrControl+Tab`, `Cmd+Control+Q`, `Super+L`, `Ctrl+Alt+Delete`, `Ctrl+Shift+Esc`, `Alt+Esc`, `Cmd+Alt+Esc`
- Universal Text Editing Primitives: `Cmd/Ctrl/CommandOrControl + {C, V, X, A, Z, S, F}`

### B2.4 TypeScript Types & State Snapshot

```ts
export const GLOBAL_DICTATION_MAX_DURATION_MS = 300_000;

export type GlobalDictationMode = "hold_to_talk" | "hands_free";

export type GlobalDictationState =
  | "disabled"
  | "idle"
  | "listening"
  | "transcribing"
  | "injecting"
  | "fallback_memory_only"
  | "blocked";

export type GlobalDictationBlockedReason =
  | "meeting_recording_active"
  | "secure_text_field"
  | "accessibility_permission_missing"
  | "microphone_permission_missing"
  | "focus_lost"
  | "no_editable_target"
  | "clipboard_preserve_failed"
  | "injection_failed"
  | "max_duration_reached"
  | "shortcut_reserved"
  | "shortcut_conflict"
  | "asr_unavailable"
  | "airgap_cloud_blocked";

export type GlobalDictationStopReason =
  | "user_release"
  | "user_toggle"
  | "user_escape"
  | "max_duration_reached"
  | "meeting_recording_active"
  | "disabled"
  | "error"
  | "disposed";

export type GlobalDictationTranscriptionDestination = "local" | "cloud";

export interface GlobalDictationPermissionsState {
  readonly platform: NodeJS.Platform;
  readonly accessibility:
    | "granted"
    | "denied"
    | "not_determined"
    | "unknown"
    | "not_required";
  readonly microphone: "granted" | "denied" | "not_determined" | "unknown";
  readonly secureInputProbeSupported: boolean;
  readonly textInjectionSupported: boolean;
  readonly accessibilityGuidanceRequired: boolean;
}

export interface GlobalDictationStateSnapshot {
  readonly state: GlobalDictationState;
  readonly enabled: boolean;
  readonly mode: GlobalDictationMode;
  readonly shortcut: string;
  readonly defaultShortcut: string;
  readonly shortcutRegistered: boolean;
  readonly shortcutConflict: boolean;
  readonly livePreviewEnabled: boolean;
  readonly autoInject: boolean;
  readonly testSession: boolean;
  readonly activeSessionId: string | null;
  readonly previewText: string;
  readonly previewExpanded: boolean;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly hasLastDictation: boolean;
  readonly lastDictationCharCount: number;
  readonly blockedReason: GlobalDictationBlockedReason | null;
  readonly stopReason: GlobalDictationStopReason | null;
  readonly noticeMessage: string | null;
  readonly permissions: GlobalDictationPermissionsState;
  readonly capsuleVisible: boolean;
  readonly updatedAtMs: number;
}

export interface GlobalDictationActionResult {
  readonly ok: boolean;
  readonly state: GlobalDictationStateSnapshot;
  readonly blockedReason?: GlobalDictationBlockedReason;
  readonly testTranscript?: string;
  readonly error?: string;
}

export interface GlobalDictationCopyResult {
  readonly ok: boolean;
  readonly copiedChars: number;
  readonly hasLastDictation: boolean;
  readonly error?: string;
}

export interface GlobalDictationPermissionActionResult {
  readonly ok: boolean;
  readonly opened: boolean;
  readonly permissions: GlobalDictationPermissionsState;
  readonly error?: string;
}
```

### B2.5 State Machine & Transitions

```text
disabled ──(enabled=true, no meeting)──▶ idle
disabled ──(enabled=true, meeting active)──▶ blocked (meeting_recording_active)

idle / fallback_memory_only / blocked(recoverable)
  ├─(shortcut press / startTestSession, meeting active)──▶ blocked (meeting_recording_active)
  ├─(shortcut press / startTestSession, mic denied)──▶ blocked (microphone_permission_missing)
  └─(shortcut press / startTestSession, ready)──▶ listening (capsule showInactive, 5-min timer armed, Esc hook armed)

listening
  ├─(Esc / cancelSession)──▶ idle (capture cancelled, ASR aborted, preview cleared, NEVER injects)
  ├─(meeting recording starts)──▶ blocked (meeting_recording_active, preempted, NEVER injects)
  ├─(enabled=false)──▶ disabled (capture cancelled, RAM buffer zeroized)
  ├─(hold_to_talk release | hands_free 2nd press | 5-min circuit breaker)──▶ transcribing

transcribing
  ├─(empty transcript)──▶ idle (capsule hidden)
  ├─(ASR error / airgap_cloud_blocked)──▶ blocked
  ├─(testSession=true)──▶ idle (returns testTranscript directly; never injects OS keystrokes)
  ├─(autoInject=false)──▶ fallback_memory_only (RAM buffer only)
  └─(autoInject=true)──▶ injecting

injecting
  ├─(macOS accessibility != granted)──▶ fallback_memory_only (accessibility_permission_missing)
  ├─(secure field OR ambiguous probe error)──▶ fallback_memory_only (secure_text_field, NEVER injects)
  ├─(clipboard unreadable OR non-text/rich format)──▶ fallback_memory_only (clipboard_preserve_failed, clipboard untouched)
  ├─(atomic pre-paste re-check detects secure field)──▶ fallback_memory_only (secure_text_field, paste aborted, clipboard restored)
  ├─(no_focus | not_editable | injection_failed)──▶ fallback_memory_only
  └─(verified editable + inject ok)──▶ idle (RAM fallback cleared, capsule hidden)

fallback_memory_only
  ├─(copyLastDictation)──▶ copies RAM buffer to clipboard (stays fallback_memory_only)
  ├─(clearLastDictation)──▶ idle (RAM buffer zeroized)
  └─(enabled=false | app quit)──▶ disabled / disposed (RAM buffer zeroized)
```

### B2.6 Mandatory Fail-Closed Security & Privacy Invariants

1. **Guard 1 — 5-Minute Auto-Circuit-Breaker (`MAX_DICTATION_DURATION_MS = 300_000`)**: Every listening session arms a hard 300,000 ms timer that automatically stops microphone capture and finalizes cleanly (`stopReason: "max_duration_reached"`), preventing accidental open-mic capture. Audio recorder child termination sends `SIGTERM` to the recorder process group, escalates to `SIGKILL` after a bounded grace period (`1500 ms` default) if the child ignores `SIGTERM`, and awaits bounded exit on stop/dispose so the microphone handle cannot stay pinned open.
2. **Guard 2 — Mutual Exclusion with Active Meeting Recording**: Subscribed to `WindowManager`'s floating meeting recording window (`meeting-recording.changed`) and live recording monitor. Refuses to start when a meeting recording is active and immediately preempts mid-dictation without injecting partial text (`blockedReason: "meeting_recording_active"`).
3. **Guard 3 — OS Password / Secure Input Field Hard Exclusion (Fail-Closed + Atomic TOCTOU Guard)**:
   - macOS checks `IsSecureEventInputEnabled` and focused `AXSecureTextField` / `AXPasswordField` role & subrole during pre-check **and** atomically re-verifies both inside the same JXA execution immediately prior to sending `Cmd+V`.
   - Windows checks UI Automation `AutomationElement.FocusedElement.Current.IsPassword` and editable patterns during pre-check **and** atomically re-verifies both inside the same PowerShell execution immediately prior to `SendKeys("^v")`.
   - Linux runs a bounded read-only AT-SPI2 (`pyatspi`) probe inspecting focused accessible roles (`password text` / `password-text` -> `secure_text_field`, editable roles -> `editable`, non-editable -> `not_editable`; fails closed to `probe_error` / `secure_text_field` whenever `pyatspi` or AT-SPI is unavailable, errors, or times out). Direct cross-app keystroke injection reports `textInjectionSupported: false` on Linux so dictated text safely lands in the RAM-only `copyLastDictation()` fallback.
   - **Fail-Closed Rule**: Any explicit secure/password detection, atomic pre-paste abort, or probe timeout/exception/malformed output immediately blocks text injection (`blockedReason: "secure_text_field"`), never pastes into the password field, restores prior clipboard contents if mutated, and routes the text to the RAM-only fallback.
4. **Guard 4 — Clipboard Preservation, Focus-Loss / Injection-Failure RAM-Only Fallback & Zeroization**:
   - Before writing dictated text to the clipboard for paste injection, inspects `clipboard.availableFormats()` and reads existing text; refuses to mutate the clipboard (`blockedReason: "clipboard_preserve_failed"`) whenever reading throws or non-plain-text formats (images, files, HTML, RTF) would be lost, and retries clipboard restore with explicit warning (`clipboardRestoreFailed`) if post-paste restoration fails.
   - Retains only the single most recent dictated string in a process-RAM `Uint8Array` buffer (`LastDictationMemoryBuffer`).
   - Broadcast state snapshots (`getState()` / `subscribeState`) expose only `hasLastDictation: boolean` and `lastDictationCharCount: number`, with `previewText: ""` during fallback so raw fallback text never leaks over status broadcasts.
   - Immediately overwrites the backing `Uint8Array` with `0` bytes (`zeroize()`) when dictation is disabled (`enabled: false`), explicitly cleared (`clearLastDictation()`), replaced by a newer fallback or successful direct injection, or when the app quits (`before-quit`, `will-quit`, `ModuleHost.stop()`, `process.once("exit")`).
5. **Zero Plaintext Disk & Log Policy**: Neither dictated text nor PR #2756 `custom_vocabulary` entries are ever written to `config.json`, disk files, SQLite, CLI `argv`, or structured logs (only counts/lengths and safe status codes are logged).
6. **Local ASR First & Honest Cloud Attribution**: Prefers LingerX's ready local loopback ASR sidecar (`SenseVoice`, `Qwen3-ASR`, `FunASR`, `Whisper`, `Parakeet`), passes PR #2756 `custom_vocabulary` and `spoken_languages`, never creates TeamHub meeting records, blocks cloud calls fail-closed under Air-Gap Mode (`airgap_cloud_blocked`), and emits honest `transcriptionDestination: "local" | "cloud"` + `providerLabel` on both the floating capsule and Track A2 state snapshots.

### B2.7 Track A2 (`PR-W2-A2`) Integration Checklist

- Render `Settings > Voice` Global Dictation panel using `window.lingerDesktop.globalDictation`:
  - Toggle (`enabled`, default off), shortcut recorder (`updateSettings({ shortcut })`, surfacing `RESERVED_SHORTCUT` / `INVALID_FORMAT` messages inline), mode toggle (`hold_to_talk` / `hands_free`), live preview switch (`livePreviewEnabled`), auto-insert switch (`autoInject`).
  - "Try Dictation" box calling `startTestSession()` / `stopTestSession()` / `cancelSession()`, rendering live `previewText` while listening and `result.testTranscript` on completion.
  - "Copy Last Dictation" button enabled strictly when `state.hasLastDictation === true`, calling `copyLastDictation()` (plus optional `clearLastDictation()`).
  - Accessibility permission guidance card when `state.permissions.accessibilityGuidanceRequired === true`, wired to `openAccessibilitySettings()`.
  - High-contrast amber attribution banner whenever `state.transcriptionDestination === "cloud"`.

---

## Section B3: OS Call Auto-Detection, 5-Second Countdown Banner & Floating Voice Window Focus Protection (`PR-W2-B3` — Frozen)

- **Status**: Frozen for Wave 2 Track A (`Settings > Voice` Call Auto-Detection settings + unrecorded meeting note 5-second countdown banner)
- **Source-of-Truth Files**:
  - Shared API & IPC contract: [meeting-call-detector-api.ts](../apps/desktop/src/shared/meeting-call-detector-api.ts)
  - Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)
  - Recognized meeting apps catalog & exclusion matching: [catalog.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/catalog.ts)
  - Metadata-only OS probes & bounded subprocess hygiene: [platform-probes.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/platform-probes.ts)
  - Pure state-machine & fail-closed attribution rules: [state-machine.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/state-machine.ts)
  - Main-process controller & lifecycle module: [controller.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/controller.ts)
  - Origin-checked IPC handlers: [ipc.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/ipc.ts)
  - Electron host wiring: [wire.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/wire.ts)
  - Floating voice window focus protection & workArea rebound: [voice-window.ts](../apps/desktop/src/main/voice-window.ts)

### B3.1 Privacy Guarantee & Platform Capability Declaration

- **Strict Metadata-Only Privacy Guarantee**: OS call detection probes ONLY microphone-occupancy and running-process / Do-Not-Disturb metadata. The detector **NEVER** opens an audio input stream, **NEVER** records, buffers, or inspects audio samples, and **NEVER** invokes audio-capture utilities (`rec`, `sox`, `ffmpeg`, `arecord`, `parec`, `pw-record`).
- **Process Hygiene**: Every OS probe child process rejects pre-aborted `AbortSignal`s prior to spawn, passes explicit `windowsHide: true`, caps stdout/stderr buffers, enforces a bounded timeout, escalates `SIGTERM -> SIGKILL` across its POSIX process group (or terminates the full Windows process tree via bounded hidden `taskkill /PID <pid> /T /F`) on timeout/abort, and awaits clean teardown on `dispose()`.
- **Honest Platform Capability Declaration** (`platformCapability`):
  - `darwin`: `{ supported: true, platform: "darwin", mode: "native_coreaudio_probe" }` — inspects `ioreg -r -w0 -c IOAudioEngine` (`IOAudioStreamDirection = 1` + `IOAudioEngineState = 1`) and `pmset -g assertions` (input-only assertions, never music/output playback), resolves running meeting apps via read-only `NSWorkspace.sharedWorkspace.runningApplications`, and reads Focus/DND state from `~/Library/DoNotDisturb/DB/Assertions.json`.
  - `win32`: `{ supported: true, platform: "win32", mode: "windows_audio_session_probe" }` — hidden PowerShell (`windowsHide: true`) read-only query of `HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone` (`LastUsedTimeStop == 0`) cross-checked with live `Get-Process` entries + optional browser `MainWindowTitle` call hints + Quiet Hours / Notification settings registry check.
  - `linux`: `{ supported: true, platform: "linux", mode: "linux_pipewire_pulse_probe" }` when `pactl` (PulseAudio / PipeWire-Pulse `pactl list source-outputs`, skipping `Corked: yes` and meter monitors) or `wpctl` (`wpctl status`) is available; otherwise degrades honestly to `{ supported: false, platform: "linux", mode: "unsupported", reason: "..." }` and never polls blindly.
  - Other platforms: `{ supported: false, platform, mode: "unsupported", reason: "..." }`.

### B3.2 Preload Surface (`window.lingerDesktop.meetingCallDetector`)

Exposed exclusively to the authenticated main-frame LingerX SPA through `contextBridge.exposeInMainWorld("lingerDesktop", ...)`. All calls pass through `DesktopIpcModule`'s origin + `mainFrame` check, `rejectForbiddenKeys(...)`, and strict Zod `.strict()` schemas.

```ts
export interface DesktopMeetingCallDetectorApi {
  getSettings(): Promise<MeetingCallDetectorSettings>;
  updateSettings(
    patch: MeetingCallDetectorSettingsPatch,
  ): Promise<MeetingCallDetectorSettings>;
  getState(): Promise<MeetingCallDetectorStateSnapshot>;
  getCapability(): Promise<MeetingCallDetectorPlatformCapability>;
  reportMeetingNoteContext(
    context: MeetingNoteContextInput,
  ): Promise<MeetingCallDetectorStateSnapshot>;
  startNow(countdownId: string): Promise<MeetingCallDetectorActionResult>;
  skipCurrentCall(
    countdownId: string,
  ): Promise<MeetingCallDetectorActionResult>;
  subscribeState(
    listener: (state: MeetingCallDetectorStateSnapshot) => void,
  ): () => void;
  subscribeEvents(
    listener: (event: MeetingCallDetectorEvent) => void,
  ): () => void;
}
```

### B3.3 Electron IPC Channels (`MEETING_CALL_DETECTOR_IPC`)

| Preload Method                                          | IPC Channel                               | Direction          | Input Validation                                      |
| ------------------------------------------------------- | ----------------------------------------- | ------------------ | ----------------------------------------------------- |
| `meetingCallDetector.getSettings()`                     | `meeting-call-detector.get-settings`      | `invoke`           | None                                                  |
| `meetingCallDetector.updateSettings(patch)`             | `meeting-call-detector.update-settings`   | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys`        |
| `meetingCallDetector.getState()`                        | `meeting-call-detector.get-state`         | `invoke`           | None                                                  |
| `meetingCallDetector.getCapability()`                   | `meeting-call-detector.get-capability`    | `invoke`           | None                                                  |
| `meetingCallDetector.reportMeetingNoteContext(context)` | `meeting-call-detector.report-context`    | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys`        |
| `meetingCallDetector.startNow(countdownId)`             | `meeting-call-detector.start-now`         | `invoke`           | Non-empty control-char-free string (`<= 128` chars)   |
| `meetingCallDetector.skipCurrentCall(countdownId)`      | `meeting-call-detector.skip-current-call` | `invoke`           | Non-empty control-char-free string (`<= 128` chars)   |
| `meetingCallDetector.subscribeState(listener)`          | `meeting-call-detector.state.event`       | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin |
| `meetingCallDetector.subscribeEvents(listener)`         | `meeting-call-detector.event`             | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin |

### B3.4 Settings Schema & Defaults

Persisted in `<userData>/config.json` under optional `meetingCallDetector`:

| Field                  | Type       | Default | Validation Rules                                                                                                        |
| ---------------------- | ---------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `enabled`              | `boolean`  | `false` | Opt-in default disabled so upgrades never surprise users with popups.                                                   |
| `detectDelaySeconds`   | `number`   | `15`    | Integer `5`..`120`. Target non-excluded meeting app must hold active mic continuously for this duration before trigger. |
| `excludedApps`         | `string[]` | `[]`    | Up to `100` entries (`<= 128` chars each, no control chars); normalized & deduplicated case-insensitively.              |
| `autoStopOnCallEnd`    | `boolean`  | `false` | Opt-in automatic recording stop when a monitored meeting app releases the mic past the debounce grace period.           |
| `autoStopGraceSeconds` | `number`   | `10`    | Integer `5`..`60` (default `10`). Sustained mic-release debounce protecting against Bluetooth/headset switch drops.     |
| `respectDoNotDisturb`  | `boolean`  | `true`  | Suppresses countdown triggers while OS Focus / Do-Not-Disturb / Quiet Hours is active.                                  |

Unknown fields and forbidden keys (`__proto__`, `constructor`, `prototype`) are rejected fail-closed.

### B3.5 Event Payloads & Honest Cloud Attribution

```ts
export interface DetectedMeetingApp {
  readonly id: string;
  readonly name: string;
  readonly bundleId?: string;
  readonly executable?: string;
}

export interface MeetingCallCountdownPayload {
  readonly countdownId: string;
  readonly sessionId: string;
  readonly meetingId: string;
  readonly countdown_seconds: number; // 5 -> 0
  readonly total_countdown_seconds: 5;
  readonly detected_app: DetectedMeetingApp;
  readonly transcription_destination: "local" | "cloud";
  readonly providerLabel: string;
  readonly reason: MeetingCallDetectorReason;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}
```

- **Countdown Events** (`meeting-call-detector.event`):
  - `countdown_started` (`countdown.countdown_seconds = 5`, `detected_app`, `transcription_destination: "local" | "cloud"`)
  - `countdown_tick` (`countdown.countdown_seconds = 4..0`)
  - `countdown_cancelled` (`reason`: `"active_call_detected"` when a stale `"local"` countdown is cancelled to immediately restart a fresh 5-second `"cloud"` warning countdown, plus `"note_switched" | "screen_locked" | "call_ended" | "user_skipped" | "dnd_active" | "app_excluded" | "already_recording" | "dictation_active" | "disabled" | "disposed"`)
  - `auto_capture_triggered` (`reason`: `"countdown_completed" | "user_started_now"`, carries `detected_app`, `transcription_destination`, `sessionId`, `meetingId`, `countdownId`)
- **Auto-Stop Events** (`meeting-call-detector.event`, only when `autoStopOnCallEnd === true` and an active recording was paired with a detected OS call):
  - `auto_stop_pending` (`graceSecondsRemaining`, `totalGraceSeconds`, `detected_app`, `reason: "call_ended"`)
  - `auto_stop_cancelled` (`reason`: `"active_call_detected"` on Bluetooth/headset reconnect, `"recording_stopped"`, `"disabled"`, `"disposed"`)
  - `auto_stop_triggered` (`autoStopTriggered: true`, `sessionId`, `meetingId`, `detected_app`, `reason: "call_ended"` — emitted strictly once per ended call session)
- **Fail-Closed `transcription_destination` Rule**: Resolved from the active local-first ASR route (`DefaultGlobalDictationAsrClient.resolveRoute`) and renderer note context, and **revalidated live before every countdown tick, `startNow()`, and countdown completion (`auto_capture_triggered`)**. If either source indicates `"cloud"`, or if local ASR readiness cannot be confirmed, `transcription_destination` fails closed to `"cloud"` so Track A renders a high-contrast disclosure that audio uploads to the selected cloud provider. Any `local -> cloud` transition during an active countdown NEVER emits `auto_capture_triggered` under stale `"local"` consent; it cancels the stale countdown (`countdown_cancelled` with `reason: "active_call_detected"` and `transcription_destination: "cloud"`) and restarts a full 5-second `"cloud"` warning countdown (with a fresh `countdownId`), while `cloud -> local` transitions update live to `"local"`.
- **Session Suppression & Re-Arming**: `skipCurrentCall(countdownId)` suppresses countdowns for the remainder of the current call `sessionId`; once the call ends (microphone released), the detector re-arms cleanly for the next call.
- **Instant Cancellation Triggers**: Switching away from the unrecorded meeting note (`note_switched`), system screen lock/suspend (`screen_locked`), call hangup (`call_ended`), manual recording start (`already_recording`), DND activation (`dnd_active`), app exclusion (`app_excluded`), or Global Dictation activation (`dictation_active`) immediately cancel any running countdown.

### B3.6 Floating Recording Window Focus Protection (`voice-window.ts`)

- **Non-Focus-Stealing Creation & Reveal (`showInactive`)**: On macOS (`darwin`) and Windows (`win32`), `voiceWindowOptions(...)` creates floating recording and Voice Mode island windows with `show: false`, positions them within the target display's `workArea`, and reveals/restores/nudges them strictly via `showVoiceWindowInactive(...)` (`child.showInactive()` + `setAlwaysOnTop(true, level)`), ensuring the floating recording bar never steals keyboard focus from Zoom, Microsoft Teams, Feishu/Lark, Tencent Meeting, or the main LingerX window.
- **Multi-Display `workArea` Clamping & Rebound**: `clampVoiceWindowBounds(...)` and `reboundVoiceWindowBounds(...)` clamp the floating window strictly inside `screen.getDisplayMatching(bounds).workArea` (including negative multi-monitor coordinates, macOS menubar/Dock insets, and Windows taskbar insets) on creation, post-drag `moved` events, `show`/`restore`, and `screen` hotplug/resolution changes (`display-added`, `display-removed`, `display-metrics-changed`).
