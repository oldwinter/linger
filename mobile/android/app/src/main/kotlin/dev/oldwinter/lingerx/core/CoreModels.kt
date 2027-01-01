package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Shared serializer aligned with mobile/corebridge/protocol.go (schema v = 1).
 */
val CoreBridgeJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
    coerceInputValues = true
    isLenient = false
}

const val CORE_SCHEMA_VERSION: Int = 1

/** Client-side destination of a validated `linger(x)://` deep link. */
sealed interface DeepLinkDestination {
    data object None : DeepLinkDestination
    data object Pair : DeepLinkDestination
    data object Approvals : DeepLinkDestination
    data object Rooms : DeepLinkDestination
    data class Room(val roomId: String) : DeepLinkDestination
    data object Helpers : DeepLinkDestination
    data class Helper(val helperId: String) : DeepLinkDestination
}

/**
 * Cheap route extraction so a warm intent can navigate without waiting for the
 * snapshot round-trip. The core still owns full validation (`lifecycle.openUrl`).
 */
object DeepLinkRoutes {
    fun resolve(uri: String): DeepLinkDestination {
        val trimmed = uri.trim()
        val lower = trimmed.lowercase(java.util.Locale.ROOT)
        val scheme = when {
            lower.startsWith("lingerx://") -> "lingerx://"
            lower.startsWith("linger://") -> "linger://"
            else -> return DeepLinkDestination.None
        }
        val rest = trimmed.substring(scheme.length)
        val path = rest.substringBefore('?').substringBefore('#').trimEnd('/')
        val segments = path.split('/').filter { it.isNotBlank() }
        if (segments.isEmpty()) return DeepLinkDestination.None
        return when (segments[0].lowercase(java.util.Locale.ROOT)) {
            "pair" -> DeepLinkDestination.Pair
            "rooms" -> DeepLinkDestination.Rooms
            "room" -> segments.getOrNull(1)
                ?.takeIf { it.isNotBlank() }
                ?.let { DeepLinkDestination.Room(it) }
                ?: DeepLinkDestination.None
            "approval", "approvals" -> DeepLinkDestination.Approvals
            "helpers" -> DeepLinkDestination.Helpers
            "helper" -> segments.getOrNull(1)
                ?.takeIf { it.isNotBlank() }
                ?.let { DeepLinkDestination.Helper(it) }
                ?: DeepLinkDestination.None
            else -> DeepLinkDestination.None
        }
    }

    /**
     * Extracts raw values for a query parameter (e.g. `host_id`, `room_id`, `decision_id`) from a
     * `linger(x)://` deep-link URI, aligned with Go's `deeplink.BuildApprovalURI` / `BuildRoomURI` (#8).
     */
    fun extractQueryParams(uri: String, vararg keys: String): List<String> {
        val trimmed = uri.trim()
        val lower = trimmed.lowercase(java.util.Locale.ROOT)
        if (!lower.startsWith("lingerx://") && !lower.startsWith("linger://")) return emptyList()
        val query = trimmed.substringAfter('?', "").substringBefore('#')
        if (query.isEmpty()) return emptyList()
        val wanted = keys.map { it.lowercase(java.util.Locale.ROOT) }.toSet()
        val out = mutableListOf<String>()
        for (pair in query.split('&')) {
            val idx = pair.indexOf('=')
            if (idx <= 0) continue
            val key = pair.substring(0, idx).lowercase(java.util.Locale.ROOT)
            if (key in wanted) {
                val rawVal = pair.substring(idx + 1).trim()
                val decoded = runCatching {
                    java.net.URLDecoder.decode(rawVal, java.nio.charset.StandardCharsets.UTF_8.name())
                }.getOrDefault(rawVal).trim()
                if (decoded.isNotEmpty()) out += decoded
            }
        }
        return out
    }

    /**
     * Extracts an optional target decision/approval ID from an approval deep-link URI such as
     * `lingerx://approval/<decisionId>` or `lingerx://approvals?decision_id=<decisionId>`.
     */
    fun extractApprovalDecisionId(uri: String): String? {
        val trimmed = uri.trim()
        val lower = trimmed.lowercase(java.util.Locale.ROOT)
        val scheme = when {
            lower.startsWith("lingerx://") -> "lingerx://"
            lower.startsWith("linger://") -> "linger://"
            else -> return null
        }
        val rest = trimmed.substring(scheme.length)
        val path = rest.substringBefore('?').substringBefore('#').trimEnd('/')
        val segments = path.split('/').filter { it.isNotBlank() }
        if (segments.isEmpty()) return null
        val head = segments[0].lowercase(java.util.Locale.ROOT)
        if (head != "approval" && head != "approvals") return null
        segments.getOrNull(1)?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)?.let { return it }
        return extractQueryParams(trimmed, "decision_id", "approval_id")
            .firstOrNull(NotificationActionPolicy::isValidEntityId)
    }
}

@Serializable
data class StartConfigDto(
    val v: Int = CORE_SCHEMA_VERSION,
    @SerialName("data_dir") val dataDir: String = "",
    @SerialName("cache_dir") val cacheDir: String = "",
    @SerialName("app_version") val appVersion: String = "",
    @SerialName("version_code") val versionCode: Long = 0L,
    val platform: String = "android",
    @SerialName("device_name") val deviceName: String = "",
    val locale: String = "",
    @SerialName("is_dark") val isDark: Boolean = false,
    @SerialName("auto_connect") val autoConnect: Boolean = true,
    @SerialName("start_discovery") val startDiscovery: Boolean = true,
    @SerialName("use_host_prefs") val useHostPrefs: Boolean = false,
    @SerialName("demo_mode") val demoMode: Boolean = false,
)

@Serializable
data class ActionRequestDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val id: String? = null,
    val type: String,
    val payload: JsonElement? = null,
    @SerialName("workspace_scope") val workspaceScope: String? = null,
    @SerialName("workspace_generation") val workspaceGeneration: ULong? = null,
) {
    init { requireWorkspacePair(workspaceScope, workspaceGeneration) }
}

private fun requireWorkspacePair(scope: String?, generation: ULong?) {
    require(scope == null && generation == null || !scope.isNullOrBlank() && generation != null && generation > 0uL)
}

@Serializable
data class ActionResponseDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val id: String? = null,
    val ok: Boolean = false,
    val rev: Long = 0L,
    val code: String? = null,
    val message: String? = null,
    val data: JsonElement? = null,
)

@Serializable
data class SnapshotRequestDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val scopes: List<String> = listOf("core"),
    @SerialName("room_id") val roomId: String? = null,
    @SerialName("run_id") val runId: String? = null,
    @SerialName("since_rev") val sinceRev: Long = 0L,
    @SerialName("workspace_scope") val workspaceScope: String? = null,
    @SerialName("workspace_generation") val workspaceGeneration: ULong? = null,
) {
    init { requireWorkspacePair(workspaceScope, workspaceGeneration) }
}

@Serializable
data class SnapshotResponseDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val ok: Boolean = false,
    val rev: Long = 0L,
    val unchanged: Boolean = false,
    val code: String? = null,
    val message: String? = null,
    val data: Map<String, JsonElement> = emptyMap(),
)

@Serializable
data class EventEnvelopeDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val type: String = "",
    val rev: Long = 0L,
    val dirty: List<String> = emptyList(),
    val data: JsonElement? = null,
)

@Serializable
data class HostCallRequestDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val op: String = "",
    val args: JsonObject = JsonObject(emptyMap()),
)

@Serializable
data class HostCallResponseDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val ok: Boolean,
    val code: String? = null,
    val message: String? = null,
    val data: JsonElement? = null,
)

@Serializable
data class ResolvedAvatarDto(
    val key: String = "",
    val kind: String = "figure",
    val figure: String = "note_18",
    val drawable: String = "avatar_note_18",
    @SerialName("bg_hex") val bgHex: String = "#DC785B",
    @SerialName("image_url") val imageUrl: String? = null,
)

@Serializable
data class AppPreferencesDto(
    val theme: String = "system",
    val language: String = "system",
    @SerialName("biometric_lock") val biometricLock: Boolean = false,
    @SerialName("compact_mode") val compactMode: Boolean = false,
    @SerialName("haptics_disabled") val hapticsDisabled: Boolean = false,
    @SerialName("composer_return_sends") val composerReturnSends: Boolean = false,
    @SerialName("active_host_id") val activeHostId: String? = null,
)

@Serializable
data class HostProfileDto(
    val id: String = "",
    val name: String = "",
    val mode: String = "companion",
    @SerialName("primary_url") val primaryUrl: String = "",
    @SerialName("tailscale_url") val tailscaleUrl: String? = null,
    @SerialName("relay_url") val relayUrl: String? = null,
    @SerialName("relay_urls") val relayUrls: List<String> = emptyList(),
    @SerialName("relay_static_public_keys") val relayStaticPublicKeys: Map<String, String> = emptyMap(),
    @SerialName("lan_noise_urls") val lanNoiseUrls: List<String> = emptyList(),
    @SerialName("host_public_key") val hostPublicKey: String? = null,
    @SerialName("preferred_route") val preferredRoute: String? = null,
    val tls: Boolean = true,
    @SerialName("tls_fingerprint") val tlsFingerprint: String? = null,
    @SerialName("allow_plain_http") val allowPlainHttp: Boolean = false,
    @SerialName("desktop_version") val desktopVersion: String? = null,
    @SerialName("account_email") val accountEmail: String? = null,
    @SerialName("account_id") val accountId: String? = null,
    @SerialName("tenant_id") val tenantId: String? = null,
    @SerialName("last_rtt_ms") val lastRttMs: Int = 0,
    @SerialName("relay_host_id") val relayHostId: String? = null,
    @SerialName("added_at") val addedAt: String? = null,
    @SerialName("last_connected_at") val lastConnectedAt: String? = null,
)

@Serializable
data class DiscoveredHostDto(
    @SerialName("instance_name") val instanceName: String = "",
    @SerialName("host_id") val hostId: String = "",
    val name: String = "",
    val host: String = "",
    val port: Int = 0,
    @SerialName("protocol_version") val protocolVersion: Int = 1,
    val tls: Boolean = true,
    @SerialName("tls_fingerprint") val tlsFingerprint: String? = null,
    @SerialName("pairing_open") val pairingOpen: Boolean = false,
    @SerialName("base_url") val baseUrl: String = "",
    @SerialName("last_seen") val lastSeen: String? = null,
)

@Serializable
data class NeedsYouInboxCountsDto(
    @SerialName("needs_you") val needsYou: Int = 0,
    val waiting: Int = 0,
    val snoozed: Int = 0,
)

@Serializable
data class RouteEventDto(
    val kind: String = "",
    @SerialName("from_tier") val fromTier: String = "",
    @SerialName("to_tier") val toTier: String = "",
    @SerialName("from_endpoint") val fromEndpoint: String = "",
    @SerialName("to_endpoint") val toEndpoint: String = "",
    @SerialName("relay_host") val relayHost: String = "",
    @SerialName("rtt_ms") val rttMs: Long = 0L,
    @SerialName("static_public_key_pinned") val staticPublicKeyPinned: Boolean = false,
    @SerialName("spki_pinned") val spkiPinned: Boolean = false,
    val reason: String = "",
    val timestamp: String = "",
)

@Serializable
data class RouteDiagnosticsDto(
    @SerialName("active_tier") val activeTier: String = "",
    @SerialName("active_endpoint") val activeEndpoint: String = "",
    @SerialName("preferred_route") val preferredRoute: String = "auto",
    @SerialName("relay_host") val relayHost: String = "",
    @SerialName("relay_static_public_key") val relayStaticPublicKey: String = "",
    @SerialName("static_public_key_pinned") val staticPublicKeyPinned: Boolean = false,
    @SerialName("spki_pinned") val spkiPinned: Boolean = false,
    @SerialName("spki_pin_count") val spkiPinCount: Int = 0,
    @SerialName("e2e_encrypted") val e2eEncrypted: Boolean = false,
    @SerialName("rtt_ms") val rttMs: Long = 0L,
    @SerialName("last_transition") val lastTransition: RouteEventDto? = null,
    @SerialName("upgrade_count") val upgradeCount: Int = 0,
    @SerialName("downgrade_count") val downgradeCount: Int = 0,
    @SerialName("updated_at") val updatedAt: String = "",
)

enum class RouteTierKind {
    LAN,
    TAILSCALE,
    RELAY,
    UNKNOWN,
}

data class TransparentRouteBadgeState(
    val tier: RouteTierKind,
    val rttMs: Int,
    val isEndToEndEncrypted: Boolean,
    val relayHost: String,
    val staticPublicKeyPinned: Boolean,
    val spkiPinned: Boolean,
    val spkiPinCount: Int,
    val preferredRoute: String,
    val canTryLanUpgrade: Boolean,
)

fun normalizeRouteTierKind(rawTier: String?, fallbackVia: String? = null): RouteTierKind {
    val primary = rawTier?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty()
    val candidate = primary.ifEmpty { fallbackVia?.trim()?.lowercase(java.util.Locale.ROOT).orEmpty() }
    return when (candidate) {
        "lan", "primary" -> RouteTierKind.LAN
        "tailscale", "fallback" -> RouteTierKind.TAILSCALE
        "relay" -> RouteTierKind.RELAY
        else -> RouteTierKind.UNKNOWN
    }
}

fun extractEndpointHost(rawUrl: String?): String {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return ""
    val withoutScheme = trimmed.substringAfter("://", "")
    if (withoutScheme.isEmpty()) return ""
    return withoutScheme.substringBefore('/').substringBefore('?').substringBefore('#').lowercase(java.util.Locale.ROOT)
}

/**
 * Resolves transparent 3-tier route presentation (LAN Direct / Tailscale / E2EE Relay),
 * live RTT, E2EE lock state, Relay host, and pinning posture without ever disguising
 * a Relay route as direct LAN.
 */
fun resolveTransparentRoute(
    activeHost: HostProfileDto?,
    routeDiagnostics: RouteDiagnosticsDto?,
    activeRouteTier: String?,
    activeVia: String?,
    activeEndpoint: String?,
    rttMs: Int,
    relayEncrypted: Boolean,
    relayHost: String? = null,
    staticPublicKeyPinned: Boolean = false,
    spkiPinned: Boolean = false,
): TransparentRouteBadgeState {
    val tier = normalizeRouteTierKind(
        rawTier = routeDiagnostics?.activeTier?.takeIf { it.isNotBlank() } ?: activeRouteTier,
        fallbackVia = activeVia,
    )
    val effectiveRtt = routeDiagnostics?.rttMs?.toInt()?.takeIf { it > 0 }
        ?: rttMs.takeIf { it > 0 }
        ?: activeHost?.lastRttMs?.takeIf { it > 0 }
        ?: 0
    val ep = routeDiagnostics?.activeEndpoint?.takeIf { it.isNotBlank() }
        ?: activeEndpoint?.takeIf { it.isNotBlank() }
        ?: activeHost?.primaryUrl.orEmpty()
    val effectiveRelayHost = if (tier == RouteTierKind.RELAY) {
        routeDiagnostics?.relayHost?.takeIf { it.isNotBlank() }
            ?: relayHost?.takeIf { it.isNotBlank() }
            ?: extractEndpointHost(ep)
    } else {
        ""
    }
    val effectiveEncrypted = when {
        tier == RouteTierKind.RELAY -> true
        routeDiagnostics != null -> routeDiagnostics.e2eEncrypted || relayEncrypted
        relayEncrypted -> true
        ep.startsWith("https://", ignoreCase = true) || ep.startsWith("wss://", ignoreCase = true) -> true
        activeHost != null -> activeHost.tls
        else -> false
    }
    val effectiveStaticPinned = tier == RouteTierKind.RELAY &&
        (routeDiagnostics?.staticPublicKeyPinned == true || staticPublicKeyPinned)
    val effectiveSpkiPinned = routeDiagnostics?.spkiPinned == true || spkiPinned ||
        (tier != RouteTierKind.RELAY && effectiveEncrypted && !activeHost?.tlsFingerprint.isNullOrBlank())
    val effectiveSpkiPinCount = routeDiagnostics?.spkiPinCount?.takeIf { it > 0 }
        ?: if (effectiveSpkiPinned) 1 else 0
    val preferred = routeDiagnostics?.preferredRoute?.takeIf { it.isNotBlank() }
        ?: activeHost?.effectivePreferredRoute()
        ?: RoutePreference.AUTO
    val canUpgrade = preferred == RoutePreference.AUTO &&
        (tier == RouteTierKind.TAILSCALE || tier == RouteTierKind.RELAY)
    return TransparentRouteBadgeState(
        tier = tier,
        rttMs = effectiveRtt,
        isEndToEndEncrypted = effectiveEncrypted,
        relayHost = effectiveRelayHost,
        staticPublicKeyPinned = effectiveStaticPinned,
        spkiPinned = effectiveSpkiPinned,
        spkiPinCount = effectiveSpkiPinCount,
        preferredRoute = preferred,
        canTryLanUpgrade = canUpgrade,
    )
}

@Serializable
data class CoreScopeDto(
    @SerialName("demo_mode") val demoMode: Boolean = false,
    @SerialName("active_tab") val activeTab: Int = 0,
    @SerialName("active_host") val activeHost: HostProfileDto? = null,
    val prefs: AppPreferencesDto = AppPreferencesDto(),
    @SerialName("active_locale") val activeLocale: String = "en",
    @SerialName("system_dark") val systemDark: Boolean = false,
    val phase: String = "disconnected",
    @SerialName("sse_state") val sseState: String = "",
    val online: Boolean = true,
    val suspended: Boolean = false,
    @SerialName("biometric_locked") val biometricLocked: Boolean = false,
    @SerialName("rtt_ms") val rttMs: Int = 0,
    @SerialName("active_via") val activeVia: String? = null,
    @SerialName("active_route_tier") val activeRouteTier: String? = null,
    @SerialName("active_endpoint") val activeEndpoint: String? = null,
    @SerialName("relay_encrypted") val relayEncrypted: Boolean = false,
    @SerialName("relay_host") val relayHost: String? = null,
    @SerialName("static_public_key_pinned") val staticPublicKeyPinned: Boolean = false,
    @SerialName("spki_pinned") val spkiPinned: Boolean = false,
    @SerialName("route_diagnostics") val routeDiagnostics: RouteDiagnosticsDto? = null,
    @SerialName("relay_pending_code") val relayPendingCode: String = "",
    @SerialName("tenant_id") val tenantId: String? = null,
    val identity: CurrentIdentityDto? = null,
    @SerialName("needs_you_available") val needsYouAvailable: Boolean = false,
    @SerialName("needs_you_counts") val needsYouCounts: NeedsYouInboxCountsDto = NeedsYouInboxCountsDto(),
    @SerialName("pending_decision_count") val pendingDecisionCount: Int = 0,
    @SerialName("blocked_terminal_count") val blockedTerminalCount: Int = 0,
    @SerialName("unread_room_total") val unreadRoomTotal: Long = 0L,
    @SerialName("offline_viewing_cache") val offlineViewingCache: Boolean = false,
    @SerialName("status_message") val statusMessage: String? = null,
    @SerialName("transient_error") val transientError: String? = null,
    @SerialName("pending_pair_uri") val pendingPairUri: String = "",
    @SerialName("pending_deep_link") val pendingDeepLink: String = "",
    @SerialName("composer_return_sends") val composerReturnSends: Boolean = false,
    @SerialName("workspace_verified") val workspaceVerified: Boolean? = null,
    @SerialName("workspace_scope") val workspaceScope: String? = null,
    @SerialName("workspace_generation") val workspaceGeneration: ULong? = null,
) {
    val isConnected: Boolean
        get() = phase == "connected" || demoMode

    /**
     * Resolves the active human actor ID for the current tenant, failing closed
     * (empty string) when the tenant is known but no actor matches it.
     */
    fun currentActorId(): String {
        val actors = identity?.actors.orEmpty()
        if (actors.isEmpty()) return if (demoMode) "act_alex" else ""
        val tid = tenantId?.trim().orEmpty()
        if (tid.isNotEmpty()) {
            return actors.firstOrNull { it.tenantId == tid }?.id.orEmpty()
        }
        return actors.first().id
    }
}

@Serializable
data class CurrentIdentityDto(
    val actors: List<ActorDto> = emptyList(),
    val account: AccountRefDto? = null,
)

@Serializable
data class AccountRefDto(val id: String = "")

@Serializable
data class ActorRefDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val kind: String = "agent",
    @SerialName("display_name") val displayName: String = "",
)

@Serializable
data class ActorDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val kind: String = "agent",
    @SerialName("display_name") val displayName: String = "",
)

@Serializable
data class TenantAgentDto(
    val actor: ActorDto = ActorDto(),
    @SerialName("agent_type") val agentType: String = "specialist",
    @SerialName("avatar_key") val avatarKey: String? = null,
    @SerialName("avatar_image_url") val avatarImageUrl: String? = null,
    val description: String = "",
)

@Serializable
data class LatestMessageSummaryDto(
    val id: String = "",
    @SerialName("room_seq") val roomSeq: Long = 0L,
    @SerialName("raw_message") val rawMessage: String = "",
    @SerialName("message_kind") val messageKind: String = "conversation",
    val author: ActorRefDto = ActorRefDto(),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class RoomListItemDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val kind: String = "group",
    val name: String = "",
    val description: String? = null,
    @SerialName("created_by") val createdBy: ActorRefDto = ActorRefDto(),
    @SerialName("direct_peer") val directPeer: ActorRefDto? = null,
    @SerialName("parent_room_id") val parentRoomId: String? = null,
    @SerialName("root_message_id") val rootMessageId: String? = null,
    @SerialName("direct_peer_active") val directPeerActive: Boolean? = null,
    @SerialName("direct_peer_archived") val directPeerArchived: Boolean? = null,
    @SerialName("side_chat_of_room_id") val sideChatOfRoomId: String? = null,
    @SerialName("member_preview") val memberPreview: List<ActorRefDto> = emptyList(),
    @SerialName("latest_message") val latestMessage: LatestMessageSummaryDto? = null,
    @SerialName("latest_room_seq") val latestRoomSeq: Long = 0L,
    @SerialName("read_through_room_seq") val readThroughRoomSeq: Long = 0L,
    @SerialName("unread_message_count") val unreadMessageCount: Long = 0L,
    @SerialName("unread_mention_count") val unreadMentionCount: Long = 0L,
    @SerialName("pinned_at") val pinnedAt: String? = null,
    @SerialName("archived_at") val archivedAt: String? = null,
    val participation: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isPinned: Boolean get() = !pinnedAt.isNullOrBlank()
    val isArchived: Boolean get() = !archivedAt.isNullOrBlank()
    val isLeft: Boolean get() = participation == RoomParticipation.LEFT
    val isDirect: Boolean get() = kind == "direct"
    val isGroup: Boolean get() = kind == "group" || kind == "room" || kind == "work"
}

@Serializable
data class MessageSegmentDto(
    val type: String = "text",
    val content: String = "",
    val html: String? = null,
    val actor: ActorRefDto? = null,
    @SerialName("target_type") val targetType: String? = null,
    val target: String? = null,
)

@Serializable
data class MessageCardActorRefDto(
    val id: String = "",
    val kind: String = "agent",
    @SerialName("display_name") val displayName: String = "",
)

@Serializable
data class DecisionCardDto(
    @SerialName("card_type") val cardType: String = "decision_requested",
    @SerialName("decision_id") val decisionId: String = "",
    val kind: String = "runtime_permission",
    val status: String = "pending",
    val title: String = "",
    val intent: String = "",
    val version: Long = 1L,
    @SerialName("payload_digest") val payloadDigest: String? = null,
    val requester: MessageCardActorRefDto = MessageCardActorRefDto(),
    @SerialName("decision_owner") val decisionOwner: MessageCardActorRefDto = MessageCardActorRefDto(),
    @SerialName("decided_by") val decidedBy: MessageCardActorRefDto? = null,
    val outcome: String? = null,
    val answer: JsonElement? = null,
    @SerialName("decided_at") val decidedAt: String? = null,
    @SerialName("expires_at") val expiresAt: String? = null,
    @SerialName("agent_change") val agentChange: JsonElement? = null,
    @SerialName("browser_connection") val browserConnection: JsonElement? = null,
    @SerialName("cli_action_confirmation") val cliActionConfirmation: JsonElement? = null,
    @SerialName("computer_permission") val computerPermission: JsonElement? = null,
    @SerialName("connection_auth") val connectionAuth: JsonElement? = null,
    @SerialName("connector_write") val connectorWrite: JsonElement? = null,
    @SerialName("external_access_request") val externalAccessRequest: JsonElement? = null,
    @SerialName("profile_setup") val profileSetup: JsonElement? = null,
    @SerialName("provider_key") val providerKey: JsonElement? = null,
    val question: JsonElement? = null,
    @SerialName("room_creation") val roomCreation: JsonElement? = null,
    @SerialName("runtime_permission") val runtimePermission: JsonElement? = null,
    @SerialName("search_key") val searchKey: JsonElement? = null,
) {
    val isPending: Boolean
        get() = status.trim().lowercase() in setOf("pending", "open", "waiting", "requested")

    fun extractedCommand(): String? = approvalDetails().command

    fun extractedCwd(): String? = approvalDetails().cwd

    fun extractedDiff(): String? = approvalDetails().diff

    /**
     * Decodes the approval payload shared with the TeamHub backend.
     * runtime_permission cards carry `tool`, `input`, `patch`, a `script`
     * object and `rationale`; the demo seed only shipped `command`/`cmd`, so
     * real hosts hid the command, script and patch from reviewers (#620).
     */
    fun approvalDetails(): ApprovalDetailsDto {
        val obj = (runtimePermission ?: computerPermission ?: connectorWrite) as? JsonObject
            ?: return ApprovalDetailsDto()
        val script = obj["script"] as? JsonObject
        fun field(vararg keys: String): String? = keys.firstNotNullOfOrNull { key ->
            (obj[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        }
        fun scriptField(key: String): String? =
            (script?.get(key) as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        return ApprovalDetailsDto(
            tool = field("tool", "app"),
            command = field("input", "command", "cmd", "action"),
            cwd = field("cwd"),
            diff = field("patch", "diff", "preview"),
            scriptPath = scriptField("path"),
            scriptBody = scriptField("body"),
            rationale = field("rationale"),
        )
    }
}

/**
 * TeamHub accepts only the verbs "approve"/"deny" on POST /v0/decisions/:id;
 * "approved"/"denied" are server-side outcomes. Sending an outcome as the
 * decision made every real-host approval fail with ErrInvalid (#620).
 */
object DecisionCommand {
    const val APPROVE: String = "approve"
    const val DENY: String = "deny"
}

data class ApprovalDetailsDto(
    val tool: String? = null,
    val command: String? = null,
    val cwd: String? = null,
    val diff: String? = null,
    val scriptPath: String? = null,
    val scriptBody: String? = null,
    val rationale: String? = null,
) {
    val hasExpandableDetails: Boolean
        get() = !diff.isNullOrBlank() ||
            !scriptBody.isNullOrBlank() ||
            !rationale.isNullOrBlank() ||
            (!command.isNullOrBlank() && (command.contains('\n') || command.length > 48))

    val hasDetails: Boolean
        get() = !command.isNullOrBlank() || hasExpandableDetails
}

@Serializable
data class MessageDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("room_seq") val roomSeq: Long? = null,
    val author: ActorRefDto = ActorRefDto(),
    @SerialName("message_kind") val messageKind: String = "conversation",
    @SerialName("raw_message") val rawMessage: String = "",
    val segments: List<MessageSegmentDto>? = null,
    val attachments: List<MessageAttachmentDto> = emptyList(),
    val card: DecisionCardDto? = null,
    @SerialName("card_title") val cardTitle: String? = null,
    @SerialName("card_kind") val cardKind: String? = null,
    val reactions: List<MessageReactionDto> = emptyList(),
    @SerialName("reply_to_message_id") val replyToMessageId: String? = null,
    @SerialName("target_computer_id") val targetComputerId: String = "",
    val thread: MessageThreadSummaryDto? = null,
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class PendingDecisionDto(
    @SerialName("room_id") val roomId: String = "",
    @SerialName("room_name") val roomName: String = "",
    @SerialName("room_kind") val roomKind: String = "group",
    @SerialName("message_id") val messageId: String = "",
    val card: DecisionCardDto = DecisionCardDto(),
    @SerialName("created_at") val createdAt: String = "",
    val snoozed: Boolean = false,
    @SerialName("snoozed_until") val snoozedUntil: String? = null,
)

@Serializable
data class BlockedTerminalDto(
    val id: String = "",
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("computer_name") val computerName: String = "",
    @SerialName("computer_online") val computerOnline: Boolean = true,
    val address: String = "",
    val machine: String? = null,
    val turn: JsonPrimitive? = null,
    @SerialName("status_ms") val statusMs: Long = 0L,
    val app: String? = null,
    val name: String? = null,
    val cwd: String? = null,
    val title: String? = null,
    @SerialName("room_id") val roomId: String? = null,
    @SerialName("room_name") val roomName: String? = null,
    @SerialName("block_kind") val blockKind: String? = null,
    @SerialName("block_reason") val blockReason: String? = null,
    val tail: String? = null,
    val snoozed: Boolean = false,
    @SerialName("snoozed_until") val snoozedUntil: String? = null,
)

@Serializable
data class RoomsScopeDto(
    val rooms: List<RoomListItemDto> = emptyList(),
    val organization: RoomSidebarOrganizationDto = RoomSidebarOrganizationDto(),
    @SerialName("working_room_ids") val workingRoomIds: Map<String, Boolean> = emptyMap(),
    @SerialName("running_tasks_by_room") val runningTasksByRoom: Map<String, List<TenantRunningTaskDto>> = emptyMap(),
    @SerialName("pending_decisions") val pendingDecisions: List<PendingDecisionDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
)

@Serializable
data class RoomDetailScopeDto(
    @SerialName("room_id") val roomId: String = "",
    val room: RoomListItemDto? = null,
    val messages: List<MessageDto> = emptyList(),
    @SerialName("has_more") val hasMore: Boolean = false,
    val draft: String = "",
    @SerialName("draft_reply_to_id") val draftReplyToId: String = "",
    @SerialName("draft_target_computer_id") val draftTargetComputerId: String = "",
    @SerialName("retracted_message_ids") val retractedMessageIds: List<String> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    @SerialName("run_statuses") val runStatuses: List<RoomRunStatusDto> = emptyList(),
    @SerialName("running_tasks") val runningTasks: List<TenantRunningTaskDto> = emptyList(),
)

@Serializable
data class LiveScopeDto(
    @SerialName("pending_decisions") val pendingDecisions: List<PendingDecisionDto> = emptyList(),
    @SerialName("blocked_terminals") val blockedTerminals: List<BlockedTerminalDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    @SerialName("needs_you_available") val needsYouAvailable: Boolean = false,
    @SerialName("needs_you_counts") val needsYouCounts: NeedsYouInboxCountsDto = NeedsYouInboxCountsDto(),
    @SerialName("active_runs") val activeRuns: List<RoomRunStatusDto> = emptyList(),
    @SerialName("running_tasks") val runningTasks: List<TenantRunningTaskDto> = emptyList(),
    @SerialName("snoozed_decisions") val snoozedDecisions: List<PendingDecisionDto> = emptyList(),
    @SerialName("snoozed_terminals") val snoozedTerminals: List<BlockedTerminalDto> = emptyList(),
)

@Serializable
data class WorkItemDto(
    val id: String = "",
    val title: String = "",
    val status: String = "open", // "open" | "in_progress" | "done"
    @SerialName("assignee_id") val assigneeId: String? = null,
    @SerialName("assignee_name") val assigneeName: String? = null,
    @SerialName("room_id") val roomId: String? = null,
    @SerialName("updated_at") val updatedAt: String = "",
    val category: String = "task", // "task" | "routine" | "note"
) {
    val isDone: Boolean get() = status == "done"
}

@Serializable
data class LibraryDocDto(
    val id: String = "",
    val title: String = "",
    val kind: String = "doc",
    @SerialName("updated_at") val updatedAt: String = "",
    val summary: String = "",
)

@Serializable
data class RemoteWorkItemAssignmentDto(
    val actor: ActorRefDto = ActorRefDto(),
)

@Serializable
data class RemoteWorkItemDto(
    val id: String = "",
    val kind: String = "task",
    val title: String = "",
    val state: String = "open",
    @SerialName("origin_room_id") val originRoomId: String? = null,
    @SerialName("work_room_id") val workRoomId: String? = null,
    val assignees: List<RemoteWorkItemAssignmentDto> = emptyList(),
    @SerialName("updated_at") val updatedAt: String = "",
) {
    fun toUiModel(): WorkItemDto {
        val assignee = assignees.firstOrNull()?.actor
        val normalizedStatus = when (state.lowercase()) {
            "done", "completed", "closed", "resolved" -> "done"
            "in_progress", "running", "active", "working" -> "in_progress"
            else -> "open"
        }
        return WorkItemDto(
            id = id,
            title = title,
            status = normalizedStatus,
            assigneeId = assignee?.id?.takeIf { it.isNotBlank() },
            assigneeName = assignee?.displayName?.takeIf { it.isNotBlank() },
            roomId = workRoomId?.takeIf { it.isNotBlank() } ?: originRoomId?.takeIf { it.isNotBlank() },
            updatedAt = updatedAt,
            category = "task",
        )
    }
}

@Serializable
data class RemoteRoutineDto(
    val id: String = "",
    @SerialName("room_id") val roomId: String = "",
    val name: String = "",
    val instruction: String = "",
    val enabled: Boolean = true,
    @SerialName("mention_actor_id") val mentionActorId: String? = null,
    @SerialName("updated_at") val updatedAt: String = "",
) {
    fun toUiModel(actorNamesById: Map<String, String> = emptyMap()): WorkItemDto = WorkItemDto(
        id = id,
        title = name.ifBlank { instruction },
        status = if (enabled) "in_progress" else "done",
        assigneeId = mentionActorId?.takeIf { it.isNotBlank() },
        assigneeName = mentionActorId?.let { actorNamesById[it] },
        roomId = roomId.takeIf { it.isNotBlank() },
        updatedAt = updatedAt,
        category = "routine",
    )
}

@Serializable
data class RemotePocketNoteDto(
    val date: String = "",
    val text: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    fun toUiModel(index: Int): WorkItemDto = WorkItemDto(
        id = "pocket_${date.ifBlank { index.toString() }}_$index",
        title = text.trim(),
        status = "open",
        assigneeId = null,
        assigneeName = null,
        roomId = null,
        updatedAt = updatedAt.ifBlank { date },
        category = "note",
    )
}

@Serializable
data class WorkScopeDto(
    @SerialName("work_items") val workItems: List<RemoteWorkItemDto> = emptyList(),
    val routines: List<RemoteRoutineDto> = emptyList(),
    @SerialName("pocket_notes") val pocketNotes: List<RemotePocketNoteDto> = emptyList(),
) {
    val isEmpty: Boolean
        get() = workItems.isEmpty() && routines.isEmpty() && pocketNotes.isEmpty()

    fun toUiWorkItems(actorNamesById: Map<String, String> = emptyMap()): List<WorkItemDto> = buildList {
        workItems.forEach { add(it.toUiModel()) }
        routines.forEach { add(it.toUiModel(actorNamesById)) }
        pocketNotes.forEachIndexed { idx, note ->
            if (note.text.isNotBlank()) {
                add(note.toUiModel(idx))
            }
        }
    }
}

@Serializable
data class RemoteDocumentDto(
    val id: String = "",
    val title: String = "",
    val format: String = "",
    @SerialName("representation_format") val representationFormat: String = "",
    val status: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    fun toLibraryDocDto(): LibraryDocDto = LibraryDocDto(
        id = id,
        title = title,
        kind = format.ifBlank { representationFormat }.ifBlank { "doc" },
        updatedAt = updatedAt,
        // Empty summary lets the UI fall back to a localized placeholder.
        summary = status,
    )
}

/**
 * Result of `pair.probePin`: the trust-on-first-use probe the PIN sheet shows
 * so users can compare the desktop fingerprint before confirming (#620).
 */
@Serializable
data class PairProbeDto(
    @SerialName("protocol_version") val protocolVersion: Int = 0,
    @SerialName("host_id") val hostId: String = "",
    @SerialName("host_name") val hostName: String = "",
    @SerialName("desktop_version") val desktopVersion: String = "",
    @SerialName("pairing_open") val pairingOpen: Boolean = false,
    val tls: Boolean = false,
    @SerialName("tls_fingerprint") val tlsFingerprint: String = "",
    @SerialName("observed_fingerprint") val observedFingerprint: String = "",
    @SerialName("short_code") val shortCode: String = "",
    @SerialName("rtt_ms") val rttMs: Long = 0L,
) {
    val displayCode: String get() = shortCode.ifBlank { observedFingerprint }
}

@Serializable
data class LibraryScopeDto(
    val agents: List<TenantAgentDto> = emptyList(),
    val actors: List<ActorDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val documents: List<RemoteDocumentDto> = emptyList(),
    @SerialName("skill_manifests") val skillManifests: List<SkillManifestDto> = emptyList(),
)

@Serializable
data class SettingsScopeDto(
    val prefs: AppPreferencesDto = AppPreferencesDto(),
    @SerialName("active_locale") val activeLocale: String = "en",
    val hosts: List<HostProfileDto> = emptyList(),
    @SerialName("active_host") val activeHost: HostProfileDto? = null,
    @SerialName("companion_devices") val companionDevices: List<CompanionDeviceDto> = emptyList(),
    @SerialName("route_diagnostics") val routeDiagnostics: RouteDiagnosticsDto? = null,
    @SerialName("cache_stats") val cacheStats: CacheStatsDto = CacheStatsDto(),
    val update: UpdaterSnapshotDto = UpdaterSnapshotDto(),
)

@Serializable
data class VoicePreparedSessionDto(
    val allowed: Boolean = false,
    @SerialName("policy_reason") val policyReason: String? = null,
    @SerialName("fallback_purpose") val fallbackPurpose: String? = null,
    @SerialName("session_id") val sessionId: String? = null,
    @SerialName("room_id") val roomId: String = "",
    val purpose: String = "live",
    val endpoint: String? = null,
    val token: String? = null,
    val generation: Long = 0L,
    @SerialName("expires_at") val expiresAt: String? = null,
    @SerialName("reply_track_name") val replyTrackName: String = "",
    @SerialName("data_topic") val dataTopic: String = "",
    val demo: Boolean = false,
)

@Serializable
data class QrDecodeResultDto(
    val found: Boolean = false,
    val text: String = "",
    @SerialName("is_pairing_uri") val isPairingUri: Boolean = false,
    val mode: String? = null,
    val kind: String? = null,
    @SerialName("host_name") val hostName: String? = null,
    @SerialName("relay_count") val relayCount: Int = 0,
    @SerialName("static_public_key_pinned") val staticPublicKeyPinned: Boolean = false,
    @SerialName("spki_pinned") val spkiPinned: Boolean = false,
    val error: String? = null,
)

private val API_ERROR_PREFIX_RE = Regex("""^(?:api\s+\d{3}\s+[A-Z0-9_]+:\s*|api\s+\d{3}:\s*|corebridge:\s*|state:\s*|discovery:\s*)""", RegexOption.IGNORE_CASE)
private val DETAILS_INTERNAL_PREFIX_RE = Regex("""\bDetails:\s*(?:discovery|api|state|corebridge):\s*""", RegexOption.IGNORE_CASE)
private val MD_LINK_RE = Regex("""\[([^\]]+)]\([^)]*\)""")
private val MD_HEADING_RE = Regex("""(?m)^\s{0,3}#{1,6}\s+""")
private val MD_BLOCKQUOTE_RE = Regex("""(?m)^\s*>\s?""")
private val MD_FENCE_RE = Regex("""```[a-zA-Z0-9_-]*""")
private val MD_INLINE_MARKERS_RE = Regex("""(\*\*|__|~~|`)""")
private val MULTI_SPACE_RE = Regex("""\s+""")

/**
 * Strips raw Go transport/API error prefixes (such as `api 401 INVALID_CODE:`,
 * `api 403 FORBIDDEN_PATH:`, `Details: discovery:`) into clean user-facing copy.
 */
fun sanitizeCoreErrorMessage(raw: String?): String? {
    var text = raw?.trim().orEmpty()
    if (text.isEmpty()) return null
    text = DETAILS_INTERNAL_PREFIX_RE.replace(text, "")
    // Unwrap nested internal prefixes at most 3 times.
    repeat(3) {
        val stripped = API_ERROR_PREFIX_RE.replaceFirst(text, "").trim()
        if (stripped == text) return@repeat
        text = stripped
    }
    return text.ifEmpty { null }
}

/**
 * Preserves an active UI action error banner across background `snapshot.changed`
 * events whose `core.transient_error` did not actually change.
 */
fun resolveBannerErrorOnCoreSnapshot(
    previousBannerError: String?,
    previousCoreError: String?,
    incomingCoreError: String?,
): String? = if (incomingCoreError != previousCoreError) {
    incomingCoreError
} else {
    previousBannerError
}

/**
 * Auto-normalizes bare `host:port` / `hostname` input on the PIN pairing sheet to
 * `https://<host>` while keeping explicit `http://` or `https://` schemes untouched.
 */
fun normalizePinHostUrl(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    val lower = trimmed.lowercase(java.util.Locale.ROOT)
    if (lower.startsWith("https://") || lower.startsWith("http://")) {
        return trimmed.trimEnd('/')
    }
    return "https://${trimmed.trimEnd('/')}"
}

/**
 * Formats a 6-digit Noise_XK Relay confirmation code for high-legibility visual comparison
 * (e.g. `"886200"` -> `"886 200"`).
 */
fun formatRelayConfirmationCode(raw: String): String {
    val digits = raw.filter { it.isDigit() }
    return if (digits.length == 6) {
        "${digits.substring(0, 3)} ${digits.substring(3, 6)}"
    } else {
        raw.trim()
    }
}

/**
 * Strips common Markdown markers from room list message previews so chat rows
 * render clean single-line text instead of raw `##`, `**`, or backticks.
 */
fun stripMarkdownPreview(raw: String): String {
    var out = raw
    out = MD_FENCE_RE.replace(out, " ")
    out = MD_LINK_RE.replace(out, "$1")
    out = MD_HEADING_RE.replace(out, "")
    out = MD_BLOCKQUOTE_RE.replace(out, "")
    out = MD_INLINE_MARKERS_RE.replace(out, "")
    out = MULTI_SPACE_RE.replace(out, " ").trim()
    return out
}

private val KNOWN_CONNECTOR_LABELS: Map<String, String> = mapOf(
    "google_calendar" to "Google Calendar",
    "google_drive" to "Google Drive",
    "google_mail" to "Gmail",
    "gmail" to "Gmail",
    "github" to "GitHub",
    "gitlab" to "GitLab",
    "linear" to "Linear",
    "notion" to "Notion",
    "slack" to "Slack",
    "feishu" to "Feishu",
    "lark" to "Lark",
    "outlook" to "Outlook",
    "jira" to "Jira",
    "confluence" to "Confluence",
    "discord" to "Discord",
    "telegram" to "Telegram",
)

/**
 * Humanizes connector/provider slugs (e.g. `google_calendar` -> `Google Calendar`).
 */
fun formatConnectorDisplayName(slug: String): String {
    val trimmed = slug.trim()
    if (trimmed.isEmpty()) return ""
    val key = trimmed.lowercase(java.util.Locale.ROOT)
    KNOWN_CONNECTOR_LABELS[key]?.let { return it }
    if (!trimmed.contains('_') && !trimmed.contains('-')) return trimmed
    return trimmed
        .split('_', '-')
        .filter { it.isNotBlank() }
        .joinToString(" ") { part ->
            part.replaceFirstChar { ch ->
                if (ch.isLowerCase()) ch.titlecase(java.util.Locale.ROOT) else ch.toString()
            }
        }
}

/**
 * Builds a clean human-readable Android device name from Build.MANUFACTURER and Build.MODEL
 * (never emitting `"localhost"`).
 */
fun formatAndroidDeviceName(manufacturer: String?, model: String?): String {
    val cleanMfg = manufacturer?.trim().orEmpty()
        .takeUnless { it.equals("unknown", ignoreCase = true) || it.equals("localhost", ignoreCase = true) }
        .orEmpty()
    val cleanModel = model?.trim().orEmpty()
        .takeUnless { it.equals("unknown", ignoreCase = true) || it.equals("localhost", ignoreCase = true) }
        .orEmpty()
    val combined = when {
        cleanModel.isEmpty() -> cleanMfg
        cleanMfg.isEmpty() -> cleanModel
        cleanModel.startsWith(cleanMfg, ignoreCase = true) -> cleanModel
        else -> "$cleanMfg $cleanModel"
    }
    return combined.replace(MULTI_SPACE_RE, " ").trim().take(64)
}
