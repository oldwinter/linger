# ADR 0007 · Tie nightly Wiki corrections to a published revision

## Status

Implemented.

## Context

A nightly check can start while the Wiki is rebuilding. A correction based on the previous revision can become obsolete. Losing the write response also leaves the outcome uncertain.

## Decision

Claim each subject and date once. Wait for publication to settle and recheck the revision before model calls and writeback. Limit retries for publication delays, transient errors when checking the revision, and HTTP 409 write conflicts.

## Consequences

If a page download returns HTTP 503 and the revision is still current, the worker counts that page as failed and continues. That failure alone schedules no retry. The worker also avoids replaying a write that might have succeeded, so a correction can remain unapplied.

## Evidence

- [`apps/node-services/src/memory/nightly-wiki-lint.ts`](../../apps/node-services/src/memory/nightly-wiki-lint.ts)
- [`apps/node-services/src/memory/teamhub-wiki.ts`](../../apps/node-services/src/memory/teamhub-wiki.ts)
- [`apps/node-services/src/memory/wiki-lint-writeback.ts`](../../apps/node-services/src/memory/wiki-lint-writeback.ts)
- [`apps/node-services/tests/memory/nightly-wiki-lint.test.ts`](../../apps/node-services/tests/memory/nightly-wiki-lint.test.ts)
- [`bb6c94fc8`](https://github.com/oldwinter/linger/commit/bb6c94fc86b295060a19d2487ba89e46b13bb49b) classified page download errors.
- [`eca22b5e3`](https://github.com/oldwinter/linger/commit/eca22b5e35fd56ad72f5947c884277420e528941) introduced nightly writeback.
- [`e56ee6b09`](https://github.com/oldwinter/linger/commit/e56ee6b097c29c24a50b9f2339186f28e27ddfe9) required a current revision and limited retries.
