package dev.oldwinter.lingerx.core

import android.content.Intent
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.attachmentSource
import dev.oldwinter.lingerx.ui.components.usePreviewControls
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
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
            assertEquals(local.canonicalFile, verifiedAttachment(root, "alpha", hit))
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

    @Test fun untrustedPackagesUseSanitizedReadOnlyShareWithRawUriClip() {
        for (suffix in listOf("apk", "apks", "XAPK", "exe", "pdf")) {
            for (mime in listOf("application/vnd.android.package-archive", "application/x-apk", "application/pdf")) {
                val input = file.copy(filename = "../dir\\evil\u0000?.$suffix", mediaType = mime)
                val share = attachmentShare(input, uriForName = { "content://fixture/$it" }, rawClip = { label, uri -> label to uri })
                assertEquals(Intent.ACTION_SEND, share.action)
                assertFalse(share.action == Intent.ACTION_VIEW)
                assertEquals("application/octet-stream", share.mimeType)
                assertEquals("evil_.$suffix", share.name)
                assertEquals("content://fixture/evil_.$suffix", share.uri)
                assertEquals(share.name to share.uri, share.clip)
            }
        }
    }

    @Test fun goWireLegacyFilesAndLiveImagesKeepPreviewControls() {
        for (json in listOf(
            """{"available":false,"filename":"legacy.pdf","size_bytes":1024}""",
            """{"available":false,"sha256":"","filename":"legacy.pdf","size_bytes":1024}""",
            """{"filename":"legacy.pdf","size_bytes":1024}""",
        )) {
            assertTrue(CoreBridgeJson.decodeFromString<MessageAttachmentDto>(json).usePreviewControls)
        }
        val photo = CoreBridgeJson.decodeFromString<MessageAttachmentDto>(
            """{"available":true,"document_id":"photo","document_version_id":"v1","media_type":"image/png",
                "filename":"design.png","sha256":"${file.sha256}","size_bytes":1024}""",
        )
        assertTrue(photo.downloadable)
        assertTrue(photo.usePreviewControls)
        assertTrue(photo.isImage)
        assertNotNull(photo.contentPath)
        assertFalse(photo.copy(available = false).usePreviewControls)
        assertFalse(file.usePreviewControls)
    }

    @Test fun immediateCacheHitPromotesBeforeStoppingAndNeverStrandsNextStart() {
        val service = Any()
        val state = TransferServiceState<Any>()
        val calls = mutableListOf<String>()
        val publisher = TransferNotices { next ->
            state.update(next, { calls.add("start") }, { calls.add("stop") }, { _, _ -> calls.add("refresh") })
        }
        val transfers = AttachmentBook(live.identityKey()) { publisher.update(it, now) }
        transfers.begin(file, AttachmentCommand.DOWNLOAD)
        transfers.accept(queued.copy(cacheHit = true, path = path))
        assertEquals(listOf("start"), calls)
        assertNull(state.latest)
        state.onStart(service, {
            assertEquals(TransferNotice(0, 0), it)
            calls.add("promote")
        }, { calls.add("remove") })
        assertEquals(listOf("start", "promote", "remove"), calls)
        transfers.begin(file.copy(documentVersionId = "v2"), AttachmentCommand.DOWNLOAD)
        assertEquals(TransferNotice(0, 100), state.latest)
        assertEquals("start", calls.last())
    }

    @Test fun foregroundStartFailureTimeoutAndDestructionAllowIdenticalNoticeRetry() {
        val state = TransferServiceState<Any>()
        val first = Any()
        val second = Any()
        val attempts = mutableListOf<TransferNotice?>()
        var deny = true
        val publisher = TransferNotices { next ->
            state.update(next, {
                attempts.add(next)
                if (deny) throw SecurityException("denied")
            }, { error("Unexpected stop") }, { _, _ -> error("Unexpected update") })
        }
        val transfer = requireNotNull(book.begin(file, AttachmentCommand.DOWNLOAD))
        fun update() {
            now += 1000
            publisher.update(listOf(transfer), now, retry = state.latest == null)
        }
        update()
        assertNull(state.latest)
        deny = false
        update()
        var removed = false
        state.onStart(first, { throw IllegalStateException("cannot promote") }, { removed = true })
        assertTrue(removed)
        assertNull(state.latest)
        update()
        state.onStart(first, { assertEquals(TransferNotice(0, 100), it) }, { error("Unexpected stop") })
        state.clear(first) // timeout
        assertNull(state.latest)
        update()
        state.clear(first) // stale destruction must not erase a pending restart
        assertEquals(TransferNotice(0, 100), state.latest)
        state.onStart(second, {}, { error("Unexpected stop") })
        state.clear(second) // active destruction
        assertNull(state.latest)
        update()
        assertEquals(List(5) { TransferNotice(0, 100) }, attempts)
    }

    @Test fun missingWriterOnPauseOrCancelDefersToTerminalProgress() = runBlocking {
        for (command in listOf(AttachmentCommand.PAUSE, AttachmentCommand.CANCEL)) {
            for (terminal in listOf("completed", "canceled")) {
                book.clear()
                book.begin(file, AttachmentCommand.DOWNLOAD)
                book.accept(progress)
                val calls = mutableListOf<String>()
                CoreBridge.attachForTests({ live }) { bytes ->
                    calls.add(CoreBridgeJson.decodeFromString<ActionRequestDto>(bytes.decodeToString()).type)
                    CoreBridgeJson.encodeToString(ActionResponseDto(ok = false, code = "DOWNLOAD_NOT_FOUND")).encodeToByteArray()
                }
                try {
                    coroutineScope { AttachmentDownloadSession(book, this) { true }.send(file, command) }
                    assertEquals(listOf(command.action), calls)
                    assertEquals(TransferPhase.DOWNLOADING, row?.phase)
                    book.accept(progress.copy(state = terminal, path = path))
                    assertEquals(if (terminal == "completed") TransferPhase.CACHED else TransferPhase.CANCELED, row?.phase)
                } finally {
                    CoreBridge.resetForTests()
                }
            }
        }
    }

    @Test fun missingWriterExceptionNeverMasksAccessRevocationOnStop() = runBlocking {
        for (code in listOf("UNAUTHORIZED", "BIOMETRIC_LOCKED", "401", "4403", "WORKSPACE_CHANGED", "FORBIDDEN", "NOT_FOUND", "403", "404")) {
            for (command in listOf(AttachmentCommand.PAUSE, AttachmentCommand.CANCEL)) {
                book.clear()
                book.begin(file, AttachmentCommand.DOWNLOAD)
                book.accept(progress)
                CoreBridge.attachForTests({ live }) {
                    CoreBridgeJson.encodeToString(ActionResponseDto(ok = false, code = code)).encodeToByteArray()
                }
                try {
                    coroutineScope { AttachmentDownloadSession(book, this) { true }.send(file, command) }
                    assertTrue("$code/${command.name}", book.snapshot.value.transfers.isEmpty())
                    assertEquals(code in listOf("FORBIDDEN", "NOT_FOUND", "403", "404"), "v1" in book.snapshot.value.revoked)
                } finally {
                    CoreBridge.resetForTests()
                }
            }
        }
    }

    @Test fun pendingStopSurvivesSuspendedWriterRegistrationButNeverCrossesLock() = runBlocking {
        for (command in listOf(AttachmentCommand.PAUSE, AttachmentCommand.CANCEL)) {
            for (lock in listOf(false, true)) {
                val scope = CoroutineScope(Dispatchers.Unconfined)
                val ui = MutableStateFlow(live)
                val downloads = AttachmentDownloads(scope, ui) {}
                val calls = mutableListOf<String>()
                CoreBridge.attachForTests({ ui.value }) { bytes ->
                    val request = CoreBridgeJson.decodeFromString<ActionRequestDto>(bytes.decodeToString())
                    calls.add(request.type)
                    val stop = if (command == AttachmentCommand.PAUSE) "paused" else "canceled"
                    val reply = CoreBridgeJson.encodeToJsonElement(progress.copy(state = stop))
                    CoreBridgeJson.encodeToString(ActionResponseDto(ok = true, data = reply)).encodeToByteArray()
                }
                try {
                    val session = requireNotNull(downloads.session.value)
                    val state = session.book.snapshot
                    session.book.begin(file, AttachmentCommand.DOWNLOAD)
                    session.send(file, command)
                    ui.value = live.suspendForBackground(true)
                    session.receive(queued)
                    session.receive(progress)
                    assertEquals(TransferPhase.DOWNLOADING, state.value.transfers["v1"]?.phase)
                    if (command == AttachmentCommand.CANCEL) {
                        session.receive(progress.copy(state = "paused"))
                        assertEquals(TransferPhase.PAUSED, state.value.transfers["v1"]?.phase)
                    }
                    assertEquals(command, state.value.transfers["v1"]?.pendingStop)
                    assertTrue(calls.isEmpty())
                    if (lock) ui.value = live.withBiometricWorkspaceLock()
                    ui.value = live
                    if (lock) {
                        assertTrue(state.value.transfers.isEmpty())
                        assertTrue(calls.isEmpty())
                    } else {
                        val phase = if (command == AttachmentCommand.PAUSE) TransferPhase.PAUSED else TransferPhase.CANCELED
                        withTimeout(5000) { state.first { it.transfers["v1"]?.phase == phase } }
                        assertNull(state.value.transfers["v1"]?.pendingStop)
                        assertEquals(listOf(command.action), calls)
                    }
                } finally {
                    scope.cancel()
                    CoreBridge.resetForTests()
                }
            }
        }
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

    @Test fun pausedCancelClearsStateAndNotificationsOnDownloadNotFound() = runBlocking {
        book.begin(file, AttachmentCommand.DOWNLOAD)
        book.accept(progress)
        book.accept(progress.copy(state = "paused"))
        assertEquals(TransferPhase.PAUSED, row?.phase)
        assertNull(published.last())
        CoreBridge.attachForTests({ live }) {
            CoreBridgeJson.encodeToString(ActionResponseDto(ok = false, code = "DOWNLOAD_NOT_FOUND")).encodeToByteArray()
        }
        try {
            coroutineScope { AttachmentDownloadSession(book, this) { true }.send(file, AttachmentCommand.CANCEL) }
            assertEquals(TransferPhase.CANCELED, row?.phase)
            assertNull(published.last())
            assertNotNull(book.begin(file, AttachmentCommand.DOWNLOAD))
        } finally {
            CoreBridge.resetForTests()
        }
    }

    @Test fun transientPauseErrorKeepsActiveDownloadAndAcceptsCompletion() = runBlocking {
        for (code in listOf("TIMEOUT", "INTERNAL_ERROR", "EMPTY_RESPONSE", "IO")) {
            book.clear()
            published.clear()
            now += 2000
            book.begin(file, AttachmentCommand.DOWNLOAD)
            book.accept(progress)
            assertEquals(TransferPhase.DOWNLOADING, row?.phase)
            assertNotNull(published.last())
            CoreBridge.attachForTests({ live }) {
                CoreBridgeJson.encodeToString(ActionResponseDto(ok = false, code = code)).encodeToByteArray()
            }
            try {
                coroutineScope { AttachmentDownloadSession(book, this) { true }.send(file, AttachmentCommand.PAUSE) }
                assertEquals(code, TransferPhase.DOWNLOADING, row?.phase)
                assertNotNull(code, published.last())
                now += 2000
                book.accept(progress.copy(downloaded = 80, percent = 80))
                assertEquals(code, 80L, row?.downloaded)
                book.accept(progress.copy(state = "completed", downloaded = 100, percent = 100, path = path))
                assertEquals(code, TransferPhase.CACHED, row?.phase)
                assertEquals(code, path, row?.path)
                assertNull(code, published.last())
            } finally {
                CoreBridge.resetForTests()
            }
        }
    }

    @Test fun transientBusyDuringFailedPairingPreservesActiveDownloadsAndNotice() {
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val ui = MutableStateFlow(live)
        val downloads = AttachmentDownloads(scope, ui) { notices.update(it, now) }
        try {
            val session = requireNotNull(downloads.session.value)
            session.book.begin(file, AttachmentCommand.DOWNLOAD)
            session.receive(progress)
            assertEquals(TransferPhase.DOWNLOADING, session.book.snapshot.value.transfers["v1"]?.phase)
            assertNotNull(published.last())

            // Simulate a failed pairing attempt to another host toggling transient busy=true -> false.
            ui.value = live.copy(busy = true)
            assertTrue(downloads.session.value === session)
            now += 2000
            downloads.event(CoreBridgeJson.encodeToJsonElement(progress.copy(downloaded = 70, percent = 70)))
            assertEquals(70L, session.book.snapshot.value.transfers["v1"]?.downloaded)
            assertNotNull(published.last())

            ui.value = live.copy(busy = false)
            assertTrue(downloads.session.value === session)
            downloads.event(CoreBridgeJson.encodeToJsonElement(progress.copy(state = "completed", downloaded = 100, percent = 100, path = path)))
            assertEquals(TransferPhase.CACHED, session.book.snapshot.value.transfers["v1"]?.phase)

            // Real host/account/lock transitions must still wipe immediately.
            ui.value = live.copy(core = core.copy(biometricLocked = true))
            assertTrue(session.book.snapshot.value.transfers.isEmpty())
            assertNull(published.last())
        } finally {
            scope.cancel()
        }
    }

    @Test fun zeroByteAttachmentDoesNotCollapseConcurrentAggregateProgress() {
        val bigFile = file.copy(documentVersionId = "big", sizeBytes = 500L * 1024 * 1024)
        val emptyFile = file.copy(documentVersionId = "empty", sizeBytes = 0L)
        val unknownTotal = AttachmentTransfer(
            file = file.copy(documentVersionId = "unknown", sizeBytes = 0L),
            phase = TransferPhase.DOWNLOADING,
            downloaded = 1024L,
            total = -1L,
        )
        val activeBig = AttachmentTransfer(
            file = bigFile,
            phase = TransferPhase.DOWNLOADING,
            downloaded = 250L * 1024 * 1024,
            total = 500L * 1024 * 1024,
            percent = 50,
        )
        val activeEmpty = AttachmentTransfer(
            file = emptyFile,
            phase = TransferPhase.DOWNLOADING,
            downloaded = 0L,
            total = 0L,
        )
        val emitted = mutableListOf<TransferNotice?>()
        val agg = TransferNotices { emitted.add(it) }
        agg.update(listOf(activeBig, activeEmpty), now = 1000L)
        assertEquals(TransferNotice(250L * 1024 * 1024, 500L * 1024 * 1024), emitted.last())
        assertEquals(50, emitted.last()?.percent)

        agg.update(listOf(activeBig, unknownTotal), now = 3000L)
        assertTrue(requireNotNull(emitted.last()).total < 0L)
        assertEquals(0, emitted.last()?.percent)
    }

    @Test fun sanitizeAttachmentFilenameStripsBidiOverridesAndCapsOversizedNames() {
        assertEquals("invoicefdp.apk", sanitizeAttachmentFilename("invoice\u202efdp.apk"))
        assertEquals(
            "clean.pdf",
            sanitizeAttachmentFilename("\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061cclean.pdf"),
        )
        val huge = "a".repeat(100_000) + ".apk"
        val sanitized = sanitizeAttachmentFilename(huge)
        assertTrue(sanitized.toByteArray(Charsets.UTF_8).size <= 180)
        assertTrue(sanitized.endsWith(".apk"))
        assertFalse(sanitized.contains('\u202e'))

        // Mn combining-mark bypass must be bounded by UTF-8 byte length (<= 180 bytes).
        val combining = sanitizeAttachmentFilename("a" + "\u0301".repeat(100_000) + ".apk")
        assertTrue(combining.toByteArray(Charsets.UTF_8).size <= 180)
        assertTrue(combining.endsWith(".apk"))

        // 100 CJK chars (304 UTF-8 bytes) must be truncated to <= 180 valid UTF-8 bytes preserving .pdf.
        val cjk = sanitizeAttachmentFilename("\u4e2d".repeat(100) + ".pdf")
        val cjkBytes = cjk.toByteArray(Charsets.UTF_8)
        assertTrue(cjkBytes.size <= 180)
        assertEquals(cjk, String(cjkBytes, Charsets.UTF_8))
        assertTrue(cjk.endsWith(".pdf"))

        // Surrogate-pair emoji truncation must never split a surrogate pair and must stay <= 180 UTF-8 bytes.
        val emoji = sanitizeAttachmentFilename("a" + "\uD83D\uDE00".repeat(60) + ".png")
        val emojiBytes = emoji.toByteArray(Charsets.UTF_8)
        assertTrue(emojiBytes.size <= 180)
        assertEquals(emoji, String(emojiBytes, Charsets.UTF_8))
        assertTrue(emoji.endsWith(".png"))
        for (i in emoji.indices) {
            if (Character.isHighSurrogate(emoji[i])) {
                assertTrue(i + 1 < emoji.length && Character.isLowSurrogate(emoji[i + 1]))
            }
        }

        // Degenerate alternating dot/whitespace inputs collapse cleanly without leaving spaces or leading dots.
        assertEquals("attachment", sanitizeAttachmentFilename(". ."))
        assertEquals("attachment", sanitizeAttachmentFilename(" . . "))
        assertEquals("attachment", sanitizeAttachmentFilename("." + " ".repeat(300) + "."))
        assertEquals("pdf", sanitizeAttachmentFilename("." + " ".repeat(300) + ".pdf"))
        assertEquals("a.pdf", sanitizeAttachmentFilename("a" + " ".repeat(300) + ".pdf"))
    }
}
