# LingerX Documentation

This directory holds both the **LingerX User Manual** (Simplified Chinese, kept under [`manual/`](./manual/README.md) to minimize merge conflicts during upstream syncs) and the engineering, deployment, and operations guides.

## LingerX User Manual (Simplified Chinese)

Start here to install, configure, and use LingerX across macOS, Windows, Linux, and Android:

- **[LingerX User Manual Index](./manual/README.md)** — Onboarding paths, quick lookup table, and chapter directory
  1. [01 · Quickstart & Installation](./manual/01-quickstart.md)
  2. [02 · Interface, Simple Mode & Expert Mode](./manual/02-interface-and-modes.md)
  3. [03 · AnotherMe, Assistants & Daily Collaboration](./manual/03-anotherme-and-assistants.md)
  4. [04 · Local Models, Privacy & Network Transparency](./manual/04-local-models-and-privacy.md)
  5. [05 · Integrated Terminal, Multi-Device & Power Features](./manual/05-terminal-and-power-features.md)
  6. [06 · CLI Tools, Diagnostics & Troubleshooting](./manual/06-cli-and-troubleshooting.md)
- **[Manual Maintenance Guide](./manual/MAINTENANCE.md)** & **[Sync State Anchor](./manual/.sync-state.json)** — Automated diff-based documentation maintenance rules and watched source paths

## Engineering, Deployment & Operations Guides

See the [architecture overview](./architecture.md) for component relationships and the [architecture decision records](./adr/README.md) for the choices behind them.

| Guide                                                               | What it covers                                                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [Local Inference](./local-inference.md)                             | Local model engines, Model Autopilot planning, and BYOK/local server integration                               |
| [Self-Hosting](./self-hosting.md)                                   | Running Linger with Docker Compose across multiple computers                                                   |
| [Companion Self-Hosting](./companion-self-hosting.md)               | Single-binary SQLite or PostgreSQL/S3/Caddy Companion Cloud, zero-knowledge E2EE, key pinning & `/remote`      |
| [Enterprise On-Premises Runbook](./enterprise-onprem-runbook.md)    | OIDC SSO, shared LAN inference pool, air-gapped installs, Ed25519 licensing, and compliance audit verification |
| [Headless Service](./headless-service.md)                           | Always-on `linger-computer service` OS daemon setup for macOS, Linux, and Windows                              |
| [Herdr Core Integration](./herdr-core-integration.md)               | `hc` terminal bridge architecture, session recovery, and worktree tooling                                      |
| [Mobile Companion README](../mobile/README.md)                      | Hybrid v2 Android companion app architecture, pairing security model, and build steps                          |
| [Web Installer README](../apps/web-installer/README.md)             | Signed online bootstrapper CLI, transparent network audit, and modular component manifests                     |
| [Local PostgreSQL for Development](./local-postgresql.md)           | PostgreSQL 17 setup for local `pnpm dev` workflows                                                             |
| [Desktop Release Test Plan](./desktop-release-test-plan.md)         | Release-candidate verification checklist across desktop platforms                                              |
| [Self-Evolution Guide](./self-evolution.md)                         | LingerX specialist Room closed-loop self-evolution and ratchet governance                                      |
| [Upstream Sync Runbook](./upstream-sync.md)                         | Authoritative `--no-ff` sync procedure from `simplexai-labs/linger` to `oldwinter/linger`                      |
| [Bug-Regression Property Tests](./bug-regression-property-tests.md) | Traceability ledger for fork property-based regression tests                                                   |
