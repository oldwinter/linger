# ADR 0002 · Let TeamHub allocate transcript epochs per voice session

## Status

Implemented.

## Context

A speech recognition worker used to restart its counter at zero. TeamHub rejected coverage updates that reused a stream with a different start offset, stalling transcription after a mid-meeting restart.

## Decision

Each consumer attempt claims a new media epoch from TeamHub. TeamHub increments a counter on the voice session. The migration starts above existing segments and coverage for open sessions.

## Consequences

A replacement worker reports coverage on a new stream. Starting a track requires a TeamHub round trip. The worker buffers audio while it waits.

## Evidence

- [`apps/teamhub/internal/store/queries/capture.sql`](../../apps/teamhub/internal/store/queries/capture.sql)
- [`apps/teamhub/internal/store/queries/voice_media.sql`](../../apps/teamhub/internal/store/queries/voice_media.sql)
- [`apps/voice-runtime/src/livekit-worker.ts`](../../apps/voice-runtime/src/livekit-worker.ts)
- [`apps/teamhub/migrations/00877_claim_voice_transcript_epochs.sql`](../../apps/teamhub/migrations/00877_claim_voice_transcript_epochs.sql)
- [`apps/teamhub/tests/integration/voice_media_epoch_claim_test.go`](../../apps/teamhub/tests/integration/voice_media_epoch_claim_test.go)
- [`ff4bcd6e0`](https://github.com/oldwinter/linger/commit/ff4bcd6e09af796d2edd259fc24f339feb5d732c) required a matching lane and start offset to extend coverage.
- [`e8923515d`](https://github.com/oldwinter/linger/commit/e8923515d571cf8db8bbd3101c4236a1cb83b007) moved allocation out of the worker.
- [`53a043695`](https://github.com/oldwinter/linger/commit/53a0436957edc55c97a8ffe9f8c22a4024135bd2) integrated the migration as 00877.
