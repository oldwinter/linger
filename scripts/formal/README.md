# Formal verification gate

Run the repository-owned gate with `pnpm formal:check`.

The gate runs two layers. The TLC scripts cover Document Durability and Runner
Operation Lifecycle. Five repo-owned TLA-ts models cover host pressure
cooldown and progress, T029 cooldown recovery, tenant library drops, retry
dismissal. Every child must exit
successfully, report the pinned
checker version, report a non-empty state graph, and finish with no queued
states. Skipped exports and incomplete coverage markers fail the gate.

Both layers use deterministic breadth-first exploration. TLC runs in the
existing skill scripts. TLA-ts runs with `-noTE`, seed `20261219`, and
fingerprint polynomial `29`. The TLA-ts models are small behavioral abstractions.
Browser,
network, database, and real service behavior remains covered by the focused
tests and integration suites.

The manifest pins TLC 1.7.4 and TLA-ts 0.0.22. The root workspace explicitly
allows this exact TLA-ts release through the existing minimum-release-age
exception because the formal gate depends on the current model-checker release.

The output includes checker versions, seeds, distinct and generated state
counts, and a JSON report. Set `FORMAL_GATE_REPORT=path/to/report.json` or pass
`--report path/to/report.json` to retain the report as a CI artifact.
