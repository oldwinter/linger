# ADR 0007 · Limit nightly Wiki writeback to warnings on a published revision

## Status

Implemented.

## Context

A nightly check can start while the Personal Wiki is rebuilding. Warnings about the previous revision can become obsolete. A lost write response leaves the outcome uncertain.

## Decision

Claim each subject and date once. Wait for publication to settle and recheck the revision before model calls and writeback. TeamHub accepts changes only to `lint_warnings` in YAML front matter. Limit retries for publication delays, transient errors during revision checks and HTTP 409 write conflicts.

## Consequences

TeamHub rejects edits to the page body. If a page download returns HTTP 503 and the revision is still current, the worker counts the failed page and continues without scheduling a retry for that error. It skips replaying uncertain writes, so warnings can go unpublished.

## Evidence

- [`apps/node-services/src/memory/nightly-wiki-lint.ts`](../../apps/node-services/src/memory/nightly-wiki-lint.ts)
- [`apps/node-services/src/memory/teamhub-wiki.ts`](../../apps/node-services/src/memory/teamhub-wiki.ts)
- [`apps/node-services/src/memory/wiki-lint-writeback.ts`](../../apps/node-services/src/memory/wiki-lint-writeback.ts)
- [`apps/node-services/tests/memory/nightly-wiki-lint.test.ts`](../../apps/node-services/tests/memory/nightly-wiki-lint.test.ts)
- [`apps/teamhub/internal/document/wiki_lint.go`](../../apps/teamhub/internal/document/wiki_lint.go)
- [`apps/teamhub/internal/document/wiki_lint_test.go`](../../apps/teamhub/internal/document/wiki_lint_test.go)
- [`bb6c94fc8`](https://github.com/oldwinter/linger/commit/bb6c94fc86b295060a19d2487ba89e46b13bb49b) classified page download errors.
- [`eca22b5e3`](https://github.com/oldwinter/linger/commit/eca22b5e35fd56ad72f5947c884277420e528941) restricted nightly writeback to warning metadata.
- [`e56ee6b09`](https://github.com/oldwinter/linger/commit/e56ee6b097c29c24a50b9f2339186f28e27ddfe9) required a current revision and limited retries.
