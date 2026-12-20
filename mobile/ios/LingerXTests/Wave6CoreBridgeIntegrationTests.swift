import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave6CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave6-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreBridgeWorkIssuesRoutinesPocketAndHelpersActions() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave6",
            versionCode: 6,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave6",
            versionCode: 6,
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

        // 1. Work Issues CRUD + Comments over real Go LingerCore.xcframework
        let listResp = await runtime.dispatch(
            type: "work.listFiltered",
            payload: .object(["include_archived": .bool(true), "limit": .number(50)])
        )
        XCTAssertTrue(listResp.ok, "work.listFiltered failed: \(listResp.message ?? "")")
        let listDto = try XCTUnwrap(try listResp.data?.decode(WorkItemListResultDTO.self))
        XCTAssertFalse(listDto.items.isEmpty)

        let createIssueResp = await runtime.dispatch(
            type: "work.create",
            payload: .object([
                "kind": .string("task"),
                "title": .string("Wave 6 CoreBridge integration check"),
                "description": .string("Created through real Go xcframework"),
                "priority": .string("high"),
            ])
        )
        XCTAssertTrue(createIssueResp.ok, "work.create failed: \(createIssueResp.message ?? "")")
        let createdIssue = try XCTUnwrap((try createIssueResp.data?.decode(WorkItemMutationResultDTO.self))?.workItem)
        XCTAssertFalse(createdIssue.id.isEmpty)

        let detailResp = await runtime.dispatch(
            type: "work.detail",
            payload: .object(["work_item_id": .string(createdIssue.id), "kind": .string("task")])
        )
        XCTAssertTrue(detailResp.ok, "work.detail failed: \(detailResp.message ?? "")")
        let detailDto = try XCTUnwrap(try detailResp.data?.decode(WorkItemDetailDTO.self))
        XCTAssertEqual(detailDto.item?.id, createdIssue.id)

        let commentResp = await runtime.dispatch(
            type: "work.comment.create",
            payload: .object(["work_item_id": .string(createdIssue.id), "body": .string("Verified over Go FFI")])
        )
        XCTAssertTrue(commentResp.ok, "work.comment.create failed: \(commentResp.message ?? "")")

        let transitionResp = await runtime.dispatch(
            type: "work.transition",
            payload: .object([
                "work_item_id": .string(createdIssue.id),
                "state": .string("in_progress"),
                "expected_version": .number(Double(createdIssue.version)),
            ])
        )
        XCTAssertTrue(transitionResp.ok, "work.transition failed: \(transitionResp.message ?? "")")
        let transitioned = try XCTUnwrap((try transitionResp.data?.decode(WorkItemMutationResultDTO.self))?.workItem)
        XCTAssertEqual(transitioned.state, "in_progress")

        let archiveResp = await runtime.dispatch(
            type: "work.archive",
            payload: .object([
                "work_item_id": .string(createdIssue.id),
                "expected_version": .number(Double(transitioned.version)),
            ])
        )
        XCTAssertTrue(archiveResp.ok, "work.archive failed: \(archiveResp.message ?? "")")

        // 2. Routines CRUD + Run Now + Run History over real Go LingerCore.xcframework
        let rtListResp = await runtime.dispatch(type: "work.routine.list", payload: .object([:]))
        XCTAssertTrue(rtListResp.ok, "work.routine.list failed: \(rtListResp.message ?? "")")
        let rtListDto = try XCTUnwrap(try rtListResp.data?.decode(WorkRoutineListResultDTO.self))
        XCTAssertFalse(rtListDto.items.isEmpty)

        let rtWebhooksResp = await runtime.dispatch(type: "work.routine.webhooks", payload: nil)
        XCTAssertTrue(rtWebhooksResp.ok, "work.routine.webhooks failed: \(rtWebhooksResp.message ?? "")")

        var draft = RoutineCadenceCodec.defaultDraft(roomId: rtListDto.items.first?.roomId ?? "room_acme")
        draft.name = "Wave 6 Go FFI Automation"
        draft.instruction = "Post a brief daily check-in."
        draft.quietWhenUnchanged = true
        let createPayload = try XCTUnwrap(RoutineCadenceCodec.buildCreatePayload(draft))
        let rtCreateResp = await runtime.dispatch(type: "work.routine.create", payload: createPayload)
        XCTAssertTrue(rtCreateResp.ok, "work.routine.create failed: \(rtCreateResp.message ?? "")")
        let createdRt = try XCTUnwrap((try rtCreateResp.data?.decode(WorkRoutineMutationResultDTO.self))?.routine)
        XCTAssertEqual(createdRt.name, "Wave 6 Go FFI Automation")

        let runNowResp = await runtime.dispatch(
            type: "work.routine.runNow",
            payload: .object(["routine_id": .string(createdRt.id)])
        )
        XCTAssertTrue(runNowResp.ok, "work.routine.runNow failed: \(runNowResp.message ?? "")")

        // Query run history on both the seeded demo routine (which has pre-seeded runs) and the created routine
        let seededId = try XCTUnwrap(rtListDto.items.first?.id)
        let runsResp = await runtime.dispatch(
            type: "work.routine.runs",
            payload: .object(["routine_id": .string(seededId), "limit": .number(10)])
        )
        XCTAssertTrue(runsResp.ok, "work.routine.runs failed: \(runsResp.message ?? "")")
        let runsDto = try XCTUnwrap(try runsResp.data?.decode(WorkRoutineRunListResultDTO.self))
        XCTAssertFalse(runsDto.items.isEmpty)

        let rtDeleteResp = await runtime.dispatch(
            type: "work.routine.delete",
            payload: .object(["routine_id": .string(createdRt.id)])
        )
        XCTAssertTrue(rtDeleteResp.ok, "work.routine.delete failed: \(rtDeleteResp.message ?? "")")

        // 3. Pocket Notes list / save / structure over real Go LingerCore.xcframework
        let pocketListResp = await runtime.dispatch(
            type: "work.pocket.list",
            payload: .object(["limit": .number(30)])
        )
        XCTAssertTrue(pocketListResp.ok, "work.pocket.list failed: \(pocketListResp.message ?? "")")
        _ = try XCTUnwrap(try pocketListResp.data?.decode(WorkPocketListResultDTO.self))

        let pocketSaveResp = await runtime.dispatch(
            type: "work.pocket.save",
            payload: .object(["text": .string("- Verify Wave 6 pocket durability"), "force_overwrite": .bool(true)])
        )
        XCTAssertTrue(pocketSaveResp.ok, "work.pocket.save failed: \(pocketSaveResp.message ?? "")")
        let savedPocket = try XCTUnwrap(try pocketSaveResp.data?.decode(WorkPocketSaveResultDTO.self))
        XCTAssertTrue(savedPocket.note.text.contains("Wave 6"))

        let pocketStructResp = await runtime.dispatch(
            type: "work.pocket.structure",
            payload: .object(["text": .string("uhh remember to finish Wave 6 release notes tomorrow")])
        )
        XCTAssertTrue(pocketStructResp.ok, "work.pocket.structure failed: \(pocketStructResp.message ?? "")")
        let structured = try XCTUnwrap(try pocketStructResp.data?.decode(StructuredPocketNoteDTO.self))
        XCTAssertFalse(structured.cleanedText.isEmpty)

        // 4. Helpers actions over real Go LingerCore.xcframework
        let helpersListResp = await runtime.dispatch(type: "helpers.list", payload: .object(["refresh": .bool(false)]))
        XCTAssertTrue(helpersListResp.ok, "helpers.list failed: \(helpersListResp.message ?? "")")
        _ = try XCTUnwrap(try helpersListResp.data?.decode(HelpersScopeDTO.self))

        let helpersRecResp = await runtime.dispatch(
            type: "helpers.recommend",
            payload: .object(["input": .string("Remind me every morning at 9am to check launch metrics")])
        )
        XCTAssertTrue(helpersRecResp.ok, "helpers.recommend failed: \(helpersRecResp.message ?? "")")
        let recDto = try XCTUnwrap(try helpersRecResp.data?.decode(HelperRecommendationDTO.self))
        XCTAssertEqual(recDto.parsedKind, .ongoing)

        let helpersSearchResp = await runtime.dispatch(
            type: "helpers.search",
            payload: .object(["query": .string("launch")])
        )
        XCTAssertTrue(helpersSearchResp.ok, "helpers.search failed: \(helpersSearchResp.message ?? "")")
    }
}
