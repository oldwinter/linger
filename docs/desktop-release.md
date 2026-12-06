# Desktop Release Operations

External operator runbook for publishing Linger Desktop (`desktop-v*` full installers and `app-v*` incremental service bundles). Build scripts live in `apps/desktop/scripts/` and `.github/workflows/`.

## Release Policy

- **Two-stage flow**: publish as a GitHub Draft first, verify a manual upgrade from the prior stable release on every shipped OS target, then promote from Draft.
- **Tag conventions**: `desktop-v*` ships full installers; `app-v*` ships incremental app bundles; `channel-*` tags must remain prereleases so `releases/latest` always resolves to a full installer.
- **Rollout order**: deploy TeamHub before releasing Desktop builds that depend on new CuaDriver cards or wire codes.

## External GitHub Secrets & Variables

- `LINGER_RELEASE_TOKEN`: contents-write token for publishing to the target release repository.
- `MACOS_DEVELOPER_ID_P12_BASE64`, `MACOS_DEVELOPER_ID_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_SPECIFIC_PASSWORD`: macOS Developer ID signing and notarization.
- `UPDATE_SIGNING_PRIVATE_KEY` (Ed25519): auto-update manifest signing key.

## Bundled Archives & Signing

- Pre-sign macOS native archives with Developer ID via `.github/workflows/sign-macos-native-archives.yml`, download the signed archives, and commit their updated manifests so PR checks validate digests.
- Hardened-runtime microphone prompts must be verified on a Developer ID-signed build (ad-hoc builds behave differently).
- Check `otool -l` `minos` on bundled binaries before raising `MIN_MACOS`.

## Ed25519 Key Rotation Order

1. Ship a release that trusts both the old and new public keys (signed with the old key).
2. Wait until active installs upgrade past that bridge release (note: legacy `0.1.2` requires manual upgrade).
3. Switch `UPDATE_SIGNING_PRIVATE_KEY` to the new key and remove the old public key in a later release.
