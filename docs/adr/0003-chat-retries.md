# ADR 0003 · Preserve the identity of an uncertain chat send

## Status

Implemented.

## Context

TeamHub can accept a message before Web loses the response. After a reload, sending a fresh copy could post the same message twice.

## Decision

Persist the send in the Web outbox under the account, tenant, and Room. Reuse its idempotency key and attachment upload attempts on retry. Check the latest record before retrying or cancelling from another tab.

## Consequences

A retry can recover the original result. The outbox drops unsent intents after seven days to keep retries within TeamHub's replay window.

## Evidence

- [`apps/web/src/features/rooms/chat/room-message-outbox.ts`](../../apps/web/src/features/rooms/chat/room-message-outbox.ts)
- [`apps/web/src/features/rooms/chat/use-room-message-delivery.ts`](../../apps/web/src/features/rooms/chat/use-room-message-delivery.ts)
- [`apps/web/src/features/rooms/chat/room-message-sender.ts`](../../apps/web/src/features/rooms/chat/room-message-sender.ts)
- [`apps/web/src/features/rooms/chat/room-message-outbox.test.ts`](../../apps/web/src/features/rooms/chat/room-message-outbox.test.ts)
- [`ff4bcd6e0`](https://github.com/oldwinter/linger/commit/ff4bcd6e09af796d2edd259fc24f339feb5d732c) included the seven-day outbox limit.
- [`5ae249b60`](https://github.com/oldwinter/linger/commit/5ae249b60b74e98994b667fc8fc5f227479f68e1) preserved retries across reloads.
- [`4301b0d6f`](https://github.com/oldwinter/linger/commit/4301b0d6fb386c27d99f2180c2c8033f861250c0) kept pending sends during draft recovery.
