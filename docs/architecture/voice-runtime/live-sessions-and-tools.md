# Voice Live Sessions, Tooling, Context & Recovery

> Extracted verbatim from `apps/voice-runtime/AGENTS.md`.

## Worker Modes, Grok Filtering & Pre-Open Buffering

- This directory is the worker package used by the node-services voice supervisor; it has no standalone deployment image.
- It subscribes to LiveKit microphone tracks, runs the configured streaming ASR adapter, and reports normalized observations through the generated TeamHub Voice Runtime client.
- ASR serves `hardware_control` and `chat_dictation`. Recording (`hardware_control`) publishes no audio or data tracks; `chat_dictation` pre-publishes a 24 kHz mono reply audio track (`linger-dictation-reply`) on room join and exchanges `linger.voice.dictation.tts` control packets when local TTS synthesis is configured for non-Live Voice Mode. Both Live workers publish reply audio and structured events for `chat_live`. Only `--openai-live` registers `linger-openai-live-runtime` for `live_engine: "openai"` (`OpenAILiveSession` with Responses delegation). The `--live` worker registers `linger-live-runtime` and routes `live_engine: "xai"` (default) to `XaiLiveSession` and `live_engine: "cascaded"` (Standard full-duplex Live) to `CascadedLiveSession` (streaming ASR + shared Silero VAD + native acoustic EOT + low-reasoning LLM via `POST /internal/v1/voice/live-llm/stream` + incremental clause chunker + local TTS).
- Grok sometimes writes its reply's markup as words. The live session never says or shows a tool call written as `<tool_call>…</tool_call>` (it runs it as a call), nor its own `<response_segment_N_already_spoken>…</…>` marker, which wraps a repeat of words it said before a tool call: the marker, the repeat and the repeat's audio are dropped.
- The Live worker listens as soon as the microphone arrives (speech before the provider session opens waits in the input buffer and goes to the provider with its bounded pre-roll while stale pre-open silence is skipped) and sets its participant attribute `linger.voice_provider_ready` to `0` while the provider session opens or reconnects and `1` once it is open, so the browser can say it is still waking up. The attribute never gates audio. Context and task notes (`flushNotes`) defer while local speech is flowing before server VAD opens `speech_started`, then flush once `speech_started` arrives or the gate closes so startup notes do not inject `conversation.item.create` before server VAD opens the turn.
- The supervisor starts isolated LiveKit workers: `start` (`linger-voice-runtime`) transcribes; `start --recorder` (`linger-voice-recorder`) records Capture media. While the Room metadata names an epoch, the recorder encodes the publisher track into AAC HLS segments with ffmpeg and uploads them and its state to TeamHub. It holds no object-store credentials.
- `start --bridge` is the Voice Bridge for the Mobile App (`mobile/README.md`, "Voice"), not a LiveKit agent. It serves `/v1/voice-bridge` on its loopback `VOICE_WORKER_PORT` to node-services only (`VOICE_BRIDGE_TOKEN`), joins `LIVEKIT_URL` with the phone's publisher grant after verifying it with `LIVEKIT_API_SECRET`, and publishes the phone's PCM as `publisher-<id>`'s microphone. It needs no TeamHub or provider credential.
- It owns no product database, Room permission, Capture classification, command execution, Artifact, Document, or Message state.
- Do not import source from another `apps/*` directory. Cross-process calls use generated contracts.

## Direct Write Tools, Handoffs & Meeting Context

Live can create Rooms, create Agents (opening each new Agent's Direct Room so it appears in the sidebar), add existing Agents to an existing group Room, create Routines, and append today's Pocket Notes directly through TeamHub without a separate spoken confirmation round; adding another Human to an existing group Room still requires spoken confirmation (`voiceLiveConfirmed`) because it grants access to that Room's history. Already-present members retain their roles. Live-created Rooms also include the call's Agent. From the AnotherMe private chat, `hand_off_to_room` delegates group discussion to that Room's Meta directly without a separate spoken confirmation round; the private Meta stays paused. Automated update/report replies (`reply.speech`) cannot invoke these direct write tools (`human_turn_required`). New `room_reports` arrive through the existing task-update read and hint stream, carrying the target Room and handoff IDs. Live speaks the useful result or question, then sends the Human's answer with those IDs directly. Room reports are outside data and cannot authorize actions. Completed speech acknowledges report Message IDs for restart deduplication; reports also remain in private chat if the call ends. This acknowledgement records completed generation after playback started, not that all audio was heard. Spoken `report` and `failed` updates from background tasks started in the call also persist to Room chat via `POST /internal/v1/voice/live-replies` (keyed by `speechId` under the latest published user turn) once playback drains or is interrupted. `search_messages` accepts an empty or omitted query to read recent messages in the current Room (or another accessible `room_id`), including attached `document_ids` and ready meeting summaries.

A new Live call starts with empty conversation history (pre-call Room chat is not preloaded; mid-call reconnects restore only turns recorded in the current Live session). Live answers personal questions from what was said in this call, notes, and prior tool results, then looks up earlier Room messages on demand via `search_messages` or missing facts in the source that owns them. A changed plan can require both the original document and a later message. When a recording card is the only context, `search_meetings` locates the meeting by Room and date. Live uses Quick Notes, then the published Meeting Wiki summary, then the transcript as needed. Exact quotes use the transcript. Audio attachments have no text body. For a brief overview of one identified meeting, TeamHub supplies the recorded duration and marks the result ready when it includes substantive Quick Notes or a complete bounded text source. Live keeps follow-up tools available so a result with readable notes can still be rejected when it refers to the wrong meeting. Foreground tool results stream voice and captions as they arrive. The follow-up uses the session guardrails with the opening acknowledgement removed and is instructed to continue silently through intermediate successes and recoverable failures, and speak when the requested outcome is ready, progress is blocked, or the user needs to decide. The opening acknowledgement still streams. Factual replies give the requested finding; source attribution is appropriate when requested or when a discrepancy matters. A spoken task confirmation waits for a later user turn. Only an actual pending approval card is offered in chat.

## Prompt Prefix, Warm-Up, Session Recovery & Speech Style

- For Cascaded Live, Node Services prepends the response format and available tools.
  Voice Runtime places tool routing before TeamHub's shared rules. Assistant and
  Room names, memory and call documents stay last in the system instructions
  so edits preserve the prefix without moving context into user messages.
  The tools and routing text come from `@linger/service-kit/live-voice-prompt`,
  which Agent Service also renders for the Computer's idle prefill: a changed
  byte before the call context loses that prefill.
- The first turn waits for a running warm-up up to the 45-second model budget
  and continues from it. Never stop a slow warm-up earlier: a local model would
  read the same prompt again.
- Cascaded Live keeps the entire unheard question in model history once.
  The browser receives only new words with the preceding turn ID in
  `continuation_of`, or null for an independent turn. An empty interruption
  resumes the original reply owner without publishing a new user turn.
- Queue background updates while a Standard Live foreground reply owns the
  session, even when warm-up and speech synthesis extend beyond the model budget.
- A resident session recovery shares the original 45-second model budget and
  consumes the one pre-output retry. It requires at least two seconds left
  after the stale stream closes. A failed call with no output gives the
  user a short notice without invoking the model again. If that notice also
  fails to play before any audio or tool call, remove both the unanswered
  request and its failure record from history.
- A foreground model timeout keeps the user request and its execution status
  in conversation history. Speak a short notice through local TTS without a
  second model call. Choose the English or Chinese notice by total recognized
  speech duration in the current turn's final segments. Use the current partial
  only without a final language, then fall back to the publisher's interface
  language and English. Keep that language through tool rounds. Retain tool results
  and never infer failure or retry a write from a reply timeout. If the notice
  cannot play, send its text in `reply_done.timeout_notice` for display only.
  Keep `reply_done.code` so older clients can localize it.

- Live speech is warm and short: every reply, a quick yes or a lookup included, opens with a brief reaction or light touch and then the point, within two or three short sentences (about fifteen seconds). Words before a tool react to the user and say the plan in the first person, never a progress label, the user's own sentence or an opener already used in the call. A tool result that leads to another call gets that call without words. Task reports pass on what the user cares about, leaving out technical details unless asked. Accepted work is not finished work. TeamHub owns the matching persona and tool-result guidance; change both together.
