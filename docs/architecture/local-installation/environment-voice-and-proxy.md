# Local Installation Environment, Voice Tools, and Proxy

Verbatim reference extracted from `packages/local-installation/AGENTS.md` covering `user.env`, `LINGER_LOCAL_SPEECH`, LiveKit/voice tools, OS proxy forwarding, search tools, legacy adoption, and env quoting.

Each instance directory holds `user.env` (0600), the only file a person edits:
`COMPOSIO_API_KEY`, `SONIOX_API_KEY`, `XAI_API_KEY`, `OPENAI_LIVE_API_KEY` and `TZ`
(`user-environment.ts`). Every mode merges it into the generated
`compose.env` / `native.env` over a developer checkout's `.env` and under the
installer's own values; other names are ignored with a warning, and the file
is created from a template once; ordinary reads never rewrite it. The desktop source
package's `.env` is not read. The generated environment sets
`LINGER_LOCAL_SPEECH` (local speech transcription) from the installer's own
environment, else a developer checkout's `.env`, else `on`, so an installed
Linger enables local speech by default unless disabled with `off`. Voice keys are normally saved in the app
(TeamHub); a key in `user.env` overrides it. Whenever the distribution has
voice tools for this computer, Native prepares them and runs LiveKit with
the key pair and ports in the instance's `livekit.env`, with or without a
voice key; without them, or when they fail to prepare or LiveKit cannot
reserve a local port, services get `TEAMHUB_VOICE_MEDIA=off` and
`LINGER_LOCAL_SPEECH=off` and the install continues. On cold first installs (no provisioned account, no `SONIOX_API_KEY`
or either cloud Live key, and an unextracted, undamaged voice-tools archive) when an
explicit `launchVoiceToolsBackground` callback is supplied (such as
`createVoiceToolsBackgroundLauncher(installerScript)` from
`apps/linger-installer`), Native reserves LiveKit's loopback HTTP port before
launching the parallel `runtime` branch (reclaiming orphans once on `EADDRINUSE`
and disabling voice if still occupied), passes `TEAMHUB_VOICE_TOOLS_BIN` to
TeamHub only, spawns a detached `--prepare-voice-tools` worker strictly after
`reclaimEarlierProcesses`, and releases the reservation and commits `"go\n"`
only right before returning a kept-running outcome (aborting the worker on
cancellation or rollback); upgrades, existing accounts, configured voice keys,
and damaged caches keep voice preparation and LiveKit startup synchronous. `acquireNativeArtifact`
locks per artifact under `tools/native/components/.locks/<key>` with bounded
`INSTANCE_BUSY` retries so concurrent component preparations do not contend.
The services' `voice`
setting tracks only the tools, so a key change never restarts them through
it. A native process restarts when its generated environment changes.
The desktop passes the HTTP(S) proxy it resolved from the login shell or OS
system proxy as `LINGER_SYSTEM_HTTPS_PROXY` and any login-shell `NO_PROXY`
entries as `LINGER_SYSTEM_NO_PROXY` (`service-proxy.ts`). When the person set
no `HTTPS_PROXY` themselves and `LINGER_SYSTEM_HTTPS_PROXY` is a valid
`http://`/`https://` URL, Native gives TeamHub and node-services
`HTTPS_PROXY` with `LINGER_SYSTEM_NO_PROXY` and loopback merged into `NO_PROXY`
(under the existing `NO_PROXY`/`no_proxy` casing), and `runDaemonModelSource`
(`daemon-model-source.ts`) forwards the same `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`
to `linger-computer-daemon model-source` commands so BYOK checks, model listing,
and setup apply honor OS proxies. TeamHub then sends every
https call to the outside through it (voice key checks and file
transcription, Composio, web search, connected-app file transfers), and the
node-services voice workers tunnel Soniox, xAI and OpenAI through it. Native records
the proxy (and any non-default `noProxy`) in their settings, so a changed or
removed proxy or bypass list restarts them on the next start; without a proxy
their settings are unchanged. The installer's own commands, LiveKit, the local
models and the web server never get it. Whenever the distribution includes
search tools (`searchTools` / `LINGER_NATIVE_SEARCH_TOOLS_JSON` for this host
target), Native reserves a loopback port in `rustxng.env` (tracked in
cross-instance port reservation and `reclaimEarlierProcesses`), prepares the
verified RustXNG binary and `settings.toml`, starts `rustxng` with forwarded
proxy settings (`childProcessProxyEnv` + inherited `HTTP_PROXY`/`HTTPS_PROXY`/
`NO_PROXY`), and passes `RUSTXNG_URL` to TeamHub; when search tools are absent
or fail to prepare, Native explicitly clears `RUSTXNG_URL` so TeamHub never
dials an unstarted loopback port.

Adopting a legacy environment keeps nonempty values already set in `user.env`.
Adoption and saved key updates recognize plain, exported and whitespace-formatted
assignments through the same helper. Each changed key replaces its first assignment
in place and removes later duplicates, or is appended once when absent. This keeps
values beside their template comments without duplicate secret values. The legacy
file is removed only after the private atomic write completes.

Generated native values preserve quoted paths and literal backslashes by
checking their complete dotenv file with the launcher's parser. Multiline,
NUL-containing or otherwise unrepresentable values fail before publishing
the environment file.
Every port the installer chooses (`ports.ts`) must be free on both
127.0.0.1 and ::1 with nothing answering there: `localhost` resolves to ::1
first on macOS, and a program on ::1 alone would answer for a service that
bound 127.0.0.1 without an error. UDP allocation holds the bound IPv4 socket
while checking ::1 (and non-loopback local interfaces when `allInterfaces` is
set, as LiveKit's RTC UDP port requires on Windows where LiveKit binds and
advertises local interfaces alongside loopback with `use_ice_lite: true`
because Windows blocks cross-scope UDP between WebRTC's non-loopback sockets
and `127.0.0.1`, while ICE-Lite keeps LiveKit from auto-injecting public STUN
servers when `node_ip` is unset; single-port UDPMux snapshots local interfaces
at startup) instead
of closing and rebinding 127.0.0.1, and falls back
to unprivileged non-ephemeral ports when OS ephemeral UDP ports fail or
collide. The web static host listens on both.
Creating an instance also reserves other instances' saved LiveKit HTTP and RTC
ports, even while their voice services are stopped. Each
start re-checks a stopped service's ports and moves one another program took
to a free port, persisted in `instance.json` or `livekit.env`, so the service
recovers without losing the rest of its state. TeamHub's dedicated loopback
document preview port follows the same sidecar pattern in owner-only
`document-preview.env` (`native-document-preview.ts`, keeping `instance.json`'s
`source.ports` strictly to its original 5 keys for older-installer and
sibling-instance backward compatibility): it participates in cross-instance
port reservation, orphan reclamation under `teamhub`, and conflict relocation,
and writes `TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS` /
`TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN` into `native.env`. On every TeamHub
launch (cold startup/resume, V2 release switches in `switchNativeRelease`, and
prebuilt or source-based baseline rollbacks in `restoreBaselineNativeRelease`),
`teamHubTargetSupportsDocumentPreviewListener` inspects the target TeamHub
binary or source checkout so an older backend that lacks dedicated preview
listener support omits `TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS` and falls back
`TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN` to the main Web origin instead of
signing URLs pointing at an unbound port.
restarts with the new environment. The web port is the product origin
(`instance.origin`, `WEB_PUBLIC_ORIGIN`). For the desktop's instance
(`externalComputer`) it moves like the others: the desktop follows the origin
the installer reports and keeps its Computer and session. A Computer this
installer enrolled keeps the origin once the owner account exists (or a
database set aside from an older install marks it to be made again), because
its self-update source and a pending enrollment credential name it; there it
moves only before that. A moved port is saved without the checkout an
update rebinds to, which `instance.json` names only once the services serve
from it. The account step sends a password only
after the origin's `/v0/local/identity` proof, and a service that stops on a
taken port names the port, instead of a foreign server's answer or a bare
failure.
Every update or recreate path stops node-services on its own, right before
TeamHub restarts (natively: for a changed configuration) and while TeamHub is
still up, so its graceful shutdown requeues in-flight Agent Runs.
