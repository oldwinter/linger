import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

@MainActor
final class Wave3ScopedDraftsAndAttachmentsTests: XCTestCase {
    func testDraftAndPendingAttachmentsSurviveThemeTabAndRoomNavButClearAcrossHostSwitch() async {
        let mockBridge = MockCoreBridge()
        let draftSecrets = InMemorySecretStore()
        let store = LingerAppStore(
            bridge: mockBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: draftSecrets
        )

        await store.ensureStarted(systemDark: false)
        await store.openRoom("room_studio_1")

        // Type draft + stage attachment under Studio Mac
        store.updateDraft(roomId: "room_studio_1", text: "Unsent Studio report draft")
        await store.stageAndUploadAttachment(
            roomId: "room_studio_1",
            data: Data("hello-pdf".utf8),
            rawFilename: "weekly-summary.pdf",
            mediaType: "application/pdf"
        )
        XCTAssertEqual(store.draftText(for: "room_studio_1"), "Unsent Studio report draft")
        XCTAssertEqual(store.pendingUploads(for: "room_studio_1").count, 1)
        XCTAssertEqual(store.pendingUploads(for: "room_studio_1").first?.status, .uploaded)

        // 1. Toggle Light -> Dark -> System appearance: MUST preserve draft & pending attachment!
        await store.setTheme(.dark)
        await store.setTheme(.light)
        await store.setTheme(.system)
        XCTAssertEqual(store.draftText(for: "room_studio_1"), "Unsent Studio report draft")
        XCTAssertEqual(store.pendingUploads(for: "room_studio_1").count, 1)

        // 2. Navigate back to Rooms, switch Tabs, and reopen Room: MUST preserve draft & pending attachment!
        store.popCurrentRoom()
        store.selectTab(.live)
        store.selectTab(.rooms)
        await store.openRoom("room_studio_1")
        XCTAssertEqual(store.draftText(for: "room_studio_1"), "Unsent Studio report draft")
        XCTAssertEqual(store.pendingUploads(for: "room_studio_1").count, 1)

        // 3. Switch computer & account (Studio Mac -> Office Mac Mini): MUST atomically clear & isolate!
        let officeHost = store.savedHosts.first { $0.id == "host_work_mini" }!
        await store.switchHost(officeHost)
        XCTAssertTrue(store.roomDetailsById.isEmpty)
        XCTAssertTrue(store.uploadsByRoom.isEmpty)
        XCTAssertEqual(store.draftText(for: "room_studio_1"), "")
        XCTAssertTrue(store.pendingUploads(for: "room_studio_1").isEmpty)
        XCTAssertEqual(store.draftText(for: "room_work_1"), "")

        // 4. Unpairing Studio Mac wipes Studio Mac's persisted draft & attachments cleanly
        let studioHost = store.savedHosts.first { $0.id == "host_studio_mac" }!
        await store.unpairHost(studioHost)
        XCTAssertFalse(draftSecrets.allKeys().contains { $0.hasPrefix(hostDraftPrefix(hostId: "host_studio_mac")) })
    }

    func testUploadGatingFilenameSanitizationAndOptimisticReactions() {
        let uploading = ComposerUploadItem(
            roomId: "r1", filename: "pic.png", mediaType: "image/png", sizeBytes: 512, stagedPath: "/tmp/a", status: .uploading
        )
        let uploaded = ComposerUploadItem(
            roomId: "r1", filename: "pic.png", mediaType: "image/png", sizeBytes: 512, stagedPath: "/tmp/a", status: .uploaded, uploadId: "up_1"
        )
        let failed = ComposerUploadItem(
            roomId: "r1", filename: "pic.png", mediaType: "image/png", sizeBytes: 512, stagedPath: "/tmp/a", status: .failed
        )

        // Blocks send while an upload is in flight even with non-empty text
        XCTAssertFalse(isComposerSendEnabled(draft: "hello", uploads: [uploading]))
        // Allows attachment-only send when uploaded
        XCTAssertTrue(isComposerSendEnabled(draft: "", uploads: [uploaded]))
        // Failed upload alone cannot send
        XCTAssertFalse(isComposerSendEnabled(draft: "", uploads: [failed]))

        // Filename sanitization removes traversal & forbidden characters
        XCTAssertEqual(sanitizeAttachmentFilename("../../secret:report?.pdf"), "secret_report_.pdf")
        XCTAssertEqual(sanitizeAttachmentFilename("   "), "attachment")
        XCTAssertEqual(formatAttachmentSize(512), "512 B")
        XCTAssertEqual(formatAttachmentSize(2048), "2.0 KB")
        XCTAssertEqual(formatAttachmentSize(2 * 1024 * 1024), "2.0 MB")

        // Optimistic reaction add & remove
        let added = applyOptimisticReaction([], reactionId: "+1", actorId: "act_alex", add: true)
        XCTAssertEqual(added.count, 1)
        XCTAssertEqual(added[0].actorIds, ["act_alex"])
        let removed = applyOptimisticReaction(added, reactionId: "+1", actorId: "act_alex", add: false)
        XCTAssertTrue(removed.isEmpty)
    }
}
