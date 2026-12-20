import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Real Go `LingerCore.xcframework` end-to-end integration test exercising all Wave 8 actions:
/// - Voice (`voice.prepareSession`, `voice.endSession`)
/// - QuickTalk (`quicktalk.transcribe` with real staged WAV file, `quicktalk.submit`, `quicktalk.pending`, `quicktalk.flush`)
/// - Briefing (`briefing.latest`, `briefing.generate`, `briefing.chapterAudio` with real WAV output, `briefing.control`, `briefing.bargeIn`)
/// - World Radio (`worldRadio.getPreferences`, `toggleFavorite`, `setFilters`, `recordListen`, `addCustomStation`, `exportPreferences`, `importPreferences`)
/// - Pinned Cards (`pinned.list`, `pinned.create`, `pinned.update`, `pinned.delete`)
final class Wave8CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave8-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreBridgeWave8VoiceQuickTalkBriefingWorldRadioAndPinnedCards() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave8",
            versionCode: 8,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave8",
            versionCode: 8,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))
        defer { Task { _ = await runtime.stop() } }

        // 1. Voice prepareSession & endSession over Go FFI
        let prepResp = await runtime.dispatch(
            type: "voice.prepareSession",
            payload: .object([
                "room_id": .string("room_scout"),
                "purpose": .string("live"),
            ])
        )
        XCTAssertTrue(prepResp.ok, "voice.prepareSession failed: \(prepResp.message ?? "")")
        let prepared = try XCTUnwrap(try prepResp.data?.decode(VoicePreparedSessionDTO.self))
        XCTAssertTrue(prepared.allowed)
        XCTAssertTrue(prepared.demo)

        let endResp = await runtime.dispatch(
            type: "voice.endSession",
            payload: .object(["session_id": .string(prepared.sessionId ?? "demo_sess")])
        )
        XCTAssertTrue(endResp.ok, "voice.endSession failed: \(endResp.message ?? "")")

        // 2. QuickTalk transcribe (real staged WAV in cache_dir), submit, pending, flush
        let pcmData = Data(repeating: 0x05, count: 3_200)
        var wavData = WAVHeaderCodec.buildWavHeaderBytes(pcmDataBytes: pcmData.count)
        wavData.append(pcmData)
        let wavURL = dirs.cache.appendingPathComponent("quicktalk-test.wav")
        try wavData.write(to: wavURL, options: .atomic)

        let txResp = await runtime.dispatch(
            type: "quicktalk.transcribe",
            payload: .object([
                "path": .string(wavURL.path),
                "mime_type": .string("audio/wav"),
                "language": .string("en"),
            ])
        )
        XCTAssertTrue(txResp.ok, "quicktalk.transcribe failed: \(txResp.message ?? "")")
        let txDto = try XCTUnwrap(try txResp.data?.decode(QuickTalkTranscribeResponseDTO.self))
        XCTAssertFalse(txDto.transcript.isEmpty)

        let qtSubResp = await runtime.dispatch(
            type: "quicktalk.submit",
            payload: .object([
                "utterance": .string("Verify Wave 8 QuickTalk over Go CoreBridge"),
                "source": .string("mobile"),
                "include_audio": .bool(true),
            ])
        )
        XCTAssertTrue(qtSubResp.ok, "quicktalk.submit failed: \(qtSubResp.message ?? "")")
        let qtSubDto = try XCTUnwrap(try qtSubResp.data?.decode(QuickTalkSubmitResponseDTO.self))
        XCTAssertFalse(qtSubDto.replyText.isEmpty)

        let qtPendResp = await runtime.dispatch(type: "quicktalk.pending", payload: nil)
        XCTAssertTrue(qtPendResp.ok, "quicktalk.pending failed: \(qtPendResp.message ?? "")")
        let qtFlushResp = await runtime.dispatch(type: "quicktalk.flush", payload: nil)
        XCTAssertTrue(qtFlushResp.ok, "quicktalk.flush failed: \(qtFlushResp.message ?? "")")

        // 3. Briefing latest, generate, real synthesized chapter WAV audio, control, bargeIn
        let briefLatest = await runtime.dispatch(type: "briefing.latest", payload: nil)
        XCTAssertTrue(briefLatest.ok, "briefing.latest failed: \(briefLatest.message ?? "")")

        let briefGen = await runtime.dispatch(
            type: "briefing.generate",
            payload: .object([
                "style": .string("duo"),
                "target_duration_sec": .integer(240),
                "synthesize_audio": .bool(true),
            ])
        )
        XCTAssertTrue(briefGen.ok, "briefing.generate failed: \(briefGen.message ?? "")")
        let briefGenDto = try XCTUnwrap(try briefGen.data?.decode(BriefingGenerateResponseDTO.self))
        XCTAssertFalse(briefGenDto.session.manifest.id.isEmpty)
        XCTAssertFalse(briefGenDto.session.manifest.chapters.isEmpty)

        let audioResp = await runtime.dispatch(
            type: "briefing.chapterAudio",
            payload: .object([
                "briefing_id": .string(briefGenDto.session.manifest.id),
                "chapter_index": .integer(0),
            ])
        )
        XCTAssertTrue(audioResp.ok, "briefing.chapterAudio failed: \(audioResp.message ?? "")")
        let audioDto = try XCTUnwrap(try audioResp.data?.decode(BriefingChapterAudioDTO.self))
        XCTAssertTrue(FileManager.default.fileExists(atPath: audioDto.path))
        let diskAudio = try Data(contentsOf: URL(fileURLWithPath: audioDto.path))
        XCTAssertTrue(WAVHeaderCodec.isValidRIFFWAV(diskAudio))

        let ctrlResp = await runtime.dispatch(
            type: "briefing.control",
            payload: .object([
                "briefing_id": .string(briefGenDto.session.manifest.id),
                "action": .string("rate"),
                "playback_rate": .number(1.25),
            ])
        )
        XCTAssertTrue(ctrlResp.ok, "briefing.control failed: \(ctrlResp.message ?? "")")

        let bargeResp = await runtime.dispatch(
            type: "briefing.bargeIn",
            payload: .object([
                "briefing_id": .string(briefGenDto.session.manifest.id),
                "utterance": .string("Summarize the release checks"),
            ])
        )
        XCTAssertTrue(bargeResp.ok, "briefing.bargeIn failed: \(bargeResp.message ?? "")")
        let bargeDto = try XCTUnwrap(try bargeResp.data?.decode(BriefingBargeInResponseDTO.self))
        XCTAssertFalse(bargeDto.acknowledgementText.isEmpty)

        // 4. World Radio persistence: getPreferences, toggleFavorite, setFilters, recordListen, addCustomStation, export/import
        let wrGet = await runtime.dispatch(type: "worldRadio.getPreferences", payload: nil)
        XCTAssertTrue(wrGet.ok, "worldRadio.getPreferences failed: \(wrGet.message ?? "")")

        let wrFav = await runtime.dispatch(
            type: "worldRadio.toggleFavorite",
            payload: .object([
                "station_uuid": .string("st_fip_paris"),
                "name": .string("FIP Paris"),
                "country_code": .string("FR"),
                "city": .string("Paris"),
                "lat": .number(48.8566),
                "lon": .number(2.3522),
                "stream_url": .string("https://icecast.radiofrance.fr/fip-midfi.mp3"),
                "https_ready": .bool(true),
            ])
        )
        XCTAssertTrue(wrFav.ok, "worldRadio.toggleFavorite failed: \(wrFav.message ?? "")")
        let wrFavDto = try XCTUnwrap(try wrFav.data?.decode(WorldRadioPrefsResponseDTO.self))
        XCTAssertEqual(wrFavDto.prefs.favorites.count, 1)

        let wrFilter = await runtime.dispatch(
            type: "worldRadio.setFilters",
            payload: .object([
                "globe_theme": .string("dotscape_glass"),
                "auto_roam_minutes": .integer(15),
                "language_filter_mode": .string("all"),
            ])
        )
        XCTAssertTrue(wrFilter.ok, "worldRadio.setFilters failed: \(wrFilter.message ?? "")")

        let wrListen = await runtime.dispatch(
            type: "worldRadio.recordListen",
            payload: .object(["country_code": .string("FR"), "minutes": .integer(5)])
        )
        XCTAssertTrue(wrListen.ok, "worldRadio.recordListen failed: \(wrListen.message ?? "")")

        let wrByo = await runtime.dispatch(
            type: "worldRadio.addCustomStation",
            payload: .object([
                "station_uuid": .string("custom-test"),
                "name": .string("Custom Jazz"),
                "country_code": .string("US"),
                "city": .string("New York"),
                "stream_url": .string("https://stream.example.org/jazz.aac"),
            ])
        )
        XCTAssertTrue(wrByo.ok, "worldRadio.addCustomStation failed: \(wrByo.message ?? "")")

        let wrExp = await runtime.dispatch(type: "worldRadio.exportPreferences", payload: nil)
        XCTAssertTrue(wrExp.ok, "worldRadio.exportPreferences failed: \(wrExp.message ?? "")")
        let expDto = try XCTUnwrap(try wrExp.data?.decode(WorldRadioExportResponseDTO.self))
        XCTAssertTrue(expDto.json.contains("st_fip_paris"))

        let wrImp = await runtime.dispatch(
            type: "worldRadio.importPreferences",
            payload: .object(["json": .string(expDto.json)])
        )
        XCTAssertTrue(wrImp.ok, "worldRadio.importPreferences failed: \(wrImp.message ?? "")")

        // 5. Pinned Cards CRUD over Go FFI
        let pinList = await runtime.dispatch(type: "pinned.list", payload: .object(["refresh": .bool(true)]))
        XCTAssertTrue(pinList.ok, "pinned.list failed: \(pinList.message ?? "")")
        let initialList = try XCTUnwrap(try pinList.data?.decode(PinnedWidgetListResponseDTO.self))
        let initialCount = initialList.items.count

        let pinCreate = await runtime.dispatch(
            type: "pinned.create",
            payload: .object([
                "title": .string("Wave 8 FFI Card"),
                "headline": .string("Live Go CoreBridge persistence verified"),
                "source_room_id": .string("room_scout"),
                "size_preset": .string("medium"),
                "desktop_pinned": .bool(false),
                "metrics": .array([
                    .object(["label": .string("Status"), "value": .string("Green"), "tone": .string("positive")]),
                ]),
            ])
        )
        XCTAssertTrue(pinCreate.ok, "pinned.create failed: \(pinCreate.message ?? "")")
        let createdMut = try XCTUnwrap(try pinCreate.data?.decode(PinnedWidgetMutationResponseDTO.self))
        XCTAssertEqual(createdMut.list.items.count, initialCount + 1)

        let pinUpdate = await runtime.dispatch(
            type: "pinned.update",
            payload: .object([
                "widget_id": .string(createdMut.widget.id),
                "title": .string("Wave 8 FFI Card Updated"),
                "headline": .string("Updated cleanly"),
                "size_preset": .string("wide"),
                "desktop_pinned": .bool(false),
            ])
        )
        XCTAssertTrue(pinUpdate.ok, "pinned.update failed: \(pinUpdate.message ?? "")")

        let pinDelete = await runtime.dispatch(
            type: "pinned.delete",
            payload: .object(["widget_id": .string(createdMut.widget.id)])
        )
        XCTAssertTrue(pinDelete.ok, "pinned.delete failed: \(pinDelete.message ?? "")")
        let deletedDto = try XCTUnwrap(try pinDelete.data?.decode(PinnedWidgetDeleteResponseDTO.self))
        XCTAssertEqual(deletedDto.list.items.count, initialCount)
    }
}
