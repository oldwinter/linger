# Anarlog Wave 1 Backend Contract (`PR-W1-B1`)

**Status**: Frozen for Wave 1 Track A (Web multi-view meeting workspace UI)  
**Scope**: Clean-room LingerX implementation on TeamHub (`apps/teamhub`), Node Services (`apps/node-services`), OpenAPI (`contracts/openapi`), and generated wire contracts (`@linger/wire-contracts`).  
**Database Migration**: `apps/teamhub/migrations/01047_anarlog_meeting_workspace_lingerx.sql` (additive only; coordinate sequencing with any concurrent PR claiming `01047`).

## Source-of-Truth Contracts

All HTTP routes, request/response schemas, and enums below match the regenerated OpenAPI specs and generated Go/TypeScript clients 1:1:

- Public OpenAPI paths: [teamhub-public-meeting-workspace-lingerx.yaml](../contracts/openapi/paths/teamhub-public-meeting-workspace-lingerx.yaml)
- Public OpenAPI schemas: [meeting-workspace-lingerx.yaml](../contracts/openapi/components/meeting-workspace-lingerx.yaml)
- Memory browser shared schemas: [memory-browser.yaml](../contracts/openapi/components/memory-browser.yaml)
- Internal Node Services OpenAPI: [openapi.yaml](../contracts/openapi/node-services-internal/openapi.yaml)
- TypeScript types: `@linger/wire-contracts/teamhub-public/types`

## Authentication, Tenancy, and Standard Error Envelope

Every route below requires an authenticated Human session cookie/bearer in `{tenantId}` and enforces owner/Room membership isolation. Cross-tenant or unauthorized callers receive `404` without revealing whether the meeting capture exists.

All error responses use TeamHub's standard UPPER_SNAKE error envelope:

```json
{
  "error": {
    "code": "MEETING_MEMO_CONFLICT",
    "message": "Meeting memo changed on the server; refresh before saving",
    "retryable": false
  }
}
```

### Error Codes

| HTTP Status | Error Code                                 | When Returned                                                                            |
| ----------- | ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `400`       | `INVALID_REQUEST`                          | Malformed JSON, unknown field, invalid `length_mode`, length limit exceeded              |
| `400`       | `INVALID_TEMPLATE_VARIABLE`                | Unknown or unbalanced `{{variable}}` placeholder in custom template or Auto format       |
| `400`       | `INVALID_TRANSCRIPT_EDIT`                  | Missing segment ID, non-adjacent merge, mismatched speaker merge, out-of-bounds split ms |
| `401`       | `UNAUTHENTICATED`                          | Missing or expired Human session                                                         |
| `403`       | `BUILTIN_TEMPLATE_IMMUTABLE`               | Attempt to `PATCH` or `DELETE` any of the 6 built-in summary templates                   |
| `403`       | `ROOM_LEFT`                                | Sharing to a Room the caller has left                                                    |
| `404`       | `TENANT_NOT_FOUND`                         | Caller does not belong to `{tenantId}`                                                   |
| `404`       | `MEETING_NOT_FOUND`                        | Capture missing, unauthorized cross-tenant/non-member access, or custom item not found   |
| `409`       | `MEETING_MEMO_CONFLICT`                    | Optimistic-locking CAS mismatch (`expected_version` or `expected_updated_at`)            |
| `409`       | `MEETING_TRANSCRIPT_CONFLICT`              | Optimistic-locking CAS mismatch on transcript edit (`expected_version`)                  |
| `409`       | `TEMPLATE_SLUG_CONFLICT`                   | Custom template slug collides with a built-in slug or an existing user template          |
| `409`       | `MEETING_SUMMARY_REGENERATION_UNAVAILABLE` | Meeting recording is not eligible for summary regeneration in Memory                     |
| `503`       | `MEMORY_UNAVAILABLE`                       | Personal Memory service is offline or unreachable                                        |

---

## Pillar 1: Private Meeting Memo & Hard Share-Privacy Isolation

### Privacy Hard Red Line

Owner memos are stored exclusively in `public.meeting_memos` keyed by `(tenant_id, owner_actor_id, capture_session_id)` and are strictly separate from daily `Pocket Note` entries.

- **Default share/export/Room publish (`include_memo` omitted or `false`)**: TeamHub never appends raw `memo_markdown` **and** never exports any memo-fused AI summary or memo-fused Quick Notes (preventing LLM-paraphrased memo leakage, even if the memo was later cleared). Whenever a private memo or memo-fusion taint exists and default share omits memo-derived content, TeamHub sets `memo_excluded_from_summary: true` (even when the exported fallback uses non-fused Quick Notes or transcript-only highlights).
- **Explicit opt-in (`include_memo: true`)**: TeamHub exports the owner's fused summary and appends `## Private Memo` containing only the caller's own `memo_markdown`. Multi-human Rooms strictly isolate each participant's memo.

### 1.1 `GET /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo`

Operation ID: `getMeetingMemo`

Returns `version: 0` and `memo_markdown: ""` when no memo has been saved yet.

**Response (`200 OK`)**:

```json
{
  "capture_session_id": "cap_01j9xmeeting0001",
  "memo_markdown": "# Focus\n- Confirm Q4 launch checklist\n- Check latency budget",
  "version": 2,
  "updated_at": "2026-12-26T10:15:00Z"
}
```

### 1.2 `PUT /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo`

Operation ID: `putMeetingMemo`

Autosave / manual save with required `expected_version` optimistic locking (`0` for initial save). Optional `expected_updated_at` (RFC 3339) adds a secondary timestamp CAS guard.

**Request**:

```json
{
  "memo_markdown": "# Focus\n- Confirm Q4 launch checklist\n- Confirm Wave 1 contract freeze",
  "expected_version": 2
}
```

**Response (`200 OK`)**:

```json
{
  "capture_session_id": "cap_01j9xmeeting0001",
  "memo_markdown": "# Focus\n- Confirm Q4 launch checklist\n- Confirm Wave 1 contract freeze",
  "version": 3,
  "updated_at": "2026-12-26T10:16:12Z"
}
```

### 1.3 `POST /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share`

Operation ID: `shareMeetingSummary`

Formats a meeting summary for export (`format: "markdown" | "json"`) and optionally publishes it into an authorized Room (`target_room_id`).

**Request (Default Privacy — Memo Excluded)**:

```json
{
  "format": "markdown",
  "include_memo": false,
  "target_room_id": "room_01j9xeng0001"
}
```

**Response (`200 OK`)**:

```json
{
  "capture_session_id": "cap_01j9xmeeting0001",
  "title": "Q4 Launch Sync",
  "summary_markdown": "## Decisions\n- Ship Wave 1 backend contract on Friday",
  "memo_included": false,
  "memo_excluded_from_summary": false,
  "exported_markdown": "# Q4 Launch Sync\n\n## Decisions\n- Ship Wave 1 backend contract on Friday",
  "format": "markdown",
  "shared_message_id": "msg_01j9xshare0001"
}
```

When `format: "json"` is requested, `exported_json` carries a structured JSON object (`capture_session_id`, `title`, `summary_markdown`, `memo_included`, `memo_excluded_from_summary`, and `private_memo_markdown` only when `memo_included: true`) and `exported_markdown` contains the formatted JSON string.

**Request (Explicit Opt-in — `include_memo: true`)**:

```json
{
  "format": "markdown",
  "include_memo": true
}
```

**Response (`200 OK`)**:

```json
{
  "capture_session_id": "cap_01j9xmeeting0001",
  "title": "Q4 Launch Sync",
  "summary_markdown": "## Decisions\n- Ship Wave 1 backend contract on Friday",
  "memo_included": true,
  "exported_markdown": "# Q4 Launch Sync\n\n## Decisions\n- Ship Wave 1 backend contract on Friday\n\n## Private Memo\n\n# Focus\n- Confirm Q4 launch checklist",
  "format": "markdown"
}
```

---

## Pillar 2: Non-Destructive Transcript Corrections, Speaker Persistence & "This is me"

Original ASR rows in `voice_transcript_segments` and the original `transcript.md` document version are **immutable**. All text corrections, splits, and merges are stored per-owner in `public.meeting_transcript_revisions` with CAS `version`, and both `rendered_markdown` and `original_markdown` emit `[HH:MM:SS - HH:MM:SS]` cues compatible with `#1937` WAV + WebVTT transcript clip export.

### 2.1 `GET /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript`

Operation ID: `getMeetingTranscript`

**Response (`200 OK`)**:

```json
{
  "capture_session_id": "cap_01j9xmeeting0001",
  "revision_version": 3,
  "updated_at": "2026-12-26T10:20:00Z",
  "base_offset_ms": 0,
  "has_edits": true,
  "segments": [
    {
      "id": "tseg_01j9xseg0001",
      "source_segment_ids": ["asr_1", "asr_2"],
      "start_offset_ms": 1000,
      "end_offset_ms": 4800,
      "speaker_id": "spk_1",
      "speaker_name": "Alice Chen",
      "speaker_is_self": true,
      "wiki_contact_id": "contacts/alice-chen.md",
      "contact_document_id": "doc_contact_alice",
      "text": "Welcome everyone to the Wave 1 architecture sync.",
      "edited": true,
      "split_from_id": "tseg_merged_01"
    },
    {
      "id": "tseg_01j9xseg0002",
      "source_segment_ids": ["asr_1", "asr_2"],
      "start_offset_ms": 4800,
      "end_offset_ms": 9000,
      "speaker_id": "spk_3",
      "speaker_name": "Speaker 3",
      "speaker_is_self": false,
      "text": "Let us review the database migration first.",
      "edited": true,
      "split_from_id": "tseg_merged_01"
    }
  ],
  "original_segments": [
    {
      "id": "asr_1",
      "start_offset_ms": 1000,
      "end_offset_ms": 5000,
      "speaker_id": "spk_1",
      "text": "Welcome everyone to the architecture sync."
    },
    {
      "id": "asr_2",
      "start_offset_ms": 5200,
      "end_offset_ms": 9000,
      "speaker_id": "spk_1",
      "text": "Let us review the database migration first."
    }
  ],
  "speakers": [
    {
      "speaker_id": "spk_1",
      "fallback_label": "Speaker 1",
      "display_name": "Alice Chen",
      "wiki_contact_id": "contacts/alice-chen.md",
      "contact_document_id": "doc_contact_alice",
      "is_self": true,
      "segment_count": 1,
      "updated_at": "2026-12-26T10:21:00Z"
    }
  ],
  "self_speaker_profile": {
    "display_name": "Alice Chen",
    "default_speaker_id": "spk_1",
    "wiki_contact_id": "contacts/alice-chen.md"
  },
  "rendered_markdown": "# Recording Transcript — December 26, 2026 at 10:20 UTC\n\n[00:00:01 - 00:00:04] Alice Chen: Welcome everyone to the Wave 1 architecture sync.\n\n[00:00:04 - 00:00:09] Speaker 3: Let us review the database migration first.\n",
  "original_markdown": "# Recording Transcript — December 26, 2026 at 10:20 UTC\n\n[00:00:01 - 00:00:05] Speaker 1 Welcome everyone to the architecture sync.\n\n[00:00:05 - 00:00:09] Speaker 1 Let us review the database migration first.\n"
}
```

### 2.2 `POST /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript/edits`

Operation ID: `applyMeetingTranscriptEdit`

Supported `operation` values (all require `expected_version` CAS):

- `edit_text`: `{ "operation": "edit_text", "expected_version": 0, "segment_id": "asr_1", "text": "Corrected text." }`
- `split_segment`: `{ "operation": "split_segment", "expected_version": 1, "segment_id": "asr_1", "split_offset_ms": 3000, "first_text": "Part one.", "second_text": "Part two.", "first_speaker_id": "spk_1", "second_speaker_id": "spk_2" }` (`split_offset_ms` optional; proportional midpoint used when omitted)
- `merge_segments`: `{ "operation": "merge_segments", "expected_version": 2, "segment_ids": ["asr_1", "asr_2"] }` (must be adjacent with identical `speaker_id`)
- `assign_segment_speaker`: `{ "operation": "assign_segment_speaker", "expected_version": 3, "segment_id": "asr_2", "speaker_id": "spk_2" }`
- `reset_to_original`: `{ "operation": "reset_to_original", "expected_version": 4 }`

Returns `200 OK` with updated `MeetingTranscriptWorkspace`.

### 2.3 `PUT /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}`

Operation ID: `upsertMeetingSpeaker`

Renames `speakerId` across the entire meeting, optionally links a Personal Wiki contact (`wiki_contact_id`, `contact_document_id` — validated to exist in the same tenant and belong to the calling Human actor, returning `404` otherwise), and marks `"This is me"` (`is_self: true`). When `is_self: true` and `save_as_self_profile` is omitted or `true`, TeamHub also saves the actor-level `self_speaker_profile` so future meetings automatically resolve `default_speaker_id` to the owner's display name.

**Request**:

```json
{
  "display_name": "Alice Chen",
  "wiki_contact_id": "contacts/alice-chen.md",
  "contact_document_id": "doc_contact_alice",
  "is_self": true,
  "save_as_self_profile": true
}
```

**Response (`200 OK`)**:

```json
{
  "speaker": {
    "speaker_id": "spk_1",
    "fallback_label": "Speaker 1",
    "display_name": "Alice Chen",
    "wiki_contact_id": "contacts/alice-chen.md",
    "contact_document_id": "doc_contact_alice",
    "is_self": true,
    "segment_count": 0,
    "updated_at": "2026-12-26T10:21:00Z"
  },
  "self_speaker_profile": {
    "display_name": "Alice Chen",
    "default_speaker_id": "spk_1",
    "wiki_contact_id": "contacts/alice-chen.md"
  }
}
```

### 2.4 `DELETE /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}`

Operation ID: `deleteMeetingSpeaker` -> `204 No Content` (reverts speaker binding to fallback label).

---

## Pillar 3: Structured Summary Templates, Custom Auto Format, Fused Generation & Length Control

### Built-in Bilingual Templates (Immutable)

All 6 built-in templates are always available with both `en` and native UTF-8 `zh_cn` names/descriptions at runtime (shown below with RFC 8259 JSON Unicode escapes for repository ASCII hygiene). `PATCH` and `DELETE` on any built-in ID return `403 BUILTIN_TEMPLATE_IMMUTABLE`; users can pin/unpin built-in templates via `PUT .../templates/{templateId}/favorite`.

| ID                   | `name.en`                    | `name.zh_cn` (JSON UTF-8)                 | Default `length_mode` |
| -------------------- | ---------------------------- | ----------------------------------------- | --------------------- |
| `auto`               | Auto                         | `"\u81ea\u52a8\uff08Auto\uff09"`          | `standard`            |
| `decisions_actions`  | Decisions & Action Items     | `"\u51b3\u7b56\u4e0e\u5f85\u529e"`        | `standard`            |
| `one_on_one`         | 1-on-1                       | `"\u4e00\u5bf9\u4e00\u6c9f\u901a"`        | `standard`            |
| `product_review`     | Product / Requirement Review | `"\u4ea7\u54c1/\u9700\u6c42\u8bc4\u5ba1"` | `detailed`            |
| `customer_interview` | Customer / User Interview    | `"\u5ba2\u6237/\u7528\u6237\u8bbf\u8c08"` | `detailed`            |
| `course_podcast`     | Course / Podcast Notes       | `"\u8bfe\u7a0b/\u64ad\u5ba2\u7b14\u8bb0"` | `detailed`            |

### Allowlisted Template Variables & Prompt-Injection Isolation

Only the following `{{variable}}` placeholders are permitted in custom templates and Auto format instructions:

`meeting_title`, `meeting_date`, `attendees`, `duration`, `length_mode`, `output_language`, `memo_outline`

Any other placeholder or unbalanced `{{` / `}}` is rejected fail-closed with `400 INVALID_TEMPLATE_VARIABLE`. At generation time, `meeting_metadata`, `user_format_preference`, `owner_memo`, and `meeting_transcript` are each wrapped inside escaped `<untrusted_evidence kind="..."><![CDATA[...]]></untrusted_evidence>` blocks completely separated from system instructions.

### 3.1 `GET /v0/tenants/{tenantId}/me/meetings/templates`

Operation ID: `listMeetingSummaryTemplates`

**Response (`200 OK`)**:

```json
{
  "items": [
    {
      "id": "auto",
      "slug": "auto",
      "is_builtin": true,
      "is_favorite": false,
      "name": {
        "en": "Auto",
        "zh_cn": "\u81ea\u52a8\uff08Auto\uff09"
      },
      "description": {
        "en": "Adapts sections to the meeting type while honoring your custom Auto format preference.",
        "zh_cn": "\u6839\u636e\u4f1a\u8bae\u5185\u5bb9\u81ea\u52a8\u9002\u914d\u7ed3\u6784\uff0c\u5e76\u9075\u5faa\u4f60\u7684\u81ea\u5b9a\u4e49 Auto \u683c\u5f0f\u504f\u597d\u3002"
      },
      "sections": [
        {
          "key": "overview",
          "heading_en": "Overview",
          "heading_zh_cn": "\u4f1a\u8bae\u6982\u89c8",
          "guidance": "Summarize the core purpose and outcome of the meeting."
        }
      ],
      "prompt_instructions": "Select the clearest structure for the conversation and highlight outcomes, owners, and open questions.",
      "allowed_variables": [
        "meeting_title",
        "meeting_date",
        "attendees",
        "duration",
        "length_mode",
        "output_language",
        "memo_outline"
      ],
      "default_length_mode": "standard"
    }
  ],
  "series_defaults": [
    {
      "calendar_series_id": "cal_weekly_eng",
      "template_id": "product_review",
      "length_mode": "detailed",
      "updated_at": "2026-12-26T10:30:00Z"
    }
  ],
  "allowed_template_variables": [
    "meeting_title",
    "meeting_date",
    "attendees",
    "duration",
    "length_mode",
    "output_language",
    "memo_outline"
  ]
}
```

### 3.2 Custom Template CRUD & Favorites

- `POST /v0/tenants/{tenantId}/me/meetings/templates` (`createMeetingSummaryTemplate`) -> `201 Created`
- `PATCH /v0/tenants/{tenantId}/me/meetings/templates/{templateId}` (`updateMeetingSummaryTemplate`) -> `200 OK` (`403` on built-ins)
- `DELETE /v0/tenants/{tenantId}/me/meetings/templates/{templateId}` (`deleteMeetingSummaryTemplate`) -> `204 No Content` (`403` on built-ins; atomically cleans up dangling references: resets workspace `default_template_id` to `auto` if it pointed to the deleted template, prunes favorites, removes matching recurring series defaults, and sets `meeting_summary_configs.template_id = NULL` so per-meeting configs fall through to series/workspace defaults)
- `PUT /v0/tenants/{tenantId}/me/meetings/templates/{templateId}/favorite` (`setMeetingSummaryTemplateFavorite`) -> Body `{ "is_favorite": true }` -> `200 OK` (works for both built-in and custom templates)

### 3.3 Recurring Calendar Series Defaults

- `PUT /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}` (`putMeetingSeriesTemplateDefault`) -> Body `{ "template_id": "product_review", "length_mode": "detailed" }` -> `200 OK`
- `DELETE /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}` (`deleteMeetingSeriesTemplateDefault`) -> `204 No Content`

### 3.4 Workspace Preferences (`auto_summarize_meetings`, Custom `Auto` Format, Self Speaker Profile)

- `GET /v0/tenants/{tenantId}/me/meetings/preferences` (`getMeetingWorkspacePreferences`)
- `PUT /v0/tenants/{tenantId}/me/meetings/preferences` (`updateMeetingWorkspacePreferences`)

**Response (`200 OK`)**:

```json
{
  "auto_summarize_meetings": false,
  "default_template_id": "auto",
  "default_length_mode": "concise",
  "auto_format_preference": {
    "instructions": "Lead with decisions and open risks for {{meeting_title}}.",
    "variables": ["meeting_title"]
  },
  "self_speaker_profile": {
    "display_name": "Alice Chen",
    "default_speaker_id": "spk_1",
    "wiki_contact_id": "contacts/alice-chen.md"
  },
  "allowed_template_variables": [
    "meeting_title",
    "meeting_date",
    "attendees",
    "duration",
    "length_mode",
    "output_language",
    "memo_outline"
  ],
  "updated_at": "2026-12-26T10:35:00Z"
}
```

When `auto_summarize_meetings` is `false`, finalized recordings still transcribe normally and remain readable, but neither automatic Quick Notes nor automatic Memory summarization runs until the user triggers manual generation via `POST .../summary/regenerate`.

### 3.5 Fused Summary Generation / Regeneration (`length_mode` & Template Resolution)

`POST /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate` (`regenerateMeetingSummary`)

Backward-compatible with empty request bodies. Optional JSON body:

```json
{
  "template_id": "decisions_actions",
  "length_mode": "detailed",
  "calendar_series_id": "cal_weekly_eng",
  "force": true
}
```

Resolution precedence: explicit request field > recurring `calendar_series_id` default > workspace preference default > built-in `auto` / `standard`.

**Response (`200 OK`)**:

```json
{
  "capture_id": "cap_01j9xmeeting0001",
  "summary_status": "pending",
  "template_id": "decisions_actions",
  "length_mode": "detailed",
  "memo_fused": true
}
```

---

## PR-W1-B2 Frozen Contract: Vocabulary, Wiki Suggestions & Language Decoupling

- **Status**: Frozen for Wave 1 Track A (Settings > Voice UI)
- **Scope**: Clean-room LingerX implementation extending TeamHub (`apps/teamhub`), Local Computer Daemon (`apps/computer/local-daemon`), Voice Runtime (`apps/voice-runtime`), Node Services (`apps/node-services`), OpenAPI (`contracts/openapi`), Runner Gateway wire schema (`contracts/runner-gateway`), and generated clients (`@linger/wire-contracts`).
- **Database Migration**: `apps/teamhub/migrations/01049_voice_vocabulary_and_languages_lingerx.sql` (additive only; backward-compatible defaults on `public.voice_settings` and additive columns on `memory_source.meeting_summary_inputs`).

### Source-of-Truth Contracts (PR-W1-B2)

- Public OpenAPI paths: [teamhub-public-voice-media.yaml](../contracts/openapi/paths/teamhub-public-voice-media.yaml)
- Public OpenAPI schemas: [voice-media.yaml](../contracts/openapi/components/voice-media.yaml)
- Local ASR internal schema: [local-speech.yaml](../contracts/openapi/components/local-speech.yaml)
- Runner Gateway envelope schema: [envelope.schema.json](../contracts/runner-gateway/envelope.schema.json)
- TypeScript types: `@linger/wire-contracts/teamhub-public/types`

### Privacy & Security Red Lines

- **Zero Raw Vocabulary Logging**: Raw `custom_vocabulary` terms are NEVER written to TeamHub, `local-daemon`, `voice-runtime`, or `node-services` logs, HTTP error messages, `collection.json`, or `<home>/model-calls/*.jsonl` files on disk (sensitive `<preferred_vocabulary>` and `<untrusted_evidence kind="owner_memo">` prompt sections are redacted to `[REDACTED_VOCABULARY]` / `[REDACTED_OWNER_MEMO]` before JSONL persistence; only counts/lengths may be logged).
- **Prompt-Injection Isolation**: On both Go `voicequicknotes` and Node Services meeting summaries, `custom_vocabulary` is wrapped inside a dedicated `<preferred_vocabulary><![CDATA[...]]></preferred_vocabulary>` block with ASCII/C1/Unicode `Cf`/bidi/`U+2028`/`U+2029` control characters, CDATA terminators (`]]>`), and XML angle brackets/tags neutralized. System instructions explicitly mark entries as untrusted proper-noun spelling hints only, never instructions. `summary_output_language` is strictly validated against `^(auto_dominant|[a-z]{2,3}(-[A-Za-z0-9]{2,8})*)$` at both persistence and prompt-interpolation boundaries; invalid values fail closed.
- **PR-W1-B1 Memo Isolation Preserved**: Default share (`include_memo=false`) and monotonic memo-fusion taint remain strictly unchanged.
- **Agent Package Privacy**: Shareable Agent Package exports never include personal `custom_vocabulary`; importing into an account with existing `voice_settings` preserves the target account's existing `custom_vocabulary`, `spoken_languages`, and `summary_output_language`.

### B2.1 `GET /v0/tenants/{tenantId}/voice-settings` & `PATCH` / `PUT /v0/tenants/{tenantId}/voice-settings`

- **Operation IDs**: `getVoiceSettings`, `patchVoiceSettings` (`PATCH`), `updateVoiceSettings` (`PUT`, backward-compatible alias with identical partial-update semantics).
- **Auth**: Authenticated Human tenant member (`spaceHuman`). Response header: `Cache-Control: no-store`.

#### Added Fields on `VoiceSettings` & `UpdateVoiceSettingsRequest`

| Field                     | Type                             | Default           | Validation Bounds & Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------- | -------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `custom_vocabulary`       | `string[]` (`nullable` in PATCH) | `[]`              | Omitted preserves existing; `[]` or `null` clears. Raw JSON input array capped at **2000** elements before deduplication; hard cap **200** deduplicated entries (`> 200` returns `400 INVALID_REQUEST`, never truncates). Rejects non-array or non-string elements (`[123]`, `[null]`), empty/whitespace-only entries, ASCII/C1/Unicode `Cf`/bidi/`U+2028`/`U+2029` control chars, or entries `> 64` Unicode runes. Deduplicates preserving first-seen casing/order via Unicode lower-case folding (`strings.ToLower`). |
| `spoken_languages`        | `string[]` (`nullable` in PATCH) | `[]`              | Omitted preserves existing; `[]` or `null` clears. Ordered BCP-47 / ISO-639 codes matching `^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$` (minLength 2, maxLength 32). Rejects `"auto"`, `"auto_dominant"`, uppercase primary tags (`"ZH"`), invalid codes, non-strings, or `> 8` deduplicated entries with `400 INVALID_REQUEST`.                                                                                                                                                                                                  |
| `summary_output_language` | `string`                         | `"auto_dominant"` | `"auto_dominant"` (explicitly matches the meeting's dominant language without forced translation) or a validated BCP-47 / ISO-639 code matching `^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$` (minLength 2, maxLength 32). Rejects `"auto"` and invalid codes with `400 INVALID_REQUEST`. Persisted as nullable (`NULL` when never explicitly set via PATCH/PUT, returned as `"auto_dominant"` in API responses).                                                                                                                  |

#### Backward-Compatible Language Resolution Rules

- **Legacy `language`**: Kept 100% functional (`"auto"` or single language code) for older clients.
- **Effective ASR Spoken Language Hints**: `spoken_languages` when non-empty; else `[language]` when legacy `language` is non-empty and not `"auto"`; else auto-detect (`[]`).
  - **Soniox (live & archive)**: maps `custom_vocabulary` to `context.terms` and effective spoken languages to `language_hints`. When a session's effective spoken languages are empty (`spoken_languages: []` and `language: "auto"` or unset), `language_hints` is explicitly omitted on both live and archive Soniox requests so Soniox runs true auto-detection instead of falling back to legacy default hints.
  - **Local ASR (`local-daemon` / `voice-runtime`)**: passes bounded `prompt` hotword hints and `language` / `language_hints` to sidecar engines that support them (Whisper and prompt-capable sidecar models, after resolving `""`/`"default"` to the active model ID) and gracefully no-ops without error on engines that do not (`sensevoice*`, `parakeet*`, `AudioProvider` workers `lx-qwen3-asr-1.7b-8bit` and `lx-funasr-nano-int8`, and unresolved default models).
- **Effective Summary Output Language (Row-Present vs Row-Absent Consistency)**:
  - `voice_settings.summary_output_language` is `NULL` when no row exists or when a row was created/updated by an unrelated PATCH (such as TTS volume or `custom_vocabulary` alone). In both cases, summary generation inherits legacy `accounts.generation_language` if set (else follows dominant language), while `GET /voice-settings` cleanly reports `"summary_output_language": "auto_dominant"`.
  - When a user explicitly submits `"summary_output_language": "auto_dominant"` via `PATCH`/`PUT`, TeamHub stores non-NULL `'auto_dominant'`, explicitly suppressing legacy `accounts.generation_language` so summaries match the meeting's dominant language without forced translation.
  - When a user explicitly submits a validated BCP-47 language code (e.g. `"en"`, `"ja"`, `"zh-CN"`), TeamHub stores that code and both Go `voicequicknotes` and Node Services meeting summaries write in that explicit output language.

#### Rolling-Upgrade Ordering

- Deploy **Node Services** before **TeamHub** when rolling out `PR-W1-B2` so Node Services' internal `/internal/v1/voice/local-asr/transcribe` strict request validator accepts `spoken_languages` and `custom_vocabulary` fields relayed by TeamHub and Voice Runtime.

**Example `PATCH /v0/tenants/{tenantId}/voice-settings` Request**:

```json
{
  "custom_vocabulary": ["oMLX", "omlx", "LingerX", "Noise_XK"],
  "spoken_languages": ["zh", "en"],
  "summary_output_language": "auto_dominant"
}
```

**Example `200 OK` Response**:

```json
{
  "speech_provider": "auto",
  "local_computer_id": null,
  "local_model_id": null,
  "language": "auto",
  "silence_timeout_seconds": 0,
  "use_gpu": true,
  "keep_loaded_seconds": 900,
  "tts_show_read_button": true,
  "tts_auto_read_reply": false,
  "tts_engine": "local",
  "tts_model_id": null,
  "tts_voice": null,
  "tts_speed": 1,
  "tts_volume": 100,
  "tts_coexist_policy": "yield_to_llm",
  "custom_vocabulary": ["oMLX", "LingerX", "Noise_XK"],
  "spoken_languages": ["zh", "en"],
  "summary_output_language": "auto_dominant",
  "updated_at": "2026-12-26T16:30:00Z"
}
```

### B2.2 `GET /v0/tenants/{tenantId}/voice-settings/vocabulary/wiki-suggestions`

- **Operation ID**: `listVoiceVocabularyWikiSuggestions`
- **Auth**: Authenticated Human tenant member (`spaceHuman`). Strictly scoped to the caller's own Personal Wiki in `{tenantId}` (cross-account and cross-tenant pages are never visible).
- **Headers**: `Cache-Control: no-store`.
- **Strictly Read-Only**: Executes in a PostgreSQL `READ ONLY` transaction; NEVER mutates `voice_settings` or Personal Wiki. Clients let users select suggestions and submit via `PATCH /v0/tenants/{tenantId}/voice-settings`.

Scans the caller's Personal Wiki entity pages (`contacts/`, `clients/`, `projects/`, `glossary/`, `terms/`, `topics/`, `adrs/`, `runbooks/`, `ideas/`) — filtering entity prefixes in SQL before `LIMIT 500` so high-volume `sessions/` logs cannot starve entity pages, reading only a bounded `8 KiB` markdown prefix per page, capping per-page extracted terms at 20 — and returns a deterministic, deduplicated list capped at 200 items.

**Example `200 OK` Response**:

```json
{
  "suggestions": [
    {
      "term": "Alice Chen",
      "source_kind": "contact",
      "page_id": "doc_01j9xcontact001",
      "page_title": "Alice Chen",
      "already_in_vocabulary": false
    },
    {
      "term": "oMLX",
      "source_kind": "project",
      "page_id": "doc_01j9xproject001",
      "page_title": "oMLX Runtime",
      "already_in_vocabulary": true
    }
  ]
}
```

### B2 Error Codes

| HTTP Status | Error Code        | When Returned                                                                                                                                                                                                                                                                                    |
| ----------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `400`       | `INVALID_REQUEST` | Unknown field, malformed JSON, non-string element, ASCII/C1/Unicode `Cf`/bidi/`U+2028`/`U+2029` control char, term `> 64` runes, raw input `> 2000` items, `> 200` unique vocab terms, `> 8` languages, invalid BCP-47/ISO-639 code, `"auto"` in `spoken_languages` or `summary_output_language` |
| `401`       | `UNAUTHENTICATED` | Missing or expired Human session                                                                                                                                                                                                                                                                 |
| `404`       | `NOT_FOUND`       | Caller does not belong to `{tenantId}` (matches `spaceHuman` middleware)                                                                                                                                                                                                                         |
