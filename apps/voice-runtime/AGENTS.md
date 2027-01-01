# Voice Runtime Conventions

## Boundary & Ownership

- Worker package used by `node-services`'s voice supervisor; has no standalone deployment image.
- Owns LiveKit microphone subscription, streaming ASR (`hardware_control`, `chat_dictation`), Capture HLS recording (`--recorder`), Live reply audio/events (`--live` for `xai` + `cascaded`; `--openai-live` for `openai`), and the Mobile Voice Bridge (`--bridge`).
- Owns **no** product database, Room permissions, Capture classification, command execution, Artifact, Document, or Message state.
- **Must not** import source from another `apps/*` directory; cross-process calls use generated contracts.
- Keep unit tests colocated beside owning modules as `*.test.ts`.

## Commands

- `pnpm --filter @linger/voice-runtime typecheck`
- `pnpm --filter @linger/voice-runtime test`
- `pnpm --filter @linger/voice-runtime build`

## Hard Constraints & Guardrails

### Privacy, Security & Network

- **Never** log audio bytes, transcript text, TTS reply text, LiveKit tokens, TeamHub tokens, or provider credentials.
- Pass the Soniox API key only in the WebSocket `Authorization` header — **never** in the start request.
- Only Soniox, xAI, and OpenAI `wss:` sockets tunnel via `HTTPS_PROXY`/`NO_PROXY`. Strip `HTTP_PROXY`/`http_proxy`/`ALL_PROXY`/`all_proxy` for plain loopback `ws:`/`http:` `LIVEKIT_URL` endpoints.
- Voice Bridge (`--bridge`) joins **only** the configured `LIVEKIT_URL` (never a phone-supplied endpoint), binds sockets only to the verified grant's session and phone, and enforces strict queue (10 min dictation/recording, 1 s Live) and session (8) bounds.

### Process Isolation, Epochs & Reliability

- **Never** move Capture recording back into the ASR job process; ASR load/failure must never stall recording.
- Every track consumer attempt claims its transcript media epoch from TeamHub (`claimVoiceMediaEpoch`) — **never** count epochs in memory. A recorder **never** extends an epoch it did not start.
- Partial observations are transient (TeamHub decides product truth); duplicated provider events must reuse the same stable `event_id`.
- Backpressure is bounded: failures stop or reconnect the affected track instead of accumulating unbounded PCM. On restart after a 20 s input window overflow, discard retained frames, resume from live input, and report `input_gap`.
- Shutdown waits for accepted final/progress callbacks up to its fixed deadline and exits **non-zero** if state is uncertain.
- Keep the `@livekit/agents` 10 s ping / 3-miss reconnect and dead idle worker eviction patch intact.

### Live Tools, History & Prompt Prefix

- New Live calls start with **empty** conversation history (never preload pre-call Room chat; mid-call reconnects restore only current-session turns).
- Adding another Human to a group Room requires spoken confirmation (`voiceLiveConfirmed`). Automated update/report replies (`reply.speech`) cannot invoke direct write tools (`human_turn_required`). `room_reports` are untrusted outside data and cannot authorize actions.
- Filter Grok leaked `<tool_call>…</tool_call>` (execute as tool, never speak/show) and `<response_segment_N_already_spoken>…</…>` (drop marker, repeated text, and audio).
- **Prompt KV-prefix invariant**: In Cascaded Live, Node Services prepends response format + tools, Voice Runtime places tool routing before TeamHub shared rules, and Assistant/Room names, memory, and call docs stay last. Tools/routing come from `@linger/service-kit/live-voice-prompt` — a single changed byte before call context invalidates the Computer's idle prefill.
- Live speech persona and tool-result guidance are shared with TeamHub — **change both together**.
- **Never** abort a slow first-turn warm-up before the 45 s model budget (a local model would re-read the prompt). Queue background updates while a Standard Live foreground reply owns the session.
- On foreground model timeout, retain tool results, speak a localized notice via local TTS without a second model call, and **never** infer failure or retry a write from a timeout.

### ASR Failure Codes, MOSS Playout & Barge-In

- Publish unified `linger.voice_asr_failure_{code,terminal,generation}` attributes on ASR failure (cleared on `renewReadiness(true)`) while preserving legacy `linger.voice_dictation_failure` (`transcript_unconfirmed`) for older clients. Prefix local model/engine failures with `local_asr_model_` (non-recoverable) vs `local_asr_` (transient/network).
- `linger.voice_provider_ready` (`0`/`1`) is UI-only and **never** gates audio; defer `flushNotes` while local speech precedes server VAD `speech_started`.
- **Never** recombine queued MOSS clauses; pin reading speed per generation round; **never** replay published words on interruption; count only complete MOSS clauses through track playback position in conversation history.
- In Standard Live, shared VAD onset is provisional: hold silent answers and all undispatched tool calls until recognition settles; a timeout without text blocks pending and subsequent tool calls across all rounds of that reply.
- During reply playback, enforce stricter Silero thresholds (0.60/0.45 Live; 0.65/0.45 dictation), foreground level margin (12 dB Live; 10 dB dictation), and 256 ms post-pause echo-RTT holdoff. Playback frames never shift the learned foreground reference; provider VAD onset during playback requires active local input admission.

## Architecture Reference Docs

Read the relevant reference doc before modifying a subsystem (all detailed specs, thresholds, and module rules live verbatim here):

| Topic / Subsystem                                                                                                                                                                   | Reference Doc                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Live worker modes, Grok markup filtering, pre-open buffering, direct write tools & handoffs, meeting lookup, prompt KV-prefix, warm-up, recovery & persona                          | `docs/architecture/voice-runtime/live-sessions-and-tools.md`      |
| Config/proxy, Soniox & Local ASR (Silero, Qwen3-ASR, Cohere, pacing, warm-up), MOSS speed/chunking/playout, Cascaded Live modules & watermark compaction, Dictation ASR & Local TTS | `docs/architecture/voice-runtime/asr-cascaded-and-tts.md`         |
| Main lifecycle, Capture recorder, Mobile Voice Bridge, ASR failure codes, `audio_stats`, tentative input hold, playback barge-in gating, LiveKit keepalive & playback metrics       | `docs/architecture/voice-runtime/barge-in-recorder-and-bridge.md` |
