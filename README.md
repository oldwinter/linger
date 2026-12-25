# Linger #2294 visual evidence

These screenshots were rendered locally with Vite and Playwright using fully synthetic, de-identified example data. The left column is the pre-change baseline (`HEAD~1`) and the right column is the changed behavior (`HEAD`).

- `out/act3-before-after.png` shows macOS desktop traffic-light safe-area spacing, the 24/24 local purity meter, and active-channel localization.
- `out/act2-act5-before-after.png` shows `New Agent` to `新 Agent` and `5707` to `5,707`.
- `out/a11y-assertions.png` records the optional accessibility assertions for the intro heading, period controls, inactive-stage isolation, and export number parity.
- `out/wrapped-before-after.png` is the full-page combined capture.

Capture checks passed for the English baseline strings, Chinese changed strings, safe-area annotation, and synthetic-data annotation. The capture script used Playwright and always called `browser.close()` in a `finally` block.
