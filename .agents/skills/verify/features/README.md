# Linger Feature Verification Map

Feature recipes for [verify-linger.mjs](../scripts/verify-linger.mjs). Each document covers one product area with reproducible browser steps, observable UI results, second-view checks (`api` GET, `sql` read-only queries, `computer` status), and known gotchas.

## Feature Areas

| Feature                                                               | Route / Entry                                                                                        | Covers                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Auth and session](auth-and-session.md)                               | `/login`, `Account menu`, `LocalComputerGate`                                                        | Clean cold-start redirect, `LingerX` branding, pre-auth language switcher, invalid-credential alert, `/connect-computer` `return_to`, `Another Me` gate & read-only bypass, `Appearance` & sign-out                                                                             |
| [Rooms and messaging](rooms-and-messaging.md)                         | `/t/:tenantId/rooms/:roomId/chat`, `/shared-room-history`                                            | Instant `New Room` creation, member selection, in-place rename, message send and reload persistence, inline terminal failure pill, Message Pins, share link/revocation, `Leave Room`/`Delete Room`, `Live topology`, `External channels`                                        |
| [Documents and library](documents-and-library.md)                     | `/t/:tenantId/library`, `/t/:tenantId/documents/:documentId`, `Pocket Notes`                         | Library views, folder creation, lazy-loaded transfer/download, native Room Document byline (`Document mode`, `Send to Room`, `Mark this moment` checkpoints), BlockNote durable persistence, and `Pocket Notes`                                                                 |
| [Work items and hand-off](work-items-dashboard.md)                    | `/t/:tenantId/dashboard`, `/t/:tenantId/work-items/:workItemId`, `/rooms/:roomId/hand-off`           | Dashboard Board/List views, issue creation, `WorkItemDetailDrawer` full mutations, mutually exclusive `WorkItemPeek`, read-only story route, Room hand-off, delegated specialist badges, follow-up subscriptions                                                                |
| [Navigation, search, and settings](navigation-search-and-settings.md) | `/t/:tenantId/jump`, Search dialog, `Action center`, `/t/:tenantId/settings/*`, `Wiki`, `Connectors` | Primary/Room navigation, `Create chat` (`Import Package`), `Action center`, Global Search, Jump, `Appearance`, 9 Settings sections (`Account`..`Language`, `Models` `Download source`) + `Local AI Lab`, `Wiki`, `Connectors` (`Direct Google OAuth`, `Web search`, `Webhooks`) |
| [Proactive rules, mandates, and Look Around](proactive-rules.md)      | `/t/:tenantId/settings/my-rules`, `/my-rules/review`, `/rule-changes/:ruleId`, Agent `Look Around`   | Fork-only `My Rules` book, local `Reminders on this computer` quiet hold, shadow review/preview sub-routes, `task_subscriptions`, and Agent `Look Around` schedule + `Suggestions Queue`                                                                                        |

## Shared Preconditions

1. Start an isolated stack with an external `--evidence-dir` (see [Launch](../SKILL.md#launch)):

   ```bash
   EVIDENCE_DIR="/tmp/linger-verify-evidence-<id>"
   mkdir -p "$EVIDENCE_DIR"
   ./.agents/skills/verify/scripts/verify-linger.mjs up \
     --run-id "<id>" \
     --evidence-dir "$EVIDENCE_DIR" \
     > "$EVIDENCE_DIR/up.json"
   ```

2. Run `./.agents/skills/verify/scripts/verify-linger.mjs doctor --run-id "<id>" > "$EVIDENCE_DIR/doctor.json"` and confirm `"ok": true`.
3. Sign into the browser session with `./.agents/skills/verify/scripts/verify-linger.mjs sign-in --run-id "<id>"` before running authenticated recipes.

## Complementary No-Backend Shell Smoke

For offline unreachable-TeamHub states that cannot be reached while the isolated stack's TeamHub is healthy (`"Can't reach LingerX"`, loopback 502/503/504 `"Local service isn't responding"`, `HEAD /readyz` -> `GET /v0/me` auto-retry countdown, and `Connection diagnostics`), run `pnpm --filter @linger/web test src/app/route-error-surfaces.test.tsx` (omit `--`, which under pnpm v11 runs all web tests). (Public `/shared-documents` link sharing has been removed; note that `tests/web-smoke.e2e.ts` / `pnpm test:e2e:smoke` still carries legacy `"Linger"` and `/shared-documents` expectations.)

## Keeping Recipes Honest

- Update the matching feature doc in the same change whenever routes, accessible roles/labels, dialogs, or wait conditions change.
- Run [Cleanup](../SKILL.md#cleanup) (`down --run-id "<id>"`) after every run, including failed checks.
