import AVFoundation
import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Unified observable controller for Wave 8 Companion Surfaces (1:1 parity with Android
/// `CompanionSurfacesController.kt`):
/// 1. Morning / Commute Briefing (chapters, `AVAudioPlayer` transport + rate/seek/skip, read state, barge-in)
/// 2. QuickTalk (4-beat voice/text capture, review-before-send, target room/assistant, draft preservation, offline outbox)
/// 3. Pinned Live Widget Cards wall (CRUD, size presets, semantic metrics, desktop pin cap, Commute tear-off)
@MainActor
@Observable
public final class CompanionSurfacesController {
    // MARK: - Briefing State
    public var briefingLoading: Bool = false
    public var briefingGenerating: Bool = false
    public var briefingLoaded: Bool = false
    public var briefingDemo: Bool = false
    public var briefingHostOffline: Bool = false
    public var briefingError: String?
    public var briefingContext: BriefingContextDTO?
    public var briefingSession: BriefingSessionDTO?
    public var briefingChapterIndex: Int = 0
    public var briefingPlaybackRate: Float = 1.0
    public var briefingIsPlaying: Bool = false
    public var briefingAudioLoading: Bool = false
    public var briefingAudioPath: String?
    public var briefingAudioError: String?
    public var briefingPositionMs: Int64 = 0
    public var briefingDurationMs: Int64 = 0
    public var briefingReadChapterIds: Set<String> = []
    public var briefingBargeInSubmitting: Bool = false
    public var briefingBargeInReceipt: BriefingBargeInResponseDTO?
    public var briefingBargeInError: String?

    // MARK: - QuickTalk State
    public var quickTalkOpen: Bool = false
    public var quickTalkBeat: QuickTalkBeat = .listening
    public var quickTalkDemo: Bool = false
    public var quickTalkRecording: Bool = false
    public var quickTalkRecordingElapsedMs: Int64 = 0
    public var quickTalkRecordingLevel: Float = 0
    public var quickTalkWaveformSamples: [Float] = []
    public var quickTalkDraftText: String = ""
    public var quickTalkLastUtterance: String = ""
    public var quickTalkSelectedRoomId: String = ""
    public var quickTalkReviewBeforeSend: Bool = true
    public var quickTalkResult: QuickTalkSubmitResponseDTO?
    public var quickTalkPendingItems: [QuickTalkPendingItemDTO] = []
    public var quickTalkPendingCount: Int = 0
    public var quickTalkCanFlushPending: Bool = false
    public var quickTalkFlushingPending: Bool = false
    public var quickTalkError: String?
    public var quickTalkMicPermissionDenied: Bool = false
    public var quickTalkReplyAudioPlaying: Bool = false

    // MARK: - Pinned Cards State
    public var pinnedLoading: Bool = false
    public var pinnedMutating: Bool = false
    public var pinnedLoaded: Bool = false
    public var pinnedDemo: Bool = false
    public var pinnedError: String?
    public var pinnedItems: [PinnedWidgetDTO] = []
    public var pinnedMaxWidgets: Int = 20
    public var pinnedMaxDesktopPinned: Int = 3
    public var pinnedDesktopCount: Int = 0
    public var pinnedFilter: PinnedCardsFilter = .all
    public var pinnedSearchQuery: String = ""

    public var briefingManifest: BriefingManifestDTO? { briefingSession?.manifest }
    public var briefingChapters: [BriefingChapterDTO] { briefingManifest?.chapters ?? [] }
    public var currentBriefingChapter: BriefingChapterDTO? {
        if briefingChapters.indices.contains(briefingChapterIndex) {
            return briefingChapters[briefingChapterIndex]
        }
        return briefingChapters.first
    }

    public var visiblePinnedItems: [PinnedWidgetDTO] {
        PinnedCardsHelpers.filterWidgets(pinnedItems, filter: pinnedFilter, query: pinnedSearchQuery)
    }

    private let bridge: any CoreBridgeClient
    private let audioFocus: AudioFocusCoordinator
    private let audioSession: any VoiceAudioSessionManaging
    private let recorder: QuickTalkAudioRecorder
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let onIsolationRecord: (String?, [String]?, String??) -> Void
    private let demoFixturesProvider: (AppLanguagePreference) -> Wave8CompanionDemoSeed

    private var boundScopeKey: WorkIdentityScopeKey?
    private var hostEpoch: UInt64 = 0
    private var briefingGen: UInt64 = 0
    private var audioGen: UInt64 = 0
    private var quickTalkGen: UInt64 = 0
    private var pinnedGen: UInt64 = 0
    private var localPreviewSeq: Int = 20

    private var briefingPlayer: AVAudioPlayer?
    private var briefingPlayerDelegate: AudioPlayerDelegateProxy?
    private var briefingProgressTask: Task<Void, Never>?

    private var quickTalkReplyPlayer: AVAudioPlayer?
    private var quickTalkReplyDelegate: AudioPlayerDelegateProxy?
    private var commuteAudioPlayer: AVAudioPlayer?
    private var commuteAudioDelegate: AudioPlayerDelegateProxy?

    public init(
        bridge: any CoreBridgeClient,
        audioFocus: AudioFocusCoordinator,
        audioSession: any VoiceAudioSessionManaging,
        cacheDirProvider: @escaping () -> String,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void = { _, _ in },
        onIsolationRecord: @escaping (String?, [String]?, String??) -> Void = { _, _, _ in },
        demoFixturesProvider: @escaping (AppLanguagePreference) -> Wave8CompanionDemoSeed = { lang in
            Wave8DemoFixtures.companionSeed(language: lang)
        }
    ) {
        self.bridge = bridge
        self.audioFocus = audioFocus
        self.audioSession = audioSession
        self.recorder = QuickTalkAudioRecorder(cacheDirProvider: cacheDirProvider)
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.onIsolationRecord = onIsolationRecord
        self.demoFixturesProvider = demoFixturesProvider
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        hostEpoch &+= 1
        briefingGen &+= 1
        audioGen &+= 1
        quickTalkGen &+= 1
        pinnedGen &+= 1

        stopBriefingPlayer(releaseFocus: true)
        stopQuickTalkReplyAudio()
        stopCommuteAudio()
        if recorder.isRecording {
            recorder.cancel()
            audioFocus.release(.quickTalkRecording)
        }

        briefingLoading = false
        briefingGenerating = false
        briefingLoaded = false
        briefingDemo = false
        briefingHostOffline = false
        briefingError = nil
        briefingContext = nil
        briefingSession = nil
        briefingChapterIndex = 0
        briefingPlaybackRate = 1.0
        briefingIsPlaying = false
        briefingAudioLoading = false
        briefingAudioPath = nil
        briefingAudioError = nil
        briefingPositionMs = 0
        briefingDurationMs = 0
        briefingReadChapterIds.removeAll()
        briefingBargeInSubmitting = false
        briefingBargeInReceipt = nil
        briefingBargeInError = nil

        quickTalkOpen = false
        quickTalkBeat = .listening
        quickTalkDemo = false
        quickTalkRecording = false
        quickTalkRecordingElapsedMs = 0
        quickTalkRecordingLevel = 0
        quickTalkWaveformSamples = []
        quickTalkDraftText = ""
        quickTalkLastUtterance = ""
        quickTalkSelectedRoomId = ""
        quickTalkResult = nil
        quickTalkPendingItems = []
        quickTalkPendingCount = 0
        quickTalkCanFlushPending = false
        quickTalkFlushingPending = false
        quickTalkError = nil
        quickTalkMicPermissionDenied = false
        quickTalkReplyAudioPlaying = false

        pinnedLoading = false
        pinnedMutating = false
        pinnedLoaded = false
        pinnedDemo = false
        pinnedError = nil
        pinnedItems = []
        pinnedDesktopCount = 0
        pinnedFilter = .all
        pinnedSearchQuery = ""
    }

    /// Called by `AudioFocusCoordinator` when Live Voice, QuickTalk, or World Radio takes focus.
    @discardableResult
    public func pauseBriefingForAudioFocus() -> Bool {
        let wasPlaying = briefingIsPlaying
        if let player = briefingPlayer, player.isPlaying {
            player.pause()
        }
        briefingProgressTask?.cancel()
        briefingProgressTask = nil
        briefingIsPlaying = false
        return wasPlaying
    }

    // MARK: - Briefing

    public func loadBriefingLatest(force: Bool = false) async {
        if briefingLoading && !force { return }
        let epoch = hostEpoch
        briefingGen &+= 1
        let gen = briefingGen

        briefingLoading = true
        briefingError = nil

        let resp = await bridge.dispatch(type: "briefing.latest", payload: nil)
        guard hostEpoch == epoch, briefingGen == gen else { return }

        if resp.ok, let decoded = try? resp.data?.decode(BriefingLatestResponseDTO.self) {
            briefingLoading = false
            briefingLoaded = true
            briefingDemo = decoded.demo
            briefingHostOffline = decoded.hostOffline || isOffline()
            briefingError = nil

            // In demo mode with zh-Hans locale, enrich with localized Chinese demo seed while
            // keeping Go corebridge's real manifest ID so chapterAudio WAV synthesis works end-to-end.
            if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
                let seed = demoFixturesProvider(.zhHans)
                let realId = decoded.session?.manifest.id ?? seed.briefingSession.manifest.id
                let localizedManifest = BriefingManifestDTO(
                    id: realId,
                    title: seed.briefingSession.manifest.title,
                    style: decoded.session?.manifest.style ?? seed.briefingSession.manifest.style,
                    generatedBy: decoded.session?.manifest.generatedBy ?? "demo-voice-companion",
                    createdAt: decoded.session?.manifest.createdAt ?? "",
                    totalDurationMs: seed.briefingSession.manifest.totalDurationMs,
                    targetDurationSec: seed.briefingSession.manifest.targetDurationSec,
                    audioFormat: decoded.session?.manifest.audioFormat ?? "audio/wav",
                    chapters: seed.briefingSession.manifest.chapters
                )
                briefingContext = seed.briefingContext
                briefingSession = BriefingSessionDTO(
                    manifest: localizedManifest,
                    playback: decoded.session?.playback ?? seed.briefingSession.playback
                )
            } else {
                briefingContext = decoded.context ?? briefingContext
                briefingSession = decoded.session
            }

            let count = briefingChapters.count
            if count > 0 {
                briefingChapterIndex = min(max(briefingChapterIndex, 0), count - 1)
                if let ch = currentBriefingChapter {
                    briefingDurationMs = max(ch.durationMs, briefingDurationMs)
                }
            }
            if let rate = briefingSession?.playback.playbackRate, rate > 0 {
                briefingPlaybackRate = BriefingPlaybackHelpers.clampPlaybackRate(Float(rate))
            }
            onIsolationRecord(nil, nil, briefingManifest?.id)
            return
        }

        if isDemoMode() {
            let seed = demoFixturesProvider(languageProvider())
            briefingLoading = false
            briefingLoaded = true
            briefingDemo = true
            briefingHostOffline = isOffline()
            briefingContext = seed.briefingContext
            briefingSession = seed.briefingSession
            briefingChapterIndex = 0
            briefingDurationMs = seed.briefingSession.manifest.chapters.first?.durationMs ?? 2400
            onIsolationRecord(nil, nil, seed.briefingSession.manifest.id)
            return
        }

        briefingLoading = false
        briefingLoaded = true
        let code = resp.code?.uppercased() ?? ""
        briefingHostOffline = code == "HOST_OFFLINE" || code == "NOT_CONNECTED" || isOffline()
        briefingError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_err_load_failed", language: languageProvider())
    }

    public func generateBriefing(style: String = "duo") async {
        let normStyle = style.lowercased() == "solo" ? "solo" : "duo"
        let epoch = hostEpoch
        briefingGen &+= 1
        let gen = briefingGen
        audioGen &+= 1

        stopBriefingPlayer(releaseFocus: true)
        briefingGenerating = true
        briefingError = nil
        briefingAudioError = nil

        let resp = await bridge.dispatch(
            type: "briefing.generate",
            payload: .object([
                "style": .string(normStyle),
                "target_duration_sec": .integer(240),
                "synthesize_audio": .bool(true),
            ])
        )
        guard hostEpoch == epoch, briefingGen == gen else { return }

        if resp.ok, let decoded = try? resp.data?.decode(BriefingGenerateResponseDTO.self) {
            briefingGenerating = false
            briefingLoaded = true
            briefingDemo = decoded.demo
            briefingHostOffline = false
            briefingError = nil
            if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
                let seed = demoFixturesProvider(.zhHans)
                let styleTitle = normStyle == "solo"
                    ? TownL10n.string("ios_demo_w8_briefing_title_solo", language: .zhHans)
                    : seed.briefingSession.manifest.title
                let localizedManifest = BriefingManifestDTO(
                    id: decoded.session.manifest.id,
                    title: styleTitle,
                    style: normStyle,
                    generatedBy: decoded.session.manifest.generatedBy,
                    createdAt: decoded.session.manifest.createdAt,
                    totalDurationMs: seed.briefingSession.manifest.totalDurationMs,
                    targetDurationSec: 240,
                    audioFormat: decoded.session.manifest.audioFormat,
                    chapters: seed.briefingSession.manifest.chapters
                )
                briefingContext = seed.briefingContext
                briefingSession = BriefingSessionDTO(manifest: localizedManifest, playback: decoded.session.playback)
            } else {
                briefingContext = decoded.context ?? briefingContext
                briefingSession = decoded.session
            }
            briefingChapterIndex = 0
            briefingPlaybackRate = BriefingPlaybackHelpers.clampPlaybackRate(Float(decoded.session.playback.playbackRate))
            briefingAudioPath = nil
            briefingPositionMs = 0
            briefingDurationMs = briefingChapters.first?.durationMs ?? 0
            briefingBargeInReceipt = nil
            onIsolationRecord(nil, nil, briefingManifest?.id)
            onToast(TownL10n.string("companion_briefing_generated_toast", language: languageProvider()), false)
            return
        }

        briefingGenerating = false
        let msg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_err_generate_failed", language: languageProvider())
        briefingError = msg
        onToast(msg, true)
    }

    public func selectBriefingChapter(_ index: Int, autoPlay: Bool = true) async {
        guard let manifest = briefingManifest, !manifest.chapters.isEmpty else { return }
        let clamped = min(max(index, 0), manifest.chapters.count - 1)
        let sameChapter = clamped == briefingChapterIndex

        briefingChapterIndex = clamped
        briefingAudioError = nil
        if let ch = currentBriefingChapter {
            briefingReadChapterIds.insert(ch.id)
            briefingDurationMs = ch.durationMs
        }
        if !sameChapter {
            stopBriefingPlayer(releaseFocus: false)
            briefingAudioPath = nil
            briefingPositionMs = 0
        }

        await syncBriefingControl(action: "chapter", chapterIndex: clamped)

        if manifest.hasSynthesizedAudio {
            if sameChapter, let player = briefingPlayer {
                player.currentTime = 0
                briefingPositionMs = 0
                if autoPlay {
                    playPreparedBriefingPlayer()
                }
            } else {
                await loadBriefingChapterAudio(chapterIndex: clamped, autoPlay: autoPlay)
            }
        }
    }

    public func loadBriefingChapterAudio(chapterIndex: Int? = nil, autoPlay: Bool = true, forceRefresh: Bool = false) async {
        guard let manifest = briefingManifest, !manifest.chapters.isEmpty else { return }
        let targetIdx = min(max(chapterIndex ?? briefingChapterIndex, 0), manifest.chapters.count - 1)

        guard manifest.hasSynthesizedAudio else {
            briefingChapterIndex = targetIdx
            briefingAudioLoading = false
            briefingAudioError = TownL10n.string("companion_briefing_script_only_notice", language: languageProvider())
            return
        }

        let epoch = hostEpoch
        audioGen &+= 1
        let gen = audioGen
        briefingChapterIndex = targetIdx
        briefingAudioLoading = true
        briefingAudioError = nil

        let resp = await bridge.dispatch(
            type: "briefing.chapterAudio",
            payload: .object([
                "briefing_id": .string(manifest.id),
                "chapter_index": .integer(Int64(targetIdx)),
                "force_refresh": .bool(forceRefresh),
            ])
        )
        guard hostEpoch == epoch, audioGen == gen else { return }
        briefingAudioLoading = false

        guard resp.ok,
              let decoded = try? resp.data?.decode(BriefingChapterAudioDTO.self),
              !decoded.path.isEmpty
        else {
            briefingAudioError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("companion_briefing_err_audio", language: languageProvider())
            return
        }

        briefingAudioPath = decoded.path
        prepareBriefingAudioPlayer(filePath: decoded.path, autoPlay: autoPlay)
    }

    public func toggleBriefingPlayPause() async {
        if let player = briefingPlayer, briefingAudioPath != nil {
            if player.isPlaying {
                player.pause()
                briefingProgressTask?.cancel()
                briefingProgressTask = nil
                briefingIsPlaying = false
                audioFocus.release(.briefing)
                await syncBriefingControl(action: "pause", positionMs: briefingPositionMs)
            } else {
                playPreparedBriefingPlayer()
                await syncBriefingControl(action: "play", positionMs: briefingPositionMs)
            }
        } else {
            await loadBriefingChapterAudio(chapterIndex: briefingChapterIndex, autoPlay: true)
        }
    }

    public func seekBriefing(toMs targetMs: Int64) {
        let maxDur = max(briefingDurationMs, currentBriefingChapter?.durationMs ?? 0)
        let clamped = max(0, maxDur > 0 ? min(targetMs, maxDur) : targetMs)
        briefingPositionMs = clamped
        if let player = briefingPlayer {
            player.currentTime = Double(clamped) / 1000.0
        }
    }

    public func skipBriefing(deltaMs: Int64) {
        seekBriefing(toMs: briefingPositionMs + deltaMs)
    }

    public func previousBriefingChapter() async {
        let target = BriefingPlaybackHelpers.resolvePreviousChapterIndex(
            currentIndex: briefingChapterIndex,
            chapterPositionMs: briefingPositionMs,
            totalChapters: briefingChapters.count
        )
        await selectBriefingChapter(target, autoPlay: briefingIsPlaying)
    }

    @discardableResult
    public func nextBriefingChapter(autoPlay: Bool? = nil) async -> Bool {
        guard let next = BriefingPlaybackHelpers.resolveNextChapterIndex(
            currentIndex: briefingChapterIndex,
            totalChapters: briefingChapters.count
        ) else {
            return false
        }
        await selectBriefingChapter(next, autoPlay: autoPlay ?? briefingIsPlaying)
        return true
    }

    public func cycleBriefingPlaybackRate() async {
        let next = BriefingPlaybackHelpers.nextPlaybackRate(briefingPlaybackRate)
        briefingPlaybackRate = next
        if let player = briefingPlayer {
            player.rate = next
        }
        await syncBriefingControl(action: "rate", playbackRate: next)
    }

    public func submitBriefingBargeIn(utterance: String, includeAudio: Bool = false) async {
        let clean = utterance.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !briefingBargeInSubmitting else { return }

        _ = pauseBriefingForAudioFocus()
        briefingBargeInSubmitting = true
        briefingBargeInError = nil
        let epoch = hostEpoch

        var payload: [String: JSONValue] = [
            "briefing_id": .string(briefingManifest?.id ?? ""),
            "utterance": .string(clean),
            "include_audio": .bool(includeAudio),
        ]
        if let chTitle = currentBriefingChapter?.title, !chTitle.isEmpty {
            payload["chapter_title"] = .string(chTitle)
        }

        let resp = await bridge.dispatch(type: "briefing.bargeIn", payload: .object(payload))
        guard hostEpoch == epoch else { return }
        briefingBargeInSubmitting = false

        if resp.ok, let decoded = try? resp.data?.decode(BriefingBargeInResponseDTO.self) {
            briefingBargeInReceipt = decoded
            briefingBargeInError = nil
            return
        }
        let msg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_briefing_err_barge_in", language: languageProvider())
        briefingBargeInError = msg
        onToast(msg, true)
    }

    public func dismissBriefingReceipt() {
        briefingBargeInReceipt = nil
        briefingBargeInError = nil
    }

    private func syncBriefingControl(
        action: String,
        positionMs: Int64? = nil,
        chapterIndex: Int? = nil,
        playbackRate: Float? = nil
    ) async {
        guard let briefingId = briefingManifest?.id, !briefingId.isEmpty else { return }
        let epoch = hostEpoch
        var payload: [String: JSONValue] = [
            "briefing_id": .string(briefingId),
            "action": .string(action),
        ]
        if let positionMs { payload["position_ms"] = .integer(positionMs) }
        if let chapterIndex { payload["chapter_index"] = .integer(Int64(chapterIndex)) }
        if let playbackRate { payload["playback_rate"] = .number(Double(playbackRate)) }

        let resp = await bridge.dispatch(type: "briefing.control", payload: .object(payload))
        guard hostEpoch == epoch, resp.ok,
              let decoded = try? resp.data?.decode(BriefingControlResponseDTO.self)
        else { return }
        if var sess = briefingSession {
            sess.playback = decoded.playback
            briefingSession = sess
        }
    }

    private func prepareBriefingAudioPlayer(filePath: String, autoPlay: Bool) {
        stopBriefingPlayer(releaseFocus: false)
        let url = URL(fileURLWithPath: filePath)
        do {
            audioSession.configureForMediaPlayback()
            let player = try AVAudioPlayer(contentsOf: url)
            player.enableRate = true
            player.rate = briefingPlaybackRate
            let delegate = AudioPlayerDelegateProxy { [weak self] finished in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.briefingProgressTask?.cancel()
                    self.briefingProgressTask = nil
                    self.briefingPositionMs = self.briefingDurationMs
                    if finished {
                        let advanced = await self.nextBriefingChapter(autoPlay: true)
                        if !advanced {
                            self.briefingIsPlaying = false
                            self.audioFocus.release(.briefing)
                        }
                    } else {
                        self.briefingIsPlaying = false
                        self.audioFocus.release(.briefing)
                    }
                }
            }
            player.delegate = delegate
            player.prepareToPlay()
            briefingPlayer = player
            briefingPlayerDelegate = delegate
            briefingDurationMs = max(Int64(player.duration * 1000), currentBriefingChapter?.durationMs ?? 0)
            briefingPositionMs = 0
            if let ch = currentBriefingChapter {
                briefingReadChapterIds.insert(ch.id)
            }
            if autoPlay {
                playPreparedBriefingPlayer()
            }
        } catch {
            briefingAudioError = TownL10n.string("companion_briefing_err_audio", language: languageProvider())
            briefingIsPlaying = false
        }
    }

    private func playPreparedBriefingPlayer() {
        guard let player = briefingPlayer else { return }
        audioFocus.acquire(.briefing)
        audioSession.configureForMediaPlayback()
        player.rate = briefingPlaybackRate
        player.play()
        briefingIsPlaying = true
        if let ch = currentBriefingChapter {
            briefingReadChapterIds.insert(ch.id)
        }
        startBriefingProgressPoller()
    }

    private func startBriefingProgressPoller() {
        briefingProgressTask?.cancel()
        briefingProgressTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled, let self, self.briefingIsPlaying, let player = self.briefingPlayer else { break }
                self.briefingPositionMs = max(0, Int64(player.currentTime * 1000))
            }
        }
    }

    private func stopBriefingPlayer(releaseFocus: Bool) {
        briefingProgressTask?.cancel()
        briefingProgressTask = nil
        briefingPlayer?.stop()
        briefingPlayer = nil
        briefingPlayerDelegate = nil
        briefingIsPlaying = false
        if releaseFocus {
            audioFocus.release(.briefing)
        }
    }

    // MARK: - QuickTalk

    public func openQuickTalk(prefill: String = "", defaultRoomId: String = "") {
        quickTalkOpen = true
        quickTalkBeat = .listening
        if !prefill.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            quickTalkDraftText = prefill.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if quickTalkSelectedRoomId.isEmpty && !defaultRoomId.isEmpty {
            quickTalkSelectedRoomId = defaultRoomId
        }
        quickTalkError = nil
        quickTalkMicPermissionDenied = false
        Task { await refreshQuickTalkPending() }
    }

    /// Dismisses the QuickTalk sheet while preserving any unsent `quickTalkDraftText`
    /// so accidental sheet swipe-down or network hiccups never drop transcribed dictation.
    public func dismissQuickTalk() {
        quickTalkGen &+= 1
        if recorder.isRecording {
            recorder.cancel()
            audioFocus.release(.quickTalkRecording)
        }
        stopQuickTalkReplyAudio()
        quickTalkOpen = false
        quickTalkRecording = false
        quickTalkRecordingElapsedMs = 0
        quickTalkRecordingLevel = 0
        quickTalkWaveformSamples = []
        quickTalkBeat = .listening
        quickTalkError = nil
        onIsolationRecord(quickTalkDraftText, nil, nil)
    }

    public func updateQuickTalkDraft(_ text: String) {
        quickTalkDraftText = text
        quickTalkError = nil
        onIsolationRecord(text, nil, nil)
    }

    public func clearQuickTalkError() {
        quickTalkError = nil
        quickTalkMicPermissionDenied = false
    }

    public func resetQuickTalkForFollowUp() {
        quickTalkGen &+= 1
        stopQuickTalkReplyAudio()
        quickTalkBeat = .listening
        quickTalkRecording = false
        quickTalkRecordingElapsedMs = 0
        quickTalkRecordingLevel = 0
        quickTalkWaveformSamples = []
        quickTalkResult = nil
        quickTalkError = nil
    }

    public func toggleQuickTalkRecording() async {
        if quickTalkRecording {
            await stopQuickTalkCaptureAndProcess()
            return
        }
        await startQuickTalkCapture()
    }

    public func startQuickTalkCapture() async {
        guard !quickTalkRecording else { return }
        stopQuickTalkReplyAudio()

        let demoSynthesis = isDemoMode()
        if !demoSynthesis {
            let status = audioSession.microphonePermissionStatus()
            if status == .denied {
                quickTalkMicPermissionDenied = true
                quickTalkError = TownL10n.string("companion_quicktalk_err_mic_denied", language: languageProvider())
                return
            }
            if status == .undetermined {
                let granted = await audioSession.requestMicrophonePermission()
                if !granted {
                    quickTalkMicPermissionDenied = true
                    quickTalkError = TownL10n.string("companion_quicktalk_err_mic_denied", language: languageProvider())
                    return
                }
            }
            _ = audioSession.configureForQuickTalkRecording()
        }

        // Strict audio focus exclusion: pause World Radio & Briefing while recording QuickTalk!
        audioFocus.acquire(.quickTalkRecording)
        quickTalkWaveformSamples = []
        quickTalkError = nil
        quickTalkMicPermissionDenied = false

        let started = recorder.start(
            useDemoSynthesis: demoSynthesis,
            onProgress: { [weak self] elapsedMs, level in
                guard let self else { return }
                self.quickTalkRecording = true
                self.quickTalkRecordingElapsedMs = elapsedMs
                self.quickTalkRecordingLevel = level
                self.quickTalkWaveformSamples.append(min(max(level, 0.08), 1.0))
                if self.quickTalkWaveformSamples.count > 28 {
                    self.quickTalkWaveformSamples.removeFirst()
                }
            },
            onAutoStopped: { [weak self] clip in
                guard let self else { return }
                self.audioFocus.release(.quickTalkRecording)
                Task { await self.handleRecordedQuickTalkClip(clip) }
            },
            onError: { [weak self] errMsg in
                guard let self else { return }
                self.audioFocus.release(.quickTalkRecording)
                self.quickTalkRecording = false
                self.quickTalkBeat = .listening
                self.quickTalkError = errMsg
            }
        )
        if started {
            quickTalkRecording = true
            quickTalkRecordingElapsedMs = 0
            quickTalkRecordingLevel = 0
            quickTalkBeat = .listening
        } else {
            audioFocus.release(.quickTalkRecording)
        }
    }

    public func cancelQuickTalkRecording() {
        if recorder.isRecording {
            recorder.cancel()
        }
        audioFocus.release(.quickTalkRecording)
        quickTalkRecording = false
        quickTalkRecordingElapsedMs = 0
        quickTalkRecordingLevel = 0
        quickTalkWaveformSamples = []
        quickTalkBeat = .listening
    }

    public func stopQuickTalkCaptureAndProcess() async {
        let clip = recorder.stop()
        audioFocus.release(.quickTalkRecording)
        quickTalkRecording = false
        await handleRecordedQuickTalkClip(clip)
    }

    private func handleRecordedQuickTalkClip(_ clip: RecordedQuickTalkClip?) async {
        guard let clip else {
            quickTalkError = TownL10n.string("companion_quicktalk_err_empty_audio", language: languageProvider())
            quickTalkBeat = .listening
            return
        }
        await transcribeAndSubmitQuickTalk(
            wavFilePath: clip.url.path,
            language: languageProvider().resolvedCode,
            source: "mobile",
            reviewBeforeSend: quickTalkReviewBeforeSend
        )
    }

    public func transcribeAndSubmitQuickTalk(
        wavFilePath: String,
        language: String = "",
        source: String = "mobile",
        reviewBeforeSend: Bool = true
    ) async {
        let cleanPath = wavFilePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPath.isEmpty else {
            quickTalkError = TownL10n.string("companion_quicktalk_err_empty_audio", language: languageProvider())
            return
        }
        let epoch = hostEpoch
        quickTalkGen &+= 1
        let gen = quickTalkGen

        quickTalkRecording = false
        quickTalkBeat = .transcribing
        quickTalkError = nil

        var payload: [String: JSONValue] = [
            "path": .string(cleanPath),
            "mime_type": .string("audio/wav"),
        ]
        if !language.isEmpty {
            payload["language"] = .string(language)
        }
        let resp = await bridge.dispatch(type: "quicktalk.transcribe", payload: .object(payload))
        guard hostEpoch == epoch, quickTalkGen == gen else { return }

        guard resp.ok, let decoded = try? resp.data?.decode(QuickTalkTranscribeResponseDTO.self) else {
            let code = resp.code?.uppercased() ?? ""
            quickTalkBeat = .listening
            if code == "HOST_OFFLINE" || isOffline() {
                quickTalkError = TownL10n.string("companion_quicktalk_err_offline_voice", language: languageProvider())
            } else {
                quickTalkError = CoreErrorSanitizer.sanitize(resp.message)
                    ?? TownL10n.string("companion_quicktalk_err_transcribe", language: languageProvider())
            }
            return
        }

        var transcript = decoded.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
            transcript = TownL10n.string("ios_demo_w8_quicktalk_transcript", language: .zhHans)
        }
        guard !transcript.isEmpty else {
            quickTalkBeat = .listening
            quickTalkError = TownL10n.string("companion_quicktalk_err_empty_transcript", language: languageProvider())
            return
        }

        if reviewBeforeSend {
            quickTalkBeat = .listening
            quickTalkDraftText = transcript
            quickTalkDemo = decoded.demo
            quickTalkError = nil
            onIsolationRecord(transcript, nil, nil)
        } else {
            await submitQuickTalkInternal(epoch: epoch, gen: gen, utterance: transcript, source: source)
        }
    }

    public func submitQuickTalkText(_ utterance: String, source: String = "mobile") async {
        let clean = utterance.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        if recorder.isRecording {
            cancelQuickTalkRecording()
        }
        stopQuickTalkReplyAudio()
        let epoch = hostEpoch
        quickTalkGen &+= 1
        let gen = quickTalkGen
        await submitQuickTalkInternal(epoch: epoch, gen: gen, utterance: clean, source: source)
    }

    private func submitQuickTalkInternal(epoch: UInt64, gen: UInt64, utterance: String, source: String) async {
        // Offline safeguard: preserve draft if offline simulation is active, or enqueue in offline outbox.
        if isOffline() && isDemoMode() {
            localPreviewSeq += 1
            let item = QuickTalkPendingItemDTO(
                idempotencyKey: "qt_offline_\(localPreviewSeq)",
                utterance: utterance,
                source: source,
                queuedAt: ISO8601DateFormatter().string(from: Date())
            )
            quickTalkPendingItems.insert(item, at: 0)
            quickTalkPendingCount = quickTalkPendingItems.count
            quickTalkCanFlushPending = false
            quickTalkLastUtterance = utterance
            quickTalkDraftText = utterance
            quickTalkBeat = .queued
            quickTalkResult = QuickTalkSubmitResponseDTO(
                status: "queued",
                roomId: quickTalkSelectedRoomId.isEmpty ? "room_scout" : quickTalkSelectedRoomId,
                offlineQueued: true,
                pendingCount: quickTalkPendingCount,
                demo: true
            )
            onIsolationRecord(quickTalkDraftText, nil, nil)
            return
        }

        quickTalkRecording = false
        quickTalkBeat = .submitting
        quickTalkLastUtterance = utterance
        quickTalkError = nil

        let resp = await bridge.dispatch(
            type: "quicktalk.submit",
            payload: .object([
                "utterance": .string(utterance),
                "source": .string(source),
                "include_audio": .bool(true),
            ])
        )
        guard hostEpoch == epoch, quickTalkGen == gen else { return }

        guard resp.ok, let decoded = try? resp.data?.decode(QuickTalkSubmitResponseDTO.self) else {
            // Preserve unsent draft on error so the user never loses dictated text!
            quickTalkBeat = .listening
            quickTalkDraftText = utterance
            quickTalkError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("companion_quicktalk_err_submit", language: languageProvider())
            onIsolationRecord(utterance, nil, nil)
            return
        }

        let isQueued = decoded.offlineQueued || decoded.status.caseInsensitiveCompare("queued") == .orderedSame
        let targetRoom = quickTalkSelectedRoomId.isEmpty ? decoded.roomId : quickTalkSelectedRoomId
        let finalReplyText: String
        if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
            finalReplyText = TownL10n.format("ios_demo_w8_quicktalk_reply", language: .zhHans, utterance)
        } else {
            finalReplyText = decoded.replyText
        }

        quickTalkBeat = isQueued ? .queued : .answered
        quickTalkDraftText = isQueued ? utterance : ""
        quickTalkDemo = decoded.demo
        quickTalkResult = QuickTalkSubmitResponseDTO(
            status: decoded.status,
            roomId: targetRoom,
            messageId: decoded.messageId,
            runId: decoded.runId,
            replyText: finalReplyText,
            friendlyStatusMessage: decoded.friendlyStatusMessage,
            audioPath: decoded.audioPath,
            contentType: decoded.contentType,
            offlineQueued: decoded.offlineQueued,
            pendingCount: decoded.pendingCount,
            demo: decoded.demo
        )
        quickTalkPendingCount = max(decoded.pendingCount, quickTalkPendingItems.count)
        quickTalkError = nil
        onIsolationRecord(quickTalkDraftText, nil, nil)

        if decoded.offlineQueued || decoded.pendingCount > 0 {
            await refreshQuickTalkPending()
        }
    }

    public func refreshQuickTalkPending() async {
        let epoch = hostEpoch
        let resp = await bridge.dispatch(type: "quicktalk.pending", payload: nil)
        guard hostEpoch == epoch, resp.ok,
              let decoded = try? resp.data?.decode(QuickTalkPendingResponseDTO.self)
        else { return }
        quickTalkPendingItems = decoded.items
        quickTalkPendingCount = decoded.count
        quickTalkCanFlushPending = decoded.canFlush && !isOffline()
        quickTalkDemo = decoded.demo || quickTalkDemo
    }

    public func flushQuickTalkPending() async {
        guard !quickTalkFlushingPending else { return }
        let epoch = hostEpoch
        quickTalkFlushingPending = true
        quickTalkError = nil

        let resp = await bridge.dispatch(type: "quicktalk.flush", payload: nil)
        guard hostEpoch == epoch else { return }
        quickTalkFlushingPending = false

        guard resp.ok, let decoded = try? resp.data?.decode(QuickTalkFlushResponseDTO.self) else {
            quickTalkError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("companion_quicktalk_err_submit", language: languageProvider())
            return
        }
        quickTalkPendingItems = decoded.items
        quickTalkPendingCount = decoded.remaining
        if decoded.flushed > 0 {
            onToast(TownL10n.format("companion_quicktalk_flushed_toast", language: languageProvider(), Int64(decoded.flushed)), false)
        }
    }

    public func toggleQuickTalkReplyAudio() {
        if quickTalkReplyAudioPlaying {
            stopQuickTalkReplyAudio()
            return
        }
        guard let path = quickTalkResult?.audioPath, !path.isEmpty else { return }
        do {
            audioFocus.acquire(.briefing)
            audioSession.configureForMediaPlayback()
            let player = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: path))
            let delegate = AudioPlayerDelegateProxy { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.stopQuickTalkReplyAudio()
                }
            }
            player.delegate = delegate
            player.prepareToPlay()
            player.play()
            quickTalkReplyPlayer = player
            quickTalkReplyDelegate = delegate
            quickTalkReplyAudioPlaying = true
        } catch {
            stopQuickTalkReplyAudio()
        }
    }

    public func stopQuickTalkReplyAudio() {
        quickTalkReplyPlayer?.stop()
        quickTalkReplyPlayer = nil
        quickTalkReplyDelegate = nil
        quickTalkReplyAudioPlaying = false
    }

    // MARK: - Pinned Widget Cards & Commute Briefing (PR #543 parity)

    public func loadPinnedCards(refresh: Bool = true, quiet: Bool = false) async {
        if pinnedMutating || (quiet && pinnedLoading) { return }
        let epoch = hostEpoch
        pinnedGen &+= 1
        let gen = pinnedGen

        if !quiet {
            pinnedLoading = true
            pinnedError = nil
        }

        let resp = await bridge.dispatch(
            type: "pinned.list",
            payload: .object(["refresh": .bool(refresh)])
        )
        guard hostEpoch == epoch, pinnedGen == gen else { return }

        if resp.ok, let decoded = try? resp.data?.decode(PinnedWidgetListResponseDTO.self) {
            if decoded.demo {
                let localizedItems = demoFixturesProvider(languageProvider()).localizeDemoPinnedCards(decoded.items)
                applyPinnedList(
                    PinnedWidgetListResponseDTO(
                        items: localizedItems,
                        maxWidgets: decoded.maxWidgets,
                        maxDesktopPinned: decoded.maxDesktopPinned,
                        desktopPinnedCount: localizedItems.filter(\.desktopPinned).count,
                        demo: true
                    )
                )
            } else {
                applyPinnedList(decoded)
            }
            return
        }

        if isDemoMode() && !pinnedLoaded {
            let seed = demoFixturesProvider(languageProvider())
            applyPinnedList(
                PinnedWidgetListResponseDTO(
                    items: seed.pinnedCards,
                    maxWidgets: 20,
                    maxDesktopPinned: 3,
                    desktopPinnedCount: seed.pinnedCards.filter(\.desktopPinned).count,
                    demo: true
                )
            )
            return
        }

        pinnedLoading = false
        pinnedLoaded = true
        pinnedError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_err_load_failed", language: languageProvider())
    }

    public func createPinnedCard(
        title: String,
        headline: String,
        sourceRoomId: String,
        sizePreset: PinnedWidgetSizePreset,
        desktopPinned: Bool,
        metrics: [PinnedWidgetMetricDTO],
        workspace: WorkspaceLease? = nil,
        onWorkspaceChanged: (@MainActor () -> Void)? = nil
    ) async -> Bool {
        if let workspace, !workspace.isCurrent { return false }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty, !pinnedMutating else { return false }
        let cleanMetrics = metrics.filter {
            !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }

        let epoch = hostEpoch
        pinnedMutating = true
        pinnedError = nil

        var payload: [String: JSONValue] = [
            "title": .string(cleanTitle),
            "size_preset": .string(sizePreset.wire),
            "desktop_pinned": .bool(desktopPinned),
        ]
        if !headline.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["headline"] = .string(headline.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !sourceRoomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["source_room_id"] = .string(sourceRoomId.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !cleanMetrics.isEmpty {
            payload["metrics"] = .array(cleanMetrics.map { m in
                .object([
                    "label": .string(m.label.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "value": .string(m.value.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "tone": .string(m.resolvedTone.wire),
                ])
            })
        }

        let resp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                pinnedMutating = false
                return false
            }
            resp = await bridge.dispatch(type: "pinned.create", payload: .object(payload), workspace: workspace)
            if resp.code == "WORKSPACE_CHANGED" {
                if hostEpoch == epoch { pinnedMutating = false }
                workspace.invalidate()
                onWorkspaceChanged?()
                return false
            }
            guard hostEpoch == epoch, workspace.isCurrent else {
                if hostEpoch == epoch { pinnedMutating = false }
                return false
            }
        } else {
            resp = await bridge.dispatch(type: "pinned.create", payload: .object(payload))
            guard hostEpoch == epoch else { return false }
        }

        if resp.ok, let decoded = try? resp.data?.decode(PinnedWidgetMutationResponseDTO.self) {
            if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
                let localized = demoFixturesProvider(.zhHans).localizeDemoPinnedCards(decoded.list.items)
                applyPinnedList(PinnedWidgetListResponseDTO(
                    items: localized,
                    maxWidgets: decoded.list.maxWidgets,
                    maxDesktopPinned: decoded.list.maxDesktopPinned,
                    desktopPinnedCount: localized.filter(\.desktopPinned).count,
                    demo: true
                ))
            } else {
                applyPinnedList(decoded.list)
            }
            onToast(TownL10n.string("companion_pinned_created_toast", language: languageProvider()), false)
            return true
        }

        pinnedMutating = false
        let msg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_pinned_err_save", language: languageProvider())
        pinnedError = msg
        onToast(msg, true)
        return false
    }

    public func updatePinnedCard(
        widgetId: String,
        title: String,
        headline: String,
        sizePreset: PinnedWidgetSizePreset,
        desktopPinned: Bool,
        metrics: [PinnedWidgetMetricDTO]
    ) async -> Bool {
        let cleanId = widgetId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !cleanTitle.isEmpty, !pinnedMutating else { return false }
        let cleanMetrics = metrics.filter {
            !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }

        let epoch = hostEpoch
        pinnedMutating = true
        pinnedError = nil

        let payload: [String: JSONValue] = [
            "widget_id": .string(cleanId),
            "title": .string(cleanTitle),
            "headline": .string(headline.trimmingCharacters(in: .whitespacesAndNewlines)),
            "size_preset": .string(sizePreset.wire),
            "desktop_pinned": .bool(desktopPinned),
            "metrics": .array(cleanMetrics.map { m in
                .object([
                    "label": .string(m.label.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "value": .string(m.value.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "tone": .string(m.resolvedTone.wire),
                ])
            }),
        ]

        let resp = await bridge.dispatch(type: "pinned.update", payload: .object(payload))
        guard hostEpoch == epoch else { return false }

        if resp.ok, let decoded = try? resp.data?.decode(PinnedWidgetMutationResponseDTO.self) {
            if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
                let localized = demoFixturesProvider(.zhHans).localizeDemoPinnedCards(decoded.list.items)
                applyPinnedList(PinnedWidgetListResponseDTO(
                    items: localized,
                    maxWidgets: decoded.list.maxWidgets,
                    maxDesktopPinned: decoded.list.maxDesktopPinned,
                    desktopPinnedCount: localized.filter(\.desktopPinned).count,
                    demo: true
                ))
            } else {
                applyPinnedList(decoded.list)
            }
            onToast(TownL10n.string("companion_pinned_saved_toast", language: languageProvider()), false)
            return true
        }

        pinnedMutating = false
        let msg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_pinned_err_save", language: languageProvider())
        pinnedError = msg
        onToast(msg, true)
        return false
    }

    public func toggleDesktopPin(for card: PinnedWidgetDTO) async -> Bool {
        let nextDesktop = !card.desktopPinned
        if nextDesktop && !PinnedCardsHelpers.canEnableDesktopPin(
            editingCard: card,
            currentDesktopCount: pinnedDesktopCount,
            maxDesktop: pinnedMaxDesktopPinned
        ) {
            let msg = TownL10n.format(
                "companion_pinned_desktop_limit_reached",
                language: languageProvider(),
                Int64(pinnedDesktopCount),
                Int64(pinnedMaxDesktopPinned)
            )
            onToast(msg, true)
            return false
        }
        return await updatePinnedCard(
            widgetId: card.id,
            title: card.title,
            headline: card.summary.headline,
            sizePreset: card.resolvedSizePreset,
            desktopPinned: nextDesktop,
            metrics: card.summary.metrics
        )
    }

    public func deletePinnedCard(widgetId: String, expectedUpdatedAt: String? = nil) async -> Bool {
        let cleanId = widgetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !pinnedMutating else { return false }

        let epoch = hostEpoch
        pinnedMutating = true
        pinnedError = nil
        pinnedGen &+= 1

        var payload: [String: JSONValue] = ["widget_id": .string(cleanId)]
        if let expectedUpdatedAt, !expectedUpdatedAt.isEmpty {
            payload["expected_updated_at"] = .string(expectedUpdatedAt)
        }

        let resp = await bridge.dispatch(type: "pinned.delete", payload: .object(payload))
        guard hostEpoch == epoch else { return false }

        if resp.ok, let decoded = try? resp.data?.decode(PinnedWidgetDeleteResponseDTO.self) {
            if decoded.demo && languageProvider().resolvedCode == "zh-Hans" {
                let localized = demoFixturesProvider(.zhHans).localizeDemoPinnedCards(decoded.list.items)
                applyPinnedList(PinnedWidgetListResponseDTO(
                    items: localized,
                    maxWidgets: decoded.list.maxWidgets,
                    maxDesktopPinned: decoded.list.maxDesktopPinned,
                    desktopPinnedCount: localized.filter(\.desktopPinned).count,
                    demo: true
                ))
            } else {
                applyPinnedList(decoded.list)
            }
            onToast(TownL10n.string("companion_pinned_deleted_toast", language: languageProvider()), false)
            return true
        }

        pinnedMutating = false
        let msg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("companion_pinned_err_delete", language: languageProvider())
        pinnedError = msg
        onToast(msg, true)
        return false
    }

    public func renderCommute(
        card: PinnedWidgetDTO,
        preview: CommuteSettingsDTO? = nil,
        outlineId: String? = nil,
        audioIndex: Int? = nil
    ) async -> CommuteOutlineDTO? {
        let epoch = hostEpoch
        var payload: [String: JSONValue] = [
            "widget_id": .string(card.id),
            "expected_updated_at": .string(card.updatedAt),
        ]
        if let preview {
            payload["preview"] = .object([
                "days": .integer(Int64(preview.days)),
                "seconds": .integer(Int64(preview.seconds)),
                "room_ids": .array(preview.roomIds.map { .string($0) }),
            ])
        }
        if let outlineId {
            payload["outline_id"] = .string(outlineId)
        }
        if let audioIndex {
            payload["audio_index"] = .integer(Int64(audioIndex))
        }
        let resp = await bridge.dispatch(type: "pinned.briefing", payload: .object(payload))
        guard hostEpoch == epoch, resp.ok,
              let decoded = try? resp.data?.decode(CommuteOutlineDTO.self)
        else { return nil }
        return decoded
    }

    public func saveCommute(
        title: String,
        settings: CommuteSettingsDTO,
        card: PinnedWidgetDTO? = nil,
        sourceMessageId: String? = nil
    ) async -> Bool {
        guard !pinnedMutating, let firstRoom = settings.roomIds.first, !firstRoom.isEmpty else { return false }
        let epoch = hostEpoch
        pinnedGen &+= 1
        pinnedMutating = true
        pinnedError = nil

        var payload: [String: JSONValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
            "briefing": .object([
                "days": .integer(Int64(settings.days)),
                "seconds": .integer(Int64(settings.seconds)),
                "room_ids": .array(settings.roomIds.map { .string($0) }),
            ]),
        ]
        if let card {
            payload["widget_id"] = .string(card.id)
            payload["expected_updated_at"] = .string(card.updatedAt)
        } else {
            payload["source_message_id"] = .string(sourceMessageId ?? "")
            payload["source_room_id"] = .string(firstRoom)
            payload["size_preset"] = .string("wide")
        }

        let resp = await bridge.dispatch(
            type: card == nil ? "pinned.create" : "pinned.update",
            payload: .object(payload)
        )
        guard hostEpoch == epoch else { return false }
        if resp.ok,
           let saved = try? resp.data?.decode(PinnedWidgetMutationResponseDTO.self),
           saved.widget.summary.briefing != nil
        {
            applyPinnedList(saved.list)
            return true
        }
        let isConflict = resp.code == "PINNED_WIDGET_CONFLICT"
        let msg = TownL10n.string(isConflict ? "commute_conflict" : "companion_pinned_err_save", language: languageProvider())
        pinnedMutating = false
        pinnedError = msg
        onToast(msg, true)
        return false
    }

    public func playCommuteAudioData(_ data: Data, onComplete: @escaping @MainActor () -> Void) -> Bool {
        stopCommuteAudio()
        do {
            audioFocus.acquire(.briefing)
            audioSession.configureForMediaPlayback()
            let player = try AVAudioPlayer(data: data)
            let delegate = AudioPlayerDelegateProxy { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.stopCommuteAudio()
                    onComplete()
                }
            }
            player.delegate = delegate
            player.prepareToPlay()
            player.play()
            commuteAudioPlayer = player
            commuteAudioDelegate = delegate
            return true
        } catch {
            return false
        }
    }

    public func stopCommuteAudio() {
        commuteAudioPlayer?.stop()
        commuteAudioPlayer = nil
        commuteAudioDelegate = nil
    }

    private func applyPinnedList(_ list: PinnedWidgetListResponseDTO) {
        pinnedLoading = false
        pinnedMutating = false
        pinnedLoaded = true
        pinnedDemo = list.demo
        pinnedError = nil
        pinnedItems = list.items
        pinnedMaxWidgets = max(1, list.maxWidgets)
        pinnedMaxDesktopPinned = max(1, list.maxDesktopPinned)
        pinnedDesktopCount = max(0, list.desktopPinnedCount)
        onIsolationRecord(nil, list.items.map(\.id), nil)
    }
}

private final class AudioPlayerDelegateProxy: NSObject, AVAudioPlayerDelegate, @unchecked Sendable {
    private let onFinish: @Sendable (Bool) -> Void

    init(onFinish: @escaping @Sendable (Bool) -> Void) {
        self.onFinish = onFinish
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        onFinish(flag)
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        onFinish(false)
    }
}
