# Live Studio and Overnight Timelapse

Live Studio (`/t/:tenantId/studio`) is a top-level workspace showing a live 7-state micro-office floor of the tenant's Agents, an in-place fail-closed approval and inspector drawer, a dismissible morning recap banner, and a zero-LLM 10-second overnight timelapse player with privacy redaction and client-side GIF/WebM export.

## Sub-features

- **7-State Micro-Office Floor** (`<main aria-label="Live Studio" data-testid="live-studio-page">`, `section[aria-label="Micro-office"][data-testid="live-studio-floor"][data-lighting="day"|"night_quota_wait"]`, or `[data-testid="live-studio-empty-agents"]` / `[data-testid="live-studio-unavailable"]`):
  - Lighting pill (`Daylight studio` vs `Quota cooldown · Night light` + `[data-testid="quota-wall-countdown"]`), status summary pills, `Refresh studio` button, and SVG `[data-testid="handoff-arcs-overlay"]` (`[data-testid="handoff-arc"]`, `[data-testid="handoff-paper-plane"]`).
  - Interactive workstation desks (`button[data-testid="studio-desk-<actorId>"][data-state="idle"|"working"|"look_around"|"needs_you"|"error"|"waiting_quota"|"done"]`, `aria-label="{name}, {state}"`) with state visualizers (`idle-zz-badge`, `working-cue-pop`, `look-around-badge`, `needs-you-sign`, `monitor-smoke`/`monitor-smoke-static-warning`, `done-confetti`, `robot-vacuum`/`compacting-static-pill`).
- **In-Place Approval & Inspector Drawer** (`aside[data-testid="live-studio-approval-drawer"]`):
  - Opens on clicking any workstation desk; closes on `Escape`, `button "Close panel"`, or clicking the same desk again.
  - For `needs_you` with a pending decision, fail-closed risk classification renders `Standard check` (`Approve`, `Decline`, `Open in Room`) or `High risk · Review in Room` (`[data-testid="high-risk-review-guard"]`, omitting `Approve` and offering `Decline` + `Review full diff in Room`). For other states, shows current activity/error details with `Open in Room` / `Open Work Item`. Resolving displays `[data-testid="decision-resolved-banner"]`.
- **Conditional Morning Banner** (`[data-testid="morning-timelapse-banner"]`): mounts when overnight timelapse contains `>= 1` events, offering `button[data-testid="morning-banner-replay-cta"]` (`Replay 10s timelapse`) and `button "Dismiss banner"`.
- **10-Second Overnight Timelapse Panel** (`section[aria-label="10-Second Overnight Timelapse"][data-testid="live-studio-timelapse-panel"]`):
  - Aspect ratio `role="group" aria-label="Aspect ratio"`: `[data-testid="aspect-ratio-16-9"]` (`16:9 Landscape`), `[data-testid="aspect-ratio-9-16"]` (`9:16 Vertical`).
  - Privacy redaction checkbox `[data-testid="timelapse-redact-checkbox"]` (`Hide repo and client names (recommended)`, checked by default); unchecking opens inline confirmation `[data-testid="timelapse-unredact-warning"]` (`Show full labels` / `Keep hidden`) before toggling redaction off.
  - Empty state `[data-testid="timelapse-empty-state"]` (`Quiet night in the studio`): `button "Preview sample layout"` and link `Configure a Routine` (`/t/:tenantId/rooms`).
  - Replay & export controls (for live overnight events or sample preview): `canvas[data-testid="timelapse-canvas"]` (`data-aspect-ratio`, `data-redacted`), `Play replay`/`Pause replay`, `Replay`, scrubber `aria-label="Timelapse playback position"`, `[data-testid="timelapse-metrics-bar"]`, `[data-testid="export-gif-button"]` (`Export 10s GIF`), `[data-testid="export-video-button"]` (`Export 10s Video`), `Close sample preview`, `[data-testid="timelapse-export-progress"]`, and `[data-testid="timelapse-export-status"]`.

## How to get to it (user POV)

- Click `Live Studio` inside `Primary navigation` (between `Bot FM & Briefing` and `Connectors`) to open `/t/:tenantId/studio`.
- Click any Agent desk card on the `Micro-office` floor to inspect current status or resolve standard-risk decisions in place; use `10-Second Overnight Timelapse` below to replay overnight activity (or `Preview sample layout` on a quiet stack) and export a 10s GIF/WebM.

## Driving it with verify-linger.mjs

Preconditions: Stack is running, `doctor` passed, and browser session is signed in. No extra daemon or cloud key prerequisites — Live Studio is served natively by TeamHub Go + PostgreSQL.

- **Navigate to Live Studio & verify micro-office desks**: Click `find role link --name "Live Studio" --exact click` in `Primary navigation`, wait for `--fn "window.location.pathname.endsWith('/studio')"` and `[data-testid="live-studio-page"]`. Wait for `[data-testid="live-studio-floor"]`, confirm `Daylight studio` and at least one workstation desk (`[data-testid^="studio-desk-"]`, including `Another Me`), and capture `live-studio.aria.txt` and `live-studio.png`.
- **Inspect desk via in-place drawer**: Click the first `[data-testid^="studio-desk-"]` button, wait for `[data-testid="live-studio-approval-drawer"]` and `Open in Room`, capture `live-studio-drawer.png`, then press `Escape` (or click `find role button --name "Close panel" click`) and wait for `--fn "document.querySelector('[data-testid=\"live-studio-approval-drawer\"]') === null"`.
- **Verify timelapse redaction guard, sample layout preview, aspect ratio toggle, replay & GIF export**:
  - Inside `[data-testid="live-studio-timelapse-panel"]`, confirm `[data-testid="timelapse-redact-checkbox"]` is checked by default.
  - Click `[data-testid="timelapse-redact-checkbox"]` to request unredaction -> wait for `[data-testid="timelapse-unredact-warning"]` (`Show full labels` / `Keep hidden`) while checkbox remains checked; click `find role button --name "Keep hidden" click` and confirm `[data-testid="timelapse-unredact-warning"]` closes with redaction still enabled.
  - If `[data-testid="timelapse-empty-state"]` is visible (fresh/quiet stack), click `find role button --name "Preview sample layout" click` and wait for `canvas[data-testid="timelapse-canvas"]`.
  - Confirm `canvas[data-testid="timelapse-canvas"]` starts with `data-aspect-ratio="16:9"` and `data-redacted="true"`; click `[data-testid="aspect-ratio-9-16"]` and confirm `data-aspect-ratio="9:16"`, then switch back to `[data-testid="aspect-ratio-16-9"]`.
  - Click `find role button --name "Play replay" click` and confirm button toggles to `Pause replay` (click `Pause replay` after checking), capture `live-studio-timelapse.aria.txt` and `live-studio-timelapse.png`.
  - Click `[data-testid="export-gif-button"]` (`Export 10s GIF`) and wait for `[data-testid="timelapse-export-status"]` (`Saved lingerx-overnight-timelapse.gif`).
- **Cross-check TeamHub API and PostgreSQL**:
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/studio/snapshot"` -> confirm HTTP `200`, `studio_lighting`, `agents[]`, `handoff_edges[]`.
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/studio/timelapse?redact=true"` -> confirm HTTP `200`, `events[]`, `summary`.
  - `sql --run-id "<id>" "SELECT count(*) AS studio_indexes FROM pg_indexes WHERE indexname IN ('work_item_activities_tenant_occurred_idx','work_item_activities_tenant_kind_occurred_idx','agent_execution_contexts_tenant_agent_idx','agent_local_runs_context_finished_idx');"` -> confirm `4`.

## Gotchas

- **Default privacy redaction requires two steps to disable**: Clicking checked `[data-testid="timelapse-redact-checkbox"]` does NOT immediately uncheck it — it opens inline `[data-testid="timelapse-unredact-warning"]` requiring an explicit click on `Show full labels` (or `Keep hidden` to stay redacted).
- **Empty overnight window on a fresh stack**: A newly provisioned stack with no overnight activity renders `[data-testid="timelapse-empty-state"]` (`Quiet night in the studio`) and omits `[data-testid="morning-timelapse-banner"]`; click `Preview sample layout` to verify canvas rendering, aspect ratio toggles, playback, and GIF/WebM export without waiting for overnight runs.
- **Reduced motion disables animated replay**: Under `prefers-reduced-motion: reduce`, `Play replay` is disabled and static badges (`monitor-smoke-static-warning`, `compacting-static-pill`) replace animated micro-office effects.
- **Fail-closed approval guard**: High-risk pending decisions inside `[data-testid="live-studio-approval-drawer"]` intentionally hide `Approve` behind `[data-testid="high-risk-review-guard"]` and require `Review full diff in Room`; only `Standard check` decisions expose in-place `Approve`.
- Live Studio is not listed in standalone `/t/:tenantId/jump` places yet — navigate via `Primary navigation` `Live Studio` or direct URL `/t/:tenantId/studio`.
