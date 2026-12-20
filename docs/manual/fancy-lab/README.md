# Fancy Lab · Scene Replay

This is an isolated, offline interaction prototype promoted from the LingerX incubator. It is intentionally kept outside the production application entry points.

Open `scene-replay/index.html` directly for the demo. Run the focused checks from the repository root with:

```sh
node --check docs/manual/fancy-lab/scene-replay/state.js
node --check docs/manual/fancy-lab/scene-replay/app.js
node --test docs/manual/fancy-lab/scene-replay/tests/scene-replay.test.mjs
```

The prototype stores only UI metadata in memory. It does not perform network requests, real cross-device sync, persistence, credential access, or document-body restoration. The incubator review is recorded in `/Users/cdd/orca/workspaces/linger/incubator-legion/review/REVIEW.md`.
