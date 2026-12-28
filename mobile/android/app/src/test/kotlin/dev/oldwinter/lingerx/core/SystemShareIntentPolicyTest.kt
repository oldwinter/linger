package dev.oldwinter.lingerx.core

import android.content.Intent
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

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

    @Test
    fun d1_evictedLruDraftEditor_hydratesPersistedDraftBeforeShareMergeAndChecksOverflow() = runBlocking {
        // Real ScopedDrafts with 2-editor LRU: editing room A, then opening B & C evicts A from LRU.
        val backingStore = LinkedHashMap<String, String>()
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val drafts = ScopedDrafts(
            scope = scope,
            read = { key -> backingStore[key] },
            write = { key, value ->
                if (value.isEmpty()) backingStore.remove(key) else backingStore[key] = value
            },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            maxEditors = 2,
        )
        val touchRegistry = DraftEditorTouchRegistry()

        // 1. User types "unsent" in room A and it persists to the encrypted backing store.
        val keyA = "draft.h.host1.roomA"
        drafts.edit(keyA, "unsent")
        val stateA1 = drafts.open(keyA)
        touchRegistry.markTouched(keyA, stateA1)
        assertEquals("unsent", backingStore[keyA])

        // 2. Open two other rooms -> evicts room A from ScopedDrafts LRU.
        drafts.open("draft.h.host1.roomB")
        drafts.open("draft.h.host1.roomC")

        // 3. Reopen room A with a suspended read simulation (simulating slow ScopedDrafts restore):
        //    Create a fresh ScopedDrafts whose internal restore hasn't landed yet, showing a blank editor!
        val delayedRestore = CompletableDeferred<String?>()
        val reopenedDrafts = ScopedDrafts(
            scope = scope,
            read = { null }, // simulates async restore still pending when share confirm runs
            write = { key, value -> backingStore[key] = value },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            maxEditors = 2,
        )
        val stateA2 = reopenedDrafts.open(keyA)
        assertTrue("Reopened editor after LRU eviction must be a distinct instance", stateA2 !== stateA1)
        assertFalse("Identity-based registry MUST treat evicted+reopened editor as untouched", touchRegistry.isTouched(keyA, stateA2))
        assertEquals("", stateA2.value)

        // 4. resolveHydratedShareDraft MUST hydrate "unsent" from persisted store before merging "share"!
        val hydrated = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { stateA2 },
            touchRegistry = touchRegistry,
            readPersisted = { key -> backingStore[key] },
        )
        assertEquals("unsent", hydrated)
        assertEquals("unsent\n\nshare", SystemShareIntentPolicy.mergeSharedTextIntoDraft(hydrated, "share"))

        // 5. Near-cap persisted draft triggers 32,768 overflow detection rather than silently dropping share.
        val nearCap = "U".repeat(SystemShareIntentPolicy.MAX_COMPOSER_DRAFT_CHARS - 2)
        backingStore[keyA] = nearCap
        val hydratedLarge = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { stateA2 },
            touchRegistry = touchRegistry,
            readPersisted = { key -> backingStore[key] },
        )
        val eval = SystemShareIntentPolicy.evaluateDraftMerge(hydratedLarge, "important share")
        assertTrue(eval.wouldOverflow)
        assertTrue(eval.overflowChars > 0)

        // 6. Explicit live clear (same instance still touched) does NOT resurrect old disk draft.
        reopenedDrafts.edit(keyA, "")
        touchRegistry.recordWrite(keyA, stateA2, "")
        assertEquals(
            "",
            SystemShareIntentPolicy.resolveHydratedShareDraft(
                draftKey = keyA,
                openCurrentEditor = { stateA2 },
                touchRegistry = touchRegistry,
                readPersisted = { "stale_disk" },
            ),
        )
        delayedRestore.cancel()
    }

    @Test
    fun d1_r4_lruEvictionBeatsStaleDiskFlushAndPostIoLiveEditorRecheckWins() = runBlocking {
        // Probe (a): Edit room A to "unsent", evict with 64 other editors while disk still holds
        // stale "previous" (queued LRU flush not yet written) -> share "share" MUST produce "unsent\n\nshare"!
        val disk = LinkedHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        disk[keyA] = "previous"

        val scope = CoroutineScope(Dispatchers.Unconfined)
        val drafts = ScopedDrafts(
            scope = scope,
            read = { null }, // simulates pending async restore
            write = { _, _ -> /* simulates queued LRU flush that hasn't landed on disk yet */ },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            maxEditors = 64,
        )
        val registry = DraftEditorTouchRegistry()

        // User edits room A to "unsent" (authoritative latest write recorded synchronously)
        drafts.edit(keyA, "unsent")
        val initialEditorA = drafts.open(keyA)
        registry.recordWrite(keyA, initialEditorA, "unsent")

        // Open 64 other rooms -> evicts room A from ScopedDrafts LRU while disk still holds "previous"
        for (i in 1..64) {
            drafts.open("draft.h.host1.room_$i")
        }
        val reopenedEditorA = drafts.open(keyA)
        assertTrue("Reopened editor after 64-room eviction must be distinct", reopenedEditorA !== initialEditorA)
        assertEquals("previous", disk[keyA])

        val resolvedAfterEviction = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { drafts.open(keyA) },
            touchRegistry = registry,
            readPersisted = { key -> disk[key] },
        )
        assertEquals("unsent", resolvedAfterEviction)
        assertEquals(
            "unsent\n\nshare",
            SystemShareIntentPolicy.mergeSharedTextIntoDraft(resolvedAfterEviction, "share"),
        )

        // Probe (b): Cold-process IO read of "stored" in flight; live editor is replaced and typed into
        // with "new typing" before IO returns -> final base MUST be "new typing" (NOT stale "stored")!
        val coldRegistry = DraftEditorTouchRegistry()
        val keyCold = "draft.h.host1.roomCold"
        var currentLiveEditor = mutableStateOf("")
        val ioStarted = CompletableDeferred<Unit>()
        val allowIoReturn = CompletableDeferred<Unit>()

        val deferredBase = async {
            SystemShareIntentPolicy.resolveHydratedShareDraft(
                draftKey = keyCold,
                openCurrentEditor = { currentLiveEditor },
                touchRegistry = coldRegistry,
                readPersisted = {
                    ioStarted.complete(Unit)
                    allowIoReturn.await()
                    "stored"
                },
            )
        }
        ioStarted.await()
        // Replace live editor instance AND type "new typing" while IO is still in flight
        val replacementEditor = mutableStateOf("new typing")
        currentLiveEditor = replacementEditor
        allowIoReturn.complete(Unit)

        val resolvedAfterConcurrentEdit = deferredBase.await()
        assertEquals("new typing", resolvedAfterConcurrentEdit)
        assertEquals(
            "new typing\n\nshare",
            SystemShareIntentPolicy.mergeSharedTextIntoDraft(resolvedAfterConcurrentEdit, "share"),
        )
    }

    @Test
    fun d2_sameHostNativePartitionSwitchAlphaToBeta_resolvesDistinctCanonicalDraftKey() {
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )
        val room = RoomListItemDto(id = "room_1", name = "General", tenantId = "ten_1")

        val alphaCore = CoreScopeDto(
            phase = "connected",
            activeHost = host,
            tenantId = "ten_1",
            identity = identity,
            workspaceVerified = true,
            workspaceScope = "alpha",
            workspaceGeneration = 1uL,
        )
        val betaCore = alphaCore.copy(
            workspaceScope = "beta",
            workspaceGeneration = 2uL,
        )
        val alphaState = LingerUiState(
            nativeCoreActive = true,
            core = alphaCore,
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
        )
        val betaState = alphaState.copy(core = betaCore)

        val alphaKey = SystemShareIntentPolicy.canonicalDraftKey(alphaState, "room_1")
        val betaKey = SystemShareIntentPolicy.canonicalDraftKey(betaState, "room_1")
        assertNotNull(alphaKey)
        assertNotNull(betaKey)
        assertNotEquals("Same-host partition switch alpha -> beta MUST produce distinct draft keys", alphaKey, betaKey)

        // Verify byte-for-byte parity with InterfaceMode.kt's draftTarget formula.
        val expectedBetaTarget = betaCore.draftTarget(betaCore.modeAccount()!!)
        assertEquals(draftKey(expectedBetaTarget, "room_1", "h1"), betaKey)

        // Blank/unverified workspace scope fails closed to null.
        val unverifiedState = betaState.copy(core = betaCore.copy(workspaceScope = null))
        assertNull(SystemShareIntentPolicy.canonicalDraftKey(unverifiedState, "room_1"))
    }

    @Test
    fun d4_selectWritableRoomsForState_reflectsBusyAndNativeCoreActiveChanges() {
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )
        val room = RoomListItemDto(id = "room_1", name = "General", tenantId = "ten_1")
        val readyState = LingerUiState(
            nativeCoreActive = true,
            busy = false,
            core = CoreScopeDto(
                phase = "connected",
                activeHost = host,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 1uL,
            ),
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
        )

        assertEquals(listOf("room_1"), SystemShareIntentPolicy.selectWritableRoomsForState(readyState).map { it.id })
        assertTrue(SystemShareIntentPolicy.selectWritableRoomsForState(readyState.copy(busy = true)).isEmpty())
        assertTrue(SystemShareIntentPolicy.selectWritableRoomsForState(readyState.copy(nativeCoreActive = false)).isEmpty())
    }

    @Test
    fun d8_biometricLockedSameHostColdStartVerifyingHost_holdsStashedShareInsteadOfRejecting() {
        val savedHost = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val foreignHost = HostProfileDto(id = "h2", name = "Other", accountId = "acc_2", tenantId = "ten_2")

        val lockedVerifying = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = savedHost.copy(accountId = null),
            core = CoreScopeDto(
                phase = "connecting",
                biometricLocked = true,
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertTrue(lockedVerifying.restricted)

        // Same-host locked verifyingHost -> reconnect pending (even without reconnectInFlight or with it) -> HOLD_PENDING_LOCKED!
        val pendingWithInFlight = LingerAppViewModel.isStartupReconnectPending(
            state = lockedVerifying,
            startupHostCandidate = savedHost,
            reconnectInFlight = true,
            reconnectTargetHost = savedHost,
            allowWhileBiometricLocked = true,
        )
        assertTrue(pendingWithInFlight)
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            SystemShareIntentPolicy.resolveGateDecision(
                biometricLocked = true,
                restricted = true,
                workspaceBlocked = false,
                isSignedIn = false,
                isStartupPending = true,
                isStartupReconnectPending = pendingWithInFlight,
            ),
        )

        // Cold-start locked verifyingHost before startupHost was populated -> still HOLD_PENDING_LOCKED!
        val pendingColdLocked = LingerAppViewModel.isStartupReconnectPending(
            state = lockedVerifying,
            startupHostCandidate = null,
            reconnectInFlight = false,
            reconnectTargetHost = null,
            allowWhileBiometricLocked = true,
        )
        assertTrue(pendingColdLocked)

        // Foreign host, expired, pairingEnded, unpaired, or workspaceBlocked MUST fail closed -> REJECT_SIGNED_OUT!
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedVerifying.copy(verifyingHost = foreignHost),
                startupHostCandidate = savedHost,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
                allowWhileBiometricLocked = true,
            ),
        )
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedVerifying.copy(core = lockedVerifying.core.copy(phase = "expired")),
                startupHostCandidate = savedHost,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
                allowWhileBiometricLocked = true,
            ),
        )
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedVerifying.copy(core = lockedVerifying.core.copy(phase = "disconnected")),
                startupHostCandidate = savedHost,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
                allowWhileBiometricLocked = true,
            ),
        )
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedVerifying.copy(workspaceBlocked = true),
                startupHostCandidate = savedHost,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
                allowWhileBiometricLocked = true,
            ),
        )
    }

    @Test
    fun d9_stageAndUploadUri_withInlineUnconfinedDispatcherCompletesUploadedWithoutSelfCancelRace() {
        val tempFile = File.createTempFile("share_inline_", ".pdf").apply {
            writeText("PDF bytes")
            deleteOnExit()
        }
        val fakeGateway = object : ChatActionsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto {
                assertEquals("rooms.uploadAttachment", type)
                return ActionResponseDto(
                    ok = true,
                    data = buildJsonObject {
                        put(
                            "upload",
                            buildJsonObject {
                                put("id", "up_inline_1")
                                put("room_id", "r1")
                                put("filename", "brief.pdf")
                                put("media_type", "application/pdf")
                                put("size_bytes", 9L)
                                put("status", "ready")
                            },
                        )
                    },
                )
            }
        }
        val controller = ChatActionsController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            refreshScopes = {},
            gatewayProvider = { fakeGateway },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val errors = mutableListOf<String>()

        controller.stageAndUploadWithStager(
            roomId = "r1",
            defaultMediaType = "application/pdf",
            tooLargeMessage = "Too large",
            readFailedMessage = "Read failed",
            onError = { errors.add(it) },
            initialDisplayLabel = "brief.pdf",
            stageBlock = {
                Result.success(
                    StagedUriCopyOutcome(
                        filename = "brief.pdf",
                        mediaType = "application/pdf",
                        sizeBytes = tempFile.length(),
                        stagedFile = tempFile,
                    ),
                )
            },
        )

        assertTrue("Expected zero upload errors, got $errors", errors.isEmpty())
        val uploads = controller.uiState.value.uploadsFor("r1")
        assertEquals(1, uploads.size)
        assertEquals(ComposerUploadStatus.UPLOADED, uploads[0].status)
        assertEquals("up_inline_1", uploads[0].uploadId)
        assertTrue(isComposerSendEnabled("See attached", uploads))
    }

    @Test
    fun d8_r4_lockedColdVerifyingHostUnlockContinuityAndLockedExpiredUnpairedImmediateReject() {
        val savedHost = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )

        // 1. Cold-start locked verifyingHost (even with reconnectInFlight=false & startupHostCandidate=null)
        val lockedColdVerifying = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = savedHost.copy(accountId = null),
            core = CoreScopeDto(
                phase = "connecting",
                biometricLocked = true,
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedColdVerifying,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 2. Immediate biometric unlock BEFORE post-unlock hydration clears verifyingHost -> MUST HOLD_PENDING_RECONNECT!
        val unlockedBeforeHydration = lockedColdVerifying.copy(
            core = lockedColdVerifying.core.copy(biometricLocked = false),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = unlockedBeforeHydration,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 3. Hydrated same host settles -> SHOW_PICKER!
        val hydratedSameHost = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = null,
            roomsHydratedForAlerts = true,
            core = CoreScopeDto(
                phase = "connected",
                biometricLocked = false,
                activeHost = savedHost,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "scope_1",
                workspaceGeneration = 1uL,
            ),
            settingsScope = SettingsScopeDto(hosts = listOf(savedHost), activeHost = savedHost),
        )
        assertEquals(
            SystemShareGateDecision.SHOW_PICKER,
            LingerAppViewModel.evaluateSystemShareGate(
                state = hydratedSameHost,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 4. Locked EXPIRED without verifyingHost (both with and without activeHost) -> REJECT_SIGNED_OUT immediately!
        val lockedExpiredWithHost = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = null,
            core = CoreScopeDto(
                phase = "expired",
                biometricLocked = true,
                activeHost = savedHost,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = listOf(savedHost), activeHost = savedHost),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedExpiredWithHost,
                startupHostCandidate = savedHost,
                reconnectInFlight = false,
                reconnectTargetHost = savedHost,
            ),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedExpiredWithHost.copy(core = lockedExpiredWithHost.core.copy(activeHost = null)),
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 5. Locked UNPAIRED without verifyingHost -> REJECT_SIGNED_OUT immediately!
        val lockedUnpaired = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = null,
            core = CoreScopeDto(
                phase = "disconnected",
                biometricLocked = true,
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = emptyList(), activeHost = null),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedUnpaired,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )
    }

    @Test
    fun d9_r4_cancelledLazyUploadHandoffCancelsUnstartedUploadJobWithZeroLeakedChildren() = runBlocking {
        val parentJob = SupervisorJob()
        val controllerScope = CoroutineScope(parentJob + Dispatchers.Unconfined)
        val fakeGateway = object : ChatActionsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto =
                ActionResponseDto(ok = true)
        }
        val controller = ChatActionsController(
            scope = controllerScope,
            isNativeCoreActive = { true },
            refreshScopes = {},
            gatewayProvider = { fakeGateway },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // Intercept the exact replaceUploadItem transition (stagedPath non-blank) BEFORE startUploadJob
        // calls uploadJobs.replace(id, stageJob, uploadJob), cancelling 3 uploads mid-handoff!
        val observerScope = CoroutineScope(Dispatchers.Unconfined)
        val observerJob = observerScope.launch {
            controller.uiState.collect { ui ->
                ui.uploadsFor("r1")
                    .filter { it.stagedPath.isNotBlank() && it.status == ComposerUploadStatus.UPLOADING }
                    .forEach { item ->
                        controller.cancelOrRemoveUpload("r1", item.localId)
                    }
            }
        }

        repeat(3) { idx ->
            val tmp = File.createTempFile("handoff_cancel_$idx", ".bin").apply {
                writeText("payload_$idx")
                deleteOnExit()
            }
            controller.stageAndUploadWithStager(
                roomId = "r1",
                defaultMediaType = "application/octet-stream",
                tooLargeMessage = "Too large",
                readFailedMessage = "Read failed",
                onError = {},
                initialDisplayLabel = "file_$idx.bin",
                stageBlock = {
                    Result.success(
                        StagedUriCopyOutcome(
                            filename = "file_$idx.bin",
                            mediaType = "application/octet-stream",
                            sizeBytes = tmp.length(),
                            stagedFile = tmp,
                        ),
                    )
                },
            )
        }

        observerJob.cancel()
        assertTrue("Expected 0 remaining upload chips", controller.uiState.value.uploadsFor("r1").isEmpty())
        val remainingChildren = parentJob.children.toList()
        assertEquals(
            "Expected 0 leaked lazy/active child jobs after 3 cancelled handoffs, found $remainingChildren",
            0,
            remainingChildren.size,
        )
        parentJob.cancel()
    }

    @Test
    fun p1_1_r5_sentDraftNeverResurfacesAfter64EditorEvictionAndReopen(): Unit = runBlocking {
        // Exact R4 schedule: flush room A's "sent" to disk -> start send -> before send callback
        // returns, open 64 other rooms (evicting A), reopen A and hydrate stale disk "sent" into
        // untouched editor2 -> send succeeds -> share "share" MUST yield "share" (NOT "sent\n\nshare")!
        val disk = LinkedHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        disk[keyA] = "sent"

        val registry = DraftEditorTouchRegistry()
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val drafts = ScopedDrafts(
            scope = scope,
            read = { key -> disk[key] },
            write = { key, text ->
                if (text.isEmpty()) disk.remove(key) else disk[key] = text
                registry.onPersisted(key, text)
            },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            maxEditors = 64,
        )

        val editorAtSend = drafts.open(keyA)
        assertEquals("sent", editorAtSend.value)
        // Start send (ScopedDrafts.sending clears memory, disk still holds "sent" until callback)
        val onSendResult = drafts.sending(keyA)
        val sendVer = registry.recordWrite(keyA, editorAtSend, "")
        assertEquals("sent", disk[keyA])

        // Open 64 other rooms -> evicts room A from ScopedDrafts LRU
        for (i in 1..64) {
            drafts.open("draft.h.host1.other_$i")
        }
        // Reopen room A -> hydrates stale "sent" from disk into brand-new untouched editor2
        val reopenedUntouched = drafts.open(keyA)
        assertTrue(reopenedUntouched !== editorAtSend)
        assertEquals("sent", reopenedUntouched.value)
        assertFalse(registry.isTouched(keyA, reopenedUntouched))

        // Send callback succeeds: recordClearIfVersion updates authoritative "" BEFORE disk retires
        assertTrue(registry.recordClearIfVersion(keyA, sendVer))
        // Even while reopenedUntouched STILL holds stale "sent" and is untouched, Priority 2
        // (authoritative latestKnownDraft == "") MUST beat untouched liveEditorValue ("sent")!
        val baseBeforeEditorSync = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { reopenedUntouched },
            touchRegistry = registry,
            readPersisted = { key -> disk[key] },
        )
        assertEquals("", baseBeforeEditorSync)
        assertEquals("share", SystemShareIntentPolicy.mergeSharedTextIntoDraft(baseBeforeEditorSync, "share"))

        // Also verify full ViewModel send-success flow: onSendResult deletes disk & bumps reopened editor
        onSendResult(ActionResponseDto(ok = true))
        drafts.edit(keyA, "")
        registry.markTouched(keyA, drafts.open(keyA))
        val baseAfterFullClear = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { drafts.open(keyA) },
            touchRegistry = registry,
            readPersisted = { key -> disk[key] },
        )
        assertEquals("", baseAfterFullClear)
        assertEquals("share", SystemShareIntentPolicy.mergeSharedTextIntoDraft(baseAfterFullClear, "share"))

        // Second check: user types "fresh" AFTER send starts (and even after "fresh" flushes to disk
        // and retires from latestKnownDrafts!) -> delayed send completion MUST NOT wipe "fresh"!
        val keyB = "draft.h.host1.roomB"
        disk[keyB] = "old"
        val editorB1 = drafts.open(keyB)
        drafts.sending(keyB)
        val sendVerB = registry.recordWrite(keyB, editorB1, "")
        for (i in 1..64) {
            drafts.open("draft.h.host1.evictB_$i")
        }
        val editorB2 = drafts.open(keyB)
        drafts.edit(keyB, "fresh")
        registry.recordWrite(keyB, editorB2, "fresh")
        registry.onPersisted(keyB, "fresh") // retires latestKnownDrafts[keyB], version stays bumped!
        assertFalse(
            "Delayed send completion MUST NOT clear newer user typing 'fresh'",
            registry.recordClearIfVersion(keyB, sendVerB, liveEditorState = editorB2),
        )
        assertEquals("fresh", editorB2.value)
        val baseB = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyB,
            openCurrentEditor = { editorB2 },
            touchRegistry = registry,
            readPersisted = { key -> disk[key] },
        )
        assertEquals("fresh", baseB)
        assertEquals("fresh\n\nshare", SystemShareIntentPolicy.mergeSharedTextIntoDraft(baseB, "share"))
    }

    @Test
    fun p2_3_r5_draftRegistryClamps32kRetiresOnPersistAndEnforcesHardMemoryCap(): Unit = runBlocking {
        val registry = DraftEditorTouchRegistry()

        // 1. 40,000-char write is clamped safely to <= 32,768 chars (including high-surrogate boundary)
        val oversized = "a".repeat(32_767) + "\uD83D\uDE80" + "b".repeat(8_000)
        assertTrue(oversized.length > 40_000)
        val editor = mutableStateOf("")
        registry.recordWrite("draft.oversized", editor, oversized)
        val stored = registry.latestKnownDraft("draft.oversized")
        assertNotNull(stored)
        assertTrue("Expected clamped length <= 32768, got ${stored!!.length}", stored.length <= 32_768)
        assertEquals(32_767, stored.length) // cleanly drops dangling high surrogate at index 32767

        // Merged base after eviction is strictly <= 32,768 chars
        val evictedEditor = mutableStateOf("")
        val resolvedOversized = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = "draft.oversized",
            openCurrentEditor = { evictedEditor },
            touchRegistry = registry,
            readPersisted = { null },
        )
        assertEquals(32_767, resolvedOversized.length)
        registry.clear()

        // 2. Writing 1,024 distinct 32,768-char keys WITHOUT disk drain stays strictly under hard cap!
        val fullDraft = "x".repeat(32_768)
        for (i in 0 until 1_024) {
            registry.recordWrite("draft.unflushed.$i", fullDraft)
        }
        assertTrue(
            "Retained entries ${registry.retainedEntryCount()} must stay <= 128",
            registry.retainedEntryCount() <= 128,
        )
        assertTrue(
            "Retained chars ${registry.retainedCharCount()} must stay <= 2 MiB",
            registry.retainedCharCount() <= 2L * 1024 * 1024,
        )
        registry.clear()

        // 3. Writing 1,024 distinct 32,768-char keys WITH disk flush retirement drops retention to 0!
        for (i in 0 until 1_024) {
            val k = "draft.flushed.$i"
            registry.recordWrite(k, fullDraft)
            registry.onPersisted(k, fullDraft)
        }
        assertEquals(0, registry.retainedEntryCount())
        assertEquals(0L, registry.retainedCharCount())

        // 4. Stale disk persist callback MUST NOT retire a newer in-process write
        registry.recordWrite("draft.race", "v1")
        registry.recordWrite("draft.race", "v2")
        registry.onPersisted("draft.race", "v1")
        assertEquals("v2", registry.latestKnownDraft("draft.race"))
        registry.onPersisted("draft.race", "v2")
        assertNull(registry.latestKnownDraft("draft.race"))
    }

    @Test
    fun p2_7_r5_rejectsKnownLockedTerminalExpiredAndUnpairedSnapshotsBeforeNativeCoreActive() {
        val hostA = HostProfileDto(id = "host_a", name = "Studio A", accountId = "acc_a", tenantId = "ten_a")

        // 1. Exact R4 schedule: nativeCoreActive == false + locked EXPIRED snapshot -> REJECT_SIGNED_OUT!
        val lockedExpiredPreCore = LingerUiState(
            nativeCoreActive = false,
            lastRev = 1L,
            verifyingHost = null,
            core = CoreScopeDto(
                phase = "expired",
                biometricLocked = true,
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedExpiredPreCore,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 2. Exact R4 schedule: nativeCoreActive == false + locked DISCONNECTED (no host, no saved candidate) -> REJECT_SIGNED_OUT!
        val lockedUnpairedPreCore = LingerUiState(
            nativeCoreActive = false,
            lastRev = 1L,
            verifyingHost = null,
            core = CoreScopeDto(
                phase = "disconnected",
                biometricLocked = true,
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedUnpairedPreCore,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )
        // Even with lastRev == 0L, a locked disconnected snapshot with no saved candidate rejects immediately
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedUnpairedPreCore.copy(lastRev = 0L),
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 3. Pre-snapshot cold-boot placeholder (nativeCoreActive=false, lastRev=0, unlocked, disconnected) -> HOLD_PENDING_RECONNECT!
        val bootPlaceholder = LingerUiState(
            nativeCoreActive = false,
            lastRev = 0L,
            core = CoreScopeDto(phase = "disconnected", biometricLocked = false, activeHost = null, demoMode = false),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = bootPlaceholder,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 4. Locked cold snapshot WITH valid verifyingHost=A (even while nativeCoreActive=false) -> HOLD_PENDING_LOCKED!
        val lockedWithVerifyingPreCore = LingerUiState(
            nativeCoreActive = false,
            lastRev = 1L,
            verifyingHost = hostA.copy(accountId = null),
            core = CoreScopeDto(phase = "connecting", biometricLocked = true, activeHost = null, demoMode = false),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedWithVerifyingPreCore,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        // 5. Exercise real WorkspaceSnapshot.merge injecting locked expired & locked disconnected (no host)
        //    onto a cold boot placeholder while nativeCoreActive == false -> BOTH MUST return REJECT_SIGNED_OUT!
        val mergedExpired = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 1L,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(
                        CoreScopeDto(phase = "expired", biometricLocked = true, activeHost = null, demoMode = false),
                    ),
                ),
            ),
            requested = bootPlaceholder.identityKey(),
        ).merge(bootPlaceholder)
        assertNotNull(mergedExpired)
        assertFalse(mergedExpired!!.nativeCoreActive)
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = mergedExpired,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )

        val mergedDisconnected = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 1L,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(
                        CoreScopeDto(phase = "disconnected", biometricLocked = true, activeHost = null, demoMode = false),
                    ),
                ),
            ),
            requested = bootPlaceholder.identityKey(),
        ).merge(bootPlaceholder)
        assertNotNull(mergedDisconnected)
        assertFalse(mergedDisconnected!!.nativeCoreActive)
        assertEquals(
            SystemShareGateDecision.REJECT_SIGNED_OUT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = mergedDisconnected,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
            ),
        )
    }

    @Test
    fun p2_8_r5_pinsPendingShareToVerifyingHostAndRejectsHostMismatchOnUnlock() {
        val hostA = HostProfileDto(id = "host_a", name = "Studio A", accountId = "acc_a", tenantId = "ten_a")
        val hostB = HostProfileDto(id = "host_b", name = "Studio B", accountId = "acc_b", tenantId = "ten_b")
        val idA = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_a", tenantId = "ten_a", kind = "human")),
            account = AccountRefDto(id = "acc_a"),
        )
        val idB = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_b", tenantId = "ten_b", kind = "human")),
            account = AccountRefDto(id = "acc_b"),
        )

        // 1. Stage share while locked on verifyingHost = A (startupReconnectInFlight = false)
        val rawShare = PendingSystemShare(id = "share_pin_1", text = "Confidential brief")
        val pinnedToA = SystemShareIntentPolicy.pinExpectedHost(rawShare, "host_a")
        assertNotNull(pinnedToA)
        assertEquals("host_a", pinnedToA!!.expectedHostId)

        val lockedA = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = hostA.copy(accountId = null),
            core = CoreScopeDto(phase = "connecting", biometricLocked = true, activeHost = null, demoMode = false),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_LOCKED,
            LingerAppViewModel.evaluateSystemShareGate(
                state = lockedA,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
                pendingShare = pinnedToA,
            ),
        )

        // 2. Unlock and reconcile directly against unblocked ready B -> MUST return REJECT_HOST_MISMATCH!
        val readyB = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = null,
            roomsHydratedForAlerts = true,
            core = CoreScopeDto(
                phase = "connected",
                biometricLocked = false,
                activeHost = hostB,
                tenantId = "ten_b",
                identity = idB,
                workspaceVerified = true,
                workspaceScope = "scope_b",
                workspaceGeneration = 1uL,
            ),
            settingsScope = SettingsScopeDto(hosts = listOf(hostB), activeHost = hostB),
        )
        assertNull("pinExpectedHost MUST fail closed on A -> B mismatch", SystemShareIntentPolicy.pinExpectedHost(pinnedToA, "host_b"))
        assertEquals(
            SystemShareGateDecision.REJECT_HOST_MISMATCH,
            LingerAppViewModel.evaluateSystemShareGate(
                state = readyB,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
                pendingShare = pinnedToA,
            ),
        )
        // Reconciling pinned host A share onto Demo Mode also rejects fail-closed!
        val demoState = LingerUiState(
            nativeCoreActive = false,
            roomsHydratedForAlerts = true,
            core = CoreScopeDto(phase = "connected", demoMode = true, biometricLocked = false),
        )
        assertEquals(
            SystemShareGateDecision.REJECT_HOST_MISMATCH,
            LingerAppViewModel.evaluateSystemShareGate(
                state = demoState,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
                pendingShare = pinnedToA,
            ),
        )

        // 3. Unlock and reconcile against same host A with freshly hydrated accountId -> SHOW_PICKER bound to A!
        val unlockedVerifyingA = lockedA.copy(core = lockedA.core.copy(biometricLocked = false))
        assertEquals(
            SystemShareGateDecision.HOLD_PENDING_RECONNECT,
            LingerAppViewModel.evaluateSystemShareGate(
                state = unlockedVerifyingA,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
                pendingShare = pinnedToA,
            ),
        )
        val readyA = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = null,
            roomsHydratedForAlerts = true,
            core = CoreScopeDto(
                phase = "connected",
                biometricLocked = false,
                activeHost = hostA,
                tenantId = "ten_a",
                identity = idA,
                workspaceVerified = true,
                workspaceScope = "scope_a",
                workspaceGeneration = 1uL,
            ),
            settingsScope = SettingsScopeDto(hosts = listOf(hostA), activeHost = hostA),
        )
        assertEquals(
            SystemShareGateDecision.SHOW_PICKER,
            LingerAppViewModel.evaluateSystemShareGate(
                state = readyA,
                startupHostCandidate = null,
                reconnectInFlight = false,
                reconnectTargetHost = null,
                pendingShare = pinnedToA,
            ),
        )
        val ownerKeyA = SystemShareIntentPolicy.buildShareOwnerKey(
            demoMode = false,
            hostId = hostA.id,
            nativeWorkspaceScope = "scope_a",
            tenantId = "ten_a",
            accountId = "acc_a",
        )
        val boundA = SystemShareIntentPolicy.bindOrValidateOwner(pinnedToA, ownerKeyA)
        assertNotNull(boundA)
        assertEquals(ownerKeyA, boundA!!.boundOwnerKey)
    }

    @Test
    fun a_r6_coldShareDiskReadSerializedOnSameDispatcherBeatsQueuedLruFlushAfterRegistryCapEviction(): Unit = runBlocking {
        // Exact Codex R5 counterexample [A]:
        // Persist "old" in A -> block ScopedDrafts's serial IO dispatcher -> edit A to "unsent" ->
        // write 64 distinct 32,768-char drafts (evicting A from BOTH ScopedDrafts LRU AND registry's
        // 2 MiB char cap, while queueing A's "unsent" LRU flush on the serial dispatcher) ->
        // start cold share "share" to A BEFORE unblocking writes -> unblock serial dispatcher ->
        // cold share read runs strictly AFTER queued "unsent" flush -> merged result is "unsent\n\nshare"!
        val disk = ConcurrentHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        disk[keyA] = "old"

        val serialExec = Executors.newSingleThreadExecutor()
        val serialDispatcher = serialExec.asCoroutineDispatcher()
        val gateEntered = CountDownLatch(1)
        val releaseGate = CountDownLatch(1)
        val registry = DraftEditorTouchRegistry()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        try {
            val drafts = ScopedDrafts(
                scope = scope,
                read = { key -> disk[key] },
                write = { key, text ->
                    if (text.isEmpty()) disk.remove(key) else disk[key] = text
                    registry.onPersisted(key, text)
                },
                io = serialDispatcher,
                debounceMs = 60_000L, // keep debounced edits pending until LRU eviction flush
                maxEditors = 64,
            )

            // Block the single serial draft IO dispatcher before editing A and triggering 64-editor eviction.
            scope.launch(serialDispatcher) {
                gateEntered.countDown()
                releaseGate.await(5, TimeUnit.SECONDS)
            }
            assertTrue("Serial dispatcher blocker must enter promptly", gateEntered.await(5, TimeUnit.SECONDS))

            // Edit A to "unsent"
            drafts.edit(keyA, "unsent")
            val editorA = drafts.open(keyA)
            registry.recordWrite(keyA, editorA, "unsent")

            // Write 64 distinct 32,768-char drafts -> evicts A from ScopedDrafts 64-LRU (queueing
            // A="unsent" flush onto serialDispatcher) AND evicts A from registry's 2 MiB char cap!
            val bigDraft = "z".repeat(32_768)
            for (i in 1..64) {
                val otherKey = "draft.h.host1.big_$i"
                drafts.edit(otherKey, bigDraft)
                registry.recordWrite(otherKey, drafts.open(otherKey), bigDraft)
            }
            // Confirm A was evicted from registry's 2 MiB char cap AND disk still holds "old" while blocked!
            assertNull("A must be evicted from 2 MiB char cap before cold share starts", registry.latestKnownDraft(keyA))
            assertEquals("old", disk[keyA])

            // Start cold share resolution BEFORE unblocking serialDispatcher, reading on the SAME serialDispatcher!
            val reopenedA = drafts.open(keyA)
            assertTrue(reopenedA !== editorA)
            val resolvedBaseDeferred = async(Dispatchers.Default) {
                SystemShareIntentPolicy.resolveHydratedShareDraft(
                    draftKey = keyA,
                    openCurrentEditor = { reopenedA },
                    touchRegistry = registry,
                    cachedFallback = "",
                    readPersisted = { key ->
                        withContext(serialDispatcher) { disk[key] }
                    },
                )
            }

            // Give async coroutine a brief moment to enqueue onto serialDispatcher behind the queued LRU flush
            Thread.sleep(40)
            releaseGate.countDown()

            val resolvedBase = resolvedBaseDeferred.await()
            assertEquals("unsent", resolvedBase)
            assertEquals(
                "unsent\n\nshare",
                SystemShareIntentPolicy.mergeSharedTextIntoDraft(resolvedBase, "share"),
            )
        } finally {
            releaseGate.countDown()
            serialDispatcher.close()
            serialExec.shutdownNow()
        }
    }

    @Test
    fun b_r6_independentInFlightSendGuardSurvives512OtherEditsAndClearsRoomDetailCacheAfterSecondEviction(): Unit = runBlocking {
        // Sub-case (a): Send "sent" -> 64-room eviction -> reopen -> complete send (clearing BOTH
        // disk, reopened editor, AND room-detail fallback caches) -> drain deletion -> evict reopened
        // editor a SECOND time before fresh snapshot -> share "share" MUST yield "share"!
        val disk = LinkedHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        disk[keyA] = "sent"
        var roomDetailsCacheDraft = "sent"
        var activeRoomDetailDraft = "sent"

        val registry = DraftEditorTouchRegistry()
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val drafts = ScopedDrafts(
            scope = scope,
            read = { key -> disk[key] },
            write = { key, text ->
                if (text.isEmpty()) disk.remove(key) else disk[key] = text
                registry.onPersisted(key, text)
            },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            maxEditors = 64,
        )

        val editorA1 = drafts.open(keyA)
        val onResultA = drafts.sending(keyA)
        val sendTokenA = registry.beginSend(keyA, editorA1)
        roomDetailsCacheDraft = ""
        activeRoomDetailDraft = ""

        // Evict A (first time) and reopen untouched editorA2 hydrating stale "sent" from disk
        for (i in 1..64) drafts.open("draft.h.host1.evict1_$i")
        val editorA2 = drafts.open(keyA)
        assertEquals("sent", editorA2.value)

        // Sub-case (b) simultaneously: edit 512 OTHER keys while A's send is STILL in flight!
        for (i in 1..512) {
            registry.recordWrite("draft.h.host1.other_edit_$i", "other_$i")
        }
        assertEquals(1, registry.inFlightSendCountForTest())

        // Send on A succeeds -> non-evictable inFlightSend guard MUST still return true despite 512 other edits!
        assertTrue(
            "Editing 512+ other keys MUST NOT evict A's in-flight send guard",
            registry.completeSend(sendTokenA, succeeded = true),
        )
        assertEquals(0, registry.inFlightSendCountForTest())
        onResultA(ActionResponseDto(ok = true))
        roomDetailsCacheDraft = ""
        activeRoomDetailDraft = ""
        drafts.edit(keyA, "")
        registry.markTouched(keyA, drafts.open(keyA))

        // Disk deletion retired latestKnownDrafts[A]; evict A a SECOND time before any fresh room snapshot!
        assertNull(disk[keyA])
        assertNull(registry.latestKnownDraft(keyA))
        for (i in 1..64) drafts.open("draft.h.host1.evict2_$i")
        val editorA3 = drafts.open(keyA)
        assertFalse(registry.isTouched(keyA, editorA3))

        val baseAfterSecondEviction = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { editorA3 },
            touchRegistry = registry,
            cachedFallback = roomDetailsCacheDraft.ifEmpty { activeRoomDetailDraft },
            readPersisted = { key -> disk[key] },
        )
        assertEquals("", baseAfterSecondEviction)
        assertEquals("share", SystemShareIntentPolicy.mergeSharedTextIntoDraft(baseAfterSecondEviction, "share"))

        // Verify typing "fresh" on A BEFORE send completes STILL invalidates A's guard and preserves "fresh"!
        val keyB = "draft.h.host1.roomB"
        disk[keyB] = "oldB"
        val editorB1 = drafts.open(keyB)
        drafts.sending(keyB)
        val sendTokenB = registry.beginSend(keyB, editorB1)
        drafts.edit(keyB, "fresh")
        registry.recordWrite(keyB, drafts.open(keyB), "fresh")
        assertFalse(
            "Typing 'fresh' on same key MUST invalidate in-flight send guard",
            registry.completeSend(sendTokenB, succeeded = true),
        )
        assertEquals("fresh", drafts.open(keyB).value)
    }

    @Test
    fun c_r6_clamps40kDraftOnceAcrossRoomDetailCachesAndMergeBoundaryAfterEviction(): Unit = runBlocking {
        // Exact Codex R5 counterexample [C]:
        // Seed room cache -> setDraft with 40,000 chars -> evict A from editor & registry via 64 x 32k writes ->
        // room-detail cache AND merge base MUST both be strictly <= 32,768 chars (surrogate-safe)!
        val raw40k = "a".repeat(32_767) + "\uD83D\uDE80" + "b".repeat(7_232)
        assertTrue(raw40k.length > 40_000)

        // Single surrogate-safe clamp matches ScopedDrafts (drops dangling high surrogate at 32,767)
        val clamped = SystemShareIntentPolicy.clampComposerDraft(raw40k)
        assertEquals(32_767, clamped.length)
        assertFalse(Character.isHighSurrogate(clamped.last()))

        // Even if an external/unclamped 40k fallback or disk value reaches resolveHydratedShareDraft
        // after 64-key eviction from editor & registry, resolveHydratedShareDraft clamps strictly <= 32,768!
        val registry = DraftEditorTouchRegistry()
        val keyA = "draft.h.host1.roomOversized"
        registry.recordWrite(keyA, raw40k)
        val big = "x".repeat(32_768)
        for (i in 1..64) {
            registry.recordWrite("draft.h.host1.fill_$i", big)
        }
        assertNull(registry.latestKnownDraft(keyA))

        val evictedEditor = mutableStateOf("")
        val baseFromFallback = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { evictedEditor },
            touchRegistry = registry,
            cachedFallback = raw40k, // even unclamped legacy fallback is bounded at merge boundary!
            readPersisted = { null },
        )
        assertEquals(32_767, baseFromFallback.length)

        val baseFromDisk = SystemShareIntentPolicy.resolveHydratedShareDraft(
            draftKey = keyA,
            openCurrentEditor = { evictedEditor },
            touchRegistry = registry,
            cachedFallback = "",
            readPersisted = { raw40k },
        )
        assertEquals(32_767, baseFromDisk.length)
    }

    @Test
    fun h_r6_referenceQueuePrunesDeadEditorKeysSoRefsDoesNotRetain1024Keys() {
        // Exact Codex R5 counterexample [H]:
        // Write 1,024 distinct editors, keeping only the last 64 live, drain persistence and run GC ->
        // refs map MUST prune dead keys via ReferenceQueue and stay bounded to live editors (<= 64)!
        val registry = DraftEditorTouchRegistry()
        val liveEditors = ArrayList<androidx.compose.runtime.MutableState<String>>(64)
        for (i in 0 until 1_024) {
            val key = "draft.h.host1.gc_$i"
            val editor = mutableStateOf("text_$i")
            registry.recordWrite(key, editor, "text_$i")
            registry.onPersisted(key, "text_$i")
            if (i >= 1_024 - 64) {
                liveEditors.add(editor)
            }
        }
        assertEquals(0, registry.retainedEntryCount())

        // Trigger GC until weak refs for the 960 unreachable editors are collected & enqueued
        var prunedSize = registry.refsSizeForTest()
        for (attempt in 0 until 12) {
            if (prunedSize <= 64) break
            System.gc()
            System.runFinalization()
            Thread.sleep(25)
            registry.pruneDeadRefs()
            prunedSize = registry.refsSizeForTest()
        }
        assertTrue(
            "Expected dead refs to be pruned down to <= 64 live editors (not 1,024!), got $prunedSize",
            prunedSize <= 64,
        )
        // Confirm live editors are still tracked accurately after pruning
        assertEquals(64, liveEditors.size)
        assertTrue(registry.isTouched("draft.h.host1.gc_1023", liveEditors.last()))
    }

    @Test
    fun p1_1_r7_unconditionalSendSettlementDuringPlainBackgroundSuspensionRestoresFailedDraftAndLeaksZeroGuards(): Unit = runBlocking {
        // Exact Codex R6 schedule [P1-1]:
        // (a) Block draft IO -> edit A -> send immediately -> suspendForBackground(true) with biometric
        //     lock OFF & same owner (canAccessContent == false!) -> fail -> settle -> resume ->
        //     draft restored on editor, disk, and both room-detail copies with 0 leaked send guards!
        // (b) 3 successive sends completing with ok=true during plain background suspension ->
        //     0 leaked send guards, disk deleted, reopening after 64-room eviction stays ""!
        // (c) Host/scope switch or biometric lock retires send guard with 0 leaks without writing!
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )
        val room = RoomListItemDto(id = "room_a", name = "Room A", tenantId = "ten_1")
        val origin = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                phase = "connected",
                activeHost = host,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "scope_1",
                workspaceGeneration = 1uL,
            ),
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
        )
        assertFalse(origin.core.prefs.biometricLock)
        val suspendedSameOwner = origin.suspendForBackground(true)
        assertFalse("Plain background suspension blocks UI canAccessContent", suspendedSameOwner.canAccessContent("rooms.sendMessage"))
        assertTrue(
            "Plain background suspension with same owner MUST allow non-UI draft settlement",
            LingerAppViewModel.isSameOwnerForDraftSettlement(origin, suspendedSameOwner, "room_a"),
        )

        val disk = ConcurrentHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        val serialExec = Executors.newSingleThreadExecutor()
        val serialDispatcher = serialExec.asCoroutineDispatcher()
        val registry = DraftEditorTouchRegistry()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var roomDetailsCacheDraft = ""
        var activeRoomDetailDraft = ""

        try {
            val drafts = ScopedDrafts(
                scope = scope,
                read = { key -> disk[key] },
                write = { key, text ->
                    if (text.isEmpty()) disk.remove(key) else disk[key] = text
                    registry.onPersisted(key, text)
                },
                io = serialDispatcher,
                debounceMs = 60_000L,
                maxEditors = 64,
            )

            // (a) Block draft IO -> edit A to "unsent" -> send -> suspend -> fail -> drain IO
            val gateEntered = CountDownLatch(1)
            val releaseGate = CountDownLatch(1)
            scope.launch(serialDispatcher) {
                gateEntered.countDown()
                releaseGate.await(5, TimeUnit.SECONDS)
            }
            assertTrue(gateEntered.await(5, TimeUnit.SECONDS))

            drafts.edit(keyA, "unsent")
            val editorAtSend = drafts.open(keyA)
            registry.recordWrite(keyA, editorAtSend, "unsent")
            roomDetailsCacheDraft = "unsent"
            activeRoomDetailDraft = "unsent"

            val onResultFail = drafts.sending(keyA)
            val failToken = registry.beginSend(keyA, editorAtSend)
            roomDetailsCacheDraft = ""
            activeRoomDetailDraft = ""
            assertEquals(1, registry.inFlightSendCountForTest())

            // Return failure while plainly suspended in background
            val settledFail = LingerAppViewModel.settleInFlightSendDraft(
                draftKeyForRoom = keyA,
                roomId = "room_a",
                sendToken = failToken,
                result = ActionResponseDto(ok = false, code = "NETWORK_ERR"),
                origin = origin,
                current = suspendedSameOwner,
                drafts = drafts,
                editorAtSend = editorAtSend,
                onResult = onResultFail,
                draftTouchRegistry = registry,
                updateRoomDetailDraftCopies = { _, txt ->
                    roomDetailsCacheDraft = txt
                    activeRoomDetailDraft = txt
                },
            )
            assertTrue(settledFail)
            releaseGate.countDown()
            withContext(serialDispatcher) { /* drain serial IO */ }

            assertEquals("0 leaked guards after suspended failed send", 0, registry.inFlightSendCountForTest())
            assertEquals("unsent", drafts.open(keyA).value)
            assertEquals("unsent", disk[keyA])
            assertEquals("unsent", roomDetailsCacheDraft)
            assertEquals("unsent", activeRoomDetailDraft)

            // (b) 3 successive sends completing with ok=true during plain background suspension
            repeat(3) { idx ->
                val text = "sent_$idx"
                drafts.edit(keyA, text)
                val ed = drafts.open(keyA)
                registry.recordWrite(keyA, ed, text)
                roomDetailsCacheDraft = text
                activeRoomDetailDraft = text
                drafts.flush()
                withContext(serialDispatcher) { /* ensure disk has "sent_idx" */ }
                assertEquals(text, disk[keyA])

                val onOk = drafts.sending(keyA)
                val tok = registry.beginSend(keyA, ed)
                roomDetailsCacheDraft = ""
                activeRoomDetailDraft = ""

                // Evict & reopen untouched editor before send succeeds during suspension
                for (i in 1..64) drafts.open("draft.h.host1.susp_evict_${idx}_$i")
                val reopened = drafts.open(keyA)
                withContext(serialDispatcher) { /* hydrate stale text */ }
                assertTrue(reopened !== ed)

                val settledOk = LingerAppViewModel.settleInFlightSendDraft(
                    draftKeyForRoom = keyA,
                    roomId = "room_a",
                    sendToken = tok,
                    result = ActionResponseDto(ok = true),
                    origin = origin,
                    current = suspendedSameOwner,
                    drafts = drafts,
                    editorAtSend = ed,
                    onResult = onOk,
                    draftTouchRegistry = registry,
                    updateRoomDetailDraftCopies = { _, txt ->
                        roomDetailsCacheDraft = txt
                        activeRoomDetailDraft = txt
                    },
                )
                assertTrue(settledOk)
                drafts.flush()
                withContext(serialDispatcher) { /* drain disk delete */ }
                assertEquals("0 leaked guards after suspended send #$idx", 0, registry.inFlightSendCountForTest())
                assertNull("Disk MUST be deleted after suspended send #$idx", disk[keyA])
                assertEquals("", roomDetailsCacheDraft)
                assertEquals("", activeRoomDetailDraft)

                // Reopen after another 64-room eviction -> stays empty ""
                for (i in 1..64) drafts.open("draft.h.host1.susp_reopen_${idx}_$i")
                val afterReopen = drafts.open(keyA)
                withContext(serialDispatcher) { /* drain restore */ }
                assertEquals("", afterReopen.value)
            }

            // (c) Scope change / biometric lock / sign-out retires send guard cleanly without writing
            val switchedScope = origin.copy(core = origin.core.copy(workspaceScope = "scope_2"))
            val lockedState = origin.withBiometricWorkspaceLock()
            val expiredState = origin.copy(core = origin.core.copy(phase = "expired"))
            assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, switchedScope, "room_a"))
            assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, lockedState, "room_a"))
            assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, expiredState, "room_a"))

            drafts.edit(keyA, "do_not_restore")
            val edRevoked = drafts.open(keyA)
            val onRevoked = drafts.sending(keyA)
            val tokRevoked = registry.beginSend(keyA, edRevoked)
            var cacheTouched = false
            assertFalse(
                LingerAppViewModel.settleInFlightSendDraft(
                    draftKeyForRoom = keyA,
                    roomId = "room_a",
                    sendToken = tokRevoked,
                    result = ActionResponseDto(ok = false),
                    origin = origin,
                    current = switchedScope,
                    drafts = drafts,
                    editorAtSend = edRevoked,
                    onResult = onRevoked,
                    draftTouchRegistry = registry,
                    updateRoomDetailDraftCopies = { _, _ -> cacheTouched = true },
                ),
            )
            assertEquals("Revoked scope MUST retire send guard with 0 leaks", 0, registry.inFlightSendCountForTest())
            assertFalse("Revoked scope MUST NOT write to new scope caches", cacheTouched)
        } finally {
            serialDispatcher.close()
            serialExec.shutdownNow()
        }
    }

    @Test
    fun p1_2_r7_activeMergeRevisionPinRetriesStaleColdReadAfterConcurrentEditAndEvictionIn3Trials(): Unit = runBlocking {
        // Exact Codex R6 schedule [P1-2] across 3/3 deterministic trials:
        // Persist "old" -> evict A -> hold serial IO -> start share confirmation (queued read returns "old") ->
        // edit A to "fresh" -> open 64 other editors (evicting A again, queueing "fresh" write to serial IO) ->
        // release & drain serial IO BEFORE Main resumes the earlier "old" read (disk holds "fresh",
        // onPersisted retired "fresh", replacement editor is empty unhydrated) -> Main resumes, detects
        // non-evictable merge revision pin changed, retries read on serial IO, gets "fresh", and merges
        // "fresh\n\nshare" (NEVER "old\n\nshare")!
        repeat(3) { trial ->
            val disk = ConcurrentHashMap<String, String>()
            val keyA = "draft.h.host1.trial_$trial.roomA"
            disk[keyA] = "old"

            val serialExec = Executors.newSingleThreadExecutor()
            val serialDispatcher = serialExec.asCoroutineDispatcher()
            val registry = DraftEditorTouchRegistry()
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            val firstReadStarted = CountDownLatch(1)
            val allowFirstReadReturnToMain = CompletableDeferred<Unit>()
            val ioBlocked = CountDownLatch(1)
            val releaseIo = CountDownLatch(1)
            var readCount = 0

            try {
                val drafts = ScopedDrafts(
                    scope = scope,
                    read = { null }, // simulates replacement editor still unhydrated empty when Main resumes
                    write = { key, text ->
                        if (text.isEmpty()) disk.remove(key) else disk[key] = text
                        registry.onPersisted(key, text)
                    },
                    io = serialDispatcher,
                    debounceMs = 60_000L,
                    maxEditors = 64,
                )

                // Hold serial IO
                scope.launch(serialDispatcher) {
                    ioBlocked.countDown()
                    releaseIo.await(5, TimeUnit.SECONDS)
                }
                assertTrue(ioBlocked.await(5, TimeUnit.SECONDS))

                // Start share confirmation: queues read #1 onto serialDispatcher (will read "old"),
                // then holds returning to Main until AFTER "fresh" flush has drained and retired!
                val hydratedDeferred = async(Dispatchers.Default) {
                    SystemShareIntentPolicy.resolveHydratedShareDraft(
                        draftKey = keyA,
                        openCurrentEditor = { drafts.open(keyA) },
                        touchRegistry = registry,
                        cachedFallback = "old",
                        readPersisted = { key ->
                            val attempt = ++readCount
                            val value = withContext(serialDispatcher) {
                                if (attempt == 1) firstReadStarted.countDown()
                                disk[key]
                            }
                            if (attempt == 1) {
                                allowFirstReadReturnToMain.await()
                            }
                            value
                        },
                    )
                }

                // Wait until merge revision pin is active (share confirmation has entered resolveHydratedShareDraft)
                var waitPin = 0
                while (registry.activeMergePinCountForTest() == 0 && waitPin++ < 200) Thread.sleep(5)
                assertEquals(1, registry.activeMergePinCountForTest())

                // Concurrently edit A to "fresh" and evict A with 64 other editors (queueing "fresh" flush)
                drafts.edit(keyA, "fresh")
                registry.recordWrite(keyA, drafts.open(keyA), "fresh")
                for (i in 1..64) {
                    drafts.open("draft.h.host1.trial_${trial}_evict_$i")
                }

                // Unblock serial IO and drain BOTH read #1 ("old") AND queued "fresh" write BEFORE Main resumes!
                releaseIo.countDown()
                assertTrue(firstReadStarted.await(5, TimeUnit.SECONDS))
                withContext(serialDispatcher) { /* drain queued "fresh" write */ }

                // Verify exact R6 precondition: disk holds "fresh", onPersisted retired "fresh", replacement editor empty!
                assertEquals("fresh", disk[keyA])
                assertNull("onPersisted retired 'fresh' from latestKnownDrafts", registry.latestKnownDraft(keyA))
                val replacementEditor = drafts.open(keyA)
                assertEquals("", replacementEditor.value)
                assertFalse(registry.isTouched(keyA, replacementEditor))

                // Now allow read #1 ("old") to resume on Main -> MUST detect revision bump & retry read #2 ("fresh")!
                allowFirstReadReturnToMain.complete(Unit)
                val resolvedBase = hydratedDeferred.await()

                assertEquals("Trial $trial MUST resolve 'fresh', never stale 'old'", "fresh", resolvedBase)
                assertEquals("Trial $trial MUST merge 'fresh\\n\\nshare'", "fresh\n\nshare", SystemShareIntentPolicy.mergeSharedTextIntoDraft(resolvedBase, "share"))
                assertTrue("Expected retry read #2 after revision change", readCount >= 2)
                assertEquals("Merge pin MUST be cleaned up in finally", 0, registry.activeMergePinCountForTest())
            } finally {
                releaseIo.countDown()
                allowFirstReadReturnToMain.complete(Unit)
                serialDispatcher.close()
                serialExec.shutdownNow()
            }
        }
    }

    @Test
    fun p1_3_r7_activeValidInFlightSendGuardProvidesAuthoritativeEmptyBaseAfter512OtherEdits(): Unit = runBlocking {
        // Exact Codex R6 schedule [P1-3]:
        // Persist "sent" -> start send (response held) -> block draft IO & edit 512 other keys ->
        // release & drain IO (guard survives, bounded LRU evicts A's "" entry!) -> confirm "share"
        // for A BEFORE send response arrives -> base MUST be "" (yielding "share", invalidating
        // send guard) -> release send response (ok=true) -> final disk & caches hold "share"!
        val disk = ConcurrentHashMap<String, String>()
        val keyA = "draft.h.host1.roomA"
        disk[keyA] = "sent"
        var roomDetailsCacheDraft = "sent"
        var activeRoomDetailDraft = "sent"

        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )
        val room = RoomListItemDto(id = "room_a", name = "Room A", tenantId = "ten_1")
        val state = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                phase = "connected",
                activeHost = host,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "scope_1",
                workspaceGeneration = 1uL,
            ),
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
        )

        val serialExec = Executors.newSingleThreadExecutor()
        val serialDispatcher = serialExec.asCoroutineDispatcher()
        val registry = DraftEditorTouchRegistry()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        try {
            val drafts = ScopedDrafts(
                scope = scope,
                read = { key -> disk[key] },
                write = { key, text ->
                    if (text.isEmpty()) disk.remove(key) else disk[key] = text
                    registry.onPersisted(key, text)
                },
                io = serialDispatcher,
                debounceMs = 0L,
                maxEditors = 64,
            )

            // Start send on A (disk still holds "sent" until send ack!)
            val editorAtSend = drafts.open(keyA)
            withContext(serialDispatcher) { /* hydrate "sent" */ }
            assertEquals("sent", editorAtSend.value)
            val onSendResult = drafts.sending(keyA)
            val sendToken = registry.beginSend(keyA, editorAtSend)
            roomDetailsCacheDraft = ""
            activeRoomDetailDraft = ""

            // Block draft IO, edit 512 other keys, then release & drain IO
            val ioBlocked = CountDownLatch(1)
            val releaseIo = CountDownLatch(1)
            scope.launch(serialDispatcher) {
                ioBlocked.countDown()
                releaseIo.await(5, TimeUnit.SECONDS)
            }
            assertTrue(ioBlocked.await(5, TimeUnit.SECONDS))

            for (i in 1..512) {
                val otherKey = "draft.h.host1.other_$i"
                drafts.edit(otherKey, "other_$i")
                registry.recordWrite(otherKey, drafts.open(otherKey), "other_$i")
            }
            releaseIo.countDown()
            drafts.flush()
            withContext(serialDispatcher) { /* drain all 512 writes */ }

            // Confirm exact R6 precondition: A's "" entry evicted from bounded LRU, disk still has "sent",
            // but non-evictable inFlightSend guard SURVIVED!
            assertNull(registry.latestKnownDraft(keyA))
            assertEquals("sent", disk[keyA])
            assertTrue(registry.hasAuthoritativePendingSendEmpty(keyA))
            assertEquals(1, registry.inFlightSendCountForTest())

            // Confirm "share" for A BEFORE send response arrives -> authoritative pending-send base MUST be ""!
            val baseDuringSend = SystemShareIntentPolicy.resolveHydratedShareDraft(
                draftKey = keyA,
                openCurrentEditor = { drafts.open(keyA) },
                touchRegistry = registry,
                cachedFallback = roomDetailsCacheDraft.ifEmpty { activeRoomDetailDraft },
                readPersisted = { key -> withContext(serialDispatcher) { disk[key] } },
            )
            assertEquals("", baseDuringSend)
            val merged = SystemShareIntentPolicy.mergeSharedTextIntoDraft(baseDuringSend, "share")
            assertEquals("share", merged)

            // Apply share to room draft (invalidates pending send guard!)
            drafts.edit(keyA, merged)
            registry.recordWrite(keyA, drafts.open(keyA), merged)
            roomDetailsCacheDraft = merged
            activeRoomDetailDraft = merged
            drafts.flush()
            withContext(serialDispatcher) { /* persist "share" */ }
            assertFalse(registry.hasAuthoritativePendingSendEmpty(keyA))

            // Now held send response arrives (ok=true) -> invalidated guard MUST NOT delete "share"!
            assertFalse(
                LingerAppViewModel.settleInFlightSendDraft(
                    draftKeyForRoom = keyA,
                    roomId = "room_a",
                    sendToken = sendToken,
                    result = ActionResponseDto(ok = true),
                    origin = state,
                    current = state,
                    drafts = drafts,
                    editorAtSend = editorAtSend,
                    onResult = onSendResult,
                    draftTouchRegistry = registry,
                    updateRoomDetailDraftCopies = { _, txt ->
                        roomDetailsCacheDraft = txt
                        activeRoomDetailDraft = txt
                    },
                ),
            )
            withContext(serialDispatcher) { /* drain any queued IO */ }

            assertEquals(0, registry.inFlightSendCountForTest())
            assertEquals("share", disk[keyA])
            assertEquals("share", drafts.open(keyA).value)
            assertEquals("share", roomDetailsCacheDraft)
            assertEquals("share", activeRoomDetailDraft)
        } finally {
            serialDispatcher.close()
            serialExec.shutdownNow()
        }
    }

    @Test
    fun p1_1_r8_rawNativeJniSendSuccessDuringPlainBackgroundSuspensionClearsDraftAcrossCoreBridgeAndWorkspaceRequest(): Unit = runBlocking {
        // Exact Codex R7 schedule [P1-1] exercised through REAL compiled CoreBridge + WorkspaceRequest +
        // LingerAppViewModel.executeAsyncDispatch + settleInFlightSendDraft + ScopedDrafts across 3/3 runs:
        // Persist "sent" -> sendMessage -> hold native JNI response -> suspendForBackground(true)
        // (biometrics OFF, same owner) -> return raw JNI {"ok":true} -> UI observe stays blocked by
        // canAccessContent, while raw settlement deletes disk, clears editor & both room-detail copies,
        // and leaks 0 guards -> resume -> evict 64x & reopen -> stays empty "" in 3/3 trials!
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
            account = AccountRefDto(id = "acc_1"),
        )
        val room = RoomListItemDto(id = "room_a", name = "Room A", tenantId = "ten_1")
        val baseOrigin = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                phase = "connected",
                online = true,
                activeHost = host,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "scope_1",
                workspaceGeneration = 1uL,
            ),
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
        )

        repeat(3) { trial ->
            var liveState = baseOrigin
            val disk = ConcurrentHashMap<String, String>()
            val keyA = "draft.h.host1.r8_p1_1_trial_$trial.roomA"
            val serialExec = Executors.newSingleThreadExecutor()
            val serialDispatcher = serialExec.asCoroutineDispatcher()
            val registry = DraftEditorTouchRegistry()
            val parentJob = SupervisorJob()
            val scope = CoroutineScope(parentJob + Dispatchers.Unconfined)
            var roomDetailsCacheDraft = "sent_$trial"
            var activeRoomDetailDraft = "sent_$trial"
            var uiObserveCalled = false

            val jniEntered = CountDownLatch(1)
            val releaseJni = CountDownLatch(1)

            try {
                CoreBridge.attachForTests(
                    state = { liveState },
                    nativeDispatch = { _ ->
                        jniEntered.countDown()
                        releaseJni.await(5, TimeUnit.SECONDS)
                        """{"ok":true}""".encodeToByteArray()
                    },
                )
                val drafts = ScopedDrafts(
                    scope = scope,
                    read = { key -> disk[key] },
                    write = { key, text ->
                        if (text.isEmpty()) disk.remove(key) else disk[key] = text
                        registry.onPersisted(key, text)
                    },
                    io = serialDispatcher,
                    debounceMs = 0L,
                    maxEditors = 64,
                )

                // Seed persisted "sent_trial" on disk
                drafts.edit(keyA, "sent_$trial")
                val editorAtSend = drafts.open(keyA)
                registry.recordWrite(keyA, editorAtSend, "sent_$trial")
                drafts.flush()
                withContext(serialDispatcher) { /* ensure disk persisted */ }
                assertEquals("sent_$trial", disk[keyA])

                // Begin send exactly as LingerAppViewModel.sendMessage does
                val onResult = drafts.sending(keyA)
                val sendToken = registry.beginSend(keyA, editorAtSend)
                roomDetailsCacheDraft = ""
                activeRoomDetailDraft = ""

                val workspaceJobs = scope.captureWorkspaceOnLaunch()
                val sendJob = workspaceJobs.launch(Dispatchers.Default) {
                    LingerAppViewModel.executeAsyncDispatch(
                        type = "rooms.sendMessage",
                        payload = buildJsonObject {
                            put("room_id", "room_a")
                            put("text", "sent_$trial")
                        },
                        origin = baseOrigin,
                        currentState = { liveState },
                        allowed = { it.identityKey() == baseOrigin.identityKey() && it.canWriteRoom("room_a") },
                        mainDispatcher = Dispatchers.Unconfined,
                        observe = { uiObserveCalled = true },
                        settleOnMain = { rawResp, allowed ->
                            LingerAppViewModel.settleInFlightSendDraft(
                                draftKeyForRoom = keyA,
                                roomId = "room_a",
                                sendToken = sendToken,
                                result = rawResp,
                                origin = baseOrigin,
                                current = liveState,
                                drafts = drafts,
                                editorAtSend = editorAtSend,
                                onResult = onResult,
                                draftTouchRegistry = registry,
                                updateRoomDetailDraftCopies = { _, txt ->
                                    roomDetailsCacheDraft = txt
                                    activeRoomDetailDraft = txt
                                },
                                settlementAllowed = allowed,
                            )
                        },
                    )
                }

                // Wait for native JNI dispatch to block, then apply plain suspendForBackground(true)
                assertTrue(jniEntered.await(5, TimeUnit.SECONDS))
                liveState = baseOrigin.suspendForBackground(true)
                assertFalse(liveState.canAccessContent("rooms.sendMessage"))

                // Release raw JNI {"ok":true} while suspended and await completion + serial IO drain
                releaseJni.countDown()
                sendJob.join()
                withContext(serialDispatcher) { /* drain ScopedDrafts disk delete */ }

                assertFalse("UI observe MUST remain blocked during suspension", uiObserveCalled)
                assertEquals("Trial $trial: 0 leaked send guards", 0, registry.inFlightSendCountForTest())
                assertNull("Trial $trial: raw JNI success MUST delete disk draft (never restore!)", disk[keyA])
                assertEquals("", roomDetailsCacheDraft)
                assertEquals("", activeRoomDetailDraft)

                // Resume, evict A with 64 other editors, reopen A -> MUST stay empty ""!
                liveState = baseOrigin.suspendForBackground(false)
                for (i in 1..64) drafts.open("draft.h.host1.r8_evict_${trial}_$i")
                val reopened = drafts.open(keyA)
                withContext(serialDispatcher) { /* drain restore */ }
                assertEquals("Trial $trial: reopened editor after resume + 64-eviction MUST be empty", "", reopened.value)
                assertNull(disk[keyA])
            } finally {
                releaseJni.countDown()
                CoreBridge.resetForTests()
                parentJob.cancel()
                serialDispatcher.close()
                serialExec.shutdownNow()
            }
        }

        // Verify revocation cases through the SAME real CoreBridge + WorkspaceRequest pipeline:
        // (1) Biometric lock, (2) workspace scope change, (3) raw JNI WORKSPACE_CHANGED ->
        // ALL retire sendToken with 0 leaks and perform ZERO writes!
        for (mode in listOf("biometric_lock", "scope_change", "workspace_changed")) {
            var liveState = baseOrigin
            val disk = ConcurrentHashMap<String, String>()
            val keyA = "draft.h.host1.r8_revoke_$mode"
            disk[keyA] = "preserved_disk"
            val registry = DraftEditorTouchRegistry()
            val parentJob = SupervisorJob()
            val scope = CoroutineScope(parentJob + Dispatchers.Unconfined)
            var cacheMutated = false
            val jniEntered = CountDownLatch(1)
            val releaseJni = CountDownLatch(1)
            try {
                CoreBridge.attachForTests(
                    state = { liveState },
                    nativeDispatch = { _ ->
                        jniEntered.countDown()
                        releaseJni.await(5, TimeUnit.SECONDS)
                        if (mode == "workspace_changed") {
                            """{"ok":false,"code":"WORKSPACE_CHANGED"}""".encodeToByteArray()
                        } else {
                            """{"ok":true}""".encodeToByteArray()
                        }
                    },
                )
                val drafts = ScopedDrafts(
                    scope = scope,
                    read = { key -> disk[key] },
                    write = { key, text ->
                        if (text.isEmpty()) disk.remove(key) else disk[key] = text
                        registry.onPersisted(key, text)
                    },
                    io = Dispatchers.Unconfined,
                    debounceMs = 0L,
                    maxEditors = 64,
                )
                val ed = drafts.open(keyA)
                val onRes = drafts.sending(keyA)
                val tok = registry.beginSend(keyA, ed)
                val job = scope.captureWorkspaceOnLaunch().launch(Dispatchers.Default) {
                    LingerAppViewModel.executeAsyncDispatch(
                        type = "rooms.sendMessage",
                        payload = buildJsonObject { put("room_id", "room_a"); put("text", "hi") },
                        origin = baseOrigin,
                        currentState = { liveState },
                        allowed = { it.identityKey() == baseOrigin.identityKey() && it.canWriteRoom("room_a") },
                        mainDispatcher = Dispatchers.Unconfined,
                        settleOnMain = { rawResp, allowed ->
                            LingerAppViewModel.settleInFlightSendDraft(
                                draftKeyForRoom = keyA,
                                roomId = "room_a",
                                sendToken = tok,
                                result = rawResp,
                                origin = baseOrigin,
                                current = liveState,
                                drafts = drafts,
                                editorAtSend = ed,
                                onResult = onRes,
                                draftTouchRegistry = registry,
                                updateRoomDetailDraftCopies = { _, _ -> cacheMutated = true },
                                settlementAllowed = allowed,
                            )
                        },
                    )
                }
                assertTrue(jniEntered.await(5, TimeUnit.SECONDS))
                liveState = when (mode) {
                    "biometric_lock" -> baseOrigin.withBiometricWorkspaceLock()
                    "scope_change" -> baseOrigin.copy(core = baseOrigin.core.copy(workspaceScope = "scope_2"))
                    else -> baseOrigin.suspendForBackground(true)
                }
                releaseJni.countDown()
                job.join()

                assertEquals("$mode MUST retire guard with 0 leaks", 0, registry.inFlightSendCountForTest())
                assertFalse("$mode MUST NOT mutate room-detail caches", cacheMutated)
                assertEquals("$mode MUST NOT touch disk", "preserved_disk", disk[keyA])
            } finally {
                releaseJni.countDown()
                CoreBridge.resetForTests()
                parentJob.cancel()
            }
        }
    }

    @Test
    fun p1_2_r8_unlistedRoomWithValidJoinedRoomAccessViaInspectAccessRestoresFailedDraftWhenRoomListHasOnlyRoomB(): Unit = runBlocking {
        // Exact Codex R7 schedule [P1-2]:
        // Room list contains ONLY room B; user has valid joined RoomAccess for UNLISTED room A
        // obtained via REAL inspectAccess on its current RoomChat route (canWriteRoom(A) == true) ->
        // block draft IO -> edit A -> sendMessage returning TEST_FAILURE in foreground -> drain IO ->
        // guard retires AND A's failed draft is restored on disk, editor, and both room-detail caches!
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val humanActor = ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")
        val identity = CurrentIdentityDto(
            actors = listOf(humanActor),
            account = AccountRefDto(id = "acc_1"),
        )
        val roomB = RoomListItemDto(id = "room_b", name = "Listed B", tenantId = "ten_1")
        val unlistedRoomA = RoomListItemDto(
            id = "room_a",
            name = "Unlisted A",
            tenantId = "ten_1",
            participation = RoomParticipation.JOINED,
        )
        val chatRouteA = AppRoute.RoomChat(roomId = "room_a")
        val baseWithoutAccess = LingerUiState(
            nativeCoreActive = true,
            route = chatRouteA,
            core = CoreScopeDto(
                phase = "connected",
                online = true,
                activeHost = host,
                tenantId = "ten_1",
                identity = identity,
                workspaceVerified = true,
                workspaceScope = "scope_1",
                workspaceGeneration = 1uL,
            ),
            roomsScope = RoomsScopeDto(rooms = listOf(roomB)),
        )
        val inspectDto = RoomInspectDto(
            roomId = "room_a",
            room = unlistedRoomA,
            members = listOf(
                RoomMemberDto(
                    roomId = "room_a",
                    actor = ActorRefDto(id = "act_1", tenantId = "ten_1", kind = "human", displayName = "Alex"),
                ),
            ),
        )
        val accessA = baseWithoutAccess.inspectAccess(chatRouteA, inspectDto)
        assertNotNull("Real inspectAccess MUST authorize joined unlisted room A", accessA)
        val origin = baseWithoutAccess.copy(roomAccess = accessA)
        assertTrue("canWriteRoom(room_a) MUST be true via RoomAccess", origin.canWriteRoom("room_a"))
        assertTrue(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin, "room_a"))
        assertTrue(
            "Plain background suspension MUST also permit unlisted room A settlement",
            LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin.suspendForBackground(true), "room_a"),
        )

        // Negative cases: left room, archived room, wrong tenant, or navigated away from unlisted chat route
        val leftAccess = RoomAccess(origin.identityKey(), chatRouteA, unlistedRoomA.copy(participation = RoomParticipation.LEFT), true)
        val archivedAccess = RoomAccess(origin.identityKey(), chatRouteA, unlistedRoomA.copy(archivedAt = "2026-12-27T00:00:00Z"), true)
        val foreignTenantAccess = RoomAccess(origin.identityKey(), chatRouteA, unlistedRoomA.copy(tenantId = "ten_other"), true)
        assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin.copy(roomAccess = leftAccess), "room_a"))
        assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin.copy(roomAccess = archivedAccess), "room_a"))
        assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin.copy(roomAccess = foreignTenantAccess), "room_a"))
        assertFalse(LingerAppViewModel.isSameOwnerForDraftSettlement(origin, origin.copy(route = AppRoute.Main()), "room_a"))

        val disk = ConcurrentHashMap<String, String>()
        val keyA = "draft.h.host1.unlisted_room_a"
        val serialExec = Executors.newSingleThreadExecutor()
        val serialDispatcher = serialExec.asCoroutineDispatcher()
        val registry = DraftEditorTouchRegistry()
        val parentJob = SupervisorJob()
        val scope = CoroutineScope(parentJob + Dispatchers.Unconfined)
        var roomDetailsCacheDraft = ""
        var activeRoomDetailDraft = ""

        val ioBlocked = CountDownLatch(1)
        val releaseIo = CountDownLatch(1)

        try {
            CoreBridge.attachForTests(
                state = { origin },
                nativeDispatch = { _ -> """{"ok":false,"code":"TEST_FAILURE"}""".encodeToByteArray() },
            )
            val drafts = ScopedDrafts(
                scope = scope,
                read = { key -> disk[key] },
                write = { key, text ->
                    if (text.isEmpty()) disk.remove(key) else disk[key] = text
                    registry.onPersisted(key, text)
                },
                io = serialDispatcher,
                debounceMs = 60_000L,
                maxEditors = 64,
            )

            // Block draft IO -> edit unlisted room A -> immediately sendMessage returning TEST_FAILURE in foreground
            scope.launch(serialDispatcher) {
                ioBlocked.countDown()
                releaseIo.await(5, TimeUnit.SECONDS)
            }
            assertTrue(ioBlocked.await(5, TimeUnit.SECONDS))

            drafts.edit(keyA, "unsent_unlisted_a")
            val edA = drafts.open(keyA)
            registry.recordWrite(keyA, edA, "unsent_unlisted_a")
            roomDetailsCacheDraft = "unsent_unlisted_a"
            activeRoomDetailDraft = "unsent_unlisted_a"

            val onResult = drafts.sending(keyA)
            val sendToken = registry.beginSend(keyA, edA)
            roomDetailsCacheDraft = ""
            activeRoomDetailDraft = ""

            val sendJob = scope.captureWorkspaceOnLaunch().launch(Dispatchers.Default) {
                LingerAppViewModel.executeAsyncDispatch(
                    type = "rooms.sendMessage",
                    payload = buildJsonObject {
                        put("room_id", "room_a")
                        put("text", "unsent_unlisted_a")
                    },
                    origin = origin,
                    currentState = { origin },
                    allowed = { it.identityKey() == origin.identityKey() && it.canWriteRoom("room_a") },
                    mainDispatcher = Dispatchers.Unconfined,
                    settleOnMain = { rawResp, allowed ->
                        LingerAppViewModel.settleInFlightSendDraft(
                            draftKeyForRoom = keyA,
                            roomId = "room_a",
                            sendToken = sendToken,
                            result = rawResp,
                            origin = origin,
                            current = origin,
                            drafts = drafts,
                            editorAtSend = edA,
                            onResult = onResult,
                            draftTouchRegistry = registry,
                            updateRoomDetailDraftCopies = { _, txt ->
                                roomDetailsCacheDraft = txt
                                activeRoomDetailDraft = txt
                            },
                            settlementAllowed = allowed,
                        )
                    },
                )
            }
            sendJob.join()
            releaseIo.countDown()
            withContext(serialDispatcher) { /* drain serial IO */ }

            assertEquals("Guard MUST retire with 0 leaks", 0, registry.inFlightSendCountForTest())
            assertEquals("Unlisted room A failed draft MUST be restored on disk", "unsent_unlisted_a", disk[keyA])
            assertEquals("Unlisted room A failed draft MUST be restored in editor", "unsent_unlisted_a", drafts.open(keyA).value)
            assertEquals("unsent_unlisted_a", roomDetailsCacheDraft)
            assertEquals("unsent_unlisted_a", activeRoomDetailDraft)
        } finally {
            releaseIo.countDown()
            CoreBridge.resetForTests()
            parentJob.cancel()
            serialDispatcher.close()
            serialExec.shutdownNow()
        }
    }

    @Test
    fun p1_3_r8_fourConsecutiveEvictionsDuringShareHydrationMergesFresh4AndExhaustedConflictNeverCommitsStale(): Unit = runBlocking {
        // Exact Codex R7 4-invalidation schedule [P1-3]:
        // Persist "old" -> evict A -> start share confirmation -> across ALL 4 successive merge reads,
        // each time hold serial IO, edit A to "fresh_N" (1..4), evict A with 64 other editors,
        // release & drain IO BEFORE Main resumes (so disk reaches "fresh_4", onPersisted retired
        // "fresh_4", replacement editor is empty unhydrated) -> MUST resolve "fresh_4" and merge
        // "fresh_4\n\nshare" (NEVER stale "fresh_3\n\nshare"!)!
        val disk = ConcurrentHashMap<String, String>()
        val keyA = "draft.h.host1.r8_p1_3.roomA"
        disk[keyA] = "old"

        val serialExec = Executors.newSingleThreadExecutor()
        val serialDispatcher = serialExec.asCoroutineDispatcher()
        val registry = DraftEditorTouchRegistry()
        val parentJob = SupervisorJob()
        val scope = CoroutineScope(parentJob + Dispatchers.Unconfined)
        var readAttempts = 0

        try {
            val drafts = ScopedDrafts(
                scope = scope,
                read = { null }, // simulates unhydrated replacement editor when Main resumes
                write = { key, text ->
                    if (text.isEmpty()) disk.remove(key) else disk[key] = text
                    registry.onPersisted(key, text)
                },
                io = serialDispatcher,
                debounceMs = 60_000L,
                maxEditors = 64,
            )

            val readGates = List(4) { CountDownLatch(1) to CompletableDeferred<Unit>() }
            val hydrationDeferred = async(Dispatchers.Default) {
                SystemShareIntentPolicy.resolveHydratedShareDraftResult(
                    draftKey = keyA,
                    openCurrentEditor = { drafts.open(keyA) },
                    touchRegistry = registry,
                    cachedFallback = "old",
                    readPersisted = { key ->
                        val idx = readAttempts++
                        val value = withContext(serialDispatcher) { disk[key] }
                        if (idx < readGates.size) {
                            readGates[idx].first.countDown()
                            readGates[idx].second.await()
                        }
                        value
                    },
                )
            }

            // Across all 4 merge reads, edit A -> "fresh_N", evict A with 64 other editors, and drain IO!
            for (n in 1..4) {
                assertTrue("Read #$n must enter promptly", readGates[n - 1].first.await(5, TimeUnit.SECONDS))
                drafts.edit(keyA, "fresh_$n")
                registry.recordWrite(keyA, drafts.open(keyA), "fresh_$n")
                for (i in 1..64) {
                    drafts.open("draft.h.host1.r8_4x_${n}_$i")
                }
                withContext(serialDispatcher) { /* drain queued flush & onPersisted retire */ }
                assertEquals("fresh_$n", disk[keyA])
                assertNull("onPersisted must have retired fresh_$n", registry.latestKnownDraft(keyA))
                readGates[n - 1].second.complete(Unit)
            }

            val result = hydrationDeferred.await()
            assertEquals(4, readAttempts)
            assertTrue("Expected Ready with pinned fresh_4, got $result", result is ShareDraftHydrationResult.Ready)
            val resolvedBase = (result as ShareDraftHydrationResult.Ready).baseDraft
            assertEquals("fresh_4", resolvedBase)
            val merged = SystemShareIntentPolicy.mergeSharedTextIntoDraft(resolvedBase, "share")
            assertEquals("fresh_4\n\nshare", merged)
            assertEquals("Active merge pin MUST clean up in finally", 0, registry.activeMergePinCountForTest())

            // Sub-case 2: Retry exhaustion WITHOUT pinned authoritative text (e.g. non-text invalidation
            // via clearPrefix/cancelSend on every retry) -> MUST return StaleConflict and NEVER commit stale!
            val keyConflict = "draft.h.host1.r8_p1_3.conflict"
            disk[keyConflict] = "stale_disk"
            var conflictReads = 0
            val conflictResult = SystemShareIntentPolicy.resolveHydratedShareDraftResult(
                draftKey = keyConflict,
                openCurrentEditor = { mutableStateOf("") },
                touchRegistry = registry,
                cachedFallback = "stale_fallback",
                readPersisted = { key ->
                    conflictReads++
                    val v = disk[key]
                    // Simulate non-text revision bump (clearPrefix) on every retry
                    registry.clearPrefix("draft.h.host1.r8_p1_3.")
                    v
                },
            )
            assertEquals(4, conflictReads)
            assertEquals(
                "Exhausted retries without authoritative pinned text MUST return StaleConflict (never stale_disk!)",
                ShareDraftHydrationResult.StaleConflict,
                conflictResult,
            )
            assertEquals(0, registry.activeMergePinCountForTest())
        } finally {
            parentJob.cancel()
            serialDispatcher.close()
            serialExec.shutdownNow()
        }
    }

    @Test
    fun validateAttachmentUri_rejectsEncodedSlashDoubleEncodingOverlongUtf8AndMalformedEscapesWhileAllowingSafeUris() {
        val traversalVectors = listOf(
            "content://com.example.files/public/..%2f..%2fprivate.db",
            "content://com.example.files/public/..%2Fsecret.txt",
            "content://com.example.files/%252e%252e/private.db",
            "content://com.example.files/%25252e%25252e/private.db",
            "content://com.example.files/%2e%2e%2fprivate.db",
            "content://com.example.files/..%5cprivate.db",
            "content://com.example.files/a%252fb/..%252fsecret",
            "content://com.example.files/%c0%ae%c0%ae%c0%afprivate.db",
            "content://com.example.files/%e0%80%afprivate.db",
            "content://com.example.files/%25c0%25afprivate.db",
            "content://com.example.files/bad%2escape.pdf",
            "content://com.example.files/bad%2gscape.pdf",
            "content://com.example.files/bad%ZZ.pdf",
            "content://com.example.files/bad%2",
            "content://com.example.files/a%00.pdf",
            "content://com.example.files/a%2500.pdf",
            "content://com.example.files/public/./file.txt",
            "content://com.example.files/public/%252e/file.txt",
            "content://com.example.files/documents/doc.pdf?path=..%2fprivate.db",
            "content://com.example.files/documents/doc.pdf?path=../private.db",
            "content://com.example.files/documents/doc.pdf?path=%252e%252e%252fprivate.db",
            "content://com.example.files/documents/doc.pdf?p=foo%26path%3D..%2Fprivate.db",
            "content://com.example.files/documents/doc.pdf#../private.db",
            "content://com.example.files/documents/doc.pdf#..%2fprivate.db",
            "content://com.android.externalstorage.documents/document/primary%3A..%2Fsecret.db",
            "content://com.android.externalstorage.documents/document/primary%3ADownload%2F..%2Fsecret.db",
            "content://com.android.externalstorage.documents/document/primary%3A%252e%252e%252Fsecret.db",
            "content://com.android.providers.downloads.documents/document/raw%3A%2Fstorage%2Femulated%2F0%2F..%2Fsecret.db",
            "content://com.example.files/%2525252525252525252e%2525252525252525252e/private.db",
        )

        for (badUri in traversalVectors) {
            assertNull(
                "Expected fail-closed rejection for traversal URI: $badUri",
                SystemShareIntentPolicy.validateAttachmentUri(rawUri = badUri),
            )
        }

        // Direct hasPathTraversal checks for malformed/truncated escapes and overlong UTF-8.
        assertTrue(SystemShareIntentPolicy.hasPathTraversal("/bad%ZZ.pdf"))
        assertTrue(SystemShareIntentPolicy.hasPathTraversal("/bad%2"))
        assertTrue(SystemShareIntentPolicy.hasPathTraversal("/%c0%afsecret"))
        assertTrue(SystemShareIntentPolicy.hasPathTraversal("/public/%0afile.txt"))

        val validUris = listOf(
            "content://com.android.externalstorage.documents/document/primary%3ADownload%2Freport.pdf" to
                "com.android.externalstorage.documents",
            "content://com.android.providers.downloads.documents/document/raw%3A%2Fstorage%2Femulated%2F0%2FDownload%2Freport.pdf" to
                "com.android.providers.downloads.documents",
            "content://com.example.files/documents/report.pdf?mime=application%2Fpdf" to
                "com.example.files",
            "content://com.example.files/documents/report.pdf#folder%2Fpage" to
                "com.example.files",
            "content://com.example.files/documents/100%25%20Complete.pdf" to
                "com.example.files",
            "content://com.example.files/documents/My%20Report%202026.pdf" to
                "com.example.files",
            "content://com.example.files/documents/v1.2..final.pdf" to
                "com.example.files",
            "content://com.example.files/documents/%E6%B5%8B%E8%AF%95%E6%96%87%E6%A1%A3.pdf" to
                "com.example.files",
            "content://com.example.files/documents/report.pdf?mime=application/pdf&page=1" to
                "com.example.files",
            "content://media/external/file/12345" to
                "media",
        )

        for ((goodUri, expectedAuthority) in validUris) {
            val attachment = SystemShareIntentPolicy.validateAttachmentUri(rawUri = goodUri)
            assertNotNull("Expected valid content URI to pass: $goodUri", attachment)
            assertEquals("Original URI must be preserved verbatim", goodUri, attachment!!.uriString)
            assertEquals(expectedAuthority, attachment.authority)

            val parsed = SystemShareIntentPolicy.parse(
                RawSystemShareInput(
                    action = Intent.ACTION_SEND,
                    mimeType = "application/pdf",
                    streamUris = listOf(RawSharedAttachment(uriString = goodUri, mimeType = "application/pdf")),
                ),
            )
            assertTrue("Expected ACTION_SEND parse to accept $goodUri, got $parsed", parsed is SystemShareParseResult.Accepted)
            val payload = (parsed as SystemShareParseResult.Accepted).payload
            assertEquals(1, payload.attachments.size)
            assertEquals(goodUri, payload.attachments.single().uriString)
            assertEquals(0, payload.rejectedUriCount)
        }
    }
}
