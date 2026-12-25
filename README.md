# Linger #2294 real visual evidence

These screenshots are real renders of `WrappedLingerxPage` and `wrapped-lingerx.css` from the two source revisions. They use local Vite dev servers, Playwright route mocks for `/v0/tenants/ten_1/wrapped` and the surrounding bootstrap endpoints, and fully synthetic de-identified Wrapped JSON. No hand-written mockup cards are used.

- `out/act3-real-before-after.png` is a Playwright capture of the real Act 3 `.lxw-grid-local`. It shows 24 `.lxw-purity-dot` nodes, real `.lxw-channel-chip` elements, and the macOS coordinate marker at y=13–25px. The old revision reports computed stage top `0px` and the changed revision reports `38px`.
- `out/act2-act5-real-before-after.png` is a 2x2 montage of real Act 2 and Act 5 screenshots. It shows the real high-light session `New Agent` → `新 Agent` and the real night-watch value `5707` → `5,707`.
- `out/before-sample-real.png` and `out/after-sample-real.png` are real Sample Preview renders. The CSS regression keeps the sample strip and stage from accumulating an extra inset.

The before server ran from `HEAD~1` at `http://127.0.0.1:4174`. The after server ran from the new HEAD at `http://127.0.0.1:4173`. Each capture used Playwright with `document.documentElement.dataset.desktopChrome = "inset"`, injected only a coordinate marker for visual comparison, and explicitly called `browser.close()` in a `finally` block. Raw image links were checked with `curl -sI` and must return HTTP 200.
