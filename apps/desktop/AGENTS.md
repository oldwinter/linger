# Desktop

Electron shell for Linger. Read `docs/desktop-release.md` before changing `build.mjs`, `packaging/`, `distribution/`, or bundled release artifacts.

## Judgment Calls

- Known local security boundary: the LocalServer HMAC identity proof verifies TeamHub's port but not the web listener port; preserve strict origin checks and never weaken `serverUrl` isolation.
- Setup UX: never move a card the user already selected when async inspection resolves, honor `prefers-reduced-motion`, and omit OS names from copy unless a step is OS-specific.
- Verify packaged macOS builds on a fresh macOS user account with Screen Recording and Accessibility granted only to Linger (macOS requires restarting the app after granting Screen Recording).
- Brand artwork originates in `apps/assets/logo` (monochrome macOS tray icon, full-color elsewhere). Keep business logic in main/backend rather than the daemon.
- External build/signing caveats: `pnpm` skips Electron download when mirrored (`ELECTRON_MIRROR`), macOS notarization requires pre-signed native archives via release secrets, Linux packaging requires `dmgtool`/`wintool` images, and Windows builds are not Authenticode-signed.
