# Desktop Computer Daemon, iMessage & Lifecycle Reference

> Extracted verbatim from `apps/desktop/AGENTS.md`. Covers `computer-daemon.ts`, macOS permissions & embedded driver, `imessage.ts`, `computer-credential.ts`, legacy Simplex migration, OS shortcuts/entries, Windows installer/uninstaller `--stop`, and explicit Quit teardown.

## Computer Daemon, Permissions & Embedded Driver

- `src/main/computer-daemon.ts`: ComputerDaemon. While the computer is
  enrolled it writes `<userData>/computer/config.json` (owner-only; Computer
  id, name, Gateway URL, workspace grants and the bundled teamhub CLI
  directory) and starts `linger-computer-daemon --config <file>` with the
  credential in `LINGER_COMPUTER_TOKEN` (`gateway.token_env`). The config's
  `desktop` section puts the daemon in Desktop mode: no self-update, it exits
  when its stdin closes, and it reports `{"type":"status",...}` lines on
  stdout (`gateway_state`, `active_operations`, `active_model_invokes`, and
  optional `computer_use_apps` listing active per-app Computer Use sessions).
  `active_operations` drives the tray busy state, quit confirmation, idle
  restarts, updater waiting and the SPA status (`runtime.activity`);
  `computer_use_apps` drives the tray purple Computer Use indicator and
  per-app "Stop Using <App>" / "Stop All Computer Use" menu actions, which
  write `{"type":"computer_use.stop_app","bundle_id":"...","pid":...}` and
  `{"type":"computer_use.stop_all"}` to the daemon's stdin;
  `desktop.foreground_lease` (`action: "acquire" | "renew" | "release" | "release_all"`,
  `holder_id`, `owner_kind`, `mode: "drive"`, `ttl_ms`, `defer_local_unified_memory`)
  coordinates an external TTL-bounded foreground physical desktop lease in FIFO
  order (auto-released on stdin EOF), and the daemon reports active leases in
  `status.foreground_lease`, surfaced by `ComputerDaemonModule.foregroundLease()`,
  `acquireForegroundLease()`, `releaseForegroundLease()`, and the
  `foreground_lease.changed` bus event (cleared on exit/terminate);
  `active_model_invokes` (omitted by older daemons, treated as `0`) emits
  `runtime.model_activity` for `PowerGuard` only, so background model calls
  (Memory, Wiki) hold `prevent-app-suspension` while running and through a
  short release tail (`MODEL_ACTIVITY_TAIL_MS`) without marking the Computer
  busy. Its log goes to
  `<userData>/logs/computer-daemon.log`. Crashes and launch failures retry
  with backoff. The Desktop reports the reason after three consecutive
  attempts fail before the daemon reports a status. The exit log
  (`computer_daemon.exited`) records the last stderr line outside the
  daemon's log records, when present, or the `panic:` line for a Go panic.
  A synchronous launch failure logs the error as `computer_daemon.launch_failed`.
  Invalid launch arguments are reported without their values.
  New folders, a new name, or a Desktop `updateChannel` change that alters
  the resolved `LINGER_LOCALMODELS_UPDATE_CHANNEL` (`beta`/`canary` -> `next`,
  `stable` -> `stable`, honoring explicit env overrides) restart the daemon
  once tasks finish (`update.channel_changed` emitted by `IPC.updateSetChannel`).
  Before writing `computer/config.json` on launch or restart (strictly after
  stopping any running daemon), `ComputerDaemonModule` awaits
  `LocalServerModule.reconcileLocalmodelsRuntimeEnvironment` so persisted
  `config.runtimeEnvironment` paths are reconciled against `distribution.json`
  and `active.json` for the effective channel (retiring disallowed `next` kits
  so later restarts cannot resurrect them, while preserving working prior kit
  paths on Shell upgrades until the newly bundled kit is unpacked).
  On macOS it writes `{"type":"hello","features":["permissions.v1"]}` to
  the daemon's stdin after spawn and answers `permission.request` lines with
  `permission.response` from `src/main/system-permissions.ts` (the app's
  own Screen Recording, Accessibility, and Microphone permissions; Screen
  Recording and Accessibility are what shell commands of Agents are attributed
  to, and Microphone is exposed over `lingerDesktop.permissions.act` so Web
  voice surfaces can open `Privacy_Microphone` or relaunch the app); a
  `relaunch` request is answered, then quits and relaunches the app. On macOS,
  `WindowManagerModule` also gates `session.defaultSession` audio `media`
  checks and requests against `systemPreferences.getMediaAccessStatus("microphone")`
  and `askForMediaAccess("microphone")`, prompting once on `not-determined` and
  denying `denied`/`restricted` rather than allowing Chromium to receive
  silent zero-filled PCM buffers from CoreAudio. The permission card in the SPA running this
  computer's own Computer takes Linger's steps (prompt, System Settings,
  relaunch) through `lingerDesktop.permissions.act`. The permission subject
  selects the settings action. Linger registers its own screen capture before
  opening Screen Recording settings. A `computer_use` settings action opens
  the system pane directly. Other pages send steps through TeamHub to the daemon.
- A packaged macOS app starts the signed embedded driver for each enrolled
  Computer daemon with a matching credential. The first daemon config already
  contains its private socket. Window startup proceeds during driver startup.
  Enrollment uses its normal identity request. Driver selection needs no
  TeamHub capability, session cookie, or extra network request. A driver crash
  retries within the same daemon lifetime. Daemon exit, unenrollment, and app
  quit retire that driver and its retries. A new daemon gets a fresh socket.
  Standalone Computers and unpackaged clients retain their existing mode.
  Verify the test build on a fresh macOS account: grant only Linger Screen
  Recording and Accessibility, then capture a test window, click its text
  field, and type into it. Linger owns both grants in embedded mode.
  A settings visit alone does not request a relaunch. If the owner enables
  Screen Recording there and defers the macOS restart, they must quit and
  reopen Linger to apply the grant.

## iMessage Channel (macOS)

- `src/main/imessage.ts`: IMessage (macOS only), chatting with Another Me
  from Messages. It keeps `imessage` in `config.json` (`enabled`,
  `automationAsked`, and up to ten `handles`: the person's own phone numbers
  as `+` and digits and Apple ID emails lowercased, normalized by
  `normalizeIMessageHandle` in `config.ts`; a damaged block resets only
  itself), and one status view (`imsg` runtime state, the checks below,
  `ready`, `bridge`) that it emits as `imessage.changed` and the SPA reads
  through `lingerDesktop.imessage`; every status read checks again, and a
  check in flight is shared. `imessage-permissions.ts` reads
  `~/Library/Messages/chat.db` for Full Disk Access (missing:
  `messagesNotSetUp`) and, only after the person pressed Allow once
  (`automationAsked`), counts enabled iMessage accounts in Messages with
  AppleScript, which both asks to control Messages (`-1743` is denied) and
  tells whether iMessage is signed in.
  `imsg-runtime.ts` installs the pinned `imsg` release
  (https://github.com/openclaw/imsg, MIT; see the root `NOTICE`) when the
  channel is turned on and on start while it is on: it downloads
  `imsg-macos.zip` with `downloadVerified`, checks the pinned SHA-256 before
  unpacking, unpacks with `ditto` (signatures kept, nothing re-signed) and
  renames the folder to `<userData>/imessage/imsg/<version>/`, then removes
  other versions. Failures carry a code (`download_failed`,
  `checksum_mismatch`, `extract_failed`, `executable_missing`) and leave no
  partial folder. The release's `imsg-bridge-helper.dylib` needs SIP off
  and is never loaded.
  Once `ready`, the module runs one bridge (`imessage-channel.ts`); it
  stops only on a clear negative (turned off, no handles, imsg missing, a
  check denied, Messages not set up, iMessage signed out) and keeps running
  through a check that answered `unknown`. While iMessage is off the
  Messages AppleScript probe never runs. Handles usually come from pairing:
  `act("start_pairing")` issues a 128-bit 32-character hex code (status
  `pairing`, five minutes, in memory only, locked out after five failed
  inbound attempts) and runs the bridge even with no handles; the
  Settings page shows it as a QR `sms:` link to the Messages account with the
  code in the text. The first one-to-one iMessage carrying the code as a word
  from an unknown handle adds that handle and ends the pairing; the pairing
  text itself is not posted, and the bridge sends the shared post-pairing
  confirmation greeting (`formatChannelPairedGreeting` / `imessage.pairedGreeting`)
  back to that chat before completing pairing. The code arriving from this Mac's own Apple ID (a `from_me` or same-account row) cannot pair; it sets `pairing.sameAppleId` so Settings asks for a separate Apple ID in Messages, which `act("open_messages")` opens (its iMessage settings have no deep link). Turning iMessage off or the code expiring ends it. The bridge restarts when the handles change (the
  stored reply chat and pending card are forgotten in between) and on
  `server.changed` / `server.moved`, which drops the old connection and reconnects.
  Turning iMessage off deletes `state.json`, so turning it on again starts at the
  current end of both Messages and the Chat with no backlog; a quit app that stays on
  catches up on restart. The bridge follows the signed-in Human (`/v0/me`) and
  current server seamlessly: a local server port move updates `serverUrl` in place,
  and switching accounts clears the previous Room cursors and pending card so the
  new Room starts at its current end without replaying history. `imsg-rpc.ts` supervises `imsg rpc`
  (line-delimited JSON-RPC; restarts with 1 s to 30 s backoff, and when a
  send poisons its mutation lane) and keeps one `watch.subscribe` (with
  `attachments: true`), from the
  current tail on the first start and after the stored row later, again
  from `resume_after_rowid` after an overflow. On session start, the bridge
  opens the Human's isolated iMessage Channel Room
  (`POST /v0/tenants/{id}/another-me/channels/imessage`), falling back to
  the primary Another Me Chat when talking to an older TeamHub (404).
  Inbound, rows are handled one
  at a time: only a new (no `type`) one-to-one text or attachment not from me, whose
  sender (or chat identifier) normalizes to an allowed handle and does not match
  this Mac's own signed-in iMessage account or aliases (from Messages account
  checks, `destination_caller_id`, `chats.get` `account_login` /
  `last_addressed_handle`, and `chats.list`), in a chat whose
  service is iMessage (`chats.get`, cached per chat for the process; SMS,
  another or no service is skipped, a failed lookup retries), becomes the person's
  Message in that Room (`POST /v0/rooms/{id}/message-attachment-uploads` for
  up to five non-sticker attachments, then `POST /v0/rooms/{id}/messages`,
  `Idempotency-Key: im:imessage:<guid>`); inline replies carrying
  `thread_originator_guid` or `reply_to_guid` resolve to the referenced Room
  Message via a bounded `messageRefs` (`guid` to TeamHub Message ID) map in
  `state.json` or by matching `reply_to_text` against recent Room Messages
  (`GET /v0/rooms/{id}/messages`) and attach it via native
  `context_message_ids` without modifying the reply body; everything else only
  moves the row cursor. Same-account self-chat is not supported, so outbound
  replies carry no
  prefix and outbound target selection skips self-account chats and handles.
  A network, 5xx or 429 failure retries with the same
  key and holds the cursor; 401 holds it and marks the bridge `signed_out`;
  another refusal is logged and skipped. Outbound, it follows the Channel Room with
  `GET /v0/events?room=<id>:<seq>` (starting at the Room's
  `latest_room_seq` for a new Room, so history is never sent) and sends each
  conversation Message of Another Me as plain
  text (`@linger/service-kit/channel-bridge`: Markdown markers dropped, links as
  `text (url)`, chunks of at most 3000 characters) to the chat the person
  last wrote from, or to the first non-self handle. Available attachments and
  `document` segments on the Message are downloaded from
  `GET /v0/documents/{id}/downloads`; native online Document projections
  (`X-Linger-Document-Projection: true`, falling back to `document` segments on
  older TeamHub) are rendered from Markdown to A4 PDF with a single reused
  offscreen sandboxed partition (falling back to `.txt` if PDF printing fails)
  and named after the Document title so iOS Messages Quick Look opens them
  directly, while explicit uploaded file attachments (including raw `.md` files)
  are staged and sent as-is through `imsg rpc` `send` with `file` (no duplicate
  filename caption bubble); when download or send fails, a fallback text links to the
  Document in Linger. Sends are at most once: the
  event's `room_seq` is stored as in flight first, only a send imsg proves
  never started is retried (five tries; while imsg restarts, sends wait up
  to two minutes without using a try), and an event still in flight after
  a restart is skipped. A pending question card (one or more radio/checkbox
  questions) owned by the person is stepped through one question at a time via
  numbered or free-text ("Other") replies, and pending approval cards
  (`runtime_permission`, `connector_write`, `agent_change`, `room_creation`)
  accept `1` (approve) or `2` (deny) before submitting `POST /v0/decisions/{id}`;
  a 409 says the prompt changed, another refusal falls back to Linger (omitting
  unreachable `localhost` URLs), non-1/2 replies on approval cards pass through
  as ordinary Messages, and `card.changed` with a newer version, or a newer
  Decision Card from Another Me, forgets the card (ordinary follow-up text
  Messages keep the active card armed). Cards requiring OAuth, API keys, or
  macOS permissions prompt the person to review them in Linger. The bridge's own
  words (reply hints, these links, the 409 notice) come from `imessage.messages.ts`
  in the Web Settings language (`config.language`, defaulting to English until
  explicitly set). Cursors and the pending card live in
  `<userData>/imessage/state.json` (0600; a damaged file starts empty).
  Signed out (401 or `session.expired`) it probes `/v0/me` every 30 s;
  without an Another Me it checks every 60 s; an unexpected failure is
  logged as `imessage.bridge_failed`, shown as `error` and retried. Calls use the window
  session's cookie, read fresh each time; logs carry no message text,
  cookies or full handles. Turning iMessage on on two Macs signed in to the
  same Apple ID makes both reply to every text; this is not detected.

## Credentials, Legacy Migration, OS Integration & Quit/Stop Lifecycle

- `src/main/computer-credential.ts`: the Gateway credential in
  `<userData>/computer/credential.json` (0600).
- Installs from before the product was renamed Linger move once on start.
  `index.ts` renames the packaged app's data folder from `<appData>/Simplex`
  to `<appData>/Linger` before `app.setPath("userData")`. A `Linger` folder
  that already holds `computer/credential.json` wins and the old folder stays
  (logged as `desktop.legacy_user_data_kept`); one without a credential is set
  aside as `Linger.before-move-<time>`, so the Computer keeps its identity.
  LocalServer runs `installer.js --migrate` when an instance record still
  carries a `simplex-` project name, in the default home and in the home
  `desktop/local-server.json` names when the person chose another install
  location, before it resumes
  (`packages/local-installation/src/legacy-migration.ts`). Instances the
  installer left unconverted are logged as
  `local_server.legacy_instance_skipped` with their home and reason and do
  not hold the app back; only when `desktop` in the home in use stayed
  unconverted, or the installer could not run there, LocalServer enters the
  failed state with that reason, and Retry runs the migration again. There is
  no downgrade path: an older build reads neither the converted instances nor
  the moved data folder. The bundle ID and
  Windows AppUserModelID are `dev.oldwinter.lingerx.desktop`. On
  Windows, `markStartMenuShortcut` (`src/main/start-menu-shortcut.ts`) updates
  `LingerX.lnk` only when `LINGER_DESKTOP_USER_DATA` is unset and the shortcut
  already targets the current executable or stable outer thin launcher
  (`<installDir>\LingerX.exe`, after canonicalizing both absolute paths); write
  failures log a warning without aborting startup. On Linux,
  `app.setDesktopName("linger.desktop")` runs before `ready`, and packaged
  builds call `ensureLinuxDesktopEntry` (`src/main/linux-desktop-entry.ts`) to
  atomically write/refresh `$XDG_DATA_HOME/applications/linger.desktop`
  (falling back to `~/.local/share/applications/linger.desktop` when unset or
  relative) with freedesktop-escaped `TryExec`/`Exec`, `Icon` (when
  `resources/icon.png` exists), and `StartupWMClass=linger` (matching
  `setDesktopName`). It skips isolated
  dev/test sessions (`LINGER_DESKTOP_USER_DATA`, `LINGER_HOME`,
  `LINGER_BRIDGE_STATE_DIR`, `LINGER_CHECKOUT`, `LINGER_COMPUTER_DAEMON`, or
  `LINGER_ALLOW_LOOPBACK_TEST_FEED=1`), leaves symlinks untouched, skips
  rewrites when unchanged, and logs write errors without aborting startup. The
  Windows setup installs into `%LOCALAPPDATA%\Programs\LingerX` (isolated
  side-by-side from upstream `%LOCALAPPDATA%\Programs\Linger` and
  `%LOCALAPPDATA%\Programs\Simplex`).
  The uninstaller (`Uninstall LingerX.exe`, per-user, like the setup) first runs
  `LingerX.exe --quit --keep-services`, which a running LingerX obeys without
  asking (skipping its own `--stop`; releases before `--keep-services` still
  match `--quit`), then the bundled
  `installer.js --instance desktop --stop` under `ELECTRON_RUN_AS_NODE`. That
  stops the installation manager the desktop started (cancelling a running
  job) and the `desktop` instance's services in the default home and in the
  location `desktop/local-server.json` names; services already stopped are
  left alone and it gives up after about two minutes. When the stop fails,
  the uninstaller offers Retry; Cancel (the default when silent) ends it with
  exit code 1 before anything is removed, so the uninstall can be run again.
  The stop helper records its latest outcome in `<active home>/installer/stop-latest.json`
  and retains the first failure in `stop-first-failure.json`. These bounded
  records contain only allowlisted failure stages, codes and service names,
  never error text or paths; a successful retry keeps the first failure.
  It keeps `%APPDATA%\LingerX` and the LingerX home (`%USERPROFILE%\.lingerx`)
  with all their data; a later install starts the services again (resume, or
  setup's Install).
  Manual setup over an installed release stops it the same way with a full
  `--stop` before replacing files (as does the uninstaller), using setup's own
  `installer.js`, copied to the plugins folder, on the old `LingerX.exe`: an
  earlier release's script may not stop its services (0.1.2's left TeamHub, web
  and node-services running on Windows). Self-updates (`/update`) skip that
  initial full `--stop` after `LingerX.exe --quit --keep-services` so warm external-Node services
  stay running for the new version's in-place resume; if `LingerX.exe` remains
  locked after waiting (for example upgrading from an earlier release whose
  services ran on `LingerX.exe`), `StopLinger` falls back once to `--stop` before
  `CloseLinger` prompts. Each install writes `resources\stops-services`; a
  release without it would start on `--quit`, so setup skips `--quit` and runs
  `--stop` directly (CloseLinger asks the person to quit a running app). Retry
  in that prompt always forces a full `--stop` again. Nothing running: the stop
  finds nothing and setup goes on. The
  stop also asks the pinned localmodels kit, when that kit is installed in the
  home, to unload every model its model library loaded (`library status`,
  then `library cancel` for each `loading` model, `library status` every
  500 ms for up to 10 s until none is loading, and `library unload` for each
  model the last read shows `loaded`; a model still loading then is a stop
  failure), to retire any legacy foundations controller under
  `runtime/model-services` via its authenticated loopback `/v1/controller/stop`
  endpoint (`model-gateway.ts`), to run `stack down` best-effort when legacy
  `stacks/*.run.json` or `runs/*.run.json` records remain, and to remove legacy
  model gateway
  descriptor/state files (without scanning or signalling orphaned pre-direct-Pi
  Bifrost processes); it downloads nothing, and Linger does not signal external
  tool PIDs itself. Every stop
  command runs even when an
  earlier command fails. A present tool kit that fails verification makes
  the stop fail, so the uninstaller retains the application for repair and
  retry.
  On Windows the tool cannot prove and end a controller from a kit that has
  no stop command.
  An explicit Quit (the tray, the app menu, the Dock, closing without a
  tray, or `LingerX.exe --quit`) hides the window and closes any floating voice window right away
  (`WindowManager.prepareQuit()`, which also blocks `show()` while quitting),
  stops local models via `LocalServer.stopLocalModelsOnQuit(computerDaemon.stateDirectory(), { requestedAt })`
  before `ModuleHost.stop("quit")` terminates `ComputerDaemon` (forwarding the
  effective V2 `appVersion` — falling back to Shell `VERSION` — as
  `LINGER_APP_VERSION` across `#daemonEnv()`, `#inspectEnv()`, and quit so
  `stopLocalmodelsWithDaemon` resolves each home's verified
  `<home>/tools/localmodels/active.json` once under the same version/platform
  gate with `retireStale: false`, first stopping
  any background local-model download and cancelling any active Setup install
  job so in-flight `localmodels prepare` releases `daemon-localmodels.lock`,
  then calling the live Daemon's owner-only `POST /localmodels/stop` under a
  15 s budget, falling back automatically to stateless
  `linger-computer-daemon localmodels stop` when the Daemon is unreachable or
  during pre-enrollment Setup, and skipping when
  `<active home>/installer/stop-completed.json` already records a full clean
  stop including local models since quit began), stops all modules in
  `ModuleHost.stop("quit")` (`ComputerDaemon` — using `DAEMON_STOP_GRACE_MS`
  of 8 s and `DAEMON_STOP_TIMEOUT_MS` of 12 s above Pi's 7.1 s `stopTree`
  budget, terminating hung Windows daemons via `windowsTreeTermination`
  `taskkill /PID /T /F`, and sending `{"type":"shutdown","stop_managed_services":true}`
  only on explicit `"quit"` so agent-started `ManagedServiceRegistry` services
  stop on quit while surviving `"update"` — and `WindowManager`), and then
  runs `LocalServer.stopLocalServicesOnQuit({ requestedAt })` outside
  `ModuleHost`'s 5 s default module timeout. It waits briefly for any aborted
  `--resume` / fast-ready reconcile child to exit (`SIGTERM` with `SIGKILL`
  escalation), then runs
  `installer.js --home <default home> [--extra-home <custom>] [--requested-at <epoch-ms>] --stop [--skip-localmodels] --instance desktop`
  using the shared `<home>/desktop/node/v*/node.exe` on Windows when staged
  (avoiding holding an `installDir\LingerX.exe` image handle if teardown exceeds
  20 s) or `ELECTRON_RUN_AS_NODE` otherwise, with output in
  `<active home>/installer/quit-stop.log`
  (skipping the spawn if `<active home>/installer/stop-completed.json` already
  records a clean stop covering every target home — and local models too when
  `--skip-localmodels` is omitted — since quit began, so a preserved older
  Windows `Uninstall LingerX.exe` that sends bare `--quit` and runs its own
  `--stop` never races or outruns its 10 s lock-wait loop) to stop the
  installation manager and native services (`teamhub`, `livekit`,
  `node-services`, `web`, `postgres`), omitting `--skip-localmodels` when
  `stopLocalModelsOnQuit()` failed for any home so local models still stop
  after the installer manager exits. Desktop waits up to `QUIT_STOP_WAIT_MS`
  (20 s) so processes and ports release cleanly before `app.exit(0)`, detaching
  only if teardown exceeds that budget. It runs only when
  `desktop/local-server.json` names an installation or an install is active. On
  the next launch, cold `--resume` waits boundedly on `INSTANCE_BUSY` if a
  detached `--stop` is still finishing and brings services back up while
  `ComputerDaemon` restores local models in-place on startup.
  Closing the main window still hides to the tray for warm reopen without
  stopping services. A quit for an update or a relaunch, and the
  `--quit --keep-services` of setup or the uninstaller, pass
  `reason = "update"` and skip this: manual setup and the uninstaller stop
  services and local models themselves right after `--quit --keep-services`,
  whereas `/update` leaves them warm for in-place resume unless the
  wait-expiry fallback or Retry forces `--stop`.
- `src/main/legacy-migration.ts`: on start, stops a bridge an older version
  left running and moves its credential and the Desktop 0.16 daemon identity
  into the daemon layout, so the computer keeps its id.
  `src/main/legacy-bridge.ts` keeps only the old bridge paths and the socket
  handshake that this needs; the bridge itself was deleted.
