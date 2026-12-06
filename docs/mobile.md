# Mobile App Constraints

External mobile-client and product boundaries not visible in backend server code (this repository does not contain the mobile app source; wire constants and vectors live in `contracts/mobile-session/vectors.json`):

- **iOS background recording**: store session credentials with a Keychain accessibility class readable while the screen is locked so Bean audio capture survives device lock.
- **Mainland China Android**: FCM push is unavailable; the Mobile App relies on foreground/active session catch-up rather than guaranteed background wake.
- **Identity seed rotation**: rotating the computer's Noise static seed invalidates all existing pairings and requires re-scanning the Pairing QR code.
- **Permission decision cards**: Computer-use decision cards shown on the Mobile App are decline-only (approvals stay on the computer).
- **Push privacy boundary**: push notifications carry opaque event handles only—never message bodies, titles, sender names, or workspace paths.
