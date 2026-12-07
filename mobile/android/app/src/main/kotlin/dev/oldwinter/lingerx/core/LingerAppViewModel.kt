package dev.oldwinter.lingerx.core

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.oldwinter.lingerx.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.io.File
import java.util.Locale

enum class RootTab(val index: Int) {
    ROOMS(0),
    LIVE(1),
    WORK(2),
    LIBRARY(3),
    MORE(4);

    companion object {
        fun fromIndex(index: Int): RootTab = entries.firstOrNull { it.index == index } ?: ROOMS
    }
}

sealed interface AppRoute {
    data object Connect : AppRoute
    data class Main(val tab: RootTab = RootTab.ROOMS) : AppRoute
    data class RoomChat(val roomId: String) : AppRoute
    data class Voice(val roomId: String, val roomName: String, val agentId: String) : AppRoute
}

data class LingerUiState(
    val route: AppRoute = AppRoute.Main(RootTab.ROOMS),
    val nativeCoreActive: Boolean = false,
    val lastRev: Long = 0L,
    val core: CoreScopeDto = CoreScopeDto(),
    val discovered: List<DiscoveredHostDto> = emptyList(),
    val roomsScope: RoomsScopeDto = RoomsScopeDto(),
    val activeRoomDetail: RoomDetailScopeDto? = null,
    val liveScope: LiveScopeDto = LiveScopeDto(),
    val libraryScope: LibraryScopeDto = LibraryScopeDto(),
    val settingsScope: SettingsScopeDto = SettingsScopeDto(),
    val activeVoiceSession: VoicePreparedSessionDto? = null,
    val bannerError: String? = null,
    val busy: Boolean = false,
) {
    fun resolveDarkTheme(osIsDark: Boolean): Boolean = when (core.prefs.theme) {
        "light" -> false
        "dark" -> true
        else -> osIsDark
    }
}

/**
 * Single-activity reactive state holder backed by mobile/corebridge over JNI.
 * Falls back cleanly to a deterministic offline preview state mirroring
 * mobile/corebridge/demo.go when liblingercore.so is not bundled.
 */
class LingerAppViewModel(application: Application) : AndroidViewModel(application) {

    private val _uiState = MutableStateFlow(seedPreviewState(osDark = false))
    val uiState: StateFlow<LingerUiState> = _uiState.asStateFlow()

    private var bootStarted = false
    private var localMsgSeq = 10L
    private val localMessages = mutableMapOf<String, List<MessageDto>>()

    init {
        localMessages.putAll(defaultPreviewMessages())
    }

    fun ensureStarted(osIsDark: Boolean, startInDemo: Boolean = true) {
        if (bootStarted) {
            syncSystemDark(osIsDark)
            return
        }
        bootStarted = true
        val app = getApplication<Application>()
        val dataDir = File(app.filesDir, "linger-core").absolutePath
        val cacheDir = File(app.cacheDir, "linger-core").absolutePath
        val localeTag = Locale.getDefault().toLanguageTag()

        viewModelScope.launch(Dispatchers.IO) {
            val hostBridge = HostBridge(
                context = app,
                appVersion = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE.toLong(),
                onEventEnvelope = { event -> handleCoreEvent(event) },
                onOpenExternalUrl = { url -> openExternalUrl(app, url) },
            )
            val cfg = StartConfigDto(
                dataDir = dataDir,
                cacheDir = cacheDir,
                appVersion = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE.toLong(),
                platform = "android",
                locale = localeTag,
                isDark = osIsDark,
                autoConnect = !startInDemo,
                startDiscovery = true,
                demoMode = startInDemo,
            )
            val result = CoreBridge.start(cfg, hostBridge)
            if (result.isSuccess) {
                _uiState.update { it.copy(nativeCoreActive = true, bannerError = null) }
                refreshScopes(listOf("core", "discovered", "rooms", "live", "library", "settings"))
            } else {
                // Keep interactive offline demo preview active when native .so is absent.
                _uiState.update {
                    seedPreviewState(osDark = osIsDark).copy(
                        nativeCoreActive = false,
                        route = if (startInDemo) AppRoute.Main(RootTab.ROOMS) else AppRoute.Connect,
                    )
                }
            }
        }
    }

    private fun handleCoreEvent(event: EventEnvelopeDto) {
        when (event.type) {
            "snapshot.changed" -> {
                val dirty = if (event.dirty.isEmpty()) {
                    listOf("core", "rooms", "live")
                } else {
                    event.dirty
                }
                val currentRoomId = (_uiState.value.route as? AppRoute.RoomChat)?.roomId
                val scopes = buildList {
                    addAll(dirty)
                    if (currentRoomId != null && dirty.any { it == "rooms" || it == "room:$currentRoomId" }) {
                        add("room:$currentRoomId")
                    }
                }.distinct()
                viewModelScope.launch(Dispatchers.IO) {
                    refreshScopes(scopes)
                }
            }

            "nav.replace" -> {
                val obj = event.data as? JsonObject ?: return
                val tab = (obj["tab"] as? JsonPrimitive)?.content?.toIntOrNull() ?: 0
                _uiState.update { it.copy(route = AppRoute.Main(RootTab.fromIndex(tab))) }
            }
        }
    }

    private fun refreshScopes(scopes: List<String>) {
        val resp = CoreBridge.snapshot(scopes = scopes)
        if (!resp.ok || resp.unchanged) return

        _uiState.update { prev ->
            var next = prev.copy(lastRev = resp.rev)
            resp.data["core"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(el) }
                    .onSuccess { core ->
                        next = next.copy(
                            core = core,
                            bannerError = core.transientError?.takeIf { it.isNotBlank() },
                        )
                    }
            }
            resp.data["discovered"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<List<DiscoveredHostDto>>(el) }
                    .onSuccess { list -> next = next.copy(discovered = list) }
            }
            resp.data["rooms"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<RoomsScopeDto>(el) }
                    .onSuccess { scope -> next = next.copy(roomsScope = scope) }
            }
            resp.data["live"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<LiveScopeDto>(el) }
                    .onSuccess { scope -> next = next.copy(liveScope = scope) }
            }
            resp.data["library"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<LibraryScopeDto>(el) }
                    .onSuccess { scope -> next = next.copy(libraryScope = scope) }
            }
            resp.data["settings"]?.let { el ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<SettingsScopeDto>(el) }
                    .onSuccess { scope -> next = next.copy(settingsScope = scope) }
            }
            val openRoomId = (next.route as? AppRoute.RoomChat)?.roomId
            if (openRoomId != null) {
                resp.data["room:$openRoomId"]?.let { el ->
                    runCatching { CoreBridgeJson.decodeFromJsonElement<RoomDetailScopeDto>(el) }
                        .onSuccess { detail -> next = next.copy(activeRoomDetail = detail) }
                }
            }
            next
        }
    }

    // --- Navigation ---

    fun selectTab(tab: RootTab) {
        _uiState.update { it.copy(route = AppRoute.Main(tab)) }
        dispatchAsync("lifecycle.setActiveTab", buildJsonObject { put("tab", tab.index) })
    }

    fun openConnect() {
        _uiState.update { it.copy(route = AppRoute.Connect) }
    }

    fun openRoom(roomId: String) {
        val state = _uiState.value
        val summary = state.roomsScope.rooms.firstOrNull { it.id == roomId }
        if (!state.nativeCoreActive) {
            val msgs = localMessages[roomId].orEmpty()
            _uiState.update {
                it.copy(
                    route = AppRoute.RoomChat(roomId),
                    activeRoomDetail = RoomDetailScopeDto(
                        roomId = roomId,
                        room = summary,
                        messages = msgs,
                        actorAvatars = it.roomsScope.actorAvatars,
                    ),
                )
            }
            markRoomRead(roomId)
            return
        }

        _uiState.update {
            it.copy(
                route = AppRoute.RoomChat(roomId),
                activeRoomDetail = RoomDetailScopeDto(
                    roomId = roomId,
                    room = summary,
                    messages = emptyList(),
                    actorAvatars = it.roomsScope.actorAvatars,
                ),
            )
        }
        viewModelScope.launch(Dispatchers.IO) {
            CoreBridge.dispatch("rooms.loadMessages", buildJsonObject {
                put("room_id", roomId)
                put("older", false)
            })
            CoreBridge.dispatch("rooms.markRead", buildJsonObject { put("room_id", roomId) })
            refreshScopes(listOf("core", "rooms", "room:$roomId"))
        }
    }

    fun openVoice(roomId: String) {
        val state = _uiState.value
        val room = state.roomsScope.rooms.firstOrNull { it.id == roomId }
        val roomName = room?.name ?: "Acme Launch"
        val agentId = room?.directPeer?.id
            ?: room?.memberPreview?.firstOrNull { it.kind == "agent" }?.id
            ?: "act_scout"
        _uiState.update { it.copy(route = AppRoute.Voice(roomId, roomName, agentId)) }

        if (!state.nativeCoreActive) {
            _uiState.update {
                it.copy(
                    activeVoiceSession = VoicePreparedSessionDto(
                        allowed = true,
                        sessionId = "vs_preview_1",
                        roomId = roomId,
                        purpose = "live",
                        endpoint = "wss://demo.livekit.invalid",
                        demo = true,
                    ),
                )
            }
            return
        }

        viewModelScope.launch(Dispatchers.IO) {
            val resp = CoreBridge.dispatch("voice.prepareSession", buildJsonObject {
                put("room_id", roomId)
                put("purpose", "live")
            })
            if (resp.ok && resp.data != null) {
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoicePreparedSessionDto>(resp.data) }
                    .onSuccess { session -> _uiState.update { it.copy(activeVoiceSession = session) } }
            } else if (!resp.ok) {
                _uiState.update { it.copy(bannerError = resp.message) }
            }
        }
    }

    fun endVoice() {
        val sessionId = _uiState.value.activeVoiceSession?.sessionId
        val roomId = (_uiState.value.route as? AppRoute.Voice)?.roomId
        _uiState.update {
            it.copy(
                activeVoiceSession = null,
                route = if (roomId != null) AppRoute.RoomChat(roomId) else AppRoute.Main(RootTab.ROOMS),
            )
        }
        if (!sessionId.isNullOrBlank()) {
            dispatchAsync("voice.endSession", buildJsonObject { put("session_id", sessionId) })
        }
    }

    fun navigateBack(): Boolean {
        return when (_uiState.value.route) {
            is AppRoute.Voice -> {
                endVoice()
                true
            }
            is AppRoute.RoomChat -> {
                _uiState.update { it.copy(route = AppRoute.Main(RootTab.ROOMS)) }
                true
            }
            is AppRoute.Connect -> {
                if (_uiState.value.core.isConnected) {
                    _uiState.update { it.copy(route = AppRoute.Main(RootTab.ROOMS)) }
                    true
                } else {
                    false
                }
            }
            is AppRoute.Main -> {
                val tab = (_uiState.value.route as AppRoute.Main).tab
                if (tab != RootTab.ROOMS) {
                    selectTab(RootTab.ROOMS)
                    true
                } else {
                    false
                }
            }
        }
    }

    // --- Rooms & Chat actions ---

    fun toggleRoomPin(roomId: String, pinned: Boolean) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val updated = st.roomsScope.rooms.map { rm ->
                    if (rm.id == roomId) rm.copy(pinnedAt = if (pinned) "2026-12-08T00:00:00Z" else null) else rm
                }
                st.copy(roomsScope = st.roomsScope.copy(rooms = updated))
            }
            return
        }
        dispatchAsync("rooms.togglePin", buildJsonObject {
            put("room_id", roomId)
            put("pinned", pinned)
        }, scopes = listOf("rooms", "room:$roomId"))
    }

    fun markRoomRead(roomId: String) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val updated = st.roomsScope.rooms.map { rm ->
                    if (rm.id == roomId) rm.copy(unreadMessageCount = 0L, readThroughRoomSeq = rm.latestRoomSeq) else rm
                }
                val total = updated.sumOf { it.unreadMessageCount }
                st.copy(
                    core = st.core.copy(unreadRoomTotal = total),
                    roomsScope = st.roomsScope.copy(rooms = updated),
                )
            }
            return
        }
        dispatchAsync("rooms.markRead", buildJsonObject { put("room_id", roomId) }, listOf("core", "rooms"))
    }

    fun markAllRoomsRead() {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val updated = st.roomsScope.rooms.map { it.copy(unreadMessageCount = 0L) }
                st.copy(
                    core = st.core.copy(unreadRoomTotal = 0L),
                    roomsScope = st.roomsScope.copy(rooms = updated),
                )
            }
            return
        }
        dispatchAsync("rooms.markAllRead", null, listOf("core", "rooms"))
    }

    fun setDraft(roomId: String, text: String) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val detail = st.activeRoomDetail?.takeIf { it.roomId == roomId } ?: return@update st
                st.copy(activeRoomDetail = detail.copy(draft = text))
            }
            return
        }
        dispatchAsync("rooms.setDraft", buildJsonObject {
            put("room_id", roomId)
            put("text", text)
        })
    }

    fun sendMessage(roomId: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            localMsgSeq += 1
            val msg = MessageDto(
                id = "msg_local_$localMsgSeq",
                tenantId = "ten_demo",
                roomId = roomId,
                roomSeq = localMsgSeq,
                author = ActorRefDto(id = "act_alex", tenantId = "ten_demo", kind = "human", displayName = "Alex"),
                messageKind = "conversation",
                rawMessage = trimmed,
                createdAt = "now",
            )
            val updatedList = localMessages[roomId].orEmpty() + msg
            localMessages[roomId] = updatedList
            _uiState.update { st ->
                val rooms = st.roomsScope.rooms.map { rm ->
                    if (rm.id == roomId) {
                        rm.copy(
                            latestMessage = LatestMessageSummaryDto(
                                id = msg.id,
                                roomSeq = localMsgSeq,
                                rawMessage = trimmed,
                                author = msg.author,
                                createdAt = "now",
                            ),
                            latestRoomSeq = localMsgSeq,
                            readThroughRoomSeq = localMsgSeq,
                            unreadMessageCount = 0L,
                        )
                    } else rm
                }
                val detail = st.activeRoomDetail?.takeIf { it.roomId == roomId }?.copy(
                    messages = updatedList,
                    draft = "",
                )
                st.copy(
                    roomsScope = st.roomsScope.copy(rooms = rooms),
                    activeRoomDetail = detail ?: st.activeRoomDetail,
                )
            }
            return
        }
        dispatchAsync("rooms.sendMessage", buildJsonObject {
            put("room_id", roomId)
            put("text", trimmed)
        }, scopes = listOf("rooms", "room:$roomId"))
    }

    fun decideCard(roomId: String, decisionId: String, decision: String, expectedVersion: Long = 1L) {
        if (!_uiState.value.nativeCoreActive) {
            val msgs = localMessages[roomId].orEmpty().map { msg ->
                val card = msg.card
                if (card != null && card.decisionId == decisionId) {
                    msg.copy(card = card.copy(status = "decided", outcome = decision))
                } else msg
            }
            localMessages[roomId] = msgs
            _uiState.update { st ->
                val remaining = st.liveScope.pendingDecisions.filterNot { it.card.decisionId == decisionId }
                val counts = NeedsYouInboxCountsDto(
                    needsYou = remaining.size + st.liveScope.blockedTerminals.size,
                )
                st.copy(
                    core = st.core.copy(pendingDecisionCount = remaining.size, needsYouCounts = counts),
                    roomsScope = st.roomsScope.copy(pendingDecisions = remaining),
                    liveScope = st.liveScope.copy(pendingDecisions = remaining, needsYouCounts = counts),
                    activeRoomDetail = st.activeRoomDetail?.takeIf { it.roomId == roomId }?.copy(messages = msgs)
                        ?: st.activeRoomDetail,
                )
            }
            return
        }
        dispatchAsync("rooms.decideCard", buildJsonObject {
            put("room_id", roomId)
            put("decision_id", decisionId)
            put("decision", decision)
            put("request", buildJsonObject {
                put("decision", decision)
                put("expected_version", expectedVersion)
            })
        }, scopes = listOf("core", "rooms", "live", "room:$roomId"))
    }

    fun replyBlockedTerminal(item: BlockedTerminalDto, text: String) {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update { st ->
                val remaining = st.liveScope.blockedTerminals.filterNot { it.id == item.id }
                val counts = NeedsYouInboxCountsDto(
                    needsYou = st.liveScope.pendingDecisions.size + remaining.size,
                )
                st.copy(
                    core = st.core.copy(blockedTerminalCount = remaining.size, needsYouCounts = counts),
                    liveScope = st.liveScope.copy(blockedTerminals = remaining, needsYouCounts = counts),
                )
            }
            return
        }
        dispatchAsync("inbox.replyTerminal", buildJsonObject {
            put("item", CoreBridgeJson.encodeToJsonElement(item))
            put("text", text)
        }, scopes = listOf("core", "live"))
    }

    fun createRoom(name: String, description: String = "") {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            val id = "room_local_${System.currentTimeMillis()}"
            val newRoom = RoomListItemDto(
                id = id,
                tenantId = "ten_demo",
                kind = "group",
                name = trimmed,
                description = description.takeIf { it.isNotBlank() },
                memberPreview = listOf(ActorRefDto("act_scout", "ten_demo", "agent", "Scout")),
                updatedAt = "now",
            )
            localMessages[id] = emptyList()
            _uiState.update { st ->
                st.copy(roomsScope = st.roomsScope.copy(rooms = listOf(newRoom) + st.roomsScope.rooms))
            }
            openRoom(id)
            return
        }
        dispatchAsync("rooms.create", buildJsonObject {
            put("name", trimmed)
            put("description", description)
        }, scopes = listOf("rooms"))
    }

    // --- Pairing, Hosts & Demo ---

    fun enableDemoAndEnter() {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update {
                it.copy(
                    core = it.core.copy(demoMode = true, phase = "connected", online = true),
                    route = AppRoute.Main(RootTab.ROOMS),
                )
            }
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            CoreBridge.dispatch("demo.enable")
            refreshScopes(listOf("core", "discovered", "rooms", "live", "library", "settings"))
            _uiState.update { it.copy(route = AppRoute.Main(RootTab.ROOMS)) }
        }
    }

    fun pairWithUri(uri: String, allowPlainHttp: Boolean = false) {
        val trimmed = uri.trim()
        if (trimmed.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            enableDemoAndEnter()
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            _uiState.update { it.copy(busy = true, bannerError = null) }
            val resp = CoreBridge.dispatch("pair.withUri", buildJsonObject {
                put("uri", trimmed)
                put("allow_plain_http", allowPlainHttp)
            })
            refreshScopes(listOf("core", "rooms", "live", "settings"))
            _uiState.update {
                it.copy(
                    busy = false,
                    bannerError = if (resp.ok) null else resp.message,
                    route = if (resp.ok) AppRoute.Main(RootTab.ROOMS) else it.route,
                )
            }
        }
    }

    fun pairWithPin(baseUrl: String, pin: String, confirmedFp: String = "", allowPlainHttp: Boolean = false) {
        val cleanUrl = baseUrl.trim()
        val cleanPin = pin.trim()
        if (cleanUrl.isEmpty() || cleanPin.isEmpty()) return
        if (!_uiState.value.nativeCoreActive) {
            enableDemoAndEnter()
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            _uiState.update { it.copy(busy = true, bannerError = null) }
            val resp = CoreBridge.dispatch("pair.withPin", buildJsonObject {
                put("base_url", cleanUrl)
                put("pin", cleanPin)
                put("confirmed_fp", confirmedFp)
                put("allow_plain_http", allowPlainHttp)
            })
            refreshScopes(listOf("core", "rooms", "live", "settings"))
            _uiState.update {
                it.copy(
                    busy = false,
                    bannerError = if (resp.ok) null else resp.message,
                    route = if (resp.ok) AppRoute.Main(RootTab.ROOMS) else it.route,
                )
            }
        }
    }

    fun loginDirect(url: String, email: String, password: String, allowPlainHttp: Boolean = false) {
        if (!_uiState.value.nativeCoreActive) {
            enableDemoAndEnter()
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            _uiState.update { it.copy(busy = true, bannerError = null) }
            val resp = CoreBridge.dispatch("auth.loginDirect", buildJsonObject {
                put("url", url.trim())
                put("email", email.trim())
                put("password", password)
                put("allow_plain_http", allowPlainHttp)
            })
            refreshScopes(listOf("core", "rooms", "live", "settings"))
            _uiState.update {
                it.copy(
                    busy = false,
                    bannerError = if (resp.ok) null else resp.message,
                    route = if (resp.ok) AppRoute.Main(RootTab.ROOMS) else it.route,
                )
            }
        }
    }

    fun disconnectHost() {
        if (!_uiState.value.nativeCoreActive) {
            _uiState.update {
                it.copy(
                    core = it.core.copy(phase = "disconnected", demoMode = false),
                    route = AppRoute.Connect,
                )
            }
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            CoreBridge.dispatch("demo.disable")
            CoreBridge.dispatch("host.disconnect")
            refreshScopes(listOf("core", "discovered", "settings"))
            _uiState.update { it.copy(route = AppRoute.Connect) }
        }
    }

    fun refreshAll() {
        dispatchAsync("host.refresh", null, listOf("core", "rooms", "live", "library", "settings"))
    }

    // --- Preferences & Lifecycle ---

    fun setThemePreference(theme: String) {
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(prefs = st.core.prefs.copy(theme = theme)),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(theme = theme)),
            )
        }
        dispatchAsync("prefs.setTheme", buildJsonObject { put("theme", theme) }, listOf("core", "settings"))
    }

    fun setLanguagePreference(language: String) {
        val resolved = when (language) {
            "zh-Hans" -> "zh-Hans"
            "en" -> "en"
            else -> Locale.getDefault().toLanguageTag()
        }
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(
                    prefs = st.core.prefs.copy(language = language),
                    activeLocale = resolved,
                ),
                settingsScope = st.settingsScope.copy(
                    prefs = st.settingsScope.prefs.copy(language = language),
                    activeLocale = resolved,
                ),
            )
        }
        dispatchAsync("prefs.setLanguage", buildJsonObject { put("language", language) }, listOf("core", "settings"))
    }

    fun setHapticsEnabled(enabled: Boolean) {
        _uiState.update { st ->
            st.copy(
                core = st.core.copy(prefs = st.core.prefs.copy(hapticsDisabled = !enabled)),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(hapticsDisabled = !enabled)),
            )
        }
        dispatchAsync("prefs.setHaptics", buildJsonObject { put("enabled", enabled) }, listOf("core", "settings"))
    }

    fun syncSystemDark(isDark: Boolean) {
        _uiState.update { it.copy(core = it.core.copy(systemDark = isDark)) }
        dispatchAsync("lifecycle.setSystemDark", buildJsonObject { put("is_dark", isDark) })
    }

    fun setSuspended(suspended: Boolean) {
        dispatchAsync("lifecycle.setSuspended", buildJsonObject { put("suspended", suspended) })
    }

    fun handleDeepLink(rawUri: String) {
        if (rawUri.isBlank()) return
        dispatchAsync("lifecycle.openUrl", buildJsonObject { put("url", rawUri) }, listOf("core"))
        if (rawUri.startsWith("linger://pair") || rawUri.startsWith("lingerx://pair")) {
            pairWithUri(rawUri)
        }
    }

    fun clearBannerError() {
        _uiState.update { it.copy(bannerError = null) }
        dispatchAsync("lifecycle.clearError")
    }

    private fun dispatchAsync(
        type: String,
        payload: JsonObject? = null,
        scopes: List<String> = emptyList(),
    ) {
        if (!_uiState.value.nativeCoreActive) return
        viewModelScope.launch(Dispatchers.IO) {
            val resp = CoreBridge.dispatch(type, payload)
            if (!resp.ok && !resp.message.isNullOrBlank()) {
                _uiState.update { it.copy(bannerError = resp.message) }
            }
            if (scopes.isNotEmpty()) {
                refreshScopes(scopes)
            }
        }
    }

    override fun onCleared() {
        CoreBridge.stop()
        super.onCleared()
    }

    companion object {
        private fun openExternalUrl(context: Context, url: String): Boolean {
            return runCatching {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
                true
            }.getOrDefault(false)
        }

        private fun defaultAvatars(): Map<String, ResolvedAvatarDto> = mapOf(
            "act_scout" to ResolvedAvatarDto("figure:polar_bear:BA4734", "figure", "polar_bear", "avatar_polar_bear", "#BA4734"),
            "act_modeler" to ResolvedAvatarDto("figure:frog:4A644E", "figure", "frog", "avatar_frog", "#4A644E"),
            "act_analyst" to ResolvedAvatarDto("figure:pelican:3D618B", "figure", "pelican", "avatar_pelican", "#3D618B"),
            "act_ops" to ResolvedAvatarDto("figure:fox:356B70", "figure", "fox", "avatar_fox", "#356B70"),
            "act_crane" to ResolvedAvatarDto("figure:crane:744C3B", "figure", "crane", "avatar_crane", "#744C3B"),
            "act_axolotl" to ResolvedAvatarDto("figure:axolotl:4B6188", "figure", "axolotl", "avatar_axolotl", "#4B6188"),
        )

        private fun defaultApprovalCard(): DecisionCardDto = DecisionCardDto(
            decisionId = "dec_tests",
            kind = "runtime_permission",
            status = "pending",
            title = "Run mobile unit tests",
            intent = "Verify Wave 1 corebridge race tests before bundling Android .so",
            version = 1L,
            requester = MessageCardActorRefDto("act_scout", "agent", "Scout"),
            decisionOwner = MessageCardActorRefDto("act_alex", "human", "Alex"),
            runtimePermission = buildJsonObject {
                put("command", "go test -race ./...")
                put("cwd", "mobile")
                put(
                    "diff",
                    "--- a/internal/state/store.go\n" +
                        "+++ b/internal/state/store.go\n" +
                        "@@ -124,2 +124,6 @@\n" +
                        "+  OnNavigate func(tab int, path string)\n" +
                        "+  OnHapticsChanged func(enabled bool)",
                )
            },
        )

        private fun defaultPreviewMessages(): Map<String, List<MessageDto>> {
            val human = ActorRefDto("act_alex", "ten_demo", "human", "Alex")
            val scout = ActorRefDto("act_scout", "ten_demo", "agent", "Scout")
            val modeler = ActorRefDto("act_modeler", "ten_demo", "agent", "Deal Modeler")
            val analyst = ActorRefDto("act_analyst", "ten_demo", "agent", "Research Analyst")
            val card = defaultApprovalCard()
            return mapOf(
                "room_acme" to listOf(
                    MessageDto(
                        id = "msg_acme_1",
                        roomId = "room_acme",
                        roomSeq = 1L,
                        author = modeler,
                        rawMessage = "Pricing rollout sheet is reconciled. Q4 starter tier holds +4.2% gross margin after Android build distribution.",
                        createdAt = "14:02",
                    ),
                    MessageDto(
                        id = "msg_acme_2",
                        roomId = "room_acme",
                        roomSeq = 2L,
                        author = analyst,
                        rawMessage = "Confirmed zero GMS requirement when reusing CameraX + ZXing core for offline QR pairing.",
                        createdAt = "14:04",
                    ),
                    MessageDto(
                        id = "msg_acme_3",
                        roomId = "room_acme",
                        roomSeq = 3L,
                        author = human,
                        rawMessage = "@Scout run the decoupled corebridge race suite and report binary size delta.",
                        segments = listOf(
                            MessageSegmentDto(type = "mention", content = "@Scout", actor = scout),
                            MessageSegmentDto(type = "text", content = " run the decoupled corebridge race suite and report binary size delta."),
                        ),
                        createdAt = "14:06",
                    ),
                    MessageDto(
                        id = "msg_acme_4",
                        roomId = "room_acme",
                        roomSeq = 4L,
                        author = scout,
                        messageKind = "decision_requested",
                        rawMessage = "Requesting permission to run mobile unit tests with -race.",
                        card = card,
                        cardTitle = card.title,
                        cardKind = card.kind,
                        createdAt = "14:10",
                    ),
                ),
                "room_scout" to listOf(
                    MessageDto(
                        id = "msg_scout_1",
                        roomId = "room_scout",
                        roomSeq = 1L,
                        author = scout,
                        rawMessage = "Indexing local cache changes and standing by for live voice briefing.",
                        createdAt = "14:08",
                    ),
                ),
            )
        }

        fun seedPreviewState(osDark: Boolean): LingerUiState {
            val scout = ActorRefDto("act_scout", "ten_demo", "agent", "Scout")
            val modeler = ActorRefDto("act_modeler", "ten_demo", "agent", "Deal Modeler")
            val analyst = ActorRefDto("act_analyst", "ten_demo", "agent", "Research Analyst")
            val ops = ActorRefDto("act_ops", "ten_demo", "agent", "Release Ops")
            val design = ActorRefDto("act_axolotl", "ten_demo", "agent", "Design Critic")
            val notes = ActorRefDto("act_crane", "ten_demo", "agent", "Notes Clerk")
            val avatars = defaultAvatars()
            val card = defaultApprovalCard()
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
                    kind = "group",
                    name = "Acme Launch",
                    memberPreview = listOf(scout, modeler, analyst, ops),
                    latestMessage = LatestMessageSummaryDto("msg_acme_4", 4L, "Waiting approval: Run mobile unit tests", "decision_requested", scout, "14:10"),
                    latestRoomSeq = 4L,
                    readThroughRoomSeq = 2L,
                    unreadMessageCount = 2L,
                    pinnedAt = "2026-12-08T00:00:00Z",
                    updatedAt = "14:10",
                ),
                RoomListItemDto(
                    id = "room_scout",
                    kind = "direct",
                    name = "Scout",
                    directPeer = scout,
                    memberPreview = listOf(scout),
                    latestMessage = LatestMessageSummaryDto("msg_scout_1", 1L, "Indexing local cache changes and standing by for voice briefing.", "conversation", scout, "14:08"),
                    latestRoomSeq = 1L,
                    readThroughRoomSeq = 1L,
                    pinnedAt = "2026-12-07T23:00:00Z",
                    updatedAt = "14:08",
                ),
                RoomListItemDto(
                    id = "room_release",
                    kind = "group",
                    name = "Release Ops",
                    memberPreview = listOf(ops, modeler),
                    latestMessage = LatestMessageSummaryDto("msg_rel_1", 1L, "arm64-v8a build matrix synced to API 36 / NDK r27c.", "conversation", ops, "13:44"),
                    latestRoomSeq = 1L,
                    unreadMessageCount = 1L,
                    updatedAt = "13:44",
                ),
                RoomListItemDto(
                    id = "room_design",
                    kind = "direct",
                    name = "Design Review",
                    directPeer = design,
                    memberPreview = listOf(design),
                    latestMessage = LatestMessageSummaryDto("msg_des_1", 1L, "Town Paper flush hairlines look clean at 390dp.", "conversation", design, "13:12"),
                    latestRoomSeq = 1L,
                    readThroughRoomSeq = 1L,
                    updatedAt = "13:12",
                ),
                RoomListItemDto(
                    id = "room_notes",
                    kind = "direct",
                    name = "Research Notes",
                    directPeer = notes,
                    memberPreview = listOf(notes),
                    latestMessage = LatestMessageSummaryDto("msg_not_1", 1L, "Archived SQLite FTS5 hybrid RRF benchmark notes.", "conversation", notes, "09:15"),
                    latestRoomSeq = 1L,
                    readThroughRoomSeq = 1L,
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
                    tail = "$ ./scripts/build-android-core.sh arm64-v8a\n  -> liblingercore.so (8.3 MB)\nConfirm APK signing keystore path? [y/N]",
                ),
            )
            val agents = listOf(
                TenantAgentDto(ActorDto("act_scout", "ten_demo", "agent", "Scout"), "coordinator", "figure:polar_bear:BA4734", description = "Triage coordinator and Another Me"),
                TenantAgentDto(ActorDto("act_modeler", "ten_demo", "agent", "Deal Modeler"), "specialist", "figure:frog:4A644E", description = "Pricing and scenario modeling"),
                TenantAgentDto(ActorDto("act_analyst", "ten_demo", "agent", "Research Analyst"), "specialist", "figure:pelican:3D618B", description = "Market synthesis and benchmarks"),
                TenantAgentDto(ActorDto("act_ops", "ten_demo", "agent", "Release Ops"), "specialist", "figure:fox:356B70", description = "Build, CI, and Android releases"),
                TenantAgentDto(ActorDto("act_axolotl", "ten_demo", "agent", "Design Critic"), "specialist", "figure:axolotl:4B6188", description = "Visual craft and typography"),
                TenantAgentDto(ActorDto("act_crane", "ten_demo", "agent", "Notes Clerk"), "specialist", "figure:crane:744C3B", description = "Research notes and wiki index"),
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
                    activeEndpoint = host.primaryUrl,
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
                    actorAvatars = avatars,
                ),
                settingsScope = SettingsScopeDto(
                    hosts = listOf(host),
                    activeHost = host,
                ),
            )
        }
    }
}
