package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import java.util.Locale

/** Sub-screens reachable from the Workspace & AI Settings card in MoreScreen. */
enum class SettingsDetailSection {
    COMPANION,
    RULES,
    PROFILE,
    INTEGRATIONS,
    EDGE_AI,
    PRIVACY_ROUTER,
    PUSH_NOTIFICATIONS,
    LABS,
}

// --- 1. Proactive Rules DTOs & Helpers ---

@Serializable
data class ProactiveRuleDto(
    val id: String = "",
    val text: String = "",
    val status: String = "active", // "active" | "shadow"
    val source: String = "user", // "user" | "learned" | ...
    val mandate: String = "none", // "none" | "create" | "create_and_delegate"
    val pinned: Boolean = false,
    @SerialName("promoted_at") val promotedAt: String? = null,
) {
    val isShadow: Boolean get() = status.equals("shadow", ignoreCase = true)
}

@Serializable
data class ProactiveShadowDivergenceDto(
    val id: String = "",
    @SerialName("rule_id") val ruleId: String = "",
    @SerialName("guideline_version") val guidelineVersion: Int = 0,
    val matter: String = "",
    @SerialName("taken_action") val takenAction: String = "",
    @SerialName("shadow_action") val shadowAction: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class SettingsRulesResponseDto(
    val version: Int = 0,
    val rules: List<ProactiveRuleDto> = emptyList(),
    val divergences: List<ProactiveShadowDivergenceDto> = emptyList(),
    val demo: Boolean = false,
)

data class PartitionedProactiveRules(
    val shadow: List<ProactiveRuleDto>,
    val active: List<ProactiveRuleDto>,
    val divergencesByRuleId: Map<String, List<ProactiveShadowDivergenceDto>>,
)

/**
 * Splits proactive rules into Shadow Review vs Active lists (pinned active rules first)
 * and indexes shadow divergences by rule ID.
 */
fun partitionProactiveRules(
    rules: List<ProactiveRuleDto>,
    divergences: List<ProactiveShadowDivergenceDto>,
    filterQuery: String = "",
): PartitionedProactiveRules {
    val q = filterQuery.trim().lowercase(Locale.ROOT)
    val filtered = if (q.isEmpty()) {
        rules
    } else {
        rules.filter { rule ->
            rule.text.lowercase(Locale.ROOT).contains(q) ||
                rule.source.lowercase(Locale.ROOT).contains(q) ||
                rule.mandate.lowercase(Locale.ROOT).contains(q)
        }
    }
    val shadow = filtered.filter { it.isShadow }
    val active = filtered
        .filterNot { it.isShadow }
        .sortedByDescending { it.pinned }
    val divMap = divergences.groupBy { it.ruleId }
    return PartitionedProactiveRules(
        shadow = shadow,
        active = active,
        divergencesByRuleId = divMap,
    )
}

object RuleMandate {
    const val NONE = "none"
    const val CREATE = "create"
    const val CREATE_AND_DELEGATE = "create_and_delegate"
    val ALL: List<String> = listOf(NONE, CREATE, CREATE_AND_DELEGATE)
}

// --- 2. Account Profile, Personal Profile & Insights DTOs ---

@Serializable
data class AccountProfileDto(
    val name: String = "",
    @SerialName("name_user_managed") val nameUserManaged: Boolean = false,
    val email: String = "",
    val bio: String = "",
    @SerialName("bio_user_managed") val bioUserManaged: Boolean = false,
    val organization: String = "",
    @SerialName("organization_user_managed") val organizationUserManaged: Boolean = false,
    @SerialName("updated_at") val updatedAt: String? = null,
)

@Serializable
data class PersonalProfileRevisionDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("prompt_version") val promptVersion: String = "",
    val markdown: String = "",
    @SerialName("source_apps") val sourceApps: List<String> = emptyList(),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class PersonalProfileDto(
    @SerialName("building_since") val buildingSince: String? = null,
    val current: PersonalProfileRevisionDto? = null,
    val history: List<PersonalProfileRevisionDto> = emptyList(),
    @SerialName("has_more") val hasMore: Boolean = false,
)

@Serializable
data class PersonalInsightDto(
    val id: String = "",
    val dimension: String = "",
    val statement: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class SettingsProfileErrorsDto(
    val account: String = "",
    val personal: String = "",
    val insights: String = "",
) {
    val firstError: String?
        get() = listOf(account, personal, insights).firstOrNull { it.isNotBlank() }
}

@Serializable
data class SettingsProfileResponseDto(
    val account: AccountProfileDto? = null,
    val personal: PersonalProfileDto? = null,
    val insights: List<PersonalInsightDto> = emptyList(),
    val errors: SettingsProfileErrorsDto = SettingsProfileErrorsDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsProfileAccountResultDto(
    val account: AccountProfileDto = AccountProfileDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsProfilePersonalResultDto(
    val revision: PersonalProfileRevisionDto = PersonalProfileRevisionDto(),
    val personal: PersonalProfileDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class SettingsProfileInsightDeleteDto(
    val deleted: Boolean = false,
    @SerialName("insight_id") val insightId: String = "",
    val demo: Boolean = false,
)

// --- 3. Integrations (Connectors, Agent Grants, Web Search Keys, Voice Keys) DTOs ---

@Serializable
data class ExternalAppDto(
    val key: String = "",
    @SerialName("display_name") val displayName: String = "",
    val description: String = "",
    val availability: String = "",
    val capabilities: List<String> = emptyList(),
    @SerialName("allows_multiple_connections") val allowsMultipleConnections: Boolean = false,
)

@Serializable
data class ExternalAppListDto(
    val apps: List<ExternalAppDto> = emptyList(),
    @SerialName("provider_configured") val providerConfigured: Boolean = false,
)

@Serializable
data class ExternalConnectionDto(
    val id: String = "",
    val provider: String = "",
    val status: String = "",
    @SerialName("identity_label") val identityLabel: String? = null,
    @SerialName("auto_reminders") val autoReminders: Boolean = false,
    @SerialName("connect_url") val connectUrl: String? = null,
    val revision: Long = 0L,
    @SerialName("status_checked_at") val statusCheckedAt: String? = null,
    @SerialName("status_error_code") val statusErrorCode: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val displayTitle: String
        get() = buildString {
            append(formatConnectorDisplayName(provider))
            val ident = identityLabel?.trim().orEmpty()
            if (ident.isNotEmpty()) {
                append(" · ")
                append(ident)
            }
        }
}

@Serializable
data class ExternalConnectionAgentGrantDto(
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("agent_management_id") val agentManagementId: String = "",
    @SerialName("agent_display_name") val agentDisplayName: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val granted: Boolean = false,
    @SerialName("write_policy") val writePolicy: String = "auto",
    val revision: Long = 0L,
) {
    val effectiveWritePolicy: String
        get() = when (writePolicy.trim().lowercase(Locale.ROOT)) {
            ConnectorWritePolicy.ALWAYS_ALLOW -> ConnectorWritePolicy.ALWAYS_ALLOW
            ConnectorWritePolicy.ALWAYS_ASK -> ConnectorWritePolicy.ALWAYS_ASK
            else -> ConnectorWritePolicy.AUTO
        }
}

object ConnectorWritePolicy {
    const val AUTO = "auto"
    const val ALWAYS_ALLOW = "always_allow"
    const val ALWAYS_ASK = "always_ask"
    val ALL: List<String> = listOf(AUTO, ALWAYS_ALLOW, ALWAYS_ASK)
}

@Serializable
data class WebSearchBackendDto(
    val id: String = "",
    val name: String = "",
    val description: String = "",
    val status: String = "",
    val tier: String = "",
    @SerialName("key_state") val keyState: String = "",
    val keyless: Boolean = false,
    @SerialName("official_key_check") val officialKeyCheck: Boolean = false,
    @SerialName("free_tier") val freeTier: String? = null,
    @SerialName("key_url") val keyUrl: String? = null,
    @SerialName("tier_text") val tierText: String? = null,
) {
    val canSelectAsDefault: Boolean get() = keyless || status.equals("ready", ignoreCase = true)
    val hasSavedKey: Boolean get() = keyState.equals("saved", ignoreCase = true)
}

@Serializable
data class WebSearchBackendListDto(
    val backends: List<WebSearchBackendDto> = emptyList(),
    @SerialName("can_save_keys") val canSaveKeys: Boolean = false,
    @SerialName("default_search") val defaultSearch: String = "",
    @SerialName("chosen_default_search") val chosenDefaultSearch: String? = null,
    @SerialName("default_open") val defaultOpen: String = "",
)

@Serializable
data class VoiceProviderKeyStatusDto(
    val source: String = "none",
    @SerialName("can_save") val canSave: Boolean = true,
    val configured: Boolean = false,
) {
    val effectiveSource: String get() = source.ifBlank { "none" }
    val isEnvironmentManaged: Boolean get() = !canSave && effectiveSource.equals("environment", ignoreCase = true)
    val isReady: Boolean
        get() = configured || effectiveSource.equals("saved", ignoreCase = true) ||
            effectiveSource.equals("environment", ignoreCase = true)
}

@Serializable
data class VoiceMediaPolicyDto(
    @SerialName("active_room_id") val activeRoomId: String? = null,
    @SerialName("voice_available") val voiceAvailable: Boolean? = null,
    @SerialName("voice_media_supported") val voiceMediaSupported: Boolean = false,
    @SerialName("live_enabled") val liveEnabled: Boolean? = null,
    @SerialName("live_supported") val liveSupported: Boolean? = null,
    @SerialName("soniox_key") val sonioxKey: VoiceProviderKeyStatusDto? = null,
    @SerialName("xai_key") val xaiKey: VoiceProviderKeyStatusDto? = null,
)

@Serializable
data class SettingsIntegrationsErrorsDto(
    val apps: String = "",
    val connections: String = "",
    @SerialName("web_search") val webSearch: String = "",
    @SerialName("voice_policy") val voicePolicy: String = "",
) {
    val firstError: String?
        get() = listOf(connections, apps, webSearch, voicePolicy).firstOrNull { it.isNotBlank() }
}

@Serializable
data class SettingsIntegrationsResponseDto(
    @SerialName("external_apps") val externalApps: ExternalAppListDto = ExternalAppListDto(),
    val connections: List<ExternalConnectionDto> = emptyList(),
    @SerialName("web_search") val webSearch: WebSearchBackendListDto = WebSearchBackendListDto(),
    @SerialName("voice_policy") val voicePolicy: VoiceMediaPolicyDto? = null,
    val errors: SettingsIntegrationsErrorsDto = SettingsIntegrationsErrorsDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsConnectionResultDto(
    val connection: ExternalConnectionDto = ExternalConnectionDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsConnectionGrantsResponseDto(
    @SerialName("connection_id") val connectionId: String = "",
    val agents: List<ExternalConnectionAgentGrantDto> = emptyList(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsConnectionGrantSetResponseDto(
    @SerialName("connection_id") val connectionId: String = "",
    val agent: ExternalConnectionAgentGrantDto = ExternalConnectionAgentGrantDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsWebSearchMutationResponseDto(
    @SerialName("web_search") val webSearch: WebSearchBackendListDto = WebSearchBackendListDto(),
    @SerialName("backend_id") val backendId: String = "",
    @SerialName("default_search") val defaultSearch: String = "",
    val demo: Boolean = false,
)

@Serializable
data class SettingsVoiceKeyMutationResponseDto(
    val provider: String = "",
    @SerialName("key_status") val keyStatus: VoiceProviderKeyStatusDto = VoiceProviderKeyStatusDto(),
    val demo: Boolean = false,
)

// --- 4. Edge AI DTOs & Guardrail Helpers ---

@Serializable
data class EdgeAIPreferencesDto(
    val enabled: Boolean = false,
    val backend: String = "auto",
    @SerialName("bridge_url") val bridgeUrl: String = "",
    @SerialName("max_memory_mb") val maxMemoryMb: Int = 1024,
    @SerialName("min_battery_percent") val minBatteryPercent: Int = 20,
    @SerialName("thermal_guard") val thermalGuard: String = "balanced",
    @SerialName("secret_guard_mode") val secretGuardMode: String = "block",
    @SerialName("voice_structure_disabled") val voiceStructureDisabled: Boolean = false,
    @SerialName("hybrid_search_disabled") val hybridSearchDisabled: Boolean = false,
    @SerialName("decision_triage_disabled") val decisionTriageDisabled: Boolean = false,
    @SerialName("draft_guard_disabled") val draftGuardDisabled: Boolean = false,
    @SerialName("emergency_assist_disabled") val emergencyAssistDisabled: Boolean = false,
)

@Serializable
data class EdgeModelProfileDto(
    val id: String = "",
    @SerialName("display_name") val displayName: String = "",
    val family: String = "",
    val role: String = "",
    val quant: String = "",
    @SerialName("download_bytes") val downloadBytes: Long = 0L,
    @SerialName("memory_bytes") val memoryBytes: Long = 0L,
    @SerialName("context_tokens") val contextTokens: Int = 0,
    @SerialName("embedding_dim") val embeddingDim: Int = 0,
    @SerialName("supports_builtin") val supportsBuiltin: Boolean = true,
    @SerialName("supports_bridge") val supportsBridge: Boolean = true,
    val state: String = "ready", // "ready" | "loaded" | "available" | "paused"
    @SerialName("active_backend") val activeBackend: String = "builtin",
) {
    val isLoaded: Boolean get() = state.equals("loaded", ignoreCase = true)
}

@Serializable
data class EdgeDeviceTelemetryDto(
    @SerialName("battery_percent") val batteryPercent: Int = 0,
    val charging: Boolean = false,
    @SerialName("available_memory_mb") val availableMemoryMb: Int = 0,
    val thermal: String = "nominal",
)

@Serializable
data class EdgeBudgetDecisionDto(
    val allowed: Boolean = true,
    val degraded: Boolean = false,
    @SerialName("reason_code") val reasonCode: String = "",
    @SerialName("max_recommended_model_bytes") val maxRecommendedModelBytes: Long = 0L,
)

@Serializable
data class EdgeGuardrailStatusDto(
    @SerialName("thermal_state") val thermalState: String = "nominal",
    @SerialName("thermal_throttled") val thermalThrottled: Boolean = false,
    @SerialName("battery_safe") val batterySafe: Boolean = true,
    @SerialName("memory_limit_mb") val memoryLimitMb: Int = 0,
    val degraded: Boolean = false,
    @SerialName("reason_code") val reasonCode: String = "",
    val source: String = "device",
)

@Serializable
data class EdgeEngineStatusDto(
    val enabled: Boolean = false,
    val preferred: String = "auto",
    @SerialName("active_backend") val activeBackend: String = "builtin",
    @SerialName("bridge_url") val bridgeUrl: String = "",
    @SerialName("bridge_reachable") val bridgeReachable: Boolean = false,
    @SerialName("bridge_models") val bridgeModels: List<String> = emptyList(),
    val telemetry: EdgeDeviceTelemetryDto = EdgeDeviceTelemetryDto(),
    val budget: EdgeBudgetDecisionDto = EdgeBudgetDecisionDto(),
    val guardrails: EdgeGuardrailStatusDto = EdgeGuardrailStatusDto(),
    val models: List<EdgeModelProfileDto> = emptyList(),
    @SerialName("last_probe_at") val lastProbeAt: String = "",
    @SerialName("last_probe_err") val lastProbeErr: String = "",
)

@Serializable
data class EdgeCacheSummaryDto(
    val embeddings: Long = 0L,
    @SerialName("memory_entries") val memoryEntries: Long = 0L,
    @SerialName("wiki_nodes") val wikiNodes: Long = 0L,
)

@Serializable
data class SettingsEdgeResponseDto(
    val prefs: EdgeAIPreferencesDto = EdgeAIPreferencesDto(),
    val status: EdgeEngineStatusDto = EdgeEngineStatusDto(),
    @SerialName("active_backend_label") val activeBackendLabel: String = "Built-in",
    @SerialName("default_bridge_url") val defaultBridgeUrl: String = "http://127.0.0.1:11435",
    @SerialName("cache_stats") val cacheStats: EdgeCacheSummaryDto = EdgeCacheSummaryDto(),
    @SerialName("usage_summary") val usageSummary: TenantUsageSummaryDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class SettingsEdgeReindexResponseDto(
    @SerialName("reindexed_count") val reindexedCount: Int = 0,
    val edge: SettingsEdgeResponseDto = SettingsEdgeResponseDto(),
    val demo: Boolean = false,
)

/** Mirrors mobile/internal/config/preferences.go Edge AI guardrail clamps. */
object EdgeGuardrailRules {
    const val DEFAULT_MAX_MEMORY_MB = 1024
    const val MIN_MAX_MEMORY_MB = 256
    const val MAX_MAX_MEMORY_MB = 4096
    const val DEFAULT_MIN_BATTERY_PCT = 20
    const val MIN_BATTERY_PCT = 5
    const val MAX_BATTERY_PCT = 80

    val MEMORY_PRESETS_MB: List<Int> = listOf(512, 1024, 2048)
    val BATTERY_PRESETS_PCT: List<Int> = listOf(15, 20, 30)
    val THERMAL_OPTIONS: List<String> = listOf("strict", "balanced", "off")
    val SECRET_GUARD_OPTIONS: List<String> = listOf("block", "warn")

    fun normalizeMaxMemoryMb(raw: Int): Int = when {
        raw <= 0 -> DEFAULT_MAX_MEMORY_MB
        raw < MIN_MAX_MEMORY_MB -> MIN_MAX_MEMORY_MB
        raw > MAX_MAX_MEMORY_MB -> MAX_MAX_MEMORY_MB
        else -> raw
    }

    fun normalizeMinBatteryPercent(raw: Int): Int = when {
        raw <= 0 -> DEFAULT_MIN_BATTERY_PCT
        raw < MIN_BATTERY_PCT -> MIN_BATTERY_PCT
        raw > MAX_BATTERY_PCT -> MAX_BATTERY_PCT
        else -> raw
    }

    fun normalizeThermalGuard(raw: String): String = when (raw.trim().lowercase(Locale.ROOT)) {
        "strict" -> "strict"
        "off" -> "off"
        else -> "balanced"
    }

    fun normalizeSecretGuardMode(raw: String): String = when (raw.trim().lowercase(Locale.ROOT)) {
        "warn" -> "warn"
        else -> "block"
    }

    /** Maps raw backend config ("auto", "builtin", "llama_cpp", "apple_fm", "mlx_swift", "litert") onto 3 UI tiers. */
    fun backendTier(raw: String): String = when (raw.trim().lowercase(Locale.ROOT)) {
        "builtin" -> "builtin"
        "llama_cpp", "apple_fm", "mlx_swift", "litert" -> "bridge"
        else -> "auto"
    }

    fun isLoopbackBridgeUrl(raw: String): Boolean {
        val trimmed = raw.trim().lowercase(Locale.ROOT)
        if (trimmed.isEmpty()) return true
        return trimmed.startsWith("http://127.0.0.1") ||
            trimmed.startsWith("http://localhost") ||
            trimmed.startsWith("http://[::1]")
    }
}

// --- 5. Privacy Router DTOs & Savings Formatters ---

object PrivacyPolicyMode {
    const val STANDARD = "standard"
    const val STRICT = "strict"
    const val PERMISSIVE = "permissive"
    const val OFF = "off"
    val ALL: List<String> = listOf(STANDARD, STRICT, PERMISSIVE, OFF)
}

object PrivacyDecisionChoice {
    const val PSEUDONYMIZE = "pseudonymize_and_send"
    const val FALLBACK_LOCAL = "fallback_local"
    const val ABORT = "abort"
}

@Serializable
data class PrivacyPolicyStateDto(
    val mode: String = PrivacyPolicyMode.STANDARD,
    @SerialName("block_categories") val blockCategories: List<String> = emptyList(),
    @SerialName("max_high_risk_before_block") val maxHighRiskBeforeBlock: Int = 0,
    @SerialName("local_classifier_enabled") val localClassifierEnabled: Boolean = true,
)

@Serializable
data class PrivacySessionAuditDto(
    @SerialName("session_id") val sessionId: String = "",
    @SerialName("total_requests") val totalRequests: Int = 0,
    @SerialName("pseudonymized_count") val pseudonymizedCount: Int = 0,
    @SerialName("blocked_count") val blockedCount: Int = 0,
    @SerialName("allowed_count") val allowedCount: Int = 0,
    @SerialName("total_masked") val totalMasked: Int = 0,
    @SerialName("total_rehydrated") val totalRehydrated: Int = 0,
    @SerialName("entity_counts") val entityCounts: Map<String, Int> = emptyMap(),
    @SerialName("last_activity") val lastActivity: String = "",
)

@Serializable
data class PendingAirlockDecisionDto(
    @SerialName("decision_id") val decisionId: String = "",
    @SerialName("session_id") val sessionId: String = "",
    val endpoint: String = "",
    val reason: String = "",
    @SerialName("entity_counts") val entityCounts: Map<String, Int> = emptyMap(),
    val choices: List<String> = emptyList(),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class TaskSavingsBreakdownDto(
    @SerialName("taskKind") val taskKind: String = "",
    @SerialName("localCalls") val localCalls: Int = 0,
    @SerialName("cloudCalls") val cloudCalls: Int = 0,
    @SerialName("escalatedCalls") val escalatedCalls: Int = 0,
    @SerialName("localInputTokens") val localInputTokens: Long = 0L,
    @SerialName("localOutputTokens") val localOutputTokens: Long = 0L,
    @SerialName("cloudInputTokens") val cloudInputTokens: Long = 0L,
    @SerialName("cloudOutputTokens") val cloudOutputTokens: Long = 0L,
    @SerialName("savedUsd") val savedUsd: Double = 0.0,
    @SerialName("cloudSpentUsd") val cloudSpentUsd: Double = 0.0,
)

@Serializable
data class SavingsCockpitSnapshotDto(
    @SerialName("monthKey") val monthKey: String = "",
    @SerialName("referenceModelId") val referenceModelId: String = "",
    @SerialName("month_saved_usd") val monthSavedUsd: Double = 0.0,
    @SerialName("total_saved_tokens") val totalSavedTokens: Long = 0L,
    @SerialName("local_offload_ratio_pct") val localOffloadRatioPct: Double = 0.0,
    @SerialName("month_cloud_spent_usd") val monthCloudSpentUsd: Double = 0.0,
    @SerialName("total_local_calls") val totalLocalCalls: Int = 0,
    @SerialName("total_cloud_calls") val totalCloudCalls: Int = 0,
    @SerialName("total_escalated_calls") val totalEscalatedCalls: Int = 0,
    @SerialName("per_task") val perTask: List<TaskSavingsBreakdownDto> = emptyList(),
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val hasActivity: Boolean get() = totalLocalCalls + totalCloudCalls > 0
}

@Serializable
data class PrivacyRouterOverviewDto(
    @SerialName("computer_id") val computerId: String = "",
    val policy: PrivacyPolicyStateDto = PrivacyPolicyStateDto(),
    @SerialName("session_audit") val sessionAudit: PrivacySessionAuditDto = PrivacySessionAuditDto(),
    @SerialName("pending_decisions") val pendingDecisions: List<PendingAirlockDecisionDto> = emptyList(),
    val savings: SavingsCockpitSnapshotDto = SavingsCockpitSnapshotDto(),
)

@Serializable
data class PrivacyComputerOptionDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    val status: String = "",
    val online: Boolean = false,
)

@Serializable
data class SettingsPrivacyOverviewResponseDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("computer_name") val computerName: String = "",
    val computers: List<PrivacyComputerOptionDto> = emptyList(),
    val overview: PrivacyRouterOverviewDto? = null,
    @SerialName("glossary_count") val glossaryCount: Int = 0,
    val demo: Boolean = false,
)

@Serializable
data class SettingsPrivacyPolicyResultDto(
    @SerialName("computer_id") val computerId: String = "",
    val policy: PrivacyPolicyStateDto = PrivacyPolicyStateDto(),
    val demo: Boolean = false,
)

@Serializable
data class SettingsPrivacyDecisionResultDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("decision_id") val decisionId: String = "",
    val choice: String = "",
    val submitted: Boolean = false,
    val demo: Boolean = false,
)

/** Pure savings formatting helpers matching legacy privacy_router.go. */
object PrivacySavingsFormat {
    fun clampOffloadRatioPct(raw: Double): Double = raw.coerceIn(0.0, 100.0)

    fun formatUsd(amount: Double): String =
        String.format(Locale.US, "$%.2f", amount.coerceAtLeast(0.0))

    fun formatTaskSavedUsd(amount: Double): String =
        if (amount > 0.0) String.format(Locale.US, "-$%.2f", amount) else "-"

    fun formatCompactTokens(count: Long): String {
        val safe = count.coerceAtLeast(0L)
        return when {
            safe >= 1_000_000L -> String.format(Locale.US, "%.2fM", safe / 1_000_000.0)
            safe >= 1_000L -> String.format(Locale.US, "%.1fk", safe / 1_000.0)
            else -> safe.toString()
        }
    }
}

// --- 6. Push Notifications DTOs & Helpers ---

@Serializable
data class PushStatusDto(
    val enabled: Boolean = false,
    val supported: Boolean = false,
    @SerialName("grant_active") val grantActive: Boolean = false,
    @SerialName("live_activity_grant_active") val liveActivityGrantActive: Boolean = false,
    @SerialName("token_kind") val tokenKind: String = "",
    val transport: String = "",
    @SerialName("effective_transport") val effectiveTransport: String = "",
    @SerialName("token_preview") val tokenPreview: String = "",
    @SerialName("service_url") val serviceUrl: String = "",
    @SerialName("grant_expires_at") val grantExpiresAt: String = "",
    @SerialName("last_error") val lastError: String = "",
    @SerialName("last_error_code") val lastErrorCode: String = "",
    @SerialName("status_hint") val statusHint: String = "",
)

@Serializable
data class SettingsPushStateDto(
    @SerialName("host_id") val hostId: String = "",
    @SerialName("host_name") val hostName: String = "",
    @SerialName("host_mode") val hostMode: String = "",
    @SerialName("has_active_host") val hasActiveHost: Boolean = false,
    @SerialName("has_relay_config") val hasRelayConfig: Boolean = false,
    @SerialName("active_route_tier") val activeRouteTier: String = "",
    @SerialName("preferred_route") val preferredRoute: String = RoutePreference.AUTO,
    @SerialName("route_options") val routeOptions: List<String> = emptyList(),
    @SerialName("push_enabled") val pushEnabled: Boolean = false,
    @SerialName("push_replies") val pushReplies: Boolean = true,
    @SerialName("push_decisions") val pushDecisions: Boolean = true,
    @SerialName("push_when_active") val pushWhenActive: Boolean = false,
    @SerialName("push_service_url") val pushServiceUrl: String = "https://relay.heylinger.com",
    @SerialName("default_push_service_url") val defaultPushServiceUrl: String = "https://relay.heylinger.com",
    val status: PushStatusDto = PushStatusDto(),
    val demo: Boolean = false,
)

object PushTransportMode {
    const val DIRECT_APNS = "direct_apns"
    const val DIRECT_FCM = "direct_fcm"
    const val EXPO = "expo"
}

/** Pure token classification/masking mirror of mobile/internal/pushbridge for UI validation. */
object PushTokenHelper {
    private val expoRegex = Regex("^Expo(nent)?PushToken\\[[A-Za-z0-9_\\-]{8,128}]$")
    private val apnsHexRegex = Regex("^[0-9a-fA-F]{64,256}$")
    private val fcmTokenRegex = Regex("^[A-Za-z0-9_\\-:.]+$")

    fun classify(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "unknown"
        if (expoRegex.matches(trimmed)) return "expo"
        val lower = trimmed.lowercase(Locale.ROOT)
        if (lower.startsWith("apns:")) {
            val hex = trimmed.substring(5).trim()
            return if (hex.length % 2 == 0 && apnsHexRegex.matches(hex)) "apns" else "unknown"
        }
        if (lower.startsWith("fcm:")) {
            val reg = trimmed.substring(4).trim()
            return if (reg.length in 8..4096 && fcmTokenRegex.matches(reg)) "fcm" else "unknown"
        }
        if (trimmed.length % 2 == 0 && apnsHexRegex.matches(trimmed)) return "apns"
        if (trimmed.length in 8..4096 && fcmTokenRegex.matches(trimmed)) return "fcm"
        return "unknown"
    }

    fun mask(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.length <= 10) return "...."
        return "${trimmed.take(4)}...${trimmed.takeLast(4)}"
    }
}

// --- 7. Companion Sync, Entitlement & Route Diagnostics (Read-Only) ---

@Serializable
data class CompanionEntitlementQuotasDto(
    @SerialName("sync_storage_bytes") val syncStorageBytes: Long = 0L,
    @SerialName("max_devices") val maxDevices: Int = 0,
    @SerialName("max_gardens") val maxGardens: Int = 0,
    @SerialName("snapshot_retention_days") val snapshotRetentionDays: Int = 0,
)

@Serializable
data class CompanionReadOnlySummaryDto(
    val available: Boolean = false,
    val mode: String = "local_only",
    @SerialName("endpoint_url") val endpointUrl: String = "",
    @SerialName("device_name") val deviceName: String = "",
    val configured: Boolean = false,
    val authenticated: Boolean = false,
    @SerialName("vault_unlocked") val vaultUnlocked: Boolean = false,
    @SerialName("sync_enabled") val syncEnabled: Boolean = false,
    @SerialName("relay_enabled") val relayEnabled: Boolean = false,
    @SerialName("air_gapped") val airGapped: Boolean = false,
    @SerialName("air_gapped_by_env") val airGappedByEnv: Boolean = false,
    val plan: String = "free",
    @SerialName("entitlement_state") val entitlementState: String = "free",
    @SerialName("local_features_free") val localFeaturesFree: Boolean = true,
    val features: List<String> = emptyList(),
    val quotas: CompanionEntitlementQuotasDto = CompanionEntitlementQuotasDto(),
    @SerialName("expires_at") val expiresAt: String? = null,
    @SerialName("grace_until") val graceUntil: String? = null,
    @SerialName("last_synced_at") val lastSyncedAt: String? = null,
    @SerialName("last_server_seq") val lastServerSeq: Long = 0L,
    @SerialName("last_head_commit_id") val lastHeadCommitId: String = "",
    @SerialName("last_sync_error") val lastSyncError: String = "",
    @SerialName("open_conflict_count") val openConflictCount: Int = 0,
    @SerialName("cloud_snapshot_count") val cloudSnapshotCount: Int = 0,
    @SerialName("total_snapshot_count") val totalSnapshotCount: Int = 0,
    @SerialName("latest_snapshot_at") val latestSnapshotAt: String? = null,
    @SerialName("garden_count") val gardenCount: Int = 0,
    @SerialName("host_relay_url") val hostRelayUrl: String = "",
    @SerialName("host_relay_host") val hostRelayHost: String = "",
    @SerialName("host_relay_connected") val hostRelayConnected: Boolean = false,
    @SerialName("host_relay_key_pinned") val hostRelayKeyPinned: Boolean = false,
    @SerialName("host_relay_spki_pin_count") val hostRelaySpkiPinCount: Int = 0,
    @SerialName("lan_addresses") val lanAddresses: List<String> = emptyList(),
    @SerialName("tailscale_addresses") val tailscaleAddresses: List<String> = emptyList(),
    @SerialName("fetched_at") val fetchedAt: String = "",
)

@Serializable
data class SettingsCompanionStatusDto(
    @SerialName("has_active_host") val hasActiveHost: Boolean = false,
    @SerialName("host_id") val hostId: String = "",
    @SerialName("host_name") val hostName: String = "",
    @SerialName("host_mode") val hostMode: String = "",
    val phase: String = "disconnected",
    val online: Boolean = true,
    @SerialName("preferred_route") val preferredRoute: String = RoutePreference.AUTO,
    @SerialName("route_diagnostics") val routeDiagnostics: RouteDiagnosticsDto = RouteDiagnosticsDto(),
    val companion: CompanionReadOnlySummaryDto? = null,
    @SerialName("unavailable_reason") val unavailableReason: String = "",
    val demo: Boolean = false,
)

@Serializable
data class TryLanUpgradeResultDto(
    val upgraded: Boolean = false,
    val demo: Boolean = false,
    @SerialName("route_diagnostics") val routeDiagnostics: RouteDiagnosticsDto = RouteDiagnosticsDto(),
)

internal fun decodeTryLanUpgradeResult(data: JsonElement?): TryLanUpgradeResultDto? =
    data?.let { element ->
        runCatching { CoreBridgeJson.decodeFromJsonElement<TryLanUpgradeResultDto>(element) }.getOrNull()
    }

/**
 * Formats an RFC3339 timestamp string into compact UTC date-time ("YYYY-MM-DD HH:MM UTC")
 * or date-only ("YYYY-MM-DD") for restrained Town metadata rows.
 */
fun formatCompactIsoTimestamp(raw: String?, dateOnly: Boolean = false): String {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return ""
    val datePart = trimmed.substringBefore('T').take(10)
    if (dateOnly || !trimmed.contains('T')) return datePart
    val timeRaw = trimmed.substringAfter('T').substringBefore('Z').substringBefore('+').substringBefore('.')
    val hhmm = if (timeRaw.length >= 5) timeRaw.substring(0, 5) else timeRaw
    return if (hhmm.isNotBlank()) "$datePart $hhmm UTC" else datePart
}

fun previewSettingsCompanionStatusDto(): SettingsCompanionStatusDto = SettingsCompanionStatusDto(
    hasActiveHost = true,
    hostId = "host_studio_mac",
    hostName = "Studio Mac",
    hostMode = "companion",
    phase = "connected",
    online = true,
    preferredRoute = RoutePreference.AUTO,
    routeDiagnostics = RouteDiagnosticsDto(
        activeTier = "lan",
        activeEndpoint = "https://192.168.1.42:48210",
        preferredRoute = RoutePreference.AUTO,
        spkiPinned = true,
        spkiPinCount = 1,
        e2eEncrypted = true,
        rttMs = 12L,
    ),
    companion = CompanionReadOnlySummaryDto(
        available = true,
        mode = "official",
        endpointUrl = "https://companion.lingerx.cloud",
        deviceName = "Studio Mac",
        configured = true,
        authenticated = true,
        vaultUnlocked = true,
        syncEnabled = true,
        relayEnabled = true,
        plan = "companion_pro",
        entitlementState = "active",
        localFeaturesFree = true,
        quotas = CompanionEntitlementQuotasDto(
            syncStorageBytes = 10L * 1024L * 1024L * 1024L,
            maxDevices = 10,
            maxGardens = 5,
            snapshotRetentionDays = 90,
        ),
        expiresAt = "2027-06-13T00:00:00Z",
        lastSyncedAt = "2026-12-13T12:40:00Z",
        lastServerSeq = 42L,
        cloudSnapshotCount = 14,
        totalSnapshotCount = 18,
        gardenCount = 1,
        hostRelayHost = "relay.lingerx.cloud",
        hostRelayConnected = true,
        hostRelayKeyPinned = true,
        hostRelaySpkiPinCount = 2,
    ),
    demo = true,
)
