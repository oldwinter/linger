import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

final class Wave3CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave3-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreRoomsChatMessagesReactionsPinsUploadsThreadsAndOrganization() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave3",
            versionCode: 3,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)

        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave3",
            versionCode: 3,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))
        defer {
            Task { _ = await runtime.stop() }
        }

        // 1. Snapshot rooms & room:room_acme detail from real Go corebridge
        let initialSnap = await runtime.snapshot(scopes: ["core", "rooms", "room:room_acme"], roomId: "room_acme", runId: nil, sinceRev: 0)
        XCTAssertTrue(initialSnap.ok)
        let roomsScope = try XCTUnwrap(initialSnap.decodeScope(RoomsScopeDTO.self, forKey: "rooms"))
        XCTAssertGreaterThanOrEqual(roomsScope.rooms.count, 5)
        XCTAssertEqual(roomsScope.workingRoomIds["room_scout"], true)
        XCTAssertFalse(roomsScope.pendingDecisions.isEmpty)

        let acmeDetail = try XCTUnwrap(initialSnap.decodeScope(RoomDetailScopeDTO.self, forKey: "room:room_acme"))
        XCTAssertEqual(acmeDetail.roomId, "room_acme")
        XCTAssertEqual(acmeDetail.messages.count, 4)

        // 2. Real Go rooms.setDraft & rooms.sendMessage
        let draftResp = await runtime.dispatch(
            type: "rooms.setDraft",
            payload: .object(["room_id": .string("room_acme"), "text": .string("Draft check")])
        )
        XCTAssertTrue(draftResp.ok)

        let sendResp = await runtime.dispatch(
            type: "rooms.sendMessage",
            payload: .object(["room_id": .string("room_acme"), "text": .string("Wave 3 Swift message")])
        )
        XCTAssertTrue(sendResp.ok)
        let afterSendSnap = await runtime.snapshot(scopes: ["room:room_acme"], roomId: "room_acme", runId: nil, sinceRev: 0)
        let afterSendDetail = try XCTUnwrap(afterSendSnap.decodeScope(RoomDetailScopeDTO.self, forKey: "room:room_acme"))
        XCTAssertEqual(afterSendDetail.messages.count, 5)
        XCTAssertEqual(afterSendDetail.messages.last?.rawMessage, "Wave 3 Swift message")

        // 3. Real Go reactions (rooms.react / rooms.unreact)
        let reactResp = await runtime.dispatch(
            type: "rooms.react",
            payload: .object(["room_id": .string("room_acme"), "message_id": .string("msg_acme_1"), "reaction_id": .string("+1")])
        )
        XCTAssertTrue(reactResp.ok)
        let reactedSnap = await runtime.snapshot(scopes: ["room:room_acme"], roomId: "room_acme", runId: nil, sinceRev: 0)
        let reactedMsg = try XCTUnwrap(reactedSnap.decodeScope(RoomDetailScopeDTO.self, forKey: "room:room_acme")?.messages.first { $0.id == "msg_acme_1" })
        XCTAssertTrue(reactedMsg.reactions.contains { $0.reactionId == "+1" && $0.isReactedBy("act_alex") })

        let unreactResp = await runtime.dispatch(
            type: "rooms.unreact",
            payload: .object(["room_id": .string("room_acme"), "message_id": .string("msg_acme_1"), "reaction_id": .string("+1")])
        )
        XCTAssertTrue(unreactResp.ok)

        // 4. Real Go pins, forward, and thread creation
        let pinResp = await runtime.dispatch(type: "rooms.pinMessage", payload: .object(["room_id": .string("room_acme"), "message_id": .string("msg_acme_2")]))
        XCTAssertTrue(pinResp.ok)
        let listPinsResp = await runtime.dispatch(type: "rooms.listPins", payload: .object(["room_id": .string("room_acme")]))
        XCTAssertTrue(listPinsResp.ok)

        let fwdResp = await runtime.dispatch(
            type: "rooms.forwardMessage",
            payload: .object([
                "room_id": .string("room_acme"),
                "message_id": .string("msg_acme_1"),
                "target_room_id": .string("room_release"),
            ])
        )
        XCTAssertTrue(fwdResp.ok)

        let threadResp = await runtime.dispatch(
            type: "rooms.openThread",
            payload: .object(["room_id": .string("room_acme"), "message_id": .string("msg_acme_2")])
        )
        XCTAssertTrue(threadResp.ok)
        let openedThread = try XCTUnwrap(try threadResp.data?.decode(OpenThreadResponseDTO.self))
        XCTAssertEqual(openedThread.threadRoomId, "thread_msg_acme_2")

        // 5. Real Go attachment upload inside confined cacheDir + path-confinement rejection outside cacheDir
        let stagedFile = dirs.cache.appendingPathComponent("wave3-upload.png")
        try Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).write(to: stagedFile)
        let uploadResp = await runtime.dispatch(
            type: "rooms.uploadAttachment",
            payload: .object([
                "room_id": .string("room_acme"),
                "path": .string(stagedFile.path),
                "filename": .string("wave3-upload.png"),
                "media_type": .string("image/png"),
            ])
        )
        XCTAssertTrue(uploadResp.ok, "Expected upload ok, got: \(uploadResp.message ?? "nil")")
        let uploadDTO = try XCTUnwrap(try uploadResp.data?.decode(UploadAttachmentResponseDTO.self))
        XCTAssertFalse(uploadDTO.upload.id.isEmpty)

        let cancelResp = await runtime.dispatch(
            type: "rooms.cancelUpload",
            payload: .object(["room_id": .string("room_acme"), "upload_id": .string(uploadDTO.upload.id)])
        )
        XCTAssertTrue(cancelResp.ok)

        // Path outside cacheDir/dataDir MUST be rejected by Go confinement check!
        let escapedResp = await runtime.dispatch(
            type: "rooms.uploadAttachment",
            payload: .object(["room_id": .string("room_acme"), "path": .string("/etc/hosts")])
        )
        XCTAssertFalse(escapedResp.ok)
        XCTAssertEqual(escapedResp.code, "INVALID_PATH")

        // 6. Real Go room organization (custom section create/assign/collapse/sort/delete) & inspect/archive
        let secCreate = await runtime.dispatch(
            type: "rooms.section.create",
            payload: .object(["name": .string("Priority"), "initial_room_id": .string("room_release")])
        )
        XCTAssertTrue(secCreate.ok)
        let secId = try XCTUnwrap(secCreate.data?.objectValue?["section"]?.objectValue?["id"]?.stringValue)

        let sortResp = await runtime.dispatch(type: "rooms.setSortMode", payload: .object(["sort_mode": .string("running-first")]))
        XCTAssertTrue(sortResp.ok)
        let collapseResp = await runtime.dispatch(type: "rooms.section.toggleCollapse", payload: .object(["section_id": .string("custom:\(secId)")]))
        XCTAssertTrue(collapseResp.ok)
        let deleteSecResp = await runtime.dispatch(type: "rooms.section.delete", payload: .object(["section_id": .string(secId)]))
        XCTAssertTrue(deleteSecResp.ok)

        let inspectResp = await runtime.dispatch(type: "rooms.inspect", payload: .object(["room_id": .string("room_acme")]))
        XCTAssertTrue(inspectResp.ok)
        let inspectDTO = try XCTUnwrap(try inspectResp.data?.decode(RoomInspectDTO.self))
        XCTAssertEqual(inspectDTO.roomId, "room_acme")

        let archiveResp = await runtime.dispatch(type: "rooms.archive", payload: .object(["room_id": .string("room_release"), "archived": .bool(true)]))
        XCTAssertTrue(archiveResp.ok)
        let restoreResp = await runtime.dispatch(type: "rooms.archive", payload: .object(["room_id": .string("room_release"), "archived": .bool(false)]))
        XCTAssertTrue(restoreResp.ok)

        // 7. Zero C ABI buffer leaks
        let diag = await runtime.diagnostics()
        XCTAssertEqual(diag.freedBufferCount, diag.dispatchCount + diag.snapshotCount)

        let rc = await runtime.stop()
        XCTAssertEqual(rc, 0)
    }
}
