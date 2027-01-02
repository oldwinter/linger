import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench root shell routing between ConnectView and the adaptive
/// compact/split workspace shell, overlaid with Mode Preview bar, Offline/Expired banners,
/// Host Switcher, Deep-Link Pair Confirmation, and Biometric Privacy/Lock cover.
public struct RootShellView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var resolvedDark: Bool {
        store.themePreference.isDark(systemColorScheme: systemColorScheme)
    }

    private var colors: TownColors {
        TownColors.resolved(isDark: resolvedDark)
    }

    private var showLockCover: Bool {
        store.lockController.isLocked || store.lockController.isPrivacyShieldVisible
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                if store.shouldShowSessionExpiredBanner {
                    SessionExpiredRecoveryBanner(
                        onRePair: { store.openConnect(returnTo: store.route) },
                        onReconnect: { Task { await store.reconnectActiveHost() } }
                    )
                } else if store.shouldShowOfflineBanner {
                    OfflineWorkspaceBanner(
                        hostName: store.headerHostLabel,
                        isReconnecting: store.effectivePhase == "reconnecting" || store.effectivePhase == "connecting",
                        busy: store.isRefreshing,
                        onReconnect: { Task { await store.reconnectActiveHost() } },
                        onSwitchHost: { store.showHostSwitcher = true }
                    )
                }

                Group {
                    if store.route == .connect {
                        ConnectView(store: store)
                    } else if horizontalSizeClass == .regular {
                        regularSplitShell
                    } else {
                        compactBottomBarShell
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            if store.route != .connect && !showLockCover && !store.voiceController.isScreenPresented {
                let showMinVoice = store.voiceController.hasLiveMinimizedCall
                let showRadioMini = store.worldRadioController.shouldShowMiniBar
                    && !store.isCurrentlyOnWorldRadioScreen()
                if showMinVoice || showRadioMini {
                    let bottomInset: CGFloat = (horizontalSizeClass == .regular
                        || !store.chatNavigationPath.isEmpty
                        || !store.liveNavigationPath.isEmpty
                        || !store.workNavigationPath.isEmpty
                        || !store.libraryNavigationPath.isEmpty
                        || !store.moreNavigationPath.isEmpty) ? 14 : 64
                    VStack(spacing: 8) {
                        if showMinVoice {
                            MinimizedVoiceBar(store: store)
                        }
                        if showRadioMini {
                            WorldRadioMiniPlayerBar(store: store)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, bottomInset)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .zIndex(20)
                }
            }

            if let toast = store.toastMessage, !showLockCover {
                TownToastBar(
                    message: toast,
                    isError: store.toastIsError,
                    actionLabel: store.toastActionLabel,
                    onAction: store.toastAction
                ) {
                    store.dismissToast()
                }
                .padding(.horizontal, 16)
                .padding(.bottom, toastBottomInset)
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }

            if showLockCover {
                BiometricLockOverlay(
                    isLocked: store.lockController.isLocked,
                    availability: store.lockController.availability,
                    isAuthenticating: store.lockController.isAuthenticating,
                    error: store.lockController.lastError,
                    onUnlockBiometric: {
                        Task { _ = await store.attemptBiometricUnlock(allowPasscodeFallback: true) }
                    },
                    onUnlockPasscode: {
                        Task { _ = await store.attemptBiometricUnlock(allowPasscodeFallback: true) }
                    },
                    onDismissError: {
                        store.lockController.clearError()
                    },
                    onRecoverDisableLock: {
                        Task { await store.recoverUnlockByDisablingLock() }
                    }
                )
                .transition(.opacity)
                .zIndex(100)
            }
        }
        .environment(\.townColors, colors)
        .environment(\.townLanguage, store.languagePreference)
        .environment(\.interfaceLayoutPolicy, store.layoutPolicy)
        .preferredColorScheme(store.themePreference.preferredColorScheme)
        .sheet(isPresented: $store.showHostSwitcher) {
            HostSwitcherSheet(store: store) {
                store.showHostSwitcher = false
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, store.languagePreference)
            .environment(\.interfaceLayoutPolicy, store.layoutPolicy)
        }
        .sheet(isPresented: $store.showModePicker) {
            InterfaceModeSheet(
                currentChoice: store.interfaceMode,
                onChoose: { store.setInterfaceMode($0) },
                onDismiss: { store.showModePicker = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, store.languagePreference)
            .environment(\.interfaceLayoutPolicy, store.layoutPolicy)
        }
        .sheet(
            isPresented: Binding(
                get: { !showLockCover && store.pendingPairConfirmation != nil },
                set: { if !$0 { store.cancelPendingPair() } }
            )
        ) {
            if let pending = store.pendingPairConfirmation {
                DeepLinkPairConfirmSheet(
                    pending: pending,
                    activeHost: store.activeHostProfile,
                    busy: store.isBusy,
                    onConfirm: { Task { await store.confirmPendingPair() } },
                    onDismiss: { store.cancelPendingPair() }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, store.languagePreference)
            }
        }
        .fullScreenCover(isPresented: $store.showGlobalSearchModal) {
            GlobalSearchView(
                store: store,
                initialQuery: store.globalSearchInitialQuery,
                isModal: true,
                onClose: { store.showGlobalSearchModal = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, store.languagePreference)
        }
        .fullScreenCover(
            isPresented: Binding(
                get: { !showLockCover && store.voiceController.isScreenPresented },
                set: { presented in
                    if !presented && store.voiceController.isScreenPresented {
                        store.voiceController.minimize()
                    }
                }
            )
        ) {
            VoiceCallView(store: store)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, store.languagePreference)
        }
        .sheet(
            isPresented: Binding(
                get: { !showLockCover && store.companionSurfacesController.quickTalkOpen },
                set: { presented in
                    if !presented && store.companionSurfacesController.quickTalkOpen {
                        store.companionSurfacesController.dismissQuickTalk()
                    }
                }
            )
        ) {
            QuickTalkSheetView(store: store)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, store.languagePreference)
        }
        .sheet(
            isPresented: Binding(
                get: { !showLockCover && store.pendingSharePayload != nil },
                set: { presented in
                    if !presented, let payload = store.pendingSharePayload {
                        store.discardSharePayload(payload)
                    }
                }
            )
        ) {
            if let payload = store.pendingSharePayload {
                ShareIntakeSheetView(
                    payload: payload,
                    onSendToChat: { store.importSharePayloadToChat($0) },
                    onSaveToLibrary: { store.importSharePayloadToLibrary($0) },
                    onDiscard: { store.discardSharePayload($0) }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, store.languagePreference)
            }
        }
        .onChange(of: systemColorScheme) { _, nextScheme in
            store.setSystemDark(nextScheme == .dark)
        }
        .task {
            await store.ensureStarted(systemDark: systemColorScheme == .dark)
            #if DEBUG
            if store.autoplayWave9 {
                await runWave9AutoplayWalkthrough()
            } else if store.autoplayWave8 {
                await runWave8AutoplayWalkthrough()
            } else if store.autoplayWave7 {
                await runWave7AutoplayWalkthrough()
            } else if store.autoplayWave6 {
                await runWave6AutoplayWalkthrough()
            } else if store.autoplayWave5 {
                await runWave5AutoplayWalkthrough()
            } else if store.autoplayWave4 {
                await runWave4AutoplayWalkthrough()
            } else if store.autoplayWave3 {
                await runWave3AutoplayWalkthrough()
            } else if store.autoplayWave2 {
                await runWave2AutoplayWalkthrough()
            } else if store.autoplayDemo {
                await runAutoplayWalkthrough()
            }
            #endif
        }
    }

    #if DEBUG
    private func runWave9AutoplayWalkthrough() async {
        // 1. More Hub -> enter desktop-sourced blue-white Settings cover
        store.activeTab = .more
        store.route = .main(.more)
        store.moreSubPage = .home
        try? await Task.sleep(for: .milliseconds(1100))

        store.moreSubPage = .settings
        store.refreshDiskCacheSizeNow()
        try? await Task.sleep(for: .milliseconds(1400))

        // 2. Search for a collapsed tool ("Push" or its localized zh-Hans equivalent) -> ONLY matching items surface from collapsed group -> open it!
        let searchTerm = store.languagePreference == .zhHans ? "\u{63A8}\u{9001}" : "Push"
        store.settingsSearchQuery = searchTerm
        try? await Task.sleep(for: .milliseconds(1500))
        store.openSettingsDetail(.pushNotifications)
        await store.settingsDepthController.loadPushState()
        try? await Task.sleep(for: .milliseconds(1400))

        // Sync Live Activity grant via real Go corebridge C-ABI, then toggle back & clear search to restore collapsed state
        await store.syncLiveActivityGrantNow()
        try? await Task.sleep(for: .milliseconds(1100))
        store.dismissToast()
        store.popMoreNavigation()
        store.settingsSearchQuery = ""
        try? await Task.sleep(for: .milliseconds(900))

        // 3. Toggle Dark -> Light and Language zh-Hans -> EN -> zh-Hans while preserving Settings context
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setLanguage(.en)
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setLanguage(.zhHans)
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(900))

        // 4. Open iOS Extensions Hub (Live Activity, Widgets, Action Button, EdgeBridge, Share)
        store.openSettingsDetail(.iosExtensions)
        await store.companionSurfacesController.loadPinnedCards(refresh: false)
        store.refreshWidgetSnapshots(showToast: false)
        try? await Task.sleep(for: .milliseconds(1500))
        store.popMoreNavigation()

        // 5. Open Connection & Diagnostics -> probe hosts
        store.moreSubPage = .connection
        store.seedMultiHostDemoFixtures()
        try? await Task.sleep(for: .milliseconds(1200))
        await store.probeAllHosts()
        try? await Task.sleep(for: .milliseconds(1000))
        store.dismissToast()
        store.moreSubPage = .home

        // 6. Seamless 5-domain grand finale tour: Rooms -> Live Ops -> Work -> Library -> More
        store.selectTab(.rooms)
        try? await Task.sleep(for: .milliseconds(1000))
        store.selectTab(.live)
        try? await Task.sleep(for: .milliseconds(1000))
        store.openWorkTab(segment: .issues)
        try? await Task.sleep(for: .milliseconds(1000))
        store.openLibraryTab(.docs)
        try? await Task.sleep(for: .milliseconds(1000))
        store.selectTab(.more)
        store.moreSubPage = .settings
        try? await Task.sleep(for: .milliseconds(1000))
    }

    private func runWave8AutoplayWalkthrough() async {
        // 1. Open Weekly Product Report room -> tap coral Voice button -> Live Voice + captions
        store.syncWave8ControllersWithCurrentScope()
        store.activeTab = .rooms
        store.route = .main(.rooms)
        await store.openRoom(Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(1300))

        await store.startVoiceCall(roomId: Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(2400))
        store.voiceController.endCall(notifyBackend: true)
        store.popCurrentRoom()
        try? await Task.sleep(for: .milliseconds(900))

        // 2. Open QuickTalk from Rooms -> review transcription -> send & show reply
        let qtDraft = TownL10n.string("ios_demo_w8_quicktalk_transcript", language: store.languagePreference)
        store.openQuickTalk(prefill: qtDraft, defaultRoomId: Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(1500))
        await store.companionSurfacesController.submitQuickTalkText(qtDraft)
        try? await Task.sleep(for: .milliseconds(1800))
        store.companionSurfacesController.dismissQuickTalk()
        try? await Task.sleep(for: .milliseconds(700))

        // 3. Switch to Morning Briefing -> load & play chapter audio
        store.openBriefing()
        await store.companionSurfacesController.loadBriefingLatest(force: true)
        try? await Task.sleep(for: .milliseconds(1400))
        await store.companionSurfacesController.selectBriefingChapter(0, autoPlay: true)
        try? await Task.sleep(for: .milliseconds(1900))
        _ = store.companionSurfacesController.pauseBriefingForAudioFocus()
        store.popMoreNavigation()
        try? await Task.sleep(for: .milliseconds(600))

        // 4. Switch to World Radio -> tune station, favorite, set Sleep Timer -> navigate back to show cross-tab Mini Bar
        store.openWorldRadio()
        await store.worldRadioController.ensureInitialized(isSystemDark: resolvedDark)
        store.worldRadioController.activateDemoPlayback(
            icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: store.languagePreference)
        )
        if let st = store.worldRadioController.currentStation,
           !store.worldRadioController.prefs.isFavorited(st)
        {
            await store.worldRadioController.toggleFavorite(st)
        }
        store.worldRadioController.setSleepTimerMinutes(15)
        try? await Task.sleep(for: .milliseconds(2200))

        store.popMoreNavigation()
        store.selectTab(.rooms)
        try? await Task.sleep(for: .milliseconds(1500))

        // 5. Start Live Voice while World Radio is playing -> proves automatic audio-focus pause!
        await store.startVoiceCall(roomId: Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(2000))
        store.voiceController.minimize()
        try? await Task.sleep(for: .milliseconds(1600))
        store.voiceController.endCall(notifyBackend: true)
        store.dismissToast()
        try? await Task.sleep(for: .milliseconds(600))

        // 6. Open Pinned Cards wall -> toggle Dark / Light theme symmetry
        store.openPinnedCards()
        await store.companionSurfacesController.loadPinnedCards(refresh: true)
        try? await Task.sleep(for: .milliseconds(1800))
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1600))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1100))
    }

    private func runWave7AutoplayWalkthrough() async {
        // 1. Library Files-first root (empty Recent Docs before any file is opened in this session)
        store.syncWave7ControllersWithCurrentScope()
        await store.docsController.loadTree(view: .my, force: true)
        await store.workController.refreshAll()
        await store.helpersController.loadHelpers(refresh: false)
        store.openLibraryTab(.docs)
        try? await Task.sleep(for: .milliseconds(1500))

        // 2. Open full Chinese Markdown document -> inspect reader -> return to Library
        store.openDocumentReader(docId: Wave7DemoFixtures.docReviewId, title: "", fromLibraryStack: true)
        try? await Task.sleep(for: .milliseconds(1800))
        store.popLibraryNavigation()
        try? await Task.sleep(for: .milliseconds(1200))

        // 3. Demonstrate Recent Docs privacy & version-consistency:
        //    matched PNG renders thumbnail while version-mismatched PNG falls back to file-type icon
        store.docsController.seedDemoRecentShowcase()
        try? await Task.sleep(for: .milliseconds(1800))

        // 4. Unified '+' menu flow: create new Markdown note, save & open in Document Reader
        let newNoteTitle = TownL10n.string("ios_demo_w7_autoplay_note_title", language: store.languagePreference)
        if let created = await store.docsController.createDocument(
            title: newNoteTitle,
            initialContent: TownL10n.string("ios_demo_w7_doc_review_body", language: store.languagePreference)
        ) {
            store.openDocumentReader(docId: created.id, title: created.title, fromLibraryStack: true)
            try? await Task.sleep(for: .milliseconds(1600))
            store.dismissToast()
            store.popLibraryNavigation()
            try? await Task.sleep(for: .milliseconds(900))
        }

        // 5. Global Search across Messages, Documents, Work, and Helpers -> jump directly to hit
        let q = TownL10n.string("ios_demo_w7_autoplay_search_query", language: store.languagePreference)
        store.openGlobalSearch(initialQuery: q, fromLibrary: true)
        await store.globalSearchController.runImmediateSearch(q)
        try? await Task.sleep(for: .milliseconds(1800))
        if let firstDocHit = store.globalSearchController.allSections.first(where: { $0.group == .documents })?.hits.first
            ?? store.globalSearchController.allSections.first?.hits.first
        {
            await store.handleSearchHitSelection(firstDocHit, dismissModal: false)
            try? await Task.sleep(for: .milliseconds(1500))
        }

        // 6. Terminals Pocket Command Center -> inspect active terminal -> Raw vs Conversation View
        store.openTerminals()
        await store.terminalsController.loadList(pullToRefresh: true)
        try? await Task.sleep(for: .milliseconds(1500))

        store.openTerminalDetail(
            address: Wave7DemoFixtures.terminalCodexAddress,
            computerId: store.terminalsController.selectedComputerId,
            preferConversation: false
        )
        await store.terminalsController.openDetail(
            address: Wave7DemoFixtures.terminalCodexAddress,
            computerId: store.terminalsController.selectedComputerId,
            preferConversation: false
        )
        try? await Task.sleep(for: .milliseconds(1700))

        // Switch to PR #1597 Conversation View (collapsible tool calls) + take control & send prompt
        store.terminalsController.detailViewMode = .conversation
        try? await Task.sleep(for: .milliseconds(1800))
        if store.terminalsController.detailObserve {
            await store.terminalsController.toggleControl()
        }
        await store.terminalsController.sendPrompt(overrideText: "y")
        try? await Task.sleep(for: .milliseconds(1500))

        // 7. Toggle Dark -> Light -> Dark demonstrating Graphite Workbench theme parity
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1700))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1100))
    }

    private func runWave6AutoplayWalkthrough() async {
        // 1. More Hub showing My Helpers (overlapping 81-music faces) + Tasks & Automations
        store.syncWave6ControllersWithCurrentScope()
        await store.workController.refreshAll()
        await store.helpersController.loadHelpers(refresh: false)
        store.activeTab = .more
        store.route = .main(.more)
        store.moreSubPage = .home
        try? await Task.sleep(for: .milliseconds(1600))

        // 2. Open Tasks & Automations -> Issues tab -> switch to Automations tab
        store.openWorkTab(segment: .issues)
        try? await Task.sleep(for: .milliseconds(1600))
        store.selectWorkSegment(.routines)
        try? await Task.sleep(for: .milliseconds(1600))

        // 3. Open Automation Editor, make an edit, then cancel without saving (verifying zero persisted changes)
        if let firstRoutine = store.workController.routines.first {
            store.presentEditRoutineEditor(firstRoutine)
            try? await Task.sleep(for: .milliseconds(1800))
            store.dismissRoutineEditorWithoutSaving()
            try? await Task.sleep(for: .milliseconds(900))
        }

        // 4. Open Weekly Report Chat -> long-press assistant reply -> Draft Automation (empty instruction privacy redline)
        store.activeTab = .rooms
        store.route = .main(.rooms)
        await store.openRoom(Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(1200))
        store.debugRoutineMessageId = Wave3DemoFixtures.weeklySummaryMessageId
        try? await Task.sleep(for: .milliseconds(2100))
        store.debugRoutineMessageId = "__dismiss__"
        try? await Task.sleep(for: .milliseconds(600))

        // 5. Return to Automations -> apply room filter -> open Automation Detail & Run History
        store.openWorkTab(segment: .routines)
        store.workController.setRoutineRoomFilter(Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(1000))
        if let digest = store.workController.routines.first(where: { $0.id == Wave6DemoFixtures.routineDigestId }) {
            await store.workController.openRoutineDetail(digest)
            store.workPresentedRoutineDetailId = digest.id
            try? await Task.sleep(for: .milliseconds(1800))

            if let runWithSource = store.workController.routineRunsById[digest.id]?.first(where: { $0.hasExplicitSourceMessage }) {
                // 6. FIRST jump from Automation Run History -> exact source message #2 highlighted!
                _ = await store.openRoutineRunSource(routine: digest, run: runWithSource)
                try? await Task.sleep(for: .milliseconds(1900))

                // 7. Return -> Automation filter + detail + run history preserved!
                store.popWorkNavigation()
                try? await Task.sleep(for: .milliseconds(1500))

                // 8. SECOND jump to exact same source message -> highlight fires a second time!
                _ = await store.openRoutineRunSource(routine: digest, run: runWithSource)
                try? await Task.sleep(for: .milliseconds(1900))

                // 9. Return and dismiss detail
                store.popWorkNavigation()
                try? await Task.sleep(for: .milliseconds(900))
            }
            store.workPresentedRoutineDetailId = nil
        }

        // 10. Pocket Notes tab
        store.selectWorkSegment(.pocket)
        try? await Task.sleep(for: .milliseconds(1500))

        // 11. Helpers List -> Helper Detail (Goal + Pending Decision + Materials)
        store.openHelpers()
        try? await Task.sleep(for: .milliseconds(1700))
        store.openHelperDetail(Wave6DemoFixtures.helperGoalId)
        try? await Task.sleep(for: .milliseconds(1800))

        // 12. Toggle Dark -> Light -> Dark demonstrating Graphite Workbench theme parity
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1700))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1200))
    }

    private func runWave5AutoplayWalkthrough() async {
        // 1. Live Ops Overview showing all 4 status buckets + real tab counts
        store.activeTab = .live
        store.route = .main(.live)
        store.liveSubTab = .overview
        store.liveScope = store.enrichWave5LiveScope(store.liveScope)
        await store.opsController.refreshAgents(silent: true)
        await store.opsController.refreshCompute(silent: true)
        try? await Task.sleep(for: .milliseconds(1600))

        // 2. Apply Status + Room filter on Live Overview
        store.updateLiveFilter { filter in
            filter.roomIdFilter = Wave3DemoFixtures.weeklyRoomId
            filter.statusFilter = .inProgress
        }
        try? await Task.sleep(for: .milliseconds(1500))

        // 3. FIRST Source Message Jump -> highlights exact source message #2 in Weekly Product Report
        let anchorId = "run_\(Wave5DemoFixtures.activeRunId)"
        let source = MessageSource(roomId: Wave3DemoFixtures.weeklyRoomId, messageId: Wave3DemoFixtures.weeklySummaryMessageId)
        _ = await store.openSourceFromLive(source, scrollAnchorId: anchorId)
        try? await Task.sleep(for: .milliseconds(1900))

        // 4. Return to Live Ops -> filters (Weekly Product Report + In progress) & scroll position strictly preserved!
        store.popLiveNavigation()
        try? await Task.sleep(for: .milliseconds(1500))

        // 5. SECOND Source Message Jump to the EXACT SAME message -> verifies repeatable highlight fires again!
        _ = await store.openSourceFromLive(source, scrollAnchorId: anchorId)
        try? await Task.sleep(for: .milliseconds(1900))

        // 6. Return to Live Ops, clear filter, open Run Watch (L2 Restart-Resume interrupted run), then trigger Resume!
        store.popLiveNavigation()
        try? await Task.sleep(for: .milliseconds(900))
        store.resetLiveFilters()
        store.openRunWatchFromLive(roomId: "room_acme", runId: Wave5DemoFixtures.interruptedRunId)
        try? await Task.sleep(for: .milliseconds(1800))
        _ = await store.resumeInterruptedRun(roomId: "room_acme", runId: Wave5DemoFixtures.interruptedRunId)
        try? await Task.sleep(for: .milliseconds(1700))

        // 7. Return to Live Ops -> Assistants tab -> Compute tab (Memory Ledger + Local Health Checkup)
        store.popLiveNavigation()
        try? await Task.sleep(for: .milliseconds(600))
        store.selectLiveSubTab(.agents)
        try? await Task.sleep(for: .milliseconds(1500))
        store.selectLiveSubTab(.compute)
        try? await Task.sleep(for: .milliseconds(1600))
        store.debugScrollComputeToModelsTrigger &+= 1
        try? await Task.sleep(for: .milliseconds(1700))

        // 8. Switch Dark -> Light -> Dark demonstrating full Graphite Workbench theme symmetry
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1600))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1200))
    }
    private func runWave4AutoplayWalkthrough() async {
        // 1. Rooms Home showing top "Needs confirmation" item (Chinese Weekly Report Outbound Draft)
        store.updateDraft(roomId: Wave3DemoFixtures.weeklyRoomId, text: "")
        store.activeTab = .rooms
        store.route = .main(.rooms)
        try? await Task.sleep(for: .milliseconds(1700))

        // 2. Jump directly from Rooms Home pending item to the exact draft card via MessageFocusCoordinator
        await store.openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.weeklyDraftMessageId)
        try? await Task.sleep(for: .milliseconds(2000))

        // 3. Edit the outbound draft body & recipients in ScopedDraftsStore, then toggle Dark -> Light -> Dark proving preservation
        let card = Wave4DemoFixtures.makeWeeklyDraftCard(language: store.languagePreference)
        let key = store.reviewDraftKey(roomId: Wave3DemoFixtures.weeklyRoomId, card: card)
        let revisedBody = TownL10n.string("ios_demo_w4_weekly_draft_edited_body", language: store.languagePreference)
        store.isolation.scopedDrafts.saveReviewDraft(
            DecisionReviewDraft(
                isEditing: true,
                isArmedForConfirmation: false,
                revisedBody: revisedBody,
                revisedTo: ["exec-team@linger.dev", "mobile-lead@linger.dev"],
                revisedCc: ["product-ops@linger.dev"],
                revisedBcc: ["weekly-archive@linger.dev"]
            ),
            for: key
        )
        // Re-focus so card hydrates live revised draft visibly
        store.draftRevision &+= 1
        try? await Task.sleep(for: .milliseconds(1600))

        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1400))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1200))

        // 4. Move from edit -> mandatory two-step revised confirmation review panel -> confirm send!
        store.isolation.scopedDrafts.saveReviewDraft(
            DecisionReviewDraft(
                isEditing: false,
                isArmedForConfirmation: true,
                revisedBody: revisedBody,
                revisedTo: ["exec-team@linger.dev", "mobile-lead@linger.dev"],
                revisedCc: ["product-ops@linger.dev"],
                revisedBcc: ["weekly-archive@linger.dev"]
            ),
            for: key
        )
        store.draftRevision &+= 1
        await store.refreshRoomDetail(roomId: Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(2000))

        let submission = DecisionSubmission(
            decision: DecisionVerb.approve,
            expectedVersion: card.version,
            editedBody: revisedBody,
            editedTo: ["exec-team@linger.dev", "mobile-lead@linger.dev"],
            editedCc: ["product-ops@linger.dev"],
            editedBcc: ["weekly-archive@linger.dev"],
            expectedDigest: card.payloadDigest,
            outbound: true
        )
        _ = await store.submitDecision(roomId: Wave3DemoFixtures.weeklyRoomId, card: card, submission: submission)
        try? await Task.sleep(for: .milliseconds(1600))

        // 5. Scroll to Self vs Peer multi-select Answer Receipts and expand original question & all options
        store.debugExpandAnswerReceipts = true
        store.requestMessageFocus(roomId: Wave3DemoFixtures.weeklyRoomId, messageId: Wave4DemoFixtures.selfReceiptMessageId)
        try? await Task.sleep(for: .milliseconds(2200))

        // 6. Focus Outcome Unknown card showing no-auto-resend guard
        store.requestMessageFocus(roomId: Wave3DemoFixtures.weeklyRoomId, messageId: Wave4DemoFixtures.unknownOutcomeMessageId)
        try? await Task.sleep(for: .milliseconds(1800))
    }

    private func runWave3AutoplayWalkthrough() async {
        // 1. Rooms Home with Scheme A status grouping (Needs confirmation / In progress / Completed)
        store.activeTab = .rooms
        store.route = .main(.rooms)
        try? await Task.sleep(for: .milliseconds(1800))

        // 2. Open Weekly Report chat showing rich Markdown, GFM table, obsidian Swift code plate & attachments
        await store.openRoom(Wave3DemoFixtures.weeklyRoomId)
        try? await Task.sleep(for: .milliseconds(2200))

        // 3. Type scoped draft and toggle Light -> Dark appearance proving draft retention
        let sampleDraft = TownL10n.string("ios_demo_weekly_draft_sample", language: store.languagePreference)
        store.updateDraft(roomId: Wave3DemoFixtures.weeklyRoomId, text: sampleDraft)
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1400))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1200))

        // 4. Scroll up away from bottom (showing Jump-to-Latest pill) then tap Jump-to-Latest
        store.debugScrollUpTrigger &+= 1
        try? await Task.sleep(for: .milliseconds(1600))
        store.debugJumpToLatestTrigger &+= 1
        try? await Task.sleep(for: .milliseconds(1400))

        // 5. Return to Rooms Home, open search & filter
        store.popCurrentRoom()
        try? await Task.sleep(for: .milliseconds(1100))
        store.roomsSearchOpen = true
        store.roomsInitialSearchQuery = "Scout"
        try? await Task.sleep(for: .milliseconds(1500))
        store.roomsSearchOpen = false
        store.roomsInitialSearchQuery = ""
        try? await Task.sleep(for: .milliseconds(1000))
    }

    private func runWave2AutoplayWalkthrough() async {
        store.seedMultiHostDemoFixtures()
        // 1. Connect screen -> open PIN / manual pairing -> enter workspace
        store.route = .connect
        try? await Task.sleep(for: .milliseconds(1600))
        store.activeConnectSheet = .manualUrl
        try? await Task.sleep(for: .milliseconds(1500))
        store.activeConnectSheet = nil
        try? await Task.sleep(for: .milliseconds(600))
        await store.enterDemoMode()
        try? await Task.sleep(for: .milliseconds(1500))

        // 2. Host switcher -> switch to Office Mac Mini (E2EE Relay) -> open Connection Diagnostics
        store.showHostSwitcher = true
        try? await Task.sleep(for: .milliseconds(1500))
        if let office = store.savedHosts.first(where: { $0.id == "host_office_relay" }) {
            store.showHostSwitcher = false
            await store.switchHost(office)
        }
        try? await Task.sleep(for: .milliseconds(1400))
        store.dismissToast()
        store.openMoreConnectionDetails()
        try? await Task.sleep(for: .milliseconds(1600))
        await store.exportDiagnostics()
        try? await Task.sleep(for: .milliseconds(1400))
        store.diagnosticsReportText = nil

        // 3. Switch Simple <-> Expert mode & Dark <-> Light appearance
        store.openMoreSettings()
        try? await Task.sleep(for: .milliseconds(1200))
        store.setInterfaceMode(.simple)
        store.selectTab(.rooms)
        try? await Task.sleep(for: .milliseconds(1400))
        store.setInterfaceMode(.expert)
        try? await Task.sleep(for: .milliseconds(1400))
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1400))
        await store.setTheme(.dark)
        try? await Task.sleep(for: .milliseconds(1000))

        // 4. Trigger App Lock & unlock cleanly
        await store.triggerLockNow()
        try? await Task.sleep(for: .milliseconds(1800))
        await store.recoverUnlockByDisablingLock()
        try? await Task.sleep(for: .milliseconds(1200))
    }

    private func runAutoplayWalkthrough() async {
        try? await Task.sleep(for: .milliseconds(1600))
        if let pending = store.roomsScope.pendingDecisions.first {
            await store.approvePendingDecision(pending)
        }
        try? await Task.sleep(for: .milliseconds(1500))
        store.dismissToast()
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .live }
        try? await Task.sleep(for: .milliseconds(1600))
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .library }
        try? await Task.sleep(for: .milliseconds(2000))
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .more }
        try? await Task.sleep(for: .milliseconds(1200))
        await store.runLiveCoreHealthCheck()
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setLanguage(.en)
        try? await Task.sleep(for: .milliseconds(1200))
        store.dismissToast()
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .rooms }
    }
    #endif

    private var primaryTab: HomeTab {
        store.activeTab == .rooms ? store.homeTab : .more
    }

    private var hideBottomBar: Bool { (store.activeTab == .rooms && !store.chatNavigationPath.isEmpty)
            || (store.activeTab == .live && !store.liveNavigationPath.isEmpty)
            || (store.activeTab == .work && !store.workNavigationPath.isEmpty)
            || (store.activeTab == .library && !store.libraryNavigationPath.isEmpty)
            || (store.activeTab == .more && !store.moreNavigationPath.isEmpty)
    }

    private var toastBottomInset: CGFloat {
        guard store.route != .connect, !hideBottomBar else { return 20 }
        let bottomBar: CGFloat = horizontalSizeClass == .regular ? 0 : 54
        let controls: CGFloat = store.activeTab == .rooms ? 64 : 0
        return bottomBar + controls + 18
    }

    private var compactBottomBarShell: some View {
        VStack(spacing: 0) {
            tabContent(for: store.activeTab)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if !hideBottomBar {
                TownHairline(color: colors.borderHairline)
                HStack(spacing: 2) {
                    let hub = store.hub
                    ForEach(HomeTab.allCases) { tab in
                        let presentation = TownBottomTabPresentation.resolve(
                            isBotsTab: tab == .bots,
                            isActivityTab: tab == .activity,
                            waitingBots: hub.waitingBots.count,
                            unreadCount: hub.unread
                        )
                        let selected = tab == primaryTab
                        Button { store.selectHome(tab) } label: {
                            VStack(spacing: 3) {
                                ZStack {
                                    Capsule()
                                        .fill(selected ? colors.muted : Color.clear)
                                        .overlay(
                                            Capsule().stroke(
                                                selected ? colors.borderHairline : Color.clear,
                                                lineWidth: selected ? 0.5 : 0
                                            )
                                        )
                                        .frame(width: 50, height: 28)
                                        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: selected)

                                    Image(systemName: tab.symbol)
                                        .symbolVariant(selected && tab != .more ? .fill : .none)
                                        .font(.system(size: 19, weight: selected ? .semibold : .medium))
                                        .frame(height: 22)
                                        .overlay(alignment: .topTrailing) {
                                            if presentation.tone != .none {
                                                let isAttention = presentation.tone == .attention
                                                Text(presentation.displayCount)
                                                    .font(TownTypography.badge.weight(.semibold))
                                                    .monospacedDigit()
                                                    .foregroundStyle(isAttention ? colors.needsYouInk : colors.onPrimary)
                                                    .padding(.horizontal, 5)
                                                    .frame(minWidth: 18, minHeight: 16)
                                                    .background(
                                                        Capsule()
                                                            .fill(isAttention ? colors.canvasFlush : colors.ink)
                                                            .overlay(
                                                                Capsule().fill(isAttention ? colors.needsYouBg : Color.clear)
                                                            )
                                                            .overlay(
                                                                Capsule().stroke(
                                                                    isAttention ? colors.needsYouBorder : Color.clear,
                                                                    lineWidth: isAttention ? 0.5 : 0
                                                                )
                                                            )
                                                    )
                                                    .fixedSize()
                                                    .offset(x: 14, y: -5)
                                                    .accessibilityHidden(true)
                                            }
                                        }
                                }
                                Text(TownL10n.string(tab.titleKey, language: store.languagePreference))
                                    .font(TownTypography.navLabel.weight(selected ? .semibold : .medium))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.78)
                            }
                            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                            .frame(maxWidth: .infinity, minHeight: 50)
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                        }
                        .foregroundStyle(selected ? colors.ink : colors.inkMuted)
                        .buttonStyle(TownRowPressButtonStyle())
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityLabel(TownL10n.string(tab.titleKey, language: store.languagePreference))
                        .accessibilityValue(presentation.count > 0 ? presentation.count.formatted() : "")
                        .accessibilityIdentifier("home." + tab.rawValue)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.top, 3)
                .background(colors.canvasFlush)
                .sensoryFeedback(.selection, trigger: primaryTab)
            }
        }.background(colors.canvasFlush.ignoresSafeArea())
    }

    private var regularSplitShell: some View {
        NavigationSplitView {
            List(HomeTab.allCases, selection: Binding<HomeTab?>(
                get: { store.activeTab == .rooms || (store.activeTab == .more && store.moreSubPage == .home &&
                    store.moreNavigationPath.isEmpty) ? primaryTab : nil },
                set: { if let next = $0 { store.selectHome(next) } }
            )) { tab in
                Label(TownL10n.string(tab.titleKey, language: store.languagePreference), systemImage: tab.symbol)
                    .badge(badgeCount(tab, store.hub)).tag(tab)
            }.navigationTitle("LingerX")
        } detail: {
            tabContent(for: store.activeTab)
        }
    }

    private func badgeCount(_ tab: HomeTab, _ hub: BotHub) -> Int {
        switch tab {
        case .bots: hub.waitingBots.count
        case .activity: hub.unread
        default: 0
        }
    }

    @ViewBuilder
    private func tabContent(for tab: RootTab) -> some View {
        switch tab {
        case .rooms:
            RoomsShellView(store: store).id(store.hubGeneration)
        case .live:
            LiveShellView(store: store)
        case .work:
            WorkShellView(store: store)
        case .library:
            if store.activeShowcaseSheet == .avatars || store.activeShowcaseSheet == .designSystem {
                LibraryShowcaseView(
                    store: store,
                    initialSection: store.activeShowcaseSheet == .designSystem ? .designSystem : .avatars
                )
            } else {
                LibraryShellView(store: store)
            }
        case .more:
            MoreShellView(store: store)
        }
    }
}
