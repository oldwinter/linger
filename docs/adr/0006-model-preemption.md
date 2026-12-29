# ADR 0006 · Let interactive requests interrupt background model calls

## Status

Implemented.

## Context

On a model endpoint with one slot, a Wiki or Memory call could delay a chat request for minutes. A priority queue alone could only reorder waiting work.

## Decision

The Agent Service can ask a capable Computer Daemon to cancel one lower-priority, interruptible call on the same endpoint. The scheduler holds the slot until the daemon replies. A displaced call queues again with a separate retry limit.

## Consequences

Interactive work can start before a long background job finishes. Repeating interrupted work costs model time. Computers without targeted cancellation leave the call running.

## Evidence

- [`apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts`](../../apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts)
- [`apps/node-services/src/runtime-model-call.ts`](../../apps/node-services/src/runtime-model-call.ts)
- [`apps/computer/local-daemon/internal/daemon/model_invoke.go`](../../apps/computer/local-daemon/internal/daemon/model_invoke.go)
- [`apps/node-services/tests/agent/runner-gateway/runner-model-invocation-public.test.ts`](../../apps/node-services/tests/agent/runner-gateway/runner-model-invocation-public.test.ts)
- [`cb4c8b670`](https://github.com/oldwinter/linger/commit/cb4c8b67062883bd641f9fd1b1dcd6d272e2d917) introduced targeted cancellation.
- [`2f9be01a0`](https://github.com/oldwinter/linger/commit/2f9be01a0a8759470422e9df61933acfb7d5b679) bounded retries after preemption.
