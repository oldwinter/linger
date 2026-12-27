# Agent Operations Canvas (Track B3) — Project Context Zones & Mobile Outline Backend Contract

This document specifies the TeamHub Track B3 wire contract, zero-residue dynamic mount/revoke isolation guarantees, zone-level pause/resume/archive controls, mobile lightweight read-only grouped outline API, error codes, generated TypeScript/Go type paths, and mock fixtures for **Project Context Zones** and the **Mobile Outline** on the LingerX Agent Operations Canvas. It extends [Track B1](./ops-canvas-b1-contract.md) and [Track B2](./ops-canvas-b2-contract.md) with zero PostgreSQL migrations and zero new polling channels so Track A (Wave A2b frontend & iOS/Android mobile cards) can integrate immediately against stable schemas.

## Scope & Safety Guarantees

- **Zero PostgreSQL Migrations & Cross-Process Locking**:
  - Project Context Zones are persisted locally in `<parent(TEAMHUB_ARTIFACT_STORAGE_ROOT)>/ops-canvas/project-zones/<sha256>.json` (`0700` directories, `0600` files, temp file + `fsync` + atomic `rename`).
  - All read-modify-write transitions (zone CRUD, drag-in/drag-out membership updates, pause/resume/archive transitions, and live context reads) are serialized per tenant under cross-process advisory file locking (`flock` on POSIX, `LockFileEx` on Windows).
- **Strict Tenant, Owner & Same-Tenant Wiki/Document Authorization (Zero IDOR)**:
  - Every endpoint requires an active Human session (`401 UNAUTHENTICATED`), enforces Tenant boundaries (`404 NOT_FOUND`), and restricts zone visibility and mutations strictly to the zone's creating `accountId` (`404 OPS_CANVAS_ZONE_NOT_FOUND` to other accounts in the same Tenant).
  - Every `memberRoomIds[]` and `memberAgentIds[]` entry is checked against the caller's live visible Rooms, Side Chats, and Agents (`404 OPS_CANVAS_NODE_NOT_FOUND` on invisible or cross-tenant IDs).
  - Every `sharedWikiRefs[]` entry is authorized against PostgreSQL using TeamHub's canonical read/ownership rules:
    - `kind: "document"` requires `documents.tenant_id = $tenantId`, `status = 'active'`, `resolve_human_document_access_v2($accountId, document.id).can_read = true`, and excludes other humans' private Personal Wiki pages.
    - `kind: "wiki_page"` requires an active non-deleted `personal_wikis` row owned by `caller.humanActorId` in `$tenantId` matching the normalized `wikiPageKey`.
    - Cross-tenant, non-owner, deleted, or missing references fail closed with `404 OPS_CANVAS_WIKI_REF_NOT_FOUND` (zero cross-tenant existence oracle).
- **Drag-In Share, Drag-Out Immediate Revoke (Zero-Residue Hard Isolation)**:
  - Mounted zone context is projected dynamically on read from active non-archived zone membership — never copied into permanent `agent_knowledge_sources` or `document_context_bindings` rows.
  - Adding an Agent to a zone dynamically projects the zone's read-only `sharedWikiRefs[]` (with live re-authorized, redacted excerpts, capped at `MaxZoneMountedSlots = 50` per member) into `agentregistry.Service.AgentIdentity` (`knowledge_sources[]`, reusing the `#2181` assistant background/knowledge prompt pathway) and `GET /ops-canvas/context?kind=agent&id=<actorId>`.
  - Adding a Room to a zone dynamically mounts the zone's read-only `sharedWikiRefs[]` into room context assembly (`GET /ops-canvas/context?kind=room&id=<roomId>`).
  - `mountedSlotCount` (and `revokedSlotCount` on archive/delete) uses the exact bounded formula `(len(memberRoomIds) + len(memberAgentIds)) * min(len(sharedWikiRefs), 50)` for active zones and `0` once archived, matching the runtime `MaxZoneMountedSlots = 50` cap per member.
  - **Immediate Zero-Residue Revocation**: Removing an Agent or Room from a zone (`DELETE /zones/{zoneId}/members/{memberKind}/{memberId}` or `PATCH /zones/{zoneId}`), archiving the zone (`POST /zones/{zoneId}/archive`), or deleting the zone (`DELETE /zones/{zoneId}`) immediately unmounts all context slots from that zone. Subsequent `AgentIdentity` and context assembly calls carry **0 bytes / 0 references** of that zone's shared Wiki context.
  - **Cross-Zone Isolation**: An Agent or Room in Zone A never sees Zone B's `sharedWikiRefs[]`. If a member belongs to both Zone A and Zone B, dragging it out of Zone A immediately revokes ONLY Zone A's slots while preserving 100% of Zone B's slots.
- **Owner-Scoped Zone-Level Controls (`pause`, `resume`, `archive`)**:
  - Project Context Zones are strictly **owner-scoped**: pausing a zone halts/cancels **only the zone owner's** Track B2 handoff wires and **only the zone owner's** scheduled and event-driven Room Routines touching members of that zone, never suppressing other accounts' wires or routines in shared rooms and never leaking the owner's `zoneId` to another account. Routines without an authoritative human owner account never match any human's zone.
  - **`POST /zones/{zoneId}/pause`**: Sets `paused: true` and `pausedAt`, immediately cancels all pending `queued` and `awaiting_approval` Track B2 handoff wire runs owned by the zone owner touching the zone (`reasonCode: "zone_paused"`), halts any new owner handoff dispatches originating from or targeting members of the paused zone (0 messages sent, receipt `status: "cancelled", reasonCode: "zone_paused"`), rejects pending handoff approvals touching the paused zone (`409 OPS_CANVAS_ZONE_PAUSED`, while already-dispatched runs still return idempotent `200` replay), and skips the zone owner's scheduled and event-driven Room Routines inside the zone via `reminder.Service.SetRoutinePauseChecker` (`skipped_inactive` with `"paused by project context zone <zoneId>"`), while keeping existing running executions truthful (`untouchedRunningCount`).
  - **`POST /zones/{zoneId}/resume`**: Clears `paused: false` and `pausedAt` on an active non-archived zone so the owner's handoff wires and scheduled/event-driven routines inside the zone execute normally again (`409 OPS_CANVAS_ZONE_ARCHIVED` if archived).
  - **`POST /zones/{zoneId}/archive`**: Non-destructively sets `archivedAt`, clears active pause state (`paused: false`, `pausedAt` cleared) so archiving never leaves routines or handoff wires trapped in an unresumable paused state, cancels any pending queued/awaiting-approval handoff runs touching the zone at archive time, immediately revokes 100% of mounted context slots (`mountedSlotCount: 0`), and rejects further zone mutations (`409 OPS_CANVAS_ZONE_ARCHIVED`), while **preserving 100% of underlying rooms, messages/conversations, agents, work items, and memory records** (zero destructive deletion).
- **Mobile Lightweight Read-Only Grouped Outline (`GET /ops-canvas/mobile-outline`)**:
  - Strictly read-only, tenant/actor scoped, bounded (`<= 50` approvals, `<= 50` zones, `<= 25` items per zone, `<= 50` ungrouped active items, `counts.truncated` flag when capped).
  - Strictly ordered in fixed section priority (`sectionOrder: ["needs_you_approvals", "zones", "active_items"]`):
    1. `needsYouApprovals[]`: Red-light pending approvals (TeamHub decisions, Track B2 `handoff_approval` runs, and blocked `terminal_alert` cards) FIRST, newest first, using whitelisted safe approval titles.
    2. `zones[]`: Active non-archived Project Context Zones ordered by `redLightCount DESC`, active before paused, `activeMemberCount DESC`, with member counts, red-light count, and compact active member items.
    3. `activeItems[]`: Ungrouped active rooms, side chats, agents, and tasks not belonging to any active zone (excluding completed/archived noise), ordered `needs_you > working > error > waiting`.
  - Every string passes through hard credential and filesystem-path redaction (`SanitizeExportSingleLine`); zero secrets, tokens, cookies, PEM keys, local paths, or raw transcripts are ever emitted.

---

## HTTP Endpoints

All routes are mounted under `teamhub-public` (`contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml`):

| Method   | Path                                                                               | Operation ID                 | Status Codes                                             | CLI Parity Classification     | Notes                                                                                                      |
| -------- | ---------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/zones`                                          | `listOpsCanvasZones`         | `200`, `400`, `401`, `404`, `503`                        | `exempt` (`ui_workflow_only`) | Lists owner's Project Context Zones (`?includeArchived=true` optional, default `false`).                   |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/zones`                                          | `createOpsCanvasZone`        | `201`, `200` (replay), `400`, `401`, `404`, `409`, `503` | `exempt` (`ui_workflow_only`) | Creates zone; validates visible members and same-tenant `sharedWikiRefs`; supports `operationId` replay.   |
| `PATCH`  | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}`                                 | `updateOpsCanvasZone`        | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`) | Atomically updates metadata, `sharedWikiRefs`, or membership; revokes removed slots immediately.           |
| `DELETE` | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}`                                 | `deleteOpsCanvasZone`        | `200`, `400`, `401`, `404`, `503`                        | `exempt` (`ui_workflow_only`) | Deletes zone and immediately revokes all mounted context slots while preserving rooms/messages/agents.     |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members`                         | `addOpsCanvasZoneMember`     | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`) | Drag-in member (`kind: "room" \| "agent"`, `id`); dynamically mounts read-only zone context slots.         |
| `DELETE` | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}` | `removeOpsCanvasZoneMember`  | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`) | Drag-out member; immediately revokes this zone's mounted context with 0 residue while preserving others.   |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause`                           | `pauseOpsCanvasZone`         | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`) | Pauses zone handoff wires (cancelling pending runs with `zone_paused`) and scheduled/event routines.       |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/resume`                          | `resumeOpsCanvasZone`        | `200`, `400`, `401`, `404`, `409`, `503`                 | `exempt` (`ui_workflow_only`) | Resumes paused zone handoff wires and routines (`409 OPS_CANVAS_ZONE_ARCHIVED` if archived).               |
| `POST`   | `/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive`                         | `archiveOpsCanvasZone`       | `200`, `400`, `401`, `404`, `503`                        | `exempt` (`ui_workflow_only`) | Non-destructive archive: revokes 100% of shared context slots while preserving 100% of underlying history. |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/context`                                        | `getOpsCanvasMountedContext` | `200`, `400`, `401`, `404`, `503`                        | `exempt` (`ui_workflow_only`) | Read-only live inspection of mounted zone context slots (`?kind=room\|agent&id=<id>`).                     |
| `GET`    | `/v0/tenants/{tenantId}/ops-canvas/mobile-outline`                                 | `getOpsCanvasMobileOutline`  | `200`, `401`, `404`, `503`                               | `exempt` (`ui_workflow_only`) | Lightweight read-only priority-ordered grouped outline for iOS/Android/mobile web cards.                   |

All responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

---

## Realtime Event Synchronization (Zero Polling)

Track B3 reuses Track B1/B2's existing TeamHub SSE stream (`GET /v0/events`, event `resource.invalidated` with `resource: "ops-canvas"` and identity-only payload `{ "tenant_id": "<tenantId>", "resource": "ops-canvas", "id": "<tenantId>" }`).

An `ops-canvas` invalidation is emitted immediately on:

- Zone create (non-replay), update, delete, drag-in member add, drag-out member remove, pause, resume, and archive.
- Pending handoff wire run cancellations triggered by `pauseZone` or `archiveZone`.

Clients refetch `GET /v0/tenants/{tenantId}/ops-canvas/snapshot` (which now includes optional `zones?: OpsCanvasProjectZone[]`), `GET /v0/tenants/{tenantId}/ops-canvas/zones`, or `GET /v0/tenants/{tenantId}/ops-canvas/mobile-outline`.

---

## Generated TypeScript & Go Type Paths

- **OpenAPI Source**:
  - Components: [ops-canvas-lingerx.yaml](../contracts/openapi/components/ops-canvas-lingerx.yaml)
  - Paths: [teamhub-public-ops-canvas-lingerx.yaml](../contracts/openapi/paths/teamhub-public-ops-canvas-lingerx.yaml)
- **Generated TypeScript Types (`@linger/wire-contracts/teamhub-public/types`)**:
  - File: `contracts/generated/typescript/src/generated/teamhub-public/types.ts`
  - Path keys under `paths`:
    - `"/v0/tenants/{tenantId}/ops-canvas/zones"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/resume"`
    - `"/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive"`
    - `"/v0/tenants/{tenantId}/ops-canvas/context"`
    - `"/v0/tenants/{tenantId}/ops-canvas/mobile-outline"`
  - Schema keys under `components["schemas"]`:
    - `OpsCanvasZoneWikiRefKind`, `OpsCanvasZoneMemberKind`, `OpsCanvasZoneWikiRefInput`, `OpsCanvasZoneWikiRef`
    - `OpsCanvasProjectZone`, `OpsCanvasProjectZoneListResponse`, `CreateOpsCanvasProjectZoneRequest`, `OpsCanvasProjectZoneMutationResponse`, `UpdateOpsCanvasProjectZoneRequest`, `OpsCanvasProjectZoneResponse`, `DeleteOpsCanvasProjectZoneResponse`
    - `OpsCanvasZoneMemberMutationRequest`, `OpsCanvasZoneMemberMutationResponse`
    - `OpsCanvasProjectZonePauseResponse`, `OpsCanvasProjectZoneResumeResponse`, `OpsCanvasProjectZoneArchiveResponse`
    - `OpsCanvasMountedContextSlot`, `OpsCanvasMountedContextResponse`
    - `OpsCanvasMobileOutlineSectionKey`, `OpsCanvasMobileOutlineApprovalKind`, `OpsCanvasMobileOutlineApprovalItem`, `OpsCanvasMobileOutlineItem`, `OpsCanvasMobileOutlineZoneGroup`, `OpsCanvasMobileOutlineCounts`, `OpsCanvasMobileOutlineResponse`
    - `OpsCanvasSnapshotResponse` (extended with optional `zones?: OpsCanvasProjectZone[]`)
- **Generated Go Types**:
  - Package: `github.com/simplexai-labs/linger/contracts-go/teamhubpublic` (`contracts/generated/go/teamhubpublic/openapi.gen.go`).

---

## Stable Error Codes (for Client Localization)

All errors follow TeamHub's standard envelope `{"error": {"code", "message", "request_id", "details"?}}`.

| HTTP  | Error Code                       | When Returned                                                                                 |
| ----- | -------------------------------- | --------------------------------------------------------------------------------------------- |
| `404` | `OPS_CANVAS_ZONE_NOT_FOUND`      | Zone does not exist or is owned by another account in the Tenant                              |
| `409` | `OPS_CANVAS_ZONE_ARCHIVED`       | Attempted to update, add/remove members, pause, or resume an archived zone                    |
| `409` | `OPS_CANVAS_ZONE_PAUSED`         | Attempted to approve a handoff wire run whose source or target belongs to a paused zone       |
| `409` | `OPS_CANVAS_ZONE_LIMIT_EXCEEDED` | Tenant has reached the active Project Context Zone cap (`200`)                                |
| `404` | `OPS_CANVAS_WIKI_REF_NOT_FOUND`  | Referenced Document or Personal Wiki page does not exist, is cross-tenant, or is unauthorized |
| `404` | `OPS_CANVAS_NODE_NOT_FOUND`      | Referenced Room or Agent member does not exist or is not visible to the caller                |
| `409` | `IDEMPOTENCY_KEY_REUSED`         | Same `operationId` / `Idempotency-Key` reused with different zone creation arguments          |
| `400` | `INVALID_REQUEST`                | Invalid title, color, ref shape, member kind/id, or empty update body                         |

---

## Redacted Request & Response Examples (Wave A2b Mock Fixtures)

### 1. Create Project Context Zone (`POST /v0/tenants/{tenantId}/ops-canvas/zones`)

Request:

```json
{
  "operationId": "op-zone-launch-q4",
  "title": "Q4 Release Command",
  "color": "#2563EB",
  "sharedWikiRefs": [
    { "kind": "document", "documentId": "doc_01JZOPSSPEC000000001" },
    { "kind": "wiki_page", "wikiPageKey": "projects/q4-release.md" }
  ],
  "memberRoomIds": ["room_01JZOPSROOM000000001"],
  "memberAgentIds": ["act_01JZOPSAGENT000000001"]
}
```

Response (`201 Created`):

```json
{
  "zone": {
    "zoneId": "pzone_8a4b2c1d9e0f3a7b",
    "operationId": "op-zone-launch-q4",
    "title": "Q4 Release Command",
    "color": "#2563EB",
    "sharedWikiRefs": [
      {
        "refId": "doc:doc_01JZOPSSPEC000000001",
        "kind": "document",
        "documentId": "doc_01JZOPSSPEC000000001",
        "title": "Q4 Release Spec",
        "readOnly": true
      },
      {
        "refId": "wiki:projects/q4-release.md",
        "kind": "wiki_page",
        "documentId": "doc_01JZOPSWIKI000000002",
        "wikiPageKey": "projects/q4-release.md",
        "title": "Q4 Release Runbook",
        "readOnly": true
      }
    ],
    "memberRoomIds": ["room_01JZOPSROOM000000001"],
    "memberAgentIds": ["act_01JZOPSAGENT000000001"],
    "paused": false,
    "mountedSlotCount": 4,
    "createdAt": "2026-12-26T12:00:00Z",
    "updatedAt": "2026-12-26T12:00:00Z"
  },
  "idempotentReplay": false
}
```

### 2. Drag-Out Immediate Zero-Residue Context Verification (`GET /v0/tenants/{tenantId}/ops-canvas/context?kind=agent&id=act_01JZOPSAGENT000000001`)

After `DELETE /v0/tenants/{tenantId}/ops-canvas/zones/pzone_8a4b2c1d9e0f3a7b/members/agent/act_01JZOPSAGENT000000001`:

```json
{
  "targetKind": "agent",
  "targetId": "act_01JZOPSAGENT000000001",
  "activeZoneIds": [],
  "mountedSlots": [],
  "renderedContextBlock": "",
  "renderedByteCount": 0
}
```

### 3. Pause Zone (`POST /v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause`)

```json
{
  "zone": {
    "zoneId": "pzone_8a4b2c1d9e0f3a7b",
    "title": "Q4 Release Command",
    "color": "#2563EB",
    "sharedWikiRefs": [
      {
        "refId": "doc:doc_01JZOPSSPEC000000001",
        "kind": "document",
        "documentId": "doc_01JZOPSSPEC000000001",
        "title": "Q4 Release Spec",
        "readOnly": true
      }
    ],
    "memberRoomIds": ["room_01JZOPSROOM000000001"],
    "memberAgentIds": ["act_01JZOPSAGENT000000001"],
    "paused": true,
    "pausedAt": "2026-12-26T12:05:00Z",
    "mountedSlotCount": 2,
    "createdAt": "2026-12-26T12:00:00Z",
    "updatedAt": "2026-12-26T12:05:00Z"
  },
  "pausedHandoffWireCount": 2,
  "cancelledPendingHandoffCount": 1,
  "pausedRoutineCount": 1,
  "untouchedRunningCount": 1
}
```

### 4. Archive Zone (`POST /v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive`)

```json
{
  "zone": {
    "zoneId": "pzone_8a4b2c1d9e0f3a7b",
    "title": "Q4 Release Command",
    "color": "#2563EB",
    "sharedWikiRefs": [
      {
        "refId": "doc:doc_01JZOPSSPEC000000001",
        "kind": "document",
        "documentId": "doc_01JZOPSSPEC000000001",
        "title": "Q4 Release Spec",
        "readOnly": true
      }
    ],
    "memberRoomIds": ["room_01JZOPSROOM000000001"],
    "memberAgentIds": ["act_01JZOPSAGENT000000001"],
    "paused": false,
    "archivedAt": "2026-12-26T12:10:00Z",
    "mountedSlotCount": 0,
    "createdAt": "2026-12-26T12:00:00Z",
    "updatedAt": "2026-12-26T12:10:00Z"
  },
  "archived": true,
  "revokedMemberCount": 2,
  "revokedSlotCount": 2,
  "preservedRoomCount": 1,
  "preservedAgentCount": 1
}
```

### 5. Mobile Lightweight Read-Only Grouped Outline (`GET /v0/tenants/{tenantId}/ops-canvas/mobile-outline`)

```json
{
  "generatedAt": "2026-12-26T12:15:00Z",
  "revision": "rev_a1b2c3d4e5f60708",
  "sectionOrder": ["needs_you_approvals", "zones", "active_items"],
  "counts": {
    "needsYouCount": 1,
    "zoneCount": 1,
    "pausedZoneCount": 0,
    "activeItemCount": 2,
    "truncated": false
  },
  "needsYouApprovals": [
    {
      "nodeId": "approval:dec_01JZOPSDEC0000000001",
      "kind": "approval",
      "title": "Runtime permission approval",
      "summary": "Approval required in room",
      "approvalId": "dec_01JZOPSDEC0000000001",
      "roomId": "room_01JZOPSROOM000000001",
      "agentId": "act_01JZOPSAGENT000000001",
      "zoneId": "pzone_8a4b2c1d9e0f3a7b",
      "updatedAt": "2026-12-26T12:14:00Z"
    }
  ],
  "zones": [
    {
      "zoneId": "pzone_8a4b2c1d9e0f3a7b",
      "title": "Q4 Release Command",
      "color": "#2563EB",
      "paused": false,
      "sharedWikiRefCount": 2,
      "memberRoomCount": 1,
      "memberAgentCount": 1,
      "redLightCount": 1,
      "activeMemberCount": 2,
      "items": [
        {
          "nodeId": "room:room_01JZOPSROOM000000001",
          "kind": "room",
          "title": "Release War Room",
          "status": "needs_you",
          "summary": "Waiting for 1 approval(s)",
          "roomId": "room_01JZOPSROOM000000001",
          "updatedAt": "2026-12-26T12:14:00Z"
        },
        {
          "nodeId": "agent:act_01JZOPSAGENT000000001",
          "kind": "agent",
          "title": "Release Captain",
          "status": "working",
          "summary": "Working",
          "roomId": "room_01JZOPSROOM000000001",
          "agentId": "act_01JZOPSAGENT000000001",
          "updatedAt": "2026-12-26T12:14:30Z"
        }
      ]
    }
  ],
  "activeItems": [
    {
      "nodeId": "task:wi_01JZOPSTASK000000009",
      "kind": "task",
      "title": "Verify iOS release checklist",
      "status": "working",
      "summary": "Working",
      "taskId": "wi_01JZOPSTASK000000009",
      "updatedAt": "2026-12-26T12:13:00Z"
    },
    {
      "nodeId": "room:room_01JZOPSFREE000000002",
      "kind": "room",
      "title": "General Operations",
      "status": "waiting",
      "summary": "Waiting",
      "roomId": "room_01JZOPSFREE000000002",
      "updatedAt": "2026-12-26T12:10:00Z"
    }
  ]
}
```
