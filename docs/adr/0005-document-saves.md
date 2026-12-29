# ADR 0005 · Confirm document saves against durable Yjs state

## Status

Implemented.

## Context

An editor can reconnect with offline edits. A transport handshake cannot establish which edits TeamHub stored. A deletion can leave the Yjs state vector unchanged.

## Decision

In editable sessions, Web requires a matching Yjs state vector and delete-set hash from durable acknowledgements before showing `Saved`. When restoring an open document, the Document Runtime broadcasts the saved update before acknowledging it.

## Consequences

With the same acknowledgement missing a delete-set hash, an editor can show `Synced` while a read-only session shows `Saved`. Unverified local edits can block a mail send or require confirmation before sign-out.

## Evidence

- [`apps/node-services/src/document/realtime-durability.ts`](../../apps/node-services/src/document/realtime-durability.ts)
- [`apps/web/src/features/rooms/documents/room-document-save-tracker.ts`](../../apps/web/src/features/rooms/documents/room-document-save-tracker.ts)
- [`apps/web/src/features/rooms/documents/room-document-local-copies.ts`](../../apps/web/src/features/rooms/documents/room-document-local-copies.ts)
- [`apps/web/src/features/rooms/documents/room-document-save-tracker.test.ts`](../../apps/web/src/features/rooms/documents/room-document-save-tracker.test.ts)
- [`ff4bcd6e0`](https://github.com/oldwinter/linger/commit/ff4bcd6e09af796d2edd259fc24f339feb5d732c) used separate save checks for editable and read-only sessions.
- [`b989f5ec1`](https://github.com/oldwinter/linger/commit/b989f5ec1e7063944e42c1cd92a2a59b530a125b) ordered restore broadcasts before acknowledgements.
- [`e03f84f4c`](https://github.com/oldwinter/linger/commit/e03f84f4c7f75b0fa61a8cb27fd646a84e807d64) separated handshake traffic from local edits.
- [`77e345f94`](https://github.com/oldwinter/linger/commit/77e345f948edd1bf9e895dad3a31a7ac009b2735) checked local copies before mail and sign-out.
