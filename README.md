# Visual Verification Evidence — Kettu PR-E3b (MCP `tools/list` Baseline Drift & Confirmation)

Captured via real Playwright Chromium against the compiled `@linger/web` production bundle with desensitized test fixtures (`Northstar Studio`, `Jenny Bin`, `Jenny's Mac`, `github-mcp`). Zero page errors and zero horizontal overflow (`1280===1280`, `390===390`) across all viewports and themes.

## Assets
- `panel-settings-mcp-light-1280.png`: Before (healthy / 0px) vs After (drifted MCP tools review card) — Desktop Light (`1280x800`)
- `panel-settings-mcp-dark-1280.png`: Before vs After — Desktop Dark (`1280x800`)
- `panel-settings-mcp-mobile-390.png`: Before vs After — Mobile Light (`390x844`)
- `settings-mcp-after-dark-390.png`: Drifted MCP tools review card — Mobile Dark (`390x844`)
- `panel-room-chat-light-1280.png`: Before (healthy chat) vs After (`McpMissingDiagnosisBar` `tools_changed` + Tier C `mcp.tools_baseline.approve` card) — Desktop Light (`1280x800`)
- `panel-room-chat-dark-1280.png`: Before vs After — Desktop Dark (`1280x800`)
- `room-chat-after-light-390.png`: Room Chat `tools_changed` diagnosis bar + Tier C confirmation card — Mobile Light (`390x844`)
- `core-flow-mcp-baseline-drift-review.mp4`: H.264 1280x800 interactive walkthrough (Room Chat `tools_changed` bar -> Check settings -> Settings MCP review card -> 409 anti-TOCTOU refresh -> Keep blocked -> Trust updated tools -> calm 0px restored)
