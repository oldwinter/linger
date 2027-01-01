package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.attachmentSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class AttachmentDownloadsTest {
    private val core = CoreScopeDto(
        activeHost = HostProfileDto("studio", "Studio", tenantId = "team", accountId = "user"),
        tenantId = "team", phase = "connected", workspaceVerified = true,
        workspaceScope = "alpha", workspaceGeneration = 7uL,
        identity = CurrentIdentityDto(listOf(ActorDto("actor", "team", "human")), AccountRefDto("user")),
    )
    private val live = LingerUiState(nativeCoreActive = true, core = core, route = AppRoute.RoomChat("room"))
    private val file = MessageAttachmentDto(
        documentVersionId = "v1", sha256 = "a".repeat(64), sizeBytes = 100, available = true,
    )
    private val path = "media/attachments-v1-8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8/" +
        "049e73d9cc97d056d5bd46f027b18613acffa1c8700b30c1b2b33c3042851ccf"
    private val queued = AttachmentProgress("alpha", 7uL, 1uL, "v1", "queued", total = 100)
    private val progress = queued.copy(state = "downloading", downloaded = 42, percent = 42)
    private val published = mutableListOf<TransferNotice?>()
    private val notices = TransferNotices { published.add(it) }
    private var now = 0L
    private val book = AttachmentBook(live.identityKey()) { notices.update(it, now) }
    private val row get() = book.snapshot.value.transfers["v1"]

    @Test fun allFourActionsCarryTheWorkspaceStampAndStopsWaitForWriterRegistration() = runBlocking {
        val requests = mutableListOf<ActionRequestDto>()
        CoreBridge.attachForTests({ live }) { bytes ->
            val request = CoreBridgeJson.decodeFromString<ActionRequestDto>(bytes.decodeToString())
            requests.add(request)
            val reply = when (request.type) {
                "attachments.download" -> queued
                "attachments.pause" -> progress.copy(state = "paused")
                "attachments.resume" -> queued.copy(id = 2u)
                "attachments.cancel" -> progress.copy(id = 2u, state = "canceled")
                else -> error("Unexpected action")
            }
            CoreBridgeJson.encodeToString(ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(reply)))
                .encodeToByteArray()
        }
        try {
            val session = AttachmentDownloadSession(book, this) { true }
            session.send(file, AttachmentCommand.DOWNLOAD)
            session.send(file, AttachmentCommand.PAUSE)
            withTimeout(5000) { book.snapshot.first { row?.phase == TransferPhase.PAUSED } }
            session.send(file, AttachmentCommand.RESUME)
            session.send(file, AttachmentCommand.CANCEL)
            session.send(file, AttachmentCommand.PAUSE)
            withTimeout(5000) { book.snapshot.first { row?.phase == TransferPhase.CANCELED } }
            assertEquals(
                listOf("attachments.download", "attachments.pause", "attachments.resume", "attachments.cancel"),
                requests.map { it.type },
            )
            requests.forEachIndexed { index, request ->
                assertEquals("alpha", request.workspaceScope)
                assertEquals(7uL, request.workspaceGeneration)
                val payload = requireNotNull(request.payload).jsonObject
                assertEquals(JsonPrimitive("v1"), payload["document_version_id"])
                if (index % 2 == 0) {
                    assertEquals(JsonPrimitive(file.sha256), payload["sha256"])
                    assertEquals(JsonPrimitive(100), payload["size_bytes"])
                    assertEquals(JsonPrimitive(true), payload["available"])
                } else {
                    assertEquals(setOf("document_version_id"), payload.keys)
                }
            }
        } finally {
            CoreBridge.resetForTests()
        }
    }

    @Test fun pauseResumeAndVerifyIgnoreLateResultsFromThePreviousAttempt() {
        assertNull(row)
        book.begin(file, AttachmentCommand.DOWNLOAD)
        assertEquals(TransferPhase.QUEUED, row?.phase)
        book.accept(progress)
        book.accept(queued)
        book.accept(progress.copy(downloaded = 4))
        assertEquals(TransferPhase.DOWNLOADING, row?.phase)
        assertEquals(42L, row?.downloaded)
        assertNotNull(book.begin(file, AttachmentCommand.PAUSE))
        assertNull(book.begin(file, AttachmentCommand.RESUME))
        book.accept(progress.copy(state = "paused"))
        assertEquals(TransferPhase.PAUSED, row?.phase)
        assertEquals(42L, row?.downloaded)
        assertNull(published.last())
        book.begin(file, AttachmentCommand.RESUME)
        book.accept(progress.copy(state = "failed", code = "FORBIDDEN"))
        book.accept(progress.copy(id = 2u))
        assertEquals(42L, row?.downloaded)
        book.accept(progress.copy(id = 2u, state = "verifying", downloaded = 100))
        assertEquals(TransferPhase.VERIFYING, row?.phase)
        book.accept(progress.copy(id = 2u, state = "completed", path = path, downloaded = 100, percent = 100))
        book.accept(queued.copy(id = 2u))
        assertEquals(TransferPhase.CACHED, row?.phase)
        assertEquals(path, row?.path)
        assertNull(book.begin(file, AttachmentCommand.DOWNLOAD))
        assertNull(published.last())
    }

    @Test fun directCacheHitOpensOnlyTheExactPrivateFileWithoutAnotherDownload() {
        val root = Files.createTempDirectory("verified").toFile()
        try {
            val local = File(root, path)
            local.parentFile!!.mkdirs()
            local.writeBytes(ByteArray(100))
            book.begin(file, AttachmentCommand.DOWNLOAD)
            book.accept(queued.copy(state = "cache_hit", cacheHit = true, path = path))
            val hit = requireNotNull(row)
            assertEquals(local, verifiedAttachment(root, "alpha", hit))
            assertNull(book.begin(file, AttachmentCommand.DOWNLOAD))
            assertNull(verifiedAttachment(root, "other", hit))
            assertNull(verifiedAttachment(root, "alpha", hit.copy(path = "../$path")))
            assertNull(verifiedAttachment(root, "alpha", hit.copy(path = "$path.part")))
            assertNull(verifiedAttachment(root, "alpha", hit.copy(file = file.copy(sha256 = "b".repeat(64)))))
            local.writeBytes(ByteArray(3))
            assertNull(verifiedAttachment(root, "alpha", hit))
            val other = File(root, "other").apply { writeBytes(ByteArray(100)) }
            local.delete()
            Files.createSymbolicLink(local.toPath(), other.toPath())
            assertNull(verifiedAttachment(root, "alpha", hit))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test fun cancelAndFailureDismissAndAllowRetryWithoutPublishingPartialPaths() {
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(progress.copy(state = "paused", path = path))
        assertNull(row?.path)
        assertNotNull(book.begin(file, AttachmentCommand.CANCEL))
        book.accept(progress.copy(state = "canceled"))
        assertEquals(TransferPhase.CANCELED, row?.phase)
        assertNull(published.last())
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(progress.copy(id = 2u, state = "failed", code = "DOWNLOAD_FAILED", path = path))
        assertNull(row?.path)
        assertEquals(TransferPhase.FAILED, row?.phase)
        assertNull(published.last())
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(queued.copy(id = 3u, state = "completed"))
        assertEquals(TransferPhase.FAILED, row?.phase)
    }

    @Test fun revocationPurgesAllTransfersAndDisablesOnlyTheRevokedDocument() {
        for (code in listOf("FORBIDDEN", "NOT_FOUND", "403", "404")) {
            book.clear()
            book.begin(file, AttachmentCommand.DOWNLOAD)
            val other = file.copy(documentVersionId = "v2")
            book.begin(other, AttachmentCommand.DOWNLOAD)
            book.accept(progress.copy(state = "failed", code = code))
            book.accept(progress.copy(version = "v2"))
            assertTrue(book.snapshot.value.transfers.isEmpty())
            assertNull(published.last())
            assertNull(book.begin(file, AttachmentCommand.DOWNLOAD))
            assertNotNull(book.begin(other, AttachmentCommand.DOWNLOAD))
        }
    }

    @Test fun unverifiedMetadataAndWrongWorkspaceOrAttemptCannotOpen() {
        assertNull(book.begin(file.copy(available = false), AttachmentCommand.DOWNLOAD))
        assertNull(book.begin(file.copy(sha256 = "broken"), AttachmentCommand.DOWNLOAD))
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(queued)
        val done = progress.copy(state = "completed", path = path)
        book.accept(done.copy(scope = "other"))
        book.accept(done.copy(generation = 8u))
        book.accept(done.copy(id = 2u))
        assertEquals(TransferPhase.QUEUED, row?.phase)
        assertNull(row?.path)
    }

    @Test fun backgroundAndRoomChangesKeepTransfersUntilLogoutLockDisconnectOrSwitch() {
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val ui = MutableStateFlow(live)
        val downloads = AttachmentDownloads(scope, ui) { notices.update(it, now) }
        try {
            for (next in listOf(
                core.copy(phase = "expired"), core.copy(phase = "disconnected"), core.copy(biometricLocked = true),
                core.copy(workspaceGeneration = 8u), core.copy(workspaceScope = "beta"),
                core.copy(identity = null), core.copy(activeHost = null), CoreScopeDto(),
            )) {
                ui.value = live
                val previous = requireNotNull(downloads.session.value)
                previous.book.begin(file, AttachmentCommand.DOWNLOAD)
                ui.value = live.copy(route = AppRoute.Main(), core = core.copy(suspended = true))
                downloads.event(CoreBridgeJson.encodeToJsonElement(progress))
                assertEquals(42L, previous.book.snapshot.value.transfers["v1"]?.downloaded)
                assertNotNull(published.last())
                ui.value = live.copy(core = next)
                downloads.event(CoreBridgeJson.encodeToJsonElement(progress))
                assertTrue(previous.book.snapshot.value.transfers.isEmpty())
                assertNull(published.last())
            }
        } finally {
            scope.cancel()
        }
    }

    @Test fun expiredSessionAndRelayRevocationDismissEveryNotice() {
        for (code in listOf("UNAUTHORIZED", "401", "4403", "WORKSPACE_CHANGED")) {
            book.begin(file, AttachmentCommand.DOWNLOAD)
            book.accept(progress.copy(state = "failed", code = code))
            assertTrue(book.snapshot.value.transfers.isEmpty())
            assertNull(published.last())
        }
    }

    @Test fun oneNotificationIsThrottledAcrossDownloadsButDismissalIsImmediate() {
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(progress)
        book.begin(file.copy(documentVersionId = "v2"), AttachmentCommand.DOWNLOAD)
        now = 999
        book.accept(progress.copy(version = "v2"))
        assertEquals(listOf(TransferNotice(0, 100)), published)
        now = 1000
        book.accept(progress.copy(downloaded = 50))
        assertEquals(TransferNotice(92, 200), published.last())
        assertEquals(46, published.last()?.percent)
        book.accept(progress.copy(state = "canceled"))
        assertNotNull(published.last())
        book.accept(progress.copy(version = "v2", state = "canceled"))
        assertNull(published.last())
        assertEquals(3, published.size)
    }

    @Test fun changingExecutionComputerDoesNotChangeTeamHubHosting() {
        val computers = TargetComputerGuard.demoDefaultComputers()
        fun source(id: String?) = attachmentSource(id, computers, TargetComputerGuard.evaluateTargetProblem(id, computers, true))
        val online = source(computers.first().computerId)
        val offline = source(computers.last().computerId)
        assertFalse(online.offline)
        assertTrue(offline.offline)
        assertTrue(source("removed").offline)
        assertFalse(source(null).offline)
        assertTrue(online.execution != offline.execution)
        assertEquals(R.string.attachment_transfer_source, online.hostingLabel)
        assertEquals(online.hostingLabel, offline.hostingLabel)
    }
}
