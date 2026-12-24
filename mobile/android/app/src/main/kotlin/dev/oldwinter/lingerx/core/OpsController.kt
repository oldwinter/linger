package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.util.UUID

/** Seam over CoreBridge so OpsController stays JVM-testable and preview-safe. */
interface OpsCoreGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement? = null): ActionResponseDto
}

object NativeOpsCoreGateway : OpsCoreGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewOpsCoreGateway : OpsCoreGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE", message = "Offline preview mode")
}

fun opsCoreGateway(nativeCoreActive: Boolean): OpsCoreGateway =
    if (nativeCoreActive) NativeOpsCoreGateway else PreviewOpsCoreGateway

data class MakeRoomDialogState(
    val computerId: String,
    val modelId: String,
    val modelName: String,
    val unloadIds: List<String>,
    val unloadNames: List<String>,
    val shortfallBytes: Long = 0L,
)

data class ForceLoadDialogState(
    val computerId: String,
    val modelId: String,
    val modelName: String,
    val shortfallBytes: Long = 0L,
    val pool: String = "",
)

data class RemoveModelDialogState(
    val computerId: String,
    val modelId: String,
    val modelName: String,
)

data class OpsUiState(
    // Agents & Skills
    val agents: List<OpsAgentDto> = emptyList(),
    val agentAvailability: Map<String, AgentAvailabilitySnapshotDto> = emptyMap(),
    val skillManifests: List<SkillManifestDto> = emptyList(),
    val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val agentsLoading: Boolean = false,
    val agentsLoaded: Boolean = false,
    val agentsError: String? = null,
    val selectedAgent: OpsAgentDto? = null,
    val selectedAgentBindings: List<AgentSkillBindingDto>? = null,
    val bindingsLoading: Boolean = false,
    val togglingSkillIds: Set<String> = emptySet(),
    val agentBusy: Boolean = false,
    val agentSheetError: String? = null,
    val createAgentOpen: Boolean = false,
    val deleteAgentConfirmOpen: Boolean = false,

    // Compute & Local Computers
    val computers: List<LocalComputerDto> = emptyList(),
    val selectedComputerId: String = "",
    val modelGeneration: Long = 0,
    val localModels: LocalModelsViewDto? = null,
    val modelSource: ModelSourceViewDto? = null,
    val systemTelemetry: SystemTelemetryViewDto? = null,
    val localHealthOverview: LocalHealthOverviewDto? = null,
    val usageSummary: TenantUsageSummaryDto? = null,
    val companionStatus: CompanionStatusDto? = null,
    val companionHealth: CompanionHealthDto? = null,
    val rttMs: Int = 0,
    val computeLoading: Boolean = false,
    val computeLoaded: Boolean = false,
    val computeError: String? = null,
    val scanBusyComputerId: String? = null,
    val scanResultComputerId: String? = null,
    val scanResultCount: Int? = null,
    val removeComputerTarget: LocalComputerDto? = null,
    val removeComputerBusy: Boolean = false,

    // Permissions & App Grants Sheet
    val permissionsComputerId: String? = null,
    val permissionsLoading: Boolean = false,
    val permissionsStatus: ComputerPermissionStatusDto? = null,
    val permissionsBusyKey: String? = null,
    val appGrants: List<LocalComputerAppGrantDto> = emptyList(),
    val revokingGrantId: String? = null,
    val permissionsError: String? = null,

    // Chrome Browser Link Sheet
    val browserComputerId: String? = null,
    val browserLoading: Boolean = false,
    val browserStatus: BrowserConnectionStatusDto? = null,
    val browserBusy: Boolean = false,
    val browserError: String? = null,
    val browserNotice: String? = null,

    // Local Models Actions & Dialogs
    val recheckBusy: Boolean = false,
    val modelBusyActions: Map<String, String> = emptyMap(),
    val makeRoomDialog: MakeRoomDialogState? = null,
    val forceLoadDialog: ForceLoadDialogState? = null,
    val removeModelDialog: RemoveModelDialogState? = null,

    // Model Source & BYOK Sheet
    val modelSourceBusy: Boolean = false,
    val modelSourceError: String? = null,
    val savedSubscriptionRuntime: String? = null,
    val byokSheetOpen: Boolean = false,
    val byokBusy: Boolean = false,
    val byokTestResult: ByokTestResultDto? = null,
    val byokError: String? = null,
    val byokProviderModels: List<ByokModelDto> = emptyList(),
    val byokProviderModelsUrl: String = "",
    val byokDetectedBackend: String? = null,
    val byokBrowserSheetOpen: Boolean = false,

    // Local Model Health Checkup & Rollback
    val localHealthSheetOpen: Boolean = false,
    val localHealthLoading: Boolean = false,
    val localHealthRunBusy: Boolean = false,
    val localHealthApplyBusy: Boolean = false,
    val localHealthApplyStage: LocalHealthApplyStage = LocalHealthApplyStage.IDLE,
    val localHealthRollbackBusy: Boolean = false,
    val localHealthDismissBusy: Boolean = false,
    val localHealthError: String? = null,
    val localHealthApplyConflict: LocalHealthConflictDto? = null,
    val localHealthRollbackDriftDialog: LocalHealthRollbackDriftDialogState? = null,
) {
    val activeComputerId: String
        get() = selectedComputerId.ifBlank {
            computers.firstOrNull()?.computerId
                ?: localModels?.computer?.computerId.orEmpty()
        }

    // Only confirmed snapshots can supply a target for model controls and commands.
    val modelTargetId: String?
        get() = selectedComputerId.takeIf { id ->
            id.isNotBlank() && computeLoaded && !computeLoading && computeError == null &&
                (localModels != null || modelSource != null || systemTelemetry != null) &&
                (localModels == null || localModels.computer.computerId == id) &&
                (modelSource == null || modelSource.computerId == id) &&
                (systemTelemetry == null || systemTelemetry.computerId == id) &&
                (localHealthOverview == null || localHealthOverview.computerId.isBlank() || localHealthOverview.computerId == id)
        }

    val activeComputer: LocalComputerDto?
        get() {
            val cid = activeComputerId
            return computers.firstOrNull { it.computerId == cid }
        }
}

/**
 * Screen-scoped controller for Live's Agents and Compute tabs.
 * Keeps LiveApprovalsScreen and LingerAppViewModel thin while owning async
 * CoreBridge dispatch, sheet lifecycles, and Make Room / Force Load dialogs.
 */
class OpsController(
    scope: CoroutineScope,
    private val gateway: OpsCoreGateway,
    private val onToast: (String) -> Unit = {},
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(OpsUiState())
    internal val mutableState: MutableStateFlow<OpsUiState> get() = _state
    internal val coreGateway: OpsCoreGateway get() = gateway
    internal val toastCallback: (String) -> Unit get() = onToast
    internal val controllerScope: CoroutineScope get() = scope
    internal val mainCoroutineDispatcher: CoroutineDispatcher get() = mainDispatcher
    internal var localHealthReloadSettleDelayMs: Long = 1_500L
    val state: StateFlow<OpsUiState> = _state.asStateFlow()

    fun onDirty(dirty: List<String>, activeTab: String) {
        if (!gateway.isActive) return
        if (activeTab == "agents" && dirty.contains("library")) {
            refreshAgents(silent = true)
        }
        if (activeTab == "compute" && dirty.contains("live")) {
            refreshCompute(computerId = _state.value.selectedComputerId.takeIf { it.isNotBlank() }, silent = true)
        }
    }

    // --- Agents ---

    fun refreshAgents(silent: Boolean = false) {
        if (!gateway.isActive) {
            _state.update { it.copy(agentsLoaded = true, agentsLoading = false) }
            return
        }
        if (!silent) {
            _state.update { it.copy(agentsLoading = true, agentsError = null) }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.agents.list")
            withContext(mainDispatcher) {
                if (!resp.ok || resp.data == null) {
                    _state.update {
                        it.copy(
                            agentsLoading = false,
                            agentsLoaded = true,
                            agentsError = resp.message ?: it.agentsError,
                        )
                    }
                    return@withContext
                }
                val dto = decodeOrNull<OpsAgentsListDto>(resp.data)
                if (dto == null) {
                    _state.update { it.copy(agentsLoading = false, agentsLoaded = true) }
                    return@withContext
                }
                _state.update { st ->
                    val refreshedSelected = st.selectedAgent?.let { cur ->
                        dto.agents.firstOrNull { it.id == cur.id } ?: cur
                    }
                    st.copy(
                        agents = dto.agents,
                        agentAvailability = dto.agentAvailability,
                        skillManifests = dto.skillManifests,
                        actorAvatars = dto.actorAvatars,
                        agentsLoading = false,
                        agentsLoaded = true,
                        agentsError = dto.errors.agents.takeIf { it.isNotBlank() },
                        selectedAgent = refreshedSelected,
                    )
                }
            }
        }
    }

    fun openAgentDetail(agent: OpsAgentDto) {
        _state.update {
            it.copy(
                selectedAgent = agent,
                selectedAgentBindings = null,
                bindingsLoading = gateway.isActive,
                togglingSkillIds = emptySet(),
                agentSheetError = null,
                deleteAgentConfirmOpen = false,
            )
        }
        if (!gateway.isActive) return
        val targetId = agent.id
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.agents.skills.list",
                buildJsonObject { put("agent_id", targetId) },
            )
            withContext(mainDispatcher) {
                if (_state.value.selectedAgent?.id != targetId) return@withContext
                if (resp.ok && resp.data != null) {
                    val dto = decodeOrNull<OpsAgentSkillBindingsDto>(resp.data)
                    _state.update {
                        it.copy(
                            selectedAgentBindings = dto?.bindings ?: emptyList(),
                            bindingsLoading = false,
                        )
                    }
                } else {
                    _state.update { it.copy(bindingsLoading = false) }
                }
            }
        }
    }

    fun dismissAgentDetail() {
        _state.update {
            it.copy(
                selectedAgent = null,
                selectedAgentBindings = null,
                bindingsLoading = false,
                togglingSkillIds = emptySet(),
                agentSheetError = null,
                deleteAgentConfirmOpen = false,
            )
        }
    }

    fun openCreateAgent() {
        _state.update { it.copy(createAgentOpen = true, agentSheetError = null) }
    }

    fun dismissCreateAgent() {
        _state.update { it.copy(createAgentOpen = false, agentSheetError = null) }
    }

    fun setDeleteAgentConfirmOpen(open: Boolean) {
        _state.update { it.copy(deleteAgentConfirmOpen = open) }
    }

    fun createAgent(
        draft: AgentDraft,
        successToast: (String) -> String = { it },
    ) {
        if (!gateway.isActive || !draft.canCreate) return
        _state.update { it.copy(agentBusy = true, agentSheetError = null) }
        val payload = buildJsonObject {
            put("name", draft.name.trim())
            put("description", draft.description.trim())
            put("instructions", draft.instructions.trim())
            draft.model.trim().takeIf { it.isNotEmpty() }?.let { put("model", it) }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.agents.create", payload)
            withContext(mainDispatcher) {
                if (!resp.ok || resp.data == null) {
                    val msg = resp.message ?: "Failed to create agent"
                    _state.update { it.copy(agentBusy = false, agentSheetError = msg) }
                    onToast(msg)
                    return@withContext
                }
                val dto = decodeOrNull<OpsAgentMutationDto>(resp.data)
                val created = dto?.agent
                _state.update { st ->
                    val nextAgents = if (created != null) {
                        (st.agents.filterNot { it.id == created.id } + created)
                    } else {
                        st.agents
                    }
                    st.copy(
                        agents = nextAgents,
                        actorAvatars = st.actorAvatars + dto?.actorAvatars.orEmpty(),
                        agentBusy = false,
                        createAgentOpen = false,
                        agentSheetError = null,
                    )
                }
                if (created != null) {
                    onToast(successToast(created.displayName))
                }
                refreshAgents(silent = true)
            }
        }
    }

    fun updateAgent(
        agent: OpsAgentDto,
        name: String,
        description: String,
        model: String,
        instructions: String,
        successToast: (String) -> String = { it },
    ) {
        val cleanName = name.trim()
        if (!gateway.isActive || cleanName.isEmpty()) return
        _state.update { it.copy(agentBusy = true, agentSheetError = null) }
        val payload = buildJsonObject {
            put("agent_id", agent.id)
            put("expected_configuration_revision", agent.configurationRevision)
            put("name", cleanName)
            put("description", description.trim())
            put("instructions", instructions)
            model.trim().takeIf { it.isNotEmpty() }?.let { put("model", it) }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.agents.update", payload)
            withContext(mainDispatcher) {
                if (!resp.ok || resp.data == null) {
                    val msg = resp.message ?: "Failed to update agent"
                    _state.update { it.copy(agentBusy = false, agentSheetError = msg) }
                    onToast(msg)
                    return@withContext
                }
                val dto = decodeOrNull<OpsAgentMutationDto>(resp.data)
                val updated = dto?.agent
                _state.update { st ->
                    val nextAgents = if (updated != null) {
                        st.agents.map { if (it.id == updated.id) updated else it }
                    } else {
                        st.agents
                    }
                    st.copy(
                        agents = nextAgents,
                        selectedAgent = updated ?: st.selectedAgent,
                        actorAvatars = st.actorAvatars + dto?.actorAvatars.orEmpty(),
                        agentBusy = false,
                        agentSheetError = null,
                    )
                }
                onToast(successToast(updated?.displayName ?: cleanName))
                refreshAgents(silent = true)
            }
        }
    }

    fun updateAgentAvatar(
        agent: OpsAgentDto,
        avatarKey: String,
        avatarImage: String?,
        successToast: (String) -> String = { it },
    ) {
        val cleanKey = avatarKey.trim()
        if (!gateway.isActive || cleanKey.isEmpty()) return
        _state.update { it.copy(agentBusy = true, agentSheetError = null) }
        val payload = buildJsonObject {
            put("agent_id", agent.id)
            put("avatar_key", cleanKey)
            if (avatarImage != null) {
                put("avatar_image", avatarImage)
            }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.agents.updateAvatar", payload)
            withContext(mainDispatcher) {
                if (!resp.ok || resp.data == null) {
                    val msg = resp.message ?: "Failed to update avatar"
                    _state.update { it.copy(agentBusy = false, agentSheetError = msg) }
                    onToast(msg)
                    return@withContext
                }
                val dto = decodeOrNull<OpsAgentMutationDto>(resp.data)
                val updated = dto?.agent
                _state.update { st ->
                    val nextAgents = if (updated != null) {
                        st.agents.map { if (it.id == updated.id) updated else it }
                    } else {
                        st.agents
                    }
                    st.copy(
                        agents = nextAgents,
                        selectedAgent = updated ?: st.selectedAgent,
                        actorAvatars = st.actorAvatars + dto?.actorAvatars.orEmpty(),
                        agentBusy = false,
                        agentSheetError = null,
                    )
                }
                onToast(successToast(updated?.displayName ?: agent.displayName))
                refreshAgents(silent = true)
            }
        }
    }

    fun deleteSelectedAgent(successToast: (String) -> String = { it }) {
        val target = _state.value.selectedAgent ?: return
        if (!gateway.isActive) return
        _state.update { it.copy(agentBusy = true, agentSheetError = null, deleteAgentConfirmOpen = false) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.agents.delete",
                buildJsonObject { put("agent_id", target.id) },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val msg = resp.message ?: "Failed to delete agent"
                    _state.update { it.copy(agentBusy = false, agentSheetError = msg) }
                    onToast(msg)
                    return@withContext
                }
                _state.update { st ->
                    st.copy(
                        agents = st.agents.filterNot { it.id == target.id },
                        selectedAgent = null,
                        selectedAgentBindings = null,
                        agentBusy = false,
                        agentSheetError = null,
                    )
                }
                onToast(successToast(target.displayName))
                refreshAgents(silent = true)
            }
        }
    }

    fun toggleAgentSkill(
        agent: OpsAgentDto,
        skill: SkillManifestDto,
        enable: Boolean,
    ) {
        if (!gateway.isActive) return
        val bindingVer = OpsAgentSkillsHelper.bindingVersionFor(skill.skillId, _state.value.selectedAgentBindings)
        _state.update {
            it.copy(
                togglingSkillIds = it.togglingSkillIds + skill.skillId,
                agentSheetError = null,
            )
        }
        val payload = buildJsonObject {
            put("agent_id", agent.id)
            put("skill_id", skill.skillId)
            put("enabled", enable)
            put("manifest_version", skill.manifestVersion.ifBlank { "1.0.0" })
            put("expected_binding_version", bindingVer)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.agents.skills.set", payload)
            withContext(mainDispatcher) {
                if (!resp.ok || resp.data == null) {
                    val msg = resp.message ?: "Failed to update skill binding"
                    _state.update {
                        it.copy(
                            togglingSkillIds = it.togglingSkillIds - skill.skillId,
                            agentSheetError = msg,
                        )
                    }
                    onToast(msg)
                    return@withContext
                }
                val dto = decodeOrNull<OpsAgentSkillSetDto>(resp.data)
                _state.update { st ->
                    val updatedAgent = dto?.agent
                    val nextAgents = if (updatedAgent != null) {
                        st.agents.map { if (it.id == updatedAgent.id) updatedAgent else it }
                    } else {
                        st.agents
                    }
                    val nextSelected = if (st.selectedAgent?.id == agent.id) {
                        updatedAgent ?: st.selectedAgent
                    } else {
                        st.selectedAgent
                    }
                    st.copy(
                        agents = nextAgents,
                        selectedAgent = nextSelected,
                        selectedAgentBindings = if (st.selectedAgent?.id == agent.id) {
                            dto?.bindings ?: st.selectedAgentBindings
                        } else {
                            st.selectedAgentBindings
                        },
                        togglingSkillIds = st.togglingSkillIds - skill.skillId,
                    )
                }
                refreshAgents(silent = true)
            }
        }
    }

    // --- Compute & Computers ---

    // Refreshes can overlap, including silent updates for the same selection.
    private var computeRequest = 0L

    private fun OpsUiState.clearModels(id: String) = copy(
        selectedComputerId = id,
        modelGeneration = modelGeneration + 1,
        localModels = null,
        modelSource = null,
        systemTelemetry = null,
        localHealthOverview = null,
        localHealthSheetOpen = false,
        localHealthLoading = false,
        localHealthRunBusy = false,
        localHealthApplyBusy = false,
        localHealthApplyStage = LocalHealthApplyStage.IDLE,
        localHealthRollbackBusy = false,
        localHealthDismissBusy = false,
        localHealthError = null,
        localHealthApplyConflict = null,
        localHealthRollbackDriftDialog = null,
        recheckBusy = false,
        modelBusyActions = emptyMap(),
        makeRoomDialog = null,
        forceLoadDialog = null,
        removeModelDialog = null,
        modelSourceBusy = false,
        modelSourceError = null,
        savedSubscriptionRuntime = null,
        byokSheetOpen = false,
        byokBusy = false,
        byokTestResult = null,
        byokError = null,
        byokProviderModels = emptyList(),
        byokProviderModelsUrl = "",
        byokDetectedBackend = null,
        byokBrowserSheetOpen = false,
    )

    fun refreshCompute(computerId: String? = null, silent: Boolean = false) {
        val target = computerId?.trim().orEmpty().ifBlank { _state.value.selectedComputerId }
        val request = ++computeRequest
        if (!gateway.isActive) {
            _state.update { it.clearModels(target).copy(computeLoaded = true, computeLoading = false) }
            return
        }
        if (!silent || target != _state.value.selectedComputerId) {
            _state.update { it.clearModels(target).copy(computeLoading = true, computeError = null) }
        }
        val payload = target.takeIf { it.isNotBlank() }?.let { buildJsonObject { put("computer_id", it) } }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.compute.refresh", payload)
            withContext(mainDispatcher) {
                if (request != computeRequest || target != _state.value.selectedComputerId) return@withContext
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsComputeSnapshotDto>(resp.data) else null
                if (dto == null || (target.isNotBlank() && dto.selectedComputerId != target)) {
                    _state.update { it.modelsUnavailable(resp.message) }
                    return@withContext
                }
                _state.update { st ->
                    val next = st.copy(
                        computers = dto.computers,
                        selectedComputerId = dto.selectedComputerId,
                        localModels = dto.localModels,
                        modelSource = dto.modelSource,
                        systemTelemetry = dto.systemTelemetry,
                        localHealthOverview = dto.localHealth,
                        usageSummary = dto.usageSummary,
                        companionStatus = dto.companionStatus,
                        companionHealth = dto.companionHealth,
                        rttMs = dto.rttMs,
                        computeLoading = false,
                        computeLoaded = true,
                        computeError = null,
                    )
                    val error = listOf(dto.errors.localModels, dto.errors.modelSource, dto.errors.computers)
                        .firstOrNull { it.isNotBlank() }
                    if (error != null || dto.offline || (next.activeComputerId.isNotBlank() && next.modelTargetId == null)) {
                        next.modelsUnavailable(error)
                    } else {
                        next
                    }
                }
            }
        }
    }

    private fun OpsUiState.modelsUnavailable(message: String? = null) = clearModels(selectedComputerId).copy(
        computeLoading = false,
        computeLoaded = true,
        computeError = message?.takeIf { it.isNotBlank() } ?: "Model data unavailable",
    )

    fun selectComputer(computerId: String) {
        val clean = computerId.trim()
        if (clean.isEmpty() || clean == _state.value.selectedComputerId) return
        refreshCompute(computerId = clean)
    }

    fun scanComputerSkills(
        computerId: String,
        successToast: (Int) -> String = { "Skill scan complete ($it)" },
    ) {
        if (!gateway.isActive || computerId.isBlank()) return
        _state.update { it.copy(scanBusyComputerId = computerId) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.computer.skills.scan",
                buildJsonObject { put("computer_id", computerId) },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    val msg = resp.message ?: "Skill scan failed"
                    _state.update { it.copy(scanBusyComputerId = null) }
                    onToast(msg)
                    return@withContext
                }
                val dto = resp.data?.let { decodeOrNull<OpsSkillScanDto>(it) }
                val scanned = dto?.scanned ?: 0
                _state.update {
                    it.copy(
                        scanBusyComputerId = null,
                        scanResultComputerId = computerId,
                        scanResultCount = scanned,
                    )
                }
                onToast(successToast(scanned))
                refreshAgents(silent = true)
            }
        }
    }

    fun requestRemoveComputer(computer: LocalComputerDto) {
        _state.update { it.copy(removeComputerTarget = computer) }
    }

    fun dismissRemoveComputer() {
        _state.update { it.copy(removeComputerTarget = null) }
    }

    fun confirmRemoveComputer(successToast: (String) -> String = { it }) {
        val target = _state.value.removeComputerTarget ?: return
        if (!gateway.isActive) return
        _state.update { it.copy(removeComputerBusy = true) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.computer.remove",
                buildJsonObject { put("computer_id", target.computerId) },
            )
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    _state.update { it.copy(removeComputerBusy = false, removeComputerTarget = null) }
                    resp.message?.let(onToast)
                    return@withContext
                }
                _state.update { st ->
                    val remaining = st.computers.filterNot { it.computerId == target.computerId }
                    val nextSelected = if (st.selectedComputerId == target.computerId) {
                        remaining.firstOrNull()?.computerId.orEmpty()
                    } else {
                        st.selectedComputerId
                    }
                    val next = if (nextSelected == st.selectedComputerId) st else st.clearModels(nextSelected)
                    next.copy(
                        computers = remaining,
                        removeComputerTarget = null,
                        removeComputerBusy = false,
                    )
                }
                onToast(successToast(target.displayName))
                refreshCompute(silent = true)
            }
        }
    }

    // --- Permissions & App Grants Sheet ---

    fun openPermissionsSheet(computerId: String) {
        val cid = computerId.ifBlank { _state.value.activeComputerId }
        if (cid.isBlank()) return
        selectComputer(cid)
        _state.update {
            it.copy(
                permissionsComputerId = cid,
                permissionsLoading = gateway.isActive,
                permissionsStatus = null,
                appGrants = emptyList(),
                permissionsError = null,
                permissionsBusyKey = null,
                revokingGrantId = null,
            )
        }
        if (!gateway.isActive) return
        scope.launch(ioDispatcher) {
            val permResp = gateway.dispatch("ops.computer.permissions.get", buildJsonObject { put("computer_id", cid) })
            val grantsResp = gateway.dispatch("ops.computer.grants.list", buildJsonObject { put("computer_id", cid) })
            withContext(mainDispatcher) {
                if (_state.value.permissionsComputerId != cid) return@withContext
                val permDto = if (permResp.ok && permResp.data != null) decodeOrNull<OpsPermissionsDto>(permResp.data) else null
                val grantsDto = if (grantsResp.ok && grantsResp.data != null) decodeOrNull<OpsAppGrantsDto>(grantsResp.data) else null
                _state.update {
                    it.copy(
                        permissionsLoading = false,
                        permissionsStatus = permDto?.status,
                        appGrants = grantsDto?.grants ?: emptyList(),
                        permissionsError = if (!permResp.ok) permResp.message else null,
                    )
                }
            }
        }
    }

    fun dismissPermissionsSheet() {
        _state.update {
            it.copy(
                permissionsComputerId = null,
                permissionsLoading = false,
                permissionsBusyKey = null,
                revokingGrantId = null,
                permissionsError = null,
            )
        }
    }

    fun actOnPermission(computerId: String, subject: String, permissionId: String, action: String) {
        if (!gateway.isActive) return
        val busyKey = "$subject:$permissionId"
        _state.update { it.copy(permissionsBusyKey = busyKey, permissionsError = null) }
        val payload = buildJsonObject {
            put("computer_id", computerId)
            put("subject", subject)
            put("permission", permissionId)
            put("action", action)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.computer.permissions.act", payload)
            withContext(mainDispatcher) {
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsPermissionsDto>(resp.data) else null
                _state.update {
                    it.copy(
                        permissionsBusyKey = null,
                        permissionsStatus = dto?.status ?: it.permissionsStatus,
                        permissionsError = if (!resp.ok) resp.message else null,
                    )
                }
            }
        }
    }

    fun revokeAppGrant(computerId: String, grantId: String, successToast: String = "") {
        if (!gateway.isActive || _state.value.revokingGrantId != null) return
        _state.update { it.copy(revokingGrantId = grantId, permissionsError = null) }
        val payload = buildJsonObject {
            put("computer_id", computerId)
            put("grant_id", grantId)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.computer.grants.revoke", payload)
            withContext(mainDispatcher) {
                if (!resp.ok) {
                    _state.update { it.copy(revokingGrantId = null, permissionsError = resp.message) }
                    resp.message?.let(onToast)
                    return@withContext
                }
                val dto = resp.data?.let { decodeOrNull<OpsAppGrantsDto>(it) }
                _state.update { st ->
                    st.copy(
                        revokingGrantId = null,
                        appGrants = dto?.grants ?: st.appGrants.filterNot { it.id == grantId },
                    )
                }
                if (successToast.isNotBlank()) onToast(successToast)
            }
        }
    }

    // --- Chrome Browser Link Sheet ---

    fun openBrowserSheet(computerId: String) {
        val cid = computerId.ifBlank { _state.value.activeComputerId }
        if (cid.isBlank()) return
        selectComputer(cid)
        _state.update {
            it.copy(
                browserComputerId = cid,
                browserLoading = gateway.isActive,
                browserStatus = null,
                browserBusy = false,
                browserError = null,
                browserNotice = null,
            )
        }
        refreshBrowserStatus(cid)
    }

    fun dismissBrowserSheet() {
        _state.update {
            it.copy(
                browserComputerId = null,
                browserLoading = false,
                browserBusy = false,
                browserError = null,
                browserNotice = null,
            )
        }
    }

    fun refreshBrowserStatus(computerId: String? = null) {
        val cid = computerId?.ifBlank { null } ?: _state.value.browserComputerId ?: return
        if (!gateway.isActive) return
        _state.update { it.copy(browserLoading = true, browserError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.computer.browser.get", buildJsonObject { put("computer_id", cid) })
            withContext(mainDispatcher) {
                if (_state.value.browserComputerId != cid) return@withContext
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsBrowserDto>(resp.data) else null
                _state.update {
                    it.copy(
                        browserLoading = false,
                        browserStatus = dto?.status ?: it.browserStatus,
                        browserError = if (!resp.ok) resp.message else null,
                    )
                }
            }
        }
    }

    fun startBrowserPairing(computerId: String, profile: String, startedNotice: String = "") {
        if (!gateway.isActive) return
        _state.update { it.copy(browserBusy = true, browserError = null, browserNotice = null) }
        val payload = buildJsonObject {
            put("computer_id", computerId)
            profile.trim().takeIf { it.isNotEmpty() }?.let { put("profile", it) }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.computer.browser.startPairing", payload)
            withContext(mainDispatcher) {
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsBrowserDto>(resp.data) else null
                _state.update {
                    it.copy(
                        browserBusy = false,
                        browserStatus = dto?.status ?: it.browserStatus,
                        browserError = if (!resp.ok) resp.message else null,
                        browserNotice = if (resp.ok) startedNotice.takeIf { s -> s.isNotBlank() } else null,
                    )
                }
            }
        }
    }

    fun cancelBrowserPairing(computerId: String) {
        if (!gateway.isActive) return
        _state.update { it.copy(browserBusy = true, browserError = null, browserNotice = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.computer.browser.cancelPairing",
                buildJsonObject { put("computer_id", computerId) },
            )
            withContext(mainDispatcher) {
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsBrowserDto>(resp.data) else null
                _state.update {
                    it.copy(
                        browserBusy = false,
                        browserStatus = dto?.status ?: it.browserStatus,
                        browserError = if (!resp.ok) resp.message else null,
                    )
                }
            }
        }
    }

    fun connectBrowserWithToken(
        computerId: String,
        extensionToken: String,
        profile: String,
        connectedNotice: String = "",
    ) {
        val cleanTok = extensionToken.trim()
        if (!gateway.isActive || cleanTok.isEmpty()) return
        _state.update { it.copy(browserBusy = true, browserError = null, browserNotice = null) }
        val payload = buildJsonObject {
            put("computer_id", computerId)
            put("extension_token", cleanTok)
            profile.trim().takeIf { it.isNotEmpty() }?.let { put("profile", it) }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("ops.computer.browser.connect", payload)
            withContext(mainDispatcher) {
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsBrowserDto>(resp.data) else null
                _state.update {
                    it.copy(
                        browserBusy = false,
                        browserStatus = dto?.status ?: it.browserStatus,
                        browserError = if (!resp.ok) resp.message else null,
                        browserNotice = if (resp.ok) connectedNotice.takeIf { s -> s.isNotBlank() } else null,
                    )
                }
            }
        }
    }

    fun disconnectBrowser(computerId: String) {
        if (!gateway.isActive) return
        _state.update { it.copy(browserBusy = true, browserError = null, browserNotice = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "ops.computer.browser.disconnect",
                buildJsonObject { put("computer_id", computerId) },
            )
            withContext(mainDispatcher) {
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsBrowserDto>(resp.data) else null
                _state.update {
                    it.copy(
                        browserBusy = false,
                        browserStatus = dto?.status ?: it.browserStatus,
                        browserError = if (!resp.ok) resp.message else null,
                    )
                }
            }
        }
    }

    fun clearBrowserBanners() {
        _state.update { it.copy(browserError = null, browserNotice = null) }
    }

    // --- Local Models ---

    // A command can wait in the IO queue, or finish after a switch back to the
    // same computer. Invalidate both cases without cancelling same-host dirty updates.
    internal fun dispatchModelCommand(
        computerId: String,
        type: String,
        payload: JsonElement,
        onResult: (ActionResponseDto) -> Unit,
    ) {
        val generation = _state.value.modelGeneration
        fun isCurrent() = _state.value.let { it.modelGeneration == generation && it.modelTargetId == computerId }
        scope.launch(ioDispatcher) {
            if (!isCurrent()) return@launch
            val resp = gateway.dispatch(type, payload)
            withContext(mainDispatcher) {
                if (isCurrent()) onResult(resp)
            }
        }
    }

    fun openMakeRoomDialog(dialog: MakeRoomDialogState) {
        if (dialog.computerId != _state.value.modelTargetId) return
        _state.update { it.copy(makeRoomDialog = dialog) }
    }

    fun dismissMakeRoomDialog() {
        _state.update { it.copy(makeRoomDialog = null) }
    }

    fun openForceLoadDialog(dialog: ForceLoadDialogState) {
        if (dialog.computerId != _state.value.modelTargetId) return
        _state.update { it.copy(forceLoadDialog = dialog) }
    }

    fun dismissForceLoadDialog() {
        _state.update { it.copy(forceLoadDialog = null) }
    }

    fun openRemoveModelDialog(dialog: RemoveModelDialogState) {
        if (dialog.computerId != _state.value.modelTargetId) return
        _state.update { it.copy(removeModelDialog = dialog) }
    }

    fun dismissRemoveModelDialog() {
        _state.update { it.copy(removeModelDialog = null) }
    }

    fun actOnLocalModel(
        computerId: String,
        modelId: String,
        modelName: String,
        action: String,
        unloadFirst: List<String> = emptyList(),
        force: Boolean = false,
        acceptedToast: (String) -> String = { it },
    ) {
        if (!gateway.isActive || computerId != _state.value.modelTargetId || modelId.isBlank()) return
        if (_state.value.localModels?.models?.any { it.model.id == modelId } != true) return
        if (_state.value.modelBusyActions.containsKey(modelId)) return
        val busyKey = when {
            action == "load" && force -> "force_load"
            action == "load" && unloadFirst.isNotEmpty() -> "make_room_load"
            else -> action
        }
        _state.update {
            it.copy(
                modelBusyActions = it.modelBusyActions + (modelId to busyKey),
                makeRoomDialog = null,
                forceLoadDialog = null,
                removeModelDialog = null,
            )
        }
        val payload = buildJsonObject {
            put("computer_id", computerId)
            put("model_id", modelId)
            put("action", action)
            if (unloadFirst.isNotEmpty()) {
                put("unload_first", buildJsonArray { unloadFirst.forEach { add(CoreBridgeJson.encodeToJsonElement(it)) } })
            }
            if (force) {
                put("force", true)
            }
        }
        dispatchModelCommand(
            computerId = computerId,
            type = "ops.models.act",
            payload = payload,
            onResult = { resp ->
                if (!resp.ok || resp.data == null) {
                    _state.update { it.copy(modelBusyActions = it.modelBusyActions - modelId) }
                    resp.message?.let(onToast)
                    return@dispatchModelCommand
                }
                val dto = decodeOrNull<OpsLocalModelActionResultDto>(resp.data)
                if (dto?.computerId != computerId || dto.localModels?.computer?.computerId != computerId) {
                    _state.update { it.modelsUnavailable() }
                    return@dispatchModelCommand
                }
                val conflict = dto.conflict
                if (!dto.accepted && conflict != null) {
                    _state.update { st ->
                        val nextMakeRoom = if (conflict.loadedModelIds.isNotEmpty() && unloadFirst.isEmpty() && !force) {
                            MakeRoomDialogState(
                                computerId = computerId,
                                modelId = modelId,
                                modelName = modelName.ifBlank { modelId },
                                unloadIds = conflict.loadedModelIds,
                                unloadNames = conflict.loadedModelNames.ifEmpty { conflict.loadedModelIds },
                                shortfallBytes = conflict.shortfallBytes,
                            )
                        } else {
                            null
                        }
                        val nextForceLoad = if (nextMakeRoom == null && conflict.canForce && !force) {
                            ForceLoadDialogState(
                                computerId = computerId,
                                modelId = modelId,
                                modelName = modelName.ifBlank { modelId },
                                shortfallBytes = conflict.shortfallBytes,
                                pool = conflict.pool,
                            )
                        } else {
                            null
                        }
                        st.copy(
                            localModels = dto.localModels,
                            modelBusyActions = st.modelBusyActions - modelId,
                            makeRoomDialog = nextMakeRoom,
                            forceLoadDialog = nextForceLoad,
                        )
                    }
                    if (conflict.loadedModelIds.isEmpty() && !conflict.canForce && conflict.message.isNotBlank()) {
                        onToast(conflict.message)
                    }
                    return@dispatchModelCommand
                }

                _state.update { st ->
                    st.copy(
                        localModels = dto.localModels,
                        modelBusyActions = st.modelBusyActions - modelId,
                    )
                }
                onToast(acceptedToast(modelName.ifBlank { modelId }))
            },
        )
    }

    fun recheckLocalModels(computerId: String, doneToast: String = "") {
        val cid = _state.value.modelTargetId?.takeIf { it == computerId } ?: return
        if (!gateway.isActive || _state.value.localModels == null || _state.value.recheckBusy) return
        _state.update { it.copy(recheckBusy = true) }
        val payload = buildJsonObject { put("computer_id", cid) }
        dispatchModelCommand(
            computerId = cid,
            type = "ops.models.recheck",
            payload = payload,
            onResult = { resp ->
                val dto = if (resp.ok && resp.data != null) decodeOrNull<OpsLocalModelsRecheckDto>(resp.data) else null
                if (resp.ok && (dto?.computerId != cid || dto.localModels?.computer?.computerId != cid)) {
                    _state.update { it.modelsUnavailable() }
                    return@dispatchModelCommand
                }
                _state.update { st ->
                    st.copy(
                        recheckBusy = false,
                        localModels = dto?.localModels ?: st.localModels,
                    )
                }
                if (resp.ok) {
                    if (doneToast.isNotBlank()) onToast(doneToast)
                } else {
                    resp.message?.let(onToast)
                }
            },
        )
    }

    // --- Model Source & BYOK ---

    fun switchModelSource(
        computerId: String,
        mode: String,
        runtime: String? = null,
        byok: ByokInputDto? = null,
        closeByokOnSuccess: Boolean = false,
        successToast: String = "",
    ) {
        val cid = _state.value.modelTargetId?.takeIf { it == computerId } ?: return
        if (!gateway.isActive) return
        _state.update {
            it.copy(
                modelSourceBusy = true,
                modelSourceError = null,
                byokBusy = if (closeByokOnSuccess) true else it.byokBusy,
                byokError = if (closeByokOnSuccess) null else it.byokError,
                savedSubscriptionRuntime = if (mode == "subscription" && (runtime == "claude" || runtime == "codex")) {
                    runtime
                } else {
                    it.savedSubscriptionRuntime
                },
            )
        }
        val payload = buildJsonObject {
            put("computer_id", cid)
            put("mode", mode)
            runtime?.takeIf { it.isNotBlank() }?.let { put("runtime", it) }
            byok?.let { put("byok", CoreBridgeJson.encodeToJsonElement(it)) }
        }
        dispatchModelCommand(
            computerId = cid,
            type = "ops.modelSource.switch",
            payload = payload,
            onResult = { resp ->
                if (!resp.ok || resp.data == null) {
                    val msg = resp.message ?: "Failed to switch model source"
                    _state.update {
                        it.copy(
                            modelSourceBusy = false,
                            modelSourceError = msg,
                            byokBusy = false,
                            byokError = if (closeByokOnSuccess) msg else it.byokError,
                        )
                    }
                    return@dispatchModelCommand
                }
                val dto = decodeOrNull<OpsModelSourceDto>(resp.data)
                if (dto?.computerId != cid || dto.modelSource.computerId != cid) {
                    _state.update { it.modelsUnavailable() }
                    return@dispatchModelCommand
                }
                _state.update { st ->
                    st.copy(
                        modelSourceBusy = false,
                        modelSourceError = null,
                        modelSource = dto.modelSource,
                        byokBusy = false,
                        byokError = null,
                        byokSheetOpen = if (closeByokOnSuccess) false else st.byokSheetOpen,
                        byokBrowserSheetOpen = if (closeByokOnSuccess) false else st.byokBrowserSheetOpen,
                    )
                }
                if (successToast.isNotBlank()) onToast(successToast)
            },
        )
    }

    fun openByokSheet(computerId: String = _state.value.selectedComputerId) {
        if (computerId != _state.value.modelTargetId) return
        _state.update {
            it.copy(
                byokSheetOpen = true,
                byokBusy = false,
                byokTestResult = null,
                byokError = null,
                byokBrowserSheetOpen = false,
            )
        }
    }

    fun dismissByokSheet() {
        _state.update {
            it.copy(
                byokSheetOpen = false,
                byokBusy = false,
                byokTestResult = null,
                byokError = null,
                byokBrowserSheetOpen = false,
            )
        }
    }

    fun dismissByokBrowserSheet() {
        _state.update { it.copy(byokBrowserSheetOpen = false) }
    }

    fun testByokConnection(computerId: String, draft: ByokFormDraft) {
        val cid = _state.value.modelTargetId?.takeIf { it == computerId } ?: return
        if (!gateway.isActive || !draft.canTestOrApply) return
        _state.update { it.copy(byokBusy = true, byokError = null, byokTestResult = null) }
        val payload = buildJsonObject {
            put("computer_id", cid)
            put("byok", CoreBridgeJson.encodeToJsonElement(draft.toByokInput()))
        }
        dispatchModelCommand(
            computerId = cid,
            type = "ops.modelSource.test",
            payload = payload,
            onResult = { resp ->
                if (!resp.ok || resp.data == null) {
                    _state.update {
                        it.copy(
                            byokBusy = false,
                            byokError = resp.message ?: "Connection test failed",
                            byokTestResult = null,
                        )
                    }
                    return@dispatchModelCommand
                }
                val dto = decodeOrNull<OpsByokTestDto>(resp.data)
                if (dto?.computerId != cid) {
                    _state.update { it.modelsUnavailable() }
                    return@dispatchModelCommand
                }
                _state.update {
                    it.copy(
                        byokBusy = false,
                        byokTestResult = dto.result,
                        byokDetectedBackend = dto.result.detectedBackend ?: it.byokDetectedBackend,
                        byokError = null,
                    )
                }
            },
        )
    }

    fun fetchByokProviderModels(computerId: String, draft: ByokFormDraft) {
        val cid = _state.value.modelTargetId?.takeIf { it == computerId } ?: return
        if (!gateway.isActive || !draft.canBrowseModels) return
        _state.update { it.copy(byokBusy = true, byokError = null) }
        val payload = buildJsonObject {
            put("computer_id", cid)
            put("byok", CoreBridgeJson.encodeToJsonElement(draft.toByokInput()))
        }
        dispatchModelCommand(
            computerId = cid,
            type = "ops.modelSource.byokModels",
            payload = payload,
            onResult = { resp ->
                if (!resp.ok || resp.data == null) {
                    _state.update {
                        it.copy(
                            byokBusy = false,
                            byokError = resp.message ?: "Failed to load provider models",
                        )
                    }
                    return@dispatchModelCommand
                }
                val dto = decodeOrNull<OpsByokModelsDto>(resp.data)
                if (dto?.computerId != cid) {
                    _state.update { it.modelsUnavailable() }
                    return@dispatchModelCommand
                }
                _state.update {
                    it.copy(
                        byokBusy = false,
                        byokProviderModels = dto.models,
                        byokProviderModelsUrl = dto.url,
                        byokDetectedBackend = dto.detectedBackend ?: it.byokDetectedBackend,
                        byokBrowserSheetOpen = true,
                        byokError = null,
                    )
                }
            },
        )
    }

    // --- Local Model Health Checkup ---

    fun openLocalHealthSheet(computerId: String = _state.value.selectedComputerId) =
        openLocalHealthSheetImpl(computerId)

    fun dismissLocalHealthSheet() = dismissLocalHealthSheetImpl()

    fun refreshLocalHealth(computerId: String = _state.value.selectedComputerId) =
        refreshLocalHealthImpl(computerId)

    fun runLocalHealthCheckup(computerId: String, force: Boolean = false, doneToast: String = "") =
        runLocalHealthCheckupImpl(computerId, force, doneToast)

    fun applyLocalHealthTuning(
        computerId: String,
        reportId: String,
        findingIds: List<String>,
        expectedDaemonConfigGen: Long? = null,
        idempotencyKey: String = UUID.randomUUID().toString(),
        appliedToast: String = "",
    ) = applyLocalHealthTuningImpl(
        computerId = computerId,
        reportId = reportId,
        findingIds = findingIds,
        expectedDaemonConfigGen = expectedDaemonConfigGen,
        idempotencyKey = idempotencyKey,
        appliedToast = appliedToast,
    )

    fun rollbackLocalHealthTuning(
        computerId: String,
        snapshotId: String,
        force: Boolean = false,
        skipDriftedKeys: Boolean = false,
        reason: String? = null,
        idempotencyKey: String = UUID.randomUUID().toString(),
        rolledBackToast: String = "",
    ) = rollbackLocalHealthTuningImpl(
        computerId = computerId,
        snapshotId = snapshotId,
        force = force,
        skipDriftedKeys = skipDriftedKeys,
        reason = reason,
        idempotencyKey = idempotencyKey,
        rolledBackToast = rolledBackToast,
    )

    fun dismissLocalHealthRollbackDriftDialog() {
        _state.update { it.copy(localHealthRollbackDriftDialog = null) }
    }

    fun clearLocalHealthFeedback() {
        _state.update { it.copy(localHealthError = null, localHealthApplyConflict = null) }
    }

    fun dismissLocalHealthFinding(
        computerId: String,
        reportId: String,
        action: String,
        findingId: String? = null,
        ruleId: String? = null,
        dedupFingerprint: String? = null,
        snoozeDays: Int? = null,
        doneToast: String = "",
    ) = dismissLocalHealthFindingImpl(
        computerId = computerId,
        reportId = reportId,
        action = action,
        findingId = findingId,
        ruleId = ruleId,
        dedupFingerprint = dedupFingerprint,
        snoozeDays = snoozeDays,
        doneToast = doneToast,
    )

    internal inline fun <reified T> decodePayload(element: JsonElement): T? =
        runCatching { CoreBridgeJson.decodeFromJsonElement<T>(element) }.getOrNull()

    private inline fun <reified T> decodeOrNull(element: JsonElement): T? =
        decodePayload(element)
}
