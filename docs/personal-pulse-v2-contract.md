# Personal Pulse v2 Frozen Wave 1 Contract

- **Status**: Frozen for Wave 2 frontend implementation
- **Scope**: TeamHub Public API (`/v0/tenants/{tenantId}/personal-pulse/*`), Agent Read-Only API (`/api/agent/v1/personal-pulse/goals/query`), Async Synthesis Worker (`maintenance.personal_pulse_synthesize`), and Node Services Workload (`personal_pulse`)
- **Migration**: `apps/teamhub/migrations/*_personal_pulse_v2_engine.sql` (sequential migration number assigned on merge; self-contained and reversible via `-- +goose Down`)
- **OpenAPI Sources**:
  - `contracts/openapi/paths/teamhub-public-personal-pulse.yaml`
  - `contracts/openapi/components/personal-pulse.yaml`
  - `contracts/openapi/paths/agent-personal-pulse.yaml`
  - `contracts/openapi/components/agent-personal-pulse.yaml`
  - `contracts/openapi/node-services-internal/openapi.yaml`

---

## 1. Backwards-Compatibility Guarantees

All Wave 1 contract extensions are strictly additive:

1. **Zero breaking changes to existing required fields**: Every existing field on `PersonalMomentsEditionResponse`, `PersonalMomentItem`, `PersonalIdea`, `PersonalGoal`, `PersonalGoalCheckpoint`, and `PersonalGoalBoundaries` keeps its exact wire name, type, and validation semantics.
2. **Host-locked Goal contracts preserved (`contract_locked`)**: `contract_locked`, `contract_revision`, `contract_locked_at`, `checkpoints`, `boundaries`, optimistic revision conflict checking (`409 GOAL_CONTRACT_REVISION_CONFLICT`), and lock enforcement (`409 GOAL_CONTRACT_LOCKED`) remain 100% intact for Wave 2 progressive disclosure (collapsing advanced constraints in the UI without losing backend enforcement).
3. **Agent read-only contract untouched**: `POST /api/agent/v1/personal-pulse/goals/query` (`operationId: queryAgentPersonalGoals`) keeps its exact request/response schema and tenant+owner isolation.
4. **Locale precedence**: Output language resolves strictly as `explicit query/body locale > accounts.generation_language > Accept-Language > detected content language > en`. Mixed Simplified Chinese prose containing English technical identifiers (e.g. `TypeScript`, `PostgreSQL`, `GitHub`, `LingerX`, `PR #2645`, `Notion`) is accepted by the locale guard.

---

## 2. Public HTTP Endpoints

All endpoints require an authenticated Human session scoped to `tenantId`, return `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, and map cross-tenant requests to `404 TENANT_NOT_FOUND`.

| Method   | Path                                                                   | Operation ID                          | Purpose                                                                                                                                      |
| -------- | ---------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/v0/tenants/{tenantId}/personal-pulse/moments`                        | `getPersonalMomentsEdition`           | Cache-first read of the owner's curated daily Moments edition (`<= 5` curated cards + `overflow_moments`, async `generating` status)         |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/moments/feedback`               | `recordPersonalMomentFeedback`        | Record feedback on a Moment card (`stay_silent` writes a 30-day topic+entity cooldown; `tell_sooner`/`keep_note` clears exposure fatigue)    |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/moments/seen`                   | `markPersonalMomentsSeen`             | Advance the owner's read watermark                                                                                                           |
| `GET`    | `/v0/tenants/{tenantId}/personal-pulse/ideas`                          | `listPersonalIdeas`                   | List owner's Ideas with additive `suggestion_category`, `run_prompt`, and `topic_signature`                                                  |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/ideas`                          | `createPersonalIdea`                  | Capture a manual Idea spark (optional `suggestion_category`, `run_prompt`)                                                                   |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/ideas/distill`                  | `distillPersonalIdeas`                | Run Layer 1-4 semantic distillation (evicting resolved items and honoring dismissed topic signatures & 30-day suppressions)                  |
| `PATCH`  | `/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}`                 | `updatePersonalIdea`                  | Update Idea status/copy/metadata (`status=dismissed` persists a 30-day topic cooldown; restoring clears it)                                  |
| `DELETE` | `/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}`                 | `deletePersonalIdea`                  | Permanently delete an Idea                                                                                                                   |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote`         | `promotePersonalIdeaToGoal`           | Atomically promote an Idea into a Goal                                                                                                       |
| `GET`    | `/v0/tenants/{tenantId}/personal-pulse/goals`                          | `listPersonalGoals`                   | List Goals (with additive `next_step_nudge`) and up to 3 grounded Goal recommendations                                                       |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/goals`                          | `createPersonalGoal`                  | Create a Goal brief                                                                                                                          |
| `PATCH`  | `/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}`                 | `updatePersonalGoal`                  | Update Goal fields, verify checkpoints, or toggle `contract_locked`                                                                          |
| `DELETE` | `/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}`                 | `deletePersonalGoal`                  | Delete a Goal                                                                                                                                |
| `POST`   | `/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item` | `spawnPersonalGoalWorkItem`           | Atomically create and link a Work Item to a Goal                                                                                             |
| `GET`    | `/v0/tenants/{tenantId}/personal-pulse/curation`                       | `getPersonalPulseCuration`            | Read owner's explicit curation focus, muted topics, and nightly morning schedule                                                             |
| `PUT`    | `/v0/tenants/{tenantId}/personal-pulse/curation`                       | `updatePersonalPulseCuration`         | Save owner's focus prompt, muted topics, auto-nightly toggle, morning hour, and timezone                                                     |
| `GET`    | `/v0/tenants/{tenantId}/personal-pulse/dream-curation-status`          | `getPersonalPulseDreamCurationStatus` | Lightweight Wiki-home status endpoint returning active/shadow rule counts, queued clues, and synthesis schedule without reading full Moments |

---

## 3. Async Cache-First Semantics & `generating` Polling Contract

### 3.1 Normal Read (`GET /personal-pulse/moments`, `refresh=false`)

1. TeamHub checks `public.personal_pulse_editions` keyed by `(tenant_id, owner_actor_id, edition_day, locale)`.
2. **Cache hit**: Returns immediately (`<10ms`) with `generation_source: "llm" | "fallback"`, `generated_at`, `curated_count` (`<= 5`), `moments` (top curated stream, max 1 card per `topic_signature`), `overflow_moments`, and live feedback/read-watermark overlays.
3. **Cold miss**: Assembles an instant, warm, jargon-free fallback edition from Layer 1-3, persists it to `personal_pulse_editions`, enqueues `maintenance.personal_pulse_synthesize` on River (`QueueGeneration`), and returns immediately with `generation_source: "fallback"` and `generating: true`.

### 3.2 Manual Refresh (`GET /personal-pulse/moments?refresh=true`)

1. Sets `personal_pulse_state.synthesis_requested_at = now` and enqueues a high-priority (`Priority: 1`) `maintenance.personal_pulse_synthesize` River job.
2. Returns the current cached (or instant fallback) edition immediately with `generating: true`.
3. **Frontend Polling Rule (Wave 2)**:
   - While `response.generating === true`, poll `GET /v0/tenants/{tenantId}/personal-pulse/moments?day=<day>&locale=<locale>` (with `refresh=false`!) every `3000ms` (up to `90s` max).
   - Once the River worker finishes and persists the new edition (clearing `synthesis_requested_at`), the next poll returns `generating: false`, updated `generated_at`, and `generation_source: "llm"` (or `"fallback"` if no model was reachable).
   - Server automatically clears stale `generating` indicators after `3 minutes` (`GeneratingInFlightWindow`) so clients never spin indefinitely if a worker restarts.

### 3.3 Scheduled & Incremental Background Synthesis

- Periodic sweep `maintenance.personal_pulse_synthesis_sweep` runs every `15 minutes`:
  1. **Local Morning Window**: If `curation.auto_nightly_enabled === true`, local hour in `curation.timezone` is `>= curation.local_morning_hour`, and no edition exists for today's local date, enqueues `maintenance.personal_pulse_synthesize`.
  2. **Significant-Signal Incremental Refresh**: If `>= 6 hours` have elapsed since the owner's last `generated_at` and new `meeting_memos`, `tracking_items`, `work_items`, or `pocket_notes` arrived since `generated_at`, enqueues `maintenance.personal_pulse_synthesize`.
- Async model budget is `90s` (`25s` local loopback oMLX attempt + `65s` runtime fallback via `KindPersonalPulse = "personal_pulse"`). Pending model calls (`MODEL_CALL_PENDING`) or offline Local Computers snooze the River job for `30s` cleanly without overwriting an existing edition, bounded by the `3 minute` retry window after which the worker clears `synthesis_requested_at`, preserves any cached edition (or seeds fallback if none exists), and releases the unique job key.

---

## 4. Schema Extensions & Example Payloads

### 4.1 `GET /v0/tenants/{tenantId}/personal-pulse/moments`

New optional fields on `PersonalMomentsEditionResponse`:

- `generation_source`: `"llm" | "fallback"`
- `generating`: `boolean`
- `model_name`: `string`
- `curated_count`: `integer` (count of curated cards in `moments`, capped at `5`)
- `overflow_moments`: `PersonalMomentItem[]`

New optional fields on `PersonalMomentItem`:

- `evidence_refs`: `PersonalIdeaEvidenceItem[]` (every LLM-synthesized card is strictly grounded in real input `evidence_id`s; ungrounded cards are dropped server-side)
- `recommended_action`: `{ label, action_kind: "chat"|"open"|"delegate"|"verify"|"review", route_path?, run_prompt? }`
- `topic_signature`: `string`

Example response excerpt:

```json
{
  "edition_slot": "morning",
  "reference_day": "2026-12-27",
  "generated_at": "2026-12-27T00:05:12Z",
  "headline": "Two things stand out first today: the Q1 launch checklist and your follow-up with Alex.",
  "summary_narration": "Good morning. Two things stand out today: the Q1 launch checklist is ready for review, and your note from yesterday's design sync still needs a reply.",
  "highlights": [
    "Review the Q1 launch checklist before 3 PM.",
    "Reply to Alex on the API migration timeline."
  ],
  "generation_source": "llm",
  "synthesis_mode": "llm",
  "generating": false,
  "model_name": "local/qwen3-8b",
  "curated_count": 2,
  "locale": "en",
  "metrics": {
    "active_goals": 2,
    "locked_contracts": 1,
    "verified_checkpoints": 3,
    "fresh_ideas": 4,
    "completed_work_items": 5,
    "active_proactive_rules": 2
  },
  "focus_priorities": [
    {
      "rank": 1,
      "kind": "goal",
      "title": "Ship Q1 release cleanly",
      "subtitle": "50% done · weekly check-in",
      "status_label": "on_track",
      "route_path": "/t/ten_1/goals?goal=goal_1"
    }
  ],
  "moments": [
    {
      "key": "tracking:ti_01",
      "category": "needs_you",
      "kind": "work_running",
      "title": "Reply to Alex on API migration timeline",
      "summary": "From your private meeting memo yesterday; you offered to confirm the migration window today.",
      "timestamp": "2026-12-26T16:20:00Z",
      "source_label": "Meeting notes",
      "source_ref": "cap_01",
      "route_path": "/t/ten_1/library/meetings?entry=cap_01",
      "topic_signature": "topic:9f3a2b1c4d5e",
      "evidence_refs": [
        {
          "label": "Design Sync",
          "kind": "meeting_memo",
          "ref": "cap_01",
          "date": "2026-12-26"
        }
      ],
      "recommended_action": {
        "label": "Have assistant draft reply",
        "action_kind": "delegate",
        "route_path": "/t/ten_1/library/meetings?entry=cap_01",
        "run_prompt": "Draft a concise reply to Alex confirming our Q1 API migration window based on yesterday's Design Sync memo."
      },
      "is_new": true,
      "priority_score": 468
    }
  ],
  "overflow_moments": [],
  "dreaming_rules": [],
  "hidden_count": 0,
  "new_count": 1,
  "clues_count": 2
}
```

### 4.2 `GET /v0/tenants/{tenantId}/personal-pulse/ideas`

New optional fields on `PersonalIdea`:

- `suggestion_category`: `"errand" | "connection" | "unblock" | "wiki_gap" | "manual"`
- `run_prompt`: `string` (natural-language starter prompt for launching an Another Me conversation directly)
- `topic_signature`: `string` (used for cross-source deduplication and 30-day dismissal cooldown)

Example Idea item:

```json
{
  "id": "idea_01",
  "tenant_id": "ten_1",
  "owner_actor_id": "actor_1",
  "source_key": "cluster:9f3a2b1c4d5e",
  "origin_kind": "meeting",
  "status": "fresh",
  "title": "Send Q1 API migration summary to Alex",
  "summary": "Your private memo from Design Sync and Personal Wiki note on API Migration both flag an open timeline confirmation.",
  "why_now": "You promised to follow up before Friday.",
  "suggested_first_step": "Draft a 3-bullet timeline update referencing the Wiki page.",
  "suggestion_category": "errand",
  "run_prompt": "Draft a 3-bullet API migration timeline summary for Alex using my API Migration wiki page and Design Sync memo.",
  "topic_signature": "topic:9f3a2b1c4d5e",
  "evidence": [
    {
      "label": "Design Sync",
      "kind": "meeting_memo",
      "ref": "cap_01",
      "date": "2026-12-26"
    }
  ],
  "tags": ["follow-up", "meeting"],
  "confidence": 88,
  "locale": "en",
  "created_at": "2026-12-27T00:05:12Z",
  "updated_at": "2026-12-27T00:05:12Z"
}
```

### 4.3 `GET /v0/tenants/{tenantId}/personal-pulse/goals`

New optional field on `PersonalGoal`:

- `next_step_nudge`: `string` (<= 280 chars; LLM coach-style next-step nudge overlaid from the latest persisted edition, falling back to `recommended_next_step`).

### 4.4 `GET` / `PUT /v0/tenants/{tenantId}/personal-pulse/curation`

Request body for `PUT` (partial update; omitted fields keep their persisted values):

```json
{
  "focus_prompt": "Focus on Q1 launch blockers and customer interviews this week",
  "muted_topics": ["legacy billing notices"],
  "auto_nightly_enabled": true,
  "local_morning_hour": 7,
  "timezone": "Asia/Shanghai"
}
```

Response (`200 OK`):

```json
{
  "focus_prompt": "Focus on Q1 launch blockers and customer interviews this week",
  "muted_topics": ["legacy billing notices"],
  "auto_nightly_enabled": true,
  "local_morning_hour": 7,
  "timezone": "Asia/Shanghai",
  "updated_at": "2026-12-27T01:10:00Z"
}
```

Validation errors (`400 INVALID_REQUEST`):

- `local_morning_hour` outside `0..23`
- `timezone` not a recognized IANA timezone name
- `muted_topics` exceeding 32 entries

### 4.5 `GET /v0/tenants/{tenantId}/personal-pulse/dream-curation-status`

Lightweight endpoint replacing Wiki Home's legacy call to `GET /personal-pulse/moments`. Never invokes LLM synthesis or scans full Moments tables.

Response (`200 OK`):

```json
{
  "active_proactive_rules": 3,
  "shadow_proactive_rules": 1,
  "clues_count": 4,
  "dreaming_rules": [
    {
      "id": "rule_1",
      "text": "Urgent client replies -> Tell now",
      "status": "active",
      "source": "user",
      "created_at": "2026-12-20T09:00:00Z"
    }
  ],
  "auto_nightly_enabled": true,
  "local_morning_hour": 7,
  "timezone": "Asia/Shanghai",
  "last_synthesized_at": "2026-12-27T00:05:12Z",
  "generating": false
}
```

---

## 5. Error Codes

| HTTP Status | Error Code                        | Trigger                                                                                        |
| ----------- | --------------------------------- | ---------------------------------------------------------------------------------------------- |
| `400`       | `INVALID_REQUEST`                 | Invalid query/body payload, invalid timezone, invalid `local_morning_hour`, invalid enum value |
| `401`       | `UNAUTHENTICATED`                 | Missing or expired Human session                                                               |
| `404`       | `TENANT_NOT_FOUND`                | Session lacks membership in `tenantId`                                                         |
| `404`       | `PERSONAL_PULSE_NOT_FOUND`        | Idea or Goal ID does not exist for the signed-in owner                                         |
| `409`       | `GOAL_CONTRACT_LOCKED`            | Attempt to mutate checkpoints/outcome on a host-locked Goal                                    |
| `409`       | `GOAL_CONTRACT_REVISION_CONFLICT` | Stale `expected_contract_revision` on Goal update                                              |
| `409`       | `IDEA_ALREADY_PROMOTED`           | Attempt to promote an already-promoted Idea                                                    |
| `409`       | `PERSONAL_PULSE_LIMIT_REACHED`    | Active Idea (`80`) or Goal (`40`) cap reached                                                  |
| `413`       | `PAYLOAD_TOO_LARGE`               | Request body exceeds `64 KiB`                                                                  |
| `503`       | `SERVICE_UNAVAILABLE`             | Personal Pulse or Work Item service not configured                                             |

---

## 6. Node Services Workload Routing Note (Wave 2/3 Follow-Up)

- Internal model calls now use `ModelCallKind = "personal_pulse"` (`roomagent.KindPersonalPulse`).
- Node Services (`apps/node-services/src/runtime-model-call-workload.ts`) routes `"personal_pulse"` via `system_model_routes["personal_pulse"]`, falling back cleanly to `system_model_routes["profile_insight"]`, and finally to the owner's default Another Me placement (or local oMLX when attempted first by `ChainSynthesizer`).
- The `*_personal_pulse_v2_engine.sql` migration (sequential migration number assigned on merge) expands the PostgreSQL `system_model_routes_workload_kind_check` constraint to permit `'personal_pulse'`. Exposing `"personal_pulse"` in the public Settings UI enum (`contracts/openapi/components/system-model-routes.yaml` + `apps/web/src/features/settings/system-models-shared.ts`) is deferred to Wave 2/3 so Wave 1 maintains zero `apps/web/**` edits.
