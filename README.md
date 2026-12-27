# Visual Evidence — Artifact Version Before/After Diff & Offline Multi-Format Export

- Product branch: `oldwinter/lx-kettu-k1b-diff-export`
- Assets captured via headless Playwright against the real `ArtifactPreviewSurface`, `ArtifactChangeBanner`, `ArtifactDiffView`, `ArtifactExportMenu`, `ToastViewport`, and 100% local offline OOXML/PNG exporters.

## Assets

1. `evidence/k1b-diff-export/01-before-single-version-light.png` — Before baseline (single-version v1 artifact preview, light theme, no change banner or diff clutter).
2. `evidence/k1b-diff-export/02-after-change-banner-light.png` — After (updated v2 artifact with restrained "Changed in 6 places since v1" banner, Preview / Before-After toggle, and Export menu in light theme).
3. `evidence/k1b-diff-export/03-after-change-banner-zh-dark.png` — After (`zh-CN` dark theme showing localized change banner and controls).
4. `evidence/k1b-diff-export/04-after-diff-unified-light.png` — In-place Unified Before / After red-delete / green-add diff with baseline selector and "Restore this version" button.
5. `evidence/k1b-diff-export/05-after-diff-split-dark.png` — In-place Side-by-Side Split diff in dark theme (`zh-CN`).
6. `evidence/k1b-diff-export/06-after-export-menu-toast-light.png` — Top offline Export menu (`.md`, `.docx`, `.pptx`, `.pdf`, `.png`) with Desktop "Show in Finder" toast.
7. `evidence/k1b-diff-export/07-after-export-programmatic-verification.png` — Lossless restore verification (`v1`, `v2`, `v3` retained) + programmatic verification of generated `.docx`, `.pptx`, and embedded `.png`.
8. `evidence/k1b-diff-export/core-flow-artifact-diff-export.mp4` — End-to-end MP4 walkthrough of banner, unified/split diff, lossless restore, and offline `.docx`/`.pptx`/`.png` export with Desktop reveal toast.
