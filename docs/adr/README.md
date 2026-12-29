# Architecture decision records

These records reconstruct decisions from code and Git history at [`243d2d568`](https://github.com/oldwinter/linger/commit/243d2d5687960ab1007a338daa2231ff2f83c215). `Implemented` describes the behavior at that revision. The numbers group related decisions and do not indicate chronology.

See the [architecture overview](../architecture.md) for the components involved.

- [ADR 0001 · Allocate connection epochs across runners](./0001-connection-epochs.md)
- [ADR 0002 · Let TeamHub allocate transcript epochs per voice session](./0002-voice-epochs.md)
- [ADR 0003 · Preserve the identity of an uncertain chat send](./0003-chat-retries.md)
- [ADR 0004 · Negotiate a Room refresh for long event replays](./0004-room-resync.md)
- [ADR 0005 · Confirm document saves against durable Yjs state](./0005-document-saves.md)
- [ADR 0006 · Let higher-priority work preempt background model calls](./0006-model-preemption.md)
- [ADR 0007 · Limit nightly Wiki writeback to warnings on a published revision](./0007-wiki-writeback.md)
- [ADR 0008 · Trim idle runtime homes before evicting them for space](./0008-runtime-home-pruning.md)
- [ADR 0009 · Version built-in Skills and migrate full retirements](./0009-builtin-skills.md)

## Earlier Mobile App records

An [earlier series](https://github.com/oldwinter/linger/tree/9200efbb97d0054abb5149ef5df6944dba6020e0/docs/adr) used numbers 0001, 0003, 0004 and 0005 before [its removal](https://github.com/oldwinter/linger/commit/ba2bee02f01666a35433f55a53465bdd7f50a3b9). The `docs/adr/0005` reference in the [TeamHub guide](../../apps/teamhub/AGENTS.md) points to that series' [Relay selection decision](https://github.com/oldwinter/linger/blob/9200efbb97d0054abb5149ef5df6944dba6020e0/docs/adr/0005-the-computer-links-to-every-relay-node-and-the-phone-picks-one.md).
