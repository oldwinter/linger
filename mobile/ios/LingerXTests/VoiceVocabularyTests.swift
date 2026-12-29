import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Deterministic controllable bridge spy for Swift 6 strict concurrency testing of
/// VoiceVocabularyController: workspace lease stamping, per-section out-of-order
/// patch non-clobbering, Clear All snapshot fencing, and Wiki suggestions states.
private actor VoiceVocabularyTestBridge: CoreBridgeClient {
    struct RecordedCall: Sendable {
        let type: String
        let payload: JSONValue?
        let stamped: Bool
        let scope: String?
        let generation: UInt64?
    }

    var calls: [RecordedCall] = []
    var settings = VoiceVocabularySettingsDTO(
        customVocabulary: ["Linger", "Soniox"],
        spokenLanguages: ["en", "zh"],
        summaryOutputLanguage: "auto_dominant",
        legacyLanguage: "auto",
        updatedAt: "2026-12-30T00:00:00Z"
    )
    var wikiSuggestions: [VoiceVocabularyWikiSuggestionDTO] = [
        VoiceVocabularyWikiSuggestionDTO(term: "Linger", sourceKind: "project", pageId: "p1", pageTitle: "Linger Architecture", alreadyInVocabulary: true),
        VoiceVocabularyWikiSuggestionDTO(term: "TeamHub", sourceKind: "project", pageId: "p2", pageTitle: "TeamHub Core", alreadyInVocabulary: false),
        VoiceVocabularyWikiSuggestionDTO(term: "Noise XK", sourceKind: "glossary", pageId: "p3", pageTitle: "Relay Transport", alreadyInVocabulary: false),
        VoiceVocabularyWikiSuggestionDTO(term: "Alex Rivera", sourceKind: "contact", pageId: "p4", pageTitle: "Core Directory", alreadyInVocabulary: false),
    ]
    var failActionCode: [String: String] = [:]
    var overrideResponseByAction: [String: VoiceVocabularySettingsDTO] = [:]
    var holdActionTypes: Set<String> = []
    private var heldByAction: [String: [CheckedContinuation<Void, Never>]] = [:]

    func setSettings(_ next: VoiceVocabularySettingsDTO) {
        self.settings = next
    }

    func setFailActionCode(_ map: [String: String]) {
        self.failActionCode = map
    }

    func setOverrideResponseByAction(_ map: [String: VoiceVocabularySettingsDTO]) {
        self.overrideResponseByAction = map
    }

    func setHoldActionTypes(_ types: Set<String>) {
        self.holdActionTypes = types
    }

    func heldCount(for type: String) -> Int {
        heldByAction[type]?.count ?? 0
    }

    func releaseHeld(for type: String) {
        guard var list = heldByAction[type], !list.isEmpty else { return }
        let cont = list.removeFirst()
        heldByAction[type] = list
        cont.resume()
    }

    func releaseAllHeld() {
        let all = heldByAction.values.flatMap { $0 }
        heldByAction.removeAll()
        for cont in all {
            cont.resume()
        }
    }

    func start(config: StartConfigDTO) async throws {}

    func stop() async -> Int32 { 0 }

    func diagnostics() async -> CoreBridgeDiagnostics {
        CoreBridgeDiagnostics(isNativeActive: true, isRunning: true)
    }

    func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        AsyncStream { $0.finish() }
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }

    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await handleDispatch(type: type, payload: payload, stamped: false, scope: nil, generation: nil)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await handleDispatch(
            type: type,
            payload: payload,
            stamped: true,
            scope: workspace.scope,
            generation: workspace.generation
        )
    }

    private func handleDispatch(
        type: String,
        payload: JSONValue?,
        stamped: Bool,
        scope: String?,
        generation: UInt64?
    ) async -> ActionResponseDTO {
        calls.append(RecordedCall(type: type, payload: payload, stamped: stamped, scope: scope, generation: generation))

        if holdActionTypes.contains(type) {
            await withCheckedContinuation { cont in
                heldByAction[type, default: []].append(cont)
            }
        }

        if let errCode = failActionCode[type] {
            return ActionResponseDTO(ok: false, code: errCode, message: "simulated \(errCode)")
        }

        if let override = overrideResponseByAction[type] {
            let dto = VoiceVocabularyStateDTO(settings: override, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        }

        switch type {
        case "voice.vocabulary.get":
            let dto = VoiceVocabularyStateDTO(settings: settings, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateTerms":
            let terms = payload?.objectValue?["terms"]?.arrayValue?.compactMap(\.stringValue) ?? []
            settings = VoiceVocabularySettingsDTO(
                customVocabulary: terms,
                spokenLanguages: settings.spokenLanguages,
                summaryOutputLanguage: settings.summaryOutputLanguage,
                legacyLanguage: settings.legacyLanguage,
                updatedAt: "2026-12-30T01:00:00Z"
            )
            let dto = VoiceVocabularyStateDTO(settings: settings, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateSpokenLanguages":
            let langs = payload?.objectValue?["spoken_languages"]?.arrayValue?.compactMap(\.stringValue) ?? []
            settings = VoiceVocabularySettingsDTO(
                customVocabulary: settings.customVocabulary,
                spokenLanguages: langs,
                summaryOutputLanguage: settings.summaryOutputLanguage,
                legacyLanguage: settings.legacyLanguage,
                updatedAt: "2026-12-30T01:00:00Z"
            )
            let dto = VoiceVocabularyStateDTO(settings: settings, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateSummaryLanguage":
            let code = payload?.objectValue?["summary_output_language"]?.stringValue ?? "auto_dominant"
            settings = VoiceVocabularySettingsDTO(
                customVocabulary: settings.customVocabulary,
                spokenLanguages: settings.spokenLanguages,
                summaryOutputLanguage: code,
                legacyLanguage: settings.legacyLanguage,
                updatedAt: "2026-12-30T01:00:00Z"
            )
            let dto = VoiceVocabularyStateDTO(settings: settings, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        case "voice.vocabulary.wikiSuggestions":
            let dto = VoiceVocabularyWikiSuggestionsDTO(suggestions: wikiSuggestions, demo: false)
            return ActionResponseDTO(ok: true, data: try? JSONValue.from(dto))
        default:
            return ActionResponseDTO(ok: false, code: "UNKNOWN_ACTION")
        }
    }
}

@MainActor
final class VoiceVocabularyTests: XCTestCase {
    private func makeController(
        spy: VoiceVocabularyTestBridge,
        leaseBox: @escaping () -> WorkspaceLease?,
        onWorkspaceChanged: @escaping () -> Void = {},
        toasts: @escaping (String, Bool) -> Void = { _, _ in }
    ) -> VoiceVocabularyController {
        VoiceVocabularyController(
            bridge: spy,
            workspaceProvider: leaseBox,
            onWorkspaceChanged: onWorkspaceChanged,
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en },
            onToast: toasts
        )
    }

    func testBlocksMutationsUntilInitialLoadSucceedsAndRecoversOnRetry() async throws {
        let spy = VoiceVocabularyTestBridge()
        await spy.setFailActionCode(["voice.vocabulary.get": "INTERNAL_ERROR"])
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })

        await ctrl.loadSettings()
        XCTAssertFalse(ctrl.loaded)
        XCTAssertNotNil(ctrl.loadError)

        // All mutations MUST stay blocked while unloaded.
        let addOk = await ctrl.addVocabularyDraft("TeamHub")
        let removeOk = await ctrl.removeVocabularyTerm("Linger")
        let spokenOk = await ctrl.toggleSpokenLanguage("ja")
        let summaryOk = await ctrl.selectSummaryOutputLanguage("zh-CN")
        await ctrl.openWikiImportSheet()

        XCTAssertFalse(addOk)
        XCTAssertFalse(removeOk)
        XCTAssertFalse(spokenOk)
        XCTAssertFalse(summaryOk)
        XCTAssertFalse(ctrl.wikiSheetOpen)

        let callsBeforeRetry = await spy.calls
        XCTAssertEqual(callsBeforeRetry.count, 1)

        // Retry recovers and stamps WorkspaceLease cleanly.
        await spy.setFailActionCode([:])
        await ctrl.loadSettings(refresh: true)
        XCTAssertTrue(ctrl.loaded)
        XCTAssertNil(ctrl.loadError)
        XCTAssertEqual(ctrl.settings.customVocabulary, ["Linger", "Soniox"])

        let callsAfterRetry = await spy.calls
        let lastCall = callsAfterRetry.last
        XCTAssertEqual(lastCall?.stamped, true)
        XCTAssertEqual(lastCall?.scope, "host_1:acc_1:ten_1")
        XCTAssertEqual(lastCall?.generation, 1)
    }

    func testValidationParityGoLowercaseAndExactRemovalPreservesSiblings() async throws {
        let spy = VoiceVocabularyTestBridge()
        await spy.setSettings(
            VoiceVocabularySettingsDTO(
                customVocabulary: ["Linger", "\u{039F}\u{03A3}", "\u{03BF}\u{03C2}"],
                spokenLanguages: ["en"],
                summaryOutputLanguage: "auto_dominant"
            )
        )
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        // Empty / invisible Cf / U+2028 / >64 scalars / duplicate-only
        let emptyOk = await ctrl.addVocabularyDraft("   , ; \n ")
        XCTAssertFalse(emptyOk)
        XCTAssertEqual(ctrl.vocabularyError, TownL10n.string("voice_vocab_err_empty", language: .en))

        let cfOk = await ctrl.addVocabularyDraft("foo\u{200B}bar")
        XCTAssertFalse(cfOk)
        XCTAssertEqual(ctrl.vocabularyError, TownL10n.string("voice_vocab_err_invalid_chars", language: .en))

        let sepOk = await ctrl.addVocabularyDraft("foo\u{2028}bar")
        XCTAssertFalse(sepOk)
        XCTAssertEqual(ctrl.vocabularyError, TownL10n.string("voice_vocab_err_invalid_chars", language: .en))

        let longOk = await ctrl.addVocabularyDraft(String(repeating: "a", count: 65))
        XCTAssertFalse(longOk)
        XCTAssertNotNil(ctrl.vocabularyError)

        let dupOk = await ctrl.addVocabularyDraft("linger, LINGER")
        XCTAssertFalse(dupOk)
        XCTAssertEqual(ctrl.vocabularyError, TownL10n.string("voice_vocab_err_duplicate_only", language: .en))
        XCTAssertEqual(VoiceVocabularyModel.goSimpleLowercase("\u{0130}"), "i")

        // Batch add with mixed ASCII + full-width delimiters
        let batchOk = await ctrl.addVocabularyDraft("TeamHub\u{FF0C}Noise XK;LiveKit\nlinger")
        XCTAssertTrue(batchOk)
        XCTAssertEqual(
            ctrl.settings.customVocabulary,
            ["Linger", "\u{039F}\u{03A3}", "\u{03BF}\u{03C2}", "TeamHub", "Noise XK", "LiveKit"]
        )

        // Exact-match removal MUST NOT delete Greek sigma sibling!
        let removed = await ctrl.removeVocabularyTerm("\u{039F}\u{03A3}")
        XCTAssertTrue(removed)
        XCTAssertEqual(
            ctrl.settings.customVocabulary,
            ["Linger", "\u{03BF}\u{03C2}", "TeamHub", "Noise XK", "LiveKit"]
        )

        // Capacity checks: 199 -> exceeds_limit on 2, ok on 1 -> limit_reached at 200
        let filled199 = (1...199).map { "term_\($0)" }
        await spy.setSettings(VoiceVocabularySettingsDTO(customVocabulary: filled199, spokenLanguages: ["en"]))
        await ctrl.loadSettings(refresh: true)

        let exceedsOk = await ctrl.addVocabularyDraft("extra_a, extra_b")
        XCTAssertFalse(exceedsOk)
        XCTAssertNotNil(ctrl.vocabularyError)

        let fillLastOk = await ctrl.addVocabularyDraft("extra_a")
        XCTAssertTrue(fillLastOk)
        XCTAssertEqual(ctrl.settings.customVocabulary.count, 200)

        let fullOk = await ctrl.addVocabularyDraft("overflow")
        XCTAssertFalse(fullOk)
        XCTAssertNotNil(ctrl.vocabularyError)
    }

    func testClearAllSnapshotMismatchGuardBlocksBlindWipe() async throws {
        let spy = VoiceVocabularyTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        ctrl.requestClearAllVocabulary()
        XCTAssertEqual(ctrl.clearConfirmSnapshot, ["Linger", "Soniox"])

        // Server updates concurrently before Clear All confirmation runs!
        await spy.setSettings(
            VoiceVocabularySettingsDTO(
                customVocabulary: ["Linger", "Soniox", "TeamHub"],
                spokenLanguages: ["en", "zh"]
            )
        )
        let cleared = await ctrl.confirmClearAllVocabulary()
        XCTAssertFalse(cleared)
        XCTAssertNil(ctrl.clearConfirmSnapshot)
        XCTAssertEqual(ctrl.settings.customVocabulary, ["Linger", "Soniox", "TeamHub"])
        XCTAssertNotNil(ctrl.vocabularyError)

        let callsBeforeRetryClear = await spy.calls
        XCTAssertFalse(callsBeforeRetryClear.contains { $0.type == "voice.vocabulary.updateTerms" })

        // Re-confirming against current snapshot succeeds cleanly.
        ctrl.requestClearAllVocabulary()
        let clearedAgain = await ctrl.confirmClearAllVocabulary()
        XCTAssertTrue(clearedAgain)
        XCTAssertTrue(ctrl.settings.customVocabulary.isEmpty)
    }

    func testWikiImportSearchFilterCapacityAndUnsupportedOrUnauthorizedStates() async throws {
        let spy = VoiceVocabularyTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        await ctrl.openWikiImportSheet()
        XCTAssertTrue(ctrl.wikiSheetOpen)
        XCTAssertEqual(ctrl.wikiLoadState, .ready)
        XCTAssertEqual(ctrl.wikiSuggestions.count, 4)

        // Already-added term cannot be selected.
        ctrl.toggleWikiSuggestionSelection("linger")
        XCTAssertTrue(ctrl.wikiSelectedKeys.isEmpty)

        // Filter by source kind and search query.
        ctrl.wikiSourceFilter = "project"
        ctrl.wikiSearchQuery = "team"
        let filtered = VoiceVocabularyModel.filterWikiSuggestions(
            ctrl.wikiSuggestions,
            query: ctrl.wikiSearchQuery,
            sourceKind: ctrl.wikiSourceFilter
        )
        XCTAssertEqual(filtered.map(\.term), ["TeamHub"])

        ctrl.selectAllVisibleWikiSuggestions()
        XCTAssertEqual(ctrl.wikiSelectedKeys, ["teamhub"])

        let imported = await ctrl.confirmWikiImport()
        XCTAssertTrue(imported)
        XCTAssertFalse(ctrl.wikiSheetOpen)
        XCTAssertEqual(ctrl.settings.customVocabulary, ["Linger", "Soniox", "TeamHub"])

        // 404/501 -> unsupported; 401 -> unauthorized; transient -> failed
        await spy.setFailActionCode(["voice.vocabulary.wikiSuggestions": "WIKI_SUGGESTIONS_UNSUPPORTED"])
        await ctrl.openWikiImportSheet()
        XCTAssertEqual(ctrl.wikiLoadState, .unsupported)

        await spy.setFailActionCode(["voice.vocabulary.wikiSuggestions": "UNAUTHORIZED"])
        await ctrl.loadWikiSuggestions()
        XCTAssertEqual(ctrl.wikiLoadState, .unauthorized)

        await spy.setFailActionCode(["voice.vocabulary.wikiSuggestions": "INTERNAL_ERROR"])
        await ctrl.loadWikiSuggestions()
        XCTAssertEqual(ctrl.wikiLoadState, .failed)
    }

    func testConcurrentOutOfOrderSpokenAndSummaryPatchesNeverClobberEachOther() async throws {
        let spy = VoiceVocabularyTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        await spy.setHoldActionTypes(["voice.vocabulary.updateSpokenLanguages", "voice.vocabulary.updateSummaryLanguage"])
        await spy.setOverrideResponseByAction([
            "voice.vocabulary.updateSpokenLanguages": VoiceVocabularySettingsDTO(
                customVocabulary: ["Linger", "Soniox"],
                spokenLanguages: ["en", "zh", "ja"],
                summaryOutputLanguage: "auto_dominant"
            ),
            "voice.vocabulary.updateSummaryLanguage": VoiceVocabularySettingsDTO(
                customVocabulary: ["Linger", "Soniox"],
                spokenLanguages: ["en", "zh"],
                summaryOutputLanguage: "zh-CN"
            ),
        ])

        let spokenTask = Task { await ctrl.toggleSpokenLanguage("ja") }
        let summaryTask = Task { await ctrl.selectSummaryOutputLanguage("zh-CN") }

        // Wait deterministically until both dispatches are suspended inside spy.
        for _ in 0..<100 {
            let h1 = await spy.heldCount(for: "voice.vocabulary.updateSpokenLanguages")
            let h2 = await spy.heldCount(for: "voice.vocabulary.updateSummaryLanguage")
            if h1 == 1 && h2 == 1 { break }
            await Task.yield()
        }

        // Complete summary PATCH FIRST, then spoken PATCH SECOND (out of order).
        await spy.releaseHeld(for: "voice.vocabulary.updateSummaryLanguage")
        let summaryRes = await summaryTask.value
        XCTAssertTrue(summaryRes)
        XCTAssertEqual(ctrl.settings.summaryOutputLanguage, "zh-CN")

        await spy.releaseHeld(for: "voice.vocabulary.updateSpokenLanguages")
        let spokenRes = await spokenTask.value
        XCTAssertTrue(spokenRes)

        // Both updates MUST survive intact without clobbering!
        XCTAssertEqual(ctrl.settings.spokenLanguages, ["en", "zh", "ja"])
        XCTAssertEqual(ctrl.settings.summaryOutputLanguage, "zh-CN")
    }

    func testWorkspaceSwitchAndWorkspaceChangedOrStaleScopeFencing() async throws {
        let spy = VoiceVocabularyTestBridge()
        let leaseA = try XCTUnwrap(WorkspaceLease(scope: "host_a:acc_a:ten_a", generation: 1))
        let leaseB = try XCTUnwrap(WorkspaceLease(scope: "host_b:acc_b:ten_b", generation: 2))
        var currentLease: WorkspaceLease? = leaseA
        var workspaceChangedCount = 0
        var recordedToasts: [(String, Bool)] = []
        let ctrl = makeController(
            spy: spy,
            leaseBox: { currentLease },
            onWorkspaceChanged: { workspaceChangedCount += 1 },
            toasts: { msg, err in recordedToasts.append((msg, err)) }
        )
        await ctrl.loadSettings()

        // Hold an in-flight add mutation, then switch workspace + reset controller.
        await spy.setHoldActionTypes(["voice.vocabulary.updateTerms"])
        let staleAddTask = Task { await ctrl.addVocabularyDraft("GhostWord") }
        for _ in 0..<100 {
            let held = await spy.heldCount(for: "voice.vocabulary.updateTerms")
            if held == 1 { break }
            await Task.yield()
        }

        leaseA.invalidate()
        currentLease = leaseB
        ctrl.reset()

        await spy.releaseAllHeld()
        let staleAddResult = await staleAddTask.value
        XCTAssertFalse(staleAddResult)
        XCTAssertFalse(ctrl.loaded)
        XCTAssertTrue(ctrl.settings.customVocabulary.isEmpty)

        // Load workspace B, then test WORKSPACE_CHANGED and STALE_SCOPE produce zero false errors/toasts.
        await spy.setHoldActionTypes([])
        await ctrl.loadSettings()
        recordedToasts.removeAll()

        await spy.setFailActionCode(["voice.vocabulary.updateSummaryLanguage": "WORKSPACE_CHANGED"])
        let wcOk = await ctrl.selectSummaryOutputLanguage("en")
        XCTAssertFalse(wcOk)
        XCTAssertEqual(workspaceChangedCount, 1)
        XCTAssertFalse(ctrl.savingSummaryLanguage)
        XCTAssertNil(ctrl.summaryError)
        XCTAssertTrue(recordedToasts.isEmpty)

        await spy.setFailActionCode(["voice.vocabulary.updateSpokenLanguages": "STALE_SCOPE"])
        let staleOk = await ctrl.toggleSpokenLanguage("ja")
        XCTAssertFalse(staleOk)
        XCTAssertFalse(ctrl.savingSpokenLanguages)
        XCTAssertNil(ctrl.spokenError)
        XCTAssertTrue(recordedToasts.isEmpty)
    }

    func testLateGetNeverOverwritesAcknowledgedPatch() async throws {
        let spy = VoiceVocabularyTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        // Hold a refresh GET while an add PATCH completes first.
        await spy.setHoldActionTypes(["voice.vocabulary.get"])
        await spy.setOverrideResponseByAction([
            "voice.vocabulary.get": VoiceVocabularySettingsDTO(
                customVocabulary: ["Linger", "Soniox"],
                spokenLanguages: ["en", "zh"],
                summaryOutputLanguage: "auto_dominant"
            ),
        ])
        let lateGetTask = Task { await ctrl.loadSettings(refresh: true) }
        for _ in 0..<100 {
            let held = await spy.heldCount(for: "voice.vocabulary.get")
            if held == 1 { break }
            await Task.yield()
        }

        let addOk = await ctrl.addVocabularyDraft("TeamHub")
        XCTAssertTrue(addOk)
        XCTAssertEqual(ctrl.settings.customVocabulary, ["Linger", "Soniox", "TeamHub"])

        await spy.releaseHeld(for: "voice.vocabulary.get")
        await lateGetTask.value
        XCTAssertEqual(ctrl.settings.customVocabulary, ["Linger", "Soniox", "TeamHub"])
    }

    func testSummaryOutputLanguageWireDecodingParityAndIsolatedSpokenPatch() async throws {
        let decoder = JSONDecoder()
        let rawAutoDominant = Data(
            #"{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"summary_output_language":"auto_dominant","legacy_language":"auto"}"#.utf8
        )
        let rawNull = Data(
            #"{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"summary_output_language":null,"legacy_language":"auto"}"#.utf8
        )
        let rawOmitted = Data(
            #"{"custom_vocabulary":["Linger"],"spoken_languages":["en"],"legacy_language":"auto"}"#.utf8
        )

        let decodedAuto = VoiceVocabularyModel.normalizeSettings(
            try decoder.decode(VoiceVocabularySettingsDTO.self, from: rawAutoDominant)
        )
        let decodedNull = VoiceVocabularyModel.normalizeSettings(
            try decoder.decode(VoiceVocabularySettingsDTO.self, from: rawNull)
        )
        let decodedOmitted = VoiceVocabularyModel.normalizeSettings(
            try decoder.decode(VoiceVocabularySettingsDTO.self, from: rawOmitted)
        )

        XCTAssertEqual(decodedAuto.summaryOutputLanguage, VoiceVocabularyLimits.defaultSummaryOutputLanguage)
        XCTAssertEqual(decodedAuto, decodedNull)
        XCTAssertEqual(decodedAuto, decodedOmitted)

        // Verify VocabularyValidationError conforms to Error cleanly under Result.get().
        let invalidResult = VoiceVocabularyModel.validateCustomVocabularyTerm("bad\u{200B}term")
        XCTAssertThrowsError(try invalidResult.get()) { error in
            XCTAssertEqual(error as? VocabularyValidationError, .invalidChars)
        }

        // Isolated spoken_languages PATCH must NEVER include summary_output_language.
        let spy = VoiceVocabularyTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "host_1:acc_1:ten_1", generation: 1))
        let ctrl = makeController(spy: spy, leaseBox: { lease })
        await ctrl.loadSettings()

        let toggled = await ctrl.toggleSpokenLanguage("ja")
        XCTAssertTrue(toggled)
        let calls = await spy.calls
        let spokenCall = try XCTUnwrap(calls.last { $0.type == "voice.vocabulary.updateSpokenLanguages" })
        let payloadObj = try XCTUnwrap(spokenCall.payload?.objectValue)
        XCTAssertEqual(Set(payloadObj.keys), Set(["spoken_languages"]))
        XCTAssertNil(payloadObj["summary_output_language"])
    }
}
