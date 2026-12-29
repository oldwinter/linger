# Architecture decision records

These records reconstruct decisions from code and Git history at [`243d2d568`](https://github.com/oldwinter/linger/commit/243d2d5687960ab1007a338daa2231ff2f83c215). `Implemented` describes the behavior at that revision. The numbers group related decisions and do not indicate chronology.

See the [architecture overview](../architecture.md) for the components involved.

- [ADR 0001 · Allocate connection epochs across runners](./0001-connection-epochs.md)
- [ADR 0002 · Let TeamHub allocate transcript epochs per voice session](./0002-voice-epochs.md)
- [ADR 0003 · Preserve the identity of an uncertain chat send](./0003-chat-retries.md)
- [ADR 0004 · Negotiate a Room refresh for long event replays](./0004-room-resync.md)
- [ADR 0005 · Confirm document saves against durable Yjs state](./0005-document-saves.md)
- [ADR 0006 · Let interactive requests interrupt background model calls](./0006-model-preemption.md)
- [ADR 0007 · Tie nightly Wiki corrections to a published revision](./0007-wiki-writeback.md)
- [ADR 0008 · Trim idle runtime homes before evicting them for space](./0008-runtime-home-pruning.md)
- [ADR 0009 · Version built-in Skills and migrate full retirements](./0009-builtin-skills.md)
