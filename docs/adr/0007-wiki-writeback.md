# ADR 0007 · Tie nightly Wiki corrections to a published revision

## Status

Implemented.

## Context

A nightly check can start while the Wiki is rebuilding. A correction based on the previous revision can become obsolete. Losing the write response also leaves the outcome uncertain.

## Decision

Claim each subject and date once. Wait for a current, settled publication and recheck its revision before model calls and writeback. Retry delayed publication, transient reads, and rejected conflicts within a fixed budget.

## Consequences

A retry repeats only the check. If a write might have succeeded, the worker skips automatic replay. This avoids a duplicate write but can leave that night's correction unapplied.

## Evidence

- [`apps/node-services/src/memory/nightly-wiki-lint.ts`](../../apps/node-services/src/memory/nightly-wiki-lint.ts)
- [`apps/node-services/src/memory/wiki-lint-writeback.ts`](../../apps/node-services/src/memory/wiki-lint-writeback.ts)
- [`apps/node-services/tests/memory/nightly-wiki-lint.test.ts`](../../apps/node-services/tests/memory/nightly-wiki-lint.test.ts)
- [`eca22b5e3`](https://github.com/oldwinter/linger/commit/eca22b5e35fd56ad72f5947c884277420e528941) introduced nightly writeback.
- [`e56ee6b09`](https://github.com/oldwinter/linger/commit/e56ee6b097c29c24a50b9f2339186f28e27ddfe9) required a current revision and limited retries.
