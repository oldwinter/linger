# Node Services

Single Node process hosting `agent`, `memory`, `llm-wiki`, `document`, and `voice` roles.

## Judgment Calls

- Keep roles decoupled; communicate across roles through minimal host-owned in-process seams rather than loopback HTTP calls.
- Keep `dev-supervisor` non-watching so file edits do not abort long-running Wiki generations in progress.
