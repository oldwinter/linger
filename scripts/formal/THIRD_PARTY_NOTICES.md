# Third-Party Notices (`scripts/formal/`)

This directory contains LingerX-native formal verification scripts and rubrics written for `oldwinter/linger`. No monolithic third-party bundle (such as `trust-gate.mjs`) and no copyleft or MPL-licensed source code is vendored into this repository.

## Inspired / Adapted Methodology

### `githubnext/pdd-kit` (MIT License)

- **Origin**: `https://github.com/githubnext/pdd-kit`
- **License**: MIT License, Copyright (c) GitHub, Inc.
- **Usage in LingerX**: The fail-closed 4-way TLC outcome taxonomy (`PASS` / `COUNTEREXAMPLE` / `UNCHECKED` / `ERROR`), comment- and newline-aware TLC `.cfg` parsing and static config-gap checks in [tlc-rules.mjs](./tlc-rules.mjs), declarative non-vacuity mutation gating in [tlc-runner.mjs](./tlc-runner.mjs), the 6 anti-cheat classes and attacker checklist in [ATTACKING_RUBRIC.md](./ATTACKING_RUBRIC.md), and the standardized 4-way trust table format in formal verification `SKILL.md` files are inspired by `githubnext/pdd-kit`.

### `FStarLang/proof-copilot` (`specreview`, Apache-2.0 License)

- **Origin**: `https://github.com/FStarLang/proof-copilot` (referenced via `githubnext/pdd-kit`)
- **License**: Apache License, Version 2.0
- **Usage in LingerX**: The spec-review checklist structure in [ATTACKING_RUBRIC.md](./ATTACKING_RUBRIC.md) (completeness, non-vacuity, frame conditions, failure/boundary cases, caller usability, and trusted-assumption audit) is inspired by `specreview` and rewritten in LingerX's own words for TLA+/TLC, TypeScript, and Go verification workflows.

## Out-of-Process Verifier Binaries (Cached, Never Committed)

- **TLC (`tlaplus/tlaplus`, MIT License)**: `tla2tools.jar` v1.7.4 is downloaded on demand into `~/.cache/linger-formal-verification/`, verified against its pinned SHA-256 digest before execution, and invoked strictly out-of-process via the JVM.
- **TLA-ts (`tla`, npm devDependency)**: Pinned at version `0.0.22` in the root workspace and invoked out-of-process by [formal-gate.mjs](./formal-gate.mjs).
- **Gobra (`viperproject/gobra`, MPL-2.0 License) & Z3 (`Z3Prover/z3`, MIT License)**: `server.jar` (Gobra `v26.09`, packaged in `viperproject/gobra-ide` `v2.0.5`) and `z3` (`4.14.1`) are downloaded on demand into `~/.cache/linger-formal-verification/`, verified against pinned SHA-256 digests before execution, and invoked strictly out-of-process by [gobra-trust-gate.mjs](./gobra-trust-gate.mjs). No MPL-2.0 source code or binary artifact is vendored into this repository.
