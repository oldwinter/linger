import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerEdgeBridge
import LingerPocketHandoff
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
@MainActor
@Observable
public final class LingerAppStore {
    public var activeTab: RootTab
    public var interfaceMode: InterfaceMode
    public var themePreference: AppThemePreference
    public var languagePreference: AppLanguagePreference
    public var core: CoreScopeDTO = CoreScopeDTO()
    public var roomsScope: RoomsScopeDTO = RoomsScopeDTO()
    public var liveScope: LiveScopeDTO = LiveScopeDTO()
    public var libraryScope: LibraryScopeDTO = LibraryScopeDTO()
    public var diagnostics: CoreBridgeDiagnostics = CoreBridgeDiagnostics()
    public var extensionsStatus: NativeExtensionsStatus = NativeExtensionsStatus()
    public var toastMessage: String?
    public var toastIsError: Bool = false
    public var isStarting: Bool = false
    public var startupError: String?
    public var lastHealthCheckPassed: Bool?
    public var activeShowcaseSheet: Wave1ShowcaseSection
    public var autoplayDemo: Bool { launchConfig.autoplayDemo }

    private let bridge: any CoreBridgeClient
    private let launchConfig: LaunchConfiguration
    private var started = false
    private var eventTask: Task<Void, Never>?

    public init(
        bridge: any CoreBridgeClient = CoreBridgeRuntime(),
        launchConfig: LaunchConfiguration = .parse()
    ) {
        self.bridge = bridge
        self.launchConfig = launchConfig
        self.activeTab = launchConfig.initialTab
        self.interfaceMode = launchConfig.initialMode
        self.themePreference = launchConfig.initialTheme ?? .system
        self.languagePreference = launchConfig.initialLanguage ?? .system
        self.activeShowcaseSheet = launchConfig.showcase
    }

    public func ensureStarted(systemDark: Bool) async {
        guard !started else { return }
        started = true
        isStarting = true
        defer { isStarting = false }

        _ = TownFontRegistry.registerBundledFonts()
        probeNativeExtensions()

        let dirs = prepareCoreDirectories()
        let config = StartConfigDTO(
            dataDir: dirs.dataDir,
            cacheDir: dirs.cacheDir,
            appVersion: "0.1.0",
            versionCode: 1,
            platform: "ios",
            deviceName: "iPhone",
            locale: languagePreference.resolvedCode,
            isDark: systemDark,
            autoConnect: false,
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
        } catch {
            startupError = error.localizedDescription
            showToast(error.localizedDescription, isError: true)
        }
    }

    public func refreshAllScopes() async {
        let resp = await bridge.snapshot(scopes: ["core", "rooms", "live", "library"])
        if resp.ok {
            if let decodedCore = resp.decodeScope(CoreScopeDTO.self, forKey: "core") {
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
                }
            }
            if let decodedRooms = resp.decodeScope(RoomsScopeDTO.self, forKey: "rooms") {
                roomsScope = decodedRooms
            }
            if let decodedLive = resp.decodeScope(LiveScopeDTO.self, forKey: "live") {
                liveScope = decodedLive
            }
            if let decodedLibrary = resp.decodeScope(LibraryScopeDTO.self, forKey: "library") {
                libraryScope = decodedLibrary
            }
        }
        diagnostics = await bridge.diagnostics()
    }

    public func setTheme(_ next: AppThemePreference) async {
        themePreference = next
        _ = await bridge.dispatch(
            type: "prefs.setTheme",
            payload: .object(["theme": .string(next.rawValue)])
        )
        await refreshAllScopes()
    }

    public func setLanguage(_ next: AppLanguagePreference) async {
        languagePreference = next
        _ = await bridge.dispatch(
            type: "prefs.setLanguage",
            payload: .object(["language": .string(next.rawValue)])
        )
        await refreshAllScopes()
    }

    public func setInterfaceMode(_ next: InterfaceMode) {
        interfaceMode = next
        let visible = RootTab.visibleBottomTabs(simpleMode: next == .simple, active: activeTab)
        if !visible.contains(activeTab) {
            activeTab = .rooms
        }
    }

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
            showToast(resp.message ?? "Action failed", isError: true)
        }
        await refreshAllScopes()
    }

    public func markRoomRead(_ roomId: String) async {
        let resp = await bridge.dispatch(
            type: "rooms.markRead",
            payload: .object(["room_id": .string(roomId)])
        )
        if resp.ok {
            showToast(TownL10n.string("rooms_marked_read_toast", language: languagePreference))
        }
        await refreshAllScopes()
    }

    public func runLiveCoreHealthCheck() async {
        let before = await bridge.diagnostics()
        let ping = await bridge.dispatch(
            type: "i18n.format",
            payload: .object(["key": .string("app.name")])
        )
        let snap = await bridge.snapshot(scopes: ["core", "rooms", "live", "library"])
        let after = await bridge.diagnostics()
        diagnostics = after

        let passed = ping.ok && snap.ok && after.dispatchCount > before.dispatchCount && after.snapshotCount > before.snapshotCount
        lastHealthCheckPassed = passed
        if passed {
            showToast(TownL10n.string("more_refreshed_toast", language: languagePreference))
        } else {
            showToast(ping.message ?? snap.message ?? "Health check failed", isError: true)
        }
        await refreshAllScopes()
    }

    public func showToast(_ message: String, isError: Bool = false) {
        toastMessage = message
        toastIsError = isError
    }

    public func dismissToast() {
        toastMessage = nil
    }

    public var totalPendingCount: Int {
        max(core.pendingDecisionCount + core.blockedTerminalCount, liveScope.pendingDecisions.count + liveScope.blockedTerminals.count)
    }

    public func avatarSpec(forActorId actorId: String, fallbackSeed: String) -> TownAvatarSpec {
        let resolved = roomsScope.actorAvatars[actorId]
            ?? liveScope.actorAvatars[actorId]
            ?? libraryScope.actorAvatars[actorId]
        return TownAvatarSpec.from(
            figure: resolved?.figure,
            bgHex: resolved?.bgHex,
            fallbackSeed: fallbackSeed
        )
    }

    private func startEventLoop() {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            guard let self else { return }
            let stream = await self.bridge.eventStream()
            for await envelope in stream {
                if Task.isCancelled { break }
                if envelope.type == "snapshot.changed" {
                    await self.refreshAllScopes()
                } else {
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
