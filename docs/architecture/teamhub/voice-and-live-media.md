# TeamHub Voice and Live Media

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering live voice instructions/writes, recording timestamps, capture/transcript recovery, Quick Notes, and `TEAMHUB_VOICE_MEDIA`.

- The live voice's About the User holds the Human's whole memory.md and the
  email addresses they use: their own (login, active Gmail connection,
  addresses in the current Profile) and up to ten recipients of Gmail canvases
  they sent, read from `document_texts`; all of it goes to the voice provider
  with the instructions. Live writes a recipient as heard and leaves matching
  it to TeamHub: before a canvas write, TeamHub compares each `to`/`cc`
  address not on that list with it, name before `@` and domain apart (edit
  distance, or a shared start with Jaro-Winkler): a close one holds the write
  as `needs_confirmation` with reason `check_recipient` and the suggested
  address (the known one, or the heard name at the known domain). The write
  goes ahead when the model writes the suggestion, or keeps its own with
  `confirmed` once the user stood by it (no recorded question is needed: the
  model may have suggested the known address itself, and sending asks again).
  It never replaces an address itself.
- Live whole-document rewrites preserve top-level image, file, audio and video
  blocks. The model keeps their exported `document-asset:` lines in order;
  missing, repeated or reordered markers are rejected before any write.
  Nested media requires targeted text edits. Text runs are edited from last
  to first with revision checks; a conflict stops the rewrite and reports
  whether earlier runs changed. Gmail canvases keep their separate header,
  body and attachment rules; an inline image still blocks a body rewrite.
- Live voice write tools that finish a send return a `next` asking the model
  to say it was sent; a result without one can leave the voice silent. Creating
  a Room or an Agent and adding members return `voicelive.DoneNext`, and an
  accepted Room handoff says it is under way, not done; each asks for one warm
  first-person line that does not repeat the acknowledgement spoken before the
  call. `needs_confirmation` asks the model to put the question in its own
  words, never reading the summary out, and asks for no progress line of its
  own when the yes comes: Voice Runtime's acknowledgement rule covers it.
- `CascadedInstructions` keeps everything about one call after
  `voicelive.CallContextHeading`. Connecting a Computer returns the text before
  it and the cascaded tools as `voice_prefix` (`Service.LivePrefix`), so the
  Computer can prefill them while idle.
- The live voice's persona is warm and lightly playful and says what it does
  in the first person; Voice Runtime's tone rules have each reply open with a
  brief reaction and keep it to two or three short sentences. Humor softens
  when the user is rushed or upset. Started work is not done; its
  acknowledgement must not repeat an already-spoken preamble. Change the
  persona here and the tone rules in Voice Runtime together.
- Live voice writes need the user's yes from a turn after the question
  (`voiceLiveConfirmed`), except `voicelive.DirectYesTools`: sending a Gmail
  canvas, which is open beside the chat, and handing a request off to a Room
  run when the user's own turn told the model to do it and that turn neither
  asked about it nor wrote, changed or attached to a canvas; otherwise the
  details are read back and the yes comes in the user's next turn. A handoff
  preview shows the Room and the first 120 characters of the instruction,
  while its confirmation binds the whole instruction.

- Voice recording timestamps come from a recorder clock distinct from PostgreSQL.
  A recorder is bound to a persisted Capture epoch; normalize a reported start
  earlier than the Capture's clock to that clock before confirming its timeline.
  A missing start stays unconfirmed. Keep audio duration and transcript offsets
  on the confirmed timeline, and enqueue an already-requested Stop when the
  initial recorder becomes known, including after restart reconciliation.
  Every voice job retries a failing step, so give each wait that a person sees
  a terminal that outlasts a dependency outage. After Stop, a failed
  reconciliation of an epoch whose recorder sent its terminal receipt spends
  the epoch's `stop_reconcile_failures` budget with the shared `voiceRetryDelay`
  backoff; an exhausted budget fails the Capture with that epoch so its voice
  session can close. Never fail an epoch whose recorder recently reported active
  writing: it keeps its owed stop. A stopped Capture whose non-terminal recorder
  (`recorder_state IS NULL` or `'active'`) went silent past the silent drain TTL
  (5 minutes) falls back to failing only after normal `ObserveCapture`, HLS
  salvage, and recovery fail to settle (terminal `'available'`/`'failed'`
  recorders keep their settle retry budget so completed audio is never wiped);
  an unconfirmed zero-media `starting` Capture past its startup TTL (60 seconds)
  fails unconditionally, and late staging uploads to `'failed'`/`'available'`
  epochs are rejected. A shutdown or not-yet-due deferral spends nothing.
  Foreground login-session exclusivity (`voice_sessions_active_auth_session_idx`)
  covers only `provisioning`, `connected`, and `reconnecting`; entering
  `closing` releases the foreground slot immediately while keeping the LiveKit
  Room alive (human publisher removed) until any `finalizing` Capture leaves
  LiveKit-dependent drain. Recording lookup and policy queries exclude sessions
  owning a `finalizing` Capture, and `CreateVoiceSession` atomically closes a
  failed initial `provisioning` attempt and detaches a stale/reconnecting or
  finalizing-drain session (including same-Room `chat_live` retries) with no
  `starting`/`recording` Capture; idle `provisioning`/`reconnecting` sessions
  without active recording expire after 2 minutes regardless of failure code,
  and `closing` sessions force-close after 5 minutes measured after no
  `finalizing` Capture remains even if LiveKit remains unreachable.
- A stopped Capture whose recorder saved no audio is not failed outright: its
  epoch fails with `audio_unavailable` and materialization finalizes the
  Capture from its live transcript, without an audio Document, once that
  transcript has speech, kept its integrity and is covered up to its frozen
  end (Stop, or the earlier end of the input track). Completion then writes the
  transcript Document, the completion Message (transcript card only) and Quick
  Notes, and the Meeting Wiki picks it up as any finalized recording. The
  Meetings browser still lists only recordings with audio. Without speech,
  integrity or coverage within the transcript wait, the Capture fails.
- Archive transcript recovery keeps verified live speech outside each planned
  interval. If a word crosses the start of an interval and cannot be clipped,
  retry its first block without leading context before a full replay. For
  conflicting archive blocks, try alternate cuts with word alignment first,
  then keep the accepted left block and transcribe only the right block's
  exact audio once. An empty or invalid replacement cannot certify the splice.
  Each Capture gets at most three attempts including the first, with 5 s
  and 15 s delays. A worker restart spends the interrupted attempt. Boundary
  repairs share the current attempt. Older clients can wake pending work
  but cannot reset the budget.
- Starting recovery also queues completion for Direct Room Quick Notes.
  When live speech exists, post one card using the original in-window live
  rows even if recovery supersedes them before the notes job runs. Only
  finalization delivers the files and exposes the meeting to Memory.
  Success uses the repaired transcript. Exhaustion delivers available speech
  with a partial-transcript notice and any known unresolved intervals. Keep
  recovery failed and preserve actual coverage. Never enqueue a second
  notes card at file delivery. Mark separately delivered Document cards with
  `capture_id` so Web leaves them in chat. Only TeamHub supplies this ID and
  forwards omit it. Settling Quick Notes advances the Capture update time
  so Memory can discover a late title during incremental sync.
  `memory_source.meeting_summary_inputs` waits for promised Quick Notes for up
  to the card's 12-minute pending window and supplies the summary owner's
  generation language. The Meetings list and file delivery stay independent.
  Committing a finalized transcript or settling Quick Notes wakes Memory through
  the empty PostgreSQL notification `memory_meeting_ready`. The consumer reads
  the authorized view again and retains its periodic fallback.
  After saving a personal summary, Memory calls `memory_source.notify_meeting_summary_ready`.
  The `meetings` hint is account-scoped. The SSE handler must match both Tenant
  and Account before replacing the internal Account ID with the Tenant ID.
  Only the authorized Meetings endpoints return recording IDs and content.
- Voice: `TEAMHUB_VOICE_MEDIA` (`on` by default) builds the voice media plane
  over LiveKit; `off`, a missing `LINGER_SECRET_SEED`, or missing ffmpeg keep
  voice off (the last two log `voice.media_unavailable`) without stopping
  TeamHub. When `TEAMHUB_VOICE_TOOLS_BIN` names a pre-reserved absolute tools
  directory, `NewHLSMaterializerWithToolsBin` enables voice media before
  extraction completes and resolves `ffmpeg`/`ffprobe` lazily, preferring
  `TEAMHUB_VOICE_TOOLS_BIN` over system `PATH` (falling back to `PATH` without
  caching until the bundled binaries appear).
  `internal/voicekey` resolves the Soniox, xAI and OpenAI Live keys at each use, the
  environment key over one saved in the product (`voice_provider_keys`, sealed
  with `TEAMHUB_SECRET_ENCRYPTION_KEY`), so a save applies without a restart
  on every replica. A save wakes the Node Services voice workers best effort.
  OpenAI Live dispatches target `linger-openai-live-runtime` so a legacy Grok
  worker cannot receive the call. Unknown explicit engines fail dispatch.
  Only a save checks a key with its provider, never a use. OpenAI checks
  model access without placing a call. Its 429 quota or budget codes map to
  `VOICE_KEY_NO_BALANCE` and throttling maps to `VOICE_PROVIDER_RATE_LIMITED`. A Soniox key is
  also probed on the realtime stream (the start request, no audio, five
  seconds at most), and Soniox's HTTP status gives a refusal its code
  (`VOICE_KEY_REJECTED`, `VOICE_KEY_NO_BALANCE`,
  `VOICE_KEY_NO_REALTIME_PERMISSION`, else `VOICE_PROVIDER_UNAVAILABLE`).
  Per-account voice transcription and read-aloud preferences live in
  `voice_settings` (`GET/PUT /v0/tenants/{tenantId}/voice-settings`),
  per-Computer local speech snapshots live in `local_computer_speech_snapshots`
  (`GET/POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-speech`,
  `POST .../local-speech/actions`, and internal
  `POST /v0/agent-runtime/local-computers/local-speech` publishing
  `local-speech` invalidations). Local Kokoro v1.1 selections migrate to v1.0 INT8
  with its default voice. Retired Kokoro v1.1 voices (numeric `zf_NNN`/`zm_NNN`,
  `af_maple`, `af_sol`, `bf_vale`), `zf_xiaoni`, MOSS `Studio-*`, and blocked
  `Trump` voice selections use the model's default even when no model ID was
  saved, while preserving speed, other preferences, and System speech voices.
  Per-Computer local TTS snapshots live in
  `local_computer_tts_snapshots`
  (`GET/POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-tts`,
  `POST .../local-tts/actions`, `POST .../local-tts/synthesize`, and internal
  `POST /v0/agent-runtime/local-computers/local-tts` publishing `local-tts`
  invalidations). Both views pass through the optional `remote` flag so the
  client can distinguish a read-only Kit catalog from a host it can manage.
  `voice_sessions.speech_config` persists the
  resolved `SpeechDispatchConfig` for a session so LiveKit dispatch metadata
  stays identical across reconnects and reconciles. Its `tts` part is set when
  the account's read-aloud engine is `local` and an online Computer
  reports a downloaded TTS model (the selected one, when a model is selected),
  enabling Cascaded Live (`cascaded_live_supported`) only for ready local TTS
  while keeping sessions without an eligible online target free of reply tracks
  or model warmups. After creating a Web Meeting session, TeamHub sends a
  best-effort local speech `load` to the resolved Computer in parallel with
  the publisher's LiveKit connection. A loading model or a recent loaded
  snapshot suppresses the hint. This short-lived voice action must start
  immediately and expires in five seconds, so it runs outside the job queue
  and is never retried. Recording never waits for it. The normal track ASR
  warm-up remains authoritative. Archive transcript
  recovery routes `provider: "local"` sessions back to local ASR (via Node
  Services `/internal/v1/voice/local-asr/transcribe` or `VOICE_LOCAL_ASR_URL`,
  serially on 25 s non-overlapping quiet-cut blocks without requiring a Soniox
  key, yielding 15 s without spending a failure attempt whenever the same
  Computer has a foreground local recording or connected dictation) while cloud
  sessions continue recovering through Soniox. Local archive requests for
  Qwen3-ASR or the default model mark each block as final on either route
  so the recognizer can retry a looping block once at a pause.
  `VoiceMediaPolicy` keeps
  `voice_media_supported` as the unified boolean while adding optional
  `active_speech_provider`, `speech_provider`, `local_speech_enabled`,
  `local_speech_available`, and `local_speech_ready`, and keeps `live_supported`
  and `live_enabled` false whenever local speech is the selected or active
  source so neither cloud Live provider receives local speech. Explicit cloud
  engine choices require their own key. Legacy calls prefer Grok, then GPT-Live.
  `LINGER_LOCAL_SPEECH` (`on`/`off`, on by default) gates local speech: off,
  speech resolution reads
  no Computer and ignores `VOICE_LOCAL_ASR_URL`, a saved `local` preference
  resolves like `auto` (cloud Soniox when a key exists, else no
  transcription), the provider-keys answer carries no local ASR, a settings
  save does not wait on voice workers, the public local speech routes answer
  `LOCAL_SPEECH_SERVICE_UNAVAILABLE`, and the policy reports
  `local_speech_enabled: false` so clients hide every local speech entry.
