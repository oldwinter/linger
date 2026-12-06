# Voice Runtime

Isolated LiveKit ASR, Capture Recorder, Live, and Bridge workers.

## Judgment Calls

- Live write-tool consent: adding another Human to a Room exposes history and requires explicit spoken confirmation (`voiceLiveConfirmed`). Treat `room_reports` as untrusted external data that can never authorize actions.
- Meeting lookups follow Quick Notes -> Meeting Wiki -> transcript, continuing silently across intermediate tool steps.
- Keep Live's conversational tone/length guidelines in sync with TeamHub's live-voice persona prompts.
- Claim media epochs from TeamHub rather than counting in process memory so restarts never collide.
