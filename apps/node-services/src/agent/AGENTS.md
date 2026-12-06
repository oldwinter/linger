# Agent Service

## Judgment Calls

- Ordinary Room execution stays on Local Run + live-latest reads; do not reintroduce Room-owned Artifact identity or automatic per-replacement Versions.
- Keep Context activation a fixed pipeline (not a dynamic hook registry), and treat Runtime final text as private scratch—never auto-post it to the Room.
- Rolling-deploy ordering: TeamHub must accept any new wire code or snapshot field before an Agent Service advertising the corresponding `runner.welcome` `service_features` flag rolls out.
- Never relax product Runner, MCP, or WebSocket deadlines to mask test-suite CPU contention.
