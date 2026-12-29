# ADR 0008 · Trim idle runtime homes before evicting them for space

## Status

Implemented.

## Context

Trace databases and scratch files count toward a provider's storage budget. Evicting a whole runtime home also discards session history. Unreadable history can hide recent activity.

## Decision

For eligible idle homes, remove only listed disposable files first. Recalculate the byte budget before evicting whole homes in least-recently-used order. Skip homes with active locks or incomplete session activity data.

## Consequences

Trimming can preserve a session that would otherwise exceed the budget. Cleanup must recheck activity under lock and can leave the provider over budget when homes are protected.

## Evidence

- [`apps/computer/local-daemon/internal/workspace/runtime_home.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home.go)
- [`apps/computer/local-daemon/internal/workspace/runtime_home_trim.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home_trim.go)
- [`apps/computer/local-daemon/internal/workspace/runtime_home_trim_test.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home_trim_test.go)
- [`26d0b3a19`](https://github.com/oldwinter/linger/commit/26d0b3a190584d34a396b52d14f04cfae94fb594) introduced trimming before eviction.
- [`a38d1cc00`](https://github.com/oldwinter/linger/commit/a38d1cc004bdeb7d70f60ed3d5c74f1c24811841) protected homes with unreadable history.
