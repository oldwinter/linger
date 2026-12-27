# Agent Operations Canvas (Phase 3) — Declarative Workflow, Review Send-Back & Risk-Tiered Diff Contract

This document freezes the TeamHub Ops Canvas Phase 3 backend wire contract for frontend (`PR-N4`) integration. It extends [Track B1](./ops-canvas-b1-contract.md), [Track B2](./ops-canvas-b2-contract.md), and [Track B3](./ops-canvas-b3-contract.md) with **zero PostgreSQL migrations**, **zero new polling loops**, strict tenant and owner isolation, and full backward compatibility with existing Ops Canvas layouts, live handoff wires, and Project Context Zones.

---

## Scope & Safety Guarantees

- **Zero SQL Migrations & Atomic Local Sidecar Persistence**:
  - Phase 3 wire metadata (`youReview`, `sendBackLimit`, `workflowTemplateId`, `sourceStepId`, `targetStepId`, `handIn`) and durable review/send-back run state (`sendBackCount`, `sendBackLimit`, `circuitBreakerTripped`, `sendBackHistory`) live inside TeamHub's existing per-tenant `0600` handoff-wire sidecar (`<parent(TEAMHUB_ARTIFACT_STORAGE_ROOT)>/ops-canvas/handoff-wires/<sha256>.json`).
  - Active imported `.linger-workflow.yaml` template metadata and per-account import idempotency receipts live in `<parent(TEAMHUB_ARTIFACT_STORAGE_ROOT)>/ops-canvas/workflow-templates/<sha256>.json` (`0700` directories, `0600` temp + `fsync` + atomic `rename`, cross-process `flock` / `LockFileEx`).
  - Existing Track B2 wires without Phase 3 fields decode cleanly with defaults `youReview: false` and `sendBackLimit: 3`.
- **Strict Tenant & Owner Isolation (Zero IDOR)**:
  - Every endpoint requires an active Human session (`401 UNAUTHENTICATED`), enforces Tenant boundaries (`404 NOT_FOUND`), restricts wire/workflow visibility and mutations strictly to the owning `accountId`, and authorizes every bound Room, Side Chat, Agent, or Task against the caller's live visible topology (`404 OPS_CANVAS_NODE_NOT_FOUND`).
  - All Phase 3 responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Preserved Track B2 & Track B3 Safety Invariants**:
  - Hard hop cap (`maxHops <= 5`) and tenant-wide alias-aware DAG cycle detection remain enforced across wire creation, updates, and atomic workflow imports.
  - Workflow import persistence is atomic: if persisting the workflow template sidecar fails after updating the handoff wire sidecar, the handoff sidecar is deterministically rolled back under lock so zero partial orphan wires remain.
  - Track B3 owner-scoped `pauseZone` checks remain enforced on `approve`, `send-back`, and triggers and **fail closed** (`503 OPS_CANVAS_UNAVAILABLE` / halted run) on any zone store read/lock error. Idempotent replay of an already-recorded `sendBackOperationId` (or already-dispatched `/approve`) still returns `200 OK` safely while a zone is paused.

---

## 1. Declarative `.linger-workflow.yaml` Schema (`<= 256 KiB`)

### Hard Parser & Fail-Closed Rules

- **Size cap**: Strictly `<= 262,144` bytes (`256 KiB`). Oversized YAML returns `413 OPS_CANVAS_PAYLOAD_TOO_LARGE`.
- **Fail-closed YAML AST checks**:
  - Single UTF-8 document only (rejects multi-document streams, NUL bytes, and illegal control characters).
  - Rejects YAML anchors (`&anchor`), aliases (`*alias`), and merge keys (`<<`).
  - Rejects deeply nested or oversized YAML bombs (`depth > 16` or total YAML AST nodes `> 4096`).
  - Rejects duplicate mapping keys, non-string keys, and unknown fields (`KnownFields(true)` plus explicit AST key checks).
- **Everyday Collaboration Vocabulary Only**:
  - Non-everyday developer/infrastructure keys, tools, permissions, and whole-word engineering terms inside `name`, `description`, `agent_role`, `outcomes`, `prompt`, or `when_outcome` (such as `git`, `worktree`, `branch`, `repo`, `ssh`, `code_path_allowlist`, `shell`, `kubectl`, `terraform`, `dockerfile`) are explicitly rejected with `code: "forbidden_vocabulary"`.
- **Monotonic Review Gate & Graph Safety**:
  - A handoff may add `you_review: true`, but can never override a source step's `you_review: true` with `you_review: false` (rejected with `code: "review_gate_bypass_forbidden"`, plus monotonic logical OR defense-in-depth during import and diff).
  - Rejects self-loops (`from == to`), duplicate `(from, to, trigger)` handoffs, directed cycles (`code: "workflow_cycle"`), and directed chains longer than `5` hops (`code: "max_hops_exceeded"`).

### Schema Reference

```yaml
schema_version: "1"
id: weekly-briefing-flow
name: Weekly Executive Briefing
description: Draft, review, and share the weekly team update.
steps:
  - id: draft_brief
    name: Draft Weekly Brief
    description: Gather highlights into a concise note.
    agent_role: writer
    assignee_hint: agent:act_writer_01
    hand_in: note # "document" | "note" | "outcome"
    you_review: true # pauses for owner approve or send-back before handoff
    send_back_limit: 3 # default 3, strict range 1..5
    outcomes:
      - ready_for_share
    prompt: Draft this week's highlights with key decisions and follow-ups.
    tools:
      - read_notes
      - draft_note
    permissions:
      - read_room
      - write_draft
  - id: share_brief
    name: Share Team Brief
    agent_role: coordinator
    assignee_hint: room:room_exec_01
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Post the approved weekly brief to the leadership room.
    tools:
      - send_message
    permissions:
      - post_room_message
handoffs:
  - from: draft_brief
    to: share_brief
    trigger: on_complete # "on_complete" | "on_approval"
    prompt: Share the owner-approved weekly brief with the leadership room.
    you_review: true
    send_back_limit: 3
    max_hops: 5 # 1..5, default 5
    when_outcome: ready_for_share
```

### Allowed Everyday Tools & Permissions (with Privilege Tiers)

| Category        | Tier 1 (Read / Draft)                                                                                                              | Tier 2 (Workspace Write)                                                                        | Tier 3 (External / Elevated)                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `tools[]`       | `read_notes`, `read_documents`, `search_workspace`, `search_wiki`, `summarize`, `draft_note`, `draft_document`, `create_checklist` | `schedule_reminder`, `edit_document`, `share_document`, `send_message`, `create_calendar_event` | `post_channel`, `send_email`, `external_webhook`, `connector_write`, `browser_action` |
| `permissions[]` | `read_room`, `read_wiki`, `read_documents`, `write_draft`                                                                          | `post_room_message`, `edit_shared_document`, `manage_calendar`                                  | `send_external_message`, `invoke_connector`, `publish_external`                       |

---

## 2. Node-Level `you_review` Gate, `send-back` Loop & Circuit Breaker

### Wire Configuration Extensions

`CreateOpsCanvasHandoffWireRequest`, `UpdateOpsCanvasHandoffWireRequest`, and `OpsCanvasHandoffWire` add backward-compatible optional fields (omitted by older Wave A2 clients without breaking TypeScript or wire compatibility):

- `youReview` (optional `boolean`, server default `false` when omitted): When `true`, completion of `source` pauses the run in `awaiting_review` instead of auto-dispatching downstream.
- `sendBackLimit` (optional `integer`, server default `3` when omitted, strict range `1..5`): Hard cap on owner send-backs per handoff run/chain. Values `< 1` or `> 5` are rejected with `400 INVALID_REQUEST` and server-clamped to `1..5` at runtime.
- Optional workflow provenance metadata on `OpsCanvasHandoffWire`: `workflowTemplateId`, `sourceStepId`, `targetStepId`, `handIn`.

### Run State Machine

```text
source settles
   │
   ├─► (zone paused) ─────────────────────────► cancelled (reasonCode: zone_paused)
   ├─► (cycle / hop > maxHops) ───────────────► blocked_cycle / blocked_max_hops
   ├─► (chain breaker already tripped) ───────► needs_you_escalated (0 dispatches)
   │
   └─► wire.youReview == true ────────────────► awaiting_review (approvalRequestId: hwrev_...)
                                                   │
         ┌─────────────────────────────────────────┼─────────────────────────────────────────┐
         │ POST .../approve                        │ POST .../send-back                      │ POST .../reject
         ▼                                         ▼                                         ▼
     dispatched                         sendBackCount < sendBackLimit?                   cancelled
 (downstream once,                    ├── YES: atomically dispatch revision              (owner_rejected)
  idempotent replay)                  │        wake to upstream source,
                                      │        sendBackCount++, stay awaiting_review
                                      │        (reasonCode: sent_back_for_revision)
                                      └── NO  (sendBackCount >= sendBackLimit):
                                               TRIP CIRCUIT BREAKER (0 dispatches!)
                                               status = needs_you_escalated
                                               circuitBreakerTripped = true
                                               return 409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED
```

### Concurrency & Circuit Breaker Invariants

1. **Per-Tenant Serialization & Immutable Run-Level Cap**: `approve`, `send-back`, `reject`, wire mutations, and triggers execute under `withWireLock(tenantID)` (in-process mutex + cross-process advisory file lock). Each run snapshots and persists its `sendBackLimit` upon creation/review entry (clamped `1..5`, default `3`), and `send-back` always enforces that persisted run-level cap so raising `wire.sendBackLimit` mid-flight cannot grant extra retries to an in-flight run. Concurrent `/send-back` calls cannot exceed the persisted cap, and concurrent `/approve` + `/send-back` calls cannot double-advance downstream.
2. **Idempotent Replay vs `pauseZone`**: Supplying `sendBackOperationId` (body) or `Idempotency-Key` (header) replays an already-recorded send-back (`200 OK`, `idempotentReplay: true`) even while a Project Context Zone is paused. Reusing the same key with different `feedback` or `reason` returns `409 IDEMPOTENCY_KEY_REUSED`. New send-backs while paused return `409 OPS_CANVAS_ZONE_PAUSED`.
3. **Escalated `needs_you_escalated` State**: Once tripped, further `/send-back` and `/approve` calls return `409 OPS_CANVAS_SEND_BACK_LIMIT_REACHED` (with structured `details[0]` reporting `code: "circuit_breaker_tripped"`), automated re-triggers on the same chain remain halted, and `GET /ops-canvas/snapshot` + `GET /ops-canvas/mobile-outline` surface a red `needs_you` approval node (`"Review send-back limit reached"`). The owner may dismiss/close the escalated run via `POST .../reject`.

---

## 3. Risk-Tiered Template Update Diff (`POST .../workflow/diff`)

`POST /v0/tenants/{tenantId}/ops-canvas/workflow/diff` compares `previousYaml` (or the caller's current exported Ops Canvas workflow when omitted) against `nextYaml` and returns `riskLevel: "low" | "elevated"`, `reasons[]`, `changes[]`, and `summary`.

### Hard Risk-Escalation Rules

| Condition                                                                                                                        | `riskLevel` | Machine Reason Code        |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------- |
| Step `you_review` changed `true -> false`                                                                                        | `elevated`  | `review_gate_removed`      |
| Deleting any step with `you_review: true`                                                                                        | `elevated`  | `review_gate_removed`      |
| Deleting any handoff with effective `you_review: true` (explicit or inherited from source step)                                  | `elevated`  | `review_gate_removed`      |
| Handoff effective `you_review` changed `true -> false`                                                                           | `elevated`  | `review_gate_removed`      |
| Adding any new tool to any step                                                                                                  | `elevated`  | `tool_added`               |
| Adding any new permission to any step                                                                                            | `elevated`  | `permission_added`         |
| Expanding step or workflow maximum privilege tier                                                                                | `elevated`  | `privilege_scope_expanded` |
| Raising `send_back_limit` on any step or handoff                                                                                 | `elevated`  | `send_back_limit_raised`   |
| Raising `max_hops` on any handoff                                                                                                | `elevated`  | `max_hops_raised`          |
| Adding a new handoff without an active `you_review: true` gate                                                                   | `elevated`  | `unreviewed_handoff_added` |
| Introducing a new external URI/webhook in a step or handoff prompt                                                               | `elevated`  | `external_egress_added`    |
| Wording, name, description, or prompt-only edits with intact review gates, unchanged tools/permissions, and non-increased limits | `low`       | _(empty `reasons[]`)_      |

---

## 4. HTTP Endpoints

All routes are mounted under `teamhub-public` (`contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml`):

| Method | Path                                                                 | Operation ID                   | Status Codes                                                           | CLI Parity                                 |
| ------ | -------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------ |
| `POST` | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/send-back` | `sendBackOpsCanvasHandoffWire` | `200`, `400`, `401`, `403`, `404`, `409`, `503`                        | `exempt` (`human_decider_only`, Hard DENY) |
| `GET`  | `/v0/tenants/{tenantId}/ops-canvas/workflow/export`                  | `exportOpsCanvasWorkflow`      | `200`, `401`, `404`, `503`                                             | `exempt` (`ui_workflow_only`)              |
| `POST` | `/v0/tenants/{tenantId}/ops-canvas/workflow/validate`                | `validateOpsCanvasWorkflow`    | `200`, `400`, `401`, `404`, `413`, `503`                               | `exempt` (`ui_workflow_only`)              |
| `POST` | `/v0/tenants/{tenantId}/ops-canvas/workflow/import`                  | `importOpsCanvasWorkflow`      | `201`, `200` (replay/dryRun), `400`, `401`, `404`, `409`, `413`, `503` | `exempt` (`ui_workflow_only`)              |
| `POST` | `/v0/tenants/{tenantId}/ops-canvas/workflow/diff`                    | `diffOpsCanvasWorkflow`        | `200`, `400`, `401`, `404`, `413`, `503`                               | `exempt` (`ui_workflow_only`)              |

### Realtime Event Synchronization

Phase 3 reuses TeamHub's existing `GET /v0/events` SSE invalidation (`resource.invalidated` with `resource: "ops-canvas"`). Invalidation broadcasts immediately on `send-back`, circuit-breaker escalation, and non-dry-run workflow imports.

---

## 5. Stable Error Codes

| HTTP  | Error Code                                   | When Returned                                                                                                                                                                                          |
| ----- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `409` | `OPS_CANVAS_SEND_BACK_LIMIT_REACHED`         | Send-back attempted at or above `sendBackLimit` (circuit breaker tripped -> `needs_you_escalated`), or `/approve` attempted on a tripped run. `details[0]` includes `code: "circuit_breaker_tripped"`. |
| `409` | `OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_REVIEW` | Send-back attempted on a run not currently in `awaiting_review` state.                                                                                                                                 |
| `400` | `OPS_CANVAS_WORKFLOW_INVALID`                | Fail-closed `.linger-workflow.yaml` validation error during `/workflow/import` or `/workflow/diff` (`details[]` lists structured field/code/reason issues).                                            |
| `413` | `OPS_CANVAS_PAYLOAD_TOO_LARGE`               | Workflow YAML exceeds `262,144` bytes (`256 KiB`) or HTTP request body exceeds endpoint ceiling.                                                                                                       |
| `409` | `OPS_CANVAS_WIRE_CYCLE_DETECTED`             | Imported workflow handoffs would create a self-loop or directed cycle on enabled wires.                                                                                                                |
| `409` | `OPS_CANVAS_ZONE_PAUSED`                     | New send-back or approve attempted while source or target belongs to an owner's paused Project Context Zone.                                                                                           |
| `404` | `OPS_CANVAS_NODE_NOT_FOUND`                  | Step binding references a Room, Agent, or Task that does not exist or is invisible to the caller.                                                                                                      |
| `404` | `OPS_CANVAS_WIRE_NOT_FOUND`                  | Wire does not exist or is owned by another account in the Tenant.                                                                                                                                      |
| `409` | `IDEMPOTENCY_KEY_REUSED`                     | Same `operationId` / `sendBackOperationId` / `Idempotency-Key` reused with different arguments.                                                                                                        |

---

## 6. Generated Type Paths

- **OpenAPI Source**:
  - [ops-canvas-lingerx.yaml](../contracts/openapi/components/ops-canvas-lingerx.yaml)
  - [teamhub-public-ops-canvas-lingerx.yaml](../contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml)
- **Generated TypeScript Types (`@linger/wire-contracts/teamhub-public/types`)**:
  - `contracts/generated/typescript/src/generated/teamhub-public/types.ts`
  - Schemas: `OpsCanvasHandoffSendBackRecord`, `OpsCanvasHandoffWireSendBackRequest`, `OpsCanvasHandoffWireSendBackResponse`, `OpsCanvasWorkflowHandInKind`, `OpsCanvasWorkflowDiffRiskLevel`, `OpsCanvasWorkflowStep`, `OpsCanvasWorkflowHandoff`, `OpsCanvasWorkflowTemplate`, `OpsCanvasWorkflowExportResponse`, `OpsCanvasWorkflowValidationIssue`, `OpsCanvasWorkflowValidateRequest`, `OpsCanvasWorkflowValidateResponse`, `OpsCanvasWorkflowImportRequest`, `OpsCanvasWorkflowImportResponse`, `OpsCanvasWorkflowDiffRequest`, `OpsCanvasWorkflowDiffReason`, `OpsCanvasWorkflowDiffChange`, `OpsCanvasWorkflowDiffSummary`, `OpsCanvasWorkflowDiffResponse`.
- **Generated Go Types**:
  - `github.com/simplexai-labs/linger/contracts-go/teamhubpublic` (`contracts/generated/go/teamhubpublic/openapi.gen.go`).
