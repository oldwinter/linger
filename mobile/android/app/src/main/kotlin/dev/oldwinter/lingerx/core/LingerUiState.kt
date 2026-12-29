package dev.oldwinter.lingerx.core

enum class RootTab(val index: Int) {
    ROOMS(0),
    LIVE(1),
    WORK(2),
    LIBRARY(3),
    MORE(4),
    // The native core keeps its stable 0..4 destinations for deep links.
    FEED(0), BOTS(0), SESSIONS(0), ACTIVITY(0), PREFERENCES(4);

    val navigationTab: RootTab get() = when (this) {
        ROOMS -> SESSIONS
        LIVE, WORK, LIBRARY -> MORE
        PREFERENCES -> FEED
        else -> this
    }

    companion object {
        fun fromIndex(index: Int): RootTab = entries.firstOrNull { it.index == index } ?: ROOMS
    }
}

sealed interface AppRoute {
    data object Connect : AppRoute
    data class Main(val tab: RootTab = RootTab.FEED) : AppRoute
    data class RoomChat(
        val roomId: String,
        val parentRoomId: String? = null,
        val parentRoomName: String? = null,
        val focusMessageId: String? = null,
        val sourceTab: RootTab? = null,
        val focusRequest: Long = 0,
        val botId: String? = null,
    ) : AppRoute
    data class RoomInspector(val roomId: String, val returnChat: RoomChat? = null) : AppRoute
    data class Voice(
        val roomId: String, val roomName: String, val agentId: String,
        val returnChat: RoomChat? = null, val attempt: Long = 0,
    ) : AppRoute
    data class RunWatch(val roomId: String, val runId: String, val fromChat: Boolean = false, val returnChat: RoomChat? = null) : AppRoute
    data class Search(val returnTab: RootTab = RootTab.LIBRARY, val initialQuery: String = "") : AppRoute
    data class DocumentReader(
        val docId: String,
        val initialTitle: String = "",
        val returnRoute: AppRoute? = null,
    ) : AppRoute
    data class Workspace(
        val initialCwd: String? = null,
        val returnRoute: AppRoute? = null,
        val entryToken: Long = 0L,
    ) : AppRoute
    data object Terminals : AppRoute
    data class TerminalDetail(
        val address: String,
        val computerId: String = "",
        val returnTab: RootTab? = null,
    ) : AppRoute
    data class Briefing(val returnRoute: AppRoute? = null) : AppRoute; data class WorldRadio(val returnRoute: AppRoute? = null) : AppRoute
    data class PinnedCards(val returnRoute: AppRoute? = null) : AppRoute
    data class PersonalPulse(val returnRoute: AppRoute? = null) : AppRoute
    data class VoiceVocabulary(val returnRoute: AppRoute? = null) : AppRoute
    data class SettingsDetail(val section: SettingsDetailSection, val returnTab: RootTab = RootTab.MORE) : AppRoute
    data class LocalChat(val returnRoute: AppRoute? = null) : AppRoute
    data class OnDeviceSettings(val returnRoute: AppRoute? = null) : AppRoute
    data object Helpers : AppRoute
    data class HelperDetail(val helperId: String, val fromArchived: Boolean = false, val returnRoute: AppRoute? = null) : AppRoute
    data object ArchivedHelpers : AppRoute
}

data class MinimizedVoiceCall(
    val roomId: String,
    val roomName: String,
    val agentId: String,
    val agentName: String,
    val returnChat: AppRoute.RoomChat? = null,
)

data class TownToast(
    val id: Long,
    val message: String,
    val actionLabel: String? = null,
    val isError: Boolean = false,
    val onAction: (() -> Unit)? = null,
)

data class LingerUiState(
    val route: AppRoute = AppRoute.Main(RootTab.FEED),
    val nativeCoreActive: Boolean = false,
    val lastRev: Long = 0L,
    // Used only to evict cached history if a different actor returns. Never grants access.
    internal val cachedActorId: String? = null,
    // Unannounced native owner changes remain quarantined until an explicit disconnect.
    internal val workspaceBlocked: Boolean = false,
    internal val unverifiedStore: Boolean = false,
    internal val conflictingHost: HostProfileDto? = null,
    internal val verifyingHost: HostProfileDto? = null,
    val core: CoreScopeDto = CoreScopeDto(),
    val discovered: List<DiscoveredHostDto> = emptyList(),
    val roomsScope: RoomsScopeDto = RoomsScopeDto(),
    val activeRoomDetail: RoomDetailScopeDto? = null,
    internal val hydratedRoomIds: Set<String> = emptySet(),
    internal val roomsHydratedForAlerts: Boolean = false,
    internal val liveHydratedForAlerts: Boolean = false,
    internal val liveHydrationRevision: Long = 0L,
    internal val roomAccess: RoomAccess? = null,
    val liveScope: LiveScopeDto = LiveScopeDto(),
    val libraryScope: LibraryScopeDto = LibraryScopeDto(),
    val settingsScope: SettingsScopeDto = SettingsScopeDto(),
    val activeVoiceSession: VoicePreparedSessionDto? = null,
    val minimizedVoice: MinimizedVoiceCall? = null,
    val toast: TownToast? = null,
    val workItems: List<WorkItemDto> = emptyList(),
    val libraryDocs: List<LibraryDocDto> = emptyList(),
    val isRefreshing: Boolean = false,
    val bannerError: String? = null,
    val bannerErrorOrigin: BannerErrorOrigin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
    val bannerErrorDetailKind: OfflineBannerDetailKind? = null,
    val lastCoreTransientError: String? = null,
    val lastCoreTransientDetailKind: OfflineBannerDetailKind? = null,
    val connectReturnRoute: AppRoute? = null,
    val busy: Boolean = false,
    val awaitingRelayApproval: Boolean = false,
    val pinProbe: PairProbeDto? = null,
    val pinProbeBusy: Boolean = false,
    val pendingPairConfirmation: PendingPairConfirmation? = null,
    val pendingDirectReplyConfirmation: PendingDirectReplyConfirmation? = null,
    val pendingSystemShare: PendingSystemShare? = null,
    val pendingShareOverflow: SystemShareOverflowPrompt? = null,
    val replyTargetsByRoom: Map<String, ComposerReplyQuoteTarget> = emptyMap(),
    val roomsWithInlineQuotes: Set<String> = emptySet(),
    val retractedNoticesByRoom: Map<String, RetractedQuoteNoticeState> = emptyMap(),
    val retractedMessageIdsByRoom: Map<String, Set<String>> = emptyMap(),
    val targetComputers: List<TargetComputerOptionDto> = emptyList(),
    val targetComputersLoaded: Boolean = false,
    val targetComputerByRoom: Map<String, String> = emptyMap(),
    val targetComputerErrorByRoom: Map<String, String> = emptyMap(),
    val targetComputerNoticeDismissedByRoom: Set<String> = emptySet(),
    val profile: Pair<RootTab, String>? = null,
) {
    fun resolveDarkTheme(osIsDark: Boolean): Boolean = when (core.prefs.theme) {
        "light" -> false
        "dark" -> true
        else -> osIsDark
    }

    /** True once a live `room:<id>` detail payload (or offline/demo detail) has hydrated for [roomId]. */
    internal fun isRoomDetailHydrated(roomId: String): Boolean =
        !nativeCoreActive || (activeRoomDetail?.roomId == roomId && roomId in hydratedRoomIds)
}

internal fun AppRoute.chatSourceTab() = when (this) {
    is AppRoute.Main -> tab
    is AppRoute.Search -> returnTab
    is AppRoute.RoomChat -> sourceTab
    is AppRoute.Voice -> returnChat?.sourceTab
    else -> null
}

internal fun LingerUiState.chatFor(id: String): AppRoute.RoomChat? = when (route) {
    is AppRoute.RoomChat -> route
    is AppRoute.Voice -> route.returnChat?.takeIf { route.roomId == id }
    else -> null
}?.takeIf { it.roomId == id }

// Retrying the same room creates a fresh route. A late result must not connect
// after leaving it, even if the next call has the same room or session ID.
internal fun LingerUiState.acceptsPreparation(origin: LingerUiState, voice: AppRoute.Voice) =
    route === voice && activeVoiceSession == null && !core.biometricLocked && identityKey() == origin.identityKey()

internal fun LingerUiState.canKeepVoiceSetup(roomId: String) =
    (route as? AppRoute.Voice)?.roomId == roomId && !core.suspended && !core.demoMode &&
        activeVoiceSession == null && minimizedVoice == null && canWriteRoom(roomId)

// Only the installer handoff may keep its page while backgrounded. There
// is no media lease here and a pass through the lock must always revoke it.
internal fun LingerUiState.awaitingVoiceInstaller(pack: VoicePackUiState): Boolean {
    val voice = route as? AppRoute.Voice ?: return false
    return !core.prefs.biometricLock && canKeepVoiceSetup(voice.roomId) &&
        voice.roomId == pack.pendingRoomId && pack.phase in setOf(VoicePackPhase.PERMISSION_REQUIRED,
            VoicePackPhase.READY_TO_INSTALL, VoicePackPhase.INSTALLING, VoicePackPhase.READY)
}

internal fun LingerUiState.canResumeVoice(origin: LingerUiState, roomId: String): Boolean =
    !core.biometricLocked && !core.suspended && !core.demoMode && canUseBotOperations() &&
        route === origin.route && identityKey() == origin.identityKey() &&
        activeVoiceSession == null && minimizedVoice == null &&
        (route is AppRoute.Voice && route.roomId == roomId ||
            route is AppRoute.RoomChat && route.roomId == roomId ||
            route is AppRoute.Main && route.tab == RootTab.FEED) &&
        canWriteRoom(roomId) && roomsScope.rooms.eligibleVoiceResumeRoom(roomId) != null

internal fun LingerUiState.canReleaseVoice(previous: LingerUiState): Boolean {
    val ended = previous.activeVoiceSession ?: return false
    if (!nativeCoreActive || restricted || core.demoMode || ended.demo || ended.sessionId.isNullOrBlank() ||
        activeVoiceSession?.sessionId == ended.sessionId) return false
    val currentKey = identityKey()
    val previousKey = previous.identityKey()
    if (currentKey == previousKey) return true
    if (previous.core.usesWorkspaceContract && previousKey.hasWorkspaceStamp()) {
        val sameHost = previousKey.hostId != null && currentKey.hostId == previousKey.hostId
        if (sameHost &&
            currentKey.workspaceScope == previousKey.workspaceScope &&
            currentKey.workspaceGeneration == previousKey.workspaceGeneration &&
            currentKey.tenantId == previousKey.tenantId &&
            currentKey.accountId == previousKey.accountId &&
            (currentKey.actorId == null || currentKey.actorId == previousKey.actorId) &&
            (cachedActorId == null || cachedActorId == previousKey.actorId)) {
            return true
        }
        if (sameHost && core.biometricLocked &&
            currentKey.workspaceScope == null && currentKey.workspaceGeneration == null &&
            (currentKey.tenantId == null || currentKey.tenantId == previousKey.tenantId) &&
            (currentKey.accountId == null || currentKey.accountId == previousKey.accountId) &&
            currentKey.actorId == null) {
            return true
        }
    }
    // VoiceClient drains the lease under the same client mutex. Only a
    // temporary loss of Me with the original actor retained can use it.
    return core.identity == null && cachedActorId != null && cachedActorId == previousKey.actorId &&
        previous.sharesHistoryWith(this)
}

internal fun LingerUiState.ownsVoiceSession(expected: VoicePreparedSessionDto) = activeVoiceSession === expected

internal fun LingerUiState.hasVoiceSurface(session: VoicePreparedSessionDto): Boolean =
    !core.suspended && !core.biometricLocked &&
        ((route as? AppRoute.Voice)?.roomId == session.roomId || minimizedVoice?.roomId == session.roomId)

internal fun LingerUiState.withTrustedBannerError(message: String): LingerUiState = copy(
    bannerError = message,
    bannerErrorOrigin = BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE,
    bannerErrorDetailKind = OfflineBannerDetailKind.NONE,
)

internal fun LingerUiState.withUntrustedBannerError(
    rawMessage: String?,
    fallbackTrustedMessage: String? = null,
): LingerUiState {
    val trimmed = rawMessage?.trim().orEmpty()
    if (trimmed.isEmpty()) {
        return if (!fallbackTrustedMessage.isNullOrBlank()) {
            withTrustedBannerError(fallbackTrustedMessage)
        } else {
            clearBannerErrorState()
        }
    }
    val rawDetail = classifyOfflineBannerDetail(trimmed)
    if (rawDetail == OfflineBannerDetailKind.NONE && !fallbackTrustedMessage.isNullOrBlank()) {
        return withTrustedBannerError(fallbackTrustedMessage)
    }
    val stored = sanitizeCoreErrorMessage(trimmed) ?: trimmed
    return copy(
        bannerError = stored,
        bannerErrorOrigin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
        bannerErrorDetailKind = rawDetail,
    )
}

internal fun LingerUiState.clearBannerErrorState(): LingerUiState = copy(
    bannerError = null,
    bannerErrorOrigin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
    bannerErrorDetailKind = null,
)
