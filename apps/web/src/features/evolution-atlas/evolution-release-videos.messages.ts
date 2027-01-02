import { defineMessages, type Message } from "@/i18n/messages";

export const evolutionReleaseVideoMessages = defineMessages(
  "evolutionAtlasVideos",
  {
    // Spine tick micro-badge & hover preview
    tickWatchAria: "Watch {version} release film ({duration})",
    tickUpcomingAria: "{version} release film in production",
    tickUpdateRequiredAria:
      "{version} release film requires updating local service",
    hoverWatchCta: "Watch release film",
    hoverCachedBadge: "Cached locally · Offline ready",
    hoverOnDemandBadge: "Streams on demand · Cached after play",
    hoverUpcomingBadge: "Release film in production",
    hoverUpcomingNote:
      "Will appear here once the final cut passes review and publishes.",
    hoverUpdateRequiredBadge: "Local service update required",
    hoverUpdateRequiredNote:
      "Update and restart your local service to watch this release film.",
    hoverBaselineSpan: "{baseline} → {version}",
    baselineUpstreamFork: "Upstream fork",

    // Specimen Inspector compact card
    inspectorCardEyebrow: "Release film",
    inspectorWatchButton: "Watch {version} film ({duration})",
    inspectorCachedHint: "Cached locally",
    inspectorUpcomingTitle: "{version} release film in production",
    inspectorUpcomingHint: "Ready slot · Switches live once published",
    inspectorUpdateRequiredBadge: "Update required",
    inspectorUpdateRequiredHint:
      "Update and restart local service to stream and cache {version}.",

    // Release Theater Modal chrome
    theaterDialogAria: "{version} release film theater",
    theaterClose: "Close theater",
    theaterSpanLabel: "{baseline} → {version}",
    theaterStatusCached: "Cached locally · Offline playable",
    theaterStatusAirGappedBlocked: "Air-Gapped Mode · Not cached",
    theaterStatusDaemonUpdateRequired: "Local service update required",
    theaterStatusUnavailable: "Unavailable on local gateway",
    theaterStatusOnDemandDaemon:
      "Fetches on demand from R2 · Logged in Network Activity",
    theaterStatusOnDemandWeb: "Streams on demand from public R2",
    theaterStatusUnconfigured: "Preview card · Media CDN pending setup",
    theaterLoading: "Fetching and caching {version} release film…",
    theaterRetry: "Try again",
    theaterPlayPauseHint: "Space play/pause",
    theaterSwitchHint: "← / → switch release",
    theaterEscHint: "Esc close",
    theaterAutoplayNext: "Auto-play next",
    theaterLocateInAtlas: "Locate {version} in Atlas",
    theaterClearCacheButton: "Clear local cache",
    theaterClearCacheDone: "Cleared {size} of cached release films",
    theaterClearCacheConfirm: "Clear {size}?",

    // Graceful fallback surfaces (Air-Gapped uncached / daemon update / unavailable / unconfigured / error)
    fallbackAirGappedTitle: "Offline in Air-Gapped Mode",
    fallbackAirGappedDescription:
      "Air-Gapped Mode blocks outbound fetches with 0 B sent. This release film is not cached locally yet—versions already played remain playable offline.",
    fallbackDaemonMediaMismatchTitle:
      "Update and restart local service to retry {version}",
    fallbackDaemonMediaMismatchDescription:
      "Your running local service still points to an older {version} release film or could not verify the updated media size. Playback was blocked to avoid playing the wrong cut. Update and restart LingerX local service, then try again.",
    fallbackDaemonUpdateTitle: "Update local service to watch {version}",
    fallbackDaemonUpdateDescription:
      "This release film is live, but your running local service still carries an older catalog. Update and restart LingerX local service to stream and cache it through the local gateway.",
    fallbackUnavailableTitle: "{version} release film is currently unavailable",
    fallbackUnavailableDescription:
      "The local media gateway reported this release film as unavailable (HTTP 404). Update your local service if you recently upgraded Web, or check again later.",
    fallbackUnconfiguredTitle: "Release film metadata preview",
    fallbackUnconfiguredDescription:
      "The public Cloudflare R2 media host is not configured for this environment yet. Set LINGERX_ATLAS_VIDEO_BASE_URL or publish the R2 bucket to stream on demand.",
    fallbackErrorTitle: "Couldn't load {version} release film",
    fallbackErrorDescription:
      "The media transfer was interrupted or could not be verified. Check your connection or try again.",
    fallbackIntegrityError:
      "SHA-256 verification failed for the downloaded file. Nothing was cached.",
    fallbackKeyHighlightsLabel: "Release highlights",
    fallbackSummaryExpand: "Show full summary",
    fallbackSummaryCollapse: "Show less",

    // 18 Version Metadata Sets (Title / Visual Motif / Summary)
    release_v0_1_0_title: "Birth of the Fork · Local Roots",
    release_v0_1_0_motif: "Embossed Dossier & Cross-Screen Seal",
    release_v0_1_0_summary:
      "363 fork-only commits establishing isolated ~/.lingerx storage, unified 4-platform signed builds, 5-tab native Mobile Companion over TLS 1.3 + SPKI pinning, and the first TLA+ formal model.",

    release_v0_2_0_title: "Precision Rack · Terminals & Concurrency",
    release_v0_2_0_motif: "Braun Oscilloscope Bench",
    release_v0_2_0_summary:
      "42 PRs wiring full-stack herdr-core binary PTY terminals, Magpie Cockpit telemetry, bidirectional LiveKit voice, 4 TLA+-proven concurrency fixes, and slimmer initial bundles.",

    release_v0_3_0_title: "Local Silicon · Ten On-Device Labs",
    release_v0_3_0_motif: "Amber Optical Darkroom",
    release_v0_3_0_summary:
      "65 PRs refracting local compute into 10 on-device AI lab capabilities: Reversible Privacy Airlock, Silicon Benchmark, Debate Arena, LoRA Forge, Screen Recall, and offline voice workflows.",

    release_v0_4_0_title: "374 PRs Folded into One Single-Sheet Zine",
    release_v0_4_0_motif: "Daylight Origami Folio",
    release_v0_4_0_summary:
      "618 fork commits delivering Tailscale Hub-and-Spoke multi-device mesh, Android Hybrid v2 Compose rewrite, customizable rail, 24 GB oMLX memory arbitration, and self-evolution ratchets.",

    release_v0_5_0_title: "Precision Telemetry & Tear-Off Briefings",
    release_v0_5_0_motif: "Glacier Precision & Tear-Off Pass",
    release_v0_5_0_summary:
      "86 PRs introducing Network Activity transparency, worktree diff governance, token-savings waterfall ledger, Graphite craft theme, and tear-off commute briefings.",

    release_v0_6_0_title: "155× Lighter · Zero-Downtime Evolution",
    release_v0_6_0_motif: "The Porcelain Scale Dive",
    release_v0_6_0_summary:
      "103 PRs delivering Pure Local Air-Gapped Mode, 2+1 hot-update harnesses, Simple & Expert modes, Companion E2EE sync, Zero-Copy Knowledge Vaults, and Evolution Atlas.",

    release_v0_7_0_title: "Point & Lock · Unbroken Continuity",
    release_v0_7_0_motif: "The Optical Reticle & Unbroken Thread",
    release_v0_7_0_summary:
      "88 PRs adding global Point & Chat screen pointer, L2 restart-resume across updates, Another Me Crew life wheel, deterministic watch-pr automations, and local voice cloning.",

    release_v0_8_0_title: "Converged Events & 40 Zero-Debt Guards",
    release_v0_8_0_motif: "The Converging Sluice & 40-Tooth Ratchet",
    release_v0_8_0_summary:
      "73 PRs unifying full-type Automations & --on listeners, cross-PGID process lineage safety, calm confirmation receipts, full Agent CLI parity, and 40 security & architecture guards.",

    release_v0_9_0_title: "Open Kitchen & Zero-Plaintext Local Trust",
    release_v0_9_0_motif: "The Glass Pass & One-Way Louver",
    release_v0_9_0_summary:
      "56 PRs launching Open Kitchen live browser takeover, Teach-a-Task (/teach), Fill-Not-Reveal Credential Vault with SHA-256 hash locks, Telegram Wave 1A, WebGL split terminals, and Plan A slim releases.",

    release_v0_10_0_title: "Resource Manager, Native Wrapped & Discord",
    release_v0_10_0_summary:
      "Ships Phase 2 Resource Manager, native 5-act Wrapped, async Crew diagnosis, and Discord personal IM channel.",

    release_v0_11_0_title:
      "Native Swift iOS Parity, Feishu & Slack Channels & Atlas Theater",
    release_v0_11_0_motif: "The Cobalt Gate & Pocket Relay",
    release_v0_11_0_summary:
      "Completes native Swift iOS Waves 4–9 and Android on-device LLM chat, adds pure-outbound Feishu / Lark and Slack channels, Group threads, steer-first chat, element-snapping Point & Chat, Evolution Atlas release theater, and 10-file single-package releases.",

    release_v0_12_0_title:
      "Local Multimodal Hub, Honest Telemetry, Visible Folders & Unified Gateway",
    release_v0_12_0_motif: "The Continuous Signal Tape & Archival Folio",
    release_v0_12_0_summary:
      "Connects local voice and images into traceable desktop outputs: Local Models Hub with Kokoro v1.1, Qwen3-TTS, FunASR Nano, Qwen3-ASR, ONNX embeddings/reranker, PP-OCRv6, and dual-lane background queues; in-place Live Center popovers with voice dictation and pin/box annotation; per-reply inference telemetry and one-click code downloads; all 9 IM channels in the Another Me side-chat tree; visible ~/LingerX/Assistants/ folders and unified Storage & Files; and low-memory Gateway Mode with native DeepSeek Harness.",

    release_v0_13_0_title:
      "Multimodal Models Tuning, DeepSeek Extensions, 3s Human Yield & Inline Markdown",
    release_v0_13_0_motif: "The Yielding Halo: Shared-Desk Choreography",
    release_v0_13_0_summary:
      "Pairs local multimodal power with calm human control: custom models, Silero VAD, hardware-fit filters, inline quantization, redacted engine logs, and gateway timings; isolated DeepSeek Extensions with streaming bridge and read-only Look Around; 3-second human yield in Computer Use; WYSIWYG Markdown editing; local-first read aloud; and one-click continue.",

    release_v0_14_0_title:
      "Dual-Mode Hot-Switch, Pre-Load Model Guardrails, Image Gallery, Watch PiP & One-Line Install",
    release_v0_14_0_motif: "The Fluted Shutter: Calm Surface, Deep Workbench",
    release_v0_14_0_summary:
      "371 commits unifying calm daily clarity with deep engineering power: zero-restart Everyday and Engineering dual-mode hot-switching, in-memory ephemeral chat, focus writing, single-block quotes, and a cross-conversation image gallery with annotate-and-follow-up; pre-load local model presets with oMLX memory and KV cache caps, honest >10s reading progress, and lightweight desktop Soul Growth that never alters hard rules; floating Watch PiP with automatic privacy frost on login and CAPTCHA pages, upgraded herdr-core streaming terminal with subagent drawer and shadow checkpoints, zero-credential Shared CLI tools, and one-line desktop installers.",

    release_v0_15_0_title:
      "Poster 19:30 vs. Notes 19:00 · Box OCR, Transcript Check & Live Studio 3D Ticketing",
    release_v0_15_0_motif: "What Time Is the Show?",
    release_v0_15_0_summary:
      "The poster says 19:30, while the meeting notes say 19:00. Follow each step across v0.15.0: box-select the poster for text recognition, review the meeting transcript, and step from the Live Studio collaboration canvas into the 3D ticketing team. All clips are isolated v0.15.0 UI captures; personas and saved states are demo data, and selected regions are recognized by on-device Vision.",

    release_v0_16_0_title:
      "Artifact Diff & Local Export, Blocked Apps Blacklist, Project Context Zones, Calm Composer & Local Silicon",
    release_v0_16_0_motif:
      "The Caliper Datum: Precision Boundaries, Local First",
    release_v0_16_0_summary:
      "49 commits sharpening everyday creative control, privacy boundaries, and on-device fluency: text, Markdown, and HTML artifacts gain Unified and Side-by-side before/after diff, lossless append-only restore, and local multi-format export without cloud conversion (.md, .docx, .pdf, .png); the idle chat composer declutters to 3 core controls while collapsed activity groups show one-line human summaries, paired with default 90% live quota guard for online Antigravity accounts and 24-hour approval-pause timeout exemption for scheduled automations; Computer Use adds a cross-platform Blocked Apps privacy blacklist (up to 200 apps, titleless running-app picker, instant frame purge, and fail-closed pause) alongside Live Studio Project Context Zones (drag in to mount read-only Wiki refs, drag out to revoke to zero bytes); Android introduces the Qualcomm Snapdragon Hexagon HTP pack with safe-mode one-tap reprobe, proximity earpiece, flip-to-mute, and lock-screen hidden captions; Apple Silicon Mac adds live oMLX prefill progress with surgical single-request abort without unloading the model; and CLI ships teamhub brief today, room catchup, offline skills preflight, MCP linger://brief/today, and 19.15 kB Brotli Room Chat savings.",

    release_v0_17_0_title:
      "24 GB-Tuned Memory Arbiter & oMLX Wave 2, Local Plugins, Point & Chat Recapture, Mobile Today's Brief & Cross-Device Continuity",
    release_v0_17_0_motif:
      "The Capacity Manifold: Bounded Memory, Cooperative Compute",
    release_v0_17_0_summary:
      "495 commits uniting bounded local compute, local extensibility, and cross-device continuity: in Settings › Models, the Self-hosted tab probes an entered server URL to identify the service and models and connect directly, while the Local model tab adds read-only local model directory reuse without copying weights and user-confirmed text-only fallback when vision loading is constrained; Apple silicon macOS upgrades the managed oMLX runtime with model-family sampling presets, thinking-depth controls, smooth >64K compaction, smart selection, cache probe and maintenance, speculative decoding guardrails, retryable Metal OOM diagnostics with recovery guidance, live streaming benchmarks, per-request LoRA, model aliases, multimodal embeddings, and per-model idle TTL caps; centralized unified-memory arbitration tuned for 24 GB Macs (15.5 GiB default multimodal safety cap) coordinates chat, voice, and multimodal workloads with <100ms task-tier failover, verified LAN ComputeMesh peer offload when busy, and fail-closed loopback fallback for Privacy Airlock; Desktop introduces owner-confirmed local .zip plugins (Agent Runtime, owner-initiated OAuth MCP connectors, CLI Skill, and private channels with credentials stored locally and used only to connect authorized target services) plus MCP tool-manifest baseline digest verification (risk-checked on first enable and fail-closed for owner approval when drifting from an established baseline); Point & Chat adds one-click region re-capture with in-memory Before/After comparison while Quick Panel gains follow-cursor, focused-display, and fixed-display placement with smooth disconnect fallback and uninterrupted drafts; Usage Insights adds prompt cache countdowns, a 53-week activity heatmap, and an optional sidebar quota indicator alongside full Library and Meetings CLI parity, filename vs. content local search, and scheduled automation preflight checks; Android and iOS ship Personal Pulse Today's Brief with interactive curation and undo for reversible actions, personal glossary, read-only Wiki import, decoupled speech-recognition and summary languages, and token-by-token on-device SSE streaming; Web, Desktop, Android, and iOS gain multi-computer target pinning, offline draft retention, and message withdrawal that scrubs traceable references plus associated drafts, pending items, and caches while preserving unrelated drafts and queued messages; Web defaults Another Me arrival notices to top-right cards and speeds up Live Studio 2D viewports; and TeamHub adds strong-ETag revalidation and resumable HTTP Range downloads for Room attachments. This release also adds 4 TLA+ formal model cross-checks covering the local service and TeamHub.",

    release_v0_18_0_title:
      "81 Music Minis & 2D↔3D Linkage, Software Factory, Global Offline Dictation & 5s Call Countdown, GitHub Plugin Marketplaces, Mobile Resumable Downloads & Intranet Web Access",
    release_v0_18_0_motif:
      "The Revolving Turntable Stage: Tactile 3D, Bounded Reach",
    release_v0_18_0_summary:
      "142 commits spanning tactile 3D collaboration, calmer desktop capture, and bounded cross-device continuity: 3D Agent Tower embeds all 81 Music Minis (searchable by name, number, and Instrument / Beat / Note families, with one-click Office Bots vs. Music Minis switching, multi-desk figurines, shared LRU figure cache, and procedural poses), while 2D Ops Canvas adds 81 Music Mini badges and an on-demand lazy single-WebGL2 3D Turntable inspector with pointer drag, arrow-key rotation, view reset, and bidirectional click-to-focus linkage with 3D Agent Tower, paired with a refreshed cinematic homepage and interactive Room preview; Work Items introduces the Software Factory board view with live operations and an isolated sandbox demo, 24-hour flow chart, crew-queue hover highlighting, batch approvals, and tucked advanced settings that default to following OS reduced-motion and LingerX Power Saving preferences plus background auto-pause; Meeting Workspace completes UI and CLI parity for templates, series defaults, and preferences alongside Wave 2 meeting lifecycle and series APIs; Desktop adds cross-app global offline dictation (off by default, custom shortcut defaulting to CommandOrControl+Alt+Shift+D, hold-to-talk or press-to-toggle modes, floating live preview capsule, password-field and clipboard protection, and one-click fallback copy), automatic OS call detection (off by default, checking sustained microphone occupancy with a 15-second default delay without recording or uploading before consent) that triggers a 5-second recording countdown banner, app exclusions, Do Not Disturb pause, opt-in call-end auto-stop (off by default, 10-second default grace period), and fail-closed local-vs-cloud transcription alerts, plus browsing and installing plugins from official (simplexai-labs/linger-plugins) and custom GitHub marketplaces where verified official packages run without enabling unverified local plugins, install dependencies in Settings with steady progress and browser sign-in while preserving existing grants and settings, and use incremental checks; Android and iOS Mobile App adds resumable Room attachment downloads backed by an integrity-verified SHA-256 local cache (0700 private directory permissions), background progress notifications, pause/resume, instant open, native secure sharing, transparent active execution computer vs. shared TeamHub workspace storage badges so synced attachments stay accessible when a computer is offline, and improved offline cold-restart message cache recovery; Desktop Companion adds opt-in (off by default) Intranet Web Access so your Paired Phone can open private LAN pages (routers, NAS, local dev previews) over an encrypted connection—settings and allowlist (up to 32 entries) are host-computer-only, host/loopback services, public/metadata hosts, and high-risk ports (such as SSH and databases) are always blocked, every connection is recorded in Network Activity, and offline Air-Gap Mode blocks all connections; and deep hardening lands across Web K5 long-reply memory optimization and lossless draft recovery, Apple silicon Metal working-set alignment for 24 GB budgets with sub-100ms MemoryArbiter yield coordination and bounded tuning rollback, Strict Privacy Airlock fail-closed hardening, Computer & Browser Use lightweight UI advisor, milestones, sibling folding, cross-language search, and foreground desktop leases, plus anti-regression ratchets Guards 71–73. Sample roles, Software Factory sandbox metrics, dictation/call examples, demo plugin names, sample attachments, and LAN addresses shown in the film are sanitized illustrative demo values.",
  },
);

export function getReleaseVideoCopy(
  version: string,
  t: (message: Message<string>) => string,
) {
  const keyPrefix = `release_${version.replaceAll(".", "_")}`;
  const table = evolutionReleaseVideoMessages as Readonly<
    Record<string, Message<string> | undefined>
  >;
  function text(field: "title" | "motif" | "summary") {
    const message = table[`${keyPrefix}_${field}`];
    return message ? t(message).trim() : "";
  }

  // A film can ship without a named visual motif. Only availability determines status.
  const motif = text("motif");
  const title = text("title");
  return {
    heading:
      motif || title || t(evolutionReleaseVideoMessages.inspectorCardEyebrow),
    subtitle: motif ? title : "",
    title,
    summary: text("summary"),
  };
}
