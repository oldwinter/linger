# Scene Replay offline prototype

This is an isolated static prototype promoted from the five-hour LingerX incubator. It lives under `docs/manual/fancy-lab/` and is intentionally outside the production application entry points.

Open `index.html` directly for the offline demo. The page loads only the sibling `styles.css`, `state.js`, and `app.js` files. State stays in memory and resets on refresh.

## Demo flow

1. Open `index.html` and confirm the Project Planning workspace is visible.
2. Select **Save scene**. The scene card records the workspace, timestamp, document, scroll position, and selected item.
3. Select **Simulate switch to Web**. The main workspace becomes a visibly empty Web scene and the recovery card appears.
4. Open **View recovery items**. Each item can be retained or cancelled for this restore only.
5. Optionally select **Restore document position only**.
6. Select **Return to scene**. The selected interface state returns and the card collapses.
7. Disable cross-device scene saving in the privacy card. The cross-device entry disappears and the in-memory snapshot remains local.
8. Re-enable it after a partial restore. The current desktop workspace remains intact and can be saved again.

## Boundaries

- The snapshot allowlist contains only workspace identity, workspace name, active document, scroll position, selected item, expanded groups, draft presence, and update time.
- It excludes document content, selected text, clipboard data, passwords, credentials, network addresses, and account information.
- It performs no network requests, real account access, background sync, system permission calls, document-body sync, or persistence.
- Draft state is an indicator only. It never overwrites current input.
- The recovery and privacy cards provide keyboard focus hooks, group semantics, visible focus styles, and explicit error handling.

## Focused verification

Run these commands from the repository root:

```sh
node --check docs/manual/fancy-lab/scene-replay/state.js
node --check docs/manual/fancy-lab/scene-replay/app.js
node --test docs/manual/fancy-lab/scene-replay/tests/scene-replay.test.mjs
```

The test suite has 12 passing tests, including 31 non-empty cancellation combinations, restored-to-desktop recovery, reopen and resave behavior, invalid snapshot rejection, local-resource checks, and accessibility hooks.

The incubator review did not run real browser automation because the CUA browser host was unavailable. DOM focus behavior, assistive technology, visual rendering, and real cross-device security semantics remain outside this prototype's evidence.

Before-and-after evidence is in `evidence/before-after.svg`.
