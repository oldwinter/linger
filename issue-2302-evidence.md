# Issue 2302 preset badge visual evidence

These screenshots were captured from the real repository `TokenSavingPresetCard` React component through a temporary Vite harness. The harness imported the real component, real Chinese catalog, real route-planning helpers, and the repository's global CSS. It was deleted after capture and was never committed to the product branch.

- `before.png` renders the baseline component from the parent commit with all nine routes pointing to `Antigravity · gemini-helium`; the selected Pi Nanbeige4.3 3B preset is incorrectly shown as active.
- `mismatch.png` renders the fixed component with the same nine cloud routes and shows the honest non-active `已路由 9/9` status.
- `active.png` renders the fixed component with the recommended smart-tiered plan, three exact local routes and six `跟随 Another Me` routes, and shows `预设已生效`.

The Playwright browser was explicitly closed after all three captures. The screenshots contain no account identifiers, email addresses, hostnames, or local filesystem paths.
