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
    explicitNulls = false
    coerceInputValues = true
    isLenient = false
}

const val CORE_SCHEMA_VERSION: Int = 1

@Serializable
data class StartConfigDto(
    val v: Int = CORE_SCHEMA_VERSION,
    @SerialName("data_dir") val dataDir: String = "",
    @SerialName("cache_dir") val cacheDir: String = "",
    @SerialName("app_version") val appVersion: String = "",
    @SerialName("version_code") val versionCode: Long = 0L,
    val platform: String = "android",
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
)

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
)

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
    val figure: String = "polar_bear",
    val drawable: String = "avatar_polar_bear",
    @SerialName("bg_hex") val bgHex: String = "#BA4734",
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
    @SerialName("preferred_route") val preferredRoute: String? = null,
    val tls: Boolean = true,
    @SerialName("tls_fingerprint") val tlsFingerprint: String? = null,
    @SerialName("allow_plain_http") val allowPlainHttp: Boolean = false,
    @SerialName("desktop_version") val desktopVersion: String? = null,
    @SerialName("account_email") val accountEmail: String? = null,
    @SerialName("last_rtt_ms") val lastRttMs: Int = 0,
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
    @SerialName("tenant_id") val tenantId: String? = null,
    @SerialName("needs_you_available") val needsYouAvailable: Boolean = false,
    @SerialName("needs_you_counts") val needsYouCounts: NeedsYouInboxCountsDto = NeedsYouInboxCountsDto(),
    @SerialName("pending_decision_count") val pendingDecisionCount: Int = 0,
    @SerialName("blocked_terminal_count") val blockedTerminalCount: Int = 0,
    @SerialName("unread_room_total") val unreadRoomTotal: Long = 0L,
    @SerialName("offline_viewing_cache") val offlineViewingCache: Boolean = false,
    @SerialName("status_message") val statusMessage: String? = null,
    @SerialName("transient_error") val transientError: String? = null,
    @SerialName("composer_return_sends") val composerReturnSends: Boolean = false,
) {
    val isConnected: Boolean
        get() = phase == "connected" || demoMode
}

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
    @SerialName("member_preview") val memberPreview: List<ActorRefDto> = emptyList(),
    @SerialName("latest_message") val latestMessage: LatestMessageSummaryDto? = null,
    @SerialName("latest_room_seq") val latestRoomSeq: Long = 0L,
    @SerialName("read_through_room_seq") val readThroughRoomSeq: Long = 0L,
    @SerialName("unread_message_count") val unreadMessageCount: Long = 0L,
    @SerialName("unread_mention_count") val unreadMentionCount: Long = 0L,
    @SerialName("pinned_at") val pinnedAt: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isPinned: Boolean get() = !pinnedAt.isNullOrBlank()
    val isDirect: Boolean get() = kind == "direct"
    val isGroup: Boolean get() = kind == "group" || kind == "work"
}

@Serializable
data class MessageSegmentDto(
    val type: String = "text",
    val content: String = "",
    val html: String? = null,
    val actor: ActorRefDto? = null,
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
    val requester: MessageCardActorRefDto = MessageCardActorRefDto(),
    @SerialName("decision_owner") val decisionOwner: MessageCardActorRefDto = MessageCardActorRefDto(),
    val outcome: String? = null,
    @SerialName("decided_at") val decidedAt: String? = null,
    @SerialName("runtime_permission") val runtimePermission: JsonElement? = null,
    @SerialName("computer_permission") val computerPermission: JsonElement? = null,
    @SerialName("connector_write") val connectorWrite: JsonElement? = null,
    @SerialName("external_access_request") val externalAccessRequest: JsonElement? = null,
) {
    val isPending: Boolean get() = status == "pending"

    fun extractedCommand(): String? {
        val obj = (runtimePermission ?: computerPermission ?: connectorWrite) as? JsonObject ?: return null
        return (obj["command"] as? JsonPrimitive)?.contentOrNull
            ?: (obj["cmd"] as? JsonPrimitive)?.contentOrNull
            ?: (obj["action"] as? JsonPrimitive)?.contentOrNull
    }

    fun extractedCwd(): String? {
        val obj = (runtimePermission ?: computerPermission) as? JsonObject ?: return null
        return (obj["cwd"] as? JsonPrimitive)?.contentOrNull
    }

    fun extractedDiff(): String? {
        val obj = (runtimePermission ?: computerPermission ?: connectorWrite) as? JsonObject ?: return null
        return (obj["diff"] as? JsonPrimitive)?.contentOrNull
            ?: (obj["preview"] as? JsonPrimitive)?.contentOrNull
    }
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
    val card: DecisionCardDto? = null,
    @SerialName("card_title") val cardTitle: String? = null,
    @SerialName("card_kind") val cardKind: String? = null,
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
)

@Serializable
data class RoomsScopeDto(
    val rooms: List<RoomListItemDto> = emptyList(),
    @SerialName("working_room_ids") val workingRoomIds: Map<String, Boolean> = emptyMap(),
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
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
)

@Serializable
data class LiveScopeDto(
    @SerialName("pending_decisions") val pendingDecisions: List<PendingDecisionDto> = emptyList(),
    @SerialName("blocked_terminals") val blockedTerminals: List<BlockedTerminalDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    @SerialName("needs_you_available") val needsYouAvailable: Boolean = false,
    @SerialName("needs_you_counts") val needsYouCounts: NeedsYouInboxCountsDto = NeedsYouInboxCountsDto(),
)

@Serializable
data class LibraryScopeDto(
    val agents: List<TenantAgentDto> = emptyList(),
    val actors: List<ActorDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
)

@Serializable
data class SettingsScopeDto(
    val prefs: AppPreferencesDto = AppPreferencesDto(),
    @SerialName("active_locale") val activeLocale: String = "en",
    val hosts: List<HostProfileDto> = emptyList(),
    @SerialName("active_host") val activeHost: HostProfileDto? = null,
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
