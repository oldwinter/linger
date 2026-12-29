# ADR 0004 · Negotiate a Room refresh for long event replays

## Status

Implemented.

## Context

Room subscribers can resume at different sequence numbers. A client far behind the current Room could receive a long replay. Some subscribers can only apply individual events.

## Decision

Web requests `room_resync=true` only when every attached subscriber supports it. If a Room's sequence gap exceeds the enabled cap, TeamHub sends `room.resync` with the current sequence and skips that backlog.

## Consequences

Web waits for the Room refresh before applying later events. A failed refresh leaves the prior cursor available for reconnect. One incompatible subscriber keeps the whole stream on event replay.

## Evidence

- [`apps/teamhub/internal/app/handlers_human_events.go`](../../apps/teamhub/internal/app/handlers_human_events.go)
- [`apps/web/src/features/teamhub/event-transport.ts`](../../apps/web/src/features/teamhub/event-transport.ts)
- [`apps/teamhub/tests/integration/events_stream_test.go`](../../apps/teamhub/tests/integration/events_stream_test.go)
- [`apps/web/src/features/teamhub/event-transport.test.ts`](../../apps/web/src/features/teamhub/event-transport.test.ts)
- [`100301939`](https://github.com/oldwinter/linger/commit/1003019393513cfa37f57decdfae647f6db03167) scoped replay to stream subscribers.
- [`188d02054`](https://github.com/oldwinter/linger/commit/188d02054961969ac9ddce0e3c4aaa582a0e0778) added opt-in resync and the replay cap.
