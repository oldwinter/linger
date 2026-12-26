# Agent Operations Canvas (Track B2) — Live Handoff Wire Backend Contract

This document specifies the TeamHub Track B2 wire contract, safety circuit breakers, realtime invalidation events, error codes, and generated TypeScript/Go type paths for **Live Handoff Wires** on the LingerX Agent Operations Canvas. It extends [Track B1](./ops-canvas-b1-contract.md) without PostgreSQL migrations or new polling channels so Track A (Wave A2 frontend) can integrate against stable schemas.

## Scope & Safety Guarantees

- **Zero PostgreSQL Migrations & Cross-Process Locking**:
  - Live handoff wires, run receipts, active multi-hop lineage entries, and deleted wire tombstones are persisted locally in `<parent(TEAMHUB_ARTIFACT_STORAGE_ROOT)>/ops-canvas/handoff-wires/<sha256>.json` (`0700` directories, `0600` files, temp file + `fsync` + atomic `rename`).
  - All read-modify-write transitions (including concurrent cycle checks, Cut-to-Cancel, idempotency checks, and single-shot delivery claims) are serialized per tenant under cross-process advisory file locking (`flock` on POSIX, `LockFileEx` on Windows).
- **Strict Endpoint Validation & Owner/Tenant Authorization**:
  - `source`: `{ kind: "room" | "agent" | "task", id: string }` (trimmed, opaque non-whitespace ID `1..128` chars; visible Side Chats are accepted as `kind: "room"`).
  - `target`: `{ kind: "room" | "agent", id: string }` (trimmed, opaque non-whitespace ID `1..128` chars).
  - `trigger`: `"on_complete" | "on_approval"`.
  - `handoffPromptTemplate`: required valid UTF-8 string bounded to `1..2000` runes in both OpenAPI and Go; credentials are redacted on write and dispatch.
  - `requireOwnerApproval`: defaults to `true` when omitted.
  - `maxHops`: integer `1..5` (defaults to `5`; rejected with `400 INVALID_REQUEST` outside `1..5` and server-clamped `<= 5` at runtime).
  - Every endpoint requires an active Human session (`401 UNAUTHENTICATED`), enforces Tenant boundaries (`404 NOT_FOUND`), enforces caller visibility of `source` and `target` before idempotency/cycle checks (`404 OPS_CANVAS_NODE_NOT_FOUND`), and restricts wire visibility/mutation/approval strictly to the wire's creating `accountId` (`404 OPS_CANVAS_WIRE_NOT_FOUND` to other accounts in the same Tenant).
  - Production `WakeDispatcher.DispatchHandoff` re-verifies live `active_room_members`, `room_actor_participating`, and `/btw` ownership under canonical membership-before-room lock ordering at delivery time so revoked members can never hijack delayed handoffs (`403 OPS_CANVAS_TARGET_UNAUTHORIZED`, 0 messages written).
- **Non-Negotiable Safety Circuit Breakers**:
  1. **Atomic Alias-Aware DAG Cycle Detection (Create, Re-enable & Endpoint Mutation)**:
     - Rejects self-loops (`A -> A`), direct room/agent execution-alias self-loops (`room:dm -> agent:a` or `agent:a -> room:dm` where `a` is `dm`'s direct agent), and any multi-hop directed cycle (`A -> B -> C -> A`, including cross-kind cycles through direct rooms/side chats and re-enabling a previously disabled wire via `PATCH enabled=true` or mutating `source`/`target`) across all `enabled` wires in the Tenant under the atomic file lock.
     - Returns HTTP `409 Conflict` with error code `OPS_CANVAS_WIRE_CYCLE_DETECTED`, a descriptive message naming the cycle nodes, and `details[0] = { field: "target", code: "self_loop" | "wire_cycle", reason: "Cycle path: ..." }`. Any node in a cross-account cycle not visible to the caller is redacted as `[restricted-node]`.
  2. **Runtime Hard Hop Cap (`maxHops <= 5`) + Trusted Structural `messageId` Lineage + Idempotent `operationId`**:
     - Every execution carries immutable lineage metadata (`chainId`, `hopCount`, `visitedNodeIds`, `operationId`) stored in the `0600` sidecar under trusted `DispatchedMessages` entries keyed strictly by the persisted `MessageID` returned by `WakeDispatcher.DispatchHandoff` (24h TTL). `LatestSettledAgentRun` queries only structured `source_message_id` links from `agent_runtime_inputs` / `agent_local_run_inputs` (checking all coalesced input message IDs, with zero message-body prose parsing) so external/webhook `agent_runtime` prose can never spoof lineage, coalesced non-handoff messages never overwrite a real wake's lineage, and failed/cancelled or unrelated human conversation runs never inherit stale lineage.
     - Runtime enforces both `incomingHopCount < min(wire.maxHops, 5)` (hops 1..5 allowed; hop 6 hard-blocked with `status: "blocked_max_hops"`, `reasonCode: "max_hops_exceeded"`) and `target not in visitedNodeIds` (`status: "blocked_cycle"`, `reasonCode: "runtime_cycle_detected"`).
     - Duplicate trigger events with the same `(wireId, operationId)` or `(wireId, sourceEventId)` are strictly idempotent across concurrent replays and restarts.
  3. **Fail-Closed Owner Approval / High-Risk / Cross-Trust-Domain `Needs you` Gate**:
     - Before dispatching, every candidate run passes through `EvaluateHandoffRisk`:
       - `wire.requireOwnerApproval == true` (`reasonCode: "owner_approval_required"`),
       - Target Room or Agent attached to an enabled external channel bridge (`external_channel_bindings`, `external_conversation_links`, or `im_channel_bindings` -> `reasonCode: "external_channel_target"`),
       - Cross-trust-domain boundary (target Agent owned/sponsored by another human or computer, cross-computer Agent-to-Agent crossing, or any private `/btw` cabin, Direct DM room, Thread inside a private room, or standard Side Chat of a Direct room — resolved via bounded recursive ancestry CTE over `parent_room_id` and `side_chat_of_room_id` — crossing into a multi-human shared room -> `reasonCode: "cross_trust_domain"`),
       - Structural external URI/webhook reference in `handoffPromptTemplate` (`reasonCode: "external_egress_risk"`),
       - Organization Enterprise Policy Lock (`handoff.dispatch` or `outbound_send` locked, or graduated autonomy disabled -> `reasonCode: "policy_approval_required"`),
       - Enterprise Policy Lock lookup error (fail-closed -> `reasonCode: "policy_evaluation_failed"`),
       - Risk assessor missing (`nil`) or lookup error (fail-closed -> `reasonCode: "risk_evaluation_failed"`).
     - Any matching condition suspends the run in `awaiting_approval` (`approvalRequestId: "hwapr_..."`), projects an `approval:<approvalRequestId>` node with `status: "needs_you"` and marks the target node `status: "needs_you"` in `GET /ops-canvas/snapshot`, and broadcasts an SSE invalidation hint. Execution dispatches only after explicit Human owner approval via `POST /handoff-wires/{wireId}/approve` (which re-verifies wire enabled state, hop cap, cycle lineage, and live target membership under the wire lock).
  4. **Linearized Cut-to-Cancel (`DELETE` or `PATCH enabled=false`)**:
     - Dispatch in both `TriggerHandoff` (after unlocked risk evaluation) and `ApproveRun` re-verifies wire enabled state and linearizes dispatch + commit under the per-tenant wire lock, eliminating TOCTOU windows where a cut or disabled wire could still dispatch.
     - Immediately transitions all pending `queued` and `awaiting_approval` runs on that wire to `cancelled` with `reasonCode: "wire_cut"`, always updates `lastRunReceipt` to `status: "cancelled", reasonCode: "wire_cut"` (even when `cancelledPendingCount == 0`), and broadcasts SSE invalidation.
     - Never kills or aborts already-dispatched independent downstream executions; refreshes live target running counts after acquiring the wire lock and returns honest `cancelledPendingCount` and `untouchedRunningDownstreamCount` derived strictly from active executions on the target (never counting historical completed dispatches when the target is idle).
     - Records per-account deleted tombstones so stale `/approve` calls on deleted wires fail closed with `409 OPS_CANVAS_WIRE_CUT` (and disabled wires return `409 OPS_CANVAS_WIRE_DISABLED`).
  5. **Production Lifecycle Hooks (Zero Polling)**:
     - `task` + `on_complete`: wired through `workitem.OnWorkItemSettled` and `taskexecution.OnTaskSettled`.
     - `agent` + `on_complete` and `room` + `on_complete`: wired through `agentruntimestate.OnAgentLocalWorkSettled` + `RunCompletionInspector.LatestSettledAgentRun` (deduplicated by `run_id`).
     - `room` / `agent` / `task` + `on_approval`: wired through `typedcard.Service.OnDecisionSettled` post-commit hook on approved decisions.
  6. **Strict Redaction & `.canvas` Whitelist Export**:
     - Receipts and templates pass through `RedactText` (`sk-*`, `ghp_*`, `glpat-*`, `xoxb-*`, Slack webhooks, AWS SigV4, Google OAuth `ya29.*`, JWT/Bearer, `Cookie:`/`Authorization:` headers, PEM keys).
     - `GET /ops-canvas/export.canvas` emits only fixed enum edge labels (`"handoff"`) and safe approval card template `"Handoff approval required"` — never `handoffPromptTemplate`, receipt prose, credentials, or local filesystem paths.

---

## HTTP Endpoints

All routes are mounted under `teamhub-public` (`contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml`):

| Method   | Path                                                               | Operation ID                  | Status Codes                                             | CLI Parity Classification                  | Notes                                                                                                        |
| -------- | ------------------------------------------------------------------ | ----------------------------- | -------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires`                  | `listOpsCanvasHandoffWires`   | `200`, `401`, `404`, `503`                               | `exempt` (`ui_workflow_only`)              | Lists owner's wires with `lastRunReceipt` and active `pendingRuns[]`. `Cache-Control: no-store`.             |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires`                  | `createOpsCanvasHandoffWire`  | `201`, `200` (replay), `400`, `401`, `404`, `409`, `503` | `exempt` (`ui_workflow_only`)              | Creates wire; supports `operationId` body field or optional `Idempotency-Key` header; runs atomic DAG check. |
| `PATCH`  | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}`         | `updateOpsCanvasHandoffWire`  | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`)              | Updates fields; re-runs DAG check on enable/endpoint change; runs Cut-to-Cancel when disabling.              |
| `DELETE` | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}`         | `deleteOpsCanvasHandoffWire`  | `200`, `400`, `401`, `404`, `503`                        | `exempt` (`ui_workflow_only`)              | Cut-to-Cancel + delete; returns honest `cancelledPendingCount` and `untouchedRunningDownstreamCount`.        |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve` | `approveOpsCanvasHandoffWire` | `200`, `400`, `401`, `403`, `404`, `409`, `503`          | `exempt` (`human_decider_only`, Hard DENY) | Human-owner-only approval gate; re-verifies enabled state, hop cap, cycle lineage, and live room membership. |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/reject`  | `rejectOpsCanvasHandoffWire`  | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`human_decider_only`, Hard DENY) | Human-owner-only rejection gate; cancels pending run (`reasonCode: "owner_rejected"`) without dispatching.   |

---

## Realtime Event Synchronization (Zero Polling)

Track B2 reuses Track B1's exact TeamHub SSE stream (`GET /v0/events`, event `resource.invalidated` with `resource: "ops-canvas"` and identity-only payload `{ "tenant_id": "<tenantId>", "resource": "ops-canvas", "id": "<tenantId>" }`).

An `ops-canvas` invalidation is emitted immediately upon:

- Wire `POST` create (non-replay), `PATCH` update / Cut-to-Cancel disable, and `DELETE` Cut-to-Cancel.
- Trigger evaluation producing `awaiting_approval` (`needs_you`), `dispatched`, `blocked_max_hops`, `blocked_cycle`, or `failed`.
- Owner `/approve` and `/reject` transitions.
- Upstream settlement hooks (`OnWorkItemSettled`, `OnAgentWorkSettled`, `OnDecisionSettled`).

Clients refetch `GET /v0/tenants/{tenantId}/ops-canvas/snapshot` (which includes `handoffWires[]`, `edges[]` with `kind: "handoff_wire"`, and red `needs_you` approval nodes) or `GET /v0/tenants/{tenantId}/ops-canvas/handoff-wires`.

---

## Generated TypeScript & Go Type Paths

- **OpenAPI Source**:
  - Components: [ops-canvas-lingerx.yaml](../contracts/openapi/components/ops-canvas-lingerx.yaml)
  - Paths: [teamhub-public-ops-canvas-lingerx.yaml](../contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml)
- **Generated TypeScript Types (`@linger/wire-contracts/teamhub-public/types`)**:
  - File: `contracts/generated/typescript/src/generated/teamhub-public/types.ts`
  - Path keys under `paths`:
    - `"/v0/tenants/{tenantId}/ops-canvas/handoff-wires"`
    - `"/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}"`
    - `"/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve"`
    - `"/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/reject"`
  - Schema keys under `components["schemas"]`:
    - `OpsCanvasHandoffWire`, `OpsCanvasHandoffSource`, `OpsCanvasHandoffSourceKind`, `OpsCanvasHandoffTarget`, `OpsCanvasHandoffTargetKind`, `OpsCanvasHandoffTrigger`
    - `OpsCanvasHandoffRunReceipt`, `OpsCanvasNullableHandoffRunReceipt`, `OpsCanvasHandoffRunStatus`
    - `OpsCanvasHandoffWireListResponse`, `CreateOpsCanvasHandoffWireRequest`, `OpsCanvasHandoffWireMutationResponse`
    - `UpdateOpsCanvasHandoffWireRequest`, `OpsCanvasHandoffWireUpdateResponse`, `DeleteOpsCanvasHandoffWireResponse`
    - `OpsCanvasHandoffWireDecisionRequest`, `OpsCanvasHandoffWireDecisionResponse`
    - `OpsCanvasEdgeKind` (includes `"handoff_wire"`), `OpsCanvasSnapshotResponse` (includes optional `handoffWires?: OpsCanvasHandoffWire[]`)
- **Generated Go Types**:
  - Package: `github.com/simplexai-labs/linger/contracts-go/teamhubpublic` (`contracts/generated/go/teamhubpublic/openapi.gen.go`).

---

## Stable Error Codes (for Client Localization)

All errors follow TeamHub's standard envelope `{"error": {"code", "message", "request_id", "details"?}}`. Track A localizes UI banners (including zh-CN copy) by `error.code` and interpolates `error.details[0].reason` (for example the exact cycle node path) rather than parsing English prose.

| HTTP  | Error Code                                     | When Returned                                                                                | Structured Details                                                                               |
| ----- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `409` | `OPS_CANVAS_WIRE_CYCLE_DETECTED`               | Self-loop (`A -> A`) or multi-hop cycle (`A -> B -> C -> A`) on create, re-enable, or rewire | `details[0] = { field: "target", code: "self_loop" \| "wire_cycle", reason: "Cycle path: ..." }` |
| `404` | `OPS_CANVAS_WIRE_NOT_FOUND`                    | Wire does not exist or is owned by another account in the Tenant                             | —                                                                                                |
| `409` | `OPS_CANVAS_DUPLICATE_HANDOFF_WIRE`            | Caller already owns a wire with the same `(source, target, trigger)`                         | —                                                                                                |
| `409` | `OPS_CANVAS_WIRE_LIMIT_EXCEEDED`               | Tenant has reached the active handoff wire cap (`500`)                                       | —                                                                                                |
| `409` | `OPS_CANVAS_WIRE_DISABLED`                     | Attempted to approve a run on a wire currently set to `enabled: false`                       | —                                                                                                |
| `409` | `OPS_CANVAS_WIRE_CUT`                          | Attempted to approve a run on a deleted/cut wire or an already-cancelled/rejected run        | —                                                                                                |
| `404` | `OPS_CANVAS_HANDOFF_RUN_NOT_FOUND`             | Referenced `operationId` was not found on this wire                                          | —                                                                                                |
| `409` | `OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_APPROVAL` | Run is not currently in `awaiting_approval` state                                            | —                                                                                                |
| `409` | `OPS_CANVAS_HANDOFF_RUN_ALREADY_DISPATCHED`    | Attempted to reject a run that has already dispatched or is in flight                        | —                                                                                                |
| `409` | `OPS_CANVAS_HANDOFF_RUN_IN_FLIGHT`             | Another process currently holds the active delivery claim lease for this run                 | —                                                                                                |
| `409` | `OPS_CANVAS_MAX_HOPS_EXCEEDED`                 | Approval re-check failed because the run's `hopCount` exceeds the wire's current `maxHops`   | —                                                                                                |
| `403` | `OPS_CANVAS_TARGET_UNAUTHORIZED`               | Live target room/agent membership check failed at dispatch time (for example revoked member) | —                                                                                                |
| `409` | `OPS_CANVAS_TARGET_UNAVAILABLE`                | Target room/agent is archived, inactive, or has no active participating agent                | —                                                                                                |
| `409` | `IDEMPOTENCY_KEY_REUSED`                       | Same `operationId` / `Idempotency-Key` reused with different wire arguments                  | —                                                                                                |
| `404` | `OPS_CANVAS_NODE_NOT_FOUND`                    | `source` or `target` entity does not exist or is not visible to the caller                   | —                                                                                                |
| `400` | `INVALID_REQUEST`                              | Invalid kind/trigger, out-of-range `maxHops` (`<1` or `>5`), empty/overlong prompt (`>2000`) | —                                                                                                |

---

## Redacted Request & Response Examples

### 1. Create Live Handoff Wire (`POST /v0/tenants/{tenantId}/ops-canvas/handoff-wires`)

Request:

```json
{
  "operationId": "op-wire-release-review",
  "source": { "kind": "task", "id": "wi_01JZOPSTASK0000000001" },
  "target": { "kind": "agent", "id": "act_01JZOPSAGENT000000002" },
  "trigger": "on_complete",
  "handoffPromptTemplate": "Verify the release candidate artifacts and summarize regression test status.",
  "requireOwnerApproval": true,
  "enabled": true,
  "maxHops": 5
}
```

Response (`201 Created`):

```json
{
  "wire": {
    "wireId": "hwire_01a2b3c4d5e6f708",
    "operationId": "op-wire-release-review",
    "source": { "kind": "task", "id": "wi_01JZOPSTASK0000000001" },
    "target": { "kind": "agent", "id": "act_01JZOPSAGENT000000002" },
    "trigger": "on_complete",
    "handoffPromptTemplate": "Verify the release candidate artifacts and summarize regression test status.",
    "requireOwnerApproval": true,
    "enabled": true,
    "maxHops": 5,
    "lastRunReceipt": null,
    "pendingRuns": [],
    "createdAt": "2026-12-26T10:00:00Z",
    "updatedAt": "2026-12-26T10:00:00Z"
  },
  "idempotentReplay": false
}
```

Cycle Rejection (`409 Conflict`):

```json
{
  "error": {
    "code": "OPS_CANVAS_WIRE_CYCLE_DETECTED",
    "message": "Handoff wire would create a directed cycle: room:room_c -> room:room_a -> agent:act_b -> room:room_c",
    "request_id": "req_01JZOPSCYCLE000000001",
    "details": [
      {
        "field": "target",
        "code": "wire_cycle",
        "reason": "Cycle path: room:room_c -> room:room_a -> agent:act_b -> room:room_c"
      }
    ]
  }
}
```

### 2. Approve Suspended `Needs you` Handoff (`POST /v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve`)

Request:

```json
{
  "operationId": "hwop_7c2e9f1a4b6d8012"
}
```

Response (`200 OK`):

```json
{
  "wire": {
    "wireId": "hwire_01a2b3c4d5e6f708",
    "source": { "kind": "task", "id": "wi_01JZOPSTASK0000000001" },
    "target": { "kind": "agent", "id": "act_01JZOPSAGENT000000002" },
    "trigger": "on_complete",
    "handoffPromptTemplate": "Verify the release candidate artifacts and summarize regression test status.",
    "requireOwnerApproval": true,
    "enabled": true,
    "maxHops": 5,
    "lastRunReceipt": {
      "operationId": "hwop_7c2e9f1a4b6d8012",
      "status": "dispatched",
      "hopCount": 1,
      "chainId": "hchain_5a4b3c2d1e0f9876",
      "reasonCode": "owner_approved",
      "message": "Approved by owner and dispatched to agent:act_01JZOPSAGENT000000002 (hop 1/5)",
      "updatedAt": "2026-12-26T10:05:00Z",
      "approvalRequestId": "hwapr_9182736455aabbcc"
    },
    "pendingRuns": [],
    "createdAt": "2026-12-26T10:00:00Z",
    "updatedAt": "2026-12-26T10:05:00Z"
  },
  "receipt": {
    "operationId": "hwop_7c2e9f1a4b6d8012",
    "status": "dispatched",
    "hopCount": 1,
    "chainId": "hchain_5a4b3c2d1e0f9876",
    "reasonCode": "owner_approved",
    "message": "Approved by owner and dispatched to agent:act_01JZOPSAGENT000000002 (hop 1/5)",
    "updatedAt": "2026-12-26T10:05:00Z",
    "approvalRequestId": "hwapr_9182736455aabbcc"
  },
  "idempotentReplay": false
}
```

### 3. Cut-to-Cancel Delete (`DELETE /v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}`)

Response (`200 OK`):

```json
{
  "wireId": "hwire_01a2b3c4d5e6f708",
  "deleted": true,
  "cancelledPendingCount": 2,
  "untouchedRunningDownstreamCount": 1,
  "lastRunReceipt": {
    "operationId": "hwop_pending_next",
    "status": "cancelled",
    "hopCount": 1,
    "chainId": "hchain_1122334455667788",
    "reasonCode": "wire_cut",
    "message": "Wire cut: cancelled 2 pending handoff(s); 1 currently running downstream execution(s) left untouched",
    "updatedAt": "2026-12-26T10:08:00Z"
  }
}
```
