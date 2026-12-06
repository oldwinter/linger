# Local Installation

Native host installation and lifecycle package (no Docker).

## Judgment Calls

- Non-destructive recovery policy: never infer real Room execution from service readiness, never reset existing accounts or Computer IDs, never stop unrelated host processes, never pull mutable images, and never delete data volumes.
- Run real-host acceptance under an isolated temporary `HOME`, `PATH`, and `LINGER_*` environment (using `/private/tmp` on macOS so realpath matches) without touching `~/.simplexai` or `~/Library/Application Support/Linger`.
- When testing with `LOCALMODELS_DEBUG=simulate`, remember simulated models use `debug_stub_server` and do not exercise live local inference engines.
