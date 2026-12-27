package dev.oldwinter.lingerx.core

import android.content.Intent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SystemShareIntentPolicyTest {

    @Test
    fun parseSingleSend_sanitizesControlCharsAndAcceptsExternalContentUri() {
        val input = RawSystemShareInput(
            action = Intent.ACTION_SEND,
            mimeType = "image/png",
            subject = "Quarterly\u0007\u202E Report\nLine2",
            text = "Hello\u0000\u200F world\r\nSecond line\twith tab",
            streamUris = listOf(
                RawSharedAttachment(
                    uriString = "content://com.android.providers.media.documents/document/image%3A123",
                    mimeType = "image/png",
                    displayLabel = "chart.png",
                ),
            ),
        )
        val result = SystemShareIntentPolicy.parse(
            input = input,
            ownPackageName = "dev.oldwinter.lingerx.mobile",
            ownAuthorities = setOf("dev.oldwinter.lingerx.mobile.updates"),
            idFactory = { "share_1" },
        )

        assertTrue(result is SystemShareParseResult.Accepted)
        val payload = (result as SystemShareParseResult.Accepted).payload
        assertEquals("share_1", payload.id)
        assertEquals("Quarterly Report Line2", payload.subject)
        assertEquals("Hello world\nSecond line\twith tab", payload.text)
        assertFalse(payload.textTruncated)
        assertEquals(1, payload.attachments.size)
        assertEquals("com.android.providers.media.documents", payload.attachments[0].authority)
        assertEquals("image/png", payload.attachments[0].mimeType)
        assertEquals("chart.png", payload.attachments[0].displayLabel)
        assertEquals(0, payload.rejectedUriCount)
        assertEquals(0, payload.droppedAttachmentCount)
    }

    @Test
    fun parse_rejectsFileUrisAndOwnPackageAuthoritiesFailClosed() {
        val maliciousUris = listOf(
            "file:///data/data/dev.oldwinter.lingerx.mobile/databases/cache.db",
            "file:///etc/hosts",
            "content://dev.oldwinter.lingerx.mobile.updates/cache/secret.bin",
            "content://dev.oldwinter.lingerx.mobile.debug.updates/cache/secret.bin",
            "content://dev.oldwinter.lingerx.mobile/private/token",
            "content://dev.oldwinter.lingerx.internal.provider/secrets/1",
            "content://com.example.provider/../../etc/passwd",
            "content://com.example.provider/%2e%2e/secret",
            "https://evil.example/payload.pdf",
            "javascript:alert(1)",
            "content://user@com.example.provider/item/1",
        )

        maliciousUris.forEach { badUri ->
            assertNull(
                "Expected fail-closed rejection for $badUri",
                SystemShareIntentPolicy.validateAttachmentUri(
                    rawUri = badUri,
                    ownPackageName = "dev.oldwinter.lingerx.mobile.debug",
                    ownAuthorities = setOf("dev.oldwinter.lingerx.mobile.debug.updates"),
                ),
            )
        }

        val onlyBad = SystemShareIntentPolicy.parse(
            input = RawSystemShareInput(
                action = Intent.ACTION_SEND_MULTIPLE,
                streamUris = maliciousUris.map { RawSharedAttachment(it, "application/octet-stream") },
            ),
            ownPackageName = "dev.oldwinter.lingerx.mobile.debug",
            ownAuthorities = setOf("dev.oldwinter.lingerx.mobile.debug.updates"),
        )
        assertEquals(
            SystemShareParseResult.Rejected(SharePayloadRejectionReason.ALL_URIS_REJECTED),
            onlyBad,
        )
    }

    @Test
    fun parseMultiple_capsAttachmentsAt8DeduplicatesAndTruncatesLongText() {
        val hugeText = "A".repeat(SystemShareIntentPolicy.MAX_SHARED_TEXT_CHARS + 512)
        val validUris = (1..11).map { idx ->
            RawSharedAttachment(
                uriString = "content://com.example.gallery/media/$idx",
                mimeType = "image/jpeg",
                displayLabel = "photo_$idx.jpg",
            )
        }
        val duplicate = validUris.first()
        val unsafe = RawSharedAttachment("file:///sdcard/leaked.txt", "text/plain")

        val result = SystemShareIntentPolicy.parse(
            input = RawSystemShareInput(
                action = Intent.ACTION_SEND_MULTIPLE,
                text = hugeText,
                streamUris = validUris + listOf(unsafe),
                clipUris = listOf(duplicate),
            ),
        )

        assertTrue(result is SystemShareParseResult.Accepted)
        val payload = (result as SystemShareParseResult.Accepted).payload
        assertEquals(SystemShareIntentPolicy.MAX_SHARED_TEXT_CHARS, payload.text.length)
        assertTrue(payload.textTruncated)
        assertEquals(SystemShareIntentPolicy.MAX_SHARED_ATTACHMENTS, payload.attachments.size)
        assertEquals(1, payload.rejectedUriCount)
        assertEquals(3, payload.droppedAttachmentCount)
    }

    @Test
    fun parse_ignoresLaunchedFromHistoryRestoredAndNonShareActions() {
        val historyShare = SystemShareIntentPolicy.parse(
            RawSystemShareInput(
                action = Intent.ACTION_SEND,
                intentFlags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
                text = "Replayed from Recents",
            ),
        )
        assertEquals(
            SystemShareParseResult.Rejected(SharePayloadRejectionReason.LAUNCHED_FROM_HISTORY),
            historyShare,
        )

        val restored = SystemShareIntentPolicy.parse(
            RawSystemShareInput(
                action = Intent.ACTION_SEND,
                isRestoredInstance = true,
                text = "Replayed on config change",
            ),
        )
        assertEquals(
            SystemShareParseResult.Rejected(SharePayloadRejectionReason.RESTORED_INSTANCE),
            restored,
        )

        val viewIntent = SystemShareIntentPolicy.parse(
            RawSystemShareInput(
                action = Intent.ACTION_VIEW,
                text = "Not a share action",
            ),
        )
        assertEquals(
            SystemShareParseResult.Rejected(SharePayloadRejectionReason.NOT_SHARE_ACTION),
            viewIntent,
        )
    }

    @Test
    fun gateDecision_protectsLockedAndSignedOutSessionsAndNeverLeaksRooms() {
        // Biometric locked -> strictly held in memory, never shows room picker!
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = true,
                restricted = false,
                workspaceBlocked = false,
                isSignedIn = true,
            ),
        )
        // Startup reconnect/hydration pending -> held cleanly without discarding or leaking rooms
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = false,
                restricted = false,
                workspaceBlocked = false,
                isSignedIn = false,
                isStartupPending = true,
            ),
        )
        // P2-1: Same-host cold-start verifyingHost sets restricted=true transiently; must HOLD, not REJECT
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = false,
                restricted = true,
                workspaceBlocked = false,
                isSignedIn = false,
                isStartupPending = true,
                isStartupReconnectPending = true,
            ),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = true,
                restricted = true,
                workspaceBlocked = false,
                isSignedIn = false,
                isStartupPending = true,
                isStartupReconnectPending = true,
            ),
        )
        // Signed out -> rejected cleanly
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = false,
                restricted = false,
                workspaceBlocked = false,
                isSignedIn = false,
            ),
        )
        // Restricted / blocked -> rejected fail-closed even if locked
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = true,
                restricted = true,
                workspaceBlocked = false,
                isSignedIn = true,
            ),
        )
        // Unlocked & signed in -> shows explicit confirmation picker (never auto-sends)
        assertEquals(
            SystemShareGateDecision.SHOW_PICKER,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = false,
                restricted = false,
                workspaceBlocked = false,
                isSignedIn = true,
            ),
        )
    }

    @Test
    fun selectWritableRoomsAndDraftMerge_preserveDraftSafetyAndExcludeReadOnlyRooms() {
        val rooms = listOf(
            RoomListItemDto(id = "r_writable", name = "General", pinnedAt = "2026-12-27T00:00:00Z"),
            RoomListItemDto(id = "r_archived", name = "Old", archivedAt = "2026-12-27T00:00:00Z"),
            RoomListItemDto(id = "r_left", name = "Left", participation = RoomParticipation.LEFT),
            RoomListItemDto(id = "r_thread", name = "Thread", kind = "thread"),
            RoomListItemDto(id = "r_readonly", name = "Announcements"),
        )
        val writable = SystemShareIntentPolicy.selectWritableRooms(rooms) { id -> id != "r_readonly" }
        assertEquals(listOf("r_writable"), writable.map { it.id })

        assertEquals(
            "Shared snippet",
            SystemShareIntentPolicy.mergeSharedTextIntoDraft("", "Shared snippet"),
        )
        assertEquals(
            "Existing unsent draft\n\nShared snippet",
            SystemShareIntentPolicy.mergeSharedTextIntoDraft("Existing unsent draft", "Shared snippet"),
        )
        assertEquals(
            "Existing unsent draft\n\nShared snippet",
            SystemShareIntentPolicy.mergeSharedTextIntoDraft("Existing unsent draft\n", "Shared snippet"),
        )
    }

    @Test
    fun parse_truncatesSubjectAndBodyAtCodePointBoundariesWithoutSplittingSurrogates() {
        val emoji = "\uD83D\uDE00" // 2 UTF-16 code units (surrogate pair)
        // Position the surrogate pair right across MAX_SUBJECT_CHARS (256) and MAX_SHARED_TEXT_CHARS (16,384)
        val subjectBoundary = "S".repeat(SystemShareIntentPolicy.MAX_SHARED_SUBJECT_CHARS - 1) + emoji + "tail"
        val bodyBoundary = "B".repeat(SystemShareIntentPolicy.MAX_SHARED_TEXT_CHARS - 1) + emoji + "tail"

        val result = SystemShareIntentPolicy.parse(
            RawSystemShareInput(
                action = Intent.ACTION_SEND,
                subject = subjectBoundary,
                text = bodyBoundary,
            ),
        )
        assertTrue(result is SystemShareParseResult.Accepted)
        val payload = (result as SystemShareParseResult.Accepted).payload
        assertTrue(payload.subjectTruncated)
        assertTrue(payload.textTruncated)
        assertTrue(payload.anyTextTruncated)
        assertEquals(SystemShareIntentPolicy.MAX_SHARED_SUBJECT_CHARS - 1, payload.subject.length)
        assertEquals(SystemShareIntentPolicy.MAX_SHARED_TEXT_CHARS - 1, payload.text.length)
        assertFalse(Character.isHighSurrogate(payload.subject.last()))
        assertFalse(Character.isHighSurrogate(payload.text.last()))
    }

    @Test
    fun boundOwnerValidation_invalidatesOnHostOrSameHostNativeWorkspaceScopeSwitch() {
        val ownerA = SystemShareIntentPolicy.buildShareOwnerKey(
            demoMode = false,
            hostId = "host_1",
            nativeWorkspaceScope = "partition_alpha",
            tenantId = "t1",
            accountId = "a1",
        )
        val ownerB = SystemShareIntentPolicy.buildShareOwnerKey(
            demoMode = false,
            hostId = "host_1",
            nativeWorkspaceScope = "partition_beta",
            tenantId = "t1",
            accountId = "a1",
        )
        val ownerOtherHost = SystemShareIntentPolicy.buildShareOwnerKey(
            demoMode = false,
            hostId = "host_2",
            nativeWorkspaceScope = "partition_alpha",
            tenantId = "t1",
            accountId = "a1",
        )

        val unbound = PendingSystemShare(id = "s1", text = "Notes")
        val boundToA = SystemShareIntentPolicy.bindOrValidateOwner(unbound, ownerA)
        assertEquals(ownerA, boundToA?.boundOwnerKey)
        assertFalse(SystemShareIntentPolicy.hasBoundOwnerMismatch(boundToA!!, ownerA))

        // Same host, different native workspace partition -> strict invalidation!
        assertTrue(SystemShareIntentPolicy.hasBoundOwnerMismatch(boundToA, ownerB))
        assertNull(SystemShareIntentPolicy.bindOrValidateOwner(boundToA, ownerB))

        // Different host -> strict invalidation!
        assertTrue(SystemShareIntentPolicy.hasBoundOwnerMismatch(boundToA, ownerOtherHost))
        assertNull(SystemShareIntentPolicy.bindOrValidateOwner(boundToA, ownerOtherHost))
    }

    @Test
    fun reconcileSelectedRoomId_preservesChoiceAcrossLiveReordersAndClearsIfRemoved() {
        val initialRooms = listOf(
            RoomListItemDto(id = "r1", name = "Alpha", updatedAt = "2026-12-27T10:00:00Z"),
            RoomListItemDto(id = "r2", name = "Beta", updatedAt = "2026-12-27T09:00:00Z"),
        )
        val initialSelection = SystemShareIntentPolicy.reconcileSelectedRoomId(
            currentSelection = null,
            writableRooms = initialRooms,
            initialized = false,
        )
        assertEquals("r1", initialSelection)

        // User explicitly selects "r2", then a live message arrives in "r3" and reorders the list
        val reorderedRooms = listOf(
            RoomListItemDto(id = "r3", name = "Gamma", updatedAt = "2026-12-27T11:00:00Z"),
            RoomListItemDto(id = "r1", name = "Alpha", updatedAt = "2026-12-27T10:00:00Z"),
            RoomListItemDto(id = "r2", name = "Beta", updatedAt = "2026-12-27T09:00:00Z"),
        )
        assertEquals(
            "r2",
            SystemShareIntentPolicy.reconcileSelectedRoomId(
                currentSelection = "r2",
                writableRooms = reorderedRooms,
                initialized = true,
            ),
        )

        // If "r2" disappears or becomes non-writable, selection clears to null (never silently jumps to first!)
        val withoutR2 = reorderedRooms.filterNot { it.id == "r2" }
        assertNull(
            SystemShareIntentPolicy.reconcileSelectedRoomId(
                currentSelection = "r2",
                writableRooms = withoutR2,
                initialized = true,
            ),
        )
    }

    @Test
    fun evaluateDraftMerge_detects32kOverflowAndOffersCodePointSafeRecoveryModes() {
        val emoji = "\uD83D\uDE80"
        val existingNearCap = "D".repeat(SystemShareIntentPolicy.MAX_COMPOSER_DRAFT_CHARS - 5)
        val shared = "X".repeat(2) + emoji + "Y".repeat(20)

        val eval = SystemShareIntentPolicy.evaluateDraftMerge(existingNearCap, shared)
        assertTrue(eval.wouldOverflow)
        assertTrue(eval.overflowChars > 0)

        val truncatedAppend = SystemShareIntentPolicy.resolveMergedTextForMode(
            eval,
            SystemShareDraftMergeMode.TRUNCATE_AND_APPEND,
        )
        assertTrue(truncatedAppend.length <= SystemShareIntentPolicy.MAX_COMPOSER_DRAFT_CHARS)
        assertFalse(Character.isHighSurrogate(truncatedAppend.last()))

        val replaced = SystemShareIntentPolicy.resolveMergedTextForMode(
            eval,
            SystemShareDraftMergeMode.REPLACE,
        )
        assertEquals(shared, replaced)

        // Under-cap merge does not trigger overflow
        val smallEval = SystemShareIntentPolicy.evaluateDraftMerge("Unsaved draft", "Shared note")
        assertFalse(smallEval.wouldOverflow)
        assertEquals(0, smallEval.overflowChars)
        assertEquals(
            "Unsaved draft\n\nShared note",
            SystemShareIntentPolicy.resolveMergedTextForMode(smallEval, SystemShareDraftMergeMode.APPEND),
        )
    }

    @Test
    fun pendingSharedAttachmentPlaceholder_blocksPrematureComposerSendUntilSettled() {
        val preparingPlaceholder = ComposerUploadItem(
            localId = "local_pending_1",
            roomId = "r1",
            filename = "cloud_report.pdf",
            mediaType = "application/pdf",
            sizeBytes = 0L,
            stagedPath = "",
            idempotencyKey = "idem_1",
            status = ComposerUploadStatus.UPLOADING,
        )
        // P2-2: Even when shared text is already in composer, pending placeholder MUST block Send!
        assertFalse(isComposerSendEnabled("See attached report", listOf(preparingPlaceholder)))

        val uploaded = preparingPlaceholder.copy(
            sizeBytes = 1024L,
            stagedPath = "/cache/uploads/cloud_report.pdf",
            status = ComposerUploadStatus.UPLOADED,
            uploadId = "up_123",
        )
        assertTrue(isComposerSendEnabled("See attached report", listOf(uploaded)))
    }
}
