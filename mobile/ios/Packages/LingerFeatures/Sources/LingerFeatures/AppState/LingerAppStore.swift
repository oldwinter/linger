import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerEdgeBridge
import LingerPocketHandoff
import Network
import SwiftUI

public struct NativeExtensionsStatus: Equatable, Sendable {
    public let pocketHandoffAttributesType: String
    public let edgeThermalState: String
    public let edgeMemoryBudgetMB: Int

    public init(
        pocketHandoffAttributesType: String = PocketHandoffAttributesPayload.attributesTypeName,
        edgeThermalState: String = "nominal",
        edgeMemoryBudgetMB: Int = 1024
    ) {
        self.pocketHandoffAttributesType = pocketHandoffAttributesType
        self.edgeThermalState = edgeThermalState
        self.edgeMemoryBudgetMB = edgeMemoryBudgetMB
    }
}

/// Root observable store driving LingerX iOS over the shared Go `LingerCore.xcframework`.
/// Owns pairing, multi-host lifecycle, account isolation, Simple/Expert mode, deep-link security,
/// and biometric App Lock coordination.
@MainActor
@Observable
public final class LingerAppStore {
    // Navigation & UI state
    public var route: AppScreenRoute
    public var connectReturnRoute: AppScreenRoute?
    public var activeTab: RootTab {
        didSet {
            if case .main = route {
                route = .main(activeTab)
            }
        }
    }
    public var moreSubPage: MoreSubPage = .home
    public var showHostSwitcher: Bool = false
    public var showModePicker: Bool = false
    public var activeConnectSheet: ConnectActiveSheet?
    public var diagnosticsReportText: String?

    // Preferences & Interface Mode
    public var themePreference: AppThemePreference
    public var languagePreference: AppLanguagePreference
    public let modeStore: InterfaceModeStore
    public private(set) var modeSession: ModeSession

    // Core snapshots
    public var core: CoreScopeDTO = CoreScopeDTO() {
        didSet {
            if !core.sameWorkspace(as: oldValue) {
                if core.workspaceVerified != nil || oldValue.workspaceVerified != nil || core.biometricLocked {
                    retireWorkspaceContent()
                } else {
                    invalidateWorkspace()
                    if !oldValue.biometricLocked, !core.biometricLocked, !lockController.isLocked {
                        workspaceLease = core.makeWorkspace()
                    }
                }
            }
        }
    }
    var workspaceEpoch: UInt64 = 0
    var workspaceLease: WorkspaceLease? = WorkspaceLease()
    let attachmentDownloads = AttachmentDownloads()
    var roomAttachmentOwners: [String: WorkspaceLease] = [:]
    var roomRefreshSequenceByRoom: [String: UInt64] = [:]
    var runPresentationSequenceByRunId: [String: UInt64] = [:]
    var liveScopeSequence: UInt64 = 0
    var liveRefreshSequence: UInt64 = 0
    public var hosts: [HostProfileDTO] = []
    public var coreDiscoveredHosts: [DiscoveredHostDTO] = []
    public var roomsScope: RoomsScopeDTO = RoomsScopeDTO()
    public var liveScope: LiveScopeDTO = LiveScopeDTO() {
        didSet {
            recordTerminalRuns(liveScope.activeRuns)
            if runStopRetryState.phase != .idle {
                reconcileRunStopRetryState(forRoomId: runStopRetryState.roomId)
            }
        }
    }
    public var libraryScope: LibraryScopeDTO = LibraryScopeDTO()
    public var settingsScope: SettingsScopeDTO = SettingsScopeDTO()
    public var diagnostics: CoreBridgeDiagnostics = CoreBridgeDiagnostics()
    public var extensionsStatus: NativeExtensionsStatus = NativeExtensionsStatus()

    // Pairing & diagnostics state
    public var pinProbe: PairProbeDTO?
    public var isPinProbeBusy: Bool = false
    public var awaitingRelayApproval: Bool = false
    public var hostProbes: [String: HostProbeDTO] = [:]
    public var isBusy: Bool = false
    public var isRefreshing: Bool = false
    public var bannerError: String?
    public var toastMessage: String?
    public var toastIsError: Bool = false
    public var toastActionLabel: String?
    public var toastAction: (() -> Void)?
    public var isStarting: Bool = false
    public var startupError: String?
    public var lastHealthCheckPassed: Bool?
    public var activeShowcaseSheet: Wave1ShowcaseSection

    // Wave 3 Rooms & Chat state
    public var homeTab: HomeTab = .feed
    public var chatNavigationPath: [HubDestination] = []
    var hubGeneration: UInt64 = 0
    private var hostSwitchSequence: UInt64 = 0
    private(set) var connectingHost = false
    var returnToBotTasks: String?

    // Local reads can outlive the network connection, never the reconciled account.
    var hubLoadGeneration: UInt64? {
        guard !connectingHost, !core.biometricLocked, !lockController.isLocked else { return nil }
        if core.demoMode { return hubGeneration }
        guard core.isConnected || core.phase == "reconnecting",
              let scope = helpersController.scopeKey, scope.boundaryKey == isolation.activeScope?.boundaryKey,
              let host = core.activeHost, scope.hostId == host.id,
              let account = scope.accountId, let tenant = scope.tenantId,
              host.accountId == nil || host.accountId == account,
              host.tenantId == nil || host.tenantId == tenant,
              scope.boundaryKey == core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive).boundaryKey
        else { return nil }
        return hubGeneration
    }
    var closedSessions: [String: Set<String>] = [:]
    var draftReplies: [String: MessageDTO] = [:]
    public var inlineQuotesByRoom: [String: [InlineQuoteProvenance]] = [:]
    public var retractedNoticesByRoom: [String: RetractedQuoteNoticeState] = [:]
    public var retractedMessageIdsByRoom: [String: Set<String>] = [:]
    public var targetComputers: [TargetComputerOptionDTO] = []
    public var targetComputersLoaded: Bool = false
    public var targetComputerByRoom: [String: String] = [:]
    public var targetComputerErrorByRoom: [String: String] = [:]
    public var targetComputerNoticeDismissedByRoom: Set<String> = []
    var newSessionActorID: String?
    public var roomDetailsById: [String: RoomDetailScopeDTO] = [:] {
        didSet {
            for detail in roomDetailsById.values {
                recordTerminalRuns(detail.runStatuses)
            }
        }
    }
    public var roomInspectById: [String: RoomInspectDTO] = [:]
    public var pinnedMessageIdsByRoom: [String: Set<String>] = [:]
    public var mutedRoomIds: Set<String> = []
    public var uploadsByRoom: [String: [ComposerUploadItem]] = [:]
    public var streamingMessageByRoom: [String: MessageDTO] = [:]
    public var focusCoordinator: MessageFocusCoordinator = MessageFocusCoordinator()
    public var draftRevision: UInt64 = 0
    public var isLoadingEarlierByRoom: [String: Bool] = [:]
    public var showRoomCreateSheet: Bool = false {
        didSet {
            if !showRoomCreateSheet {
                roomCreateSheetWorkspace = nil
            } else if roomCreateSheetWorkspace !== currentWorkspace {
                roomCreateSheetWorkspace = currentWorkspace
            }
        }
    }
    var roomCreateSheetWorkspace: WorkspaceLease?
    public var showRoomOrganizeSheet: Bool = false {
        didSet {
            if !showRoomOrganizeSheet {
                roomOrganizeSheetWorkspace = nil
            } else if roomOrganizeSheetWorkspace !== currentWorkspace {
                roomOrganizeSheetWorkspace = currentWorkspace
            }
        }
    }
    var roomOrganizeSheetWorkspace: WorkspaceLease?
    public var roomsInitialSearchQuery: String = ""
    public var roomsSearchOpen: Bool = false
    public var debugOpenLightboxOnLaunch: Bool = false
    public var debugActionsMessageId: String?
    public var debugRoutineMessageId: String?
    public var debugOpenInspectorOnLaunch: Bool = false
    public var debugScrollUpOnLaunch: Bool = false
    public var debugScrollUpTrigger: UInt64 = 0
    public var debugJumpToLatestTrigger: UInt64 = 0

    // Wave 4 Decision Cards, Outbound Draft Review & Receipts state
    public var outboundDeliveryTracker: OutboundDeliveryTracker = OutboundDeliveryTracker()
    public var mailCanvasDocumentId: String? {
        didSet {
            if mailCanvasDocumentId == nil {
                mailCanvasWorkspace = nil
            } else if mailCanvasWorkspace !== currentWorkspace {
                mailCanvasWorkspace = currentWorkspace
            }
        }
    }
    var mailCanvasWorkspace: WorkspaceLease?
    var mailCanvasRequestSequence: UInt64 = 0
    public var mailCanvasState: MailCanvasStateDTO?
    public var mailCanvasLoading: Bool = false
    public var mailCanvasBusy: Bool = false
    public var mailCanvasError: String?
    public var debugForceStackDecisionButtons: Bool = false
    public var debugExpandAnswerReceipts: Bool = false
    internal var demoResolvedDecisionCards: [String: DecisionCardDTO] = [:]

    // Wave 5 Live Ops, Run Watch, Agents & Compute state
    public var liveSubTab: LiveTabKey = .overview
    public var liveNavigationPath: [LiveNavDestination] = []
    public var liveFilterState: LiveOpsFilterState = LiveOpsFilterState()
    public var liveScrollAnchorId: String?
    public var liveLastReturnedItemId: String?
    public var liveRoundTripFocusCount: Int = 0
    public private(set) var opsController: OpsController
    public var runWatchEventsByRunId: [String: [ParsedPresentationEventDTO]] = [:]
    public var runWatchSyncingByRunId: [String: Bool] = [:]
    public var runWatchBusyByRunId: [String: Bool] = [:]
    public var runWatchErrorByRunId: [String: String] = [:]
    public var runStopRetryState: RunStopRetryState = RunStopRetryState()
    public private(set) var runStopVisitEpoch: UInt64 = 0
    var runStopAttemptCounter: UInt64 = 0
    var runStopTimeoutTask: Task<Void, Never>?
    static let maxSeenTerminalRuns = 256
    var seenTerminalRunOrdinalById: [String: Int64] = [:]
    var seenTerminalRunOrder: [String] = []

    internal func advanceRunStopVisitEpoch() {
        runStopVisitEpoch &+= 1
    }
    public var liveTerminalBusySessionIds: Set<String> = []
    public var liveSnoozeTargetDecision: PendingDecisionDTO? {
        didSet {
            if liveSnoozeTargetDecision == nil {
                liveSnoozeTargetWorkspace = nil
            } else if liveSnoozeTargetWorkspace !== currentWorkspace {
                liveSnoozeTargetWorkspace = currentWorkspace
            }
        }
    }
    var liveSnoozeTargetWorkspace: WorkspaceLease?
    public var liveStopRunTarget: RoomRunStatusDTO? {
        didSet {
            if liveStopRunTarget == nil {
                liveStopRunTargetWorkspace = nil
            } else if liveStopRunTargetWorkspace !== currentWorkspace {
                liveStopRunTargetWorkspace = currentWorkspace
            }
        }
    }
    var liveStopRunTargetWorkspace: WorkspaceLease?
    public var liveStopTaskTarget: TenantRunningTaskDTO? {
        didSet {
            if liveStopTaskTarget == nil {
                liveStopTaskTargetWorkspace = nil
            } else if liveStopTaskTargetWorkspace !== currentWorkspace {
                liveStopTaskTargetWorkspace = currentWorkspace
            }
        }
    }
    var liveStopTaskTargetWorkspace: WorkspaceLease?
    public var liveDestructiveTerminalTarget: (terminal: BlockedTerminalDTO, replyText: String)? {
        didSet {
            if liveDestructiveTerminalTarget == nil {
                liveDestructiveTerminalTargetWorkspace = nil
            } else if liveDestructiveTerminalTargetWorkspace !== currentWorkspace {
                liveDestructiveTerminalTargetWorkspace = currentWorkspace
            }
        }
    }
    var liveDestructiveTerminalTargetWorkspace: WorkspaceLease?
    public var debugScrollComputeToModelsOnLaunch: Bool = false
    public var debugScrollComputeToModelsTrigger: UInt64 = 0
    internal var demoStoppedRunIds: Set<String> = []
    internal var demoResumedRunsByOldId: [String: RoomRunStatusDTO] = [:]
    internal var demoCancelledTaskIds: Set<String> = []
    internal var demoSnoozedDecisionIds: Set<String> = []
    internal var demoUnsnoozedDecisionIds: Set<String> = []
    internal var demoResolvedTerminalSessionIds: Set<String> = []

    // Wave 6 Work (Issues, Automations & History, Pocket Notes) & Helpers state
    public private(set) var workController: WorkController
    public private(set) var helpersController: HelpersController
    public var workActiveSegment: WorkSegmentKey = .issues
    public var workNavigationPath: [WorkNavDestination] = []
    public var workReturnState: WorkReturnState?
    public var workScrollAnchorId: String?
    public var workLastReturnedItemId: String?
    public var workRoundTripFocusCount: Int = 0
    public var workPresentedIssueDetailId: String?
    public var workPresentedRoutineDetailId: String?
    public var workShowCreateIssueSheet: Bool = false
    public var workShowRoutineForm: Bool = false
    public var workRoutineFormDraft: RoutineFormDraft?
    public var workRoutineFormInitialDraft: RoutineFormDraft?
    public var workRoutineFormFromChat: Bool = false
    public var workShowProvisioningAlertSheet: Bool = false
    public var moreNavigationPath: [HelpersNavDestination] = []
    public var helpersShowCreateSheet: Bool = false {
        didSet {
            if !helpersShowCreateSheet {
                helpersCreateSheetWorkspace = nil
            } else if helpersCreateSheetWorkspace !== currentWorkspace {
                helpersCreateSheetWorkspace = currentWorkspace
            }
        }
    }
    var helpersCreateSheetWorkspace: WorkspaceLease?
    public var helpersSaveSnippetTarget: MessageDTO?

    // Wave 7 Library (Docs, Wiki, Memory), Global Search, Terminals & Workspace state
    public private(set) var docsController: DocsController
    public private(set) var wikiMemoryController: WikiMemoryController
    public private(set) var globalSearchController: GlobalSearchController
    public private(set) var terminalsController: TerminalsController
    public private(set) var workspaceController: WorkspaceController
    public var librarySubTab: LibraryTabKey = .docs
    public var libraryNavigationPath: [LibraryNavDestination] = []
    public var showGlobalSearchModal: Bool = false
    public var globalSearchInitialQuery: String = ""
    public var debugOpenCreateNoteOnLaunch: Bool = false
    public var debugOpenReaderEditOnLaunch: Bool = false

    // Wave 8 LiveKit Real-Time Voice, QuickTalk, Briefing, World Radio & Pinned Cards state
    public let audioFocusCoordinator: AudioFocusCoordinator
    public let voiceAudioSessionManager: any VoiceAudioSessionManaging
    public private(set) var voiceController: VoiceSessionController
    internal var activeVoiceWorkspaceLease: ActiveVoiceWorkspaceLease?
    public private(set) var companionSurfacesController: CompanionSurfacesController
    public private(set) var worldRadioController: WorldRadioController
    public private(set) var personalPulseController: PersonalPulseController
    public private(set) var voiceVocabularyController: VoiceVocabularyController
    public var pulseShowQuickIdeaSheet: Bool = false
    public var pulseQuickIdeaSheetWorkspace: WorkspaceLease?
    public var pulseShowPreferencesSheet: Bool = false
    public var pulsePreferencesSheetWorkspace: WorkspaceLease?
    public var commuteCreationTarget: (roomId: String, messageId: String)?
    public var debugOpenPinnedCardEditor: Bool = false

    // Wave 9 Deep Settings, Experimental Features (Labs), APNs, Widgets, Live Activity, EdgeBridge & Share state
    public private(set) var settingsDepthController: SettingsDepthController
    public private(set) var edgeStreamController: EdgeOfflineStreamController
    public let experimentalFeaturesStore: ExperimentalFeaturesStore
    public var experimentalFeaturesSession: ExperimentalFeaturesSession
    public let apnsManager: APNsNotificationManager
    public private(set) var liveActivityController: LiveActivityBridgeController
    public let edgeBridgeController: EdgeBridgeHostController
    public let widgetSnapshotStore: AppGroupWidgetSnapshotStore
    public let shareHandoffStore: ShareHandoffStore
    public var settingsSearchQuery: String = ""
    public var showLicensesSheet: Bool = false
    public var pendingSharePayload: ShareHandoffPayload?
    internal var networkPathMonitor: NWPathMonitor?

    // Security, Isolation & Discovery
    public let isolation: AccountIsolationCoordinator
    public let lockController: AppLockController
    public private(set) var deepLinkGate: DeepLinkSecurityGate = DeepLinkSecurityGate()
    public let bonjourBrowser: BonjourHostBrowser
    public var dismissedModeInvitation: Bool = false

    // Debug / QA playback flags
    public var autoplayDemo: Bool { launchConfig.autoplayDemo }
    public var autoplayWave2: Bool { launchConfig.autoplayWave2 }
    public var autoplayWave3: Bool { launchConfig.autoplayWave3 }
    public var autoplayWave4: Bool { launchConfig.autoplayWave4 }
    public var autoplayWave5: Bool { launchConfig.autoplayWave5 }
    public var autoplayWave6: Bool { launchConfig.autoplayWave6 }
    public var autoplayWave7: Bool { launchConfig.autoplayWave7 }
    public var autoplayWave8: Bool { launchConfig.autoplayWave8 }
    public var autoplayWave9: Bool { launchConfig.autoplayWave9 }

    internal let bridge: any CoreBridgeClient
    internal let launchConfig: LaunchConfiguration
    internal var coreDataDirPath: String = ""
    internal var coreCacheDirPath: String = ""
    internal var demoExtraRooms: [RoomListItemDTO] = []
    internal var demoWeeklyLoadedEarlier: Bool = false
    internal var demoLocalSentMessagesByRoom: [String: [MessageDTO]] = [:]
    internal var demoStreamTasksByRoom: [String: Task<Void, Never>] = [:]
    internal var lastResolvedSystemDark: Bool = false
    private var started = false
    var lastSnapshotRev: UInt64 = 0
    private var lastCoreTransientError: String?
    private var eventTask: Task<Void, Never>?
    internal var simulatedExtraHosts: [HostProfileDTO] = []
    internal var simulatedActiveHostOverride: HostProfileDTO? {
        didSet { helpersController.usePrimaryDemoFixtures = simulatedActiveHostOverride == nil }
    }
    internal var simulatedOfflineOverride: Bool = false
    private var simulatedRelayPendingCode: String?

    public init(
        bridge: any CoreBridgeClient = CoreBridgeRuntime(),
        launchConfig: LaunchConfiguration = .parse(),
        modeStorage: any KeyValueStorage = UserDefaultsKeyValueStorage(),
        hadPriorCoreDataDirectory: Bool? = nil,
        lockAuthenticator: any BiometricAuthenticating = LocalAuthenticationAuthenticator(),
        lockStorage: any KeyValueStorage = UserDefaultsKeyValueStorage(suiteName: "dev.oldwinter.lingerx.ios.applock_v1"),
        draftsSecretStore: any SecretStore = KeychainSecretStore(service: "dev.oldwinter.lingerx.ios.drafts"),
        bonjourBrowser: BonjourHostBrowser = BonjourHostBrowser(),
        apnsManager: APNsNotificationManager? = nil,
        lockMonotonicNow: @escaping () -> TimeInterval = AppLockController.monotonicNowSeconds
    ) {
        self.bridge = bridge
        self.launchConfig = launchConfig
        self.bonjourBrowser = bonjourBrowser

        let priorDirExists = hadPriorCoreDataDirectory ?? Self.defaultCoreDirectoryExists()
        let initializedModeStore = InterfaceModeStore(
            storage: modeStorage,
            hadPriorCoreDataDirectory: priorDirExists
        )
        self.modeStore = initializedModeStore

        self.activeTab = launchConfig.initialTab
        self.themePreference = launchConfig.initialTheme ?? .system
        self.languagePreference = launchConfig.initialLanguage ?? .system
        self.activeShowcaseSheet = launchConfig.showcase

        let initialRoute: AppScreenRoute
        switch launchConfig.wave2Destination {
        case .connect, .connectPin, .connectManual, .connectDirect, .connectRelayCode:
            initialRoute = .connect
        default:
            initialRoute = launchConfig.demoMode ? .main(launchConfig.initialTab) : .connect
        }
        self.route = initialRoute

        let initialCore = CoreScopeDTO(demoMode: launchConfig.demoMode)
        self.core = initialCore
        let session = initializedModeStore.bind(core: initialCore)
        if let forcedMode = launchConfig.initialMode {
            session.choose(forcedMode)
        }
        self.modeSession = session

        self.isolation = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: draftsSecretStore),
            reviewEdits: ReviewEditsStore()
        )
        self.lockController = AppLockController(
            authenticator: lockAuthenticator,
            storage: lockStorage,
            monotonicNow: lockMonotonicNow,
            initiallyEnabled: launchConfig.startBiometricLocked,
            initiallyLocked: launchConfig.startBiometricLocked
        )
        self.opsController = OpsController(gateway: CoreBridgeOpsGateway(bridge: bridge))
        self.workController = WorkController(
            bridge: bridge,
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system },
            onToast: { _, _ in },
            onRecordIsolation: { _, _, _, _, _, _ in }
        )
        self.helpersController = HelpersController(
            bridge: bridge,
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system },
            onToast: { _, _ in },
            onRefreshScopes: { _ in },
            onRecordIsolation: { _ in }
        )
        self.docsController = DocsController(
            bridge: bridge,
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system },
            onToast: { _, _ in },
            onRefreshScopes: { _ in }
        )
        self.wikiMemoryController = WikiMemoryController(
            bridge: bridge,
            languageProvider: { launchConfig.initialLanguage ?? .system },
            onToast: { _, _ in }
        )
        self.globalSearchController = GlobalSearchController(
            bridge: bridge,
            isolation: self.isolation,
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system }
        )
        self.terminalsController = TerminalsController(
            bridge: bridge,
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system },
            onToast: { _, _ in }
        )
        self.workspaceController = WorkspaceController(
            bridge: bridge,
            isOffline: { launchConfig.simulateOffline }
        )
        let focus = AudioFocusCoordinator()
        let audioMgr = SystemVoiceAudioSessionManager()
        let radioConfig = launchConfig.disablePublicRadioDirectory
            ? WorldRadioFeatureConfig(worldRadioFeatureEnabled: false)
            : WorldRadioFeatureConfig.fromBundle()
        self.audioFocusCoordinator = focus
        self.voiceAudioSessionManager = audioMgr
        self.voiceController = VoiceSessionController(audioSession: audioMgr, audioFocus: focus)
        self.companionSurfacesController = CompanionSurfacesController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: audioMgr,
            cacheDirProvider: { "" },
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system }
        )
        self.worldRadioController = WorldRadioController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: audioMgr,
            featureConfig: radioConfig,
            isDemoMode: { launchConfig.demoMode },
            languageProvider: { launchConfig.initialLanguage ?? .system }
        )
        self.personalPulseController = PersonalPulseController(
            bridge: bridge,
            workspaceProvider: { nil },
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system }
        )
        self.voiceVocabularyController = VoiceVocabularyController(
            bridge: bridge,
            workspaceProvider: { nil },
            isDemoMode: { launchConfig.demoMode },
            isOffline: { launchConfig.simulateOffline },
            languageProvider: { launchConfig.initialLanguage ?? .system }
        )
        let labsStore = ExperimentalFeaturesStore()
        self.experimentalFeaturesStore = labsStore
        self.experimentalFeaturesSession = labsStore.bind(core: initialCore)
        self.settingsDepthController = SettingsDepthController(
            bridge: bridge,
            toastHandler: { _ in }
        )
        self.edgeStreamController = EdgeOfflineStreamController(
            bridge: bridge,
            workspaceProvider: { nil },
            epochProvider: { 0 },
            isDemoMode: { launchConfig.demoMode }
        )
        self.apnsManager = apnsManager ?? APNsNotificationManager()
        self.edgeBridgeController = EdgeBridgeHostController()
        self.widgetSnapshotStore = AppGroupWidgetSnapshotStore()
        self.shareHandoffStore = ShareHandoffStore()
        self.liveActivityController = LiveActivityBridgeController(
            syncGrant: { _, _, _ in nil },
            clearGrant: { _, _ in nil }
        )
        self.simulatedOfflineOverride = launchConfig.simulateOffline
        self.opsController = OpsController(
            gateway: CoreBridgeOpsGateway(bridge: bridge),
            workspaceProvider: { [weak self] in self?.currentWorkspace },
            generationProvider: { [weak self] in self?.hubGeneration ?? 0 },
            canUseWorkspaceNetwork: { [weak self] in self?.canUseWorkspaceNetwork ?? false },
            onWorkspaceChanged: { [weak self] lease in
                self?.retireWorkspaceIfCurrent(lease)
            },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            }
        )
        self.workController = WorkController(
            bridge: bridge,
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            },
            onRecordIsolation: { [weak self] seg, filter, roomFilter, issueIds, routineIds, pocketDirty in
                self?.isolation.recordWorkState(
                    segment: seg,
                    issueFilter: filter,
                    routineRoomFilter: roomFilter,
                    cachedIssueIDs: issueIds,
                    cachedRoutineIDs: routineIds,
                    pocketDraftDirty: pocketDirty
                )
            }
        )
        self.helpersController = HelpersController(
            bridge: bridge,
            canLoadList: { [weak self] refresh in
                guard let self, self.hubLoadGeneration != nil else { return false }
                return !refresh || self.core.demoMode || (self.core.isConnected && self.effectiveOnline)
            },
            canUseWorkspaceNetwork: { [weak self] in self?.canUseWorkspaceNetwork ?? false },
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            },
            onRefreshScopes: { [weak self] scopes in
                await self?.handleWave6DirtyScopes(scopes)
            },
            onRecordIsolation: { [weak self] helperIds in
                self?.isolation.recordHelpersState(cachedHelperIDs: helperIds)
            }
        )
        self.docsController = DocsController(
            bridge: bridge,
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            },
            onRefreshScopes: { [weak self] scopes in
                await self?.refreshAllScopes(scopes: scopes)
            },
            onRecordRecentOpen: { [weak self] docId, image in
                self?.isolation.recordRecentDocument(docId, image: image)
            },
            onRemoveRecentDoc: { [weak self] docId in
                self?.isolation.removeRecentDocument(docId)
            }
        )
        self.wikiMemoryController = WikiMemoryController(
            bridge: bridge,
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            }
        )
        self.globalSearchController = GlobalSearchController(
            bridge: bridge,
            isolation: self.isolation,
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            demoDocumentsProvider: { [weak self] in
                guard let self else { return [] }
                var seen: Set<String> = []
                var all: [DocItemDTO] = []
                for tree in self.docsController.treesByKey.values {
                    for doc in tree.documents where seen.insert(doc.id).inserted {
                        all.append(doc)
                    }
                    for node in tree.nodes {
                        if let doc = node.document, seen.insert(doc.id).inserted {
                            all.append(doc)
                        }
                    }
                }
                for doc in self.libraryScope.documents where seen.insert(doc.id).inserted {
                    all.append(doc)
                }
                if all.isEmpty && self.core.demoMode {
                    all = Wave7DemoFixtures.demoDocsTree(view: .my, roomId: "", language: self.languagePreference).documents
                }
                return all
            },
            demoRoomsProvider: { [weak self] in self?.roomsScope.rooms ?? [] },
            demoIssuesProvider: { [weak self] in self?.workController.issues ?? [] },
            demoRoutinesProvider: { [weak self] in self?.workController.routines ?? [] },
            demoHelpersProvider: { [weak self] in self?.helpersController.activeHelpers ?? [] }
        )
        self.terminalsController = TerminalsController(
            bridge: bridge,
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            },
            onRefreshLiveScope: { [weak self] in
                await self?.refreshAllScopes(scopes: ["core", "live"])
            },
            onRecordTerminalAddress: { [weak self] address in
                self?.isolation.recordDevToolsState(terminalAddress: address)
            }
        )
        self.workspaceController = WorkspaceController(
            bridge: bridge,
            isOffline: { [weak self] in
                guard let self else { return true }
                return self.isEffectivelyOffline || self.simulatedActiveHostOverride != nil || self.connectingHost
            },
            onRecordWorkspaces: { [weak self] ids in
                self?.isolation.recordDevToolsState(workspaceIDs: ids)
            }
        )
        self.voiceController = VoiceSessionController(
            audioSession: audioMgr,
            audioFocus: focus,
            tokenRefresher: { [weak self, bridge] sessionId in
                let workspace = await MainActor.run { self?.voiceDispatchLease(for: sessionId) }
                let resp: ActionResponseDTO
                if let workspace {
                    resp = await bridge.dispatch(
                        type: "voice.refreshToken",
                        payload: .object(["session_id": .string(sessionId)]),
                        workspace: workspace
                    )
                } else {
                    resp = await bridge.dispatch(
                        type: "voice.refreshToken",
                        payload: .object(["session_id": .string(sessionId)])
                    )
                }
                guard resp.ok else { return nil }
                return try? resp.data?.decode(VoiceConnectionCredentialDTO.self)
            },
            endSessionDispatcher: { [weak self, bridge] sessionId in
                let workspace = await MainActor.run { self?.voiceDispatchLease(for: sessionId) }
                if let workspace {
                    _ = await bridge.dispatch(
                        type: "voice.endSession",
                        payload: .object(["session_id": .string(sessionId)]),
                        workspace: workspace
                    )
                } else {
                    _ = await bridge.dispatch(
                        type: "voice.endSession",
                        payload: .object(["session_id": .string(sessionId)])
                    )
                }
                await MainActor.run { self?.clearActiveVoiceWorkspaceLease(for: sessionId) }
            },
            demoTurnsProvider: { [weak self] in
                Wave8DemoFixtures.demoVoiceTurns(language: self?.languagePreference ?? .system)
            },
            onRemoteEndCall: { [weak self] in
                guard let self else { return }
                self.showToast(TownL10n.string("voice_ended_toast", language: self.languagePreference))
            },
            onActiveSessionChanged: { [weak self] sid in
                self?.isolation.recordVoiceAndCompanionState(activeVoiceSessionID: .some(sid))
            }
        )
        self.companionSurfacesController = CompanionSurfacesController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: audioMgr,
            cacheDirProvider: { [weak self] in self?.coreCacheDirPath ?? "" },
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            },
            onIsolationRecord: { [weak self] qtDraft, pinnedIds, briefingId in
                self?.isolation.recordVoiceAndCompanionState(
                    quickTalkDraft: qtDraft,
                    pinnedWidgetIDs: pinnedIds,
                    briefingSessionID: briefingId
                )
            }
        )
        self.worldRadioController = WorldRadioController(
            bridge: bridge,
            audioFocus: focus,
            audioSession: audioMgr,
            featureConfig: radioConfig,
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            }
        )
        self.personalPulseController = PersonalPulseController(
            bridge: bridge,
            workspaceProvider: { [weak self] in self?.currentWorkspace },
            onWorkspaceChanged: { [weak self] in self?.retireWorkspaceContent() },
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            }
        )
        self.voiceVocabularyController = VoiceVocabularyController(
            bridge: bridge,
            workspaceProvider: { [weak self] in self?.currentWorkspace },
            onWorkspaceChanged: { [weak self] in self?.retireWorkspaceContent() },
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            isOffline: { [weak self] in self?.isEffectivelyOffline ?? false },
            languageProvider: { [weak self] in self?.languagePreference ?? .system },
            onToast: { [weak self] message, isError in
                self?.showToast(message, isError: isError)
            }
        )
        focus.registerHandlers(
            pauseWorldRadio: { [weak self] in
                self?.worldRadioController.pauseForAudioFocus() ?? false
            },
            resumeWorldRadio: { [weak self] in
                self?.worldRadioController.resumeFromAudioFocus()
            },
            pauseBriefing: { [weak self] in
                self?.companionSurfacesController.pauseBriefingForAudioFocus() ?? false
            }
        )
        self.settingsDepthController = SettingsDepthController(
            bridge: bridge,
            toastHandler: { [weak self] message in
                self?.showToast(message)
            }
        )
        self.edgeStreamController = EdgeOfflineStreamController(
            bridge: bridge,
            workspaceProvider: { [weak self] in self?.currentWorkspace },
            epochProvider: { [weak self] in self?.workspaceEpoch ?? 0 },
            isDemoMode: { [weak self] in self?.core.demoMode ?? launchConfig.demoMode },
            onWorkspaceChanged: { [weak self] in self?.retireWorkspaceContent() }
        )
        self.liveActivityController = LiveActivityBridgeController(
            syncGrant: { [weak self] token, tokenKind, activityId in
                guard let self else { return nil }
                return await self.settingsDepthController.syncLiveActivityGrant(
                    token: token,
                    tokenKind: tokenKind,
                    activityId: activityId,
                    language: self.languagePreference
                )
            },
            clearGrant: { [weak self] tokenKind, activityId in
                guard let self else { return nil }
                return await self.settingsDepthController.clearLiveActivityGrant(
                    tokenKind: tokenKind,
                    activityId: activityId,
                    language: self.languagePreference
                )
            }
        )
    }

    // MARK: - Computed Helpers

    public var interfaceMode: InterfaceMode {
        modeSession.effectiveMode
    }

    public var layoutPolicy: InterfaceLayoutPolicy {
        modeSession.policy
    }

    public var isSimpleMode: Bool {
        modeSession.isSimple
    }

    public var pendingPairConfirmation: PendingPairConfirmation? {
        deepLinkGate.pendingPairConfirmation
    }

    public var canNavigateBackFromConnect: Bool {
        connectReturnRoute != nil || (core.isConnected && activeHostProfile != nil)
    }

    public var activeHostProfile: HostProfileDTO? {
        simulatedActiveHostOverride ?? core.activeHost ?? settingsScope.activeHost
    }

    public var savedHosts: [HostProfileDTO] {
        var combined = settingsScope.hosts.isEmpty ? hosts : settingsScope.hosts
        if combined.isEmpty, let active = activeHostProfile {
            combined = [active]
        }
        for extra in simulatedExtraHosts where !combined.contains(where: { $0.id == extra.id }) {
            combined.append(extra)
        }
        return combined
    }

    public var mergedDiscoveredHosts: [DiscoveredHostDTO] {
        var byId: [String: DiscoveredHostDTO] = [:]
        for host in coreDiscoveredHosts {
            byId[host.id] = host
        }
        for host in bonjourBrowser.discoveredHosts {
            byId[host.id] = host
        }
        return byId.values.sorted { lhs, rhs in
            if lhs.name != rhs.name {
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
            return lhs.id < rhs.id
        }
    }

    public var activeRouteBadge: TransparentRouteBadgeState {
        let host = activeHostProfile
        if let override = simulatedActiveHostOverride {
            let isRelay = override.mode == "relay" || override.effectivePreferredRoute == RoutePreference.relay
            return resolveTransparentRoute(
                activeHost: override,
                routeDiagnostics: RouteDiagnosticsDTO(
                    activeTier: isRelay ? "relay" : "lan",
                    activeEndpoint: isRelay ? (override.relayUrl ?? override.primaryUrl) : override.primaryUrl,
                    preferredRoute: override.effectivePreferredRoute,
                    relayHost: isRelay ? extractEndpointHost(override.relayUrl) : "",
                    staticPublicKeyPinned: isRelay,
                    spkiPinned: override.tls,
                    spkiPinCount: isRelay ? 2 : 1,
                    e2eEncrypted: override.tls || isRelay,
                    rttMs: Int64(override.lastRttMs ?? 12)
                ),
                activeRouteTier: isRelay ? "relay" : "lan",
                activeVia: isRelay ? "relay" : "lan",
                activeEndpoint: isRelay ? override.relayUrl : override.primaryUrl,
                rttMs: override.lastRttMs ?? 12,
                relayEncrypted: isRelay || override.tls,
                relayHost: isRelay ? extractEndpointHost(override.relayUrl) : nil,
                staticPublicKeyPinned: isRelay,
                spkiPinned: override.tls
            )
        }
        return resolveTransparentRoute(
            activeHost: host,
            routeDiagnostics: core.routeDiagnostics ?? settingsScope.routeDiagnostics,
            activeRouteTier: core.activeRouteTier,
            activeVia: core.activeVia,
            activeEndpoint: core.activeEndpoint,
            rttMs: core.rttMs,
            relayEncrypted: core.relayEncrypted,
            relayHost: core.relayHost,
            staticPublicKeyPinned: core.staticPublicKeyPinned,
            spkiPinned: core.spkiPinned
        )
    }

    public var effectiveOnline: Bool {
        simulatedOfflineOverride ? false : core.online
    }

    public var isEffectivelyOffline: Bool {
        simulatedOfflineOverride || (!core.demoMode && !core.online)
    }

    public var activeHostDisplayName: String? {
        let raw = activeHostProfile?.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let raw, !raw.isEmpty { return raw }
        return core.demoMode ? "Studio Mac" : nil
    }

    public var effectivePhase: String {
        simulatedOfflineOverride ? "reconnecting" : core.phase
    }

    public var effectiveRelayPendingCode: String {
        simulatedRelayPendingCode ?? core.relayPendingCode
    }

    public var shouldShowOfflineBanner: Bool {
        guard case .main = route else { return false }
        if simulatedOfflineOverride { return true }
        guard !core.demoMode else { return false }
        return !core.online || core.phase == "reconnecting" || core.phase == "connecting" || core.phase == "disconnected"
    }

    public var shouldShowSessionExpiredBanner: Bool {
        guard case .main = route else { return false }
        return !core.demoMode && core.phase == "expired"
    }

    public var headerHostLabel: String {
        if let override = simulatedActiveHostOverride {
            return override.name
        }
        if core.demoMode {
            return activeHostProfile?.name ?? TownL10n.string("rooms_host_demo", language: languagePreference)
        }
        if let name = activeHostProfile?.name, !name.isEmpty {
            return name
        }
        return TownL10n.string("status_offline", language: languagePreference)
    }

    public func headerStatus(colors: TownColors) -> (label: String, dot: Color) {
        if simulatedOfflineOverride {
            return (TownL10n.string("status_offline", language: languagePreference), colors.dangerDot)
        }
        if core.demoMode && simulatedActiveHostOverride == nil {
            return (TownL10n.string("rooms_host_demo", language: languagePreference), colors.successDot)
        }
        if core.phase == "expired" {
            return (TownL10n.string("status_expired", language: languagePreference), colors.dangerDot)
        }
        if !core.online {
            return (TownL10n.string("status_offline", language: languagePreference), colors.dangerDot)
        }
        switch core.phase {
        case "connected":
            return (TownL10n.string("status_online", language: languagePreference), colors.successDot)
        case "connecting", "reconnecting":
            return (TownL10n.string("status_reconnecting", language: languagePreference), colors.warn)
        default:
            return (TownL10n.string("status_disconnected", language: languagePreference), colors.dangerDot)
        }
    }

    public var canShowModeInvitation: Bool {
        false
    }

    public var totalPendingCount: Int {
        liveNeedsYouCount
    }

    public func avatarSpec(forActorId actorId: String, fallbackSeed: String) -> TownAvatarSpec {
        let resolved = opsController.state.actorAvatars[actorId]
            ?? roomsScope.actorAvatars[actorId]
            ?? liveScope.actorAvatars[actorId]
            ?? libraryScope.actorAvatars[actorId]
        return TownAvatarSpec.from(
            figure: resolved?.figure,
            bgHex: resolved?.bgHex,
            fallbackSeed: fallbackSeed
        )
    }

    // MARK: - Startup & Lifecycle

    public func ensureStarted(systemDark: Bool) async {
        guard !started else { return }
        started = true
        isStarting = true
        defer { isStarting = false }

        attachmentDownloads.removePreviousSessionNotices()
        _ = TownFontRegistry.registerBundledFonts()
        probeNativeExtensions()
        lastResolvedSystemDark = systemDark

        let dirs = prepareCoreDirectories()
        coreDataDirPath = dirs.dataDir
        coreCacheDirPath = dirs.cacheDir
        let config = StartConfigDTO(
            dataDir: dirs.dataDir,
            cacheDir: dirs.cacheDir,
            appVersion: "0.1.0",
            versionCode: 1,
            platform: "ios",
            deviceName: Self.deviceDisplayName(),
            locale: languagePreference.resolvedCode,
            isDark: systemDark,
            autoConnect: !launchConfig.demoMode,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: launchConfig.demoMode
        )

        do {
            try await bridge.start(config: config)
            if let initialTheme = launchConfig.initialTheme {
                _ = await bridge.dispatch(
                    type: "prefs.setTheme",
                    payload: .object(["theme": .string(initialTheme.rawValue)])
                )
            }
            if let initialLanguage = launchConfig.initialLanguage {
                _ = await bridge.dispatch(
                    type: "prefs.setLanguage",
                    payload: .object(["language": .string(initialLanguage.rawValue)])
                )
            }
            startEventLoop()
            await refreshAllScopes()
            modeStore.migrate(hosts: savedHosts)
            rebindModeSession()

            // Cold-start route selection (matching Android #620: unpaired stays on Connect).
            if launchConfig.wave2Destination == .none {
                if core.isConnected || !savedHosts.isEmpty {
                    route = .main(activeTab)
                } else {
                    route = .connect
                }
            }

            applyWave2DebugLaunchConfiguration()
            await applyWave3DebugLaunchConfiguration()
            await applyWave4DebugLaunchConfiguration()
            await applyWave5DebugLaunchConfiguration()
            await applyWave6DebugLaunchConfiguration()
            await applyWave7DebugLaunchConfiguration()
            await applyWave8DebugLaunchConfiguration()
            await applyWave9DebugLaunchConfiguration()
            configureWave9NativeExtensions()
            refreshDiskCacheSizeNow()
            await flushDeepLinksIfReady()
            flushDeferredNotificationIfReady()
        } catch {
            startupError = error.localizedDescription
            showToast(CoreErrorSanitizer.sanitize(error.localizedDescription) ?? error.localizedDescription, isError: true)
        }
    }

    private func applyWave2DebugLaunchConfiguration() {
        #if DEBUG
        if launchConfig.simulateMultiHost || launchConfig.wave2Destination == .hostSwitcher
            || launchConfig.wave2Destination == .moreConnection
        {
            seedMultiHostDemoFixtures()
        }
        switch launchConfig.wave2Destination {
        case .none:
            break
        case .connect:
            route = .connect
        case .connectPin:
            route = .connect
            activeConnectSheet = .pin
        case .connectManual:
            route = .connect
            activeConnectSheet = .manualUrl
        case .connectDirect:
            route = .connect
            activeConnectSheet = .directLogin
        case .connectRelayCode:
            route = .connect
            simulatedRelayPendingCode = "886200"
            core.relayPendingCode = "886200"
        case .hostSwitcher:
            route = .main(activeTab)
            showHostSwitcher = true
        case .moreConnection:
            activeTab = .more
            route = .main(.more)
            moreSubPage = .connection
        case .moreSettings:
            activeTab = .more
            route = .main(.more)
            moreSubPage = .settings
        case .lockOverlay:
            lockController.lockNow()
            core.prefs.biometricLock = true
            core.biometricLocked = true
        case .pairConfirm:
            route = .main(activeTab)
            let sampleKey = PairUriPreviewParser.base64UrlEncode(Data((0 ..< 32).map { UInt8(0xA0 + $0) }))
            let json = #"{"v":1,"name":"Home Mac Mini","host_key":"\#(sampleKey)","invite":"inv_demo_123","relays":[{"id":"r1","url":"wss://relay.lingerx.cloud/ws"}],"lan":["wss://192.168.1.55:48211/ws"]}"#
            let encoded = PairUriPreviewParser.base64UrlEncode(Data(json.utf8))
            _ = deepLinkGate.offer(
                rawUri: "lingerx://pair?d=\(encoded)",
                coreReady: true,
                biometricLocked: false
            )
        }
        if launchConfig.startBiometricLocked {
            lockController.lockNow()
            core.prefs.biometricLock = true
            core.biometricLocked = true
        }
        #endif
    }

    public func seedMultiHostDemoFixtures() {
        let officeRelay = HostProfileDTO(
            id: "host_office_relay",
            name: "Office Mac Mini",
            mode: "relay",
            primaryUrl: "https://10.0.4.18:48210",
            tailscaleUrl: "https://office-mini.tail99.ts.net:48210",
            relayUrl: "wss://relay.lingerx.cloud",
            relayUrls: ["wss://relay.lingerx.cloud"],
            hostPublicKey: "uLi5uru8vb6/wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dY=",
            preferredRoute: RoutePreference.auto,
            tls: true,
            tlsFingerprint: "9F12-44AB-7E01-C38D",
            desktopVersion: "0.4.2",
            accountEmail: "work@acme.io",
            accountId: "acc_work",
            tenantId: "ten_acme",
            lastRttMs: 36
        )
        simulatedExtraHosts = [officeRelay]
        if settingsScope.companionDevices.isEmpty {
            settingsScope.companionDevices = [
                CompanionDeviceDTO(
                    deviceId: "dev_iphone_current",
                    deviceName: Self.deviceDisplayName(),
                    platform: "ios",
                    appVersion: "0.1.0",
                    lastSeenAt: "2026-12-20T06:00:00Z",
                    isCurrent: true,
                    activeConnections: 1
                ),
                CompanionDeviceDTO(
                    deviceId: "dev_ipad_studio",
                    deviceName: "Studio iPad",
                    platform: "ios",
                    appVersion: "0.1.0",
                    lastSeenAt: "2026-12-19T20:15:00Z",
                    isCurrent: false,
                    activeConnections: 1
                ),
            ]
        }
    }

    public func refreshAllScopes(
        scopes: [String] = ["core", "hosts", "discovered", "rooms", "live", "library", "settings"],
        willLoadHelpers: Bool = false
    ) async {
        _ = await performRefreshAllScopes(scopes: scopes, willLoadHelpers: willLoadHelpers)
    }

    @discardableResult
    func performRefreshAllScopes(
        scopes: [String] = ["core", "hosts", "discovered", "rooms", "live", "library", "settings"],
        willLoadHelpers: Bool = false
    ) async -> ScopeRefreshResult {
        guard !connectingHost else { return ScopeRefreshResult(ownership: nil, completed: false) }
        let wasLocked = lockController.isLocked
        if !wasLocked, await enforceDeferredBiometricLockAndSync() {
            return ScopeRefreshResult(ownership: nil, completed: false)
        }
        let generation = hubGeneration
        let epoch = workspaceEpoch
        let initialWorkspace = currentWorkspace
        let control = scopes.filter { ["core", "hosts", "discovered", "settings", "diagnostics"].contains($0) }
        var content = (lockController.isLocked || core.biometricLocked) ? [] : scopes.filter { !control.contains($0) }
        if control.isEmpty && content.isEmpty {
            return ScopeRefreshResult(ownership: nil, completed: false)
        }
        var reloadHelpers = false
        // Discover cold starts, switches and unlocks without pinning the control
        // read to the outgoing workspace. Never take business data from it.
        if !control.isEmpty {
            let resp = await bridge.snapshot(scopes: control)
            guard generation == hubGeneration,
                  epoch == workspaceEpoch,
                  initialWorkspace === currentWorkspace,
                  !Task.isCancelled,
                  resp.ok,
                  resp.unchanged != true,
                  resp.rev >= lastSnapshotRev else { return ScopeRefreshResult(ownership: nil, completed: false) }
            lastSnapshotRev = resp.rev
            if control.contains("core") {
                guard let decodedCore = resp.decodeScope(CoreScopeDTO.self, forKey: "core") else {
                    retireWorkspaceContent()
                    return ScopeRefreshResult(ownership: nil, completed: false)
                }
                let prevDemo = core.demoMode
                let prevRelayPending = core.relayPendingCode
                let connectionChanged = core.isConnected != decodedCore.isConnected || core.online != decodedCore.online
                let phaseChanged = core.phase != decodedCore.phase
                let lockChanged = core.biometricLocked != decodedCore.biometricLocked
                let workspaceChanged = !decodedCore.sameWorkspace(as: core)
                let hadWorkspaceLease = workspaceLease != nil
                if connectionChanged || decodedCore.biometricLocked {
                    // A core-only snapshot can arrive before the native dirty notification.
                    reloadHelpers = connectionChanged && !willLoadHelpers && (helpersController.loaded || helpersController.loading)
                    helpersController.invalidateReads()
                }
                core = decodedCore

                if let prefTheme = AppThemePreference(rawValue: decodedCore.prefs.theme),
                   launchConfig.initialTheme == nil || themePreference == prefTheme
                {
                    themePreference = prefTheme
                }
                if let prefLang = AppLanguagePreference(rawValue: decodedCore.prefs.language),
                   launchConfig.initialLanguage == nil || languagePreference == prefLang
                {
                    languagePreference = prefLang
                    apnsManager.refreshLocalizedCategoriesIfNeeded(language: prefLang)
                }

                let sanitizedErr = CoreErrorSanitizer.sanitize(decodedCore.transientError)
                bannerError = resolveBannerErrorOnCoreSnapshot(
                    previousBannerError: bannerError,
                    previousCoreError: lastCoreTransientError,
                    incomingCoreError: sanitizedErr
                )
                lastCoreTransientError = sanitizedErr

                let relayTransition = resolveRelayApprovalTransition(
                    isOnConnectRoute: route == .connect,
                    wasAwaitingRelayApproval: awaitingRelayApproval,
                    previousRelayPendingCode: prevRelayPending,
                    incomingRelayPendingCode: decodedCore.relayPendingCode,
                    incomingPhase: decodedCore.phase,
                    incomingDemoMode: decodedCore.demoMode
                )
                awaitingRelayApproval = relayTransition.awaitingRelayApproval
                if relayTransition.shouldEnterWorkspace {
                    bannerError = nil
                    connectReturnRoute = nil
                    route = .main(.rooms)
                    activeTab = .rooms
                }

                if prevDemo && !decodedCore.demoMode {
                    simulatedActiveHostOverride = nil
                    isolation.reset(reason: .demoModeToggled)
                    clearWave3TransientChatState()
                    clearWave8VoiceAndCompanionState()
                }

                // Sync lock state from core (e.g. cold-start lock)
                if !launchConfig.startBiometricLocked {
                    lockController.syncWithCore(
                        enabled: decodedCore.prefs.biometricLock,
                        coreLocked: decodedCore.biometricLocked
                    )
                }

                // Reconcile multi-host / multi-account isolation boundary
                let scopeKey = decodedCore.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
                let lockedNow = lockController.isLocked || decodedCore.biometricLocked
                let purged = isolation.reconcile(with: scopeKey, biometricLocked: lockedNow)
                let keepActiveVoice = shouldPreserveActiveVoiceAcrossSnapshot(
                    decodedCore: decodedCore,
                    scopeKey: scopeKey,
                    biometricLocked: lockedNow
                )
                if purged {
                    clearWave3TransientChatState()
                    clearWave8VoiceAndCompanionState(preserveActiveVoiceCall: keepActiveVoice)
                } else if activeVoiceWorkspaceLease != nil && !keepActiveVoice {
                    clearWave8VoiceAndCompanionState(preserveActiveVoiceCall: false)
                }
                if workspaceLease == nil,
                   !decodedCore.biometricLocked,
                   !lockController.isLocked
                {
                    workspaceLease = decodedCore.makeWorkspace()
                }
                let workspaceBecameActive = !hadWorkspaceLease && workspaceLease != nil
                if (connectionChanged || phaseChanged || lockChanged || workspaceChanged || workspaceBecameActive || purged),
                   !decodedCore.biometricLocked,
                   !lockController.isLocked
                {
                    for projected in ["rooms", "live", "library"] where !content.contains(projected) {
                        content.append(projected)
                    }
                }
                workController.syncScope(scopeKey)
                helpersController.syncScope(scopeKey)
                syncWave7ControllersWithCurrentScope()
                syncWave8ControllersWithCurrentScope()
                syncWave9WithCurrentScope(purged: purged)
                rebindModeSession()
            }
            if let decodedHosts = resp.decodeScope([HostProfileDTO].self, forKey: "hosts") {
                hosts = decodedHosts
            }
            if let decodedDiscovered = resp.decodeScope([DiscoveredHostDTO].self, forKey: "discovered") {
                coreDiscoveredHosts = decodedDiscovered
            }
            if let decodedSettings = resp.decodeScope(SettingsScopeDTO.self, forKey: "settings") {
                let existingDevices = settingsScope.companionDevices
                settingsScope = decodedSettings
                if settingsScope.companionDevices.isEmpty && !simulatedExtraHosts.isEmpty {
                    settingsScope.companionDevices = existingDevices
                }
            }
        }
        let postControlGeneration = hubGeneration
        let postControlEpoch = workspaceEpoch
        let postControlWorkspace = currentWorkspace
        func currentPostControlOwnership() -> ScopeRefreshOwnership? {
            guard postControlGeneration == hubGeneration,
                  postControlEpoch == workspaceEpoch,
                  let activeWorkspace = postControlWorkspace,
                  activeWorkspace === currentWorkspace else { return nil }
            return ScopeRefreshOwnership(
                generation: postControlGeneration,
                epoch: postControlEpoch,
                workspace: activeWorkspace
            )
        }
        var contentApplied = content.isEmpty
        if !content.isEmpty, simulatedActiveHostOverride == nil,
           let workspace = postControlWorkspace, workspace === currentWorkspace
        {
            let liveSequence = content.contains("live") ? nextLiveScopeSequence() : nil
            if let resp = await readWorkspace(content, workspace: workspace),
               postControlGeneration == hubGeneration,
               postControlEpoch == workspaceEpoch,
               workspace === currentWorkspace,
               !Task.isCancelled,
               resp.rev >= lastSnapshotRev
            {
                lastSnapshotRev = resp.rev
                if let decodedRooms = resp.decodeScope(RoomsScopeDTO.self, forKey: "rooms") {
                    roomsScope = enrichedRoomsScope(decodedRooms)
                }
                if let decodedLive = resp.decodeScope(LiveScopeDTO.self, forKey: "live"),
                   liveSequence == nil || liveSequence == liveScopeSequence
                {
                    liveScope = enrichedLiveScope(decodedLive)
                }
                if let decodedLibrary = resp.decodeScope(LibraryScopeDTO.self, forKey: "library") {
                    libraryScope = enrichedLibraryScope(decodedLibrary)
                }
                contentApplied = true
            }
        }
        guard !Task.isCancelled,
              postControlGeneration == hubGeneration,
              postControlEpoch == workspaceEpoch,
              postControlWorkspace === currentWorkspace
        else {
            return ScopeRefreshResult(ownership: currentPostControlOwnership(), completed: false)
        }
        if reloadHelpers, generation == hubLoadGeneration {
            await helpersController.loadHelpers()
            guard !Task.isCancelled,
                  postControlGeneration == hubGeneration,
                  postControlEpoch == workspaceEpoch,
                  postControlWorkspace === currentWorkspace
            else {
                return ScopeRefreshResult(ownership: currentPostControlOwnership(), completed: false)
            }
        }
        let nextDiagnostics = await bridge.diagnostics()
        guard !Task.isCancelled,
              postControlGeneration == hubGeneration,
              postControlEpoch == workspaceEpoch,
              postControlWorkspace === currentWorkspace
        else {
            return ScopeRefreshResult(ownership: currentPostControlOwnership(), completed: false)
        }
        diagnostics = nextDiagnostics
        let ownership = currentPostControlOwnership()
        let completed = contentApplied
            && !connectingHost
            && !core.biometricLocked
            && !lockController.isLocked
            && ownership != nil
        return ScopeRefreshResult(ownership: ownership, completed: completed)
    }

    // MARK: - Bonjour LAN Discovery

    public func startBonjourDiscovery() {
        bonjourBrowser.start()
    }

    public func stopBonjourDiscovery() {
        bonjourBrowser.stop()
    }

    // MARK: - Navigation & Mode Management

    public func openConnect(returnTo: AppScreenRoute? = nil) {
        connectReturnRoute = returnTo ?? route
        bannerError = nil
        route = .connect
    }

    public func navigateBackFromConnect() {
        let target = connectReturnRoute ?? .main(activeTab)
        connectReturnRoute = nil
        activeConnectSheet = nil
        bannerError = nil
        route = target
    }

    public func openMoreConnectionDetails() {
        activeTab = .more
        route = .main(.more)
        moreSubPage = .connection
    }

    public func openMoreSettings() {
        activeTab = .more
        route = .main(.more)
        moreSubPage = .settings
    }

    public func selectTab(_ tab: RootTab) {
        activeTab = tab
        route = .main(tab)
        recordActiveInteraction()
        Task {
            _ = await bridge.dispatch(
                type: "lifecycle.setActiveTab",
                payload: .object(["tab": .integer(Int64(tab.rawValue))])
            )
        }
    }

    public func recordActiveInteraction() {
        modeStore.interact(route: route, core: core)
    }

    public func setInterfaceMode(_ next: InterfaceMode) {
        modeSession.choose(next)
        dismissedModeInvitation = true
        let visible = RootTab.visibleBottomTabs(simpleMode: modeSession.isSimple, active: activeTab)
        if !visible.contains(activeTab) {
            activeTab = .rooms
        }
    }

    @discardableResult
    public func toggleInterfaceMode() -> InterfaceMode {
        let next = interfaceMode.toggled
        setInterfaceMode(next)
        return next
    }

    @available(*, deprecated, message: "Temporary preview bar is retired; use setInterfaceMode(.expert) directly.")
    public func previewExpertMode() {
        setInterfaceMode(.expert)
    }

    @available(*, deprecated, message: "Temporary preview bar is retired; use setInterfaceMode(.simple) directly.")
    public func returnToSimpleMode() {
        setInterfaceMode(.simple)
    }

    private func rebindModeSession() {
        let next = modeStore.bind(core: core)
        if next !== modeSession {
            if let forcedMode = launchConfig.initialMode, next.history.choice == nil {
                next.choose(forcedMode)
            }
            modeSession = next
            dismissedModeInvitation = false
        }
    }

    // MARK: - Pairing & Authentication

    public func enterDemoMode() async {
        isBusy = true
        bannerError = nil
        defer { isBusy = false }
        simulatedOfflineOverride = false
        simulatedActiveHostOverride = nil
        let resp = await bridge.dispatch(type: "demo.enable")
        if resp.ok {
            await refreshAllScopes()
            connectReturnRoute = nil
            activeConnectSheet = nil
            route = .main(.rooms)
            activeTab = .rooms
        } else {
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func pairWithManualInput(_ rawInput: String, allowPlainHttp: Bool) async {
        switch PairUriPreviewParser.classifyManualInput(rawInput) {
        case .relayUri(let uri, _):
            await pairWithRelayUri(uri)
        case .companionUri(let uri, _):
            await pairWithUri(uri, allowPlainHttp: allowPlainHttp)
        case .hostBaseUrl(let baseUrl):
            await pairWithUri(baseUrl, allowPlainHttp: allowPlainHttp)
        case .invalid:
            bannerError = TownL10n.string("connect_pair_link_invalid", language: languagePreference)
        }
    }

    public func pairWithUri(_ uri: String, allowPlainHttp: Bool) async {
        let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        bannerError = nil
        defer { isBusy = false }

        let resp = await bridge.dispatch(
            type: "pair.withUri",
            payload: .object([
                "uri": .string(trimmed),
                "allow_plain_http": .bool(allowPlainHttp),
            ])
        )
        if resp.ok {
            isolation.reset(reason: .hostSwitched)
            clearWave3TransientChatState()
            clearWave8VoiceAndCompanionState()
            simulatedActiveHostOverride = nil
            simulatedOfflineOverride = false
        }
        await refreshAllScopes()
        if resp.ok {
            if core.relayPendingCode.isEmpty {
                awaitingRelayApproval = false
                activeConnectSheet = nil
                connectReturnRoute = nil
                route = .main(.rooms)
                activeTab = .rooms
            } else {
                awaitingRelayApproval = true
                activeConnectSheet = nil
            }
        } else {
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func pairWithRelayUri(_ uri: String) async {
        let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isBusy = true
        bannerError = nil
        defer { isBusy = false }

        let resp = await bridge.dispatch(
            type: "pair.withRelayUri",
            payload: .object(["uri": .string(trimmed)])
        )
        if resp.ok {
            isolation.reset(reason: .hostSwitched)
            clearWave3TransientChatState()
            clearWave8VoiceAndCompanionState()
            simulatedActiveHostOverride = nil
            simulatedOfflineOverride = false
        }
        await refreshAllScopes()
        if resp.ok {
            activeConnectSheet = nil
            if core.relayPendingCode.isEmpty {
                awaitingRelayApproval = false
                connectReturnRoute = nil
                route = .main(.rooms)
                activeTab = .rooms
            } else {
                awaitingRelayApproval = true
            }
        } else {
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func cancelRelayPairing() async {
        simulatedRelayPendingCode = nil
        awaitingRelayApproval = false
        await disconnectHost()
    }

    public func probePin(baseUrl: String, allowPlainHttp: Bool) async {
        let clean = normalizePinHostUrl(baseUrl)
        guard !clean.isEmpty else { return }
        isPinProbeBusy = true
        bannerError = nil
        defer { isPinProbeBusy = false }

        let resp = await bridge.dispatch(
            type: "pair.probePin",
            payload: .object([
                "base_url": .string(clean),
                "allow_plain_http": .bool(allowPlainHttp),
            ])
        )
        if resp.ok, let probe = try? resp.data?.decode(PairProbeDTO.self) {
            pinProbe = probe
        } else {
            pinProbe = nil
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func clearPinProbe() {
        pinProbe = nil
    }

    public func pairWithPin(baseUrl: String, pin: String, confirmedFp: String, allowPlainHttp: Bool) async {
        let cleanUrl = normalizePinHostUrl(baseUrl)
        let cleanPin = pin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanUrl.isEmpty, !cleanPin.isEmpty else { return }

        isBusy = true
        bannerError = nil
        defer { isBusy = false }

        let resp = await bridge.dispatch(
            type: "pair.withPin",
            payload: .object([
                "base_url": .string(cleanUrl),
                "pin": .string(cleanPin),
                "confirmed_fp": .string(confirmedFp),
                "allow_plain_http": .bool(allowPlainHttp),
            ])
        )
        if resp.ok {
            isolation.reset(reason: .hostSwitched)
            clearWave3TransientChatState()
            clearWave8VoiceAndCompanionState()
            pinProbe = nil
            simulatedActiveHostOverride = nil
            simulatedOfflineOverride = false
        }
        await refreshAllScopes()
        if resp.ok {
            activeConnectSheet = nil
            connectReturnRoute = nil
            route = .main(.rooms)
            activeTab = .rooms
        } else {
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func loginDirect(url: String, email: String, password: String, allowPlainHttp: Bool) async {
        isBusy = true
        bannerError = nil
        defer { isBusy = false }

        let resp = await bridge.dispatch(
            type: "auth.loginDirect",
            payload: .object([
                "url": .string(url.trimmingCharacters(in: .whitespacesAndNewlines)),
                "email": .string(email.trimmingCharacters(in: .whitespacesAndNewlines)),
                "password": .string(password),
                "allow_plain_http": .bool(allowPlainHttp),
            ])
        )
        if resp.ok {
            isolation.reset(reason: .hostSwitched)
            clearWave3TransientChatState()
            clearWave8VoiceAndCompanionState()
            simulatedActiveHostOverride = nil
            simulatedOfflineOverride = false
        }
        await refreshAllScopes()
        if resp.ok {
            activeConnectSheet = nil
            connectReturnRoute = nil
            route = .main(.rooms)
            activeTab = .rooms
        } else {
            bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func decodeQrImage(_ imageData: Data) async -> QrDecodeResultDTO? {
        let resp = await bridge.dispatch(
            type: "qr.decodeImage",
            payload: .object(["image_base64": .string(imageData.base64EncodedString())])
        )
        guard resp.ok, let decoded = try? resp.data?.decode(QrDecodeResultDTO.self) else {
            return nil
        }
        return decoded
    }

    // MARK: - Multi-Host Switching, Diagnostics & Isolation

    public func switchHost(_ host: HostProfileDTO) async {
        // Reconciliation may legitimately advance hubGeneration again for the new identity.
        hostSwitchSequence &+= 1
        let sequence = hostSwitchSequence
        isBusy = true
        bannerError = nil
        defer { if sequence == hostSwitchSequence { isBusy = false } }

        // Atomic anti-leak barrier BEFORE activating the target host.
        isolation.reset(reason: .hostSwitched)
        clearWave3TransientChatState()
        clearWave8VoiceAndCompanionState()
        settingsDepthController.resetForScopeChange()
        edgeStreamController.resetForScopeChange()
        hostProbes.removeAll()
        simulatedOfflineOverride = false

        // Demo multi-host fixture switch (Simulator walkthrough / QA)
        if core.demoMode && simulatedExtraHosts.contains(where: { $0.id == host.id }) {
            simulatedActiveHostOverride = host
            showToast(TownL10n.format("settings_toast_switched", language: languagePreference, host.name.isEmpty ? host.id : host.name))
            rebindModeSession()
            return
        }
        if core.demoMode && (host.id == core.activeHost?.id || host.id == "host_studio_mac") {
            simulatedActiveHostOverride = nil
            await refreshHub()
            guard sequence == hostSwitchSequence, core.demoMode else { return }
            showToast(TownL10n.format("settings_toast_switched", language: languagePreference, host.name.isEmpty ? host.id : host.name))
            rebindModeSession()
            return
        }

        // Dirty events can arrive before the bridge has left the previous computer.
        connectingHost = true
        let resp = await bridge.dispatch(
            type: "host.connect",
            payload: .object(["host_id": .string(host.id)])
        )
        guard sequence == hostSwitchSequence else { return }
        connectingHost = false
        await refreshAllScopes()
        guard sequence == hostSwitchSequence, !core.biometricLocked, !lockController.isLocked else { return }
        if resp.ok {
            guard core.activeHost?.id == host.id else { return }
            simulatedActiveHostOverride = nil
            showToast(TownL10n.format("settings_toast_switched", language: languagePreference, host.name.isEmpty ? host.id : host.name))
            route = .main(activeTab)
        } else {
            showToast(
                CoreErrorSanitizer.friendlyPairingMessage(
                    code: resp.code,
                    rawMessage: resp.message,
                    language: languagePreference
                ),
                isError: true
            )
        }
    }

    public func renameHost(_ host: HostProfileDTO, newName: String, tailscaleUrl: String) async {
        isBusy = true
        defer { isBusy = false }

        if let idx = simulatedExtraHosts.firstIndex(where: { $0.id == host.id }) {
            simulatedExtraHosts[idx].name = newName
            simulatedExtraHosts[idx].tailscaleUrl = tailscaleUrl.isEmpty ? nil : tailscaleUrl
            if simulatedActiveHostOverride?.id == host.id {
                simulatedActiveHostOverride = simulatedExtraHosts[idx]
            }
            showToast(TownL10n.string("ios_host_renamed_toast", language: languagePreference))
            return
        }

        let resp = await bridge.dispatch(
            type: "host.updateMeta",
            payload: .object([
                "host_id": .string(host.id),
                "name": .string(newName),
                "tailscale_url": .string(tailscaleUrl),
            ])
        )
        await refreshAllScopes(scopes: ["core", "hosts", "settings"])
        if resp.ok {
            showToast(TownL10n.string("ios_host_renamed_toast", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
    }

    public func setPreferredRoute(host: HostProfileDTO, route prefRoute: String) async {
        if let idx = simulatedExtraHosts.firstIndex(where: { $0.id == host.id }) {
            simulatedExtraHosts[idx].preferredRoute = prefRoute
            if simulatedActiveHostOverride?.id == host.id {
                simulatedActiveHostOverride = simulatedExtraHosts[idx]
            }
            return
        }
        let resp = await bridge.dispatch(
            type: "host.setPreferredRoute",
            payload: .object([
                "host_id": .string(host.id),
                "route": .string(prefRoute),
            ])
        )
        await refreshAllScopes(scopes: ["core", "hosts", "settings"])
        if !resp.ok, let msg = CoreErrorSanitizer.sanitize(resp.message) {
            showToast(msg, isError: true)
        }
    }

    public func tryLanUpgrade() async {
        isBusy = true
        defer { isBusy = false }
        let resp = await bridge.dispatch(type: "host.tryLanUpgrade")
        await refreshAllScopes(scopes: ["core", "settings"])
        if !resp.ok {
            if let msg = CoreErrorSanitizer.sanitize(resp.message) {
                showToast(msg, isError: true)
            }
            return
        }
        if let result = try? resp.data?.decode(TryLanUpgradeResultDTO.self), result.upgraded {
            let rtt = max(0, Int64(result.routeDiagnostics.rttMs))
            showToast(TownL10n.format("route_lan_upgraded_toast", language: languagePreference, rtt))
        } else {
            showToast(TownL10n.string("route_lan_not_available_toast", language: languagePreference))
        }
    }

    public func probeHost(_ host: HostProfileDTO) async {
        isBusy = true
        defer { isBusy = false }
        if simulatedExtraHosts.contains(where: { $0.id == host.id }) || core.demoMode {
            let isRelay = host.mode == "relay" || host.effectivePreferredRoute == RoutePreference.relay
            hostProbes[host.id] = HostProbeDTO(
                hostId: host.id,
                reachable: !simulatedOfflineOverride,
                via: isRelay ? "relay" : "lan",
                rttMs: host.lastRttMs ?? 12
            )
            return
        }
        let resp = await bridge.dispatch(
            type: "host.probe",
            payload: .object(["host_id": .string(host.id)])
        )
        if resp.ok, let probe = try? resp.data?.decode(HostProbeDTO.self) {
            hostProbes[host.id] = probe
        } else {
            hostProbes[host.id] = HostProbeDTO(
                hostId: host.id,
                reachable: false,
                via: "",
                rttMs: 0,
                error: CoreErrorSanitizer.friendlyPairingMessage(
                    code: resp.code,
                    rawMessage: resp.message,
                    language: languagePreference
                )
            )
        }
    }

    public func rotateToken() async {
        isBusy = true
        defer { isBusy = false }
        let resp = await bridge.dispatch(type: "host.rotateToken")
        await refreshAllScopes(scopes: ["core", "settings"])
        if resp.ok {
            showToast(TownL10n.string("settings_toast_token_rotated", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
    }

    public func unpairHost(_ host: HostProfileDTO) async {
        let wasActive = activeHostProfile?.id == host.id
        isBusy = true
        defer { isBusy = false }

        if simulatedExtraHosts.contains(where: { $0.id == host.id }) {
            simulatedExtraHosts.removeAll { $0.id == host.id }
            if simulatedActiveHostOverride?.id == host.id {
                simulatedActiveHostOverride = nil
            }
            isolation.reset(reason: .hostUnpaired(host.id))
            if wasActive {
                clearWave3TransientChatState()
                clearWave8VoiceAndCompanionState()
            }
            showToast(TownL10n.string("settings_toast_unpaired", language: languagePreference))
            return
        }

        let resp = await bridge.dispatch(
            type: "host.unpair",
            payload: .object(["host_id": .string(host.id)])
        )
        if resp.ok {
            isolation.reset(reason: .hostUnpaired(host.id))
            if wasActive {
                clearWave3TransientChatState()
                clearWave8VoiceAndCompanionState()
            }
            showToast(TownL10n.string("settings_toast_unpaired", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
        await refreshAllScopes()
        if resp.ok && wasActive && savedHosts.isEmpty {
            resetWorkspaceToConnect()
        }
    }

    public func disconnectHost() async {
        hostSwitchSequence &+= 1
        connectingHost = false
        isBusy = true
        defer { isBusy = false }
        isolation.reset(reason: .disconnected)
        clearWave3TransientChatState()
        clearWave8VoiceAndCompanionState()
        simulatedActiveHostOverride = nil
        simulatedOfflineOverride = false
        _ = await bridge.dispatch(type: "demo.disable")
        _ = await bridge.dispatch(type: "host.disconnect")
        resetWorkspaceToConnect()
        await refreshAllScopes()
    }

    public func reconnectActiveHost() async {
        guard !connectingHost, !isRefreshing, !core.biometricLocked, !lockController.isLocked else { return }
        let generation = hubGeneration
        isRefreshing = true
        bannerError = nil
        defer { isRefreshing = false }

        if simulatedOfflineOverride {
            simulatedOfflineOverride = false
            await helpersController.loadHelpers()
            showToast(TownL10n.string("more_refreshed_toast", language: languagePreference))
            return
        }

        if let hostId = activeHostProfile?.id, !hostId.isEmpty, !core.demoMode {
            let resp = await bridge.dispatch(
                type: "host.connect",
                payload: .object(["host_id": .string(hostId)])
            )
            guard generation == hubGeneration, activeHostProfile?.id == hostId,
                  !core.biometricLocked, !lockController.isLocked else { return }
            if !resp.ok {
                bannerError = CoreErrorSanitizer.friendlyPairingMessage(
                    code: resp.code,
                    rawMessage: resp.message,
                    language: languagePreference
                )
            }
        } else {
            _ = await bridge.dispatch(type: "host.refresh")
        }
        guard generation == hubGeneration else { return }
        await refreshAllScopes(willLoadHelpers: true)
        guard generation == hubLoadGeneration else { return }
        // host.connect already refreshed the native snapshot. Read its local projection only.
        await helpersController.loadHelpers()
    }

    public func refreshCompanionDevices() async {
        guard !core.demoMode, core.isConnected, activeHostProfile?.mode == "companion" else { return }
        let resp = await bridge.dispatch(type: "companion.devices")
        if resp.ok {
            await refreshAllScopes(scopes: ["settings"])
        }
    }

    public func revokeCompanionDevice(_ device: CompanionDeviceDTO) async {
        isBusy = true
        defer { isBusy = false }
        if !simulatedExtraHosts.isEmpty && core.demoMode {
            settingsScope.companionDevices.removeAll { $0.deviceId == device.deviceId }
            showToast(TownL10n.format("settings_toast_device_revoked", language: languagePreference, device.deviceName.isEmpty ? device.deviceId : device.deviceName))
            return
        }
        let resp = await bridge.dispatch(
            type: "companion.revokeDevice",
            payload: .object(["device_id": .string(device.deviceId)])
        )
        await refreshAllScopes(scopes: ["settings"])
        if resp.ok {
            showToast(TownL10n.format("settings_toast_device_revoked", language: languagePreference, device.deviceName.isEmpty ? device.deviceId : device.deviceName))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
    }

    public func clearCache() async {
        isBusy = true
        defer { isBusy = false }
        let resp = await bridge.dispatch(type: "cache.clear")
        if resp.ok { attachmentDownloads.reset() }
        await refreshAllScopes(scopes: ["core", "settings"])
        refreshDiskCacheSizeNow()
        if resp.ok {
            showToast(TownL10n.string("settings_toast_cache_cleared", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
    }

    public func exportDiagnostics() async {
        isBusy = true
        defer { isBusy = false }
        let snap = await bridge.snapshot(scopes: ["diagnostics"])
        if let diag = snap.decodeScope(DiagnosticsScopeDTO.self, forKey: "diagnostics"),
           !diag.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            diagnosticsReportText = diag.text
        } else {
            let route = activeRouteBadge
            let fallback = [
                "LingerX iOS Connection Diagnostics",
                "Host: \(activeHostProfile?.name ?? "None") (\(activeHostProfile?.mode ?? "-"))",
                "Phase: \(effectivePhase) · Online: \(effectiveOnline)",
                "Route: \(route.tier.rawValue.uppercased()) · RTT: \(route.rttMs) ms · E2EE: \(route.isEndToEndEncrypted)",
                "SPKI Pinned: \(route.spkiPinned) · Static Key Pinned: \(route.staticPublicKeyPinned)",
                "Native Core Active: \(diagnostics.isNativeActive) · Rev: #\(diagnostics.lastRevision)",
            ].joined(separator: "\n")
            diagnosticsReportText = fallback
        }
    }

    private func resetWorkspaceToConnect() {
        core.phase = "disconnected"
        core.demoMode = false
        core.relayPendingCode = ""
        awaitingRelayApproval = false
        roomsScope = RoomsScopeDTO()
        liveScope = LiveScopeDTO()
        libraryScope = LibraryScopeDTO()
        edgeStreamController.resetForScopeChange()
        pinProbe = nil
        deepLinkGate.cancelPendingPair()
        connectReturnRoute = nil
        route = .connect
    }

    // MARK: - Preferences

    public func setTheme(_ next: AppThemePreference) async {
        themePreference = next
        core.prefs.theme = next.rawValue
        _ = await bridge.dispatch(
            type: "prefs.setTheme",
            payload: .object(["theme": .string(next.rawValue)])
        )
        await refreshAllScopes(scopes: ["core", "settings"])
        if core.demoMode, let rid = activeOpenRoomId {
            await refreshRoomDetail(roomId: rid)
        }
    }

    public func setSystemDark(_ isDark: Bool) {
        guard lastResolvedSystemDark != isDark else { return }
        lastResolvedSystemDark = isDark
        Task {
            _ = await bridge.dispatch(
                type: "lifecycle.setSystemDark",
                payload: .object(["is_dark": .bool(isDark)])
            )
        }
    }

    public func setLanguage(_ next: AppLanguagePreference) async {
        languagePreference = next
        core.prefs.language = next.rawValue
        apnsManager.refreshLocalizedCategoriesIfNeeded(language: next)
        _ = await bridge.dispatch(
            type: "prefs.setLanguage",
            payload: .object(["language": .string(next.rawValue)])
        )
        _ = await bridge.dispatch(
            type: "lifecycle.setLocale",
            payload: .object(["locale": .string(next.resolvedCode)])
        )
        await refreshAllScopes(scopes: core.demoMode ? ["core", "settings", "rooms", "library"] : ["core", "settings"])
        if core.demoMode, let rid = activeOpenRoomId {
            await refreshRoomDetail(roomId: rid)
        }
    }

    /// Batch preference update forwarding `prefs.update` to Go `corebridge` for full parity.
    public func updatePreferencesBatch(_ patch: [String: JSONValue]) async {
        _ = await bridge.dispatch(type: "prefs.update", payload: .object(patch))
        await refreshAllScopes(scopes: ["core", "settings"])
    }

    public func setHapticsEnabled(_ enabled: Bool) async {
        core.prefs.hapticsDisabled = !enabled
        _ = await bridge.dispatch(
            type: "prefs.setHaptics",
            payload: .object(["enabled": .bool(enabled)])
        )
        await refreshAllScopes(scopes: ["core", "settings"])
    }

    public func setComposerReturnSends(_ enabled: Bool) async {
        core.composerReturnSends = enabled
        core.prefs.composerReturnSends = enabled
        _ = await bridge.dispatch(
            type: "prefs.setComposerReturnSends",
            payload: .object(["enabled": .bool(enabled)])
        )
        await refreshAllScopes(scopes: ["core", "settings"])
    }

    // MARK: - Biometric Lock & ScenePhase

    public func setBiometricLock(_ enabled: Bool) async {
        core.prefs.biometricLock = enabled
        lockController.isEnabled = enabled
        if !enabled {
            lockController.recoverByDisablingLock()
            core.biometricLocked = false
        }
        _ = await bridge.dispatch(
            type: "prefs.setBiometric",
            payload: .object(["enabled": .bool(enabled)])
        )
        await refreshAllScopes(scopes: ["core", "settings"])
    }

    private func applyLockedStateLocally() {
        revokeAttachmentAccess()
        helpersController.invalidateReads()
        core.biometricLocked = true
        refreshWidgetSnapshots(showToast: false)
    }

    public func triggerLockNow() async {
        lockController.lockNow()
        core.prefs.biometricLock = true
        applyLockedStateLocally()
        await liveActivityController.endActivity()
        _ = await bridge.dispatch(
            type: "prefs.setBiometric",
            payload: .object(["enabled": .bool(true)])
        )
        _ = await bridge.dispatch(
            type: "lifecycle.setBiometricLocked",
            payload: .object(["locked": .bool(true)])
        )
    }

    /// Synchronously enforces an expired deferred biometric lock before any foreground
    /// entry point (deep link, APNs tap, shortcut, share, or `.inactive`) can dispatch into Go core.
    @discardableResult
    public func enforceDeferredBiometricLockIfNeeded() -> Bool {
        let locked = lockController.enforceTimeoutIfNeeded()
        guard locked else { return false }
        let needsCoreSync = !core.biometricLocked || workspaceLease != nil || !attachmentDownloads.transfers.isEmpty
        applyLockedStateLocally()
        if needsCoreSync {
            Task { [weak self] in
                guard let self else { return }
                await self.liveActivityController.endActivity()
                _ = await self.bridge.dispatch(
                    type: "lifecycle.setBiometricLocked",
                    payload: .object(["locked": .bool(true)])
                )
            }
        }
        return true
    }

    @discardableResult
    internal func enforceDeferredBiometricLockAndSync() async -> Bool {
        let locked = lockController.enforceTimeoutIfNeeded()
        guard locked else { return false }
        let needsCoreSync = !core.biometricLocked || workspaceLease != nil || !attachmentDownloads.transfers.isEmpty
        applyLockedStateLocally()
        if needsCoreSync {
            await liveActivityController.endActivity()
            _ = await bridge.dispatch(
                type: "lifecycle.setBiometricLocked",
                payload: .object(["locked": .bool(true)])
            )
        }
        return true
    }

    public func handleScenePhase(_ phase: ScenePhase) async {
        let wasCoreLocked = core.biometricLocked
        let shouldAutoUnlock = lockController.handleScenePhase(phase)
        if lockController.isLocked {
            applyLockedStateLocally()
        }
        switch phase {
        case .inactive:
            if lockController.isLocked && !wasCoreLocked {
                await liveActivityController.endActivity()
                _ = await bridge.dispatch(
                    type: "lifecycle.setBiometricLocked",
                    payload: .object(["locked": .bool(true)])
                )
            }
        case .background:
            let deferLock = lockController.isEnabled && lockController.timeout != .immediate && !lockController.isLocked
            if !lockController.isLocked {
                attachmentDownloads.enterBackground(store: self)
            }
            let suspendResp = await bridge.dispatch(
                type: "lifecycle.setSuspended",
                payload: .object([
                    "suspended": .bool(true),
                    "defer_lock": .bool(deferLock),
                ])
            )
            if suspendResp.data?.objectValue?["biometric_locked"]?.boolValue == true {
                lockController.lockNow()
                applyLockedStateLocally()
                await liveActivityController.endActivity()
            }
        case .active:
            attachmentDownloads.enterForeground()
            if lockController.isLocked {
                _ = await bridge.dispatch(
                    type: "lifecycle.setBiometricLocked",
                    payload: .object(["locked": .bool(true)])
                )
            }
            _ = await bridge.dispatch(
                type: "lifecycle.setSuspended",
                payload: .object(["suspended": .bool(false)])
            )
            if shouldAutoUnlock && launchConfig.wave2Destination != .lockOverlay {
                await attemptBiometricUnlock(allowPasscodeFallback: true)
            }
        default:
            break
        }
    }

    @discardableResult
    public func attemptBiometricUnlock(allowPasscodeFallback: Bool) async -> BiometricAuthOutcome {
        let reason = TownL10n.string("settings_lock_subtitle", language: languagePreference)
        let outcome = await lockController.unlock(reason: reason, allowDevicePasscode: allowPasscodeFallback)
        if outcome == .succeeded {
            core.biometricLocked = false
            _ = await bridge.dispatch(
                type: "lifecycle.setBiometricLocked",
                payload: .object(["locked": .bool(false)])
            )
            await refreshAllScopes(scopes: ["core", "rooms", "live", "library"])
            await flushDeepLinksIfReady()
            flushDeferredNotificationIfReady()
            drainPendingShareHandoffIfUnlocked()
            refreshWidgetSnapshots(showToast: false)
        }
        return outcome
    }

    public func recoverUnlockByDisablingLock() async {
        lockController.recoverByDisablingLock()
        core.prefs.biometricLock = false
        core.biometricLocked = false
        _ = await bridge.dispatch(
            type: "prefs.setBiometric",
            payload: .object(["enabled": .bool(false)])
        )
        _ = await bridge.dispatch(
            type: "lifecycle.setBiometricLocked",
            payload: .object(["locked": .bool(false)])
        )
        await refreshAllScopes(scopes: ["core", "rooms", "live", "library"])
        await flushDeepLinksIfReady()
    }

    // MARK: - Deep-Link Security Gate

    public func handleIncomingURL(_ url: URL) {
        handleIncomingDeepLink(url.absoluteString)
    }

    public func handleIncomingDeepLink(_ rawUri: String) {
        _ = enforceDeferredBiometricLockIfNeeded()
        let decision = deepLinkGate.offer(
            rawUri: rawUri,
            coreReady: started,
            biometricLocked: lockController.isLocked || core.biometricLocked
        )
        applyDeepLinkDecision(decision, rawUri: rawUri)
    }

    public func flushDeepLinksIfReady() async {
        _ = await enforceDeferredBiometricLockAndSync()
        let decision = deepLinkGate.flushIfReady(
            coreReady: started,
            biometricLocked: lockController.isLocked || core.biometricLocked,
            corePendingPairUri: core.pendingPairUri,
            corePendingDeepLink: core.pendingDeepLink
        )
        if !core.pendingPairUri.isEmpty && !lockController.isLocked {
            _ = await bridge.dispatch(type: "lifecycle.consumePendingPairUri")
            core.pendingPairUri = ""
        }
        if !core.pendingDeepLink.isEmpty && !lockController.isLocked {
            _ = await bridge.dispatch(type: "lifecycle.consumePendingDeepLink")
            core.pendingDeepLink = ""
        }
        applyDeepLinkDecision(decision, rawUri: nil)
    }

    public func confirmPendingPair() async {
        _ = await enforceDeferredBiometricLockAndSync()
        guard let confirmed = deepLinkGate.confirmPendingPair(biometricLocked: lockController.isLocked || core.biometricLocked) else {
            return
        }
        if confirmed.isRelayUri {
            await pairWithRelayUri(confirmed.rawUri)
        } else {
            await pairWithUri(confirmed.rawUri, allowPlainHttp: false)
        }
    }

    public func cancelPendingPair() {
        deepLinkGate.cancelPendingPair()
    }

    private func applyDeepLinkDecision(_ decision: DeepLinkGateDecision, rawUri: String?) {
        switch decision {
        case .ignored, .stashed:
            break
        case .invalidPairLink:
            bannerError = TownL10n.string("connect_pair_link_invalid", language: languagePreference)
            showToast(TownL10n.string("connect_pair_link_invalid", language: languagePreference), isError: true)
        case .stagePairConfirmation:
            bannerError = nil
        case .routeNonPair(_, let destination):
            switch destination {
            case .approvals:
                selectTab(.live)
            case .room(let roomId):
                selectTab(.rooms)
                Task { await openRoom(roomId) }
            case .helpers:
                openHelpers()
            case .helper(let helperId):
                openHelperDetail(helperId)
            case .search(let query):
                openGlobalSearch(initialQuery: query, fromLibrary: false)
            case .document(let docId):
                openDocumentReader(docId: docId, title: "", fromLibraryStack: false)
            case .terminals:
                openTerminals()
            case .workspace(let cwd):
                openWorkspaceBrowser(initialCwd: cwd)
            case .voice(let roomId):
                Task { await startVoiceCall(roomId: roomId) }
            case .quickTalk:
                openQuickTalk()
            case .briefing:
                openBriefing()
            case .worldRadio:
                openWorldRadio()
            case .pinnedCards, .widget:
                openPinnedCards()
            case .settings(let section):
                if let section {
                    openSettingsDetail(section)
                } else {
                    openMoreSettings()
                }
            case .share(let shareUri):
                handleIncomingShareDeepLink(shareUri)
            case .pair, .none:
                break
            }
            if let rawUri {
                Task { _ = await bridge.dispatch(type: "lifecycle.openUrl", payload: .object(["url": .string(rawUri)])) }
            }
        }
    }

    // MARK: - Existing Wave 1 Actions

    public func approvePendingDecision(_ pending: PendingDecisionDTO) async {
        let resp = await bridge.dispatch(
            type: "rooms.decideCard",
            payload: .object([
                "room_id": .string(pending.roomId),
                "decision_id": .string(pending.card.decisionId),
                "decision": .string("approve"),
                "expected_version": .integer(pending.card.version),
            ])
        )
        if resp.ok {
            showToast(TownL10n.string("chat_approval_approved_toast", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? "Action failed", isError: true)
        }
        await refreshAllScopes()
    }

    public func markRoomRead(_ roomId: String) async {
        guard let workspace = currentWorkspace else { return }
        await markRoomRead(roomId, workspace: workspace)
    }

    func markRoomRead(_ roomId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.markRead",
            payload: .object(["room_id": .string(roomId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("rooms_marked_read_toast", language: languagePreference))
        }
        await refreshAllScopes()
    }

    func runInstantReplayProjection(
        _ input: ReplayInputDTO = InstantReplayHelper.sampleReconnectReplayInput(),
        workspace: WorkspaceLease
    ) async throws -> ReplayRunDTO {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else {
            throw NSError(
                domain: "LingerSettingsDepth",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Workspace changed"]
            )
        }
        let data = try CoreBridgeCodec.encoder.encode(input)
        let jsonValue = try CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)
        let resp = await dispatchWorkspace(type: "replay.project", payload: jsonValue, workspace: workspace)
        guard workspace === currentWorkspace else {
            throw NSError(
                domain: "LingerSettingsDepth",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Workspace changed"]
            )
        }
        guard resp.ok, let payload = resp.data else {
            throw NSError(
                domain: "LingerSettingsDepth",
                code: 1,
                userInfo: [
                    NSLocalizedDescriptionKey: CoreErrorSanitizer.sanitize(resp.message) ?? resp.message ?? "Action failed",
                ]
            )
        }
        return try payload.decode(ReplayRunDTO.self)
    }

    public func runLiveCoreHealthCheck() async {
        let before = await bridge.diagnostics()
        let ping = await bridge.dispatch(
            type: "i18n.format",
            payload: .object(["key": .string("app.name")])
        )
        let snap = await bridge.snapshot(scopes: ["core", "settings"])
        let after = await bridge.diagnostics()
        diagnostics = after

        let passed = ping.ok && snap.ok && after.dispatchCount > before.dispatchCount && after.snapshotCount > before.snapshotCount
        lastHealthCheckPassed = passed
        if passed {
            showToast(TownL10n.string("more_refreshed_toast", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(ping.message ?? snap.message) ?? "Health check failed", isError: true)
        }
        await refreshAllScopes()
    }

    public func clearBannerError() {
        bannerError = nil
        Task { _ = await bridge.dispatch(type: "lifecycle.clearError") }
    }

    public func showToast(
        _ message: String,
        isError: Bool = false,
        actionLabel: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        toastMessage = message
        toastIsError = isError
        toastActionLabel = actionLabel
        toastAction = onAction
    }

    public func dismissToast() {
        toastMessage = nil
        toastActionLabel = nil
        toastAction = nil
    }

    // MARK: - Core Event Stream & Helpers

    private func startEventLoop() {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            guard let self else { return }
            let stream = await self.bridge.eventStream()
            for await envelope in stream {
                if Task.isCancelled { break }
                let wasLocked = self.lockController.isLocked
                let lockedNow = await self.enforceDeferredBiometricLockAndSync()
                let newlyLocked = !wasLocked && lockedNow
                let isLockedNow = lockedNow || self.lockController.isLocked || self.core.biometricLocked
                switch envelope.type {
                case "snapshot.changed":
                    if newlyLocked || isLockedNow {
                        self.refreshWidgetSnapshots(showToast: false)
                        continue
                    }
                    let generation = self.hubGeneration
                    let legacyDirty = envelope.data?.objectValue?["dirty"]?.arrayValue?.compactMap(\.stringValue) ?? []
                    let helpersDirty = envelope.dirty?.contains("helpers") == true || legacyDirty.contains("helpers")
                    await self.refreshAllScopes(willLoadHelpers: helpersDirty)
                    guard generation == self.hubGeneration else { continue }
                    // Native OnNotify invalidates many scopes together. helpers.detail can
                    // fetch messages and notify again, so only reread the local list here.
                    if helpersDirty {
                        await self.helpersController.loadHelpers()
                    }
                    guard generation == self.hubGeneration else { continue }
                    if let activeRoom = self.activeOpenRoomId {
                        await self.refreshRoomDetail(roomId: activeRoom)
                    }
                    await self.handleWave5DirtyScopes(legacyDirty)
                    await self.handleWave6DirtyScopes(legacyDirty.filter { $0 != "helpers" })
                    await self.handleWave7DirtyScopes(legacyDirty)
                case "attachment.progress":
                    if let progress = try? envelope.data?.decode(AttachmentProgress.self) {
                        if !isLockedNow || progress.code == "BIOMETRIC_LOCKED" {
                            self.attachmentDownloads.accept(progress, store: self)
                        }
                    }
                case "terminals.output":
                    if isLockedNow { continue }
                    self.handleWave7TerminalOutputEvent(envelope.data)
                case "message.retracted":
                    if isLockedNow { continue }
                    self.handleMessageRetractedEvent(envelope.data)
                case "edge.stream":
                    if isLockedNow { continue }
                    self.handleEdgeStreamEvent(envelope.data)
                case "route.changed":
                    if newlyLocked || isLockedNow {
                        self.refreshWidgetSnapshots(showToast: false)
                        continue
                    }
                    if let ev = try? envelope.data?.decode(RouteEventDTO.self),
                       ev.kind == "upgrade",
                       ev.reason == "try_lan_upgrade"
                    {
                        self.showToast(
                            TownL10n.format("route_lan_upgraded_toast", language: self.languagePreference, max(0, ev.rttMs))
                        )
                    }
                    await self.refreshAllScopes(scopes: ["core", "settings"])
                case "nav.replace":
                    if isLockedNow { continue }
                    if let path = envelope.data?.objectValue?["path"]?.stringValue, path == "/more/connect" {
                        self.route = .connect
                    } else if let tabIdx = envelope.data?.objectValue?["tab"]?.intValue,
                              let tab = RootTab(rawValue: Int(tabIdx))
                    {
                        self.activeTab = tab
                        self.route = .main(tab)
                    }
                default:
                    if isLockedNow { continue }
                    self.diagnostics = await self.bridge.diagnostics()
                }
            }
        }
    }

    private func probeNativeExtensions() {
        let guardrail = SystemThermalGuardrail(maxMemoryLimitMB: 1024)
        let snapshot = guardrail.currentSnapshot()
        extensionsStatus = NativeExtensionsStatus(
            pocketHandoffAttributesType: PocketHandoffAttributesPayload.attributesTypeName,
            edgeThermalState: snapshot.thermalState.rawValue,
            edgeMemoryBudgetMB: snapshot.memoryLimitMB
        )
    }

    private static func defaultCoreDirectoryExists() -> Bool {
        let fm = FileManager.default
        guard let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return false
        }
        var isDir: ObjCBool = false
        let url = appSupport.appendingPathComponent("linger-core", isDirectory: true)
        return fm.fileExists(atPath: url.path, isDirectory: &isDir) && isDir.boolValue
    }

    private static func deviceDisplayName() -> String {
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty || name.lowercased() == "localhost" {
            return UIDevice.current.model
        }
        return name
    }

    private func prepareCoreDirectories() -> (dataDir: String, cacheDir: String) {
        let fm = FileManager.default
        let appSupport = (try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? fm.temporaryDirectory
        var dataURL = appSupport.appendingPathComponent("linger-core", isDirectory: true)
        let cacheURL = fm.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("linger-core-cache", isDirectory: true)
            ?? fm.temporaryDirectory.appendingPathComponent("linger-core-cache", isDirectory: true)

        try? fm.createDirectory(at: dataURL, withIntermediateDirectories: true)
        try? fm.createDirectory(at: cacheURL, withIntermediateDirectories: true)

        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dataURL.setResourceValues(values)

        return (dataURL.path, cacheURL.path)
    }
}
