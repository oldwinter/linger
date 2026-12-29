# ADR 0001 · Allocate connection epochs across runners

## Status

Implemented.

## Context

The gateway used to keep a counter per runner. Evicting an idle entry could let a restarted Computer Daemon reuse an epoch and execute an accepted operation again.

## Decision

Use one increasing `connection_epoch` counter for all runners in a `RunnerConnections` instance. Keep it when removing a computer or reopening connections.

## Consequences

Runner metadata can expire independently. A runner can see gaps in its sequence. The counter provides no ordering across gateway instances.

## Evidence

- [`apps/node-services/src/agent/runner-gateway/runner-connections.ts`](../../apps/node-services/src/agent/runner-gateway/runner-connections.ts)
- [`apps/node-services/tests/agent/runner-gateway/runner-connections-public.test.ts`](../../apps/node-services/tests/agent/runner-gateway/runner-connections-public.test.ts)
- [`5962bceb6`](https://github.com/oldwinter/linger/commit/5962bceb65a645ac1c38bd88da04932ea6607651) bounded the per-runner cache.
- [`c353c0131`](https://github.com/oldwinter/linger/commit/c353c01317bd071b34528d44c7154673ac545b07) separated epoch allocation from eviction.
