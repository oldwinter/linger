import Foundation
import LingerCoreBridge
import LingerDomain

// MARK: - Testable Async Gateway Seam (1:1 with Android OpsCoreGateway)

public protocol OpsCoreGateway: Sendable {
    var isActive: Bool { get }
    func dispatch(type: String, payload: JSONValue?) async -> ActionResponseDTO
    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO
}

public extension OpsCoreGateway {
    // Legacy gateways cannot enforce a workspace ownership stamp. Never silently strip one.
    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        guard workspace.isCurrent, workspace.scope == nil else {
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        return await dispatch(type: type, payload: payload)
    }
}

public struct CoreBridgeOpsGateway: OpsCoreGateway {
    private let bridge: any CoreBridgeClient

    public init(bridge: any CoreBridgeClient) {
        self.bridge = bridge
    }

    public var isActive: Bool { true }

    public func dispatch(type: String, payload: JSONValue?) async -> ActionResponseDTO {
        await bridge.dispatch(type: type, payload: payload)
    }

    public func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await bridge.dispatch(type: type, payload: payload, workspace: workspace)
    }
}

public struct InactiveOpsCoreGateway: OpsCoreGateway {
    public init() {}
    public var isActive: Bool { false }
    public func dispatch(type: String, payload: JSONValue?) async -> ActionResponseDTO {
        ActionResponseDTO(ok: false, code: "NATIVE_UNAVAILABLE", message: "Offline preview mode")
    }
}

// MARK: - Modal Dialog States

public struct MakeRoomDialogState: Equatable, Identifiable, Sendable {
    public var id: String { "\(computerId):\(modelId)" }
    public let computerId: String
    public let modelId: String
    public let modelName: String
    public let unloadIds: [String]
    public let unloadNames: [String]
    public let shortfallBytes: Int64

    public init(
        computerId: String,
        modelId: String,
        modelName: String,
        unloadIds: [String],
        unloadNames: [String],
        shortfallBytes: Int64 = 0
    ) {
        self.computerId = computerId
        self.modelId = modelId
        self.modelName = modelName
        self.unloadIds = unloadIds
        self.unloadNames = unloadNames
        self.shortfallBytes = shortfallBytes
    }
}

public struct ForceLoadDialogState: Equatable, Identifiable, Sendable {
    public var id: String { "\(computerId):\(modelId)" }
    public let computerId: String
    public let modelId: String
    public let modelName: String
    public let shortfallBytes: Int64
    public let pool: String

    public init(
        computerId: String,
        modelId: String,
        modelName: String,
        shortfallBytes: Int64 = 0,
        pool: String = ""
    ) {
        self.computerId = computerId
        self.modelId = modelId
        self.modelName = modelName
        self.shortfallBytes = shortfallBytes
        self.pool = pool
    }
}

public struct RemoveModelDialogState: Equatable, Identifiable, Sendable {
    public var id: String { "\(computerId):\(modelId)" }
    public let computerId: String
    public let modelId: String
    public let modelName: String

    public init(computerId: String, modelId: String, modelName: String) {
        self.computerId = computerId
        self.modelId = modelId
        self.modelName = modelName
    }
}

// MARK: - Ops UI State (1:1 with Android OpsUiState)

public struct OpsUiState: Equatable, Sendable {
    // Agents & Skills
    public var agents: [OpsAgentDTO] = []
    public var agentAvailability: [String: AgentAvailabilitySnapshotDTO] = [:]
    public var skillManifests: [SkillManifestDTO] = []
    public var actorAvatars: [String: ResolvedAvatarDTO] = [:]
    public var agentsLoading: Bool = false
    public var agentsLoaded: Bool = false
    public var agentsError: String? = nil
    public var selectedAgent: OpsAgentDTO? = nil
    public var selectedAgentBindings: [AgentSkillBindingDTO]? = nil
    public var bindingsLoading: Bool = false
    public var togglingSkillIds: Set<String> = []
    public var agentBusy: Bool = false
    public var agentSheetError: String? = nil
    public var createAgentOpen: Bool = false
    public var deleteAgentConfirmOpen: Bool = false
    public var avatarPickerAgent: OpsAgentDTO? = nil

    // Compute & Local Computers
    public var computers: [LocalComputerDTO] = []
    public var selectedComputerId: String = ""
    public var modelGeneration: Int64 = 0
    public var localModels: LocalModelsViewDTO? = nil
    public var modelSource: ModelSourceViewDTO? = nil
    public var systemTelemetry: SystemTelemetryViewDTO? = nil
    public var localHealthOverview: LocalHealthOverviewDTO? = nil
    public var usageSummary: TenantUsageSummaryDTO? = nil
    public var companionStatus: CompanionStatusDTO? = nil
    public var companionHealth: CompanionHealthDTO? = nil
    public var rttMs: Int = 0
    public var computeLoading: Bool = false
    public var computeLoaded: Bool = false
    public var computeError: String? = nil
    public var scanBusyComputerId: String? = nil
    public var scanResultComputerId: String? = nil
    public var scanResultCount: Int? = nil
    public var removeComputerTarget: LocalComputerDTO? = nil
    public var removeComputerBusy: Bool = false

    // Permissions & App Grants Sheet
    public var permissionsComputerId: String? = nil
    public var permissionsLoading: Bool = false
    public var permissionsStatus: ComputerPermissionStatusDTO? = nil
    public var permissionsBusyKey: String? = nil
    public var appGrants: [LocalComputerAppGrantDTO] = []
    public var revokingGrantId: String? = nil
    public var permissionsError: String? = nil

    // Chrome Browser Link Sheet
    public var browserComputerId: String? = nil
    public var browserLoading: Bool = false
    public var browserStatus: BrowserConnectionStatusDTO? = nil
    public var browserBusy: Bool = false
    public var browserError: String? = nil
    public var browserNotice: String? = nil

    // Local Models Actions & Dialogs
    public var recheckBusy: Bool = false
    public var modelBusyActions: [String: String] = [:]
    public var makeRoomDialog: MakeRoomDialogState? = nil
    public var forceLoadDialog: ForceLoadDialogState? = nil
    public var removeModelDialog: RemoveModelDialogState? = nil

    // Model Source & BYOK Sheet
    public var modelSourceBusy: Bool = false
    public var modelSourceError: String? = nil
    public var savedSubscriptionRuntime: String? = nil
    public var byokSheetOpen: Bool = false
    public var byokBusy: Bool = false
    public var byokTestResult: ByokTestResultDTO? = nil
    public var byokError: String? = nil
    public var byokProviderModels: [ByokModelDTO] = []
    public var byokProviderModelsUrl: String = ""
    public var byokDetectedBackend: String? = nil
    public var byokBrowserSheetOpen: Bool = false

    // Local Model Health Checkup & Rollback
    public var localHealthSheetOpen: Bool = false
    public var localHealthLoading: Bool = false
    public var localHealthRunBusy: Bool = false
    public var localHealthApplyBusy: Bool = false
    public var localHealthApplyStage: LocalHealthApplyStage = .idle
    public var localHealthRollbackBusy: Bool = false
    public var localHealthDismissBusy: Bool = false
    public var localHealthError: String? = nil
    public var localHealthApplyConflict: LocalHealthConflictDTO? = nil
    public var localHealthRollbackDriftDialog: LocalHealthRollbackDriftDialogState? = nil

    public init() {}

    public var activeComputerId: String {
        let trimmed = selectedComputerId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        return computers.first?.computerId ?? localModels?.computer.computerId ?? ""
    }

    /// Strict anti-stale-target guard (1:1 with Android `OpsUiState.modelTargetId` & `OpsComputeTargetTest`):
    /// Only confirmed, matching snapshots can supply a target for model, source, or local-health mutations.
    public var modelTargetId: String? {
        let id = selectedComputerId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty,
              computeLoaded,
              !computeLoading,
              computeError == nil,
              localModels != nil || modelSource != nil || systemTelemetry != nil
        else { return nil }

        if let lm = localModels, lm.computer.computerId != id { return nil }
        if let ms = modelSource, ms.computerId != id { return nil }
        if let st = systemTelemetry, st.computerId != id { return nil }
        if let lh = localHealthOverview, !lh.computerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, lh.computerId != id {
            return nil
        }
        return id
    }

    public var activeComputer: LocalComputerDTO? {
        let cid = activeComputerId
        return computers.first { $0.computerId == cid }
    }

    mutating func clearModels(id: String) {
        selectedComputerId = id
        modelGeneration &+= 1
        localModels = nil
        modelSource = nil
        systemTelemetry = nil
        localHealthOverview = nil
        localHealthSheetOpen = false
        localHealthLoading = false
        localHealthRunBusy = false
        localHealthApplyBusy = false
        localHealthApplyStage = .idle
        localHealthRollbackBusy = false
        localHealthDismissBusy = false
        localHealthError = nil
        localHealthApplyConflict = nil
        localHealthRollbackDriftDialog = nil
        recheckBusy = false
        modelBusyActions = [:]
        makeRoomDialog = nil
        forceLoadDialog = nil
        removeModelDialog = nil
        modelSourceBusy = false
        modelSourceError = nil
        savedSubscriptionRuntime = nil
        byokSheetOpen = false
        byokBusy = false
        byokTestResult = nil
        byokError = nil
        byokProviderModels = []
        byokProviderModelsUrl = ""
        byokDetectedBackend = nil
        byokBrowserSheetOpen = false
    }

    mutating func markModelsUnavailable(message: String? = nil) {
        clearModels(id: selectedComputerId)
        computeLoading = false
        computeLoaded = true
        let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines)
        computeError = (trimmed?.isEmpty == false) ? trimmed : "Model data unavailable"
    }
}

// MARK: - OpsController (Agents, Compute, Telemetry, Local Health Checkup)

@MainActor
@Observable
public final class OpsController {
    public private(set) var state: OpsUiState = OpsUiState()
    public var localHealthReloadSettleDelayMs: UInt64 = 1_500

    private let gateway: any OpsCoreGateway
    private let workspaceProvider: (@MainActor () -> WorkspaceLease?)?
    private let generationProvider: (@MainActor () -> UInt64)?
    private let canUseWorkspaceNetwork: (@MainActor () -> Bool)?
    private let onWorkspaceChanged: (@MainActor (WorkspaceLease) -> Void)?
    private let onToast: @MainActor (String, Bool) -> Void
    private var sessionGeneration: UInt64 = 0
    private var agentsRequest: UInt64 = 0
    private var computeRequest: Int64 = 0
    private var reloadSettleTask: Task<Void, Never>?

    public init(
        gateway: any OpsCoreGateway,
        workspaceProvider: (@MainActor () -> WorkspaceLease?)? = nil,
        generationProvider: (@MainActor () -> UInt64)? = nil,
        canUseWorkspaceNetwork: (@MainActor () -> Bool)? = nil,
        onWorkspaceChanged: (@MainActor (WorkspaceLease) -> Void)? = nil,
        onToast: @escaping @MainActor (String, Bool) -> Void = { _, _ in }
    ) {
        self.gateway = gateway
        self.workspaceProvider = workspaceProvider
        self.generationProvider = generationProvider
        self.canUseWorkspaceNetwork = canUseWorkspaceNetwork
        self.onWorkspaceChanged = onWorkspaceChanged
        self.onToast = onToast
    }

    public func resetAll() {
        sessionGeneration &+= 1
        agentsRequest &+= 1
        computeRequest &+= 1
        reloadSettleTask?.cancel()
        reloadSettleTask = nil
        state = OpsUiState()
    }

    private func resolveWorkspaceLease(_ explicit: WorkspaceLease?) -> (allowed: Bool, lease: WorkspaceLease?) {
        if let explicit {
            guard explicit.isCurrent, workspaceProvider == nil || explicit === workspaceProvider?() else {
                return (false, nil)
            }
            if explicit.scope != nil, !(canUseWorkspaceNetwork?() ?? true) {
                return (false, nil)
            }
            return (true, explicit)
        }
        if let workspaceProvider {
            guard let active = workspaceProvider(), active.isCurrent else {
                return (false, nil)
            }
            if active.scope != nil, !(canUseWorkspaceNetwork?() ?? true) {
                return (false, nil)
            }
            return (true, active)
        }
        return (true, nil)
    }

    private func isBoundWorkspaceCurrent(_ boundWorkspace: WorkspaceLease?, expectedGeneration: UInt64?) -> Bool {
        if let expectedGeneration, generationProvider?() != expectedGeneration {
            return false
        }
        guard let boundWorkspace else { return true }
        return boundWorkspace.isCurrent && (workspaceProvider == nil || boundWorkspace === workspaceProvider?())
    }

    public func onDirty(dirty: [String], activeTab: LiveTabKey, workspace: WorkspaceLease? = nil) async {
        guard gateway.isActive else { return }
        if activeTab == .agents && dirty.contains("library") {
            await refreshAgents(silent: true, workspace: workspace)
        }
        if activeTab == .compute && dirty.contains("live") {
            let cid = state.selectedComputerId.trimmingCharacters(in: .whitespacesAndNewlines)
            await refreshCompute(computerId: cid.isEmpty ? nil : cid, silent: true, workspace: workspace)
        }
    }

    // MARK: - Agents & Skills

    public func refreshAgents(silent: Bool = false, workspace: WorkspaceLease? = nil) async {
        guard gateway.isActive else {
            state.agentsLoaded = true
            state.agentsLoading = false
            return
        }
        let resolved = resolveWorkspaceLease(workspace)
        guard resolved.allowed else { return }
        let boundWorkspace = resolved.lease
        let sessionGen = sessionGeneration
        let storeGen = generationProvider?()

        if !silent {
            state.agentsLoading = true
            state.agentsError = nil
        }
        agentsRequest &+= 1
        let request = agentsRequest
        let resp: ActionResponseDTO
        if let boundWorkspace {
            resp = await gateway.dispatch(type: "ops.agents.list", payload: nil, workspace: boundWorkspace)
        } else {
            resp = await gateway.dispatch(type: "ops.agents.list", payload: nil)
        }
        if let boundWorkspace, resp.code == "WORKSPACE_CHANGED" {
            if sessionGen == sessionGeneration && request == agentsRequest {
                state.agentsLoading = false
            }
            onWorkspaceChanged?(boundWorkspace)
            boundWorkspace.invalidate()
            return
        }
        guard sessionGen == sessionGeneration,
              request == agentsRequest,
              isBoundWorkspaceCurrent(boundWorkspace, expectedGeneration: storeGen)
        else {
            if sessionGen == sessionGeneration && request == agentsRequest {
                state.agentsLoading = false
            }
            return
        }
        guard resp.ok, let data = resp.data else {
            state.agentsLoading = false
            state.agentsLoaded = true
            state.agentsError = resp.message ?? state.agentsError
            return
        }
        guard let dto = try? data.decode(OpsAgentsListDTO.self) else {
            state.agentsLoading = false
            state.agentsLoaded = true
            return
        }
        let refreshedSelected: OpsAgentDTO? = state.selectedAgent.map { cur in
            dto.agents.first { $0.id == cur.id } ?? cur
        }
        state.agents = dto.agents
        state.agentAvailability = dto.agentAvailability
        state.skillManifests = dto.skillManifests
        state.actorAvatars = dto.actorAvatars
        state.agentsLoading = false
        state.agentsLoaded = true
        let err = dto.errors.agents.trimmingCharacters(in: .whitespacesAndNewlines)
        state.agentsError = err.isEmpty ? nil : err
        state.selectedAgent = refreshedSelected
    }

    public func openAgentDetail(_ agent: OpsAgentDTO) async {
        state.selectedAgent = agent
        state.selectedAgentBindings = nil
        state.bindingsLoading = gateway.isActive
        state.togglingSkillIds = []
        state.agentSheetError = nil
        state.deleteAgentConfirmOpen = false

        guard gateway.isActive else { return }
        let targetId = agent.id
        let resp = await gateway.dispatch(
            type: "ops.agents.skills.list",
            payload: .object(["agent_id": .string(targetId)])
        )
        guard state.selectedAgent?.id == targetId else { return }
        if resp.ok, let dto = try? resp.data?.decode(OpsAgentSkillBindingsDTO.self) {
            state.selectedAgentBindings = dto.bindings
        } else if resp.ok {
            state.selectedAgentBindings = []
        }
        state.bindingsLoading = false
    }

    public func dismissAgentDetail() {
        state.selectedAgent = nil
        state.selectedAgentBindings = nil
        state.bindingsLoading = false
        state.togglingSkillIds = []
        state.agentSheetError = nil
        state.deleteAgentConfirmOpen = false
    }

    public func openCreateAgent() {
        state.createAgentOpen = true
        state.agentSheetError = nil
    }

    public func dismissCreateAgent() {
        state.createAgentOpen = false
        state.agentSheetError = nil
    }

    public func setDeleteAgentConfirmOpen(_ open: Bool) {
        state.deleteAgentConfirmOpen = open
    }

    public func openAvatarPicker(for agent: OpsAgentDTO) {
        state.avatarPickerAgent = agent
        state.agentSheetError = nil
    }

    public func dismissAvatarPicker() {
        state.avatarPickerAgent = nil
    }

    public func createAgent(
        draft: AgentDraft,
        successToast: (String) -> String = { $0 }
    ) async {
        guard gateway.isActive, draft.canCreate else { return }
        state.agentBusy = true
        state.agentSheetError = nil

        var obj: [String: JSONValue] = [
            "name": .string(draft.name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "description": .string(draft.description.trimmingCharacters(in: .whitespacesAndNewlines)),
            "instructions": .string(draft.instructions.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        let trimmedModel = draft.model.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedModel.isEmpty {
            obj["model"] = .string(trimmedModel)
        }

        let resp = await gateway.dispatch(type: "ops.agents.create", payload: .object(obj))
        guard resp.ok, let data = resp.data else {
            let msg = resp.message ?? "Failed to create agent"
            state.agentBusy = false
            state.agentSheetError = msg
            onToast(msg, true)
            return
        }
        let dto = try? data.decode(OpsAgentMutationDTO.self)
        if let created = dto?.agent, !created.id.isEmpty {
            state.agents.removeAll { $0.id == created.id }
            state.agents.append(created)
            for (k, v) in dto?.actorAvatars ?? [:] {
                state.actorAvatars[k] = v
            }
            onToast(successToast(created.displayName), false)
        }
        state.agentBusy = false
        state.createAgentOpen = false
        state.agentSheetError = nil
        await refreshAgents(silent: true)
    }

    public func updateAgent(
        _ agent: OpsAgentDTO,
        name: String,
        description: String,
        model: String,
        instructions: String,
        successToast: (String) -> String = { $0 }
    ) async {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard gateway.isActive, !cleanName.isEmpty else { return }
        state.agentBusy = true
        state.agentSheetError = nil

        var obj: [String: JSONValue] = [
            "agent_id": .string(agent.id),
            "expected_configuration_revision": .integer(agent.configurationRevision),
            "name": .string(cleanName),
            "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
            "instructions": .string(instructions),
        ]
        let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedModel.isEmpty {
            obj["model"] = .string(trimmedModel)
        }

        let resp = await gateway.dispatch(type: "ops.agents.update", payload: .object(obj))
        guard resp.ok, let data = resp.data else {
            let msg = resp.message ?? "Failed to update agent"
            state.agentBusy = false
            state.agentSheetError = msg
            onToast(msg, true)
            return
        }
        let dto = try? data.decode(OpsAgentMutationDTO.self)
        if let updated = dto?.agent, !updated.id.isEmpty {
            state.agents = state.agents.map { $0.id == updated.id ? updated : $0 }
            state.selectedAgent = updated
            for (k, v) in dto?.actorAvatars ?? [:] {
                state.actorAvatars[k] = v
            }
            onToast(successToast(updated.displayName), false)
        } else {
            onToast(successToast(cleanName), false)
        }
        state.agentBusy = false
        state.agentSheetError = nil
        await refreshAgents(silent: true)
    }

    public func updateAgentAvatar(
        _ agent: OpsAgentDTO,
        avatarKey: String,
        avatarImage: String?,
        successToast: (String) -> String = { $0 }
    ) async {
        let cleanKey = avatarKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard gateway.isActive, !cleanKey.isEmpty else { return }
        state.agentBusy = true
        state.agentSheetError = nil

        var obj: [String: JSONValue] = [
            "agent_id": .string(agent.id),
            "avatar_key": .string(cleanKey),
        ]
        if let avatarImage {
            obj["avatar_image"] = .string(avatarImage)
        }

        let resp = await gateway.dispatch(type: "ops.agents.updateAvatar", payload: .object(obj))
        guard resp.ok, let data = resp.data else {
            let msg = resp.message ?? "Failed to update avatar"
            state.agentBusy = false
            state.agentSheetError = msg
            onToast(msg, true)
            return
        }
        let dto = try? data.decode(OpsAgentMutationDTO.self)
        if let updated = dto?.agent, !updated.id.isEmpty {
            state.agents = state.agents.map { $0.id == updated.id ? updated : $0 }
            if state.selectedAgent?.id == updated.id {
                state.selectedAgent = updated
            }
            for (k, v) in dto?.actorAvatars ?? [:] {
                state.actorAvatars[k] = v
            }
            onToast(successToast(updated.displayName), false)
        } else {
            onToast(successToast(agent.displayName), false)
        }
        state.agentBusy = false
        state.avatarPickerAgent = nil
        state.agentSheetError = nil
        await refreshAgents(silent: true)
    }

    public func deleteSelectedAgent(successToast: (String) -> String = { $0 }) async {
        guard let target = state.selectedAgent, gateway.isActive else { return }
        state.agentBusy = true
        state.agentSheetError = nil
        state.deleteAgentConfirmOpen = false

        let resp = await gateway.dispatch(
            type: "ops.agents.delete",
            payload: .object(["agent_id": .string(target.id)])
        )
        guard resp.ok else {
            let msg = resp.message ?? "Failed to delete agent"
            state.agentBusy = false
            state.agentSheetError = msg
            onToast(msg, true)
            return
        }
        state.agents.removeAll { $0.id == target.id }
        state.selectedAgent = nil
        state.selectedAgentBindings = nil
        state.agentBusy = false
        state.agentSheetError = nil
        onToast(successToast(target.displayName), false)
        await refreshAgents(silent: true)
    }

    public func toggleAgentSkill(
        agent: OpsAgentDTO,
        skill: SkillManifestDTO,
        enable: Bool
    ) async {
        guard gateway.isActive else { return }
        let bindingVer = OpsAgentSkillsHelper.bindingVersionFor(
            skillId: skill.skillId,
            fetchedBindings: state.selectedAgentBindings
        )
        state.togglingSkillIds.insert(skill.skillId)
        state.agentSheetError = nil

        let mv = skill.manifestVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        let resp = await gateway.dispatch(
            type: "ops.agents.skills.set",
            payload: .object([
                "agent_id": .string(agent.id),
                "skill_id": .string(skill.skillId),
                "enabled": .bool(enable),
                "manifest_version": .string(mv.isEmpty ? "1.0.0" : mv),
                "expected_binding_version": .integer(bindingVer),
            ])
        )
        state.togglingSkillIds.remove(skill.skillId)
        guard resp.ok, let data = resp.data else {
            let msg = resp.message ?? "Failed to update skill binding"
            state.agentSheetError = msg
            onToast(msg, true)
            return
        }
        let dto = try? data.decode(OpsAgentSkillSetDTO.self)
        if let updatedAgent = dto?.agent, !updatedAgent.id.isEmpty {
            state.agents = state.agents.map { $0.id == updatedAgent.id ? updatedAgent : $0 }
            if state.selectedAgent?.id == agent.id {
                state.selectedAgent = updatedAgent
            }
        }
        if state.selectedAgent?.id == agent.id, let bindings = dto?.bindings {
            state.selectedAgentBindings = bindings
        }
        await refreshAgents(silent: true)
    }

    // MARK: - Compute & Local Computers (Strict Stale-Target Guard)

    public func refreshCompute(computerId: String? = nil, silent: Bool = false, workspace: WorkspaceLease? = nil) async {
        let requested = (computerId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let target = requested.isEmpty ? state.selectedComputerId : requested

        guard gateway.isActive else {
            computeRequest &+= 1
            state.clearModels(id: target)
            state.computeLoaded = true
            state.computeLoading = false
            return
        }
        let resolved = resolveWorkspaceLease(workspace)
        guard resolved.allowed else { return }
        let boundWorkspace = resolved.lease
        let sessionGen = sessionGeneration
        let storeGen = generationProvider?()
        computeRequest &+= 1
        let reqToken = computeRequest

        if !silent || target != state.selectedComputerId {
            state.clearModels(id: target)
            state.computeLoading = true
            state.computeError = nil
        }

        let payload: JSONValue? = target.isEmpty ? nil : .object(["computer_id": .string(target)])
        let resp: ActionResponseDTO
        if let boundWorkspace {
            resp = await gateway.dispatch(type: "ops.compute.refresh", payload: payload, workspace: boundWorkspace)
        } else {
            resp = await gateway.dispatch(type: "ops.compute.refresh", payload: payload)
        }

        if let boundWorkspace, resp.code == "WORKSPACE_CHANGED" {
            if sessionGen == sessionGeneration && reqToken == computeRequest {
                state.computeLoading = false
            }
            onWorkspaceChanged?(boundWorkspace)
            boundWorkspace.invalidate()
            return
        }

        guard sessionGen == sessionGeneration,
              reqToken == computeRequest,
              target == state.selectedComputerId,
              isBoundWorkspaceCurrent(boundWorkspace, expectedGeneration: storeGen)
        else {
            if sessionGen == sessionGeneration && reqToken == computeRequest {
                state.computeLoading = false
            }
            return
        }

        let dto: OpsComputeSnapshotDTO? = (resp.ok && resp.data != nil)
            ? (try? resp.data?.decode(OpsComputeSnapshotDTO.self))
            : nil
        guard let dto, (target.isEmpty || dto.selectedComputerId == target) else {
            state.markModelsUnavailable(message: resp.message)
            return
        }

        state.computers = dto.computers
        state.selectedComputerId = dto.selectedComputerId
        state.localModels = dto.localModels
        state.modelSource = dto.modelSource
        state.systemTelemetry = dto.systemTelemetry
        state.localHealthOverview = dto.localHealth
        state.usageSummary = dto.usageSummary
        state.companionStatus = dto.companionStatus
        state.companionHealth = dto.companionHealth
        state.rttMs = dto.rttMs
        state.computeLoading = false
        state.computeLoaded = true
        state.computeError = nil

        let error = [dto.errors.localModels, dto.errors.modelSource, dto.errors.computers]
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if error != nil || dto.offline || (!state.activeComputerId.isEmpty && state.modelTargetId == nil) {
            state.markModelsUnavailable(message: error)
        }
    }

    public func selectComputer(_ computerId: String) async {
        let clean = computerId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean != state.selectedComputerId else { return }
        await refreshCompute(computerId: clean)
    }

    public func scanComputerSkills(
        computerId: String,
        successToast: (Int) -> String = { "Skill scan complete (\($0))" }
    ) async {
        guard gateway.isActive, !computerId.isEmpty else { return }
        state.scanBusyComputerId = computerId
        let resp = await gateway.dispatch(
            type: "ops.computer.skills.scan",
            payload: .object(["computer_id": .string(computerId)])
        )
        state.scanBusyComputerId = nil
        guard resp.ok else {
            onToast(resp.message ?? "Skill scan failed", true)
            return
        }
        let dto = try? resp.data?.decode(OpsSkillScanDTO.self)
        let scanned = dto?.scanned ?? 0
        state.scanResultComputerId = computerId
        state.scanResultCount = scanned
        onToast(successToast(scanned), false)
        await refreshAgents(silent: true)
    }

    public func requestRemoveComputer(_ computer: LocalComputerDTO) {
        state.removeComputerTarget = computer
    }

    public func dismissRemoveComputer() {
        state.removeComputerTarget = nil
    }

    public func confirmRemoveComputer(successToast: (String) -> String = { $0 }) async {
        guard let target = state.removeComputerTarget, gateway.isActive else { return }
        state.removeComputerBusy = true
        let resp = await gateway.dispatch(
            type: "ops.computer.remove",
            payload: .object(["computer_id": .string(target.computerId)])
        )
        state.removeComputerBusy = false
        guard resp.ok else {
            state.removeComputerTarget = nil
            if let msg = resp.message { onToast(msg, true) }
            return
        }
        let remaining = state.computers.filter { $0.computerId != target.computerId }
        let nextSelected = (state.selectedComputerId == target.computerId)
            ? (remaining.first?.computerId ?? "")
            : state.selectedComputerId
        if nextSelected != state.selectedComputerId {
            state.clearModels(id: nextSelected)
        }
        state.computers = remaining
        state.removeComputerTarget = nil
        onToast(successToast(target.displayName), false)
        await refreshCompute(silent: true)
    }

    // MARK: - Permissions & App Grants Sheet

    public func openPermissionsSheet(computerId: String) async {
        let cid = computerId.isEmpty ? state.activeComputerId : computerId
        guard !cid.isEmpty else { return }
        if cid != state.selectedComputerId {
            await selectComputer(cid)
        }
        state.permissionsComputerId = cid
        state.permissionsLoading = gateway.isActive
        state.permissionsStatus = nil
        state.appGrants = []
        state.permissionsError = nil
        state.permissionsBusyKey = nil
        state.revokingGrantId = nil
        guard gateway.isActive else { return }

        let permResp = await gateway.dispatch(
            type: "ops.computer.permissions.get",
            payload: .object(["computer_id": .string(cid)])
        )
        let grantsResp = await gateway.dispatch(
            type: "ops.computer.grants.list",
            payload: .object(["computer_id": .string(cid)])
        )
        guard state.permissionsComputerId == cid else { return }
        let permDto = (permResp.ok && permResp.data != nil) ? (try? permResp.data?.decode(OpsPermissionsDTO.self)) : nil
        let grantsDto = (grantsResp.ok && grantsResp.data != nil) ? (try? grantsResp.data?.decode(OpsAppGrantsDTO.self)) : nil
        state.permissionsLoading = false
        state.permissionsStatus = permDto?.status
        state.appGrants = grantsDto?.grants ?? []
        state.permissionsError = permResp.ok ? nil : permResp.message
    }

    public func dismissPermissionsSheet() {
        state.permissionsComputerId = nil
        state.permissionsLoading = false
        state.permissionsBusyKey = nil
        state.revokingGrantId = nil
        state.permissionsError = nil
    }

    public func actOnPermission(computerId: String, subject: String, permissionId: String, action: String) async {
        guard gateway.isActive else { return }
        state.permissionsBusyKey = "\(subject):\(permissionId)"
        state.permissionsError = nil
        let resp = await gateway.dispatch(
            type: "ops.computer.permissions.act",
            payload: .object([
                "computer_id": .string(computerId),
                "subject": .string(subject),
                "permission": .string(permissionId),
                "action": .string(action),
            ])
        )
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsPermissionsDTO.self)) : nil
        state.permissionsBusyKey = nil
        if let status = dto?.status {
            state.permissionsStatus = status
        }
        state.permissionsError = resp.ok ? nil : resp.message
    }

    public func revokeAppGrant(computerId: String, grantId: String, successToast: String = "") async {
        guard gateway.isActive, state.revokingGrantId == nil else { return }
        state.revokingGrantId = grantId
        state.permissionsError = nil
        let resp = await gateway.dispatch(
            type: "ops.computer.grants.revoke",
            payload: .object([
                "computer_id": .string(computerId),
                "grant_id": .string(grantId),
            ])
        )
        state.revokingGrantId = nil
        guard resp.ok else {
            state.permissionsError = resp.message
            if let msg = resp.message { onToast(msg, true) }
            return
        }
        let dto = try? resp.data?.decode(OpsAppGrantsDTO.self)
        state.appGrants = dto?.grants ?? state.appGrants.filter { $0.id != grantId }
        if !successToast.isEmpty { onToast(successToast, false) }
    }

    // MARK: - Chrome Browser Link Sheet

    public func openBrowserSheet(computerId: String) async {
        let cid = computerId.isEmpty ? state.activeComputerId : computerId
        guard !cid.isEmpty else { return }
        if cid != state.selectedComputerId {
            await selectComputer(cid)
        }
        state.browserComputerId = cid
        state.browserLoading = gateway.isActive
        state.browserStatus = nil
        state.browserBusy = false
        state.browserError = nil
        state.browserNotice = nil
        await refreshBrowserStatus(computerId: cid)
    }

    public func dismissBrowserSheet() {
        state.browserComputerId = nil
        state.browserLoading = false
        state.browserBusy = false
        state.browserError = nil
        state.browserNotice = nil
    }

    public func refreshBrowserStatus(computerId: String? = nil) async {
        let cid = (computerId?.isEmpty == false ? computerId : state.browserComputerId) ?? ""
        guard !cid.isEmpty, gateway.isActive else { return }
        state.browserLoading = true
        state.browserError = nil
        let resp = await gateway.dispatch(
            type: "ops.computer.browser.get",
            payload: .object(["computer_id": .string(cid)])
        )
        guard state.browserComputerId == cid else { return }
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsBrowserDTO.self)) : nil
        state.browserLoading = false
        if let status = dto?.status {
            state.browserStatus = status
        }
        state.browserError = resp.ok ? nil : resp.message
    }

    public func startBrowserPairing(computerId: String, profile: String, startedNotice: String = "") async {
        guard gateway.isActive else { return }
        state.browserBusy = true
        state.browserError = nil
        state.browserNotice = nil
        var obj: [String: JSONValue] = ["computer_id": .string(computerId)]
        let trimmedProfile = profile.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedProfile.isEmpty { obj["profile"] = .string(trimmedProfile) }
        let resp = await gateway.dispatch(type: "ops.computer.browser.startPairing", payload: .object(obj))
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsBrowserDTO.self)) : nil
        state.browserBusy = false
        if let status = dto?.status { state.browserStatus = status }
        state.browserError = resp.ok ? nil : resp.message
        state.browserNotice = (resp.ok && !startedNotice.isEmpty) ? startedNotice : nil
    }

    public func cancelBrowserPairing(computerId: String) async {
        guard gateway.isActive else { return }
        state.browserBusy = true
        state.browserError = nil
        state.browserNotice = nil
        let resp = await gateway.dispatch(
            type: "ops.computer.browser.cancelPairing",
            payload: .object(["computer_id": .string(computerId)])
        )
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsBrowserDTO.self)) : nil
        state.browserBusy = false
        if let status = dto?.status { state.browserStatus = status }
        state.browserError = resp.ok ? nil : resp.message
    }

    public func connectBrowserWithToken(
        computerId: String,
        extensionToken: String,
        profile: String,
        connectedNotice: String = ""
    ) async {
        let cleanTok = extensionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard gateway.isActive, !cleanTok.isEmpty else { return }
        state.browserBusy = true
        state.browserError = nil
        state.browserNotice = nil
        var obj: [String: JSONValue] = [
            "computer_id": .string(computerId),
            "extension_token": .string(cleanTok),
        ]
        let trimmedProfile = profile.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedProfile.isEmpty { obj["profile"] = .string(trimmedProfile) }
        let resp = await gateway.dispatch(type: "ops.computer.browser.connect", payload: .object(obj))
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsBrowserDTO.self)) : nil
        state.browserBusy = false
        if let status = dto?.status { state.browserStatus = status }
        state.browserError = resp.ok ? nil : resp.message
        state.browserNotice = (resp.ok && !connectedNotice.isEmpty) ? connectedNotice : nil
    }

    public func disconnectBrowser(computerId: String) async {
        guard gateway.isActive else { return }
        state.browserBusy = true
        state.browserError = nil
        state.browserNotice = nil
        let resp = await gateway.dispatch(
            type: "ops.computer.browser.disconnect",
            payload: .object(["computer_id": .string(computerId)])
        )
        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsBrowserDTO.self)) : nil
        state.browserBusy = false
        if let status = dto?.status { state.browserStatus = status }
        state.browserError = resp.ok ? nil : resp.message
    }

    public func clearBrowserBanners() {
        state.browserError = nil
        state.browserNotice = nil
    }

    // MARK: - Guarded Model Command Dispatcher

    private func dispatchModelCommand(
        computerId: String,
        type: String,
        payload: JSONValue
    ) async -> ActionResponseDTO? {
        let generation = state.modelGeneration
        func isCurrent() -> Bool {
            state.modelGeneration == generation && state.modelTargetId == computerId
        }
        guard isCurrent() else { return nil }
        let resp = await gateway.dispatch(type: type, payload: payload)
        guard isCurrent() else { return nil }
        return resp
    }

    // MARK: - Local Models Actions & Dialogs

    public func openMakeRoomDialog(_ dialog: MakeRoomDialogState) {
        guard dialog.computerId == state.modelTargetId else { return }
        state.makeRoomDialog = dialog
    }

    public func dismissMakeRoomDialog() {
        state.makeRoomDialog = nil
    }

    public func openForceLoadDialog(_ dialog: ForceLoadDialogState) {
        guard dialog.computerId == state.modelTargetId else { return }
        state.forceLoadDialog = dialog
    }

    public func dismissForceLoadDialog() {
        state.forceLoadDialog = nil
    }

    public func openRemoveModelDialog(_ dialog: RemoveModelDialogState) {
        guard dialog.computerId == state.modelTargetId else { return }
        state.removeModelDialog = dialog
    }

    public func dismissRemoveModelDialog() {
        state.removeModelDialog = nil
    }

    public func actOnLocalModel(
        computerId: String,
        modelId: String,
        modelName: String,
        action: String,
        unloadFirst: [String] = [],
        force: Bool = false,
        acceptedToast: (String) -> String = { $0 }
    ) async {
        guard gateway.isActive,
              computerId == state.modelTargetId,
              !modelId.isEmpty,
              state.localModels?.models.contains(where: { $0.model.id == modelId }) == true,
              state.modelBusyActions[modelId] == nil
        else { return }

        let busyKey: String = {
            if action == "load" && force { return "force_load" }
            if action == "load" && !unloadFirst.isEmpty { return "make_room_load" }
            return action
        }()
        state.modelBusyActions[modelId] = busyKey
        state.makeRoomDialog = nil
        state.forceLoadDialog = nil
        state.removeModelDialog = nil

        var obj: [String: JSONValue] = [
            "computer_id": .string(computerId),
            "model_id": .string(modelId),
            "action": .string(action),
        ]
        if !unloadFirst.isEmpty {
            obj["unload_first"] = .array(unloadFirst.map { .string($0) })
        }
        if force {
            obj["force"] = .bool(true)
        }

        guard let resp = await dispatchModelCommand(computerId: computerId, type: "ops.models.act", payload: .object(obj)) else {
            return
        }
        guard resp.ok, let data = resp.data else {
            state.modelBusyActions.removeValue(forKey: modelId)
            if let msg = resp.message { onToast(msg, true) }
            return
        }
        guard let dto = try? data.decode(OpsLocalModelActionResultDTO.self),
              dto.computerId == computerId,
              dto.localModels?.computer.computerId == computerId
        else {
            state.markModelsUnavailable()
            return
        }

        if !dto.accepted, let conflict = dto.conflict {
            let nextMakeRoom: MakeRoomDialogState? = (!conflict.loadedModelIds.isEmpty && unloadFirst.isEmpty && !force)
                ? MakeRoomDialogState(
                    computerId: computerId,
                    modelId: modelId,
                    modelName: modelName.isEmpty ? modelId : modelName,
                    unloadIds: conflict.loadedModelIds,
                    unloadNames: conflict.loadedModelNames.isEmpty ? conflict.loadedModelIds : conflict.loadedModelNames,
                    shortfallBytes: conflict.shortfallBytes
                )
                : nil
            let nextForceLoad: ForceLoadDialogState? = (nextMakeRoom == nil && conflict.canForce && !force)
                ? ForceLoadDialogState(
                    computerId: computerId,
                    modelId: modelId,
                    modelName: modelName.isEmpty ? modelId : modelName,
                    shortfallBytes: conflict.shortfallBytes,
                    pool: conflict.pool
                )
                : nil

            state.localModels = dto.localModels
            state.modelBusyActions.removeValue(forKey: modelId)
            state.makeRoomDialog = nextMakeRoom
            state.forceLoadDialog = nextForceLoad
            if conflict.loadedModelIds.isEmpty && !conflict.canForce && !conflict.message.isEmpty {
                onToast(conflict.message, true)
            }
            return
        }

        state.localModels = dto.localModels
        state.modelBusyActions.removeValue(forKey: modelId)
        onToast(acceptedToast(modelName.isEmpty ? modelId : modelName), false)
    }

    public func recheckLocalModels(computerId: String, doneToast: String = "") async {
        guard let cid = state.modelTargetId, cid == computerId,
              gateway.isActive, state.localModels != nil, !state.recheckBusy
        else { return }
        state.recheckBusy = true
        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.models.recheck",
            payload: .object(["computer_id": .string(cid)])
        ) else { return }

        let dto = (resp.ok && resp.data != nil) ? (try? resp.data?.decode(OpsLocalModelsRecheckDTO.self)) : nil
        if resp.ok && (dto?.computerId != cid || dto?.localModels?.computer.computerId != cid) {
            state.markModelsUnavailable()
            return
        }
        state.recheckBusy = false
        if let models = dto?.localModels {
            state.localModels = models
        }
        if resp.ok {
            if !doneToast.isEmpty { onToast(doneToast, false) }
        } else if let msg = resp.message {
            onToast(msg, true)
        }
    }

    // MARK: - Model Source & BYOK

    public func switchModelSource(
        computerId: String,
        mode: String,
        runtime: String? = nil,
        byok: ByokInputDTO? = nil,
        closeByokOnSuccess: Bool = false,
        successToast: String = ""
    ) async {
        guard let cid = state.modelTargetId, cid == computerId, gateway.isActive else { return }
        state.modelSourceBusy = true
        state.modelSourceError = nil
        if closeByokOnSuccess {
            state.byokBusy = true
            state.byokError = nil
        }
        if mode == "subscription", (runtime == "claude" || runtime == "codex") {
            state.savedSubscriptionRuntime = runtime
        }

        var obj: [String: JSONValue] = [
            "computer_id": .string(cid),
            "mode": .string(mode),
        ]
        if let runtime, !runtime.isEmpty {
            obj["runtime"] = .string(runtime)
        }
        if let byok, let encoded = try? JSONValue.fromEncodable(byok) {
            obj["byok"] = encoded
        }

        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.modelSource.switch",
            payload: .object(obj)
        ) else { return }

        guard resp.ok, let data = resp.data else {
            let msg = resp.message ?? "Failed to switch model source"
            state.modelSourceBusy = false
            state.modelSourceError = msg
            state.byokBusy = false
            if closeByokOnSuccess { state.byokError = msg }
            return
        }
        guard let dto = try? data.decode(OpsModelSourceDTO.self),
              dto.computerId == cid,
              dto.modelSource.computerId == cid
        else {
            state.markModelsUnavailable()
            return
        }
        state.modelSourceBusy = false
        state.modelSourceError = nil
        state.modelSource = dto.modelSource
        state.byokBusy = false
        state.byokError = nil
        if closeByokOnSuccess {
            state.byokSheetOpen = false
            state.byokBrowserSheetOpen = false
        }
        if !successToast.isEmpty { onToast(successToast, false) }
    }

    public func openByokSheet(computerId: String? = nil) {
        let cid = computerId ?? state.selectedComputerId
        guard cid == state.modelTargetId else { return }
        state.byokSheetOpen = true
        state.byokBusy = false
        state.byokTestResult = nil
        state.byokError = nil
        state.byokBrowserSheetOpen = false
    }

    public func dismissByokSheet() {
        state.byokSheetOpen = false
        state.byokBusy = false
        state.byokTestResult = nil
        state.byokError = nil
        state.byokBrowserSheetOpen = false
    }

    public func dismissByokBrowserSheet() {
        state.byokBrowserSheetOpen = false
    }

    public func testByokConnection(computerId: String, draft: ByokFormDraft) async {
        guard let cid = state.modelTargetId, cid == computerId, gateway.isActive, draft.canTestOrApply else { return }
        state.byokBusy = true
        state.byokError = nil
        state.byokTestResult = nil
        guard let encodedByok = try? JSONValue.fromEncodable(draft.toByokInput()) else {
            state.byokBusy = false
            return
        }
        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.modelSource.test",
            payload: .object(["computer_id": .string(cid), "byok": encodedByok])
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.byokBusy = false
            state.byokError = resp.message ?? "Connection test failed"
            state.byokTestResult = nil
            return
        }
        guard let dto = try? data.decode(OpsByokTestDTO.self), dto.computerId == cid else {
            state.markModelsUnavailable()
            return
        }
        state.byokBusy = false
        state.byokTestResult = dto.result
        state.byokDetectedBackend = dto.result.detectedBackend ?? state.byokDetectedBackend
        state.byokError = nil
    }

    public func fetchByokProviderModels(computerId: String, draft: ByokFormDraft) async {
        guard let cid = state.modelTargetId, cid == computerId, gateway.isActive, draft.canBrowseModels else { return }
        state.byokBusy = true
        state.byokError = nil
        guard let encodedByok = try? JSONValue.fromEncodable(draft.toByokInput()) else {
            state.byokBusy = false
            return
        }
        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.modelSource.byokModels",
            payload: .object(["computer_id": .string(cid), "byok": encodedByok])
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.byokBusy = false
            state.byokError = resp.message ?? "Failed to load provider models"
            return
        }
        guard let dto = try? data.decode(OpsByokModelsDTO.self), dto.computerId == cid else {
            state.markModelsUnavailable()
            return
        }
        state.byokBusy = false
        state.byokProviderModels = dto.models
        state.byokProviderModelsUrl = dto.url
        state.byokDetectedBackend = dto.detectedBackend ?? state.byokDetectedBackend
        state.byokBrowserSheetOpen = true
        state.byokError = nil
    }

    // MARK: - Local Model Health Checkup (1:1 with Android OpsControllerLocalHealth.kt)

    public func openLocalHealthSheet(computerId: String? = nil) async {
        let cid = computerId ?? state.selectedComputerId
        guard cid == state.modelTargetId else { return }
        state.localHealthSheetOpen = true
        state.localHealthError = nil
        state.localHealthApplyConflict = nil
        state.localHealthApplyStage = .idle
        await refreshLocalHealth(computerId: cid)
    }

    public func dismissLocalHealthSheet() {
        state.localHealthSheetOpen = false
        state.localHealthError = nil
        state.localHealthApplyConflict = nil
        state.localHealthRollbackDriftDialog = nil
        state.localHealthApplyStage = .idle
    }

    public func refreshLocalHealth(computerId: String? = nil, settleReloadStage: Bool = false) async {
        let target = computerId ?? state.selectedComputerId
        guard let cid = state.modelTargetId, cid == target else { return }
        guard gateway.isActive else {
            if settleReloadStage && state.localHealthApplyStage == .reloading {
                state.localHealthApplyStage = .done
            }
            return
        }
        state.localHealthLoading = true
        state.localHealthError = nil

        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.localHealth.overview",
            payload: .object(["computer_id": .string(cid)])
        ) else { return }

        func settled(_ current: LocalHealthApplyStage) -> LocalHealthApplyStage {
            current == .reloading ? .done : current
        }

        guard resp.ok, let data = resp.data else {
            state.localHealthLoading = false
            state.localHealthApplyStage = settled(state.localHealthApplyStage)
            state.localHealthError = resp.message
            return
        }
        guard let dto = try? data.decode(OpsLocalHealthOverviewDTO.self),
              (dto.computerId.isEmpty || dto.computerId == cid)
        else {
            state.localHealthLoading = false
            state.localHealthApplyStage = settled(state.localHealthApplyStage)
            return
        }
        state.localHealthLoading = false
        state.localHealthApplyStage = settled(state.localHealthApplyStage)
        state.localHealthOverview = dto.supported
            ? dto.overview
            : (dto.overview ?? LocalHealthOverviewDTO(supported: false, computerId: cid))
        state.localHealthError = nil
    }

    public func runLocalHealthCheckup(
        computerId: String,
        force: Bool = false,
        doneToast: String = ""
    ) async {
        guard let cid = state.modelTargetId, cid == computerId,
              gateway.isActive, !state.localHealthRunBusy
        else { return }

        state.localHealthRunBusy = true
        state.localHealthError = nil
        state.localHealthApplyConflict = nil

        var obj: [String: JSONValue] = ["computer_id": .string(cid)]
        if force { obj["force"] = .bool(true) }

        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.localHealth.run",
            payload: .object(obj)
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.localHealthRunBusy = false
            state.localHealthError = resp.message
            if let msg = resp.message, !msg.isEmpty { onToast(msg, true) }
            return
        }
        let dto = try? data.decode(OpsLocalHealthRunDTO.self)
        state.localHealthRunBusy = false
        if let overview = dto?.overview {
            state.localHealthOverview = overview
        }
        state.localHealthError = nil
        if dto?.supported == true, !doneToast.isEmpty {
            onToast(doneToast, false)
        }
    }

    public func applyLocalHealthTuning(
        computerId: String,
        reportId: String,
        findingIds: [String],
        expectedDaemonConfigGen: Int64? = nil,
        idempotencyKey: String = UUID().uuidString,
        appliedToast: String = ""
    ) async {
        guard let cid = state.modelTargetId, cid == computerId else { return }
        let cleanReport = reportId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        var seen = Set<String>()
        let cleanIds = findingIds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        guard gateway.isActive, !cleanReport.isEmpty, !cleanIds.isEmpty, !cleanKey.isEmpty, !state.localHealthApplyBusy else {
            return
        }

        state.localHealthApplyBusy = true
        state.localHealthApplyStage = .snapshot
        state.localHealthError = nil
        state.localHealthApplyConflict = nil

        var obj: [String: JSONValue] = [
            "computer_id": .string(cid),
            "report_id": .string(cleanReport),
            "finding_ids": .array(cleanIds.map { .string($0) }),
            "idempotency_key": .string(cleanKey),
        ]
        if let gen = expectedDaemonConfigGen {
            obj["expected_daemon_config_gen"] = .integer(gen)
        }

        state.localHealthApplyStage = .writing
        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.localHealth.apply",
            payload: .object(obj)
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.localHealthApplyBusy = false
            state.localHealthApplyStage = .idle
            state.localHealthError = resp.message
            if let msg = resp.message, !msg.isEmpty { onToast(msg, true) }
            return
        }
        guard let dto = try? data.decode(OpsLocalHealthApplyDTO.self) else {
            state.localHealthApplyBusy = false
            state.localHealthApplyStage = .idle
            return
        }
        if !dto.accepted, let conflict = dto.conflict {
            state.localHealthApplyBusy = false
            state.localHealthApplyStage = .idle
            if let overview = dto.overview { state.localHealthOverview = overview }
            state.localHealthApplyConflict = conflict
            state.localHealthError = nil
            return
        }

        let reloadRequired = dto.accepted && (dto.result?.reloadRequired == true)
        state.localHealthApplyBusy = false
        state.localHealthApplyStage = reloadRequired ? .reloading : .done
        if let overview = dto.overview { state.localHealthOverview = overview }
        state.localHealthApplyConflict = nil
        state.localHealthError = nil

        if dto.accepted, !appliedToast.isEmpty {
            onToast(appliedToast, false)
        }

        if reloadRequired {
            reloadSettleTask?.cancel()
            let waitMs = min(8_000, localHealthReloadSettleDelayMs)
            reloadSettleTask = Task { [weak self] in
                if waitMs > 0 {
                    try? await Task.sleep(nanoseconds: waitMs * 1_000_000)
                }
                guard !Task.isCancelled, let self else { return }
                if self.state.modelTargetId == cid && self.state.localHealthApplyStage == .reloading {
                    await self.refreshLocalHealth(computerId: cid, settleReloadStage: true)
                }
            }
        }
    }

    public func rollbackLocalHealthTuning(
        computerId: String,
        snapshotId: String,
        force: Bool = false,
        skipDriftedKeys: Bool = false,
        reason: String? = nil,
        idempotencyKey: String = UUID().uuidString,
        rolledBackToast: String = ""
    ) async {
        guard let cid = state.modelTargetId, cid == computerId else { return }
        let cleanSnap = snapshotId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard gateway.isActive, !cleanSnap.isEmpty, !cleanKey.isEmpty, !state.localHealthRollbackBusy else {
            return
        }

        state.localHealthRollbackBusy = true
        state.localHealthError = nil
        state.localHealthRollbackDriftDialog = nil

        var obj: [String: JSONValue] = [
            "computer_id": .string(cid),
            "snapshot_id": .string(cleanSnap),
            "idempotency_key": .string(cleanKey),
        ]
        if force { obj["force"] = .bool(true) }
        if skipDriftedKeys { obj["skip_drifted_keys"] = .bool(true) }
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            obj["reason"] = .string(reason)
        }

        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.localHealth.rollback",
            payload: .object(obj)
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.localHealthRollbackBusy = false
            state.localHealthError = resp.message
            if let msg = resp.message, !msg.isEmpty { onToast(msg, true) }
            return
        }
        guard let dto = try? data.decode(OpsLocalHealthRollbackDTO.self) else {
            state.localHealthRollbackBusy = false
            return
        }
        if !dto.accepted, let conflict = dto.conflict {
            let driftDialog: LocalHealthRollbackDriftDialogState? =
                conflict.code.lowercased() == LocalHealthConflictCode.manualDriftDetected.lowercased()
                ? LocalHealthRollbackDriftDialogState(
                    computerId: cid,
                    snapshotId: cleanSnap,
                    driftedKeys: conflict.driftedKeys,
                    message: conflict.message
                )
                : nil
            state.localHealthRollbackBusy = false
            if let overview = dto.overview { state.localHealthOverview = overview }
            state.localHealthRollbackDriftDialog = driftDialog
            state.localHealthError = (driftDialog == nil) ? (conflict.message.isEmpty ? conflict.code : conflict.message) : nil
            return
        }

        state.localHealthRollbackBusy = false
        if let overview = dto.overview { state.localHealthOverview = overview }
        state.localHealthRollbackDriftDialog = nil
        state.localHealthError = nil
        if dto.accepted, !rolledBackToast.isEmpty {
            onToast(rolledBackToast, false)
        }
    }

    public func dismissLocalHealthRollbackDriftDialog() {
        state.localHealthRollbackDriftDialog = nil
    }

    public func clearLocalHealthFeedback() {
        state.localHealthError = nil
        state.localHealthApplyConflict = nil
    }

    public func dismissLocalHealthFinding(
        computerId: String,
        reportId: String,
        action: String,
        findingId: String? = nil,
        ruleId: String? = nil,
        dedupFingerprint: String? = nil,
        snoozeDays: Int? = nil,
        doneToast: String = ""
    ) async {
        guard let cid = state.modelTargetId, cid == computerId else { return }
        let cleanReport = reportId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
        guard gateway.isActive, !cleanReport.isEmpty, !cleanAction.isEmpty, !state.localHealthDismissBusy else {
            return
        }
        state.localHealthDismissBusy = true
        state.localHealthError = nil

        var obj: [String: JSONValue] = [
            "computer_id": .string(cid),
            "report_id": .string(cleanReport),
            "action": .string(cleanAction),
        ]
        if let fid = findingId?.trimmingCharacters(in: .whitespacesAndNewlines), !fid.isEmpty {
            obj["finding_id"] = .string(fid)
        }
        if let rid = ruleId?.trimmingCharacters(in: .whitespacesAndNewlines), !rid.isEmpty {
            obj["rule_id"] = .string(rid)
        }
        if let fp = dedupFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines), !fp.isEmpty {
            obj["dedup_fingerprint"] = .string(fp)
        }
        if let days = snoozeDays, days > 0 {
            obj["snooze_days"] = .integer(Int64(days))
        }

        guard let resp = await dispatchModelCommand(
            computerId: cid,
            type: "ops.localHealth.dismiss",
            payload: .object(obj)
        ) else { return }

        guard resp.ok, let data = resp.data else {
            state.localHealthDismissBusy = false
            state.localHealthError = resp.message
            if let msg = resp.message, !msg.isEmpty { onToast(msg, true) }
            return
        }
        let dto = try? data.decode(OpsLocalHealthDismissDTO.self)
        state.localHealthDismissBusy = false
        if let overview = dto?.overview { state.localHealthOverview = overview }
        state.localHealthError = nil
        if dto?.ok == true, !doneToast.isEmpty {
            onToast(doneToast, false)
        }
    }
}

private extension JSONValue {
    static func fromEncodable<T: Encodable>(_ value: T) throws -> JSONValue {
        let data = try CoreBridgeCodec.encoder.encode(value)
        return try CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)
    }
}
