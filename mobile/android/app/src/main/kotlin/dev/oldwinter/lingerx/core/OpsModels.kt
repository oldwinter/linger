package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale
import kotlin.math.max
import kotlin.math.roundToInt

// --- Agents & Skills DTOs ---

@Serializable
data class OpsAgentRuntimePlacementDto(
    @SerialName("computer_id") val computerId: String? = null,
    @SerialName("runtime_type") val runtimeType: String = "",
)

@Serializable
data class OpsAgentRuntimeConfigDto(
    val placement: OpsAgentRuntimePlacementDto? = null,
    val model: String = "",
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
)

@Serializable
data class OpsAgentSkillRegistrationDto(
    @SerialName("skill_id") val skillId: String = "",
    @SerialName("manifest_version") val manifestVersion: String = "",
    val enabled: Boolean = false,
)

@Serializable
data class OpsAgentDto(
    val actor: ActorDto = ActorDto(),
    @SerialName("agent_management_id") val agentManagementId: String = "",
    @SerialName("agent_type") val agentType: String = "specialist",
    @SerialName("avatar_image_url") val avatarImageUrl: String? = null,
    @SerialName("avatar_key") val avatarKey: String? = null,
    @SerialName("configuration_revision") val configurationRevision: Long = 1L,
    val description: String = "",
    val instructions: String = "",
    val runtime: OpsAgentRuntimeConfigDto = OpsAgentRuntimeConfigDto(),
    @SerialName("skill_bindings") val skillBindings: List<OpsAgentSkillRegistrationDto> = emptyList(),
    @SerialName("visibility_scope") val visibilityScope: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val id: String get() = actor.id
    val displayName: String get() = actor.displayName.ifBlank { actor.id }
    val enabledSkillCount: Int get() = skillBindings.count { it.enabled }
}

@Serializable
data class AgentCurrentActivityDto(
    val summary: String = "",
    @SerialName("room_id") val roomId: String = "",
)

@Serializable
data class AgentAvailabilityDto(
    val status: String = "ready",
    val label: String = "",
    val reason: String? = null,
    @SerialName("active_task_count") val activeTaskCount: Long = 0L,
    @SerialName("current_activity") val currentActivity: AgentCurrentActivityDto? = null,
)

@Serializable
data class AgentAvailabilitySnapshotDto(
    @SerialName("actor_id") val actorId: String = "",
    val availability: AgentAvailabilityDto = AgentAvailabilityDto(),
)

@Serializable
data class AgentSkillRefDto(
    @SerialName("skill_id") val skillId: String = "",
    val name: String = "",
    @SerialName("manifest_version") val manifestVersion: String = "",
)

@Serializable
data class AgentSkillBindingDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("binding_version") val bindingVersion: Long = 1L,
    val enabled: Boolean = false,
    val skill: AgentSkillRefDto = AgentSkillRefDto(),
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class OpsAgentsErrorsDto(
    val agents: String = "",
    val availability: String = "",
    val skills: String = "",
)

@Serializable
data class OpsAgentsListDto(
    val agents: List<OpsAgentDto> = emptyList(),
    @SerialName("agent_availability") val agentAvailability: Map<String, AgentAvailabilitySnapshotDto> = emptyMap(),
    @SerialName("skill_manifests") val skillManifests: List<SkillManifestDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val errors: OpsAgentsErrorsDto = OpsAgentsErrorsDto(),
    val offline: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class OpsAgentMutationDto(
    val agent: OpsAgentDto = OpsAgentDto(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val demo: Boolean = false,
)

@Serializable
data class OpsAgentDeleteDto(
    val deleted: Boolean = false,
    @SerialName("agent_id") val agentId: String = "",
    val demo: Boolean = false,
)

@Serializable
data class OpsAgentSkillBindingsDto(
    @SerialName("agent_id") val agentId: String = "",
    val bindings: List<AgentSkillBindingDto> = emptyList(),
    val demo: Boolean = false,
)

@Serializable
data class OpsAgentSkillSetDto(
    @SerialName("agent_id") val agentId: String = "",
    @SerialName("skill_id") val skillId: String = "",
    val enabled: Boolean = false,
    val bindings: List<AgentSkillBindingDto> = emptyList(),
    val agent: OpsAgentDto? = null,
    val demo: Boolean = false,
)

// --- Companion Host, Local Computers, Permissions, Grants & Browser DTOs ---

@Serializable
data class CompanionStatusDto(
    @SerialName("host_id") val hostId: String = "",
    @SerialName("host_name") val hostName: String = "",
    @SerialName("desktop_version") val desktopVersion: String = "",
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("daemon_connection") val daemonConnection: String = "",
    @SerialName("runtime_state") val runtimeState: String = "",
    @SerialName("active_operations") val activeOperations: Int = 0,
    @SerialName("prevent_sleep") val preventSleep: Boolean = false,
    @SerialName("local_server_phase") val localServerPhase: String = "",
    @SerialName("local_models_degraded") val localModelsDegraded: Boolean = false,
    @SerialName("server_url_mode") val serverUrlMode: String = "",
    @SerialName("device_id") val deviceId: String = "",
    @SerialName("paired_devices_count") val pairedDevicesCount: Int = 0,
) {
    val isDaemonConnected: Boolean
        get() = daemonConnection.equals("connected", ignoreCase = true) ||
            daemonConnection.equals("online", ignoreCase = true)
}

@Serializable
data class CompanionConnectionCountsDto(
    val total: Int = 0,
    val sse: Int = 0,
    val ws: Int = 0,
)

@Serializable
data class CompanionHostTelemetryDto(
    val platform: String = "",
    val arch: String = "",
    val hostname: String = "",
    @SerialName("cpu_count") val cpuCount: Int = 0,
    @SerialName("load_avg_1m") val loadAvg1m: Double = 0.0,
    @SerialName("load_avg_5m") val loadAvg5m: Double = 0.0,
    @SerialName("load_avg_15m") val loadAvg15m: Double = 0.0,
    @SerialName("memory_total_bytes") val memoryTotalBytes: Long = 0L,
    @SerialName("memory_free_bytes") val memoryFreeBytes: Long = 0L,
    @SerialName("memory_used_bytes") val memoryUsedBytes: Long = 0L,
    @SerialName("uptime_sec") val uptimeSec: Long = 0L,
)

@Serializable
data class CompanionHealthDto(
    val ok: Boolean = false,
    @SerialName("host_id") val hostId: String = "",
    @SerialName("host_name") val hostName: String = "",
    @SerialName("desktop_version") val desktopVersion: String = "",
    @SerialName("device_id") val deviceId: String = "",
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
    @SerialName("uptime_sec") val uptimeSec: Long = 0L,
    @SerialName("active_connections") val activeConnections: CompanionConnectionCountsDto = CompanionConnectionCountsDto(),
    @SerialName("herdr_core_available") val herdrCoreAvailable: Boolean = false,
    @SerialName("workspaces_available") val workspacesAvailable: Int = 0,
    @SerialName("host_telemetry") val hostTelemetry: CompanionHostTelemetryDto = CompanionHostTelemetryDto(),
)

@Serializable
data class LocalComputerAgentModelDto(
    val id: String = "",
    val label: String = "",
    @SerialName("is_default") val isDefault: Boolean? = null,
    @SerialName("context_window") val contextWindow: Long? = null,
    val link: String? = null,
)

@Serializable
data class LocalComputerRuntimeDto(
    val type: String = "",
    val status: String = "",
    val version: String? = null,
    val models: List<LocalComputerAgentModelDto> = emptyList(),
    @SerialName("error_code") val errorCode: String? = null,
    val message: String? = null,
)

@Serializable
data class LocalComputerWorkspaceGrantDto(
    val path: String = "",
    val mode: String = "",
)

@Serializable
data class LocalComputerDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    val status: String = "",
    val platform: String? = null,
    @SerialName("daemon_version") val daemonVersion: String? = null,
    @SerialName("recommended_version") val recommendedVersion: String? = null,
    @SerialName("upgrade_required") val upgradeRequired: Boolean = false,
    @SerialName("active_operations") val activeOperations: Int = 0,
    val capacity: Int? = null,
    @SerialName("available_capacity") val availableCapacity: Int? = null,
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
    val runtimes: List<LocalComputerRuntimeDto> = emptyList(),
    @SerialName("workspace_grants") val workspaceGrants: List<LocalComputerWorkspaceGrantDto> = emptyList(),
) {
    val isOnline: Boolean get() = status.equals("online", ignoreCase = true)
}

@Serializable
data class ComputerPermissionEntryDto(
    val id: String = "",
    val state: String = "",
    val prompt: String = "",
    @SerialName("relaunch_required") val relaunchRequired: Boolean = false,
) {
    val isGranted: Boolean get() = state.equals("granted", ignoreCase = true)
    val canPrompt: Boolean get() = prompt.equals("available", ignoreCase = true)
}

@Serializable
data class ComputerPermissionSubjectDto(
    val subject: String = "",
    val permissions: List<ComputerPermissionEntryDto> = emptyList(),
)

@Serializable
data class ComputerPermissionStatusDto(
    val host: String = "",
    val platform: String = "",
    val subjects: List<ComputerPermissionSubjectDto> = emptyList(),
)

@Serializable
data class LocalComputerAppGrantDto(
    val id: String = "",
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("agent_actor_id") val agentActorId: String = "",
    @SerialName("agent_display_name") val agentDisplayName: String = "",
    @SerialName("bundle_id") val bundleId: String = "",
    @SerialName("app_name") val appName: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class BrowserPairingStateDto(
    val state: String = "",
    @SerialName("request_id") val requestId: String? = null,
    val code: String? = null,
    @SerialName("expires_at") val expiresAt: String? = null,
    @SerialName("error_code") val errorCode: String? = null,
    val message: String? = null,
) {
    val isActive: Boolean
        get() = state.equals("pending", ignoreCase = true) ||
            state.equals("verifying", ignoreCase = true)
}

@Serializable
data class BrowserConnectionStatusDto(
    val mode: String = "",
    val platform: String = "",
    val state: String = "",
    val browser: String? = null,
    val extension: String? = null,
    val profile: String? = null,
    val message: String? = null,
    @SerialName("configured_at") val configuredAt: String? = null,
    @SerialName("verified_at") val verifiedAt: String? = null,
    @SerialName("pairing_supported") val pairingSupported: Boolean = false,
    @SerialName("extension_installed") val extensionInstalled: Boolean = false,
    @SerialName("file_access_allowed") val fileAccessAllowed: Boolean? = null,
    val pairing: BrowserPairingStateDto? = null,
) {
    val isConnected: Boolean get() = state.equals("connected", ignoreCase = true)
    val isPairingActive: Boolean get() = pairing?.isActive == true
}

// --- Local Models & Model Source / BYOK DTOs ---

@Serializable
data class LocalModelDownloadProgressDto(
    @SerialName("done_bytes") val doneBytes: Long = 0L,
    @SerialName("total_bytes") val totalBytes: Long = 0L,
    val step: String = "",
    @SerialName("bytes_per_second") val bytesPerSecond: Long? = null,
)

@Serializable
data class LocalModelErrorDto(
    val code: String = "",
    val detail: String? = null,
    val cause: String? = null,
    val path: String? = null,
    val pool: String? = null,
    @SerialName("need_bytes") val needBytes: Long? = null,
    @SerialName("free_bytes") val freeBytes: Long? = null,
    @SerialName("shortfall_bytes") val shortfallBytes: Long? = null,
    @SerialName("can_force") val canForce: Boolean? = null,
) {
    val displayMessage: String get() = detail?.takeIf { it.isNotBlank() } ?: code
}

@Serializable
data class LocalModelPostureDto(
    @SerialName("context_tokens") val contextTokens: Long = 0L,
    val slots: Int = 0,
    @SerialName("kv_cache_quant") val kvCacheQuant: String? = null,
)

@Serializable
data class LocalModelMemoryPressureDto(
    val level: String = "",
    @SerialName("free_bytes") val freeBytes: Long? = null,
    @SerialName("budget_bytes") val budgetBytes: Long? = null,
)

@Serializable
data class LocalModelStorageDto(
    val dir: String = "",
    @SerialName("primary_path") val primaryPath: String = "",
    @SerialName("disk_bytes") val diskBytes: Long = 0L,
    @SerialName("files_present") val filesPresent: Boolean = false,
)

@Serializable
data class LocalModelAvailabilityDto(
    val downloadable: Boolean = false,
)

@Serializable
data class LocalModelPoolExternalHolderDto(
    val name: String = "",
    val bytes: Long = 0L,
)

@Serializable
data class LocalModelPoolDto(
    val id: String = "",
    val kind: String = "",
    @SerialName("gpu_index") val gpuIndex: Int? = null,
    val label: String = "",
    @SerialName("total_bytes") val totalBytes: Long = 0L,
    @SerialName("used_bytes") val usedBytes: Long = 0L,
    @SerialName("external_holders") val externalHolders: List<LocalModelPoolExternalHolderDto> = emptyList(),
)

@Serializable
data class LocalModelBaselineComparisonDto(
    @SerialName("reference_quant") val referenceQuant: String = "",
    @SerialName("download_saved_bytes") val downloadSavedBytes: Long = 0L,
    @SerialName("memory_saved_bytes") val memorySavedBytes: Long = 0L,
    @SerialName("context_delta_tokens") val contextDeltaTokens: Long = 0L,
)

@Serializable
data class LocalModelDto(
    val id: String = "",
    val name: String = "",
    @SerialName("display_name") val displayNameRaw: String? = null,
    val description: String = "",
    val quant: String = "",
    @SerialName("quant_method") val quantMethod: String? = null,
    @SerialName("bits_per_weight") val bitsPerWeight: Double? = null,
    @SerialName("quant_fidelity") val quantFidelity: String? = null,
    val fit: String = "",
    @SerialName("fits_now") val fitsNow: Boolean? = null,
    val state: String = "absent",
    val architecture: String? = null,
    val parameters: String? = null,
    @SerialName("active_parameters") val activeParameters: String? = null,
    val capabilities: List<String> = emptyList(),
    val engine: String? = null,
    @SerialName("engine_label") val engineLabel: String? = null,
    @SerialName("engine_display_name") val engineDisplayName: String? = null,
    val pool: String? = null,
    @SerialName("context_tokens") val contextTokens: Long = 0L,
    @SerialName("download_bytes") val downloadBytes: Long = 0L,
    @SerialName("memory_bytes") val memoryBytes: Long = 0L,
    @SerialName("minimum_memory_bytes") val minimumMemoryBytes: Long? = null,
    val degraded: Boolean? = null,
    @SerialName("requested_posture") val requestedPosture: LocalModelPostureDto? = null,
    @SerialName("effective_posture") val effectivePosture: LocalModelPostureDto? = null,
    @SerialName("degradation_reason") val degradationReason: String? = null,
    @SerialName("memory_pressure_warning") val memoryPressureWarning: LocalModelMemoryPressureDto? = null,
    val forced: Boolean? = null,
    val vision: Boolean = false,
    val recommended: Boolean = false,
    @SerialName("best_for_host") val bestForHost: Boolean? = null,
    @SerialName("best_for_tier") val bestForTier: Boolean? = null,
    @SerialName("quality_score") val qualityScore: Int? = null,
    @SerialName("tokens_per_second") val tokensPerSecond: Float? = null,
    @SerialName("prompt_tokens_per_second") val promptTokensPerSecond: Float? = null,
    @SerialName("estimated_tokens_per_second") val estimatedTokensPerSecond: Double? = null,
    @SerialName("baseline_comparison") val baselineComparison: LocalModelBaselineComparisonDto? = null,
    val availability: LocalModelAvailabilityDto = LocalModelAvailabilityDto(),
    val download: LocalModelDownloadProgressDto? = null,
    val storage: LocalModelStorageDto? = null,
    val error: LocalModelErrorDto? = null,
) {
    val displayName: String get() = displayNameRaw?.takeIf { it.isNotBlank() } ?: name.ifBlank { id }
    val canForceLoad: Boolean get() = error?.canForce == true
    val errorShortfallBytes: Long get() = error?.shortfallBytes ?: 0L
    val isMoE: Boolean get() = architecture.equals("moe", ignoreCase = true) || !activeParameters.isNullOrBlank()
    val hasPostureStepDown: Boolean
        get() = degraded == true ||
            (requestedPosture != null && effectivePosture != null &&
                (requestedPosture.contextTokens > effectivePosture.contextTokens ||
                    requestedPosture.slots > effectivePosture.slots))
    val effectiveCapabilities: Set<String>
        get() = buildSet {
            capabilities.forEach { cap ->
                val clean = cap.trim().lowercase(Locale.ROOT)
                if (clean.isNotEmpty()) add(clean)
            }
            if (vision) add("vision")
        }
}

@Serializable
data class LocalModelUserDto(
    @SerialName("agent_id") val agentId: String = "",
    val name: String = "",
)

@Serializable
data class LocalModelViewDto(
    val model: LocalModelDto = LocalModelDto(),
    @SerialName("used_by") val usedBy: List<LocalModelUserDto> = emptyList(),
)

@Serializable
data class LocalModelsComputerDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    val status: String = "",
    @SerialName("last_seen_at") val lastSeenAt: String? = null,
)

@Serializable
data class LocalModelsViewDto(
    val available: Boolean = false,
    val computer: LocalModelsComputerDto = LocalModelsComputerDto(),
    val models: List<LocalModelViewDto> = emptyList(),
    val pools: List<LocalModelPoolDto> = emptyList(),
    @SerialName("tool_version") val toolVersion: String? = null,
    @SerialName("observed_at") val observedAt: String? = null,
    @SerialName("viewer_is_owner") val viewerIsOwner: Boolean = false,
)

@Serializable
data class ByokSummaryDto(
    val configured: Boolean = false,
    @SerialName("key_saved") val keySaved: Boolean = false,
    @SerialName("base_url") val baseUrl: String? = null,
    val path: String? = null,
    val endpoint: String? = null,
    val protocol: String? = null,
    @SerialName("model_id") val modelId: String? = null,
    @SerialName("context_window") val contextWindow: Int? = null,
)

@Serializable
data class ModelSourceStatusDto(
    val mode: String = "local",
    val runtime: String = "pi",
    @SerialName("runtime_model") val runtimeModel: String = "",
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
    @SerialName("gateway_url") val gatewayUrl: String? = null,
    val byok: ByokSummaryDto = ByokSummaryDto(),
)

@Serializable
data class ModelSourceViewDto(
    @SerialName("computer_id") val computerId: String = "",
    val online: Boolean = false,
    val status: ModelSourceStatusDto? = null,
    @SerialName("updated_agent_count") val updatedAgentCount: Int? = null,
    @SerialName("terminated_run_count") val terminatedRunCount: Int? = null,
    @SerialName("viewer_is_owner") val viewerIsOwner: Boolean = false,
)

@Serializable
data class ByokInputDto(
    @SerialName("base_url") val baseUrl: String = "",
    val path: String = "",
    val endpoint: String = "",
    val protocol: String = "openai-chat",
    @SerialName("model_id") val modelId: String = "",
    @SerialName("api_key") val apiKey: String? = null,
    @SerialName("reuse_saved_key") val reuseSavedKey: Boolean? = null,
    @SerialName("context_window") val contextWindow: Int? = null,
)

@Serializable
data class ByokTestResultDto(
    val ok: Boolean = false,
    @SerialName("model_id") val modelId: String = "",
    val protocol: String = "",
    val url: String = "",
    @SerialName("context_window") val contextWindow: Int = 0,
    @SerialName("detected_backend") val detectedBackend: String? = null,
    @SerialName("model_info") val modelInfo: ByokModelDto? = null,
)

@Serializable
data class ByokModelDto(
    val id: String = "",
    val name: String? = null,
    @SerialName("context_window") val contextWindow: Int? = null,
    val state: String? = null,
    @SerialName("loaded_context_window") val loadedContextWindow: Int? = null,
    @SerialName("max_context_window") val maxContextWindow: Int? = null,
    @SerialName("size_bytes") val sizeBytes: Long? = null,
    @SerialName("vram_bytes") val vramBytes: Long? = null,
    val quantization: String? = null,
    val architecture: String? = null,
    @SerialName("parameter_size") val parameterSize: String? = null,
    val publisher: String? = null,
    @SerialName("model_type") val modelType: String? = null,
    val capabilities: List<String> = emptyList(),
    @SerialName("expires_at") val expiresAt: String? = null,
) {
    val displayLabel: String
        get() = name?.takeIf { it.isNotBlank() && it != id }?.let { "$it ($id)" } ?: id
    val isLoaded: Boolean get() = state.equals("loaded", ignoreCase = true)
    val effectiveContextWindow: Int? get() = loadedContextWindow ?: contextWindow ?: maxContextWindow
}

// --- Compute Action Response Envelopes ---

@Serializable
data class OpsComputeErrorsDto(
    val computers: String = "",
    @SerialName("local_models") val localModels: String = "",
    @SerialName("model_source") val modelSource: String = "",
    @SerialName("companion_status") val companionStatus: String = "",
    @SerialName("companion_health") val companionHealth: String = "",
)

@Serializable
data class OpsComputeSnapshotDto(
    val computers: List<LocalComputerDto> = emptyList(),
    @SerialName("selected_computer_id") val selectedComputerId: String = "",
    @SerialName("local_models") val localModels: LocalModelsViewDto? = null,
    @SerialName("model_source") val modelSource: ModelSourceViewDto? = null,
    @SerialName("system_telemetry") val systemTelemetry: SystemTelemetryViewDto? = null,
    @SerialName("local_health") val localHealth: LocalHealthOverviewDto? = null,
    @SerialName("usage_summary") val usageSummary: TenantUsageSummaryDto? = null,
    @SerialName("companion_status") val companionStatus: CompanionStatusDto? = null,
    @SerialName("companion_health") val companionHealth: CompanionHealthDto? = null,
    @SerialName("rtt_ms") val rttMs: Int = 0,
    val errors: OpsComputeErrorsDto = OpsComputeErrorsDto(),
    val offline: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class OpsPermissionsDto(
    @SerialName("computer_id") val computerId: String = "",
    val status: ComputerPermissionStatusDto = ComputerPermissionStatusDto(),
    val demo: Boolean = false,
)

@Serializable
data class OpsAppGrantsDto(
    @SerialName("computer_id") val computerId: String = "",
    val grants: List<LocalComputerAppGrantDto> = emptyList(),
    @SerialName("revoked_grant_id") val revokedGrantId: String = "",
    val demo: Boolean = false,
)

@Serializable
data class OpsBrowserDto(
    @SerialName("computer_id") val computerId: String = "",
    val status: BrowserConnectionStatusDto = BrowserConnectionStatusDto(),
    val disconnected: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class OpsSkillScanDto(
    @SerialName("computer_id") val computerId: String = "",
    val scanned: Int = 0,
    val demo: Boolean = false,
)

@Serializable
data class OpsComputerRemoveDto(
    val removed: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalModelConflictDto(
    val code: String = "",
    val message: String = "",
    val pool: String = "",
    @SerialName("need_bytes") val needBytes: Long = 0L,
    @SerialName("free_bytes") val freeBytes: Long = 0L,
    @SerialName("shortfall_bytes") val shortfallBytes: Long = 0L,
    @SerialName("can_force") val canForce: Boolean = false,
    @SerialName("loaded_model_ids") val loadedModelIds: List<String> = emptyList(),
    @SerialName("loaded_model_names") val loadedModelNames: List<String> = emptyList(),
)

@Serializable
data class OpsLocalModelActionResultDto(
    val accepted: Boolean = false,
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("model_id") val modelId: String = "",
    val action: String = "",
    @SerialName("local_models") val localModels: LocalModelsViewDto? = null,
    val conflict: OpsLocalModelConflictDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsLocalModelsRecheckDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("local_models") val localModels: LocalModelsViewDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class OpsModelSourceDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("model_source") val modelSource: ModelSourceViewDto = ModelSourceViewDto(),
    val demo: Boolean = false,
)

@Serializable
data class OpsByokTestDto(
    @SerialName("computer_id") val computerId: String = "",
    val result: ByokTestResultDto = ByokTestResultDto(),
    val demo: Boolean = false,
)

@Serializable
data class OpsByokModelsDto(
    @SerialName("computer_id") val computerId: String = "",
    val models: List<ByokModelDto> = emptyList(),
    val url: String = "",
    @SerialName("detected_backend") val detectedBackend: String? = null,
    val demo: Boolean = false,
)

// --- Pure Domain Helpers (Tested in OpsModelsTest.kt) ---

enum class OpsStatusTone {
    SUCCESS,
    INFO,
    WARN,
    DANGER,
    NEUTRAL,
}

data class OpsModelFitAssessment(
    val fitsDirectly: Boolean,
    val shortfallBytes: Long,
    val maxFreeBytes: Long,
    val reclaimableBytes: Long,
    val fitsAfterMakeRoom: Boolean,
    val makeRoomUnloadIds: List<String>,
    val makeRoomUnloadNames: List<String>,
)

object OpsMemoryMath {
    private const val KIB = 1024L
    private const val MIB = 1024L * 1024L
    private const val GIB = 1024L * 1024L * 1024L
    private const val TIB = 1024L * 1024L * 1024L * 1024L

    fun formatBytes(bytes: Long): String {
        val safe = max(0L, bytes)
        return when {
            safe >= TIB -> String.format(Locale.US, "%.1f TB", safe.toDouble() / TIB.toDouble())
            safe >= GIB -> String.format(Locale.US, "%.1f GB", safe.toDouble() / GIB.toDouble())
            safe >= MIB -> String.format(Locale.US, "%.0f MB", safe.toDouble() / MIB.toDouble())
            safe >= KIB -> String.format(Locale.US, "%.0f KB", safe.toDouble() / KIB.toDouble())
            else -> "$safe B"
        }
    }

    fun poolUtilization(pool: LocalModelPoolDto): Float {
        if (pool.totalBytes <= 0L) return 0f
        return (pool.usedBytes.toDouble() / pool.totalBytes.toDouble()).toFloat().coerceIn(0f, 1f)
    }

    fun poolFreeBytes(pool: LocalModelPoolDto): Long =
        max(0L, pool.totalBytes - pool.usedBytes)

    fun maxFreePoolBytes(pools: List<LocalModelPoolDto>): Long =
        pools.maxOfOrNull { poolFreeBytes(it) } ?: 0L

    fun downloadFraction(progress: LocalModelDownloadProgressDto?): Float {
        if (progress == null || progress.totalBytes <= 0L) return 0f
        return (progress.doneBytes.toDouble() / progress.totalBytes.toDouble()).toFloat().coerceIn(0f, 1f)
    }

    fun downloadPercent(progress: LocalModelDownloadProgressDto?): Int =
        (downloadFraction(progress) * 100f).roundToInt().coerceIn(0, 100)

    fun loadedModels(view: LocalModelsViewDto?): List<LocalModelDto> =
        view?.models.orEmpty().map { it.model }.filter { it.state.equals("loaded", ignoreCase = true) }

    fun assessMemoryFit(
        model: LocalModelDto,
        pools: List<LocalModelPoolDto>,
        loaded: List<LocalModelDto>,
    ): OpsModelFitAssessment {
        val matchingPool = model.pool?.takeIf { it.isNotBlank() }?.let { pid ->
            pools.firstOrNull { it.id == pid }
        }
        val freeBytes = if (matchingPool != null) poolFreeBytes(matchingPool) else maxFreePoolBytes(pools)
        val needBytes = max(0L, model.memoryBytes)
        val otherLoaded = loaded.filter { it.id != model.id }
        val reclaimable = otherLoaded.sumOf { max(0L, it.memoryBytes) }

        if (needBytes <= 0L || freeBytes <= 0L && pools.isEmpty()) {
            return OpsModelFitAssessment(
                fitsDirectly = true,
                shortfallBytes = 0L,
                maxFreeBytes = freeBytes,
                reclaimableBytes = reclaimable,
                fitsAfterMakeRoom = true,
                makeRoomUnloadIds = otherLoaded.map { it.id },
                makeRoomUnloadNames = otherLoaded.map { it.displayName },
            )
        }

        val directShortfall = max(0L, needBytes - freeBytes)
        val fitsDirectly = directShortfall == 0L
        val fitsAfterMakeRoom = !fitsDirectly && otherLoaded.isNotEmpty() && (freeBytes + reclaimable >= needBytes)
        return OpsModelFitAssessment(
            fitsDirectly = fitsDirectly,
            shortfallBytes = directShortfall,
            maxFreeBytes = freeBytes,
            reclaimableBytes = reclaimable,
            fitsAfterMakeRoom = fitsAfterMakeRoom,
            makeRoomUnloadIds = otherLoaded.map { it.id },
            makeRoomUnloadNames = otherLoaded.map { it.displayName },
        )
    }

    fun resolveFriendlyModelName(raw: String, localModels: LocalModelsViewDto?, fallback: String = ""): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return fallback
        val trimmedId = trimmed.removePrefix("localmodels/")
        val match = localModels?.models.orEmpty().firstOrNull {
            it.model.id == trimmed || it.model.id == trimmedId
        }
        return match?.model?.displayName ?: trimmedId
    }
}

data class AgentDraft(
    val name: String = "",
    val description: String = "",
    val model: String = "",
    val instructions: String = "",
    val templateId: String = "blank",
) {
    val canCreate: Boolean
        get() = name.trim().isNotEmpty() && instructions.trim().isNotEmpty()
}

data class AgentStarterTemplate(
    val id: String,
    val defaultName: String,
    val defaultDescription: String,
    val defaultModel: String,
    val defaultInstructions: String,
)

object AgentTemplateCatalog {
    const val BLANK_ID = "blank"
    const val RELEASE_REVIEWER_ID = "release_reviewer"
    const val RESEARCH_ANALYST_ID = "research_analyst"
    const val NOTES_CLERK_ID = "notes_clerk"
    const val INCIDENT_TRIAGE_ID = "incident_triage"

    val templates: List<AgentStarterTemplate> = listOf(
        AgentStarterTemplate(
            id = BLANK_ID,
            defaultName = "",
            defaultDescription = "",
            defaultModel = "",
            defaultInstructions = "",
        ),
        AgentStarterTemplate(
            id = RELEASE_REVIEWER_ID,
            defaultName = "Release Reviewer",
            defaultDescription = "Reviews branches, diffs, and release verification gates",
            defaultModel = "localmodels/qwen3-4b:Q4_K_M",
            defaultInstructions = "Inspect diffs, verify tests and packaging checks, flag breaking regressions clearly, and summarize release readiness.",
        ),
        AgentStarterTemplate(
            id = RESEARCH_ANALYST_ID,
            defaultName = "Research Analyst",
            defaultDescription = "Synthesizes primary sources, benchmarks, and technical docs",
            defaultModel = "",
            defaultInstructions = "Gather primary sources, compare tradeoffs objectively, cite exact file paths or URLs, and highlight open uncertainties.",
        ),
        AgentStarterTemplate(
            id = NOTES_CLERK_ID,
            defaultName = "Notes Clerk",
            defaultDescription = "Structures meeting notes, action items, and workspace briefs",
            defaultModel = "localmodels/qwen3-4b:Q4_K_M",
            defaultInstructions = "Distill raw notes into clear decisions, owners, and follow-ups while keeping durable terminology consistent.",
        ),
        AgentStarterTemplate(
            id = INCIDENT_TRIAGE_ID,
            defaultName = "Incident Triage",
            defaultDescription = "Isolates runtime failures, logs, and root-cause reproductions",
            defaultModel = "",
            defaultInstructions = "Trace failures to the earliest root cause, verify hypotheses against concrete logs or code, and propose minimal safe fixes.",
        ),
    )

    fun byId(id: String): AgentStarterTemplate? = templates.firstOrNull { it.id == id }

    fun applyTemplate(template: AgentStarterTemplate): AgentDraft = AgentDraft(
        name = template.defaultName,
        description = template.defaultDescription,
        model = template.defaultModel,
        instructions = template.defaultInstructions,
        templateId = template.id,
    )
}

data class OpsSkillBindingChange(
    val skillId: String,
    val enabled: Boolean,
    val manifestVersion: String,
    val expectedBindingVersion: Long,
)

object OpsAgentSkillsHelper {
    fun effectiveEnabledSkillIds(
        agent: OpsAgentDto?,
        fetchedBindings: List<AgentSkillBindingDto>?,
    ): Set<String> {
        if (fetchedBindings != null) {
            return fetchedBindings.filter { it.enabled && it.skill.skillId.isNotBlank() }
                .map { it.skill.skillId }
                .toSet()
        }
        return agent?.skillBindings.orEmpty()
            .filter { it.enabled && it.skillId.isNotBlank() }
            .map { it.skillId }
            .toSet()
    }

    fun bindingVersionFor(
        skillId: String,
        fetchedBindings: List<AgentSkillBindingDto>?,
    ): Long {
        val found = fetchedBindings.orEmpty().firstOrNull { it.skill.skillId == skillId }
        return max(1L, found?.bindingVersion ?: 1L)
    }

    fun diffSkillBindings(
        currentEnabled: Set<String>,
        desiredEnabled: Set<String>,
        manifests: List<SkillManifestDto>,
        bindings: List<AgentSkillBindingDto>,
    ): List<OpsSkillBindingChange> {
        val manifestsById = manifests.associateBy { it.skillId }
        val toEnable = (desiredEnabled - currentEnabled).sorted().map { skillId ->
            OpsSkillBindingChange(
                skillId = skillId,
                enabled = true,
                manifestVersion = manifestsById[skillId]?.manifestVersion?.ifBlank { "1.0.0" } ?: "1.0.0",
                expectedBindingVersion = bindingVersionFor(skillId, bindings),
            )
        }
        val toDisable = (currentEnabled - desiredEnabled).sorted().map { skillId ->
            OpsSkillBindingChange(
                skillId = skillId,
                enabled = false,
                manifestVersion = manifestsById[skillId]?.manifestVersion.orEmpty(),
                expectedBindingVersion = bindingVersionFor(skillId, bindings),
            )
        }
        return toEnable + toDisable
    }

    fun availabilityTone(status: String): OpsStatusTone = when (status.trim().lowercase(Locale.ROOT)) {
        "working", "busy" -> OpsStatusTone.INFO
        "offline", "unavailable", "degraded" -> OpsStatusTone.WARN
        "error", "failed" -> OpsStatusTone.DANGER
        else -> OpsStatusTone.SUCCESS
    }
}

data class ByokFormDraft(
    val runtime: String = "pi",
    val protocol: String = "openai-chat",
    val baseUrl: String = "https://api.openai.com",
    val path: String = "/v1",
    val endpoint: String = "/chat/completions",
    val modelId: String = "",
    val apiKey: String = "",
    val keySaved: Boolean = false,
) {
    val canTestOrApply: Boolean
        get() = baseUrl.trim().isNotEmpty() && modelId.trim().isNotEmpty()

    val canBrowseModels: Boolean
        get() = baseUrl.trim().isNotEmpty()

    fun toByokInput(): ByokInputDto {
        val trimmedKey = apiKey.trim().takeIf { it.isNotEmpty() }
        val reuse = if (trimmedKey == null && keySaved) true else null
        return ByokInputDto(
            baseUrl = baseUrl.trim(),
            path = path.trim(),
            endpoint = endpoint.trim(),
            protocol = OpsModelSourceHelper.normalizeByokProtocol(protocol),
            modelId = modelId.trim(),
            apiKey = trimmedKey,
            reuseSavedKey = reuse,
        )
    }
}

object OpsModelSourceHelper {
    val supportedRuntimes = listOf("pi", "claude", "codex")
    val supportedProtocols = listOf("openai-chat", "openai-responses", "anthropic")
    val validRuntimes = setOf("pi", "claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh")

    fun validRuntime(rt: String?): Boolean = rt?.trim() in validRuntimes

    fun validByokProtocol(protocol: String?): Boolean = protocol?.trim() in supportedProtocols

    fun normalizeByokProtocol(protocol: String?): String =
        protocol?.trim()?.takeIf { it in supportedProtocols } ?: "openai-chat"

    fun effectiveSubscriptionRuntime(
        modelSource: ModelSourceViewDto?,
        computers: List<LocalComputerDto>,
        selectedComputerId: String,
        savedRuntime: String? = null,
    ): String {
        if (savedRuntime == "claude" || savedRuntime == "codex") return savedRuntime
        val statusRt = modelSource?.status?.runtime
        if (statusRt == "claude" || statusRt == "codex") return statusRt
        val targetComputer = computers.firstOrNull { selectedComputerId.isBlank() || it.computerId == selectedComputerId }
        val discovered = targetComputer?.runtimes.orEmpty().firstOrNull { it.type == "claude" || it.type == "codex" }?.type
        return discovered ?: "claude"
    }

    fun draftFromStatus(status: ModelSourceStatusDto?): ByokFormDraft {
        if (status == null) return ByokFormDraft()
        val b = status.byok
        val runtime = if (validRuntime(status.runtime)) status.runtime else "pi"
        val protocol = normalizeByokProtocol(b.protocol)
        val baseUrl = b.baseUrl?.takeIf { it.isNotBlank() } ?: "https://api.openai.com"
        val path = when {
            b.path != null -> b.path
            b.configured -> ""
            else -> "/v1"
        }
        val endpoint = when {
            b.endpoint != null -> b.endpoint
            b.configured -> ""
            else -> "/chat/completions"
        }
        return ByokFormDraft(
            runtime = runtime,
            protocol = protocol,
            baseUrl = baseUrl,
            path = path,
            endpoint = endpoint,
            modelId = b.modelId.orEmpty(),
            apiKey = "",
            keySaved = b.keySaved,
        )
    }
}
