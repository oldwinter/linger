# ADR 0008 · Trim idle runtime homes before evicting them for space

## Status

Implemented.

## Context

Trace databases and scratch files count toward a provider's storage budget. Evicting a whole runtime home also discards session history. Unreadable history can hide recent activity.

## Decision

Trim listed disposable files in eligible idle homes first. Count active and protected homes against the budget. Consider the remaining homes from most to least recently used, applying retention rules and checking how many bytes each would take.

## Consequences

An older, smaller home can fit even when a more recently used home is too large. Cleanup rechecks activity under lock. Locked homes and homes with incomplete activity data can keep the provider over budget.

## Evidence

- [`apps/computer/local-daemon/internal/workspace/runtime_home.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home.go)
- [`apps/computer/local-daemon/internal/workspace/runtime_home_trim.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home_trim.go)
- [`apps/computer/local-daemon/internal/workspace/runtime_home_trim_test.go`](../../apps/computer/local-daemon/internal/workspace/runtime_home_trim_test.go)
- [`c99cec615`](https://github.com/oldwinter/linger/commit/c99cec615bde8f997a8ae3c12912e1e7d89ba3d3) introduced the newest-first budget check.
- [`26d0b3a19`](https://github.com/oldwinter/linger/commit/26d0b3a190584d34a396b52d14f04cfae94fb594) introduced trimming before eviction.
- [`a38d1cc00`](https://github.com/oldwinter/linger/commit/a38d1cc004bdeb7d70f60ed3d5c74f1c24811841) protected homes with unreadable history.
