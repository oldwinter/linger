# Bot FM and Briefing

Bot FM and Briefing (`/t/:tenantId/briefing`, plus hidden legacy alias `/t/:tenantId/settings/voice-companion`) is a top-level companion audio workspace combining daily **Commute Briefing** podcasts with dual-mode barge-in handoff to `Another Me`, three-track **Bot FM** companion audio with a persistent cross-route **BotFmMiniBar**, **Voice Studio** local reference clip registration, and a right-docked **Live Meeting Coach** sidebar.

## Sub-features

- **Header & Workspace Tabs**: `h1 "Bot FM & Briefing"`, loopback privacy badge (`100% Local Audio — Zero Cloud Upload` + `Loopback only ({host})`), and `SegmentedTabs` (`aria-label="Bot FM & Briefing"`) switching `?tab=briefing` (default, omitted), `?tab=bot-fm`, and `?tab=studio`. When the Voice Companion service is unavailable, the page degrades cleanly to `StatusPill "Service unavailable"` + `Retry` (hiding the 3 tabs and `BotFmControls`).
- **`Commute Briefing` tab** (`[data-voice-companion-section="commute-podcast-player"]`):
  - Host style tabs (`aria-label="Briefing host style"`): `Solo Host`, `Duo Banter`.
  - Server-hydrated context counts (`[data-testid="briefing-context-counts"]`, backed by `GET /v0/tenants/:tenantId/voice-companion/briefing-context`): `{count} overnight threads`, `{count} schedule items`, `{count} follow-ups`, `{count} Pocket Notes`, `{count} highlights`.
  - `Generate briefing` / `Regenerate` (`POST /v1/voice-companion/briefings/generate`; falls back cleanly to local deterministic WAV synthesis when no loopback TTS server is listening), `Schedule daily 07:30 morning briefing` / `Daily 07:30 briefing scheduled` (creates/enables daily Routine in `Another Me`'s Room).
  - Audio player (`audio[data-testid="briefing-chapter-audio"]`), timeline scrubber `input[aria-label="Briefing timeline"]`, transport (`Previous chapter`, `Play`/`Pause`, `Next chapter`), speed `group "Playback speed"` (`0.75x`, `1x`, `1.25x`, `1.5x`, `2x`), chapter jump chips, `Synchronized Transcript` (`section[aria-label="Synchronized Transcript"]`), and autoplay-blocked prompt (`[data-testid="briefing-autoplay-blocked-prompt"]`).
  - Dual-mode **Barge-In** (`Interrupt & Ask Another Me` -> `[data-testid="barge-in-handoff-panel"]`): Push-to-Talk `button[data-testid="barge-in-ptt-button"]` (`Hold or tap to speak` / `Stop & send ({seconds}s)`) + `button[data-testid="barge-in-ptt-cancel-button"]`, keyboard `textbox "Ask Another Me"` + `Send to Another Me` (`POST /v0/tenants/:tenantId/voice-companion/barge-in`), receipt `[data-testid="barge-in-receipt-card"]` (`Sent to Another Me · Open chat` link + `audio[data-testid="barge-in-ack-audio"]`), and `Resume (-2s)`.
- **`Bot FM` tab & persistent `BotFmMiniBar`** (`[data-voice-companion-section="bot-fm-controls"]`):
  - Master `Start Bot FM` / `Pause Bot FM`, `Mute Bot FM` / `Unmute Bot FM`, browser-suspended prompt (`Tap to enable companion audio`), Track 1 (`Ambient bed` + `#bot-fm-ambient-volume` `Ambient volume`), Track 2 (`Status earcons` + 4 preview buttons: `Preview Working earcon`, `Preview Done earcon`, `Preview Needs You earcon`, `Preview Error earcon`), Track 3 (`DJ voice drop mode`: `Off`, `Milestones only`, `All key events`), and `Latest companion signal`.
  - Global `section[data-testid="bot-fm-mini-bar"][aria-label="Bot FM companion audio bar"]` mounted inside `RoomShell` across signed-in routes once Bot FM is started (`Play Bot FM`/`Pause Bot FM`, `Mute Bot FM`/`Unmute Bot FM`, `Open full view` -> `/t/:tenantId/briefing?tab=bot-fm`, `Hide Bot FM bar`).
- **`Voice Studio` tab** (`[data-voice-companion-section="voice-clone-studio"]`): `Voice profile name`, `Default role` select (`Another Me`, `Podcast Host`, `Co-Host`), `Record 10s clip`/`Stop recording`, `Upload WAV clip` (`[data-testid="voice-clone-wav-input"]`), `Save voice profile`, `[data-testid="clip-quality-meter"]`, `Active Voice Assignments`, and `Saved Voice Profiles` with `Delete` -> `ModalDialog "Delete voice profile?"`.
- **Right-docked `Live Meeting Coach`** (`aside[aria-label="Live Meeting Coach"][data-voice-companion-section="meeting-coach-sidebar"]`): `[data-testid="local-only-privacy-badge"]`, `Active`/`Quiet` toggle, `Filter meeting coach cards` (`All`, `Jargon`, `Key Figures`, `Risks & Questions`), `{count} pinned` filter, and card `Pin to notes`/`Pinned`.

## How to get to it (user POV)

- Click `Bot FM & Briefing` inside `Primary navigation` (between `Dashboard` and `Live Studio`) to open `/t/:tenantId/briefing`, or click `Open full view` on the bottom `BotFmMiniBar` once Bot FM is active.

## Driving it with verify-linger.mjs

Preconditions: Stack is running via `verify-linger.mjs up` (which starts Node Services with `voice` role enabled and `TEAMHUB_VOICE_MEDIA=off` using isolated loopback voice endpoints so `/v1/voice-companion/*` works offline without host voice ports), `doctor` passed (including `auth.voice_companion`), and browser session is signed in.

- **Open `Bot FM & Briefing` and verify Commute Briefing + Barge-In**:
  - Click `find role link --name "Bot FM & Briefing" --exact click` in `Primary navigation`, wait for `--fn "window.location.pathname.endsWith('/briefing')"` and `--text "100% Local Audio — Zero Cloud Upload"`.
  - Confirm `SegmentedTabs` (`Commute Briefing`, `Bot FM`, `Voice Studio`), `[data-testid="briefing-context-counts"]`, and right-docked `aside[aria-label="Live Meeting Coach"]` (`[data-testid="local-only-privacy-badge"]`) all mount cleanly with zero `Service unavailable` banner.
  - Click `find role button --name "Generate briefing" click` (or `Regenerate`), wait for `section[aria-label="Synchronized Transcript"]` and `--fn "document.querySelector('audio[data-testid=\"briefing-chapter-audio\"]') !== null"` (do not use bare `wait 'audio[...]'` because the custom-controlled `<audio>` element is hidden), and capture `briefing-generated.aria.txt` and `briefing-generated.png`.
  - Click `find role button --name "Interrupt & Ask Another Me" click`, wait for `[data-testid="barge-in-handoff-panel"]`, fill `find label "Ask Another Me" fill "Summarize today's verification priorities"`, click `find role button --name "Send to Another Me" click`, wait for `[data-testid="barge-in-receipt-card"]` (`Sent to Another Me`), and capture `briefing-barge-in.png`.
- **Verify `Bot FM` controls & persistent cross-route `BotFmMiniBar`**:
  - Click `find role tab --name "Bot FM" --exact click`, wait for `--fn "window.location.search.includes('tab=bot-fm')"` and `[data-voice-companion-section="bot-fm-controls"]`.
  - Click `find role button --name "Start Bot FM" click`, wait for `section[data-testid="bot-fm-mini-bar"]`, click `find role button --name "Preview Working earcon" click`, and capture `bot-fm-active.png`.
  - Click `find role link --name "Messages" --exact click` in `Primary navigation` and confirm `section[data-testid="bot-fm-mini-bar"]` persists across routes with `Open full view` linking back to `/t/<tenantId>/briefing?tab=bot-fm`. Click `Pause Bot FM` then `Hide Bot FM bar` inside `BotFmMiniBar` and confirm `[data-testid="bot-fm-mini-bar"]` unmounts.
- **Verify `Voice Studio` tab**:
  - Open `<web_url>/t/<tenantId>/briefing?tab=studio` (or click `Voice Studio` tab), confirm `[data-voice-companion-section="voice-clone-studio"]`, `Active Voice Assignments`, and `Saved Voice Profiles` render, and capture `voice-studio.png`.
- **Cross-check TeamHub API & PostgreSQL**:
  - `api --run-id "<id>" GET "/v0/tenants/<tenantId>/voice-companion/briefing-context"` -> confirm HTTP `200` with `date_label`, `away_recap`, `pocket_notes`, `highlights`, and `counts`.
  - `api --run-id "<id>" GET "/v1/voice-companion/voices"` -> confirm HTTP `200` with `profiles` and `assignments`.
  - `api --run-id "<id>" GET "/v1/voice-companion/briefings/latest"` -> confirm HTTP `200` with the generated briefing manifest.
  - `api --run-id "<id>" GET "/v1/voice-companion/meeting-coach/state"` -> confirm HTTP `200`.
  - `sql --run-id "<id>" "SELECT id, room_id, left(body, 120) AS body_preview FROM messages WHERE room_id = '<anotherMeRoomId>' AND body LIKE '%[Voice Briefing%' ORDER BY created_at DESC LIMIT 3;"` -> confirm the barge-in message persisted in `Another Me`'s Room.

## Gotchas

- **Voice role prerequisite**: `/v1/voice-companion/*` proxies through TeamHub to Node Services' `voice` role (`companion` loopback worker). `verify-linger.mjs` includes `voice` in `NODE_SERVICES_ROLES` while keeping `TEAMHUB_VOICE_MEDIA=off` and pointing `LIVEKIT_URL`, `VOICE_LOCAL_ASR_URL`, and `VOICE_LOCAL_TTS_URL` at isolated closed loopback ports so `Bot FM & Briefing` works offline without contacting host voice daemons. If a custom stack omits `voice` from `NODE_SERVICES_ROLES`, `/t/:tenantId/briefing` renders `Service unavailable` (`allErrored`) and hides all 3 tabs + `BotFmControls`.
- **Hidden `<audio>` elements**: `audio[data-testid="briefing-chapter-audio"]` and `audio[data-testid="barge-in-ack-audio"]` are driven by custom player chrome without a visible `controls` bar, so bare `wait 'audio[data-testid="briefing-chapter-audio"]'` times out waiting for visibility. Assert presence via `--fn "document.querySelector('audio[data-testid=\"briefing-chapter-audio\"]') !== null"` alongside visible `section[aria-label="Synchronized Transcript"]`.
- **Headless browser autoplay & microphone**: Web Audio / `<audio>` playback can enter browser-suspended state in headless Chromium (`Tap to enable companion audio` or `[data-testid="briefing-autoplay-blocked-prompt"]`); `Start Bot FM` still mounts `[data-testid="bot-fm-mini-bar"]` when suspended so cross-route mini-bar persistence stays verifiable. For Barge-In without a microphone, use the keyboard `Ask Another Me` textbox + `Send to Another Me` flow.
- **Legacy route alias**: `/t/:tenantId/settings/voice-companion` still mounts `VoiceCompanionPage`, but `Offline Voice` was removed from `Settings sections` -> `group "Local AI Lab"` (which now holds 4 links). `Bot FM & Briefing` is also not listed in standalone `/t/:tenantId/jump` places yet.
