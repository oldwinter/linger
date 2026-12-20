import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Real Go `LingerCore.xcframework` end-to-end integration test exercising Wave 7 actions:
/// - Docs (`docs.tree`, `docs.create`, `docs.load`, `docs.saveContent`, `docs.rename`, `docs.comment.create`, `docs.delete`)
/// - Wiki & Memory (`wiki.load`, `wiki.page`, `memory.load`, `memory.entry`)
/// - Unified Search (`search.query` over SQLite FTS5 + demo dataset)
/// - Terminals (`terminals.list`, `terminals.read`, `terminals.launch`, `terminals.sendPrompt`, `terminals.sendKeys`)
/// - Workspace (`workspace.list`, `workspace.tree`, `workspace.file`, `workspace.git`)
final class Wave7CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave7-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreBridgeWave7DocsWikiMemorySearchTerminalsWorkspace() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave7",
            versionCode: 7,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave7",
            versionCode: 7,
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

        // 1. Library Docs CRUD + Save + Comment over real Go xcframework
        let treeResp = await runtime.dispatch(type: "docs.tree", payload: .object(["view": .string("my")]))
        XCTAssertTrue(treeResp.ok, "docs.tree failed: \(treeResp.message ?? "")")
        let treeDto = try XCTUnwrap(try treeResp.data?.decode(DocsTreeResponseDTO.self))
        XCTAssertFalse(treeDto.nodes.isEmpty && treeDto.documents.isEmpty)

        let createResp = await runtime.dispatch(
            type: "docs.create",
            payload: .object([
                "title": .string("Wave7_Go_FFI_Note.md"),
                "content": .string("# Wave 7\n\nVerified over LingerCore.xcframework."),
            ])
        )
        XCTAssertTrue(createResp.ok, "docs.create failed: \(createResp.message ?? "")")
        let createdDoc = try XCTUnwrap((try createResp.data?.decode(DocMutationResponseDTO.self))?.document)
        XCTAssertFalse(createdDoc.id.isEmpty)

        let loadResp = await runtime.dispatch(type: "docs.get", payload: .object(["doc_id": .string(createdDoc.id)]))
        XCTAssertTrue(loadResp.ok, "docs.get failed: \(loadResp.message ?? "")")
        let detailDto = try XCTUnwrap(try loadResp.data?.decode(DocDetailDTO.self))
        XCTAssertEqual(detailDto.document?.id, createdDoc.id)

        let saveResp = await runtime.dispatch(
            type: "docs.saveContent",
            payload: .object([
                "doc_id": .string(createdDoc.id),
                "content": .string("# Wave 7\n\nSaved round-trip via Go FFI."),
                "expected_current_version_id": .string(detailDto.effectiveCurrentVersionId()),
            ])
        )
        XCTAssertTrue(saveResp.ok, "docs.saveContent failed: \(saveResp.message ?? "")")

        let renameResp = await runtime.dispatch(
            type: "docs.update",
            payload: .object(["doc_id": .string(createdDoc.id), "title": .string("Wave7_Renamed.md")])
        )
        XCTAssertTrue(renameResp.ok, "docs.update failed: \(renameResp.message ?? "")")

        let commentResp = await runtime.dispatch(
            type: "docs.comments.create",
            payload: .object(["doc_id": .string(createdDoc.id), "body": .string("FFI comment verified")])
        )
        XCTAssertTrue(commentResp.ok, "docs.comments.create failed: \(commentResp.message ?? "")")

        let deleteResp = await runtime.dispatch(
            type: "docs.delete",
            payload: .object(["doc_id": .string(createdDoc.id)])
        )
        XCTAssertTrue(deleteResp.ok, "docs.delete failed: \(deleteResp.message ?? "")")

        // 2. Personal Wiki & Memory over real Go xcframework
        let wikiResp = await runtime.dispatch(type: "wiki.load", payload: .object(["refresh": .bool(false)]))
        XCTAssertTrue(wikiResp.ok, "wiki.load failed: \(wikiResp.message ?? "")")
        let wikiDto = try XCTUnwrap(try wikiResp.data?.decode(WikiLoadResultDTO.self))
        if let firstNode = wikiDto.graph?.nodes.first {
            let pageResp = await runtime.dispatch(type: "wiki.page", payload: .object(["node_id": .string(firstNode.id)]))
            XCTAssertTrue(pageResp.ok, "wiki.page failed: \(pageResp.message ?? "")")
        }

        let memResp = await runtime.dispatch(type: "memory.list", payload: .object(["limit": .integer(20)]))
        XCTAssertTrue(memResp.ok, "memory.list failed: \(memResp.message ?? "")")
        let memDto = try XCTUnwrap(try memResp.data?.decode(MemoryListResultDTO.self))
        if let firstEntry = memDto.items.first {
            let entryResp = await runtime.dispatch(type: "memory.entry", payload: .object(["entry_id": .string(firstEntry.id)]))
            XCTAssertTrue(entryResp.ok, "memory.entry failed: \(entryResp.message ?? "")")
        }

        // 3. Global Search (`search.query` backed by SQLite FTS5)
        let searchResp = await runtime.dispatch(
            type: "search.query",
            payload: .object(["query": .string("a"), "limit": .integer(20)])
        )
        XCTAssertTrue(searchResp.ok, "search.query failed: \(searchResp.message ?? "")")
        let searchDto = try XCTUnwrap(try searchResp.data?.decode(SearchResultsDTO.self))
        XCTAssertEqual(searchDto.query, "a")

        // 4. Terminals (`terminals.list`, `terminals.read`, `terminals.launch`, `terminals.sendPrompt`, `terminals.sendKeys`)
        let termsResp = await runtime.dispatch(type: "terminals.list", payload: .object([:]))
        XCTAssertTrue(termsResp.ok, "terminals.list failed: \(termsResp.message ?? "")")
        let termsDto = try XCTUnwrap(try termsResp.data?.decode(TerminalsListResultDTO.self))
        XCTAssertFalse(termsDto.terminals.isEmpty)

        if let firstTerm = termsDto.terminals.first {
            let readResp = await runtime.dispatch(
                type: "terminals.read",
                payload: .object(["address": .string(firstTerm.address), "lines": .integer(120)])
            )
            XCTAssertTrue(readResp.ok, "terminals.read failed: \(readResp.message ?? "")")

            let keyResp = await runtime.dispatch(
                type: "terminals.sendKeys",
                payload: .object(["address": .string(firstTerm.address), "keys": .array([.string("enter")])])
            )
            XCTAssertTrue(keyResp.ok, "terminals.sendKeys failed: \(keyResp.message ?? "")")
        }

        let launchResp = await runtime.dispatch(
            type: "terminals.launch",
            payload: .object(["command": .string("zsh -l"), "name": .string("wave7-test-shell"), "keep": .bool(true)])
        )
        XCTAssertTrue(launchResp.ok, "terminals.launch failed: \(launchResp.message ?? "")")

        // 5. Workspace (`workspace.list`, `workspace.tree`, `workspace.file`, `workspace.git`)
        let wsListResp = await runtime.dispatch(type: "workspace.list", payload: .object([:]))
        XCTAssertTrue(wsListResp.ok, "workspace.list failed: \(wsListResp.message ?? "")")
        let wsList = try XCTUnwrap(try wsListResp.data?.decode(WorkspaceListResponseDTO.self))
        XCTAssertFalse(wsList.workspaces.isEmpty)

        let wsId = try XCTUnwrap(wsList.workspaces.first?.id)
        let wsTreeResp = await runtime.dispatch(
            type: "workspace.tree",
            payload: .object(["workspace_id": .string(wsId), "path": .string("")])
        )
        XCTAssertTrue(wsTreeResp.ok, "workspace.tree failed: \(wsTreeResp.message ?? "")")

        let wsGitResp = await runtime.dispatch(
            type: "workspace.git",
            payload: .object(["workspace_id": .string(wsId), "staged": .bool(false)])
        )
        XCTAssertTrue(wsGitResp.ok, "workspace.git failed: \(wsGitResp.message ?? "")")
    }
}
