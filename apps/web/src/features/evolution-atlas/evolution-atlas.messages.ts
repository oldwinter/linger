import { defineMessages, type Message } from "@/i18n/messages";

export const evolutionAtlasMessages = defineMessages("evolutionAtlas", {
  pageTitle: "Evolution Atlas",
  pageSubtitle: "From fork genesis to local-first autonomy",
  backButton: "Back",
  searchPlaceholder: "Filter milestones, versions, or PRs…",
  searchAriaLabel: "Filter evolution milestones",
  clearSearch: "Clear search",
  clearFilters: "Reset",
  filterAllLineages: "All lineages",
  filterRecentDelta: "Recent pulse",
  filterHorizon: "Horizon",
  inspectorToggle: "Inspector",
  inspectorShowLabel: "Show specimen inspector",
  inspectorHideLabel: "Hide specimen inspector",
  inspectorPinLabel: "Pin inspector open across visits",
  inspectorUnpinLabel: "Unpin inspector (default collapsed)",
  inspectorPinnedBadge: "Pinned",
  keyboardLegend:
    "Arrows navigate · 1-6 lineage · I inspector · Enter try · / search",
  awakenedProgress: "{awakened} / {total} awakened",
  awakenedShort: "{awakened}/{total}",
  emptyFilterTitle: "No milestones match this filter",
  emptyFilterDescription:
    "Clear your search or lineage selection to view the full evolutionary map.",

  // Genesis Telemetry Strip
  genesisOriginLabel: "Fork genesis",
  genesisUpstreamLabel: "Upstream baseline",
  genesisUpstreamSyncs: "{count} upstream syncs",
  genesisStatDays: "{count}d",
  genesisStatDaysLabel: "Evolution span",
  genesisStatCommits: "{count}",
  genesisStatCommitsLabel: "Fork commits",
  genesisStatReleases: "{count}",
  genesisStatReleasesLabel: "Releases",
  genesisStatSyncs: "{count}",
  genesisStatSyncsLabel: "Upstream syncs",
  genesisNowLabel: "NOW",
  genesisHorizonLabel: "Horizon",
  genesisTickJumpLabel: "Jump to {label} ({epoch})",
  genesisHorizonJumpLabel: "Jump to Evolution Horizon",

  // Status & Tier Badges
  statusReleased: "Released",
  statusOnMain: "On main",
  statusHorizon: "Open PR · Upcoming",
  tierCore: "Core",
  tierExpert: "Expert",
  tierLabs: "Labs",
  tierDesktop: "Desktop",
  prominenceAnchor: "Inflection point",
  recentDeltaBadge: "New in {version}",
  horizonDisclaimer:
    "Previewing open pull requests not yet merged to main. Boundaries stay dashed until landed.",
  horizonVersionSpan: "Open PRs",
  horizonDateSpan: "Upcoming",
  shortcutHintDynamicIsland: "Menu Bar · Dynamic Island HUD",
  shortcutHintQuickPanel: "Global Hotkey · Quick Panel & HUD",
  shortcutHintPointChat: "Global Hotkey · Point & Chat",

  // Inspector
  inspectorEmpty: "Select any node on the map to inspect its evolution.",
  inspectorBeforeLabel: "Before · Upstream or prior state",
  inspectorAfterLabel: "After · LingerX evolution",
  inspectorLineageChain: "Evolutionary lineage",
  inspectorAncestors: "Evolved from",
  inspectorDescendants: "Led to",
  inspectorProvenance: "Verified provenance",
  inspectorPlatforms: "Platforms",
  platformWeb: "Web",
  platformDesktop: "Desktop",
  platformAndroid: "Android",
  platformIos: "iOS",
  awakenedAuto: "Awakened through your activity",
  awakenedManual: "Marked explored",
  awakenedLabs: "Active in Labs",
  awakenedUnexplored: "Not yet explored",
  markExplored: "Mark explored",
  unmarkExplored: "Mark unexplored",
  closeInspector: "Close specimen details",

  // Action CTAs
  actionOpenFeature: "Try it now",
  actionOpenTerminal: "Open terminal workspace",
  actionOpenActionCenter: "Open Live Center",
  actionOpenCommandPalette: "Open Command Palette",
  actionOpenKnowledgeVaults: "Open Knowledge Vaults",
  actionOpenModelCheckup: "Open Model Checkup",
  actionOpenComputers: "Open Computers & Permissions",
  actionOpenMyRules: "Open Crew & My Rules",
  actionOpenGeneralSettings: "Open Interface Settings",
  actionOpenPrivacyRouter: "Open Privacy Airlock",
  actionOpenRooms: "Open Chat Rooms",
  actionOpenMyHelpers: "Open My Helpers",
  actionCreateHelper: "Create a Helper",
  actionExpertHelpersNote:
    "My Helpers is the primary workspace in Simple mode. In Expert mode, create a Helper directly here or switch modes in Settings › General.",
  actionEnableAndTryLab: "Enable in Labs & try",
  actionOpenLabsInSimple: "Manage in Labs settings",
  actionSimpleLabNote:
    "Experimental features stay hidden in Simple mode. Open Labs settings or switch to Expert preview to try it.",
  actionDesktopOpenSettings: "Configure shortcut",
  actionDesktopOnlyWebNote:
    "Desktop exclusive ({shortcut}). Open LingerX Desktop to trigger it directly.",
  actionViewPrOnGitHub: "Inspect PR #{number} on GitHub",
  actionOpenReferencePr: "View implementation PR #{number}",
  actionHorizonNote:
    "This capability is currently under review and has not landed on main yet.",

  // Epochs
  epochGenesisTitle: "Genesis & Sovereignty",
  epochGenesisSubtitle:
    "Breaking free from a passive assistant: proactive mandates, independent identity, formal proofs, and built-in terminals.",
  epochSiliconTitle: "Local Silicon & Mobilization",
  epochSiliconSubtitle:
    "Co-designing for 24 GB consumer hardware, specialist Agent rosters, zero-secret connectors, and self-evolution ratchets.",
  epochAirlockTitle: "Airlock, Mesh & Living Knowledge",
  epochAirlockSubtitle:
    "Privacy Airlock boundaries, multi-computer Tailscale Mesh, native Android Hybrid v2, and Obsidian-synced living wikis.",
  epochCraftTitle: "Clarity, Governance & Craft",
  epochCraftSubtitle:
    "Air-Gapped mode, Companion E2EE, Point & Chat, L2 restart-resume, Another Me Crew, full-type Automations & --on listeners, decision receipts, and Phase 1 memory governance.",
  epochHorizonTitle: "Evolution Horizon",
  epochHorizonSubtitle:
    "Open pull requests exploring async Crew diagnosis and Phase 2 process resource management.",

  // Lineages
  lineageSovereigntyTitle: "Sovereignty",
  lineageSovereigntyTagline: "Silicon, privacy airlock, and traffic clarity",
  lineageCraftTitle: "Desktop Craft",
  lineageCraftTagline: "Symbiosis, Graphite theme, and zero-downtime shell",
  lineageOrchestrationTitle: "Orchestration",
  lineageOrchestrationTagline: "Rules, inbox, work items, skills, and helpers",
  lineageWorkbenchTitle: "Workbench",
  lineageWorkbenchTagline: "Resumable terminals, worktrees, and CLI parity",
  lineageKnowledgeTitle: "Knowledge",
  lineageKnowledgeTagline: "Wiki diffing, Personal Pulse, and token thrift",
  lineageHorizonTitle: "Cross-Device",
  lineageHorizonTagline: "Android v2, Labs portal, and self-evolution loops",

  // =========================================================================
  // 34 VERIFIED EVOLUTION NODES (Title / Summary / Before / After)
  // =========================================================================
  node_herdr_my_rules_title: "Herdr Bridge & My Rules",
  node_herdr_my_rules_summary:
    "The first LingerX-exclusive commit: gave Another Me structured proactive mandates and a guarded terminal bridge.",
  node_herdr_my_rules_before:
    "Proactive wake decisions lived as opaque prompts without user-editable rules or terminal guardrails.",
  node_herdr_my_rules_after:
    "First-class My Rules mandates and a guarded Herdr bridge let Another Me act within explicit boundaries.",

  node_lingerx_rebrand_title: "LingerX Identity & Isolation",
  node_lingerx_rebrand_summary:
    "Established LingerX as a fully isolated side-by-side client with its own bundle ID, deep-link scheme, and signed release pipeline.",
  node_lingerx_rebrand_before:
    "Running a fork risked colliding with upstream install paths, data directories, and updater keys.",
  node_lingerx_rebrand_after:
    "Dedicated LingerX.app, lingerx:// deep links, ~/.lingerx storage, and Ed25519-signed releases coexist cleanly.",

  node_mobile_companion_genesis_title: "Mobile Companion & LAN Gateway",
  node_mobile_companion_genesis_summary:
    "Built the Desktop LAN Companion Gateway and first mobile client with bidirectional LiveKit WebRTC voice.",
  node_mobile_companion_genesis_before:
    "Your personal Agent remained tethered exclusively to a desktop browser window.",
  node_mobile_companion_genesis_after:
    "Desktop pairs directly with phones over an encrypted gateway, unlocking mobile chat and live voice.",

  node_formal_tla_foundation_title: "TLA+ Formal Verification",
  node_formal_tla_foundation_summary:
    "Modeled document durability and cross-process Runner lifecycles in TLA+, catching four real concurrency bugs.",
  node_formal_tla_foundation_before:
    "Distributed races across reconnects and body flushes surfaced only as rare production glitches.",
  node_formal_tla_foundation_after:
    "Machine-checked TLA+ state spaces enforce invariants before concurrency changes ever merge.",

  node_magpie_cockpit_title: "Magpie Cockpit Monitor",
  node_magpie_cockpit_summary:
    "Added a real-time hardware and local LLM inference telemetry cockpit inside System Monitor.",
  node_magpie_cockpit_before:
    "Local memory pressure, GPU utilization, and inference throughput stayed invisible behind background processes.",
  node_magpie_cockpit_after:
    "Live hardware gauges and inference readouts make local compute performance immediately legible.",

  node_town_dark_cmdk_title: "Town Dark & Command Palette",
  node_town_dark_cmdk_summary:
    "Delivered four-phase UI polish, first Town Dark theme, mid-run Live Steer, and Cmd+K instant navigation.",
  node_town_dark_cmdk_before:
    "Navigation relied on mouse clicks across nested views with light-only surfaces and no mid-run steering.",
  node_town_dark_cmdk_after:
    "Keyboard-first Cmd+K search, calm dark surfaces, and Live Steer give rapid command over every Room.",

  node_herdr_terminal_workbench_title: "Herdr-Core Terminal Workbench",
  node_herdr_terminal_workbench_summary:
    "Integrated a lazy-loaded xterm.js binary PTY terminal drawer across Web, Desktop socket bridge, and Mobile.",
  node_herdr_terminal_workbench_before:
    "Checking an Agent's blocked CLI command meant hunting through external OS terminal windows.",
  node_herdr_terminal_workbench_after:
    "Attach directly to live Agent PTY sessions inside LingerX with structured block alerts routed to Another Me.",

  node_mcp_byor_pool_title: "Zero-Secret MCP & Quota Pool",
  node_mcp_byor_pool_summary:
    "Introduced a zero-secret MCP proxy, BYOR ACP runtimes, and multi-subscription account pooling with auto-resume.",
  node_mcp_byor_pool_before:
    "Hitting a single subscription rate limit stalled tasks, while MCP credentials sat exposed to tool processes.",
  node_mcp_byor_pool_after:
    "Secrets stay behind the proxy while pooled accounts rotate and automatically resume tasks after cooldown.",

  node_omlx_silicon_24gb_title: "24 GB Silicon Co-Design & oMLX",
  node_omlx_silicon_24gb_summary:
    "Added a pluggable oMLX backend, Pi harness co-optimization, and a unified 24 GB multimodal memory arbiter.",
  node_omlx_silicon_24gb_before:
    "Running local LLMs alongside voice and image models on consumer Macs frequently triggered OOM crashes.",
  node_omlx_silicon_24gb_after:
    "A unified MemoryArbiter budgets LLM weights, KV cache, TTS, and local media smoothly inside 24 GB unified memory.",

  node_hud_island_handoff_title: "Dynamic Island HUD & Pocket Handoff",
  node_hud_island_handoff_summary:
    "Brought a 5-state desktop Dynamic Island HUD and lock-screen Pocket Handoff straight to your phone.",
  node_hud_island_handoff_before:
    "Walking away from your desk broke awareness of long-running Agent work and pending approvals.",
  node_hud_island_handoff_after:
    "An ambient desktop pill tracks live runs and hands status straight to mobile Live Activities on screen lock.",

  node_needs_you_inbox_title: "Needs You & Waiting Inbox",
  node_needs_you_inbox_summary:
    "Unified approvals, blocked runs, and delegated waiting items into one calm orchestration Action Center.",
  node_needs_you_inbox_before:
    "Human-in-the-loop approvals were scattered across individual Room timelines and easily missed.",
  node_needs_you_inbox_after:
    "Press Cmd+. anywhere to clear every pending decision and monitor active background work in one pass.",

  node_specialist_mobilization_title:
    "Specialist Mobilization & Agent Packages",
  node_specialist_mobilization_summary:
    "Enabled general Agents to coordinate Rooms, live team.md topology, and secret-stripped .linger-agent.zip packages.",
  node_specialist_mobilization_before:
    "Custom Agents were isolated single-Room setups that could not be safely shared or orchestrated as a roster.",
  node_specialist_mobilization_after:
    "Export clean portable Agent packages, preview them in a 3-turn sandbox, and coordinate multi-Agent handoffs.",

  node_worktree_diff_webhooks_title: "Worktree Diff & Inbound Webhooks",
  node_worktree_diff_webhooks_summary:
    "Added isolated git worktree workers with a diff step-in workbench plus GitHub and Linear inbound webhooks.",
  node_worktree_diff_webhooks_before:
    "Code Agents edited the main checkout directly and required manual polling for external repo events.",
  node_worktree_diff_webhooks_after:
    "Tasks execute in clean git worktrees with inline diff review, triggered automatically by inbound webhooks.",

  node_living_wiki_diff_title: "Living Wiki & Evolution Diff",
  node_living_wiki_diff_summary:
    "Upgraded personal Wiki with human fact annotations, hybrid semantic search, and an evolution diff timeline.",
  node_living_wiki_diff_before:
    "Nightly memory updates overwrote Wiki pages without transparent history or human fact locks.",
  node_living_wiki_diff_after:
    "Inspect every nightly revision side by side, lock human-verified facts, and search across semantic links.",

  node_live_studio_bot_fm_title: "Live Studio & Bot FM Briefings",
  node_live_studio_bot_fm_summary:
    "Created a 7-state micro-office with 10-second overnight timelapse export and local TTS Bot FM commute briefings.",
  node_live_studio_bot_fm_before:
    "Overnight multi-Agent activity could only be pieced together by reading long chronological logs.",
  node_live_studio_bot_fm_after:
    "Watch an overnight timelapse in Live Studio or listen to a barge-in local audio briefing via Bot FM.",

  node_self_evolution_ratchet_title: "Self-Evolution Ratchet & Watchdog",
  node_self_evolution_ratchet_summary:
    "Built LingerX's 4-pillar fitness scorecard, Keep/Revert ratchet, structured intake bus, and Quota Watchdog.",
  node_self_evolution_ratchet_before:
    "Autonomous self-improvement risked silent regressions, Goodharting metrics, and stalled overnight runs.",
  node_self_evolution_ratchet_after:
    "Locked evaluators, hard-invariant vetoes, and transactional quota recovery keep continuous evolution safe.",

  node_privacy_airlock_magpie_title: "Privacy Airlock & Magpie Gateway",
  node_privacy_airlock_magpie_summary:
    "Added dual PII classifiers, Mode A smart hybrid cloud escalation, savings ledger, and local /jury verdicts.",
  node_privacy_airlock_magpie_before:
    "Choosing between total local privacy and cloud frontier intelligence was an all-or-nothing toggle.",
  node_privacy_airlock_magpie_after:
    "Sensitive prompts stay local or get inspected through Privacy Airlock while tracking real cloud dollars saved.",

  node_tailscale_mesh_antigravity_title: "Tailscale Mesh & Antigravity Vault",
  node_tailscale_mesh_antigravity_summary:
    "Enabled Hub-and-Spoke multi-computer Tailscale networking alongside native Antigravity account vault switching.",
  node_tailscale_mesh_antigravity_before:
    "Multiple machines acted as disconnected silos and switching Antigravity accounts meant manual re-auth.",
  node_tailscale_mesh_antigravity_after:
    "Link Mac, Linux, and Windows hosts into one mesh and switch bucketed Antigravity accounts in one click.",

  node_seamless_updates_about_title: "Zero-Downtime Updates & Settings › About",
  node_seamless_updates_about_summary:
    "Decoupled the daemon over Unix sockets for idle auto-installs, Stable/Daily/Latest channels, and 1-click rollback.",
  node_seamless_updates_about_before:
    "Desktop updates abruptly killed running Agent tasks with no channel choice or built-in rollback path.",
  node_seamless_updates_about_after:
    "Updates wait for natural idle, auto-resume interrupted work, and offer verified 1-click Time Machine rollback.",

  node_custom_rail_town_polish_title: "Customizable Rail & Town Unification",
  node_custom_rail_town_polish_summary:
    "Made the left navigation rail draggable and customizable, unifying secondary sidebars across a 4-wave UX overhaul.",
  node_custom_rail_town_polish_before:
    "Fixed rail slots crowded secondary surfaces and inconsistent spacing diluted visual calm.",
  node_custom_rail_town_polish_after:
    "Reorder or tuck rail destinations freely inside a cohesive Town layout system.",

  node_side_chat_btw_title: "Concurrent Side Chat & /btw Cabin",
  node_side_chat_btw_summary:
    "Added parallel Side Chats inside Direct Rooms plus stealth /btw side inquiries without interrupting main runs.",
  node_side_chat_btw_before:
    "Asking a quick follow-up while an Agent was busy queued behind the active task or polluted its thread.",
  node_side_chat_btw_after:
    "Spin up clean parallel side threads or fire a quiet /btw query while the main work continues uninterrupted.",

  node_cli_parity_tierc_title: "CLI Parity & Tier C Decision Cards",
  node_cli_parity_tierc_summary:
    "Shipped offline CLI capability discovery, privacy/model CLI parity, and 3-layer isolated Tier C confirmation cards.",
  node_cli_parity_tierc_before:
    "High-risk CLI actions lacked standardized 2-step arming and parity between Web and headless automation.",
  node_cli_parity_tierc_after:
    "Agents and operators share one typed CLI surface with 10-minute expiring 2-step confirmations for sensitive commands.",

  node_wiki_obsidian_garden_title: "Obsidian Sync & Public Garden",
  node_wiki_obsidian_garden_summary:
    "Delivered bidirectional Git/Obsidian Wiki sync, sanitized Public Garden bundles, and nightly heterogeneous Wiki lint.",
  node_wiki_obsidian_garden_before:
    "Knowledge gathered by Another Me was locked inside TeamHub without external vault sync or safe publishing.",
  node_wiki_obsidian_garden_after:
    "Mirror your living Wiki straight into Obsidian, publish allowlisted snapshots, and audit provenance chips inline.",

  node_personal_pulse_workspace_title:
    "Personal Pulse (Moments · Ideas · Goals)",
  node_personal_pulse_workspace_summary:
    "Launched a local-first workspace for daily Moments, Sparks/Ideas, and Goals bidirectionally linked to Tasks.",
  node_personal_pulse_workspace_before:
    "Fleeting sparks and longer-term personal goals had no structured home beside operational Room chats.",
  node_personal_pulse_workspace_after:
    "Capture sparks effortlessly, review distilled Moments, and track Goals wired directly into executable Work Items.",

  node_android_hybrid_v2_title: "Android Hybrid v2 (Jetpack Compose)",
  node_android_hybrid_v2_summary:
    "Rewrote the Android client on shared Go corebridge + native Jetpack Compose with Town Paper design and foldable support.",
  node_android_hybrid_v2_before:
    "The early prototype UI lagged behind Desktop visuals and lacked native gesture ergonomics or foldable adaptation.",
  node_android_hybrid_v2_after:
    "Full Town Paper × Tactile Android polish with 81 music avatars, offline CameraX QR pairing, and Markdown editing.",

  node_harness2_rsi_title: "Harness2 Dual-Recursion RSI",
  node_harness2_rsi_summary:
    "Added redacted trajectory export across TeamHub and runtimes with automated failure clustering and dual-level RSI.",
  node_harness2_rsi_before:
    "Diagnosing recurring Agent failure patterns across harnesses required manual log archeology.",
  node_harness2_rsi_after:
    "Redacted execution traces feed a systematic Propose-Probe-Compose loop backed by a domain experience library.",

  node_network_activity_telemetry_title: "Network Activity & Full Telemetry",
  node_network_activity_telemetry_summary:
    "Exposed live 5-class outbound traffic inspection, built-in search confirmation, usage buckets, and run latency waterfalls.",
  node_network_activity_telemetry_before:
    "Users could not inspect exact outbound network bytes per turn or diagnose slow runs across local and cloud hops.",
  node_network_activity_telemetry_after:
    "Watch live bidirectional traffic pulses with 60-second freeze snapshots, context occupancy meters, and 5-minute sparklines.",

  node_raycast_quick_panel_graphite_title: "Graphite Craft, Quick Panel & Tray",
  node_raycast_quick_panel_graphite_summary:
    "Refined dark mode into matte graphite + coral accents, redesigned Quick Panel, Dynamic Island Activity Hub, and macOS tray.",
  node_raycast_quick_panel_graphite_before:
    "Floating desktop utilities felt visually distinct from the main app and dark mode lacked crisp surface hierarchy.",
  node_raycast_quick_panel_graphite_after:
    "Quick Panel, Dynamic Island HUD, and menu bar tray share one Raycast-grade Graphite & coral precision craft.",

  node_simple_expert_modes_title: "Simple & Expert Modes",
  node_simple_expert_modes_summary:
    "Introduced calm Simple chat mode with in-place Expert workspace preview across Web, Desktop, and Android.",
  node_simple_expert_modes_before:
    "Every newcomer faced the full multi-panel engineering cockpit on day one.",
  node_simple_expert_modes_after:
    "Start in a distraction-free chat surface and step into Expert mode smoothly as your workflow grows.",

  node_shell_survive_harnesses_title:
    "Update-Surviving Harnesses & Slim Builds",
  node_shell_survive_harnesses_summary:
    "Kept active Agent harnesses alive across Desktop Shell upgrades, shrunk Android APK by 53.9%, and added a signed web installer.",
  node_shell_survive_harnesses_before:
    "Shell updates interrupted live coding sessions and full offline installers carried heavy unused toolchains.",
  node_shell_survive_harnesses_after:
    "Active codex/agy/pi/claude harnesses keep running seamlessly across upgrades while builds ship leaner and faster.",

  node_orca_work_items_title: "Orca Task Sidebar & Work Governance",
  node_orca_work_items_summary:
    "Added Orca-style Agent task sidebars, parent-child Work Items, deliverable close guards, 72h watchdog, and task worktrees.",
  node_orca_work_items_before:
    "Complex multi-step initiatives lacked hierarchy, close verification, or automatic stall escalation.",
  node_orca_work_items_after:
    "Structured deliverables, 72-hour waiting watchdogs, and isolated per-task worktrees close the execution loop.",

  node_skills_hub_routines_title: "Skills Hub, Global Automations & Room Deck",
  node_skills_hub_routines_summary:
    "Launched Skills management hub + /skill composer pills, global Automations panel, Live Center at slot 2, and 3-style Room Deck.",
  node_skills_hub_routines_before:
    "Skills and scheduled Automations were buried inside individual Rooms, and discovery surfaces felt flat.",
  node_skills_hub_routines_after:
    "Manage every Skill and Automation tenant-wide, invoke /skill inline, and browse Rooms with a tactile 3-style Deck.",

  node_resumable_project_terminals_title: "Resumable Terminals & watch-pr",
  node_resumable_project_terminals_summary:
    "Turned project terminals into a persistent resumable workspace paired with a composite watch-pr CI repair state machine.",
  node_resumable_project_terminals_before:
    "Reloading lost terminal workspace state and watching failing PR checks required manual loops.",
  node_resumable_project_terminals_after:
    "Project terminal tabs survive reloads with local receipts while watch-pr automatically converges failing checks.",

  node_token_efficiency_forget_title: "Token Efficiency & Unified Forget",
  node_token_efficiency_forget_summary:
    "Shipped zero-cost fingerprint Look Around, Stage-1 triage, zero-tool memory tidy-up, 14-day anti-resurrection, and Wiki proposals.",
  node_token_efficiency_forget_before:
    "Background sweeps burned cloud tokens on unchanged state and forgotten memories could resurface overnight.",
  node_token_efficiency_forget_after:
    "Zero-token fingerprint skips, unified cross-layer Forget, and multi-Agent Wiki write proposals keep memory sharp and frugal.",

  node_labs_opt_in_portal_title: "Experimental Features (Labs) & Living UI",
  node_labs_opt_in_portal_summary:
    "Consolidated 7 experimental features into cross-platform opt-in Labs toggles after pruning 61K lines of legacy experiments.",
  node_labs_opt_in_portal_before:
    "Bold experiments like Living UI, Tear-off cards, and Instant Replay either cluttered default chrome or had no clean off switch.",
  node_labs_opt_in_portal_after:
    "Opt in deliberately from Settings › Experimental features with instant rollback and zero noise in Simple mode.",

  // v0.6.0 Shipped & Horizon (Open PRs)
  node_horizon_my_helpers_title: "My Helpers Experience (Web & Desktop)",
  node_horizon_my_helpers_summary:
    "Completes the cross-device My Helpers journey (One-off goal, Ongoing help, Ask anytime, Archived) across Web, Desktop, and Android.",
  node_horizon_my_helpers_before:
    "Creating and organizing personal assistants exposed engineering terms like Rooms, Agents, and Automations.",
  node_horizon_my_helpers_after:
    "A calm, human-centered Helpers workspace lets anyone delegate goals without configuring low-level primitives.",

  node_airgap_core_modules_title: "Pure Local Air-Gap & Core Modules",
  node_airgap_core_modules_summary:
    "Adds one-click loopback-only Air-Gapped mode across all four processes, per-module lifecycle switches, and on-prem enterprise policy locks.",
  node_airgap_core_modules_before:
    "Verifying zero off-device traffic required manual proxy rules, and optional modules stayed active even when unused.",
  node_airgap_core_modules_after:
    "Hard-lock outbound traffic to 0 B with live process enforcement pills and toggle core modules cleanly from Settings.",

  node_companion_cloud_e2ee_title: "Companion E2EE Sync & Relay",
  node_companion_cloud_e2ee_summary:
    "Launches zero-knowledge 24-word E2EE sync, Cloud Time Machine snapshots, hosted Public Gardens, and Noise_XK remote relay.",
  node_companion_cloud_e2ee_before:
    "Cross-device sync, remote mobile reachability outside LAN/Tailscale, and hosted gardens had no unified zero-knowledge console.",
  node_companion_cloud_e2ee_after:
    "Manage E2EE vaults, lossless conflict resolution, 3-tier routing, and self-hosted Companion endpoints from one Settings console.",

  node_local_vaults_health_checkup_title: "Zero-Copy Vaults & Model Checkup",
  node_local_vaults_health_checkup_summary:
    "Mounts local Obsidian vaults zero-copy with linger:// deep links and adds an end-to-end local model health checkup with 48h rollback.",
  node_local_vaults_health_checkup_before:
    "Sharing local note vaults required copying files, and diagnosing local inference bottlenecks took manual log tuning.",
  node_local_vaults_health_checkup_after:
    "Mount vaults in place, launch tasks via linger:// CLI links, and run guided 2-phase local model checkups safely.",

  node_world_radio_compact_tabs_title: "World Radio & Compact Tab Strip",
  node_world_radio_compact_tabs_summary:
    "Introduces LingerX World Radio × Bot FM soundscapes alongside a compact right-sidebar capsule tab strip with crisp 16px glyphs.",
  node_world_radio_compact_tabs_before:
    "Right-sidebar tabs crowded narrow windows and background audio lacked an ambient radio companion.",
  node_world_radio_compact_tabs_after:
    "Switch panel views effortlessly with an active capsule + icon strip and tune into ambient World Radio while Agents work.",

  node_horizon_another_me_crew_title: "Another Me Crew & Life Wheel",
  node_horizon_another_me_crew_summary:
    "Shipped the Life Wheel 8-area Crew organizer, reversible division-of-labor advisor, and validation guardrails across Web and TeamHub.",
  node_horizon_another_me_crew_before:
    "Deciding how to split responsibilities across multiple helpers required ad-hoc manual setup.",
  node_horizon_another_me_crew_after:
    "Map personal focus areas on the Life Wheel and let Another Me propose clean, reversible specialist rosters with built-in review.",

  node_horizon_restart_resume_l2_title: "L2 Restart-Resume Recovery Core",
  node_horizon_restart_resume_l2_summary:
    "Completed Phase 2A and 2B durable execution checkpoints, Web/Desktop/Android recovery UX, and tenant recovery settings across restarts.",
  node_horizon_restart_resume_l2_before:
    "Unexpected host reboots or daemon restarts forced multi-step runs to start over from scratch.",
  node_horizon_restart_resume_l2_after:
    "Durable L2 recovery checkpoints resume interrupted tasks deterministically with live recovery pills and configurable policies.",

  node_point_chat_screen_pointer_title:
    "Point & Chat Pointer & 4-Layer Privacy",
  node_point_chat_screen_pointer_summary:
    "Launched cross-app screen pointer with floating composer, Side Chat routing, and 4-layer region privacy redaction on Desktop.",
  node_point_chat_screen_pointer_before:
    "Asking an Agent about text or UI in another desktop app required manual screenshots, cropping, and switching windows.",
  node_point_chat_screen_pointer_after:
    "Point directly at any window with one global hotkey while 4-layer redaction strips sensitive regions before sending.",

  node_agent_inheritance_automation_cli_title:
    "3-Tier Inheritance, Automation Unification & CLI Parity",
  node_agent_inheritance_automation_cli_summary:
    "Added 3-tier runtime inheritance for new Agents, unified Automation terminology across clients, and expanded sidebar/Room/inbox CLI parity.",
  node_agent_inheritance_automation_cli_before:
    "Newly created Agents started without inherited runtime defaults, automation labels diverged across apps, and CLI coverage trailed Web.",
  node_agent_inheritance_automation_cli_after:
    "New Agents inherit parent runtime configuration cleanly while Automation workflows and CLI commands align end to end.",

  node_voice_cloning_memory_hardening_title:
    "Local Voice Cloning, Phase 1 Memory & Deep Security",
  node_voice_cloning_memory_hardening_summary:
    "Closed the end-to-end local voice cloning loop alongside Phase 1 cross-PGID memory governance, adaptive backpressure, and strict Airlock/watermark hardening.",
  node_voice_cloning_memory_hardening_before:
    "Long-running local voice and multi-process workloads risked orphan memory growth and subtle strict-Airlock edge bypasses.",
  node_voice_cloning_memory_hardening_after:
    "Clone voices completely locally while cross-PGID lineage reaping, adaptive backpressure, and hardened Airlock guards protect stability.",

  node_automation_wave2_events_title:
    "Full-Type Automation Hub, --on Listeners & Android Sync",
  node_automation_wave2_events_summary:
    "Shipped Wave 2 full-type Automation forms, run history drawers, persistent --on event listeners with in-flight folding, and Android Automation sync.",
  node_automation_wave2_events_before:
    "Scheduled triggers lacked unified multi-type configuration, persistent event listeners, run inspection drawers, and mobile parity.",
  node_automation_wave2_events_after:
    "Configure scheduled, webhook, and persistent --on event Automations in one hub with live run history across Desktop, Web, and Android.",

  node_decision_receipts_workspace_polish_title:
    "Decision Receipt Bubbles, Calm Chat & Terminal Polish",
  node_decision_receipts_workspace_polish_summary:
    "Turned answered decision prompts into crisp right-aligned receipt bubbles, decluttered the chat composer, and polished terminal workspace ergonomics.",
  node_decision_receipts_workspace_polish_before:
    "Answered decision cards lingered as verbose widgets while extra composer bars and selection overlays crowded active chats.",
  node_decision_receipts_workspace_polish_after:
    "Resolved choices settle into scannable receipt bubbles inside a calmer composer, paired with aligned terminal navigation and flicker-free transitions.",

  node_cross_platform_resilience_v08_title:
    "Keychain-Silent Companion & Hardening Guards 35–40",
  node_cross_platform_resilience_v08_summary:
    "Eliminated macOS Keychain popups on passive Companion checks, hardened Go-null safety across clients, and locked security ratchets Guards 35–40.",
  node_cross_platform_resilience_v08_before:
    "Passive Companion status checks could prompt macOS Keychain, and sparse backend payloads risked client edge crashes.",
  node_cross_platform_resilience_v08_after:
    "Companion checks stay silent, Android and Web handle null slices cleanly, and automated ratchets guard cross-platform security boundaries.",

  node_horizon_ondemand_packs_title:
    "Modular Capability Packs & Voice Split APK",
  node_horizon_ondemand_packs_summary:
    "Splits voice, computer-use, and Windows shell into signed on-demand packs (slim vs offline-full) plus Android Split APK.",
  node_horizon_ondemand_packs_before:
    "Every download bundled every optional media and automation runtime upfront regardless of need.",
  node_horizon_ondemand_packs_after:
    "Start with a lightweight slim install and fetch signed capability packs on demand with full Network Activity audit.",

  node_horizon_agent_migration_title: "Agent Package v2 & Machine Migration",
  node_horizon_agent_migration_summary:
    "Introduces Agent Export/Import v2.0, full-machine migration bundles, and a unified Data & Migration center.",
  node_horizon_agent_migration_before:
    "Moving a richly trained LingerX workspace to a new Mac or PC required stitching together manual backups.",
  node_horizon_agent_migration_after:
    "Export and restore your entire Agent roster, rules, and local state cleanly in one guided migration flow.",

  // v0.9.0 & v0.10.0 Shipped Milestones
  node_horizon_pluggable_im_channels_title:
    "Pluggable Personal IM Channels & Telegram",
  node_horizon_pluggable_im_channels_summary:
    "Shipped a pluggable multi-provider personal IM channel architecture starting with a native Telegram provider (Wave 1A).",
  node_horizon_pluggable_im_channels_before:
    "Reaching your personal Agents from everyday messaging apps required bespoke one-off integrations.",
  node_horizon_pluggable_im_channels_after:
    "Connect Telegram and future personal IM apps through one unified, permission-scoped channel adapter layer.",

  node_personal_suite_plan_a_v09_title:
    "Personal Collaboration Suite, WebGL Terminal & Plan A Releases",
  node_personal_suite_plan_a_v09_summary:
    "Shipped Live Panels, Teach-a-Task, Open Kitchen browser takeover, Local Fill-Not-Reveal Vault, WebGL Terminal, and streamlined Plan A releases.",
  node_personal_suite_plan_a_v09_before:
    "Interactive browser takeover, demonstration-to-skill workflows, and streamlined release packages were fragmented across separate surfaces.",
  node_personal_suite_plan_a_v09_after:
    "Work across persistent Live Panels, live browser viewports, WebGL terminals, and concise Plan A releases with full updater compatibility.",

  node_horizon_crew_async_diagnosis_title:
    "Async Crew Diagnosis & Redesigned Result Cards",
  node_horizon_crew_async_diagnosis_summary:
    "Moves Crew organization diagnosis to an async background flow with a floating status pill and scannable result cards.",
  node_horizon_crew_async_diagnosis_before:
    "Running a full Crew roster diagnosis held the dialog open until analysis finished.",
  node_horizon_crew_async_diagnosis_after:
    "Continue working while diagnosis runs asynchronously, tracked by a live floating pill that opens redesigned action cards.",

  node_native_wrapped_progressive_ui_title:
    "Native 5-Act Wrapped, Progressive UI & Terminal Conversations",
  node_native_wrapped_progressive_ui_summary:
    "Launches Native LingerX Wrapped on real local activity, contextual workspace tool disclosure across modes, and Terminal Conversation view.",
  node_native_wrapped_progressive_ui_before:
    "Reviewing long-term local agent habits lacked a native showcase, and all workspace chrome competed for attention upfront.",
  node_native_wrapped_progressive_ui_after:
    "Explore real local stats with live WebGL wallpapers, reveal tools only when relevant, and follow coding assistants in Conversation view.",

  node_discord_channel_automation_p2_title:
    "Discord Personal IM, Automation P2 & Single-Step Telemetry",
  node_discord_channel_automation_p2_summary:
    "Adds pure-outbound Discord personal IM, Automation P2 triggers with visual RRULE editing and Android parity, and accurate single-step context telemetry.",
  node_discord_channel_automation_p2_before:
    "External event triggers, Discord personal routing, and multi-step tool context meters had workflow gaps and overcounting edge cases.",
  node_discord_channel_automation_p2_after:
    "Coordinate via Discord, author Slack/Linear/OAuth RRULE automations across platforms, and read accurate single-step context window usage.",

  node_horizon_phase2_resource_manager_title:
    "Phase 2 Resource Manager & 4-Tier Attribution",
  node_horizon_phase2_resource_manager_summary:
    "Adds 4-tier process attribution, safe automated reaping, and a dual-view Resource Manager UI across Daemon, Desktop, and Web.",
  node_horizon_phase2_resource_manager_before:
    "Understanding which Agent or subsystem owned background CPU and memory spikes required manual OS activity monitoring.",
  node_horizon_phase2_resource_manager_after:
    "Inspect live 4-tier process ownership and reclaim runaway worker subtrees safely from one Resource Manager view.",

  // v0.11.0 Shipped Milestones
  node_ios_swift_android_local_v011_title:
    "Native Swift iOS Parity & Android On-Device LLM",
  node_ios_swift_android_local_v011_summary:
    "Completes native Swift iOS Waves 4–9 with Dynamic Island, widgets, Siri Shortcuts, live voice, and push notifications, alongside Android offline on-device LLM chat.",
  node_ios_swift_android_local_v011_before:
    "Mobile feature parity was Android-first and Android chat still depended on a connected host or cloud model.",
  node_ios_swift_android_local_v011_after:
    "Native Swift iOS delivers full desktop parity with system extensions while Android runs offline on-device chat smoothly beside the Phone Assistant.",

  node_feishu_slack_im_channels_title:
    "Feishu / Lark & Slack Pure-Outbound IM Channels",
  node_feishu_slack_im_channels_summary:
    "Expands personal IM channels to Feishu / Lark and Slack over zero-public-endpoint outbound connections with single-owner claim and interactive approval cards.",
  node_feishu_slack_im_channels_before:
    "Personal IM workflows were limited to Telegram and Discord, leaving workplace Feishu and Slack teams without native outbound routing.",
  node_feishu_slack_im_channels_after:
    "Connect Feishu / Lark and Slack with zero inbound port exposure, single-owner claiming, and end-to-end interactive approval cards.",

  node_group_threads_steer_calm_ux_title:
    "Group Threads, Steer-First Chat & Release Theater",
  node_group_threads_steer_calm_ux_summary:
    "Launches Group Room threads with @everyone routing, auto-titled side chats, steer-by-default follow-ups, element-snapping Point & Chat, and the Atlas release film theater.",
  node_group_threads_steer_calm_ux_before:
    "Group side discussions cluttered main timelines, follow-ups queued behind active runs, and Evolution Atlas lacked an inline video showcase.",
  node_group_threads_steer_calm_ux_after:
    "Spin off focused group threads, steer runs naturally with Cmd/Ctrl+Enter queueing, snap Point & Chat to UI elements, and watch cached release films in the darkroom theater.",

  node_citations_dream_curation_v011_title:
    "Source Citations, Dream Pruning & Follow-Up Chips",
  node_citations_dream_curation_v011_summary:
    "Unifies inline source provenance citations, structured follow-up chips for detailed replies, daily Dream memory pruning, and transparent Library curation.",
  node_citations_dream_curation_v011_before:
    "Verifying answer sources, acting on next steps, and inspecting background memory curation required piecing together scattered hints.",
  node_citations_dream_curation_v011_after:
    "Inspect inline source provenance popovers, trigger structured next-step chips, and rely on bounded daily Dream curation with flat Library hierarchy.",

  node_cloud_passthrough_concurrency_v011_title:
    "Cloud Passthrough, Concurrency Scale & Single Package",
  node_cloud_passthrough_concurrency_v011_summary:
    "Switches cloud model lanes to zero-queue passthrough, raises task and wake concurrency ceilings, hardens multi-bot restart recovery, and consolidates releases to 10 core files.",
  node_cloud_passthrough_concurrency_v011_before:
    "Cloud calls waited behind local model locks, default concurrency capped busy rooms, and releases split assets across companion pre-releases.",
  node_cloud_passthrough_concurrency_v011_after:
    "Cloud lanes execute immediately while protecting local silicon, concurrency scales cleanly across restarts, and every release ships as one concise 10-file package.",

  // v0.12.0 Shipped Milestones
  node_local_models_voice_gateway_v012_title:
    "Local Models Hub, Voice Engines & Unified Gateway",
  node_local_models_voice_gateway_v012_summary:
    "Adds multi-category local models with hardware acceleration, Kokoro v1.1 / Qwen3-TTS / FunASR Nano / Qwen3-ASR voice engines, and a low-memory Unified Gateway Mode with standalone console and tri-state tray.",
  node_local_models_voice_gateway_v012_before:
    "Local LLMs, speech engines, and external OpenAI/Anthropic callers lived in separate tools, and reclaiming desktop RAM meant stopping loaded models.",
  node_local_models_voice_gateway_v012_after:
    "Manage multi-category local models and full-dimension voice engines in one hub, and drop into low-memory Gateway Mode without reloading active weights.",

  node_storage_files_library_trash_v012_title:
    "Unified Storage & Files, Batch Trash & Audio Edit",
  node_storage_files_library_trash_v012_summary:
    "Launches batch Library management with safe Trash and physical purge, a unified Storage & Files center, transcript-driven meeting audio editing, and local evidence decision drafts.",
  node_storage_files_library_trash_v012_before:
    "Workspace files, model weights, and caches lacked a single cleanup view, non-empty folders required manual pruning, and meeting audio edits happened outside the transcript.",
  node_storage_files_library_trash_v012_after:
    "Audit and safely purge storage from one center with verified receipts, manage Library folders in batches, and edit meeting audio directly from its transcript.",

  node_settings_mcp_orca_resources_v012_title:
    "Flattened Settings, MCP Hub & Orca Resource Tree",
  node_settings_mcp_orca_resources_v012_summary:
    "Reorganizes Settings into flat groups with a dedicated Extensions hub (MCP, Skills, two-level Tools), rebuilds Resources into a sortable tree with 28 native icons, and eliminates Web startup waterfalls.",
  node_settings_mcp_orca_resources_v012_before:
    "Nested settings hid MCP and tools, process views lacked sortable runtime icons, and desktop/Web menus and startup loads carried extra friction.",
  node_settings_mcp_orca_resources_v012_after:
    "Navigate flat Settings and Extensions smoothly, inspect 28 process/runtime icons in an Orca-style tree, and enjoy unified menus, jump spotlights, and leaner startup.",

  node_nine_im_channels_sidechat_v012_title:
    "All 9 IM Channels in Side-Chat Tree & Workflow Handoffs",
  node_nine_im_channels_sidechat_v012_summary:
    "Adds pure-outbound DingTalk Stream, Matrix, and Mattermost channels, merges all 9 IM providers into Another Me's side-chat tree with /status and /stop controls, and adds reusable multi-agent workflow handoffs.",
  node_nine_im_channels_sidechat_v012_before:
    "External IM channels sat in an isolated sidebar group without DingTalk, Matrix, or Mattermost, and multi-agent handoffs lacked reusable briefs or code-block file downloads.",
  node_nine_im_channels_sidechat_v012_after:
    "All 9 IM channels live naturally inside Another Me's side-chat tree with remote /status and /stop commands, one-click code-block file downloads, and reusable handoff briefs.",

  node_developer_mode_cdp_media_pin_v012_title:
    "Developer Mode, Loopback CDP & Visual Media Annotation",
  node_developer_mode_cdp_media_pin_v012_summary:
    "Introduces opt-in Developer Mode with loopback CDP, full-chain call tracing, and debug panels alongside chat image/video-frame pin and box annotations, failure diagnostics export, and runtime health probes.",
  node_developer_mode_cdp_media_pin_v012_before:
    "Inspecting live desktop call traces or pointing at an exact region of a chat image or video frame required external debuggers and manual descriptions.",
  node_developer_mode_cdp_media_pin_v012_after:
    "Enable Developer Mode on demand for loopback CDP and trace inspection, pin or box exact media regions right in chat, and rely on idle watchdogs and post-install probes.",

  node_point_chat_shield_region_auto_v012_title:
    "Point & Chat 4-Layer Privacy Shield & Region Automation",
  node_point_chat_shield_region_auto_v012_summary:
    "Adds a dedicated Point & Chat settings page with live preview, custom quick actions, and a 4-layer sensitive-app privacy shield, plus selected-region page automation and local profile review cards.",
  node_point_chat_shield_region_auto_v012_before:
    "Point & Chat tuning lived in generic shortcut settings without interactive preview or sensitive-app exclusions, and region-scoped web automations required manual setup.",
  node_point_chat_shield_region_auto_v012_after:
    "Preview and customize Point & Chat actions with 4-layer sensitive-app exclusions, configure selected-region web automations directly, and review local profile cards clearly.",

  // v0.13.0 Shipped Milestones
  node_multimodal_hub_hardware_fit_v013_title:
    "Multimodal Models Hub, Hardware-Fit Filter & Gateway Timings",
  node_multimodal_hub_hardware_fit_v013_summary:
    "Opens custom local model onboarding with a multi-modality Hub, VAD card, memory pool breakdown, one-click hardware-fit filtering, inline quant switching, dedicated engine logs, BYOK custom aliases, and gateway latency timings.",
  node_multimodal_hub_hardware_fit_v013_before:
    "Picking quantization sizes for local hardware, onboarding custom multimodal weights, inspecting engine logs, and diagnosing gateway latencies required trial-and-error across multiple tools.",
  node_multimodal_hub_hardware_fit_v013_after:
    "Filter models tailored to your machine in one click, switch quantizations inline, monitor memory pools and engine logs directly, and trace unified gateway timings with custom BYOK aliases.",

  node_dsh_extensions_bridge_streaming_v013_title:
    "DeepSeek Harness Extensions & Streaming Bridge",
  node_dsh_extensions_bridge_streaming_v013_summary:
    "Adds visual DeepSeek Harness (dsh) plugin management inside Settings › Extensions plus a built-in bridge plugin delivering token-by-token streaming replies and strict read-only Look Around, alongside hardened Codex skill catalog projection.",
  node_dsh_extensions_bridge_streaming_v013_before:
    "DeepSeek Harness runs lacked streaming reply bridges, strict read-only sweep verification, and a visual Settings surface for installing and toggling plugins.",
  node_dsh_extensions_bridge_streaming_v013_after:
    "Install, toggle, and audit DeepSeek extensions visually in Settings › Extensions while the built-in bridge streams replies token by token with verified read-only boundaries.",

  node_cua_human_takeover_guard_v013_title:
    "Human-Takeover CUA Guard & Seamless Upgrade Continuity",
  node_cua_human_takeover_guard_v013_summary:
    "Automatically pauses Computer Use the instant mouse or keyboard input is detected and smoothly resumes 3 seconds after input stops, paired with lossless pre-v0.12.0 context adoption after upgrades.",
  node_cua_human_takeover_guard_v013_before:
    "Moving the pointer or typing while an Agent operated the desktop risked fighting for control, and upgrading across instances could surface context ownership conflicts.",
  node_cua_human_takeover_guard_v013_after:
    "Touch your mouse or keyboard anytime to reclaim instant control with calm 3-second auto-resume, while upgraded assistants continue conversations cleanly without losing strict instance isolation.",

  node_markdown_inline_preview_editor_v013_title:
    "Inline Markdown Preview Editing & Properties Table",
  node_markdown_inline_preview_editor_v013_summary:
    "Brings WYSIWYG inline editing and a structured properties table straight into local Markdown previews without switching back to raw source, alongside reliable manual HTML preview refreshes.",
  node_markdown_inline_preview_editor_v013_before:
    "Tweaking a paragraph or frontmatter property inside a local Markdown preview required toggling back to raw source mode, and refreshed HTML previews could retain stale expiry banners.",
  node_markdown_inline_preview_editor_v013_after:
    "Edit body text and document properties directly inside the rendered preview surface and refresh HTML previews cleanly without stale notices.",

  node_single_reply_read_aloud_atlas_v013_title:
    "Single-Reply Read Aloud, v0.12.0 Film & Chat Polish",
  node_single_reply_read_aloud_atlas_v013_summary:
    "Adds local-first one-click read aloud per assistant reply with a compact playback bar, publishes the v0.12.0 Evolution Atlas release film with semantic minor-series matching, and resolves Briefing return, slash-skill filtering, and localization rough edges.",
  node_single_reply_read_aloud_atlas_v013_before:
    "Listening to a single assistant reply required launching a full voice session, and double-digit minor versions could falsely highlight v0.1.0 on the Evolution Atlas spine.",
  node_single_reply_read_aloud_atlas_v013_after:
    "Tap once on any reply to listen with local-first speech and a compact bar, watch the published v0.12.0 Atlas film, and enjoy semantic spine ticks plus smoother Briefing, Skill, and Live Center polish.",
});

// New milestones live in the fork catalog, separate from the original atlas namespace.
export const atlasMilestoneMessages = defineMessages("atlasMilestones", {
  node_temporary_chat_v014_title: "Ask in a temporary chat",
  node_temporary_chat_v014_summary:
    "Leave or refresh the page to clear the conversation. It stays out of history, search and memory.",
  node_temporary_chat_v014_before:
    "A quick question could leave a chat to clean up later.",
  node_temporary_chat_v014_after:
    "Check where your message goes before sending. A cloud provider still receives it if you choose its model. Air-Gapped Mode blocks cloud models.",
  node_quote_block_v014_title: "Quote just one block",
  node_quote_block_v014_summary:
    "Pick a table, code block or diagram from a longer reply and ask about that part.",
  node_quote_block_v014_before:
    "Quoting the whole answer made it hard to tell which table you meant.",
  node_quote_block_v014_after:
    "Copy a table into a spreadsheet or turn on line wrapping to read long code without scrolling sideways.",
  node_context_gauge_v014_title: "Compact a long chat",
  node_context_gauge_v014_summary:
    "Open the context gauge to see how much room is left for the conversation.",
  node_context_gauge_v014_before:
    "The gauge showed usage, but you couldn’t start compaction from there.",
  node_context_gauge_v014_after:
    "Once a reply finishes, compact the context in a supported chat. Where available, adjust the threshold for automatic compaction.",
  node_glance_v014_title: "Preview at a glance",
  node_glance_v014_summary:
    "Hover over a chat link to check its destination or a pinned conversation to see a snippet.",
  node_glance_v014_before:
    "Checking a destination or reading tiny text could take you away from the conversation.",
  node_glance_v014_after:
    "Glance closes when you move away. Zoom in on a webpage or HTML preview without leaving the panel.",
  node_shared_cli_v014_title: "Shared CLI Tools",
  node_shared_cli_v014_summary:
    "Open Settings to see which command-line tools are ready on this computer and which need an update.",
  node_shared_cli_v014_before:
    "You had to check tools individually and work out which ones your assistants could use.",
  node_shared_cli_v014_after:
    "The computer owner can install, update or remove supported tools and review the log. Install a tool once for all assistants on that computer.",
  node_terminal_health_v014_title: "Check terminal activity",
  node_terminal_health_v014_summary:
    "Review what a terminal is waiting for and see which files changed during a turn.",
  node_terminal_health_v014_before:
    "A terminal could still look blocked after it had returned to the prompt.",
  node_terminal_health_v014_after:
    "The built-in terminal checks for disconnections and usage limits. A fresh prompt can clear an outdated waiting status.",
  node_sharing_review_v014_title: "Review who can see a message",
  node_sharing_review_v014_summary:
    "Pending messages pause when someone joins a group chat. Check the audience before you continue.",
  node_sharing_review_v014_before:
    "The people in a group could change while a message was waiting to go out.",
  node_sharing_review_v014_after:
    "Send, edit or cancel the held message. Before sharing outside the chat, review the recipient and the content they will see.",
  node_safe_cleanup_v014_title: "Tidy up without losing chats",
  node_safe_cleanup_v014_summary:
    "Preview which idle side chats will be archived. Reopen them later from the archive.",
  node_safe_cleanup_v014_before:
    "Clearing a busy list meant checking each conversation for unfinished work.",
  node_safe_cleanup_v014_after:
    "Chats with drafts, unread messages or active work stay put. You can also disable an automation and keep its history.",
  node_assistant_background_v014_title: "Give an assistant background",
  node_assistant_background_v014_summary:
    "Write the project goal, audience and shared conventions on the assistant’s background card.",
  node_assistant_background_v014_before:
    "You had to repeat the same project details in different chats.",
  node_assistant_background_v014_after:
    "The assistant can refer to the card across conversations. Everyone who chats directly with it can read the card, so leave private details out.",
  node_skill_versions_v014_title: "Restore a skill with its files",
  node_skill_versions_v014_summary:
    "Keep templates, examples and images with a skill and review earlier versions.",
  node_skill_versions_v014_before:
    "Going back to an earlier approach meant finding the right instructions and matching files.",
  node_skill_versions_v014_after:
    "Restoring a version creates a new one with the earlier instructions and files. The other versions remain available.",
  node_thinking_depth_v014_title: "Adjust thinking depth",
  node_thinking_depth_v014_summary:
    "Use the pill beside the model in supported direct chats to see and change thinking depth.",
  node_thinking_depth_v014_before:
    "Similar model names made it easy to miss which tool and thinking level were active.",
  node_thinking_depth_v014_after:
    "Recognize nine tools by their official icons. When you switch Antigravity models, the available levels follow the model family.",
  node_mac_dock_v014_title: "Hide the Dock icon on close",
  node_mac_dock_v014_summary:
    "On macOS, keep LingerX in the menu bar when you close the window.",
  node_mac_dock_v014_before:
    "The Dock icon stayed visible even when you only needed the menu bar.",
  node_mac_dock_v014_after:
    "Enable the option in General settings. Reopen the window from the menu bar whenever you need it.",
  node_edit_recovery_v014_title: "Recover an interrupted edit",
  node_edit_recovery_v014_summary:
    "Keep your changes if the original message disappears or a pending draft can no longer be edited.",
  node_edit_recovery_v014_before:
    "An edit could be stranded when the original message changed elsewhere.",
  node_edit_recovery_v014_after:
    "Your text returns to the composer if it is empty. If a draft is already there, copy or append the recovered text without replacing it.",
  node_browser_choice_v014_title: "Choose how assistants browse",
  node_browser_choice_v014_summary:
    "Keep assistant tabs together in a supported Chrome connection, or use the built-in browser for separate sign-ins.",
  node_browser_choice_v014_before:
    "It was easy to lose assistant tabs among your own or overlook which account was signed in.",
  node_browser_choice_v014_after:
    "Chrome tab groups still share your sign-ins and site permissions. The built-in browser keeps its own sign-ins and needs no extension.",
  node_message_receipts_v014_title: "Check where a message went",
  node_message_receipts_v014_summary:
    "Command-line receipts distinguish the current Room or task from a specific thread.",
  node_message_receipts_v014_before:
    "A receipt could make the current destination look like an option you had to type.",
  node_message_receipts_v014_after:
    "Use the configured Room or task by default. To reply in a thread, choose that thread and check it on the receipt.",
  node_companion_connection_v014_title: "Keep a paired phone connected",
  node_companion_connection_v014_summary:
    "Companion allows a short overlap as it refreshes a connection token.",
  node_companion_connection_v014_before:
    "A request already on its way could fail just as the token changed.",
  node_companion_connection_v014_after:
    "The previous token works briefly during the switch. Remote browsers now detect interrupted connections as Relay starts. Pairing on a local network still works without a Relay.",
  node_model_storage_v014_title: "Move models and use Trash",
  node_model_storage_v014_summary:
    "Move the models folder to a different drive from the desktop app. LingerX checks the copies before switching locations.",
  node_model_storage_v014_before:
    "Moving a large model collection meant managing files by hand. Removing a model could delete its files permanently.",
  node_model_storage_v014_after:
    "Removing a model on this computer tries the system Trash by default. On Windows or if Trash is unavailable, it stops. Permanent deletion requires a separate choice.",
  node_model_recovery_v014_title: "Reload after an unexpected exit",
  node_model_recovery_v014_summary:
    "LingerX can reload a previously running model after a temporary failure. An interrupted reply still needs a new request.",
  node_model_recovery_v014_before:
    "Even a brief interruption could leave you needing to reload the model yourself.",
  node_model_recovery_v014_after:
    "By default, LingerX tries up to three times in ten minutes. It skips retries if you unloaded the model, memory ran out or a model file is missing.",
  node_chat_controls_v014_title: "Read replies at your own pace",
  node_chat_controls_v014_summary:
    "Follow the latest line of a reply or stay at your question and read from the top.",
  node_chat_controls_v014_before:
    "As a reply grew, the first lines could scroll out of view before you finished reading them.",
  node_chat_controls_v014_after:
    "Switch scrolling modes in chat and drag the message box to resize it. Supported direct chats also let you change thinking effort here.",
  node_offline_math_v014_title: "Offline math in messages",
  node_offline_math_v014_summary:
    "Read equations alongside the explanation, even without internet access.",
  node_offline_math_v014_before:
    "Fractions and other expressions could appear as raw formatting instructions in the middle of a reply.",
  node_offline_math_v014_after:
    "Inline and display equations render locally. Examples in code blocks stay as written.",
  node_codex_follow_up_v014_title: "Codex updates and Antigravity sign-in",
  node_codex_follow_up_v014_summary:
    "LingerX finds updated Codex installations and keeps old sign-in files out of Antigravity sessions that use macOS Keychain.",
  node_codex_follow_up_v014_before:
    "A follow-up could fail after a Codex update. Antigravity could pick up an old file login even when you used Keychain.",
  node_codex_follow_up_v014_after:
    "LingerX keeps your Codex session if its service is unavailable. Antigravity checks for updated sign-in details, finds a replaced launcher when idle and rechecks your quota before blocking a request.",
  node_mobile_outbox_v014_title: "Keep unsent messages queued",
  node_mobile_outbox_v014_summary:
    "On Android, a connection change stops the old connection from sending the next queued message.",
  node_mobile_outbox_v014_before:
    "If the network dropped mid-queue, the old connection could still try to send the next message.",
  node_mobile_outbox_v014_after:
    "Messages that have yet to be sent keep their place and their remaining retries, even after a quick reconnect.",
  node_prompt_history_v014_title: "Find an earlier question",
  node_prompt_history_v014_summary:
    "Jump back to a question in a long chat and return to where you were reading.",
  node_prompt_history_v014_before:
    "Scrolling up to check an answer made it easy to lose your place.",
  node_prompt_history_v014_after:
    "Once a chat has at least three prompts, open Prompt history, filter by a word you remember and select a question.",
  node_draft_templates_v014_title: "Start with a template",
  node_draft_templates_v014_summary:
    "Type / in the message box and choose Templates to insert a draft.",
  node_draft_templates_v014_before:
    "Asking for an email, a checklist or a comparison meant writing out the instructions each time.",
  node_draft_templates_v014_after:
    "Type to fill the first blank, then edit the draft. Your assistant only gets it when you send it.",
  node_sidebar_status_v014_title: "Group conversations by status",
  node_sidebar_status_v014_summary:
    "Find conversations that need your attention and keep the current chat visible when you hide a section.",
  node_sidebar_status_v014_before:
    "You had to scan several sidebar sections to see which conversations needed a reply.",
  node_sidebar_status_v014_after:
    "Choose Group by status to see what needs attention, what is in progress and what is done. In Default sections, hide the groups you rarely use. The collapsed sidebar shows one indicator at a time.",
  node_command_palette_v014_title: "Pin commands and find settings",
  node_command_palette_v014_summary:
    "Keep frequent actions at the top of the command palette and search for settings in Chinese, English or pinyin.",
  node_command_palette_v014_before:
    "You had to search again for frequent actions, and some settings were hard to find without their exact names.",
  node_command_palette_v014_after:
    "Press Cmd+K on Mac or Ctrl+K on Windows and Linux. Type wangguan to find Unified Gateway, then pin it to see it next time you open the palette.",
  node_desktop_controls_v014_title: "Keep window controls in reach",
  node_desktop_controls_v014_summary:
    "Desktop panels leave room for window controls, and notifications sit above the status bar.",
  node_desktop_controls_v014_before:
    "A panel could overlap window buttons. Closing a dialog could leave keyboard focus in the wrong place.",
  node_desktop_controls_v014_after:
    "Press Escape in the phone pairing dialog to return to the button that opened it. More panels now follow the dark theme you choose in LingerX.",
  node_account_isolation_v014_title: "Keep drafts separate on shared devices",
  node_account_isolation_v014_summary:
    "Signing out clears local decision drafts, Pocket Notes drafts and workflow templates. Save a copy of anything you want to keep first.",
  node_account_isolation_v014_before:
    "Someone using the same browser after you signed out could see drafts you left behind. Switching workspaces could also carry over the previous handoff.",
  node_account_isolation_v014_after:
    "When you switch workspaces, the handoff panel loads the right draft and the previous workspace’s token disappears from the dialog. Enterprise settings show errors in the dialog where you can fix them.",
  node_favorite_models_v014_title: "Keep favorite models handy",
  node_favorite_models_v014_summary:
    "Search the model list in chat, pin favorites and put them in your preferred order.",
  node_favorite_models_v014_before:
    "Finding a model could mean scrolling through the same long list every time.",
  node_favorite_models_v014_after:
    "Drag favorites to reorder them without switching models. The order stays on this device for your account and workspace.",
  node_paused_follow_ups_v014_title: "Review paused follow-ups",
  node_paused_follow_ups_v014_summary:
    "When a reply fails, queued follow-ups pause so you can check or edit them.",
  node_paused_follow_ups_v014_before:
    "Your next question could go out before you got an answer to the previous one.",
  node_paused_follow_ups_v014_after:
    "For supported failures, switch models in chat. If LingerX can identify the original question, you can resend it too. Older tabs respect withdrawals. If delivery is uncertain, Retry uses the original message even after you reload.",
  node_mobile_requests_v014_title: "Review requests on your phone",
  node_mobile_requests_v014_summary:
    "See which requests need your attention and which bot sent them.",
  node_mobile_requests_v014_before:
    "Finding the context for a request could take a search through several conversations.",
  node_mobile_requests_v014_after:
    "Open the original conversation from a pending request and read what led up to it before deciding.",
  node_mobile_workspace_v014_title: "Keep workspaces separate on mobile",
  node_mobile_workspace_v014_summary:
    "After you switch computers or accounts, the app checks the workspace before reading cached data or sending queued messages.",
  node_mobile_workspace_v014_before:
    "A computer address alone could mix up messages and files when two accounts used the same computer.",
  node_mobile_workspace_v014_after:
    "Attachments and screenshots stay with their workspace. Late results from the previous workspace cannot update the one you switched to.",
  node_local_model_metrics_v014_title: "Check local model performance",
  node_local_model_metrics_v014_summary:
    "See average generation speed in Settings and check how long a reply took to start.",
  node_local_model_metrics_v014_before:
    "When a reply felt slow, it was hard to tell how much time passed before the first word appeared.",
  node_local_model_metrics_v014_after:
    "If your bot uses a managed local Pi model, open Request metrics on a completed reply. If a matching request is available, you can see the time to first token.",
  node_everyday_engineering_modes_v014_title:
    "Switch Everyday and Engineering modes",
  node_everyday_engineering_modes_v014_summary:
    "Use calm Everyday Mode with three clear settings groups, or switch into Engineering Mode without restarting.",
  node_everyday_engineering_modes_v014_before:
    "Everyday chats shared the same crowded controls and topbar indicators as deep developer workflows.",
  node_everyday_engineering_modes_v014_after:
    "Hot-switch modes while keeping drafts, open documents, and running tasks intact. Keep-awake and memory capsules move cleanly into the system tray.",
  node_one_line_installers_v014_title: "Install with one command",
  node_one_line_installers_v014_summary:
    "Get LingerX Desktop on macOS, Linux, or Windows from a single terminal command or the new homepage.",
  node_one_line_installers_v014_before:
    "First-time setup meant picking the right archive by hand and verifying downloads manually.",
  node_one_line_installers_v014_after:
    "The installer checks integrity, retries flaky release fetches, and supports a zero-disk dry-run preview before writing anything.",
  node_image_gallery_v014_title: "Browse images across chats",
  node_image_gallery_v014_summary:
    "Open Image Gallery in Library to filter, zoom, annotate, and jump back to images from any conversation.",
  node_image_gallery_v014_before:
    "Finding a generated image meant remembering which conversation it lived in and scrolling back through history.",
  node_image_gallery_v014_after:
    "Remove an image from the gallery to tidy the grid locally while keeping the original intact in its conversation.",
  node_watch_pip_v014_title: "Follow browser work in Watch PiP",
  node_watch_pip_v014_summary:
    "Pop out a floating desktop preview window while an assistant browses in Open Kitchen.",
  node_watch_pip_v014_before:
    "Checking an assistant’s browsing progress meant switching back to LingerX and interrupting your current app.",
  node_watch_pip_v014_after:
    "Sign-in and verification pages blur automatically for privacy, and the floating window stays clear of screen sharing and full-screen apps.",
  node_model_runtime_presets_v014_title: "Tune local models before loading",
  node_model_runtime_presets_v014_summary:
    "Save context length, output limits, and per-model oMLX memory and KV cache caps without loading the model first.",
  node_model_runtime_presets_v014_before:
    "Adjusting a local model’s memory budget or context limit meant waiting for it to load first.",
  node_model_runtime_presets_v014_after:
    "Save presets offline for the next load, or apply and reload a running model right away. External engines remain read-only with copyable reference config.",
  node_local_reading_progress_v014_title: "See honest local model progress",
  node_local_reading_progress_v014_summary:
    "When a local model reads a long prompt for more than 10 seconds, see real progress and how long it has been working.",
  node_local_reading_progress_v014_before:
    "A long silent pause while reading a big prompt made it hard to tell whether the local model was still working or stuck.",
  node_local_reading_progress_v014_after:
    "LingerX shows reading percentage, remaining input size, and elapsed wait time, while keeping cloud and proxy speed metrics honest.",
  node_focus_writing_v014_title: "Expand into Focus Writing",
  node_focus_writing_v014_summary:
    "Draft longer messages in a spacious writing sheet and choose whether Enter or Cmd/Ctrl+Enter sends.",
  node_focus_writing_v014_before:
    "Editing multi-paragraph prompts in a compact input box felt cramped, and pressing Enter could send too early.",
  node_focus_writing_v014_after:
    "Collapse the sheet with Escape without losing your draft or cursor position. Input method composition never triggers an accidental send.",
  node_archive_search_reopen_v014_title:
    "Search archives and reopen side chats",
  node_archive_search_reopen_v014_summary:
    "Filter archived conversations inline and restore the most recently closed side chat in one click.",
  node_archive_search_reopen_v014_before:
    "Finding an archived thread or undoing an accidental side-chat close took several extra steps.",
  node_archive_search_reopen_v014_after:
    "Archived search falls back cleanly to local titles and summaries offline, and closed side chats reopen in last-closed-first order.",
  node_assistant_rapport_v014_title: "Grow assistant rapport gently",
  node_assistant_rapport_v014_summary:
    "On desktop, assistants can quietly note up to 15 everyday collaboration preferences when idle.",
  node_assistant_rapport_v014_before:
    "Small communication habits either stayed unwritten or cluttered the hard rules list.",
  node_assistant_rapport_v014_after:
    "Lock, delete, or restore any noted habit from Settings. Rapport always stays below your hard rules and never stores private facts.",
  node_terminal_workbench_v014_title: "Stream rich sessions in the terminal",
  node_terminal_workbench_v014_summary:
    "Follow terminal conversations with rich streaming cards, a subagent drawer, image lightbox, and multi-file quote tray.",
  node_terminal_workbench_v014_before:
    "Long terminal runs mixed raw output with status prompts and made reviewing changed files tedious.",
  node_terminal_workbench_v014_after:
    "Repair desktop sessions in one click, spot quota or slot warnings early, and use opt-in sleep, read-only archive, and command discovery.",
  node_verification_apps_stop_v014_title:
    "Review checks, apps, and stop status",
  node_verification_apps_stop_v014_summary:
    "See multi-agent verification rollups in chat, discover unconnected apps in the @ menu, and retry slow stops.",
  node_verification_apps_stop_v014_before:
    "Comparing findings across helpers meant hopping between threads, and an unconfirmed stop left you guessing.",
  node_verification_apps_stop_v014_after:
    "Jump straight back to a helper’s source thread to follow up, connect apps from the @ picker, and get 8-second stop-retry feedback that survives compaction.",
  node_daemon_quota_hygiene_v014_title:
    "Steadier memory, quota, and proxy routing",
  node_daemon_quota_hygiene_v014_summary:
    "Background services reclaim idle memory, refresh stale Antigravity quota proactively, and route cleanly behind TUN proxies.",
  node_daemon_quota_hygiene_v014_before:
    "Long sessions could accumulate background caches, and stale quota files or TUN proxies could stall requests.",
  node_daemon_quota_hygiene_v014_after:
    "Idle eviction and streaming bounds hold daemon memory steady, Antigravity refreshes quota and sign-in checks reliably, and web search and relays work behind proxy setups.",
  node_agent_ops_canvas_v015_title: "Agent Ops Canvas and 3D room suites",
  node_agent_ops_canvas_v015_summary:
    "See live multi-agent topology in Live Studio's 2D Ops Canvas with semantic zoom, conflict radar, draggable groups, in-place approvals, and 3D room suites.",
  node_agent_ops_canvas_v015_before:
    "Coordinating several busy assistants meant bouncing between separate rooms and guessing which runs overlapped.",
  node_agent_ops_canvas_v015_after:
    "Wire queue-after steps or live handoffs directly on the canvas, confirm a wire cut to cancel pending handoffs while running tasks continue, and export to JSON Canvas 1.0.",
  node_active_goal_steering_v015_title: "Active Goal Bar and safer approvals",
  node_active_goal_steering_v015_summary:
    "Pin your active goal above long chats, keep the current question strip in view, and steer or cancel runs in two clear steps.",
  node_active_goal_steering_v015_before:
    "Long runs made it easy to lose track of the original question, and hasty clicks could approve or cancel the wrong step.",
  node_active_goal_steering_v015_after:
    "Soft-stop or force-cancel runs cleanly, rely on anti-misclick cooldowns before approving actions, and keep background sub-sessions quiet by default.",
  node_channel_reliability_run_bridge_v015_title:
    "Unified run bridge and channel safeguards",
  node_channel_reliability_run_bridge_v015_summary:
    "Standardize agent run communication across all runtimes while tightening IM channel cursors, card locks, and code chunking.",
  node_channel_reliability_run_bridge_v015_before:
    "Transient IM reconnects or long code replies could split fenced blocks awkwardly or reorder command cursors.",
  node_channel_reliability_run_bridge_v015_after:
    "Channels guard command timestamps before advancing cursors, keep multi-part code blocks intact, redact webhook payloads, and honor port-specific proxy exceptions.",
  node_android_multi_engine_ai_v015_title:
    "Android multi-engine on-device AI hub",
  node_android_multi_engine_ai_v015_summary:
    "Upgrade Android on-device AI with a multi-engine runtime, resumable bundle downloads, signed ARM64 inference packs, and a refreshed MoE model center.",
  node_android_multi_engine_ai_v015_before:
    "Phone-side model downloads broke easily on flaky networks, and switching local inference packs left little visibility into hardware headroom.",
  node_android_multi_engine_ai_v015_after:
    "Check the hardware health card and live HUD telemetry before running local models, resume interrupted downloads cleanly, and keep cumulative memory bounded.",
  node_mobile_dual_mode_tactile_v015_title:
    "Mobile dual modes, haptics, and pairing UX",
  node_mobile_dual_mode_tactile_v015_summary:
    "Bring Everyday and Engineering modes to both iOS and Android, add Android haptics and thermal guards, and refine Paired Phone settings.",
  node_mobile_dual_mode_tactile_v015_before:
    "Mobile clients lacked the Everyday/Engineering switch, and stopping one of several overlapping runs could target the wrong task.",
  node_mobile_dual_mode_tactile_v015_after:
    "Switch modes on iOS and Android alike, enjoy power-aware haptics on Android, stop the intended overlapping run accurately, and rely on steadier QR pairing and IPv6 fallback.",
  node_desktop_cua_pip_containers_v015_title:
    "Unified CUA PiP and isolated browser containers",
  node_desktop_cua_pip_containers_v015_summary:
    "Unify macOS floating picture-in-picture Computer Use controls with a cross-platform preview feed, takeover guidance, and color-tagged isolated browsers.",
  node_desktop_cua_pip_containers_v015_before:
    "Desktop Computer Use overlays behaved differently across platforms, and separate work or test accounts could mix inside one browser profile.",
  node_desktop_cua_pip_containers_v015_after:
    "PiP resumes cleanly after screen unlock while retiring stale frames, shows privacy-guarded takeover hints, and isolates browser environments in color-tagged containers.",
  node_agent_cli_diagnostics_dryrun_v015_title:
    "CLI whoami, offline doctor, and --dry-run",
  node_agent_cli_diagnostics_dryrun_v015_summary:
    "Inspect agent permissions with whoami, run offline-ready doctor checks, cap output budgets, and preview mutations safely with unified --dry-run plans.",
  node_agent_cli_diagnostics_dryrun_v015_before:
    "Automating LingerX from scripts meant guessing permission scopes and applying state changes without a dry-run preview or version check.",
  node_agent_cli_diagnostics_dryrun_v015_after:
    "Receive structured recovery hints on errors, inspect exact change plans before writing, and prevent accidental overwrites with atomic version conflict guards.",
  node_cli_approval_stream_mcp_v015_title:
    "Approval wait, NDJSON stream, and local MCP",
  node_cli_approval_stream_mcp_v015_summary:
    "Wait on human approvals without polling, tail live NDJSON events, and expose LingerX capabilities over a local MCP server.",
  node_cli_approval_stream_mcp_v015_before:
    "External scripts had to poll repeatedly for approvals and lacked a standard local MCP bridge into Rooms and tools.",
  node_cli_approval_stream_mcp_v015_after:
    "Use event-driven approval waiting and real-time NDJSON streams, or start the local MCP server with progressive discovery and approval bridging.",
  node_terminal_schedules_keepawake_v015_title:
    "Terminal schedules, pills, and Mac keep-awake",
  node_terminal_schedules_keepawake_v015_summary:
    "Manage scheduled tasks, model and permission pills, recap quick replies, and landed badges inside the built-in terminal.",
  node_terminal_schedules_keepawake_v015_before:
    "Long local terminal runs on macOS could stall when the laptop slept, and Linux lacked dedicated openers for artifacts and Obsidian vaults.",
  node_terminal_schedules_keepawake_v015_after:
    "macOS stays awake while local terminal agents work, Linux opens artifacts and Obsidian vaults cleanly, and terminal headers surface model, permission, and landed state.",
  node_meeting_workspace_3view_v015_title:
    "3-view Meeting Workspace and bilingual templates",
  node_meeting_workspace_3view_v015_summary:
    "Review recordings, edit transcript revisions with speaker labels, apply bilingual summary templates, and generate fused meeting memos in one workspace.",
  node_meeting_workspace_3view_v015_before:
    "Meeting notes were read-only summaries, leaving no clean way to correct misheard terms or tailor templates across languages.",
  node_meeting_workspace_3view_v015_after:
    "Fix transcript lines while preserving revision history, customize bilingual summary templates, and fuse your live notes with the final meeting memo.",
  node_chat_infographics_media_annotation_v015_title:
    "In-chat infographics and local media annotation",
  node_chat_infographics_media_annotation_v015_summary:
    "Explore sandboxed native infographics in chat with zoom and offline export, plus local mosaic redaction, box OCR, and video speech jump.",
  node_chat_infographics_media_annotation_v015_before:
    "Visual explanations were static text or images, and redacting sensitive screenshots or finding a spoken line in a clip meant switching apps.",
  node_chat_infographics_media_annotation_v015_after:
    "Zoom, pan, and export native chat infographics offline; blur private areas locally before OCR, jump straight to spoken moments in video, and undo gallery hides within 5 seconds.",
  node_wiki_rollback_drop_inbox_v015_title:
    "Lossless Wiki rollback and Drop-Folder Inbox",
  node_wiki_rollback_drop_inbox_v015_summary:
    "Restore earlier Personal Wiki versions without data loss and define local Drop-Folder Inbox rules that organize incoming files automatically.",
  node_wiki_rollback_drop_inbox_v015_before:
    "Undoing a broad Wiki edit required manual copy-pasting, and sorting dropped local files relied on ad-hoc prompts.",
  node_wiki_rollback_drop_inbox_v015_after:
    "Roll back any Wiki page safely with optimistic version locking, and edit confined Drop-Folder rules in Markdown with preview validation before saving.",
  node_standalone_unified_gateway_v015_title:
    "Standalone Unified Gateway, OCR, and local media",
  node_standalone_unified_gateway_v015_summary:
    "Install and upgrade the local Unified Gateway without a database, adding local OCR, timestamped speech transcription, local image generation, and response continuation.",
  node_standalone_unified_gateway_v015_before:
    "Running the local Unified Gateway required the full stack, and local OCR, timestamped ASR, and image endpoints were not yet unified.",
  node_standalone_unified_gateway_v015_after:
    "Deploy standalone zero-DB installs with smooth upgrades, call local OCR and verbose timestamped ASR, generate images locally, and continue multi-turn responses.",
  node_privacy_shield_sandbox_passport_v015_title:
    "Room-scoped Privacy Shield and OS sandbox card",
  node_privacy_shield_sandbox_passport_v015_summary:
    "Isolate pending Privacy Shield banners per room with structured receipts, surface read-only OS sandbox boundaries, and tighten agent token scopes.",
  node_privacy_shield_sandbox_passport_v015_before:
    "Privacy prompts could surface across rooms without showing which OS sandbox boundaries applied to a local action.",
  node_privacy_shield_sandbox_passport_v015_after:
    "Every room keeps its own Privacy Shield decision state, guardrails and action receipts display read-only OS sandbox boundaries, and document and sweep tokens enforce strict scopes.",
  node_daemon_adaptive_memory_v015_title:
    "Adaptive daemon memory return and model stability",
  node_daemon_adaptive_memory_v015_summary:
    "Pace local daemon memory dynamically and return idle pages to the OS, while tightening 24 GB model budgets, warmup parity, and volume space checks.",
  node_daemon_adaptive_memory_v015_before:
    "Long-running desktop sessions held onto peak daemon memory, and local model warmup or free-space checks could misreport across drives.",
  node_daemon_adaptive_memory_v015_after:
    "The local daemon sheds idle memory back to the OS, drains stopped inference workers cleanly, aligns oMLX prefix warmup, and reports free space on the actual model volume.",
  node_everyday_mode_declutter_v015_title:
    "Everyday Mode declutter and model capability card",
  node_everyday_mode_declutter_v015_summary:
    "Streamline chat, Cmd+K, onboarding, Settings, Briefing, and Live Center in Everyday Mode, plus a model capability card, remembered effort, and power saving mode.",
  node_everyday_mode_declutter_v015_before:
    "Everyday surfaces still showed dense controls, and picking a model gave no quick breakdown of capabilities or remembered thinking effort.",
  node_everyday_mode_declutter_v015_after:
    "Work inside a calmer Everyday interface with progressive composer disclosure, inspect model capabilities before switching, remember effort per model, and export side chats to Markdown.",
  node_temporary_chat_composer_polish_v015_title:
    "Temporary Chat guards, layered slash menu, and table copy",
  node_temporary_chat_composer_polish_v015_summary:
    "Add stop, scroll-lock, copy, and clear confirmation to Temporary Chat alongside a layered slash menu, chained prefixes, and formula-safe table copy.",
  node_temporary_chat_composer_polish_v015_before:
    "Temporary Chat missed everyday controls like stopping a reply or confirming clear, and copying rendered chat tables could drop formulas.",
  node_temporary_chat_composer_polish_v015_after:
    "Stop, lock scroll, retry with preserved history, and confirm before clearing Temporary Chat; browse layered slash commands and copy rendered tables with math formulas intact.",
  node_horizon_story_atlas_film_v015_title:
    "Horizon Story Wrapped, v0.14.0 Atlas film, and polish",
  node_horizon_story_atlas_film_v015_summary:
    "Introduce the Horizon Story annual summary style in Wrapped, publish the v0.14.0 Evolution Atlas film, localize six surfaces, and trim initial web CSS.",
  node_horizon_story_atlas_film_v015_before:
    "Wrapped offered only one storytelling style, a few labels remained untranslated in Chinese, and touch users had to hover to find Live Center actions.",
  node_horizon_story_atlas_film_v015_after:
    "Switch between 5-Act Theater and Horizon Story in Wrapped, watch the v0.14.0 Atlas film, tap Live Center quick actions directly on touch screens, and enjoy leaner web startup CSS.",
  node_artifact_diff_offline_export_v016_title:
    "Artifact version diff, lossless restore, and local export",
  node_artifact_diff_offline_export_v016_summary:
    "Compare Before/After revisions of text, Markdown, and HTML artifacts, restore earlier versions without losing history, and export offline to Markdown, Word, PDF, or PNG.",
  node_artifact_diff_offline_export_v016_before:
    "Reviewing edits to long artifacts meant scanning text by hand, and sharing polished files outside LingerX required external converters.",
  node_artifact_diff_offline_export_v016_after:
    "Switch between Unified and Side-by-Side diffs with a since-last-viewed banner, restore losslessly by appending a new latest version, and export locally with one-click file reveal on Desktop.",
  node_personal_voice_vocab_wiki_v016_title:
    "Personal voice vocabulary and decoupled summary language",
  node_personal_voice_vocab_wiki_v016_summary:
    "Freeze the backend and OpenAPI contract for personal voice vocabulary, read-only Personal Wiki term suggestions, and decoupled spoken/summary languages, alongside hardened meeting and media guards.",
  node_personal_voice_vocab_wiki_v016_before:
    "Domain jargon and names were easily misheard during voice capture, and transcript summaries were tied to the spoken language.",
  node_personal_voice_vocab_wiki_v016_after:
    "Ships the frozen Wave 1 backend/OpenAPI capability for personal voice vocabulary, read-only Wiki suggestions, and independent summary languages (ahead of a Voice settings UI toggle), plus guarded meeting writes and media OCR timestamps.",
  node_calm_composer_activity_summary_v016_title:
    "3-control calm composer and one-line activity summaries",
  node_calm_composer_activity_summary_v016_summary:
    "Streamline the idle chat composer to three core controls, relocate the assistant background card into Details, and turn settled activity groups into one-line human summaries.",
  node_calm_composer_activity_summary_v016_before:
    "Idle chat composers carried secondary controls and inline background cards, while collapsed tool activity showed raw counts instead of outcomes.",
  node_calm_composer_activity_summary_v016_after:
    "Keep attach, model picker, and send front and center, scan one-line summaries for finished steps, preserve desktop handoff safe-area headers while deduplicating empty-state prompts, restore the document sidebar returning from World Radio, and read adaptive localized cross-day timestamps.",
  node_offline_dictation_capsule_v016_title:
    "Desktop offline dictation capsule with four safety guards",
  node_offline_dictation_capsule_v016_summary:
    "Add the Desktop runtime offline dictation capsule capability and Wave 2 IPC contract with local-first ASR and four fail-closed guards (default off, ahead of a Voice settings UI toggle), alongside hardened voice status and gateway console dialogs.",
  node_offline_dictation_capsule_v016_before:
    "Dictating into desktop apps risked pasting into password fields, clobbering clipboard contents, or colliding with active meeting recordings and reserved OS shortcuts.",
  node_offline_dictation_capsule_v016_after:
    "Provides the default-off Desktop runtime floating capsule and IPC contract that blocks secure fields atomically, keeps fallback text in a zeroizable RAM buffer, enforces a reserved-shortcut denylist and 5-minute breaker, and yields to active meetings.",
  node_ops_canvas_context_zones_v016_title:
    "Ops Canvas Project Context Zones and account isolation",
  node_ops_canvas_context_zones_v016_summary:
    "Drop Rooms or assistants into Project Context Zones on the Live Studio Ops Canvas to mount shared read-only Personal Wiki references with strict per-account isolation and indexed loading.",
  node_ops_canvas_context_zones_v016_before:
    "Sharing a set of Personal Wiki pages across several collaborating assistants meant linking context manually in each conversation and risked broad canvas queries.",
  node_ops_canvas_context_zones_v016_after:
    "Drag cards into a zone to mount read-only Wiki pages and revoke access immediately on drag-out or archive, isolate pauses and pending handoff cancellations per account, and load canvases without full table scans.",
  node_automations_quota_approval_guard_v016_title:
    "Automation quota guard and 24h approval-pause grace",
  node_automations_quota_approval_guard_v016_summary:
    "Defer or skip scheduled automations when online Antigravity quota nears its limit, pause timeout clocks for up to 24 hours while awaiting approval, and explain ineligible target conversations.",
  node_automations_quota_approval_guard_v016_before:
    "Scheduled automations could burn through near-empty quota, time out prematurely while waiting on human approval, or disable target chats without explaining why.",
  node_automations_quota_approval_guard_v016_after:
    "Guard live Antigravity quota at a 90% default ceiling, grant up to 24 hours of bounded approval-wait grace while skipping duplicate triggers, and show clear reasons on unavailable conversation targets.",
  node_cua_blocked_apps_privacy_v016_title:
    "Computer Use Blocked Apps privacy list and preview stop",
  node_cua_blocked_apps_privacy_v016_summary:
    "Block sensitive desktop apps from Computer Use per machine across macOS, Windows, and Linux with instant cache purge, floating-preview auto-stop, and fail-closed file safety.",
  node_cua_blocked_apps_privacy_v016_before:
    "Preventing Computer Use from seeing password managers or private messaging apps relied on revoking individual grants without a high-priority deny list.",
  node_cua_blocked_apps_privacy_v016_after:
    "Configure up to 200 blocked apps per computer via presets, title-free running-app selection, or Privacy Shield import; changes purge cached frames, stop macOS live previews immediately, pause access if the list file is unreadable, and add synchronous duplicate-click guards for app grant revocations and local-computer mesh actions.",
  node_omlx_prefill_abort_keychain_v016_title:
    "Managed oMLX prefill progress, abort, and Keychain projection",
  node_omlx_prefill_abort_keychain_v016_summary:
    "Extend managed oMLX presets and health rules on Apple Silicon Macs, stream live prefill progress with single-request abort, harden Antigravity catalog recovery, and project Keychain OAuth under Seatbelt.",
  node_omlx_prefill_abort_keychain_v016_before:
    "Long local oMLX prompts lacked real-time prefill telemetry or single-request cancellation without unloading weights, and macOS Seatbelt could block single-account Keychain OAuth reads.",
  node_omlx_prefill_abort_keychain_v016_after:
    "Track live oMLX reading progress in chat, abort one in-flight request while keeping weights hot, gate hardware-specific acceleration cleanly, remove stale loopback proxies, and project single-account Keychain tokens under Seatbelt.",
  node_cli_brief_catchup_preflight_v016_title:
    "CLI daily brief, room catchup, skills preflight, and MCP receipts",
  node_cli_brief_catchup_preflight_v016_summary:
    "Add composite teamhub brief today and room catchup commands, offline skills preflight, linger://brief/today MCP resource with secret-free action receipts, and hardened event streams.",
  node_cli_brief_catchup_preflight_v016_before:
    "Scripts and assistants had to stitch together multiple API calls for daily status or Room recaps, lacked offline skill dependency checks, and risked clipped key IDs or event gaps under stream timeouts.",
  node_cli_brief_catchup_preflight_v016_after:
    "Run brief today, room catchup, and offline skills preflight directly, expose secret-free MCP receipts, preserve key IDs in output budgets, backfill short single-room event gaps cleanly, buffer Unified Gateway JSON responses with ASR/OCR payload validation and 404 notices for unknown models, and serialize SleepPane checks.",
  node_airgap_security_perf_tlc_v016_title:
    "Air-Gap, multi-layer security, performance, and TLC trace replay",
  node_airgap_security_perf_tlc_v016_summary:
    "Enforce fail-closed Air-Gap across WeChat and Undici, harden security across daemon, TeamHub, Desktop, and Cloud, reclaim 19.15 kB Room Chat JS and PG17 query hot paths, and replay real-code TLC formal traces.",
  node_airgap_security_perf_tlc_v016_before:
    "Offline boundaries, local file operations, sidebar and gallery database queries, and formal-model-to-code equivalence still carried edge gaps under heavy load.",
  node_airgap_security_perf_tlc_v016_after:
    "Close Air-Gap and multi-package security boundaries, cut 19.15 kB Brotli from Room Chat while eliminating O(S*M) sidebar and O(N^2) gallery scans, and cross-check live runtime traces directly against TLA+ models.",
  node_android_hexagon_voice_continuity_v016_title:
    "Android Hexagon HTP pack and Mobile App voice continuity",
  node_android_hexagon_voice_continuity_v016_summary:
    "Add Android Qualcomm Snapdragon Hexagon HTP acceleration, automatic fallback with one-tap recovery, IQ4_NL Engram status, proximity earpiece, and flip-to-mute, plus cross-platform Mobile App lock-screen voice call continuity.",
  node_android_hexagon_voice_continuity_v016_before:
    "Snapdragon devices lacked dedicated Hexagon NPU acceleration and safe-mode fallback UI, while locking the phone or switching apps could interrupt live voice calls.",
  node_android_hexagon_voice_continuity_v016_after:
    "On Android, install Hexagon HTP packs with automatic fallback to stable mode and one-tap recovery, v0.3.0 upgrade guidance, proximity earpiece switching, and flip-to-mute; across Android and iOS Mobile App, preserve active voice calls across lock-screen or background switches within the same workspace and disconnect cleanly on workspace switches.",
  node_live_studio_pocket_ensemble_v016_title:
    "Live Studio Tower Pocket Ensemble",
  node_live_studio_pocket_ensemble_v016_summary:
    "Bring 81 on-demand Music Minis onto teammates' desks in Live Studio Tower alongside an interactive first-floor cafe album, hand-cranked music box, seasonal scenes, and original soundtrack.",
  node_live_studio_pocket_ensemble_v016_before:
    "Live Studio Tower displayed operational room activity without the tactile Music Minis collection or ambient cafe space.",
  node_live_studio_pocket_ensemble_v016_after:
    "Explore 81 Music Minis and the cafe music box loaded strictly on demand, jump cleanly back to any Room or task with manual approval safety, and honor reduced motion with an offline film fallback.",
  node_html_artifact_preview_workbench_v0161_title:
    "HTML Artifact Preview Workbench and CSP hardening",
  node_html_artifact_preview_workbench_v0161_summary:
    "Upgrade HTML artifact previews into an interactive workbench with viewport presets, live runtime error capture, View/Annotate pin feedback, and CSP, download, probe, and pin-clipping hardening.",
  node_html_artifact_preview_workbench_v0161_before:
    "Inspecting HTML artifacts across screen sizes or reporting exact layout bugs required exporting files into an external browser and describing issues by hand.",
  node_html_artifact_preview_workbench_v0161_after:
    "Switch between Auto, Desktop, Tablet, and Mobile viewports, capture runtime errors with one-click Ask assistant to fix, drop up to 30 location-aware pins in Annotate mode to append to your reply draft, and keep previews fenced with CSP injection, download integrity, probe isolation, and pin boundary clipping.",
  node_personal_pulse_v2_engine_v0161_title:
    "Personal Pulse v2 async synthesis engine and fair curation",
  node_personal_pulse_v2_engine_v0161_summary:
    "Ship the TeamHub Personal Pulse v2 async synthesis engine and frozen OpenAPI contract with SQL eligibility filtering and fair keyset pagination, plus hardened Web submit locks.",
  node_personal_pulse_v2_engine_v0161_before:
    "Nightly synthesis could starve accounts behind long queues, and rapid clicks on Ideas or Goals forms lacked client-side submit locks.",
  node_personal_pulse_v2_engine_v0161_after:
    "Delivers the frozen v2 async synthesis backend and OpenAPI contract preserving exposure-fatigue mutes, eliminates nightly starvation via SQL eligibility filtering and fair keyset pagination, and adds submit locks alongside approval null-element and shortcut null-accelerator guards.",
  node_everyday_mode_models_hub_v0161_title:
    "Everyday Mode consolidation and unified Models & Routing hub",
  node_everyday_mode_models_hub_v0161_summary:
    "Consolidate Settings & Tools into a unified Models & Routing hub, gate Enterprise Team Bots and Pinned Cards, enforce strict Everyday Labs isolation, and open Data & Migration in Everyday Mode.",
  node_everyday_mode_models_hub_v0161_before:
    "Model, routing, and gateway preferences were split across separate pages, Labs surfaces could leak into Everyday Mode, and global Wrapped banners and Review Cards added visual noise.",
  node_everyday_mode_models_hub_v0161_after:
    "Manage Models, Routing, and Unified Gateway from one hub, isolate Labs strictly in Everyday Mode, open Data & Migration with null-manifest import guards, hide Pulse and Moments from Everyday navigation and search, and retire global Wrapped banners and Review Cards.",
  node_agent_activity_loading_ring_v0161_title:
    "Dynamic Agent Activity Loading Ring and Room resilience",
  node_agent_activity_loading_ring_v0161_summary:
    "Render a real-time Agent Activity Loading Ring in the sidebar and Room status bar for active shell and Python runs, alongside broad null-safety guards across chat, search, and Tower.",
  node_agent_activity_loading_ring_v0161_before:
    "Running shell commands or Python scripts gave little live ambient motion in the Room rail, and malformed runtime or search payloads could trigger unexpected UI edge cases.",
  node_agent_activity_loading_ring_v0161_after:
    "See live activity rings whenever an assistant runs shell or Python tasks, while null guards protect runtime models, labels, reasoning efforts, reactions, display names, run-status agents, goal objectives, search nil slices, Tower unknown states, and Moments ref locks.",
  node_ops_canvas_workflow_templates_v0161_title:
    "Ops Canvas workflow templates, review breaker, and risk-tiered diff",
  node_ops_canvas_workflow_templates_v0161_summary:
    "Deliver the TeamHub Phase 3 Ops Canvas contract with declarative .linger-workflow.yaml templates, a you_review send-back circuit breaker, deterministic risk-tiered diffs, and Web zone popover hardening.",
  node_ops_canvas_workflow_templates_v0161_before:
    "Multi-step agent workflows lacked declarative YAML templates, bounded human review send-back loops, and deterministic risk-tiered diffing, while handoffs faced TOCTOU and cross-account edge risks.",
  node_ops_canvas_workflow_templates_v0161_after:
    "Ships the TeamHub Phase 3 engine and OpenAPI contract for .linger-workflow.yaml templates, node-level review send-back circuit breakers, deterministic ExportWorkflow/DiffWorkflow, and handoff TOCTOU/approval-swap/cross-account/revoked-source fixes, plus Web zone context popover, mobile count, and docked sidebar diff hardening.",
  node_meeting_call_detector_focus_voice_v0161_title:
    "Zero-recording OS meeting call detector and focus-safe voice window",
  node_meeting_call_detector_focus_voice_v0161_summary:
    "Add Desktop metadata-only OS meeting call detection across macOS, Windows, and Linux with a 5-second auto-capture countdown, focus-safe floating voice window, lock-screen pause, and Win11 PS5.1/UWP liveness.",
  node_meeting_call_detector_focus_voice_v0161_before:
    "Starting meeting notes meant remembering to trigger capture manually, and floating voice windows could steal focus from active calls or keep polling on locked screens.",
  node_meeting_call_detector_focus_voice_v0161_after:
    "Ships the Desktop runtime call detector and Wave 2 Section B3 IPC contract reading only microphone usage and process metadata (never audio), honoring Do Not Disturb and excluded apps with a 5-second countdown, non-focus-stealing voice window, lock-screen pause, teardown cancellation, and Win11 PowerShell 5.1/UWP fixes.",
  node_win11_sandbox_execute_security_v0161_title:
    "Windows 11 sandbox execute-rights recovery and security hardening",
  node_win11_sandbox_execute_security_v0161_summary:
    "Preserve Windows execute rights and DACL inheritance with fail-closed rollback during sandbox sealing, enable safe .cmd/.bat editor launching, and harden NTFS links, paths, and Computer Use blocklists.",
  node_win11_sandbox_execute_security_v0161_before:
    "Sandbox sealing on Windows 11 could strip execute rights and ACL inheritance so local runtimes and CLI tools failed with Access is denied, while .cmd/.bat wrappers and NTFS link races lacked unified guards.",
  node_win11_sandbox_execute_security_v0161_after:
    "Local agent runtimes, CLI tools, and desktop tasks launch cleanly on Windows 11 with preserved execute rights and fail-closed rollback; Desktop safely launches .cmd/.bat editors in openInApp; and daemon/CLI harden NTFS junctions, hardlinks, ADS, reserved names, serialized CUA blocklist saves, union-all Linux/Windows target checks, file-replace retries, and wildcard fallbacks.",
  node_local_models_abort_omlx_hardening_v0161_title:
    "End-to-end local inference aborts and oMLX/daemon lifecycle hardening",
  node_local_models_abort_omlx_hardening_v0161_summary:
    "Propagate inference aborts across Pi, gateway proxies, oMLX, and multimodal workers while hardening oMLX stall detection, cancel-unload fencing, deferred upgrades, and Air-Gap cache isolation.",
  node_local_models_abort_omlx_hardening_v0161_before:
    "Stopping a local run could leave downstream oMLX or audio/OCR workers running, long generations risked false stall detections, and engine upgrade or unload transitions could race.",
  node_local_models_abort_omlx_hardening_v0161_after:
    "Propagates aborts end-to-end across Pi, gateway proxies, oMLX, and speech/ONNX workers; separates oMLX wall-clock age from stall idle age with turn rollover, bounded async loads, cancel-unload fencing, and ReadyTimeout; serializes deferred upgrades, close transitions, and warmup unloads; isolates Air-Gap caches; and fixes probe retries, handle/goroutine leaks, and unavailable-runtime reporting.",
  node_cli_mcp_perf_upstream_sync151_v0161_title:
    "CLI/MCP fail-closed hardening, backend speed, and 151st upstream sync",
  node_cli_mcp_perf_upstream_sync151_v0161_summary:
    "Land the 151st upstream sync (PR #2651) at 51527e474, enforce fail-closed MCP --read-only, capability receipts, skills preflight, and run-comm bridge checks, and accelerate TeamHub, VaultMirror, and IM channels.",
  node_cli_mcp_perf_upstream_sync151_v0161_before:
    "Read-only MCP sessions, local run-comm bridges, and connected-app tool lookups had edge gaps, while high-volume room status, VaultMirror, webhook redaction, and IM channel loops carried avoidable overhead.",
  node_cli_mcp_perf_upstream_sync151_v0161_after:
    "Integrates upstream 51527e474 in the 151st upstream sync (PR #2651), enforces MCP --read-only, hardened invoke_capability parsing/receipts, fail-closed skills preflight, and run-comm auto-allow checks, parallelizes connected-app tool search with schema caching, eliminates room run-status seq scans and N+1 loops, prefilters webhook redaction, and bounds VaultMirror, auto-sync, Matrix, DingTalk, and Mattermost lifecycles.",
  node_airgap_browser_sandbox_durability_v0161_title:
    "Air-Gap voice isolation, cookie & Claude sandbox sealing, and recovery",
  node_airgap_browser_sandbox_durability_v0161_summary:
    "Enforce OpenAI Live Air-Gap, harden browser-env cookies and Claude OS sandbox sealing, add atomic crash-safe memory JSON recovery, and tighten Desktop update, SSE, wiki, and meeting boundaries.",
  node_airgap_browser_sandbox_durability_v0161_before:
    "Live voice sessions, isolated browser cookies, Claude settings directories, memory JSON files, and concurrent desktop update or wiki rollback paths still carried subtle isolation and crash-recovery edges.",
  node_airgap_browser_sandbox_durability_v0161_after:
    "Blocks OpenAI Live under Air-Gap and closes voice leaks, enforces PSL and RFC 6265bis __Host-/__Secure- cookie rollback rules, seals .claude/settings.json in the OS sandbox, recovers memory JSON atomically, bounds terminal SSE streams and CUA takeover fuses, hardens Desktop update IPC locks, Drop-Folder fences, wiki rollbacks, Chaos R7 payloads, meeting templates, and the 24h approval pause ceiling.",
  node_android_native_ux_privacy_wave_v0161_title:
    "Android native UX, lock-screen privacy, and mobile core hardening",
  node_android_native_ux_privacy_wave_v0161_summary:
    "Deliver Android Phase 3 and Phase 4 flagship native UX with lock-screen redaction, direct reply/auth approvals, Quick Settings tile, secure Share Target, OLED black, foldables, and shared mobile core fixes.",
  node_android_native_ux_privacy_wave_v0161_before:
    "Android notifications exposed details on locked screens, sharing content lacked a safe preview-first flow, and tablets, foldables, OLED displays, and background Briefings lacked native ergonomics.",
  node_android_native_ux_privacy_wave_v0161_after:
    "On Android, adds lock-screen privacy redaction, direct reply and authenticated notification approvals, Quick Settings voice tile, adaptive shortcuts, predictive back, IME nested scroll, preview-first Share Target (never auto-sending), OLED true-black theme, foldable split layouts, background Briefing playback, and Chaos R8 security fixes; shared mobile core hardens deep-link parsing, cumulative memory leases, paused model lifecycles, and verified RPC caching.",
  node_ci_guard70_release_hardening_v0161_title:
    "CI infrastructure hardening, sharded web lint, and Guard 70 ratchet",
  node_ci_guard70_release_hardening_v0161_summary:
    "Shard @linger/web ESLint to defeat 6 GiB V8 OOMs, add the Guard 70 anti-regression ratchet, fix macOS 26 hdiutil DMG detach and packaged smoke daemon injection, and deflake cross-OS CI suites.",
  node_ci_guard70_release_hardening_v0161_before:
    "Single-process web linting could exhaust 6 GiB V8 heap, macOS 26 DMG detach could fail with ENOENT, and 4-vCPU CI contention caused intermittent flakes across Go, desktop, mobile, and Playwright suites.",
  node_ci_guard70_release_hardening_v0161_after:
    "Runs @linger/web ESLint across disjoint worker shards, enforces Guard 70 over netguard/Hub, DSH, and CLI tools, passes LINGER_COMPUTER_DAEMON into packaged installer smoke runs, detaches macOS DMGs by hdiutil device entry, restores Windows 11 LF/test portability, and eliminates flakes across QuickJS, SSE, Go race, localmodels, Relay E2E, and Playwright MCP suites.",
  node_personal_pulse_v2_ui_v0162_title:
    "Personal Pulse v2 human-language UI and Wiki decoupling",
  node_personal_pulse_v2_ui_v0162_summary:
    "Revamp Moments, Ideas, and Goals into a calm human-language v2 UI, decouple Wiki DreamCurationCard from Personal Pulse, and serialize RecordMomentClue writes with advisory locks.",
  node_personal_pulse_v2_ui_v0162_before:
    "Personal Pulse still exposed system-centric card states, coupled curation cards into Wiki views, and lacked input validation and advisory-lock serialization on concurrent clue writes.",
  node_personal_pulse_v2_ui_v0162_after:
    "Browse Moments, Ideas, and Goals in plain human language with decoupled Wiki DreamCurationCard surfaces (PR #3016), while TeamHub validates RecordMomentClue payloads and serializes writes via PostgreSQL advisory locks (PR #3053).",
  node_voice_vocab_wiki_languages_ui_v0162_title:
    "Voice personal vocabulary, read-only Wiki import, and decoupled languages",
  node_voice_vocab_wiki_languages_ui_v0162_summary:
    "Ship the Anarlog Wave 1 A2 Voice Settings UI for personal vocabulary management, read-only Personal Wiki term import, and independent spoken versus summary languages.",
  node_voice_vocab_wiki_languages_ui_v0162_before:
    "Personal voice vocabulary and independent spoken/summary language controls existed only as frozen backend contracts without an interactive Voice Settings interface.",
  node_voice_vocab_wiki_languages_ui_v0162_after:
    "Manage personal terms directly in Settings › Voice, review and import read-only Personal Wiki term suggestions without altering Wiki pages, and set spoken capture language independently from summary output language (PR #2971).",
  node_live_studio_tower_60fps_camera_v0162_title:
    "Live Studio 3D Agent Tower adaptive 60fps frame budget and 2D/3D camera polish",
  node_live_studio_tower_60fps_camera_v0162_summary:
    "Optimize Live Studio 3D Agent Tower with an adaptive 60/30/12/6fps frame budget (targeting 60fps during interaction and stepping down when idle), geometry and nameplate caching, backdrop lifecycle cleanup, and smoother 2D-to-3D camera transitions.",
  node_live_studio_tower_60fps_camera_v0162_before:
    "Complex 3D Agent Tower scenes could drop frames during camera pans, retain idle backdrop work, and feel abrupt when switching between 2D and 3D viewpoints.",
  node_live_studio_tower_60fps_camera_v0162_after:
    "Keep Live Studio 3D Agent Tower responsive with an adaptive 60/30/12/6fps frame budget that targets 60fps during interaction and steps down automatically when ambient, idle, or blurred, alongside cached geometries and nameplates, clean backdrop teardown when inactive, and calibrated 2D/3D camera easing (PR #3051).",
  node_calm_motion_undo_trash_lookaround_v0162_title:
    "Cross-platform calm motion, hover-paused Undo, steady Trash badge, and Look Around wrap",
  node_calm_motion_undo_trash_lookaround_v0162_summary:
    "Pause Undo toast countdowns on hover or focus, unify reduced-motion behavior across Web, Desktop, Android, and iOS, keep Library actions steady when Trash counts change, and prevent Look Around control squeeze.",
  node_calm_motion_undo_trash_lookaround_v0162_before:
    "Actionable Undo toasts could expire while hovering or be displaced by passive notices, Trash badge changes shifted Library header actions, and narrow two-column Look Around cards squeezed agent names.",
  node_calm_motion_undo_trash_lookaround_v0162_after:
    "Hover or focus to pause Undo timers with actionable-toast priority and responsive reduced-motion handling across Web, Desktop, Android, and iOS (PR #3068), keep Library header actions steady as Trash counts update (PR #3078), and wrap Look Around controls cleanly before agent names clip (PR #3069).",
  node_mcp_diagnosis_sponsor_confirm_v0162_title:
    "Human-readable missing MCP diagnosis bar and fail-closed Sponsor skill confirmation",
  node_mcp_diagnosis_sponsor_confirm_v0162_summary:
    "Surface a plain-language missing-MCP diagnosis bar inside Room Chat alongside a fail-closed Sponsor skill publish and install confirmation card, with memoized summaries and collision-safe server IDs.",
  node_mcp_diagnosis_sponsor_confirm_v0162_before:
    "Missing MCP tool servers surfaced as raw runtime errors without clear remediation, and Sponsor skill publish or install approvals lacked a dedicated fail-closed confirmation card.",
  node_mcp_diagnosis_sponsor_confirm_v0162_after:
    "Explain missing MCP tools directly in Room Chat and guard Sponsor skill publish/install approvals behind a fail-closed confirmation card (PR #2736), memoize per-run diagnosis summaries (PR #2970), and prevent server_id collisions, 64-char suffix overflows, and post-truncation retry drift (PR #3006).",
  node_html_workbench_channel_dock_v0162_title:
    "HTML preview workbench private MessageChannel, standalone CSP, and docked sidebar actions",
  node_html_workbench_channel_dock_v0162_summary:
    "Isolate HTML artifact preview messaging over a private MessageChannel with standalone CSP srcDoc, modal Escape handling, single-pin saving, and docked sidebar action controls.",
  node_html_workbench_channel_dock_v0162_before:
    "HTML preview sandboxes relied on shared window messaging and could float or obscure sidebar preview actions while reviewing long artifacts.",
  node_html_workbench_channel_dock_v0162_after:
    "Route HTML workbench sandbox communication over a dedicated private MessageChannel with standalone CSP srcDoc, clean modal Escape handling, and single-pin saves (PR #2935), while docking sidebar artifact actions cleanly during workbench previews (PR #2969).",
  node_library_gallery_cli_parity_v0162_title:
    "Library Image Gallery UI-CLI parity and permission-scoped restore-all",
  node_library_gallery_cli_parity_v0162_summary:
    "Bring full teamhub CLI parity to the Library Image Gallery across TeamHub, contracts, and CLI commands, and scope Web gallery restore-all strictly to accessible active items.",
  node_library_gallery_cli_parity_v0162_before:
    "Library Image Gallery management was Web-only without matching teamhub CLI commands, and bulk restore-all needed tighter per-item accessibility scoping.",
  node_library_gallery_cli_parity_v0162_after:
    "Inspect, organize, and manage Library Image Gallery items from teamhub CLI with full OpenAPI contract parity (PR #2959), and confine Web gallery restore-all strictly to accessible active items (PR #3005).",
  node_desktop_dictation_win11_uia_cli_v0162_title:
    "Desktop dictation capsule zh-CN layout and Windows 11 DirectShow, UIA, and CLI wrapper hardening",
  node_desktop_dictation_win11_uia_cli_v0162_summary:
    "Polish Desktop global dictation capsule zh-CN layout and lifecycle while hardening Windows 11 DirectShow capture, persistent DPAPI-sealed UIA focus probes, and Windows CLI wrapper scripts.",
  node_desktop_dictation_win11_uia_cli_v0162_before:
    "Desktop global dictation capsule clipped Chinese labels, while Windows 11 users could hit DirectShow FFmpeg device-prefix mismatches, slow UIA cold starts, or broken CLI launchers on paths with % or CJK characters.",
  node_desktop_dictation_win11_uia_cli_v0162_after:
    "Refines Desktop dictation capsule zh-CN layout and lifecycle alongside Win11 DirectShow device selection and modern FFmpeg prefix parsing (PR #2957, #3007), adds a persistent UTF-8 Windows UIA probe worker with DPAPI-sealed assembly caching (PR #3055, #3071), and hardens Windows NSIS/cmd CLI wrappers against % expansion, DelayedExpansion hijack, and CJK codepage mismatches (PR #2851, #3064).",
  node_chaos_qa_r10_security_resilience_v0162_title:
    "Chaos QA R10 cross-surface security and resilience hardening",
  node_chaos_qa_r10_security_resilience_v0162_summary:
    "Close Chaos QA R10 findings across Privacy Airlock Strict mode, mobile relay pinning, Android World Radio transport, Windows/Linux daemon sandboxes, TeamHub skill/git guards, and Web submit locks.",
  node_chaos_qa_r10_security_resilience_v0162_before:
    "Adversarial Chaos QA R10 probing uncovered strict-mode Airlock bypass vectors, mobile relay/VPN pairing edge cases, OS-specific path and symlink boundary gaps, and unguarded Web control clicks.",
  node_chaos_qa_r10_security_resilience_v0162_after:
    "Closes Privacy Airlock Strict-mode 4-vector bypasses (PR #3076), hardens ComputeMesh 24 GiB UMA/VRAM headroom and Game-Mode recovery (PR #3060), fixes shared mobile/Android/iOS/Web relay pin, loopback, companion UI, Termux, and VPN pair URI bugs (PR #3075) plus Android World Radio HTTPS/DNS/Air-Gap transport (PR #3021), guards Web telemetry and in-flight submit locks (PR #3059, #3052), and tightens Windows DACL/path/junction, Linux Landlock, ExternalGatewayProxy, and TeamHub allowed-tools/ServerFallback boundaries (PR #3017, #3074, #3054, #2966, #3058, #3079, #3072).",
  node_standalone_gateway_setup_launch_v0163_title:
    "Standalone local model gateway direct launch from first-run setup",
  node_standalone_gateway_setup_launch_v0163_summary:
    "Launch the Desktop standalone local model gateway directly from first-run setup using the bundled runtime, verifying status before Start/Stop and retaining last-confirmed sharing settings across disconnects.",
  node_standalone_gateway_setup_launch_v0163_before:
    "Choosing standalone local model gateway during Desktop first-run setup could fail without a workspace or system Node.js, and temporary disconnects could blank sharing settings.",
  node_standalone_gateway_setup_launch_v0163_after:
    "Uses the Desktop bundled runtime so first-run setup launches the standalone local model gateway directly without creating a workspace or installing Node.js, checks live status before offering Start or Stop, and keeps last-confirmed sharing settings visible during brief disconnects (PR #3087).",
  node_localmedia_binding_cua_memory_atomic_v0163_title:
    "Local media computer_id binding, Windows CUA launcher guards, and atomic memory I/O",
  node_localmedia_binding_cua_memory_atomic_v0163_summary:
    "Bind all TeamHub local media endpoints to computer_id, harden Windows CUA indirect launchers and read-only hardlink checks, enforce single-link atomic memory writes, and reclaim failed Skill blobs.",
  node_localmedia_binding_cua_memory_atomic_v0163_before:
    "Local media routing, Windows CUA indirect script launchers, memory file handles under concurrent link races, and failed Skill publish staging blobs left narrow cross-boundary gaps.",
  node_localmedia_binding_cua_memory_atomic_v0163_after:
    "Enforces computer_id gateway binding across all TeamHub local media endpoints (PR #3085), hardens Windows CUA indirect launchers/run_script and EvaluateReadOnlySweep hardlink checks (PR #3082), enforces single-link bigint handle reads, ADS guards, verified atomic writes, and fail-closed locks in node-services memory (PR #3081), and reclaims staged TeamHub Skill publish blobs on terminal failure (PR #3073).",
  node_standalone_gateway_mode_readiness_v0164_title:
    "Standalone gateway confirmed-mode actions, Air-Gapped retry, and zero-shift toolbar",
  node_standalone_gateway_mode_readiness_v0164_summary:
    "Gate Desktop standalone gateway mode actions on confirmed gateway mode and the Air-Gapped switch independently on confirmed Air-Gapped state, auto-retry failed reads or missed startup updates on visible polls, and keep toolbar controls steady.",
  node_standalone_gateway_mode_readiness_v0164_before:
    "Opening the Desktop standalone gateway console could briefly show full-workspace return buttons before mode confirmation, allow premature Air-Gapped toggles, miss a late startup notification, or shift toolbar buttons as readings loaded.",
  node_standalone_gateway_mode_readiness_v0164_after:
    "In Desktop gateway.html, setup and exit mode actions wait for confirmed gateway mode while the Air-Gapped switch independently waits for confirmed Air-Gapped state; visible polls automatically retry failed reads and unsettled startup controls while honoring live events over stale replies, and reserved toolbar space keeps buttons steady as readings load (commits 6cbe0743, c07a2d67).",
  node_win11_mcpproxy_shadowgit_probe_v0164_title:
    "Windows mcpproxy stdio allowlist and Win11 shadow-git / lookaroundprobe cancel hardening",
  node_win11_mcpproxy_shadowgit_probe_v0164_summary:
    "Enforce Windows stdio env blocklists, key deduplication, and strict command allowlists in mcpproxy while hardening Win11 shadow-git EOL/env handling and lookaroundprobe concurrent cancellation.",
  node_win11_mcpproxy_shadowgit_probe_v0164_before:
    "Windows stdio MCP proxies risked case-variant environment injection or lax executable matching, while Win11 shadow-git checkpoints and Look Around probes faced EOL, environment, and cancellation races.",
  node_win11_mcpproxy_shadowgit_probe_v0164_after:
    "Tightens Windows mcpproxy stdio environment blocklists, case-insensitive key deduplication, and strict executable allowlists (PR #3086), and hardens Win11 shadow-git EOL/env normalization alongside lookaroundprobe concurrency and cancellation safety (PR #3083).",
  node_standalone_gateway_live_language_v0165_title:
    "Standalone gateway in-place language switching, focus stability, and full changelog test coverage",
  node_standalone_gateway_live_language_v0165_summary:
    "Switch between English and Simplified Chinese in place inside Desktop standalone gateway Quick Settings, syncing the console and title bar live while keeping panel state, search text, listener uptime, and keyboard focus intact.",
  node_standalone_gateway_live_language_v0165_before:
    "Switching languages in the Desktop standalone gateway reloaded the console and title bar, dropping keyboard focus, current panel or search state, and active view continuity.",
  node_standalone_gateway_live_language_v0165_after:
    "In Desktop gateway.html and window-manager.ts, Quick Settings switches between English and Simplified Chinese in place across both the console and title bar while keeping the active panel, search query, and listener state running, re-masking any revealed key, rendering hidden lists on demand, and holding keyboard focus and selected state on the rendered language across rapid or retried switches; changelog.test.ts also verifies release history beyond the latest 20 releases (PR #3129, commits 549ebf8b, 1884c351).",
  node_standalone_gateway_theme_airgap_sync_v0166_title:
    "Standalone gateway independent themes, Pure Black lock, and unified Air-Gapped Mode labels",
  node_standalone_gateway_theme_airgap_sync_v0166_summary:
    "Remember standalone gateway and full workspace themes independently so title bar and page match on restart, preserve true Pure Black under OS Dark Mode, keep rapid Quick Settings switches responsive with rollback on failed save, and unify Air-Gapped Mode naming.",
  node_standalone_gateway_theme_airgap_sync_v0166_before:
    "Reopening the standalone gateway could mismatch title-bar and page themes or let OS Dark Mode override Pure Black, rapid theme toggles risked losing focus or stale saves, and the sidebar always showed a stale Local Only notice.",
  node_standalone_gateway_theme_airgap_sync_v0166_after:
    "Persists standalone gateway and full workspace appearance separately so the title bar and gateway page match on restart; scopes OS dark media queries to :root:not([data-theme]) so Pure Black stays true #000000 (title bar #07080a) under system Dark Mode; applies rapid Quick Settings theme toggles immediately while preserving keyboard focus and restoring the prior selection if the final save fails; and unifies toolbar and Quick Settings Air-Gapped Mode wording while removing the always-on sidebar Local Only notice (PR #3177, commit 7f5659ef).",
  node_self_hosted_models_reuse_vlm_recovery_v017_title:
    "Self-hosted model discovery, read-only directory reuse, and safe VLM fallback",
  node_self_hosted_models_reuse_vlm_recovery_v017_summary:
    "Discover and connect self-hosted model endpoints directly in Settings › Models, reuse existing read-only local model folders without copying weights, and recover cleanly to text-only mode if vision loading fails.",
  node_self_hosted_models_reuse_vlm_recovery_v017_before:
    "Connecting self-hosted inference endpoints required manual configuration, reusing an existing local model directory risked duplicating multi-gigabyte weights, and vision-encoder failures could block text chat.",
  node_self_hosted_models_reuse_vlm_recovery_v017_after:
    "Auto-discovers self-hosted endpoints with isolated routing and separate BYOK/self-hosted queues (PR #2866, commit 6028f591), mounts read-only local model folders without duplicating files, and automatically recovers to text-only mode when VLM loading fails (PR #3350).",
  node_omlx_wave2_sampling_bench_idle_ttl_v017_title:
    "Apple silicon oMLX Wave 2 runtime, >64K compaction, LoRA, bench SSE, and idle TTL",
  node_omlx_wave2_sampling_bench_idle_ttl_v017_summary:
    "Upgrade the Apple silicon macOS oMLX runtime with model-family sampling, thinking-depth controls, >64K local compaction, cache maintenance, Metal OOM recovery, streaming benchmarks, per-request LoRA, aliases, and per-model idle TTL.",
  node_omlx_wave2_sampling_bench_idle_ttl_v017_before:
    "Local oMLX runs lacked model-family sampling presets, smooth >64K compaction, cache probing, streaming throughput benchmarks, per-request LoRA or aliases, and per-model idle unloading caps.",
  node_omlx_wave2_sampling_bench_idle_ttl_v017_after:
    "On Apple silicon macOS, adds family sampling profiles, thinking gears, and >64K local compaction (PR #3108); smart selection, cache probe/maintenance, speculative guardrails, and Metal OOM recovery (PR #3164); live bench SSE, per-request LoRA, model aliases, and multimodal embeddings (PR #3278); per-model idle TTL and JIT LRU caps (PR #3302); plus auxiliary pin retry, SSE/overflow, and cross-OS loopback probe hardening (PR #3304, #3342, #3231, #3273).",
  node_memory_arbiter_24gb_lan_offload_v017_title:
    "24 GB local memory arbiter, <100ms task-tier failover, and verified LAN peer offload",
  node_memory_arbiter_24gb_lan_offload_v017_summary:
    "Coordinate chat, voice, and multimodal workloads under a centralized 24 GB local memory arbiter with event-driven <100ms task-tier failover and verified LAN ComputeMesh peer offload when local compute is busy.",
  node_memory_arbiter_24gb_lan_offload_v017_before:
    "Concurrent local chat, speech, and image/video jobs could contend for 24 GB unified memory without centralized lease admission or automatic failover to a verified LAN peer.",
  node_memory_arbiter_24gb_lan_offload_v017_after:
    "Enforces centralized 24 GB unified-memory lease admission with worker completion fences and hardened Darwin/multimodal budget guards (PR #3179, #3167, #3308, #3368), adds event-driven <100ms task-tier yield failover in hybrid-router (PR #3298, #3329), and offloads contended requests to verified LAN ComputeMesh peers with loopback and host-NIC SSRF guards (PR #3294, #3343, #3387).",
  node_privacy_airlock_loopback_strict_hardening_v017_title:
    "Privacy Airlock live loopback fallback and cross-transport Strict hardening",
  node_privacy_airlock_loopback_strict_hardening_v017_summary:
    "Wire live fail-closed loopback local fallback for Privacy Airlock with monotonic security-posture floors, cold-start Air-Gap protection, formal TLA+ Strict-mode verification, and bounded scanner hardening across all transports.",
  node_privacy_airlock_loopback_strict_hardening_v017_before:
    "Privacy Airlock lacked a live fail-closed loopback local fallback when cloud egress was blocked, and adversarial Strict-mode probing exposed multi-transport parser and regex CPU-amplification edges.",
  node_privacy_airlock_loopback_strict_hardening_v017_after:
    "Routes blocked requests through a live fail-closed loopback local fallback enforcing monotonic host security posture (PR #3281, #3344, #3351), seals cold-start Air-Gap egress (PR #3295), adds a TLA+ Privacy Airlock Strict model with Go trace crosschecks (PR #3244), and closes residual Strict-mode bypasses across all 5 transports while cutting code-identifier false positives and capping scanner CPU (PR #3101, #3180, #3229, #3245, #3280, #3299, #3330, #3361, #3372, #3385).",
  node_local_plugins_ecosystem_v017_title:
    "Desktop local plugin architecture for runtimes, OAuth MCP, skills, and channels",
  node_local_plugins_ecosystem_v017_summary:
    "Import owner-approved local plugin archives on Desktop to extend local agent runtimes, owner-initiated OAuth MCP connectors, CLI skills, and private messaging channels while keeping credentials strictly local.",
  node_local_plugins_ecosystem_v017_before:
    "Extending LingerX with custom local agent runtimes, OAuth-backed MCP connectors, CLI skills, or private messaging channels required hardcoded integrations rather than owner-approved local packages.",
  node_local_plugins_ecosystem_v017_after:
    "Imports local plugin archives on Desktop behind explicit owner confirmation and manages them in Settings › Plugins, supporting local runtimes, owner-OAuth MCP connectors, CLI skills, and private channels with credentials kept strictly on-device (PR #2866, commit 3b819d70).",
  node_mcp_tools_baseline_owner_approval_v017_title:
    "MCP tools/list baseline verification and Tier C owner approval",
  node_mcp_tools_baseline_owner_approval_v017_summary:
    "Persist cryptographic MCP tools/list baseline digests with fail-closed drift detection so first-time activation or unexpected high-risk tool changes require explicit owner approval.",
  node_mcp_tools_baseline_owner_approval_v017_before:
    "External MCP servers could silently change or shadow advertised tool definitions between sessions without baseline digest verification or an explicit owner review gate.",
  node_mcp_tools_baseline_owner_approval_v017_after:
    "Persists MCP tools/list baseline digests with fail-closed drift guards and Tier C owner approval in Settings › MCP and Room Chat (PR #3239), while closing JSON-RPC multi-frame SSE, cursor-page provenance, tool-shadowing, persisted Reject, and malformed-baseline UI edges (PR #3336, #3371, #3388).",
  node_desktop_point_chat_recapture_quick_panel_v017_title:
    "Desktop Point & Chat region recapture and multi-display Quick Panel",
  node_desktop_point_chat_recapture_quick_panel_v017_summary:
    "Upgrade Desktop Point & Chat with one-click region recapture or reselection and in-memory Before/After comparison, plus multi-display Quick Panel placement with automatic disconnect fallback.",
  node_desktop_point_chat_recapture_quick_panel_v017_before:
    "Point & Chat required starting a brand-new capture to re-check an updated screen region, and Quick Panel lacked multi-monitor placement modes or safe fallback when an external display disconnected.",
  node_desktop_point_chat_recapture_quick_panel_v017_after:
    "Desktop-only Point & Chat recaptures the same region or reselects a new one with in-memory Before/After comparison, while Quick Panel follows the cursor, focused window, or a pinned display with automatic fallback and intact drafts, plus display-menu overlap, null-display, and recapture lock fixes (PR #3216, #3391).",
  node_usage_insights_cache_heatmap_quota_v017_title:
    "Usage insights: prompt-cache countdown, 53-week heatmap, and opt-in sidebar quota",
  node_usage_insights_cache_heatmap_quota_v017_summary:
    "Add an honest prompt-cache expiry countdown in Room Chat, a 53-week activity heatmap and token composition view in Settings › System, and an opt-in sidebar quota tail.",
  node_usage_insights_cache_heatmap_quota_v017_before:
    "Users could not tell when an active prompt cache window was about to expire, lacked a long-horizon weekly activity heatmap, and had no optional compact quota indicator in the sidebar.",
  node_usage_insights_cache_heatmap_quota_v017_after:
    "Displays an honest prompt-cache expiry countdown beside the chat composer, renders a 53-week activity heatmap and 5-way token composition card in Settings › System, and offers an opt-in sidebar quota tail disabled by default until enabled (PR #2735).",
  node_library_meetings_full_cli_parity_v017_title:
    "Full CLI parity for Library and Anarlog Meeting Workspace",
  node_library_meetings_full_cli_parity_v017_summary:
    "Bring full teamhub CLI parity to Library (search, storage summary, trash) and Meeting Workspace (memos, transcript edits, speakers, idempotent hide, and on-demand regeneration of unavailable summaries).",
  node_library_meetings_full_cli_parity_v017_before:
    "Library search, storage summary, trash management, and Meeting Workspace memos, transcript revisions, speaker edits, and unavailable summary regeneration were only partially accessible from the CLI.",
  node_library_meetings_full_cli_parity_v017_after:
    "Exposes full Library search, storage summary, and trash operations in teamhub CLI (PR #3348) alongside Meeting Workspace memos, transcript revisions, speakers, and idempotent hide (PR #3123, #3226), plus Web and CLI regeneration of unavailable meeting summaries (PR #2866, commit 6f15777b).",
  node_localvault_search_modes_routines_preflight_v017_title:
    "Local Vault filename vs. content search and automation preflight drafts",
  node_localvault_search_modes_routines_preflight_v017_summary:
    "Distinguish Local Vault filename search from indexed content search with explicit index-absent status, and add automation preflight dependency checks with local disabled draft preservation.",
  node_localvault_search_modes_routines_preflight_v017_before:
    "Local Vault search blended filename and content queries without signaling an absent index, and editing scheduled automations lacked preflight dependency checks or local draft saving while disabled.",
  node_localvault_search_modes_routines_preflight_v017_after:
    "Separates Local Vault filename and indexed content search with honest index-absent degradation and Win11 pagination/path fixes (PR #3192, #3288), while scheduled automations run preflight dependency checks and preserve local disabled drafts before activation (PR #3152).",
  node_another_me_top_right_notice_canvas_60fps_v017_title:
    "Another Me top-right arrival card and Live Studio 2D 60fps viewport",
  node_another_me_top_right_notice_canvas_60fps_v017_summary:
    "Default Another Me arrival notices to a configurable top-right card, localize pinned chat titles for clearer sidebars, and optimize Live Studio 2D Ops Canvas viewport rendering, trackpad gestures, and scoped SSE sync.",
  node_another_me_top_right_notice_canvas_60fps_v017_before:
    "Another Me arrival alerts occupied fixed bottom-edge space without position preference, pinned titles could appear unlocalized, and dense 2D Ops Canvas graphs dropped frames during trackpad zoom and pan.",
  node_another_me_top_right_notice_canvas_60fps_v017_after:
    "Defaults Another Me arrival notices to a top-right card with a position selector in Settings › General (PR #3171), localizes pinned chat titles with clearer sidebar typography (PR #3392), and upgrades Live Studio 2D Ops Canvas with a 60fps viewport engine, smoother trackpad pan/zoom, and scoped SSE live sync (PR #3050).",
  node_doc_preview_origin_staged_shell_updates_v017_title:
    "Isolated HTTP document preview origin and quit-time staged shell updates",
  node_doc_preview_origin_staged_shell_updates_v017_summary:
    "Serve document HTML previews from a dedicated isolated HTTP origin with hardened headers and native web previews, and persist staged Desktop shell updates across restarts to apply cleanly on explicit quit.",
  node_doc_preview_origin_staged_shell_updates_v017_before:
    "HTML previews needed stronger cross-origin isolation, native web previews lacked localized retry and progress polish, and staged Desktop shell updates could be lost across restarts or collide with active runtime proxies.",
  node_doc_preview_origin_staged_shell_updates_v017_after:
    "Isolates document HTML previews on a dedicated HTTP origin with strict headers and CORS (PR #2866 commit 4bb103e2, PR #3210), hardens native web preview errors and protocol gating (PR #3249), persists staged Desktop shell updates across restarts to apply on quit including macOS Cmd+Q confirmation (PR #2866 commit 38a5ca92, fail-closed proxy guard PR #3126), and verifies Windows staged updater SHA-256, Ed25519, Authenticode, and zip bijection (PR #3214, #3223, #3269).",
  node_mobile_pulse_brief_vocab_wiki_v017_title:
    "Android & iOS Personal Pulse Today's Brief, Personal Vocabulary, and Wiki import",
  node_mobile_pulse_brief_vocab_wiki_v017_summary:
    "Launch Personal Pulse Today's Brief with interactive curation and undo protection across Android and iOS, alongside mobile Personal Vocabulary management, read-only Personal Wiki import, and decoupled voice languages.",
  node_mobile_pulse_brief_vocab_wiki_v017_before:
    "Personal Pulse v2 Today's Brief, Personal Vocabulary editing, read-only Wiki term import, and independent spoken versus summary voice languages were available on Desktop and Web but not yet on native mobile apps.",
  node_mobile_pulse_brief_vocab_wiki_v017_after:
    "Delivers native Personal Pulse v2 Today's Brief across Mobile Gateway, Go CoreBridge, Android, and iOS with interactive curation and undo safety (PR #3228), plus mobile Personal Vocabulary, read-only Personal Wiki import, and decoupled spoken/summary voice languages (PR #3247).",
  node_mobile_edge_sse_streaming_offline_banner_v017_title:
    "Android & iOS on-device live token streaming and Android offline workspace banner",
  node_mobile_edge_sse_streaming_offline_banner_v017_summary:
    "Upgrade Android and iOS on-device AI to live loopback SSE token streaming with responsive cancellation and native model-family chat templates, plus Android offline workspace banner parity and iOS Briefing/APNs hardening.",
  node_mobile_edge_sse_streaming_offline_banner_v017_before:
    "Mobile on-device inference buffered full replies without live token-by-token streaming or snappy cancellation, and Android lacked an explicit offline workspace banner when disconnected.",
  node_mobile_edge_sse_streaming_offline_banner_v017_after:
    "Ships loopback SSE streaming and native model-family chat templates in shared mobile edgemodel (PR #3285), wires live streaming and cancel UX across Android and iOS with sanitized chat output (PR #3340, #3334), and adds Android OfflineWorkspaceBanner parity alongside iOS Briefing and APNs reliability fixes (PR #3100).",
  node_cross_device_computer_pin_withdrawal_scrub_v017_title:
    "Multi-computer target lock, offline draft retention, and zero-leak withdrawal scrub",
  node_cross_device_computer_pin_withdrawal_scrub_v017_summary:
    "Pin messages and retained offline drafts to a specific linked computer across Web, Desktop, Android, and iOS, and scrub withdrawn message quotes across drafts, outboxes, searches, attachments, and mobile SQLite caches.",
  node_cross_device_computer_pin_withdrawal_scrub_v017_before:
    "Users with multiple linked computers could not lock queued or offline drafts to a specific host, and withdrawing a message could leave stale quotes in drafts, queues, galleries, or mobile local caches.",
  node_cross_device_computer_pin_withdrawal_scrub_v017_after:
    "Adds paired-computer target disambiguation and offline draft retention across Web, Desktop, Android, and iOS (PR #3282, #3301), unifies 3-platform pair URI/QR validation (PR #3221), and scrubs retracted quotes and withdrawn queued messages consistently across drafts, outboxes, SQLite caches, search, previews, unreads, galleries, attachments, quiet wakes, reactions, and threads (PR #3219, #3284, #3275, #3339).",
  node_long_context_compaction_breaker_isolation_v017_title:
    "Constraint-safe compaction, outbound breaker alerts, visibility defense, and 152nd sync",
  node_long_context_compaction_breaker_isolation_v017_summary:
    "Preserve user constraints during long-context compaction with cooldown and 429 fallback, surface outbound breaker alerts with Retry-After timers, unify cross-stack visibility, and land the 152nd upstream sync.",
  node_long_context_compaction_breaker_isolation_v017_before:
    "Long-context compaction could drop active constraints or retry without cooldown, outbound denials lacked visible user alerts and Retry-After countdowns, and room/work-item visibility checks varied across surfaces.",
  node_long_context_compaction_breaker_isolation_v017_after:
    "Retains user constraints, masks bulky tool outputs, adds failure cooldown with manual retry and privacy-safe 429 fallback (PR #3211, #3341); halts the outbound breaker on explicit denial with alert banners and Retry-After timers (PR #3181, #3289, #3345); adds context-aware local MCP exposure, O(n) tool repair, and streamed large-file reads (PR #3287, #3174); unifies cross-stack visibility, strong ETag/206 attachment downloads, and the 152nd upstream sync at 3b819d702 (PR #3238, #3309, #3310, #3400, #3158, #3365, #3390, #2866).",
});

const nodeMessages: Record<string, Message<string>> = {
  ...evolutionAtlasMessages,
  ...atlasMilestoneMessages,
};

export type EvolutionAtlasMessageMap = typeof evolutionAtlasMessages;
export type EvolutionAtlasMessageKey = keyof EvolutionAtlasMessageMap;

export function epochTitleMessage(epochId: string) {
  switch (epochId) {
    case "genesis":
      return evolutionAtlasMessages.epochGenesisTitle;
    case "silicon":
      return evolutionAtlasMessages.epochSiliconTitle;
    case "airlock":
      return evolutionAtlasMessages.epochAirlockTitle;
    case "craft":
      return evolutionAtlasMessages.epochCraftTitle;
    default:
      return evolutionAtlasMessages.epochHorizonTitle;
  }
}

export function epochSubtitleMessage(epochId: string) {
  switch (epochId) {
    case "genesis":
      return evolutionAtlasMessages.epochGenesisSubtitle;
    case "silicon":
      return evolutionAtlasMessages.epochSiliconSubtitle;
    case "airlock":
      return evolutionAtlasMessages.epochAirlockSubtitle;
    case "craft":
      return evolutionAtlasMessages.epochCraftSubtitle;
    default:
      return evolutionAtlasMessages.epochHorizonSubtitle;
  }
}

export function lineageTitleMessage(lineageId: string) {
  switch (lineageId) {
    case "sovereignty":
      return evolutionAtlasMessages.lineageSovereigntyTitle;
    case "craft":
      return evolutionAtlasMessages.lineageCraftTitle;
    case "orchestration":
      return evolutionAtlasMessages.lineageOrchestrationTitle;
    case "workbench":
      return evolutionAtlasMessages.lineageWorkbenchTitle;
    case "knowledge":
      return evolutionAtlasMessages.lineageKnowledgeTitle;
    default:
      return evolutionAtlasMessages.lineageHorizonTitle;
  }
}

export function lineageTaglineMessage(lineageId: string) {
  switch (lineageId) {
    case "sovereignty":
      return evolutionAtlasMessages.lineageSovereigntyTagline;
    case "craft":
      return evolutionAtlasMessages.lineageCraftTagline;
    case "orchestration":
      return evolutionAtlasMessages.lineageOrchestrationTagline;
    case "workbench":
      return evolutionAtlasMessages.lineageWorkbenchTagline;
    case "knowledge":
      return evolutionAtlasMessages.lineageKnowledgeTagline;
    default:
      return evolutionAtlasMessages.lineageHorizonTagline;
  }
}

function nodeKeyPrefix(nodeId: string): string {
  return `node_${nodeId.replaceAll("-", "_")}`;
}

export interface NodeMessageGroup {
  readonly title: Message<string>;
  readonly summary: Message<string>;
  readonly before: Message<string>;
  readonly after: Message<string>;
}

export function getNodeMessages(nodeId: string): NodeMessageGroup {
  const prefix = nodeKeyPrefix(nodeId);
  return {
    title: nodeMessages[`${prefix}_title`]!,
    summary: nodeMessages[`${prefix}_summary`]!,
    before: nodeMessages[`${prefix}_before`]!,
    after: nodeMessages[`${prefix}_after`]!,
  };
}
