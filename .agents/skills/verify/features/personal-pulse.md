# Personal Pulse (Moments, Ideas, and Goals)

Personal Pulse provides three local-first, single-owner workspaces anchored in the default `Primary navigation` rail: **Moments** (`/t/:tenantId/moments`, a private editorial edition of verified local work with Dreaming feedback), **Ideas** (`/t/:tenantId/ideas`, a zero-token local spark desk with signal distillation and Goal promotion), and **Goals** (`/t/:tenantId/goals`, host-locked acceptance contracts with verifiable checkpoints, execution guardrails, and linked Work Items).

## Sub-features

- **Moments** (`/t/:tenantId/moments`, backed by `GET /v0/tenants/:tenantId/personal-pulse/moments` and `POST /v0/tenants/:tenantId/personal-pulse/moments/feedback` -> `public.personal_moment_feedback`):
  - `Local-first · Private desk` editorial header (`Morning Edition` / `Midday Edition` / `Evening Edition` / `Late Edition`), `Refresh`, `Listen to edition` / `Stop audio` (browser Web Speech narration), and `Open Bot FM` (`/t/:tenantId/briefing?tab=bot-fm`)
  - Summary metric tiles (`Active goals`, `Locked contracts`, `Fresh sparks`, `Dreaming rules`, `Work closed`, `Verified proofs`), conditional `section[aria-label="Waiting on your call"]` (`Review in Action Center`), and `section[aria-label="Today's focus"]`
  - `Verified pulse` stream with category filters (`All edition`, `Agent work`, `Goal proof`, `Needs you`, `Reflections`), collapsible `Inspect proof` / `Hide proof` (`Host digest`), and Dreaming feedback buttons (`Tell sooner`, `Follow up later`, `Stay silent`, `Save to Pocket Note`), plus right-side `Dreaming rule evolution` (`Manage rules` -> `/t/:tenantId/settings/my-rules`) and `Local flywheel` links (`Ideas index desk`, `Goals command deck`, `Life Alchemy receipts`, `Live Studio office`)
- **Ideas** (`/t/:tenantId/ideas`, backed by `GET/POST /v0/tenants/:tenantId/personal-pulse/ideas`, `POST .../ideas/distill`, `PATCH/DELETE .../ideas/:ideaId`, `POST .../ideas/:ideaId/promote` -> `public.personal_ideas`):
  - `Distill local signals` (scans local Wiki, Pocket Notes, Work Items, Life Alchemy undercurrent, and meetings with zero cloud token spend)
  - Quick spark capture form (`placeholder="Drop a raw spark, recurring friction, or hunch to ferment locally…"`, optional `Add context & first step`, submit `Capture spark`)
  - Status tabs (`Fresh`, `Incubating`, `Promoted`, `Dismissed`, `All`) and origin filter (`All sources`, `Manual spark`, `Wiki collision`, `Local pattern`, `Pocket note`, `Unmet promise`, `Undercurrent`, `Meeting`)
  - Per-card `Why now & local evidence` / `Hide evidence`, `Promote to Goal` (opens `Promote spark into a Host-Verified Goal` modal -> `Create Goal & link spark`), `Run with Another Me` (dispatches prompt into `Another Me`'s Room), `Incubate` / `Restore to Fresh`, `Dismiss`, and `Delete`
- **Goals** (`/t/:tenantId/goals`, backed by `GET/POST /v0/tenants/:tenantId/personal-pulse/goals`, `PATCH/DELETE .../goals/:goalId` -> `public.personal_goals`):
  - `New Goal brief` modal (`Create a Goal brief`) with 3 local-first starter templates (`Weekly Local Research & Wiki Synthesis`, `Zero-Drop Client & Team Follow-ups`, `Protected Deep-Work & Shipping Cadence`), `Goal title`, `Outcome & definition of done`, `Review cadence` (`Daily check-in`, `Weekly check-in`, `On change`, `Manual`), `Acceptance checkpoints (one per line)`, `Write policy guardrail`, `Budget / action limit`, `Quiet hours`, `Seal as Host-Locked Contract immediately`, and `Create Goal brief`
  - Status tabs (`Active`, `Achieved`, `Paused`, `Archived`, `All`), host-owned contract seal (`Host-locked · rev #N` / `Editable · rev #N`, `Lock contract` / `Unlock to edit`), `Verifiable checkpoints` (`Verify` -> evidence input -> `Verify & seal proof`, `Unverify`, `Spawn Work Item`, inline `Add` checkpoint), `Execution boundaries & guardrails`, `Linked Work Items` (`Spawn Work Item for Goal`), `Steer Another Me` (`Send steer` -> posts directive into `Another Me`'s Room), and lifecycle controls (`Pause`/`Resume`, `Mark achieved`, `Archive`, `Delete Goal`)

## How to get to it (user POV)

- Click `Moments`, `Ideas`, or `Goals` directly in `Primary navigation` (default positions 3–5 between `Library` and `Wiki`), or cross-link between them via `Moments` `Local flywheel` links, `Ideas` `Open Goal`, and empty-state CTAs (`Distill local sparks`, `Create a Goal brief`).

## Driving it with verify-linger.mjs

Preconditions: Stack is running, `doctor` passed, and browser session is signed in.

- **Inspect `Moments` baseline**: Click `find role link click --name "Moments" --exact` in `Primary navigation`, wait for `--fn "window.location.pathname.endsWith('/moments')"` and `--text "Local-first · Private desk"`, confirm `section[aria-label="Today's focus"]`, `Verified pulse`, `Dreaming rule evolution` (`Manage rules`), and `Local flywheel` links render with zero `[role="alert"]`, and capture `moments.aria.txt` and `moments.png`.
- **Capture, distill, and promote a spark in `Ideas`**: Click `find role link click --name "Ideas" --exact`, wait for `--fn "window.location.pathname.endsWith('/ideas')"` and `--text "Distill local signals"`. Click `find role button click --name "Distill local signals"` and wait for the status notice (`role="status"`). Fill `input[placeholder^="Drop a raw spark"]` with `"Automate weekly changelog digest"`, click `find role button click --name "Capture spark"`, wait for `--text "Automate weekly changelog digest"`, and capture `ideas-captured.png`. Click `find role button click --name "Promote to Goal"`, wait for `--text "Promote spark into a Host-Verified Goal"`, click `find role button click --name "Create Goal & link spark"`, and confirm the spark moves to `Promoted` with an `Open Goal` link.
- **Create, lock, verify checkpoint, and reload a Goal in `Goals`**: Click `find role link click --name "Goals" --exact` (or `Open Goal`), wait for `--fn "window.location.pathname.endsWith('/goals')"` and `--text "Automate weekly changelog digest"`. Optionally click `find role button click --name "New Goal brief"`, pick a starter template or fill `Goal title`, and submit `Create Goal brief`. On a Goal card, toggle `Lock contract` -> confirm `Host-locked · rev #`, add or click `Verify` on a checkpoint -> fill evidence (`placeholder^="Record concrete local proof"`) -> click `Verify & seal proof`, capture `goals-verified.aria.txt` and `goals-verified.png`, then `browser --run-id "<id>" -- reload` and confirm the Goal and verified checkpoint persist.
- **Cross-check TeamHub API & PostgreSQL**:
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/personal-pulse/moments"`
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/personal-pulse/ideas"`
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/personal-pulse/goals"`
  - `sql --run-id "<id>" "SELECT id, origin_kind, status, title, promoted_goal_id FROM personal_ideas ORDER BY updated_at DESC LIMIT 5;"`
  - `sql --run-id "<id>" "SELECT id, status, health, contract_locked, contract_revision, title FROM personal_goals ORDER BY updated_at DESC LIMIT 5;"`
  - `sql --run-id "<id>" "SELECT moment_key, action, applied_rule_id, updated_at FROM personal_moment_feedback ORDER BY updated_at DESC LIMIT 5;"`

## Gotchas

- **Host-locked Goal contracts reject criteria edits**: While a Goal shows `Host-locked · rev #N`, attempting to add/edit checkpoints or boundaries requires clicking `Unlock to edit` first (`"This contract is host-locked. Unlock it first to edit acceptance criteria."`); checkpoint proof verification (`Verify & seal proof`) remains allowed while locked.
- **Fresh-stack `Moments` empty state & Dreaming feedback**: On a fresh stack before any Goal checkpoints, Work Items, or Ideas exist, `Moments` shows `"Quiet local edition"` (`Distill local sparks` / `Create a Goal brief`) and `Dreaming rule evolution` shows `"No custom rules yet."`. Once a Moment card renders, `Tell sooner` / `Follow up later` / `Stay silent` records feedback in `personal_moment_feedback` and tunes Dreaming rules visible on `/t/:tenantId/settings/my-rules`.
- **Browser Web Speech narration**: `Listen to edition` uses `window.speechSynthesis`; in headless Chromium without system voices it may report `"Local speech synthesis is unavailable in this browser."`.
- **Standalone `/jump` omission**: `Moments`, `Ideas`, and `Goals` are default top-level `Primary navigation` items (and customizable via `Customize navigation…`), but are not wired into standalone `/t/:tenantId/jump` places.
