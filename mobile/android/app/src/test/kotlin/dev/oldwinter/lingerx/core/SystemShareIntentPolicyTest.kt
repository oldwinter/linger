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
        // Startup reconnect/hydration pending -> held until session settles
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = false,
                restricted = false,
                workspaceBlocked = false,
                isSignedIn = false,
                isStartupPending = true,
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
}
