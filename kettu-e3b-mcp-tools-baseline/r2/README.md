# Kettu PR-E3b R2 Visual Evidence (`oldwinter/lx-kettu-e3b-mcp-tools-baseline`)

Desensitized Playwright captures against the compiled `apps/web/dist` production bundle covering R2 UI updates (P1-3 real Tier C `cli_action_confirmation` dialog, P2-1 multi-computer selector with offline Computer A vs drifted Computer B, P2-2 error separation, P2-3 full `en`/`zh-CN` localization and `initial_unverified` copy).

## Files
- `panel-r2-settings-mcp-light-1280.png` — 1280x800 Light Before (0px healthy) vs After (multi-computer picker + localized structured summary)
- `panel-r2-settings-mcp-dark-1280.png` — 1280x800 Dark Before vs After
- `panel-r2-settings-mcp-mobile-390.png` — 390x844 Mobile Light Before vs After (`scrollWidth === 390`)
- `settings-mcp-r2-after-dark-390.png` — 390x844 Mobile Dark After (`scrollWidth === 390`)
- `panel-r2-confirm-modal-light-dark.png` — Real Tier C `CliActionDecisionView` confirmation dialog (Light vs Dark)
- `panel-r2-zh-cn-drifted-vs-initial.png` — `zh-CN` Drifted (Light) vs `zh-CN` Initial Unverified (Dark), zero raw English leakage
- `flow-r2-mcp-tools-baseline-confirm.mp4` — 12.28s 1280x800 H.264 core-flow walkthrough (Room diagnosis -> `/settings/mcp` -> 409 TOCTOU refresh -> Keep blocked -> Tier C confirmation modal -> Confirm -> polls terminal `succeeded` -> clears to 0px)
