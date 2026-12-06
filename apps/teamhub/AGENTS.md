# TeamHub

Go backend owning Account, Room, Work Item, and persisted collaboration state.

## Judgment Calls

- Commit collaboration facts and their Room Events atomically in PostgreSQL. PostgreSQL is the recovery authority; SSE is only a wake signal.
- Expose command-oriented APIs rather than raw table CRUD. Keep realtime event streams open on `Done`, and abort cancelled artifact uploads promptly.
- Keep human-readable display strings English and always ship stable OpenAPI semantic codes alongside them so clients can localize without matching prose.
- Keep the warm, lightly playful first-person live-voice persona aligned with `apps/voice-runtime` tone rules; change both together.
- Put pure logic tests in the owning package; reserve `tests/integration` for PostgreSQL transactions, locks, constraints, migrations, and HTTP boundaries.
- Never add write-only audit, event, or provenance tables without a named product or compliance reader in the same PR.
- Never edit an already-deployed SQL migration; ship an additive forward-repair migration instead.
