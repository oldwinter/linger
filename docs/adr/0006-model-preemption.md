# ADR 0006 · Let higher-priority work preempt background model calls

## Status

Implemented.

## Context

On a model endpoint with one slot, a Wiki or Memory call could delay a chat request for minutes. A priority queue alone could only reorder waiting work.

## Decision

The Agent Service can ask a capable Computer Daemon to cancel one or more lower-priority, interruptible calls on the same endpoint. Both interactive requests and `triage` can displace batch work. Each slot stays occupied until the daemon replies.

## Consequences

Displaced calls queue again with a separate retry limit. Repeating interrupted work costs model time. Computers without targeted cancellation leave the calls running.

## Evidence

- [`apps/node-services/src/agent/runner-gateway/model-queue.ts`](../../apps/node-services/src/agent/runner-gateway/model-queue.ts)
- [`apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts`](../../apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts)
- [`apps/node-services/src/model-tasks.ts`](../../apps/node-services/src/model-tasks.ts)
- [`apps/node-services/src/runtime-model-call.ts`](../../apps/node-services/src/runtime-model-call.ts)
- [`apps/computer/local-daemon/internal/daemon/model_invoke.go`](../../apps/computer/local-daemon/internal/daemon/model_invoke.go)
- [`apps/node-services/tests/agent/runner-gateway/runner-model-invocation-public.test.ts`](../../apps/node-services/tests/agent/runner-gateway/runner-model-invocation-public.test.ts)
- [`cb4c8b670`](https://github.com/oldwinter/linger/commit/cb4c8b67062883bd641f9fd1b1dcd6d272e2d917) introduced targeted cancellation.
- [`ef6f06d57`](https://github.com/oldwinter/linger/commit/ef6f06d57c4c859efbe1be36248bf00a346e1560) tested cancelling two background calls together.
- [`2f9be01a0`](https://github.com/oldwinter/linger/commit/2f9be01a0a8759470422e9df61933acfb7d5b679) let `triage` preempt batch work and bounded retries.
