# Computer & Local Daemon

Local Computer Daemon (Go, named `local-daemon`) and Computer tools package.

## Judgment Calls

- The Daemon never autonomously chooses, downloads, or evicts local models beyond loading a Run's explicitly requested downloaded model.
- Process-test watchdogs are harness budgets; never add test retries or weaken lifecycle, process-identity, or cleanup assertions to mask timing variance.
- `app-sha256` drives Daemon self-updates. Only bump `apps/computer/package.json` `version` at wire/CLI floor or decoding compatibility boundaries; verify upgraded Computer `app-sha256` separately from built images.
- Add new CLI feature directories only when implemented, not speculatively.
- Preserve install, safety-failure, rollback, and release-integrity test coverage under an isolated temporary `HOME` when changing installer or daemon lifecycle behavior.
