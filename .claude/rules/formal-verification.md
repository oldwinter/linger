---
paths:
  - "apps/computer/local-daemon/internal/provider/quota_cooldown.go"
  - "apps/computer/local-daemon/internal/provider/antigravity_*.go"
  - "apps/node-services/src/document/**"
  - "apps/teamhub/internal/enterprise/inferencepool/**"
  - "apps/teamhub/internal/enterprise/service/inference_pool_service.go"
  - "apps/computer/local-daemon/internal/privacy/**"
  - "apps/computer/local-daemon/internal/localmodels/byok_proxy.go"
  - "apps/computer/local-daemon/internal/localmodels/external_gateway_proxy.go"
  - "apps/teamhub/internal/reminder/**"
  - "apps/teamhub/internal/store/queries/quiet_wake.sql"
  - "apps/teamhub/internal/store/queries/reminder.sql"
  - "apps/teamhub/internal/store/queries/thread_room.sql"
  - "apps/computer/local-daemon/internal/runcommunication/**"
  - "apps/computer/local-daemon/internal/provider/native/codex_communication.go"
  - "apps/computer/local-daemon/internal/provider/native/codex_events.go"
  - "apps/computer/local-daemon/internal/permission/reviewer.go"
  - "apps/node-services/src/agent/runner-gateway/**"
  - "apps/computer/local-daemon/internal/daemon/**"
---

# Formal Verification Gates

When editing files covered by a formal model, read the matching skill under `.agents/skills/<model>/SKILL.md` and run its checker (`node .agents/skills/<model>/scripts/check.mjs` or `pnpm formal:check`):

- `quota_cooldown.go`, `antigravity_{identity,quota,lkg_cache}.go` -> `cross-tenant-account-cache-isolation`
- `apps/node-services/src/document/{realtime*,document-changes,bodies,connection-disconnects}.ts` -> `document-durability`
- `apps/teamhub/internal/enterprise/inferencepool/{quotamath/**,quota.go,scheduler.go,proxy.go}`, `apps/teamhub/internal/enterprise/service/inference_pool_service.go` -> `inferencepool-quotamath-gobra`
- `apps/computer/local-daemon/internal/privacy/**`, `apps/computer/local-daemon/internal/localmodels/{byok_proxy,external_gateway_proxy}.go` -> `privacy-airlock-strict`
- `apps/teamhub/internal/reminder/{quiet_wake,tracking_items,wake_guard,execution_guard,computer_authority,grant_reference,service}.go`, `apps/teamhub/internal/store/queries/{quiet_wake,reminder,thread_room}.sql` -> `quiet-wake-delivery`
- `apps/computer/local-daemon/internal/runcommunication/client.go`, `apps/computer/local-daemon/internal/provider/native/codex_{communication,events}.go`, `apps/computer/local-daemon/internal/permission/reviewer.go` -> `run-communication-safety`
- `apps/node-services/src/agent/runner-gateway/**`, `apps/computer/local-daemon/internal/daemon/{connection,operation_start,operation_ledger,operations}.go` -> `runner-operation-lifecycle`
