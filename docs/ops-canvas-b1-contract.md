# Agent Operations Canvas (Track B1) — Frozen Backend Contract

This document freezes the TeamHub Track B1 wire contract, realtime invalidation events, error codes, and TypeScript/Go type export paths for the **LingerX Agent Operations Canvas** so Track A (2D infinite canvas frontend) can integrate against stable schemas without guesswork.

## Scope & Guarantees

- **Zero PostgreSQL migrations & cross-process file locking**: Layout persistence and `queue-after` rules are stored in local sidecar files (`0700` directories, `0600` files, written via temp file + `fsync` + atomic `rename`) under `<parent(TEAMHUB_ARTIFACT_STORAGE_ROOT)>/ops-canvas/`. Read-modify-write cycles (including multi-hop DAG cycle checks) are serialized per file using cross-process advisory file locking (`flock` on POSIX, `LockFileEx` on Windows). B1 sidecar locking guarantees strict serialization on a single host or lock-coherent shared volume; multi-host HA deployments without shared POSIX/Windows file locks are out of scope for B1.
- **Strict Tenant, Room & Per-Account Authorization**:
  - Every endpoint requires an active Human session (`401 UNAUTHENTICATED` without one) and enforces tenant ownership (`404 NOT_FOUND` across tenant boundaries) plus room membership, `/btw` cabin ownership, and work item visibility boundaries.
  - `queue-after` rules record their creating `(accountId, humanActorId)`. `POST /queue-after` verifies caller visibility of both `waitForNodeId` and `queuedNodeId` **before** per-account `(tenantId, accountId, operationId)` idempotency lookup. `GET /snapshot` and `GET /export.canvas` return only rules owned by the signed-in account whose referenced nodes remain visible. `DELETE /queue-after/{ruleId}` enforces owner matching and returns `404 OPS_CANVAS_RULE_NOT_FOUND` to other accounts in the same tenant.
- **Completable `queue-after` Orchestration & Production Wake Delivery**:
  - `waitForNodeId` is restricted to completable node kinds: `task`, `agent`, and `automation` (non-completable kinds such as `room`, `side_chat`, and `approval` are rejected with `400 INVALID_REQUEST`).
  - If `waitForNodeId` is already in terminal `done` state at creation time, the rule dispatches immediately in a single shot instead of stranding in `queued`.
  - Event-driven completion hooks wire `agentruntimestate.OnAgentLocalWorkSettled`, `workitem.OnWorkItemSettled`, `taskexecution.OnTaskSettled`, and `reminder.OnRoutineRunSettled` across all routine terminal commit paths including `WokeAgent=false` immediate completions (and `NodeSucceeded` honors resolved tasks even after archival).
  - Production `WakeDispatcher` re-verifies live room membership and `room_actor_participating` for both the rule-owning Human and target Agent (under membership-before-room locking) before publishing any `agent_runtime` handoff message, selects only rooms where the rule owner actively participates, returns an explicit error when no authorized room exists, and invokes `reminders.RunNow` via `reminder.IdempotentHumanCaller` so retries after post-commit failures create strictly one `routine_runs` record.
  - Rules persist cross-process in-flight wake claims (`ClaimToken`, `ClaimOwner`, `ClaimExpiresAt`) under `flock`/`LockFileEx` during `queued -> ready` so concurrent processes cannot duplicate-deliver or cancel an in-flight wake; Phase 3 checks `ClaimToken` ownership before committing `ready -> dispatched`, while failed deliveries release the claim and stay `ready` for retry.
  - `MaxQueueRulesPerTenant` (`1000`) counts active (`queued`/`ready`) rules only (`409 OPS_CANVAS_QUEUE_LIMIT_EXCEEDED`). Completed/cancelled terminal rules are automatically trimmed to the newest `200` audit records on write and never participate in cycle checks or duplicate-edge checks.
- **Honest Conflict Radar**:
  - `conflicts[]` only inspects actively **running** Local Runs (`ActiveRunStatus == "running"`) and live `herdr` terminal leases. `queued`-only runs (including managed tasks whose `ExecutionStatus == "running"` while their Local Run is still `queued`) and `in_progress` tasks without a live running run or terminal never produce conflicts.
  - Task workspace occupancy resolves from the active run's executing Agent rather than blindly attributing to `AssigneeActorIDs[0]`.
  - Default live TeamHub runtime conflict signals are primarily `workspace_overlap` (real `(ComputerID, WorkspaceGrantID)` on active non-isolated runs and live `herdr` terminal `Cwd` ancestor/equal paths on the same known host) and `resource_lock` (real `herdr_terminal` handles). `local_computers.workspace_grants` wire JSON (`{grant_id, label, mode}`) carries no host path and is never speculatively parsed for `path`/`root_path`.
  - `branch_overlap` and `worktree_overlap` trigger only when explicit real worktree/branch signals on the same known host computer are supplied (no automatic speculative branch guessing); isolated worktree tasks (`RunSpecV1.worktree.enabled == true`) sharing the same `base_branch` (for example `"main"`) produce **zero** `branch_overlap` or `workspace_overlap` conflicts.
  - When no real active overlap exists, the server returns `[]` and never fabricates conflicts.
- **Uncompromising Whitelist `.canvas` Export & Redaction**:
  - All snapshot strings, group labels, queue notes, and resource keys pass through hard credential redaction stripping API keys (`sk-*`, `pk-*`, `rk-*`, `hf_*`, `npm_*`, `AKIA*`, `AIza*`), Google OAuth tokens (`ya29.*`), GitHub/GitLab/Slack tokens (`ghp_*`, `github_pat_*`, `glpat-*`, `xoxb-*`), Slack incoming webhooks (`https://hooks.slack.com/services/...`), AWS SigV4 query signatures (`X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`), Bearer/Basic/JWT tokens, `Cookie:` / `Set-Cookie:` / `Authorization:` headers, PEM private key blocks (complete or truncated), credentialed URLs, and loopback capability paths.
  - `GET /export.canvas` applies a **strict field whitelist**: it emits only sanitized entity kinds, status badges, short redacted titles (fixed safe category templates for approval/question cards), fixed-template minimal summaries, canonical blocker IDs, group frames, and enum edge labels. Raw `question` prompts, error messages, wait reasons, routine run summaries, message bodies, and all local absolute/home filesystem paths (`/Users/...`, `/home/...`, `/tmp/...`, `~/...`, `C:\...`, UNC paths) are never emitted.

---

## HTTP Endpoints

All routes are mounted under `teamhub-public` (`contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml`):

| Method   | Path                                                     | Operation ID                | Status Codes                                             | Notes                                                                                                                                                                                                    |
| -------- | -------------------------------------------------------- | --------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/snapshot`             | `getOpsCanvasSnapshot`      | `200`, `401`, `404`, `503`                               | Unified topology snapshot (`generatedAt`, `revision`, `nodes[]`, `edges[]`, `conflicts[]`, `queueRules[]`, `layout`). `Cache-Control: no-store`.                                                         |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/queue-after`          | `createOpsCanvasQueueAfter` | `201`, `200` (replay), `400`, `401`, `404`, `409`, `503` | Per-account idempotent `A -> B` queue-after rule creation with visibility-first, completable-kind, anti-self, multi-hop anti-cycle, and active-limit enforcement; dispatches immediately if `A` is done. |
| `DELETE` | `/v0/tenants/{tenantId}/ops-canvas/queue-after/{ruleId}` | `cancelOpsCanvasQueueAfter` | `200`, `400`, `401`, `404`, `409`, `503`                 | Cancels an owned queued/ready rule and returns terminal `status: "cancelled"`. Idempotent on already-cancelled owned rules; returns `404` for rules owned by another account.                            |
| `PUT`    | `/v0/tenants/{tenantId}/ops-canvas/layout`               | `putOpsCanvasLayout`        | `200`, `400`, `401`, `404`, `413`, `503`                 | Persists bounded node coordinates (`nodes` required, duplicate trimmed IDs rejected), group frames, viewport, and `viewMode` locally (`0600` atomic write + file lock, `512 KiB` HTTP cap).              |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/export.canvas`        | `exportOpsCanvasDocument`   | `200`, `401`, `404`, `503`                               | Returns strictly whitelisted, path-and-secret redacted [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/) attachment (`lingerx-ops-canvas.canvas`).                                                     |

### Canonical Node IDs

Topology nodes use stable prefixed identifiers:

- `room:<roomId>` (`kind: "room"`)
- `side_chat:<roomId>` (`kind: "side_chat"`)
- `agent:<actorId>` (`kind: "agent"`)
- `task:<workItemId>` (`kind: "task"`)
- `automation:<routineId>` (`kind: "automation"`)
- `approval:<decisionId>` (`kind: "approval"`)

---

## Realtime Event Synchronization (No High-Frequency Polling)

Clients subscribe to TeamHub's existing SSE stream `GET /v0/events` via `createTeamHubEventTransport` (`apps/web/src/features/teamhub/event-transport.ts`).

- **Dedicated Ops Canvas Invalidation Hint**:
  - SSE event name: `resource.invalidated`
  - Payload:
    ```json
    {
      "tenant_id": "ten_01JZOPS000000000000000001",
      "resource": "ops-canvas",
      "id": "ten_01JZOPS000000000000000001"
    }
    ```
  - Emitted immediately on layout saves, queue-after create/cancel/dispatch transitions, and post-commit settlement callbacks (`OnAgentLocalWorkSettled`, `OnWorkItemSettled`, `OnTaskSettled`, `OnRoutineRunSettled`).
- **Related Live Invalidation Hints to Coalesce-Refetch Snapshot**:
  - `room`, `room-run-status`, `room-background-tasks`, `agents`, `work-items`, `computers`, `herdr-core`, `directory`, plus `stream.resync` on reconnect.
  - Recommended client behavior: debounce/coalesce incoming hints (e.g. `150ms-300ms`) and issue one `GET /v0/tenants/{tenantId}/ops-canvas/snapshot`, comparing `revision` before re-rendering.

---

## Generated TypeScript & Go Type Paths

- **OpenAPI Source**:
  - Components: [ops-canvas-lingerx.yaml](../contracts/openapi/components/ops-canvas-lingerx.yaml)
  - Paths: [teamhub-public-ops-canvas-lingerx.yaml](../contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml)
  - Invalidation enum: [human-events.yaml](../contracts/openapi/components/human-events.yaml)
- **Generated TypeScript Types (`@linger/wire-contracts/teamhub-public/types`)**:
  - File: `contracts/generated/typescript/src/generated/teamhub-public/types.ts`
  - Path keys under `paths`:
    - `"/v0/tenants/{tenantId}/ops-canvas/snapshot"`
    - `"/v0/tenants/{tenantId}/ops-canvas/queue-after"`
    - `"/v0/tenants/{tenantId}/ops-canvas/queue-after/{ruleId}"`
    - `"/v0/tenants/{tenantId}/ops-canvas/layout"`
    - `"/v0/tenants/{tenantId}/ops-canvas/export.canvas"`
  - Schema keys under `components["schemas"]`:
    - `OpsCanvasSnapshotResponse`, `OpsCanvasNode`, `OpsCanvasNodeKind`, `OpsCanvasNodeStatus`, `OpsCanvasTrigger`
    - `OpsCanvasEdge`, `OpsCanvasEdgeKind`
    - `OpsCanvasConflict`, `OpsCanvasConflictReasonKind`, `OpsCanvasConflictSeverity`
    - `OpsCanvasQueueRule`, `OpsCanvasQueueRuleStatus`, `CreateOpsCanvasQueueAfterRequest`, `OpsCanvasQueueAfterMutationResponse`, `OpsCanvasQueueAfterCancelResponse`
    - `OpsCanvasLayout`, `OpsCanvasLayoutUpdateRequest`, `OpsCanvasNodeGeometry`, `OpsCanvasGroupGeometry`, `OpsCanvasViewport`, `OpsCanvasViewMode`
    - `ObsidianJsonCanvasDocument`, `ObsidianJsonCanvasNode`, `ObsidianJsonCanvasEdge`
- **Web Event Transport Resource Union**:
  - `TeamHubInvalidationResource` in `apps/web/src/features/teamhub/teamhub-types.ts` includes `"ops-canvas"`.
- **Generated Go Types**:
  - Package: `github.com/simplexai-labs/linger/contracts-go/teamhubpublic` (`contracts/generated/go/teamhubpublic/openapi.gen.go`).

---

## Stable Error Codes (for Client i18n)

All errors use TeamHub's standard envelope `{"error": {"code", "message", "request_id", "details"?}}`. Clients should localize UI copy by `error.code`:

| HTTP  | Error Code                           | When Returned                                                                                                      | Structured Details                                                                             |
| ----- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `400` | `OPS_CANVAS_SELF_DEPENDENCY`         | `waitForNodeId === queuedNodeId`                                                                                   | `details[0] = { field: "queuedNodeId", code: "self_dependency", reason }`                      |
| `409` | `OPS_CANVAS_DEPENDENCY_CYCLE`        | New edge introduces a cycle (`A -> B -> C -> A`) within the caller's active DAG                                    | `details[0] = { field: "waitForNodeId", code: "dependency_cycle", reason: "Cycle path: ..." }` |
| `409` | `IDEMPOTENCY_KEY_REUSED`             | Same `(tenantId, accountId, operationId)` reused with different node pair                                          | —                                                                                              |
| `409` | `OPS_CANVAS_DUPLICATE_QUEUE_RULE`    | Active rule already exists for the same `(waitForNodeId, queuedNodeId)` under another `operationId`                | —                                                                                              |
| `409` | `OPS_CANVAS_RULE_ALREADY_DISPATCHED` | Attempted to cancel a rule whose wake callback is in flight or already dispatched                                  | —                                                                                              |
| `409` | `OPS_CANVAS_QUEUE_LIMIT_EXCEEDED`    | Tenant has reached the active (`queued` + `ready`) rule cap (`1000`)                                               | —                                                                                              |
| `404` | `OPS_CANVAS_NODE_NOT_FOUND`          | `waitForNodeId` or `queuedNodeId` does not exist or is not visible to the caller in this tenant                    | —                                                                                              |
| `404` | `OPS_CANVAS_RULE_NOT_FOUND`          | `ruleId` does not exist or is not owned by the caller's account in this tenant                                     | —                                                                                              |
| `413` | `OPS_CANVAS_PAYLOAD_TOO_LARGE`       | Layout request body exceeds `512 KiB`                                                                              | `details[0] = { field: "body", code: "too_large", limit_bytes: 524288, reason }`               |
| `400` | `OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED`   | Exceeds `2000` nodes, `200` groups, or `500` members per group                                                     | —                                                                                              |
| `400` | `INVALID_REQUEST`                    | Malformed JSON, missing `nodes`, duplicate trimmed node IDs, non-completable `waitForNodeId`, or out-of-range data | —                                                                                              |
| `401` | `UNAUTHENTICATED`                    | Missing or expired session                                                                                         | —                                                                                              |
| `404` | `NOT_FOUND`                          | Cross-tenant request                                                                                               | —                                                                                              |
| `503` | `OPS_CANVAS_UNAVAILABLE`             | Agent Operations Canvas service is unavailable                                                                     | —                                                                                              |

---

## Complete Redacted Sample Payload (`GET /ops-canvas/snapshot`)

```json
{
  "generatedAt": "2026-12-26T09:00:00Z",
  "revision": "rev_8f4c1a2e7b90d315",
  "nodes": [
    {
      "id": "room:room_01JZOPSROOM0000000001",
      "kind": "room",
      "title": "Release War Room",
      "status": "working",
      "summary": "Running (1 active): Verify release candidates",
      "roomId": "room_01JZOPSROOM0000000001",
      "runId": "th_run_01JZOPSRUN0000000001",
      "blockedBy": [],
      "triggers": [],
      "updatedAt": "2026-12-26T08:59:10Z"
    },
    {
      "id": "side_chat:room_01JZOPSSIDE0000000002",
      "kind": "side_chat",
      "title": "Hotfix Side Chat",
      "status": "waiting",
      "summary": "Side chat ready",
      "roomId": "room_01JZOPSSIDE0000000002",
      "parentRoomId": "room_01JZOPSROOM0000000001",
      "blockedBy": [],
      "triggers": [],
      "updatedAt": "2026-12-26T08:58:00Z"
    },
    {
      "id": "agent:act_01JZOPSAGENT000000001",
      "kind": "agent",
      "title": "Builder Alpha",
      "status": "working",
      "summary": "Working: Run Track B1 backend verification",
      "roomId": "room_01JZOPSROOM0000000001",
      "taskId": "wi_01JZOPSTASK0000000001",
      "agentId": "act_01JZOPSAGENT000000001",
      "runId": "th_run_01JZOPSRUN0000000001",
      "blockedBy": [],
      "triggers": [],
      "updatedAt": "2026-12-26T08:59:55Z"
    },
    {
      "id": "task:wi_01JZOPSTASK0000000001",
      "kind": "task",
      "title": "Implement Ops Canvas Track B1",
      "status": "working",
      "summary": "In progress",
      "roomId": "room_01JZOPSROOM0000000001",
      "taskId": "wi_01JZOPSTASK0000000001",
      "agentId": "act_01JZOPSAGENT000000001",
      "runId": "th_run_01JZOPSRUN0000000001",
      "blockedBy": [],
      "triggers": [],
      "updatedAt": "2026-12-26T08:59:55Z"
    },
    {
      "id": "task:wi_01JZOPSTASK0000000002",
      "kind": "task",
      "title": "Wire Track A Wave A2 Canvas",
      "status": "needs_you",
      "summary": "Waiting for 1 approval(s)",
      "roomId": "room_01JZOPSROOM0000000001",
      "taskId": "wi_01JZOPSTASK0000000002",
      "agentId": "act_01JZOPSAGENT000000001",
      "blockedBy": [
        "approval:dec_01JZOPSDECISION000001",
        "task:wi_01JZOPSTASK0000000001"
      ],
      "triggers": [],
      "updatedAt": "2026-12-26T08:59:30Z"
    },
    {
      "id": "automation:rtn_01JZOPSROUTINE0000001",
      "kind": "automation",
      "title": "Nightly CI Digest",
      "status": "waiting",
      "summary": "Active; last run succeeded",
      "roomId": "room_01JZOPSROOM0000000001",
      "agentId": "act_01JZOPSAGENT000000001",
      "automationId": "rtn_01JZOPSROUTINE0000001",
      "blockedBy": [],
      "triggers": [
        {
          "source": "schedule:daily",
          "targetRoomId": "room_01JZOPSROOM0000000001",
          "targetAgentId": "act_01JZOPSAGENT000000001",
          "deliveryTarget": "room:room_01JZOPSROOM0000000001"
        }
      ],
      "updatedAt": "2026-12-26T08:45:00Z"
    },
    {
      "id": "approval:dec_01JZOPSDECISION000001",
      "kind": "approval",
      "title": "CLI action confirmation",
      "status": "needs_you",
      "summary": "Awaiting CLI action confirmation",
      "roomId": "room_01JZOPSROOM0000000001",
      "taskId": "wi_01JZOPSTASK0000000002",
      "approvalId": "dec_01JZOPSDECISION000001",
      "agentId": "act_01JZOPSAGENT000000001",
      "blockedBy": [],
      "triggers": [],
      "updatedAt": "2026-12-26T08:59:30Z"
    }
  ],
  "edges": [
    {
      "id": "edge:approval_for:approval:dec_01JZOPSDECISION000001->task:wi_01JZOPSTASK0000000002",
      "fromNodeId": "approval:dec_01JZOPSDECISION000001",
      "toNodeId": "task:wi_01JZOPSTASK0000000002",
      "kind": "approval_for",
      "label": "approval required"
    },
    {
      "id": "edge:assigned_to:task:wi_01JZOPSTASK0000000001->agent:act_01JZOPSAGENT000000001",
      "fromNodeId": "task:wi_01JZOPSTASK0000000001",
      "toNodeId": "agent:act_01JZOPSAGENT000000001",
      "kind": "assigned_to",
      "label": "assigned"
    },
    {
      "id": "edge:queued_after:task:wi_01JZOPSTASK0000000001->task:wi_01JZOPSTASK0000000002",
      "fromNodeId": "task:wi_01JZOPSTASK0000000001",
      "toNodeId": "task:wi_01JZOPSTASK0000000002",
      "kind": "queued_after",
      "label": "queued after"
    },
    {
      "id": "edge:side_chat_of:room:room_01JZOPSROOM0000000001->side_chat:room_01JZOPSSIDE0000000002",
      "fromNodeId": "room:room_01JZOPSROOM0000000001",
      "toNodeId": "side_chat:room_01JZOPSSIDE0000000002",
      "kind": "side_chat_of",
      "label": "side chat"
    }
  ],
  "conflicts": [],
  "queueRules": [
    {
      "ruleId": "qrule_01a2b3c4d5e6f708",
      "operationId": "op-wave-a2-after-b1",
      "waitForNodeId": "task:wi_01JZOPSTASK0000000001",
      "queuedNodeId": "task:wi_01JZOPSTASK0000000002",
      "status": "queued",
      "note": "Start Track A Wave A2 after B1 contract lands",
      "createdAt": "2026-12-26T08:59:40Z",
      "updatedAt": "2026-12-26T08:59:40Z"
    }
  ],
  "layout": {
    "version": 1,
    "viewMode": "topology",
    "nodes": {
      "room:room_01JZOPSROOM0000000001": {
        "x": 0,
        "y": 0,
        "width": 320,
        "height": 160
      },
      "task:wi_01JZOPSTASK0000000001": {
        "x": 400,
        "y": 0,
        "width": 320,
        "height": 160
      }
    },
    "groups": [],
    "viewport": {
      "x": 0,
      "y": 0,
      "zoom": 1
    },
    "updatedAt": "2026-12-26T08:59:45Z"
  }
}
```

## Redacted `.canvas` Export Sample (`GET /ops-canvas/export.canvas`)

```json
{
  "nodes": [
    {
      "id": "group:lane:room",
      "type": "group",
      "x": -36,
      "y": -56,
      "width": 392,
      "height": 252,
      "label": "Rooms"
    },
    {
      "id": "room:room_01JZOPSROOM0000000001",
      "type": "text",
      "x": 0,
      "y": 0,
      "width": 320,
      "height": 160,
      "color": "5",
      "text": "## Release War Room\n\n- Kind: `room`\n- Status: `working`\n- Summary: Active room execution"
    }
  ],
  "edges": []
}
```
