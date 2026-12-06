---
name: verify-linger
description: >-
  Verify Linger user journeys with executable verification scripts, Playwright
  specs, and retained evidence across Web, Desktop, Local Installer, Local
  Computer, and Local Models/BYOK. Use for core product acceptance or release
  upgrade verification.
---

# Verify Linger

Run the executable verification scripts directly (each supports `--help`):

- Pre-flight & Playwright specs: `.agents/skills/verify-linger/scripts/verify.sh` (`apps.spec.ts`, `connector-cli.spec.ts`, `document.spec.ts`, `voice.spec.ts`)
- Local client & host audit: `node .agents/skills/verify-linger/scripts/verify-local-client.mjs`
- Desktop upgrade check (required from previous release on every shipped target for releases/RCs): `node .agents/skills/verify-linger/scripts/verify-desktop-upgrade.mjs`
- Network faults: `node .agents/skills/verify-linger/scripts/verify-network-faults.mjs`
- Sleep/quit recovery: `node .agents/skills/verify-linger/scripts/verify-sleep-quit.mjs`

## Verification Epistemology

- Verify through fresh-context reads and real UI interactions; never inject sessions, mutate fixtures, or call `history.pushState` as proof.
- Report discovered, executed, and skipped scenarios separately.
- Never treat an approval card or JSON substring match as a real Agent reply; check requested vs returned model identity honestly.
- Remote hosts: never touch another developer's checkout or shared DB, isolate `TEST_DATABASE_URL` per run, and use graceful `SIGTERM` teardown without killing by process name.
- Run startup benchmarks without concurrent builds or tests.
