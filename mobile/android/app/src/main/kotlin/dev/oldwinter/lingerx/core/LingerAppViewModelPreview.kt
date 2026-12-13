package dev.oldwinter.lingerx.core

internal fun buildSeedPreviewState(
    osDark: Boolean,
    avatars: Map<String, ResolvedAvatarDto>,
    card: DecisionCardDto,
    workItems: List<WorkItemDto>,
    libraryDocs: List<LibraryDocDto>,
): LingerUiState {
    val scout = ActorRefDto("act_scout", "ten_demo", "agent", "Scout")
    val modeler = ActorRefDto("act_modeler", "ten_demo", "agent", "Deal Modeler")
    val researchAnalyst = ActorRefDto("act_analyst", "ten_demo", "agent", "Research Analyst")
    val ops = ActorRefDto("act_ops", "ten_demo", "agent", "Release Ops")
    val design = ActorRefDto("act_axolotl", "ten_demo", "agent", "Design Critic")
    val notes = ActorRefDto("act_crane", "ten_demo", "agent", "Notes Clerk")
    val host = HostProfileDto(
        id = "host_studio_mac",
        name = "Studio Mac",
        mode = "companion",
        primaryUrl = "https://192.168.1.42:48210",
        tls = true,
        tlsFingerprint = "DEMO-7A4C-9E21-5F08",
        desktopVersion = "0.3.2",
        lastRttMs = 12,
    )
    val discovered = listOf(
        DiscoveredHostDto(
            instanceName = "Studio Mac._linger._tcp.local.",
            hostId = "host_studio_mac",
            name = "Studio Mac",
            host = "192.168.1.42",
            port = 48210,
            tls = true,
            tlsFingerprint = "DEMO-7A4C-9E21-5F08",
            pairingOpen = true,
            baseUrl = "https://192.168.1.42:48210",
        ),
    )
    val rooms = listOf(
        RoomListItemDto(
            id = "room_acme",
            tenantId = "ten_demo",
            kind = "group",
            name = "Acme Launch",
            description = "Android native release coordination",
            memberPreview = listOf(scout, modeler, researchAnalyst, ops),
            latestMessage = LatestMessageSummaryDto("msg_acme_4", 4L, "Waiting approval: Run mobile unit tests", "decision_requested", scout, "14:10"),
            latestRoomSeq = 4L,
            readThroughRoomSeq = 2L,
            unreadMessageCount = 2L,
            pinnedAt = "2026-12-08T00:00:00Z",
            updatedAt = "14:10",
        ),
        RoomListItemDto(
            id = "room_scout",
            tenantId = "ten_demo",
            kind = "direct",
            name = "Scout",
            directPeer = scout,
            memberPreview = listOf(scout),
            latestMessage = LatestMessageSummaryDto("msg_scout_3", 3L, "Indexing local cache changes and standing by for live voice briefing.", "conversation", scout, "14:08"),
            latestRoomSeq = 3L,
            readThroughRoomSeq = 3L,
            pinnedAt = "2026-12-07T23:00:00Z",
            updatedAt = "14:08",
        ),
        RoomListItemDto(
            id = "room_release",
            tenantId = "ten_demo",
            kind = "group",
            name = "Release Ops",
            description = "Android builds, signing, and CI checks",
            memberPreview = listOf(ops, modeler),
            latestMessage = LatestMessageSummaryDto("msg_rel_3", 3L, "arm64-v8a build matrix synced to API 36 / NDK r27c.", "conversation", ops, "13:44"),
            latestRoomSeq = 3L,
            readThroughRoomSeq = 2L,
            unreadMessageCount = 1L,
            updatedAt = "13:44",
        ),
        RoomListItemDto(
            id = "room_design",
            tenantId = "ten_demo",
            kind = "direct",
            name = "Design Review",
            directPeer = design,
            memberPreview = listOf(design),
            latestMessage = LatestMessageSummaryDto("msg_des_3", 3L, "Town Paper flush hairlines look clean at 390dp.", "conversation", design, "13:12"),
            latestRoomSeq = 3L,
            readThroughRoomSeq = 3L,
            updatedAt = "13:12",
        ),
        RoomListItemDto(
            id = "room_notes",
            tenantId = "ten_demo",
            kind = "direct",
            name = "Research Notes",
            directPeer = notes,
            memberPreview = listOf(notes),
            latestMessage = LatestMessageSummaryDto("msg_not_3", 3L, "Archived SQLite FTS5 hybrid RRF benchmark notes.", "conversation", notes, "09:15"),
            latestRoomSeq = 3L,
            readThroughRoomSeq = 3L,
            updatedAt = "09:15",
        ),
    )
    val pending = listOf(
        PendingDecisionDto("room_acme", "Acme Launch", "group", "msg_acme_4", card, "14:10"),
    )
    val blocked = listOf(
        BlockedTerminalDto(
            id = "term_demo_1",
            computerId = "comp_studio_mac",
            computerName = "Studio Mac",
            computerOnline = true,
            address = "local/codex-mobile",
            app = "codex",
            name = "android-bridge",
            cwd = "~/orca/workspaces/linger/whelk/mobile",
            title = "Confirm APK signing keystore path? [y/N]",
            roomId = "room_acme",
            roomName = "Acme Launch",
            blockKind = "input_required",
            blockReason = "Waiting for keystore confirmation",
            tail = "$ ./scripts/build-android-core.sh arm64-v8a\n  -> liblingercore.so (8.3 MB)\nConfirm APK signing keystore path? [y/N]",
        ),
    )
    val agents = listOf(
        TenantAgentDto(ActorDto("act_scout", "ten_demo", "agent", "Scout"), "coordinator", "figure:note_18:DC785B", description = "Triage coordinator and Another Me"),
        TenantAgentDto(ActorDto("act_modeler", "ten_demo", "agent", "Deal Modeler"), "specialist", "figure:note_04:698470", description = "Pricing and scenario modeling"),
        TenantAgentDto(ActorDto("act_analyst", "ten_demo", "agent", "Research Analyst"), "specialist", "figure:note_03:2B476F", description = "Market synthesis and benchmarks"),
        TenantAgentDto(ActorDto("act_ops", "ten_demo", "agent", "Release Ops"), "specialist", "figure:beat_27:698470", description = "Build, CI, and Android releases"),
        TenantAgentDto(ActorDto("act_axolotl", "ten_demo", "agent", "Design Critic"), "specialist", "figure:beat_03:2B476F", description = "Visual craft and typography"),
        TenantAgentDto(ActorDto("act_crane", "ten_demo", "agent", "Notes Clerk"), "specialist", "figure:note_14:393A44", description = "Research notes and wiki index"),
    )
    return LingerUiState(
        route = AppRoute.Main(RootTab.ROOMS),
        nativeCoreActive = false,
        core = CoreScopeDto(
            demoMode = true,
            activeHost = host,
            systemDark = osDark,
            phase = "connected",
            sseState = "connected",
            online = true,
            rttMs = 12,
            activeVia = "lan",
            activeRouteTier = "lan",
            activeEndpoint = host.primaryUrl,
            spkiPinned = true,
            routeDiagnostics = RouteDiagnosticsDto(
                activeTier = "lan",
                activeEndpoint = host.primaryUrl,
                preferredRoute = RoutePreference.AUTO,
                spkiPinned = true,
                spkiPinCount = 1,
                e2eEncrypted = true,
                rttMs = 12L,
            ),
            tenantId = "ten_demo",
            needsYouAvailable = true,
            needsYouCounts = NeedsYouInboxCountsDto(needsYou = pending.size + blocked.size),
            pendingDecisionCount = pending.size,
            blockedTerminalCount = blocked.size,
            unreadRoomTotal = 3L,
        ),
        discovered = discovered,
        roomsScope = RoomsScopeDto(
            rooms = rooms,
            workingRoomIds = mapOf("room_scout" to true),
            pendingDecisions = pending,
            actorAvatars = avatars,
        ),
        liveScope = LiveScopeDto(
            pendingDecisions = pending,
            blockedTerminals = blocked,
            actorAvatars = avatars,
            needsYouAvailable = true,
            needsYouCounts = NeedsYouInboxCountsDto(needsYou = pending.size + blocked.size),
        ),
        libraryScope = LibraryScopeDto(
            agents = agents,
            actors = agents.map { it.actor },
            actorAvatars = avatars,
            skillManifests = listOf(
                SkillManifestDto(
                    skillId = "sk_summarize",
                    name = "summarize",
                    packageName = "Built-in",
                    description = "Distill recent room messages into key decisions and open follow-ups.",
                ),
                SkillManifestDto(
                    skillId = "sk_triage",
                    name = "triage",
                    packageName = "Built-in",
                    description = "Classify blockers, assign owners, and draft next steps.",
                ),
                SkillManifestDto(
                    skillId = "sk_handoff",
                    name = "handoff",
                    packageName = "Built-in",
                    description = "Prepare a structured handoff note with status, risks, and verification commands.",
                ),
            ),
        ),
        settingsScope = SettingsScopeDto(
            hosts = listOf(host),
            activeHost = host,
        ),
        workItems = workItems,
        libraryDocs = libraryDocs,
    )
}
