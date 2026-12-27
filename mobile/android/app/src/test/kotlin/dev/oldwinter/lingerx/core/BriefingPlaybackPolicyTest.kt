package dev.oldwinter.lingerx.core

import android.media.AudioAttributes
import android.media.AudioManager
import androidx.core.app.NotificationCompat
import dev.oldwinter.lingerx.ui.screens.handleBriefingScreenNextChapter
import dev.oldwinter.lingerx.ui.screens.handleBriefingScreenPreviousChapter
import dev.oldwinter.lingerx.ui.screens.handleBriefingScreenTogglePlayPause
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BriefingPlaybackPolicyTest {

    @After
    fun tearDown() {
        PushBridgeHost.clearGenerationTrackingForTests()
        BriefingPlaybackBridge.resetForTests()
    }

    @Test
    fun stateMachine_handlesPlayPauseNextPreviousNoisyAndStopTransitions() {
        val initial = BriefingPlaybackSnapshot(
            phase = BriefingPlaybackPhase.PAUSED,
            briefingId = "br_1",
            briefingTitle = "Q4 Confidential Roadmap",
            chapterTitle = "Chapter 1: Finance",
            chapterIndex = 0,
            totalChapters = 3,
            sessionEpoch = 1L,
            sessionToken = "tok_active_1",
        )

        val played = BriefingPlaybackPolicy.reduce(initial, BriefingPlaybackCommand.PLAY)
        assertEquals(BriefingPlaybackPhase.PLAYING, played.next.phase)
        assertEquals(BriefingTransitionEffect.START_OR_RESUME_AUDIO, played.effect)

        // Headphone unplug (`ACTION_AUDIO_BECOMING_NOISY`) pauses immediately!
        val noisyPaused = BriefingPlaybackPolicy.reduce(played.next, BriefingPlaybackCommand.AUDIO_BECOMING_NOISY)
        assertEquals(BriefingPlaybackPhase.PAUSED, noisyPaused.next.phase)
        assertEquals(BriefingTransitionEffect.PAUSE_AUDIO, noisyPaused.effect)

        // Toggle resumes playback cleanly
        val resumed = BriefingPlaybackPolicy.reduce(noisyPaused.next, BriefingPlaybackCommand.TOGGLE_PLAY_PAUSE)
        assertEquals(BriefingPlaybackPhase.PLAYING, resumed.next.phase)
        assertEquals(BriefingTransitionEffect.START_OR_RESUME_AUDIO, resumed.effect)

        // Next advances chapter index
        val nextChapter = BriefingPlaybackPolicy.reduce(resumed.next, BriefingPlaybackCommand.NEXT)
        assertEquals(1, nextChapter.next.chapterIndex)
        assertEquals(BriefingPlaybackPhase.LOADING, nextChapter.next.phase)
        assertEquals(BriefingTransitionEffect.ADVANCE_NEXT_CHAPTER, nextChapter.effect)

        // Stop revokes session token and advances epoch so stale PendingIntents fail closed
        val stopped = BriefingPlaybackPolicy.reduce(nextChapter.next, BriefingPlaybackCommand.STOP)
        assertEquals(BriefingPlaybackPhase.STOPPED, stopped.next.phase)
        assertEquals(BriefingTransitionEffect.STOP_AND_RELEASE, stopped.effect)
        assertEquals(2L, stopped.next.sessionEpoch)
        assertEquals("", stopped.next.sessionToken)
        assertEquals("", stopped.next.briefingTitle)
        assertFalse(stopped.next.isActive)
    }

    @Test
    fun lockScreenPrivacyRedaction_hidesConfidentialBriefingTitlesWhenSensitiveOrBiometricLocked() {
        val confidential = BriefingPlaybackSnapshot(
            phase = BriefingPlaybackPhase.PLAYING,
            briefingId = "br_secret",
            briefingTitle = "Project Helios Acquisition Terms",
            chapterTitle = "Board Approval Valuation $42M",
            chapterIndex = 0,
            totalChapters = 2,
            sessionEpoch = 3L,
            sessionToken = "tok_3",
        )

        // lockScreenHideSensitive = true -> VISIBILITY_PRIVATE + strictly generic publicVersion
        val hiddenPref = BriefingPlaybackPolicy.buildNotificationPresentation(
            snapshot = confidential,
            lockScreenHideSensitive = true,
            biometricLocked = false,
        )
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, hiddenPref.visibility)
        assertTrue(hiddenPref.redactedForLockScreen)
        assertEquals(BriefingPlaybackPolicy.DEFAULT_PUBLIC_TITLE, hiddenPref.publicTitle)
        assertFalse(hiddenPref.publicTitle.contains("Helios"))
        assertFalse(hiddenPref.publicBody.contains("Valuation"))
        assertFalse(hiddenPref.publicBody.contains("42M"))

        // biometricLocked = true overrides lockScreenHideSensitive = false
        val lockedOverride = BriefingPlaybackPolicy.buildNotificationPresentation(
            snapshot = confidential,
            lockScreenHideSensitive = false,
            biometricLocked = true,
        )
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, lockedOverride.visibility)
        assertTrue(lockedOverride.redactedForLockScreen)
        assertEquals(BriefingPlaybackPolicy.DEFAULT_PUBLIC_TITLE, lockedOverride.publicTitle)

        // Unlocked with hideSensitive disabled -> VISIBILITY_PUBLIC
        val publicUnlocked = BriefingPlaybackPolicy.buildNotificationPresentation(
            snapshot = confidential,
            lockScreenHideSensitive = false,
            biometricLocked = false,
            biometricLockEnabled = false,
        )
        assertEquals(NotificationCompat.VISIBILITY_PUBLIC, publicUnlocked.visibility)
        assertFalse(publicUnlocked.redactedForLockScreen)
        assertEquals("Project Helios Acquisition Terms", publicUnlocked.privateTitle)
        assertEquals("Board Approval Valuation $42M", publicUnlocked.privateBody)
    }

    @Test
    fun validateControlIntent_rejectsStaleEpochForeignPackageInvalidTokenAndSignedOut() {
        val pkg = "dev.oldwinter.lingerx.mobile"
        val token = BriefingPlaybackPolicy.generateSessionToken()
        assertNotEquals("", token)

        // Exact valid control intent passes
        assertTrue(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_PAUSE,
                incomingPackage = pkg,
                expectedPackage = pkg,
                incomingEpoch = 5L,
                activeEpoch = 5L,
                incomingToken = token,
                activeToken = token,
                isSignedIn = true,
                incomingAuthGeneration = "gen_A",
                activeAuthGeneration = "gen_A",
            ),
        )

        // Stale epoch rejected
        assertFalse(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_PAUSE,
                incomingPackage = pkg,
                expectedPackage = pkg,
                incomingEpoch = 4L,
                activeEpoch = 5L,
                incomingToken = token,
                activeToken = token,
                isSignedIn = true,
            ),
        )

        // Wrong token rejected
        assertFalse(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_NEXT,
                incomingPackage = pkg,
                expectedPackage = pkg,
                incomingEpoch = 5L,
                activeEpoch = 5L,
                incomingToken = "forged_token",
                activeToken = token,
                isSignedIn = true,
            ),
        )

        // Foreign package rejected
        assertFalse(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_STOP,
                incomingPackage = "com.attacker.app",
                expectedPackage = pkg,
                incomingEpoch = 5L,
                activeEpoch = 5L,
                incomingToken = token,
                activeToken = token,
                isSignedIn = true,
            ),
        )

        // Signed out rejected
        assertFalse(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_PLAY,
                incomingPackage = pkg,
                expectedPackage = pkg,
                incomingEpoch = 5L,
                activeEpoch = 5L,
                incomingToken = token,
                activeToken = token,
                isSignedIn = false,
            ),
        )

        // Rotated authGeneration rejected
        assertFalse(
            BriefingPlaybackPolicy.validateControlIntent(
                action = BriefingPlaybackPolicy.ACTION_PLAY,
                incomingPackage = pkg,
                expectedPackage = pkg,
                incomingEpoch = 5L,
                activeEpoch = 5L,
                incomingToken = token,
                activeToken = token,
                isSignedIn = true,
                incomingAuthGeneration = "gen_old",
                activeAuthGeneration = "gen_new",
            ),
        )
    }

    @Test
    fun pendingCleanupGate_blocksBriefingNotificationUntilCleanupResolves() {
        val active = BriefingPlaybackSnapshot(
            phase = BriefingPlaybackPhase.PLAYING,
            briefingId = "br_1",
            briefingTitle = "Morning Briefing",
            sessionEpoch = 1L,
            sessionToken = "tok_1",
        )
        assertFalse(
            BriefingPlaybackPolicy.canPostPlaybackNotification(
                isPendingCleanup = true,
                isSignedIn = true,
                restricted = false,
                workspaceBlocked = false,
                snapshot = active,
            ),
        )
        assertTrue(
            BriefingPlaybackPolicy.canPostPlaybackNotification(
                isPendingCleanup = false,
                isSignedIn = true,
                restricted = false,
                workspaceBlocked = false,
                snapshot = active,
            ),
        )

        // Verify PushBridgeHost's actual fail-closed pending-cleanup barrier blocks posting when cancelAll fails.
        var failCancelAll = true
        var publishAttempts = 0
        val fakeBackend = object : NotificationCleanupPrefsBackend {
            private var clean = false
            private var marker = true
            override fun readShadeClean(): Boolean = clean && !marker
            override fun readPending(): Boolean = !readShadeClean()
            override fun writePendingSync(pending: Boolean): Boolean {
                clean = !pending
                return true
            }
            override fun markShadeDirtySync(): Boolean {
                clean = false
                marker = true
                return true
            }
            override fun markShadeCleanSync(): Boolean {
                clean = true
                marker = false
                return true
            }
            override fun createMarkerFile(): Boolean {
                marker = true
                return true
            }
            override fun deleteMarkerFile(): Boolean {
                marker = false
                return true
            }
            override fun hasMarkerFile(): Boolean = marker
        }
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = fakeBackend,
            onCancelAll = {
                if (failCancelAll) throw IllegalStateException("transient OS failure")
            },
        )
        PushBridgeHost.tightenPrivacyAndCancelAll(context = null, clearAuth = false)
        assertTrue(PushBridgeHost.isPendingCleanup(context = null))

        val blocked = PushBridgeHost.commitBriefingPlaybackNotification(
            context = null,
            notificationId = BriefingPlaybackPolicy.NOTIFICATION_ID,
        ) {
            publishAttempts += 1
            true
        }
        assertFalse(blocked)
        assertEquals(0, publishAttempts)

        // Once cleanup resolves, posting succeeds cleanly.
        failCancelAll = false
        val allowed = PushBridgeHost.commitBriefingPlaybackNotification(
            context = null,
            notificationId = BriefingPlaybackPolicy.NOTIFICATION_ID,
        ) {
            publishAttempts += 1
            true
        }
        assertTrue(allowed)
        assertEquals(1, publishAttempts)
    }

    @Test
    fun shouldApplyActivePlaybackParams_blocksPausedLoadingStoppedAndDeniedFocus() {
        // P1-4: Never call MediaPlayer.setPlaybackParams(nonZeroSpeed) while paused or focus-denied.
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.PAUSED, true, 1.5f))
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.LOADING, true, 1.25f))
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.STOPPED, true, 1.0f))
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.PLAYING, false, 1.0f))
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.PLAYING, true, 0f))
        assertFalse(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.PLAYING, true, Float.NaN))
        assertTrue(BriefingPlaybackPolicy.shouldApplyActivePlaybackParams(BriefingPlaybackPhase.PLAYING, true, 1.5f))
    }

    @Test
    fun trackSyncCoordinator_handlesOffScreenAdvanceLoadFailureStopAndSingleConsumeToken() {
        val coordinator = BriefingTrackSyncCoordinator()

        // 1. Passive load (autoPlayRequested = false, serviceActive = false) consumes token without launching service
        val passive = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 0,
                audioPath = "/tmp/ch0.wav",
                audioReloadToken = 1L,
                autoPlayRequested = false,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = false,
                serviceAudioPath = null,
            ),
        )
        assertEquals(BriefingTrackSyncCommand.NO_OP, passive.command)
        assertEquals(1L, coordinator.lastConsumedReloadToken)

        // 2. Explicit play load (token=2, autoPlayRequested=true) dispatches track once
        val start = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 0,
                audioPath = "/tmp/ch0.wav",
                audioReloadToken = 2L,
                autoPlayRequested = true,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = false,
                serviceAudioPath = null,
            ),
        )
        assertEquals(BriefingTrackSyncCommand.START_OR_UPDATE_TRACK, start.command)
        assertFalse(start.restartIfSame)

        // 3. P1-6: Re-entering BriefingScreen with same already-consumed token emits NO_OP (never restarts/seeks to 0)
        val reenterWhilePaused = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 0,
                audioPath = "/tmp/ch0.wav",
                audioReloadToken = 2L,
                autoPlayRequested = false,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = true,
                serviceAudioPath = "/tmp/ch0.wav",
            ),
        )
        assertEquals(BriefingTrackSyncCommand.NO_OP, reenterWhilePaused.command)

        // 4. P1-5: Off-screen chapter auto-advance (token=3, new path) dispatches new chapter track
        val nextChapter = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 1,
                audioPath = "/tmp/ch1.wav",
                audioReloadToken = 3L,
                autoPlayRequested = true,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = true,
                serviceAudioPath = "/tmp/ch0.wav",
            ),
        )
        assertEquals(BriefingTrackSyncCommand.START_OR_UPDATE_TRACK, nextChapter.command)
        assertFalse(nextChapter.restartIfSame)

        // 5. P1-5: Advancing to a chapter whose audio load fails / returns blank path immediately emits STOP_SERVICE
        val failedChapter = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 2,
                audioPath = null,
                audioReloadToken = 3L,
                autoPlayRequested = false,
                audioLoading = false,
                audioError = "Chapter synthesis failed",
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = true,
                serviceAudioPath = "/tmp/ch1.wav",
            ),
        )
        assertEquals(BriefingTrackSyncCommand.STOP_SERVICE, failedChapter.command)

        // 6. P1-6: After stop, stale already-consumed token does NOT restart service on re-entry
        coordinator.onServiceStopped()
        val afterStopReenter = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 1,
                audioPath = "/tmp/ch1.wav",
                audioReloadToken = 3L,
                autoPlayRequested = false,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = false,
                serviceAudioPath = null,
            ),
        )
        assertEquals(BriefingTrackSyncCommand.NO_OP, afterStopReenter.command)
    }

    @Test
    fun companionController_clearsAutoPlayOnPauseStopAndClearsAudioPathOnFailure() {
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(dispatcher)
        var nativeActive = false
        val controller = CompanionSurfacesController(
            scope = testScope,
            isNativeCoreActive = { nativeActive },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
                    ActionResponseDto(ok = false, code = "AUDIO_FAILED", message = "Audio failed")
            },
            ioDispatcher = dispatcher,
            mainDispatcher = dispatcher,
        )

        // Seed preview briefing then verify pause/stop clears autoPlayRequested
        controller.loadBriefingLatest()
        controller.setBriefingPlaying(false)
        assertFalse(controller.briefing.value.isPlaying)
        assertFalse(controller.briefing.value.autoPlayRequested)

        controller.stopBriefingPlayback()
        assertFalse(controller.briefing.value.isPlaying)
        assertFalse(controller.briefing.value.autoPlayRequested)

        // Failed chapter audio load clears audioPath to null so stale previous audio stops immediately
        nativeActive = true
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        assertNull(controller.briefing.value.audioPath)
        assertFalse(controller.briefing.value.isPlaying)
        assertFalse(controller.briefing.value.autoPlayRequested)
    }

    @Test
    fun playbackBridgeInvalidateSession_resetsRuntimeToUnifiedStoppedState() {
        // P2-7: Unified terminal stop resets runtime cleanly so UI never desyncs after failed notification update.
        val (epochBefore, tokenBefore) = BriefingPlaybackBridge.ensureSessionToken()
        BriefingPlaybackBridge.updateRuntime {
            BriefingPlaybackRuntimeState(
                snapshot = BriefingPlaybackSnapshot(
                    phase = BriefingPlaybackPhase.PLAYING,
                    briefingId = "b_1",
                    briefingTitle = "Secret Briefing",
                    chapterTitle = "Ch 1",
                    sessionEpoch = epochBefore,
                    sessionToken = tokenBefore,
                ),
                audioPath = "/tmp/ch1.wav",
                prepared = true,
                positionMs = 45_000,
                durationMs = 120_000,
            )
        }
        assertTrue(BriefingPlaybackBridge.runtime.value.snapshot.isActive)

        BriefingPlaybackBridge.invalidateSession()
        val stopped = BriefingPlaybackBridge.runtime.value
        assertEquals(BriefingPlaybackPhase.STOPPED, stopped.snapshot.phase)
        assertFalse(stopped.snapshot.isActive)
        assertFalse(stopped.prepared)
        assertNull(stopped.audioPath)
        assertEquals(0, stopped.positionMs)
        assertEquals("", stopped.snapshot.sessionToken)
        assertTrue(stopped.snapshot.sessionEpoch > epochBefore)
    }

    @Test
    fun forcePrivate_enforcesRedactedPrivateNotificationEvenWhenHideSensitiveDisabled() {
        // P2-8: Inactive-host unpair cleanup forces VISIBILITY_PRIVATE + generic publicVersion even if
        // lockScreenHideSensitive=false and biometricLocked=false.
        val confidential = BriefingPlaybackSnapshot(
            phase = BriefingPlaybackPhase.PLAYING,
            briefingId = "br_secret",
            briefingTitle = "Confidential Merger Brief",
            chapterTitle = "Executive Term Sheet",
            sessionEpoch = 2L,
            sessionToken = "tok_2",
        )
        val forced = BriefingPlaybackPolicy.buildNotificationPresentation(
            snapshot = confidential,
            lockScreenHideSensitive = false,
            biometricLocked = false,
            biometricLockEnabled = false,
            forcePrivate = true,
        )
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, forced.visibility)
        assertTrue(forced.redactedForLockScreen)
        assertEquals(BriefingPlaybackPolicy.DEFAULT_PUBLIC_TITLE, forced.publicTitle)
        assertFalse(forced.publicTitle.contains("Merger"))
        assertFalse(forced.publicBody.contains("Term Sheet"))
    }

    @Test
    fun d3_atomicChapterSwitchAndPrefetch_neverEmitsStopServiceDuringValidLoadAndSupportsBackgroundCore() = runBlocking {
        // 1. Background playback keeps core unsuspended while active, and suspends immediately on pause/stop.
        assertFalse(
            AppSuspendPolicy.shouldSuspendCore(
                appInBackground = true,
                hasActiveVoiceCall = false,
                hasActiveBriefingPlayback = true,
            ),
        )
        assertTrue(
            AppSuspendPolicy.shouldSuspendCore(
                appInBackground = true,
                hasActiveVoiceCall = false,
                hasActiveBriefingPlayback = false,
            ),
        )

        // 2. Atomic chapter switch: verify ZERO intermediate (audioPath=null, audioLoading=false) emissions
        //    and ZERO spurious STOP_SERVICE decisions while chapter 2 loads asynchronously, PLUS prefetch hit!
        val manifest = BriefingManifestDto(
            id = "brief_atomic_1",
            title = "Morning Commute",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Intro"),
                BriefingChapterDto(index = 1, title = "Markets"),
                BriefingChapterDto(index = 2, title = "Wrap-up"),
            ),
        )
        val audioRequests = mutableListOf<Int>()
        val ch2Gate = CompletableDeferred<Unit>()
        val dispatcher = Dispatchers.Unconfined
        val scope = CoroutineScope(dispatcher)
        val controller = CompanionSurfacesController(
            scope = scope,
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(
                                session = BriefingSessionDto(manifest = manifest),
                            ),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        audioRequests.add(idx)
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(
                                    path = "/cache/briefing/ch_$idx.wav",
                                    mime = "audio/wav",
                                ),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = dispatcher,
            mainDispatcher = dispatcher,
        )

        controller.loadBriefingLatest()
        val coordinator = BriefingTrackSyncCoordinator()
        val observedCommands = mutableListOf<BriefingTrackSyncCommand>()
        val observedGlitch = mutableListOf<BriefingUiState>()
        var simulatedServiceActive = false
        var simulatedServicePath: String? = null
        val collectorJob = scope.launch {
            controller.briefing.collect { b ->
                if (b.manifest != null && b.audioPath == null && !b.audioLoading && b.audioError == null && b.autoPlayRequested) {
                    observedGlitch.add(b)
                }
                val decision = coordinator.plan(
                    BriefingTrackSyncInput(
                        manifestId = b.manifest?.id,
                        chapterIndex = b.chapterIndex,
                        audioPath = b.audioPath,
                        audioReloadToken = b.audioReloadToken,
                        autoPlayRequested = b.autoPlayRequested,
                        audioLoading = b.audioLoading,
                        audioError = b.audioError,
                        playbackRate = b.playbackRate,
                        bargeInSubmitting = b.bargeInSubmitting,
                        serviceActive = simulatedServiceActive,
                        serviceAudioPath = simulatedServicePath,
                        controllerEpoch = b.controllerEpoch,
                    ),
                )
                observedCommands.add(decision.command)
                when (decision.command) {
                    BriefingTrackSyncCommand.START_OR_UPDATE_TRACK -> {
                        simulatedServiceActive = true
                        simulatedServicePath = b.audioPath
                    }
                    BriefingTrackSyncCommand.STOP_SERVICE -> {
                        simulatedServiceActive = false
                        simulatedServicePath = null
                    }
                    else -> Unit
                }
            }
        }

        // Load chapter 0 -> succeeds and opportunistically prefetches chapter 1!
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        assertEquals("/cache/briefing/ch_0.wav", controller.briefing.value.audioPath)
        assertTrue(simulatedServiceActive)
        assertTrue("Expected chapter 1 opportunistic prefetch", 1 in audioRequests)
        val requestsAfterCh0 = audioRequests.size

        // Advance to chapter 1 -> hits prefetched cache immediately (0 extra ch1 requests, 0 STOP_SERVICE)!
        controller.selectBriefingChapter(1, autoPlay = true)
        assertEquals("/cache/briefing/ch_1.wav", controller.briefing.value.audioPath)
        assertEquals(1, audioRequests.count { it == 1 })
        assertTrue("Expected chapter 2 opportunistic prefetch", 2 in audioRequests)
        assertTrue(requestsAfterCh0 <= audioRequests.size)
        assertFalse("Valid chapter switch MUST NEVER emit STOP_SERVICE", BriefingTrackSyncCommand.STOP_SERVICE in observedCommands)
        assertTrue("Must observe zero (audioPath=null, audioLoading=false) glitch frames", observedGlitch.isEmpty())

        // Reset wipes prefetch cache and advances controllerEpoch.
        controller.reset()
        assertTrue(controller.briefing.value.controllerEpoch > 0L)
        simulatedServiceActive = false
        simulatedServicePath = null
        observedCommands.clear()

        // Also test uncached chapter jump (0 -> 2) with forceRefresh=false after reload:
        // verify selectBriefingChapter(2) transitions atomically with audioLoading=true and zero STOP_SERVICE!
        controller.loadBriefingLatest()
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        assertTrue(simulatedServiceActive)
        observedCommands.clear()
        controller.selectBriefingChapter(2, autoPlay = true)
        assertEquals("/cache/briefing/ch_2.wav", controller.briefing.value.audioPath)
        assertFalse("Uncached chapter jump MUST NEVER emit STOP_SERVICE", BriefingTrackSyncCommand.STOP_SERVICE in observedCommands)
        assertTrue("Uncached jump must observe zero (audioPath=null, audioLoading=false) frames", observedGlitch.isEmpty())
        collectorJob.cancel()
        ch2Gate.cancel()
    }

    @Test
    fun d5_audioFocusGrant_isStrictlyFailClosedOnNullManagerNullGuardOrException() {
        assertFalse(SpeechAudioFocusGuard.evaluateFocusRequest(audioManager = null) { AudioManager.AUDIOFOCUS_REQUEST_GRANTED })
        assertFalse(BriefingPlaybackPolicy.resolveAudioFocusGrant(hasGuard = false, requestResult = Result.success(true)))
        assertFalse(
            BriefingPlaybackPolicy.resolveAudioFocusGrant(
                hasGuard = true,
                requestResult = Result.failure(SecurityException("Audio focus rejected")),
            ),
        )
        assertFalse(BriefingPlaybackPolicy.resolveAudioFocusGrant(hasGuard = true, requestResult = Result.success(false)))
        assertTrue(BriefingPlaybackPolicy.resolveAudioFocusGrant(hasGuard = true, requestResult = Result.success(true)))
    }

    @Test
    fun d6_controllerResetResetsTrackSyncWatermarkSoNextToken1StartsPlayback() {
        val coordinator = BriefingTrackSyncCoordinator()

        // Consume token=2 in controllerEpoch=0 (e.g., workspace generation 7).
        val first = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 0,
                audioPath = "/tmp/ch0.wav",
                audioReloadToken = 2L,
                autoPlayRequested = true,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = false,
                serviceAudioPath = null,
                controllerEpoch = 0L,
            ),
        )
        assertEquals(BriefingTrackSyncCommand.START_OR_UPDATE_TRACK, first.command)
        assertEquals(2L, coordinator.lastConsumedReloadToken)

        // Same-partition workspace generation change (7 -> 8) calls companion.reset(), bumping controllerEpoch=1
        // and resetting audioReloadToken back to 1 (<= prior watermark 2). Coordinator MUST start track!
        val afterReset = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = "m1",
                chapterIndex = 0,
                audioPath = "/tmp/ch0.wav",
                audioReloadToken = 1L,
                autoPlayRequested = true,
                audioLoading = false,
                audioError = null,
                playbackRate = 1.0f,
                bargeInSubmitting = false,
                serviceActive = false,
                serviceAudioPath = null,
                controllerEpoch = 1L,
            ),
        )
        assertEquals(BriefingTrackSyncCommand.START_OR_UPDATE_TRACK, afterReset.command)
        assertEquals(1L, coordinator.lastConsumedReloadToken)
    }

    @Test
    fun d3_r4_combinedBriefingSuspensionPausesMidLoadImmediatelyAndNextNeverSuspendsBeforeFetch(): Unit = runBlocking {
        // Schedule (a): PAUSED during an uncached chapter load (clearing autoPlayRequested=false) ->
        // shouldKeepCoreActiveForBriefing MUST immediately flip to false so background core suspends!
        val manifest = BriefingManifestDto(
            id = "brief_suspend_1",
            title = "Evening Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 1"),
                BriefingChapterDto(index = 1, title = "Ch 2"),
            ),
        )
        val ch1FetchStarted = CompletableDeferred<Unit>()
        val ch1FetchRelease = CompletableDeferred<Unit>()
        val scope = CoroutineScope(Dispatchers.Unconfined)
        val controller = CompanionSurfacesController(
            scope = scope,
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1) {
                            ch1FetchStarted.complete(Unit)
                            runBlocking { ch1FetchRelease.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/ch_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        controller.loadBriefingLatest()
        // Wait for briefing.latest on Dispatchers.Default
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) {
            Thread.sleep(10)
        }
        assertEquals("brief_suspend_1", controller.briefing.value.manifest?.id)

        // Schedule (b): Resumed NEXT while PLAYING (even if controller.autoPlayRequested was previously false after pause+resume):
        // shouldAutoPlayOnChapterNavigation MUST return true, and invoking nextBriefingChapter BEFORE transitioning runtime
        // to LOADING sets (audioLoading=true, autoPlayRequested=true) atomically so core NEVER suspends prematurely!
        controller.setBriefingPlaying(false) // clears autoPlayRequested=false
        val autoPlayForNext = BriefingPlaybackPolicy.shouldAutoPlayOnChapterNavigation(
            runtimePhase = BriefingPlaybackPhase.PLAYING,
            controllerPlaying = false,
            controllerAutoPlayRequested = controller.briefing.value.autoPlayRequested,
        )
        assertTrue(autoPlayForNext)
        assertTrue(controller.nextBriefingChapter(autoPlay = autoPlayForNext))
        ch1FetchStarted.await()

        val duringNextFetch = controller.briefing.value
        assertTrue(duringNextFetch.audioLoading)
        assertTrue(duringNextFetch.autoPlayRequested)
        val keepActiveDuringNext = BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
            runtimePhase = BriefingPlaybackPhase.LOADING,
            audioLoading = duringNextFetch.audioLoading,
            autoPlayRequested = duringNextFetch.autoPlayRequested,
        )
        assertTrue("Resumed NEXT entering LOADING MUST keep core active during fetch", keepActiveDuringNext)
        assertFalse(
            AppSuspendPolicy.shouldSuspendCore(
                appInBackground = true,
                hasActiveVoiceCall = false,
                hasActiveBriefingPlayback = keepActiveDuringNext,
            ),
        )

        // Now user taps PAUSE while uncached chapter 1 load is STILL in flight:
        // clearing autoPlayRequested=false alongside runtime PAUSED MUST immediately flip shouldKeepCoreActiveForBriefing=false!
        controller.setBriefingPlaying(false)
        val afterMidLoadPause = controller.briefing.value
        assertTrue(afterMidLoadPause.audioLoading)
        assertFalse(afterMidLoadPause.autoPlayRequested)
        val keepActiveAfterPause = BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
            runtimePhase = BriefingPlaybackPhase.PAUSED,
            audioLoading = afterMidLoadPause.audioLoading,
            autoPlayRequested = afterMidLoadPause.autoPlayRequested,
        )
        assertFalse("PAUSED during uncached load MUST allow background core suspension", keepActiveAfterPause)
        assertTrue(
            AppSuspendPolicy.shouldSuspendCore(
                appInBackground = true,
                hasActiveVoiceCall = false,
                hasActiveBriefingPlayback = keepActiveAfterPause,
            ),
        )

        ch1FetchRelease.complete(Unit)
    }

    @Test
    fun p1_2_r5_sameManifestRefreshPreservesAutoPlayAndInFlightLoadWhileDifferentManifestInvalidates(): Unit = runBlocking {
        val manifest1 = BriefingManifestDto(
            id = "brief_m1",
            title = "Morning Brief",
            createdAt = "2026-12-27T08:00:00Z",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
            ),
        )
        val manifest2 = BriefingManifestDto(
            id = "brief_m2",
            title = "Evening Brief",
            createdAt = "2026-12-27T18:00:00Z",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "New Ch 0"),
            ),
        )

        var latestCallCount = 0
        var latestManifestToReturn = manifest1
        val refresh2Started = CompletableDeferred<Unit>()
        val releaseRefresh2 = CompletableDeferred<Unit>()
        val ch1AudioStarted = CompletableDeferred<Unit>()
        val releaseCh1Audio = CompletableDeferred<Unit>()
        val m1AudioAfterM2Started = CompletableDeferred<Unit>()
        val releaseM1AudioAfterM2 = CompletableDeferred<Unit>()
        var blockNextCh1 = true

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> {
                        val call = ++latestCallCount
                        if (call == 2) {
                            refresh2Started.complete(Unit)
                            runBlocking { releaseRefresh2.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingLatestResponseDto(session = BriefingSessionDto(manifest = latestManifestToReturn)),
                            ),
                        )
                    }
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1 && blockNextCh1) {
                            ch1AudioStarted.complete(Unit)
                            runBlocking { releaseCh1Audio.await() }
                        } else if (idx == 1 && !blockNextCh1) {
                            m1AudioAfterM2Started.complete(Unit)
                            runBlocking { releaseM1AudioAfterM2.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/ch_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. Initial load of M1 & playing ch0
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        assertEquals("brief_m1", controller.briefing.value.manifest?.id)
        controller.setBriefingPlaying(true)

        // 2. Start refreshBriefing() (hold latest RPC #2), then trigger NEXT (hold uncached ch1 fetch)
        controller.loadBriefingLatest()
        refresh2Started.await()

        assertTrue(controller.nextBriefingChapter(autoPlay = true))
        ch1AudioStarted.await()

        // Track every combined suspension decision across the held same-manifest latest arrival!
        val keepCoreHistory = mutableListOf<Boolean>()
        val obsScope = CoroutineScope(Dispatchers.Unconfined)
        val obsJob = obsScope.launch {
            controller.briefing.collect { b ->
                keepCoreHistory += BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
                    runtimePhase = BriefingPlaybackPhase.LOADING,
                    audioLoading = b.audioLoading,
                    autoPlayRequested = b.autoPlayRequested,
                )
            }
        }

        // 3. Release SAME-manifest latest RPC -> MUST preserve autoPlayRequested=true, audioLoading=true, chapterIndex=1!
        releaseRefresh2.complete(Unit)
        attempts = 0
        while (controller.briefing.value.loading && attempts++ < 100) Thread.sleep(10)

        val afterSameRefresh = controller.briefing.value
        assertEquals(1, afterSameRefresh.chapterIndex)
        assertTrue("Same-manifest refresh MUST preserve audioLoading=true", afterSameRefresh.audioLoading)
        assertTrue("Same-manifest refresh MUST preserve autoPlayRequested=true", afterSameRefresh.autoPlayRequested)
        assertTrue(
            "shouldKeepCoreActiveForBriefing MUST NEVER flip false during same-manifest refresh",
            keepCoreHistory.all { it },
        )

        // 4. Release ch1 audio -> arrives cleanly with autoPlayRequested still true!
        releaseCh1Audio.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioLoading && attempts++ < 100) Thread.sleep(10)
        val afterCh1Arrived = controller.briefing.value
        assertEquals("/cache/ch_1.wav", afterCh1Arrived.audioPath)
        assertTrue(afterCh1Arrived.autoPlayRequested)
        // Even while player prepares (runtimePhase == LOADING, audioLoading == false, autoPlayRequested == true),
        // core stays active until PLAYING/PAUSED!
        assertTrue(
            BriefingPlaybackPolicy.shouldKeepCoreActiveForBriefing(
                runtimePhase = BriefingPlaybackPhase.LOADING,
                audioLoading = false,
                autoPlayRequested = afterCh1Arrived.autoPlayRequested,
            ),
        )
        obsJob.cancel()

        // 5. Different manifest M2 arrives while M1 ch1 audio is in flight -> invalidates old request and resets!
        blockNextCh1 = false
        controller.loadBriefingChapterAudio(chapterIndex = 1, autoPlay = true, forceRefresh = true)
        m1AudioAfterM2Started.await()

        latestManifestToReturn = manifest2
        controller.loadBriefingLatest()
        attempts = 0
        while (controller.briefing.value.manifest?.id != "brief_m2" && attempts++ < 100) Thread.sleep(10)

        val afterDifferentManifest = controller.briefing.value
        assertEquals("brief_m2", afterDifferentManifest.manifest?.id)
        assertFalse(afterDifferentManifest.audioLoading)
        assertFalse(afterDifferentManifest.autoPlayRequested)
        assertNull(afterDifferentManifest.audioPath)
        assertFalse(afterDifferentManifest.isPlaying)

        // Releasing stale M1 ch1 audio MUST be ignored by invalidated audioGen!
        releaseM1AudioAfterM2.complete(Unit)
        Thread.sleep(50)
        assertNull("Stale old-manifest chapter audio MUST be dropped", controller.briefing.value.audioPath)
        assertEquals("brief_m2", controller.briefing.value.manifest?.id)
    }

    @Test
    fun p2_4_r5_epochFencedCompletionDropsOutgoingChapterCallbackDuringNextLoad(): Unit = runBlocking {
        // Exact R4 schedule: 3 chapters playing at ch0 (epoch=1) -> NEXT bumps epoch=2, detaches
        // outgoing player, blocks ch1 fetch -> outgoing ch0 player fires OnCompletion(epoch=1) ->
        // epoch fence drops it so controller stays at index 1 (NOT 2!) -> ch1 fetch completes -> /ch_1.wav!
        val manifest = BriefingManifestDto(
            id = "brief_3ch",
            title = "Three Chapter Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
                BriefingChapterDto(index = 2, title = "Ch 2"),
            ),
        )
        val ch1Started = CompletableDeferred<Unit>()
        val releaseCh1 = CompletableDeferred<Unit>()
        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1) {
                            ch1Started.complete(Unit)
                            runBlocking { releaseCh1.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/ch_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        assertEquals(0, controller.briefing.value.chapterIndex)

        var activeEpoch = 1L
        var servicePhase = BriefingPlaybackPhase.PLAYING
        val ch0PlayerEpoch = activeEpoch

        // Valid completion for active ch0 while PLAYING is allowed
        assertTrue(BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(ch0PlayerEpoch, activeEpoch, servicePhase))

        // User taps NEXT once: detach outgoing player bumps activeEpoch=2 & advances to ch1 (LOADING)
        activeEpoch += 1L
        assertTrue(controller.nextBriefingChapter(autoPlay = true))
        servicePhase = BriefingPlaybackPhase.LOADING
        ch1Started.await()
        assertEquals(1, controller.briefing.value.chapterIndex)

        // Outgoing ch0 player fires late OnCompletion with stale callbackEpoch=1 during LOADING (or even PLAYING!)
        assertFalse(BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(ch0PlayerEpoch, activeEpoch, servicePhase))
        assertFalse(BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(ch0PlayerEpoch, activeEpoch, BriefingPlaybackPhase.PLAYING))
        if (BriefingPlaybackPolicy.shouldHandlePlaybackCompletion(ch0PlayerEpoch, activeEpoch, servicePhase)) {
            controller.nextBriefingChapter(autoPlay = true) // must NOT run!
        }

        // Controller stayed at index 1 (NOT double-skipped to 2!)
        assertEquals(1, controller.briefing.value.chapterIndex)

        // Release ch1 fetch -> ch1 plays cleanly!
        releaseCh1.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioLoading && attempts++ < 100) Thread.sleep(10)
        assertEquals(1, controller.briefing.value.chapterIndex)
        assertEquals("/cache/ch_1.wav", controller.briefing.value.audioPath)
    }

    @Test
    fun p2_5_r5_exposesWorkingPauseControlInNotificationAndScreenWhileLoadingAutoPlay() {
        // 1. Notification control descriptor: LOADING + autoPlayRequested=true MUST expose ACTION_PAUSE!
        assertTrue(
            BriefingPlaybackPolicy.shouldShowPauseInNotification(
                phase = BriefingPlaybackPhase.LOADING,
                autoPlayRequested = true,
            ),
        )
        assertEquals(
            BriefingPlaybackPolicy.ACTION_PAUSE,
            BriefingPlaybackPolicy.resolveNotificationToggleAction(
                phase = BriefingPlaybackPhase.LOADING,
                autoPlayRequested = true,
            ),
        )
        assertTrue(
            BriefingPlaybackPolicy.shouldShowPauseInNotification(
                phase = BriefingPlaybackPhase.PLAYING,
                autoPlayRequested = false,
            ),
        )
        assertFalse(
            BriefingPlaybackPolicy.shouldShowPauseInNotification(
                phase = BriefingPlaybackPhase.LOADING,
                autoPlayRequested = false,
            ),
        )
        assertEquals(
            BriefingPlaybackPolicy.ACTION_PLAY,
            BriefingPlaybackPolicy.resolveNotificationToggleAction(
                phase = BriefingPlaybackPhase.LOADING,
                autoPlayRequested = false,
            ),
        )
        assertEquals(
            BriefingPlaybackPolicy.ACTION_PLAY,
            BriefingPlaybackPolicy.resolveNotificationToggleAction(
                phase = BriefingPlaybackPhase.PAUSED,
                autoPlayRequested = false,
            ),
        )

        // Handling PAUSE during LOADING transitions cleanly to PAUSED with PAUSE_AUDIO effect (never PLAY)
        val loadingSnapshot = BriefingPlaybackSnapshot(
            briefingId = "brief_1",
            phase = BriefingPlaybackPhase.LOADING,
            chapterIndex = 1,
            totalChapters = 3,
            sessionEpoch = 1L,
            sessionToken = "tok_1",
        )
        val pauseDuringLoad = BriefingPlaybackPolicy.reduce(loadingSnapshot, BriefingPlaybackCommand.PAUSE)
        assertEquals(BriefingPlaybackPhase.PAUSED, pauseDuringLoad.next.phase)
        assertEquals(BriefingTransitionEffect.PAUSE_AUDIO, pauseDuringLoad.effect)

        // 2. BriefingScreen primary Play/Pause button: audioLoading=true + autoPlayRequested=true MUST be
        //    ENABLED and resolve to PAUSE (NOT disabled and NOT re-triggering load)!
        val screenDuringAutoPlayLoad = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
            isPlaying = false,
            audioLoading = true,
            autoPlayRequested = true,
        )
        assertTrue(screenDuringAutoPlayLoad.enabled)
        assertEquals(BriefingPrimaryControlAction.PAUSE, screenDuringAutoPlayLoad.action)
        assertTrue(screenDuringAutoPlayLoad.showSpinner)

        // When audioLoading=true with autoPlayRequested=false (manual paused preload), button stays disabled PLAY
        val screenDuringPassiveLoad = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
            isPlaying = false,
            audioLoading = true,
            autoPlayRequested = false,
        )
        assertFalse(screenDuringPassiveLoad.enabled)
        assertEquals(BriefingPrimaryControlAction.PLAY, screenDuringPassiveLoad.action)
        assertTrue(screenDuringPassiveLoad.showSpinner)

        // Idle/paused state resolves to enabled PLAY; playing resolves to enabled PAUSE
        val screenPaused = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
            isPlaying = false,
            audioLoading = false,
            autoPlayRequested = false,
        )
        assertTrue(screenPaused.enabled)
        assertEquals(BriefingPrimaryControlAction.PLAY, screenPaused.action)
        assertFalse(screenPaused.showSpinner)

        val screenPlaying = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
            isPlaying = true,
            audioLoading = false,
            autoPlayRequested = true,
        )
        assertTrue(screenPlaying.enabled)
        assertEquals(BriefingPrimaryControlAction.PAUSE, screenPlaying.action)
        assertFalse(screenPlaying.showSpinner)
    }

    private class FakeBriefingMediaPlayerHandle(
        var durationMs: Int = 60_000,
    ) : BriefingMediaPlayerHandle {
        override var isPlaying: Boolean = false
        override val duration: Int get() = durationMs
        override var currentPosition: Int = 0
        var loadedPath: String? = null
        var startCount: Int = 0
        var pauseCount: Int = 0
        var releaseCount: Int = 0
        var prepareAsyncCount: Int = 0
        var appliedSpeed: Float = 1.0f
        var preparedListener: ((BriefingMediaPlayerHandle) -> Unit)? = null
        var completionListener: ((BriefingMediaPlayerHandle) -> Unit)? = null
        var errorListener: ((BriefingMediaPlayerHandle, Int, Int) -> Boolean)? = null
        // Captures last non-null completion listener so tests can simulate stale/racy callbacks
        // firing even after detach cleared the active listener!
        var lastRegisteredCompletionListener: ((BriefingMediaPlayerHandle) -> Unit)? = null

        override fun setAudioAttributes(attrs: AudioAttributes) = Unit
        override fun setDataSource(path: String) {
            loadedPath = path
        }
        override fun setOnPreparedListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?) {
            preparedListener = listener
        }
        override fun setOnCompletionListener(listener: ((BriefingMediaPlayerHandle) -> Unit)?) {
            completionListener = listener
            if (listener != null) lastRegisteredCompletionListener = listener
        }
        override fun setOnErrorListener(listener: ((BriefingMediaPlayerHandle, Int, Int) -> Boolean)?) {
            errorListener = listener
        }
        override fun prepareAsync() {
            prepareAsyncCount += 1
        }
        override fun start() {
            isPlaying = true
            startCount += 1
        }
        override fun pause() {
            isPlaying = false
            pauseCount += 1
        }
        override fun stop() {
            isPlaying = false
        }
        override fun reset() {
            isPlaying = false
        }
        override fun release() {
            isPlaying = false
            releaseCount += 1
        }
        override fun seekTo(msec: Int) {
            currentPosition = msec
        }
        override fun setPlaybackSpeed(speed: Float) {
            appliedSpeed = speed
        }

        fun firePrepared() {
            preparedListener?.invoke(this)
        }

        fun fireCompletion() {
            completionListener?.invoke(this)
        }

        fun fireCapturedStaleCompletion() {
            lastRegisteredCompletionListener?.invoke(this)
        }
    }

    @Test
    fun d_r6_manifestGenerationFencedPrefetchNeverPoisonsV2CacheWithStaleV1Audio(): Unit = runBlocking {
        // Exact Codex R5 counterexample [D]:
        // Hold prefetch for chapter 1 of manifest m/v1 -> refresh to m/v2 (SAME id="m", different
        // createdAt and chapter titles) -> release v1 prefetch returning "/old/v1.wav" -> select
        // v2 chapter 1 -> controller MUST NEVER serve "/old/v1.wav" and MUST fetch fresh v2 audio!
        val manifestV1 = BriefingManifestDto(
            id = "m",
            title = "Morning Brief v1",
            createdAt = "2026-12-27T08:00:00Z",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(chapterId = "v1_c0", index = 0, title = "V1 Ch 0"),
                BriefingChapterDto(chapterId = "v1_c1", index = 1, title = "V1 Ch 1"),
            ),
        )
        val manifestV2 = BriefingManifestDto(
            id = "m",
            title = "Morning Brief v2",
            createdAt = "2026-12-27T09:00:00Z",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(chapterId = "v2_c0", index = 0, title = "V2 Ch 0"),
                BriefingChapterDto(chapterId = "v2_c1", index = 1, title = "V2 Ch 1"),
            ),
        )

        assertFalse(CompanionSurfacesController.isSameBriefingManifest(manifestV1, manifestV2))
        assertTrue(CompanionSurfacesController.isSameBriefingManifest(manifestV1, manifestV1.copy()))

        var activeManifest = manifestV1
        val v1PrefetchStarted = CompletableDeferred<Unit>()
        val releaseV1Prefetch = CompletableDeferred<Unit>()
        var ch1FetchCount = 0

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = activeManifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1) {
                            val reqNum = ++ch1FetchCount
                            if (reqNum == 1) {
                                v1PrefetchStarted.complete(Unit)
                                runBlocking { releaseV1Prefetch.await() }
                                ActionResponseDto(
                                    ok = true,
                                    data = CoreBridgeJson.encodeToJsonElement(
                                        BriefingChapterAudioDto(path = "/old/v1.wav", mime = "audio/wav"),
                                    ),
                                )
                            } else {
                                ActionResponseDto(
                                    ok = true,
                                    data = CoreBridgeJson.encodeToJsonElement(
                                        BriefingChapterAudioDto(path = "/new/v2_ch1.wav", mime = "audio/wav"),
                                    ),
                                )
                            }
                        } else {
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.encodeToJsonElement(
                                    BriefingChapterAudioDto(path = "/cache/ch_$idx.wav", mime = "audio/wav"),
                                ),
                            )
                        }
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. Load m/v1 & start ch0 -> triggers prefetch for ("m", 1) which blocks
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        v1PrefetchStarted.await()

        // 2. Refresh to m/v2 (same ID "m", different createdAt & chapter titles)
        activeManifest = manifestV2
        controller.loadBriefingLatest()
        attempts = 0
        while (controller.briefing.value.manifest?.createdAt != manifestV2.createdAt && attempts++ < 100) {
            Thread.sleep(10)
        }
        assertEquals("V2 Ch 1", controller.briefing.value.chapters[1].title)

        // 3. Release stale v1 prefetch returning "/old/v1.wav" -> MUST NOT poison v2 cache!
        releaseV1Prefetch.complete(Unit)
        Thread.sleep(40)

        // 4. Select v2 chapter 1 -> MUST fetch fresh "/new/v2_ch1.wav", NEVER "/old/v1.wav"!
        controller.selectBriefingChapter(1, autoPlay = true)
        attempts = 0
        while (controller.briefing.value.audioPath == null && attempts++ < 100) Thread.sleep(10)

        assertEquals(2, ch1FetchCount)
        assertEquals("V2 Ch 1", controller.briefing.value.currentChapter?.title)
        assertEquals("/new/v2_ch1.wav", controller.briefing.value.audioPath)
    }

    @Test
    fun e_r6_compiledScreenNextAndPreviousSynchronouslyDetachOutgoingPlayerAndPreventDoubleSkip(): Unit = runBlocking {
        // Exact Codex R5 counterexample [E]:
        // Playing ch0 of 3 -> invoke compiled BriefingScreen NEXT button (hold ch1) -> outgoing
        // ch0 player MUST be stopped/released immediately & firing its captured completion MUST NOT
        // advance controller 0->1->2! Same for compiled BriefingScreen PREVIOUS (1->0, never 1->0->1).
        val manifest = BriefingManifestDto(
            id = "brief_screen_nav",
            title = "Screen Nav Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
                BriefingChapterDto(index = 2, title = "Ch 2"),
            ),
        )
        val ch1Started = CompletableDeferred<Unit>()
        val releaseCh1 = CompletableDeferred<Unit>()
        val ch0SecondLoadStarted = CompletableDeferred<Unit>()
        val releaseCh0SecondLoad = CompletableDeferred<Unit>()
        var blockCh0 = false

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1) {
                            ch1Started.complete(Unit)
                            runBlocking { releaseCh1.await() }
                        } else if (idx == 0 && blockCh0) {
                            ch0SecondLoadStarted.complete(Unit)
                            runBlocking { releaseCh0SecondLoad.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/nav_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        val callbacks = object : BriefingPlaybackBridgeCallbacks {
            override fun isBriefingSessionSignedIn(): Boolean = true
            override fun isBriefingLockScreenPrivate(): Boolean = false
            override fun isBriefingBiometricLocked(): Boolean = false
            override fun isBriefingBiometricLockEnabled(): Boolean = false
            override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
            override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
            override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
            override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
            override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
            override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
            override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
        }
        BriefingPlaybackBridge.register(callbacks)

        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        attempts = 0
        while (controller.briefing.value.audioPath == null && attempts++ < 100) Thread.sleep(10)

        // Start ch0 playback on player0
        val (ep, tok) = BriefingPlaybackBridge.ensureSessionToken()
        engine.handleStartOrUpdate(
            audioPath = "/cache/nav_0.wav",
            briefingId = manifest.id,
            briefingTitle = manifest.title,
            chapterTitle = "Ch 0",
            chapterIndex = 0,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = false,
            epoch = ep,
            token = tok,
        )
        val player0 = players.last()
        player0.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        assertTrue(player0.isPlaying)

        // 1. Invoke COMPILED BriefingScreen NEXT handler while holding ch1 fetch!
        assertTrue(handleBriefingScreenNextChapter(controller = controller, autoPlay = true))
        ch1Started.await()

        // Outgoing player0 MUST ALREADY be stopped, released, and listener-cleared synchronously!
        assertFalse("Outgoing ch0 player MUST stop immediately on Screen NEXT", player0.isPlaying)
        assertEquals("Outgoing ch0 player MUST be released immediately on Screen NEXT", 1, player0.releaseCount)
        assertNull("Outgoing ch0 completion listener MUST be cleared", player0.completionListener)
        assertNull(engine.mediaPlayer)
        assertEquals(BriefingPlaybackPhase.LOADING, engine.currentSnapshot.phase)

        // Firing player0's captured completion callback MUST be dropped -> controller stays strictly at index 1!
        player0.fireCapturedStaleCompletion()
        assertEquals("Controller MUST stay on index 1 (never skip 0->1->2)", 1, controller.briefing.value.chapterIndex)

        // Release ch1 fetch -> start ch1 playback on player1
        releaseCh1.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioPath != "/cache/nav_1.wav" && attempts++ < 100) Thread.sleep(10)
        engine.handleStartOrUpdate(
            audioPath = "/cache/nav_1.wav",
            briefingId = manifest.id,
            briefingTitle = manifest.title,
            chapterTitle = "Ch 1",
            chapterIndex = 1,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = false,
            epoch = ep,
            token = tok,
        )
        val player1 = players.last()
        player1.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        // 2. Invoke COMPILED BriefingScreen PREVIOUS handler (posMs=500 <= 3000) with UNCACHED ch0 fetch blocked!
        // Use a fresh manifest starting directly at chapter 1 so chapter 0 is genuinely uncached & held!
        val prevManifest = manifest.copy(id = "brief_screen_nav_prev")
        val prevController = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = prevManifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 0) {
                            ch0SecondLoadStarted.complete(Unit)
                            runBlocking { releaseCh0SecondLoad.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/prev_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = prevController.briefing.value.autoPlayRequested
                override fun currentBriefingPlayRequestGen(): Long = prevController.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = prevController.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = prevController.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = prevController.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    prevController.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = prevController.stopBriefingPlayback()
            },
        )
        prevController.loadBriefingLatest()
        attempts = 0
        while (prevController.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        prevController.selectBriefingChapter(1, autoPlay = true)
        attempts = 0
        while (prevController.briefing.value.audioPath != "/cache/prev_1.wav" && attempts++ < 100) Thread.sleep(10)
        engine.handleStartOrUpdate(
            audioPath = "/cache/prev_1.wav",
            briefingId = prevManifest.id,
            briefingTitle = prevManifest.title,
            chapterTitle = "Ch 1",
            chapterIndex = 1,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = false,
            epoch = ep,
            token = tok,
        )
        val prevPlayer1 = players.last()
        prevPlayer1.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        handleBriefingScreenPreviousChapter(controller = prevController, positionMs = 500L, autoPlay = true)
        ch0SecondLoadStarted.await()
        assertFalse("Outgoing ch1 player MUST stop immediately on Screen PREVIOUS", prevPlayer1.isPlaying)
        assertEquals("Outgoing ch1 player MUST be released immediately on Screen PREVIOUS", 1, prevPlayer1.releaseCount)
        assertNull(prevPlayer1.completionListener)
        assertNull(engine.mediaPlayer)
        prevPlayer1.fireCapturedStaleCompletion()
        assertEquals("Controller MUST stay on index 0 (never bounce 1->0->1)", 0, prevController.briefing.value.chapterIndex)

        releaseCh0SecondLoad.complete(Unit)
        attempts = 0
        while (prevController.briefing.value.audioPath != "/cache/prev_0.wav" && attempts++ < 100) Thread.sleep(10)
        assertEquals(0, prevController.briefing.value.chapterIndex)
        assertEquals("/cache/prev_0.wav", prevController.briefing.value.audioPath)
        assertTrue(player1.startCount >= 1)
    }

    @Test
    fun f_r6_finalChapterCompletionClearsPreparedAndReplaysFromBothNotificationAndScreenPlay(): Unit = runBlocking {
        // Exact Codex R5 counterexample [F]:
        // Play final chapter index 2 of 3 to completion -> runtime MUST NOT claim prepared=true
        // with null player -> tap Notification Play -> replays ch2 (PLAYING, starts increments) ->
        // complete again -> tap Screen Play -> replays ch2 cleanly (PLAYING, starts increments)!
        val manifest = BriefingManifestDto(
            id = "brief_final_replay",
            title = "Final Replay Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
                BriefingChapterDto(index = 2, title = "Ch 2 (Final)"),
            ),
        )
        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/final_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
                override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
            },
        )

        controller.loadBriefingLatest()
        controller.selectBriefingChapter(2, autoPlay = true)
        assertEquals(2, controller.briefing.value.chapterIndex)
        assertEquals("/cache/final_2.wav", controller.briefing.value.audioPath)

        // 1. Play final chapter index 2 to natural completion
        val (ep, tok) = BriefingPlaybackBridge.ensureSessionToken()
        engine.handleStartOrUpdate(
            audioPath = "/cache/final_2.wav",
            briefingId = manifest.id,
            briefingTitle = manifest.title,
            chapterTitle = "Ch 2 (Final)",
            chapterIndex = 2,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = false,
            epoch = ep,
            token = tok,
        )
        val firstPlayer = players.last()
        firstPlayer.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        assertEquals(1, players.sumOf { it.startCount })

        firstPlayer.fireCompletion()
        val afterFinalEnd = BriefingPlaybackBridge.runtime.value
        assertEquals(BriefingPlaybackPhase.PAUSED, afterFinalEnd.snapshot.phase)
        assertFalse("Runtime MUST NOT report prepared=true when mediaPlayer is null!", afterFinalEnd.prepared)
        assertNull(engine.mediaPlayer)
        assertEquals("/cache/final_2.wav", afterFinalEnd.audioPath)

        // 2. Tap Notification Play -> re-prepares & replays chapter 2 cleanly (PLAYING, starts == 2)!
        engine.applyCommand(BriefingPlaybackCommand.PLAY)
        val notifReplayPlayer = players.last()
        assertTrue(notifReplayPlayer !== firstPlayer)
        assertEquals("/cache/final_2.wav", notifReplayPlayer.loadedPath)
        notifReplayPlayer.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        assertTrue(BriefingPlaybackBridge.runtime.value.prepared)
        assertEquals(2, players.sumOf { it.startCount })

        // 3. Complete again -> tap compiled Screen Play -> replays chapter 2 cleanly (PLAYING, starts == 3)!
        notifReplayPlayer.fireCompletion()
        assertFalse(BriefingPlaybackBridge.runtime.value.prepared)
        assertEquals(BriefingPlaybackPhase.PAUSED, BriefingPlaybackBridge.runtime.value.snapshot.phase)

        val rt = BriefingPlaybackBridge.runtime.value
        val st = controller.briefing.value
        val sameSource = !st.audioPath.isNullOrBlank() && rt.audioPath == st.audioPath
        handleBriefingScreenTogglePlayPause(
            state = st,
            playbackRuntime = rt,
            effectiveIsPlaying = false,
            effectiveAudioLoading = st.audioLoading || (sameSource && rt.snapshot.phase == BriefingPlaybackPhase.LOADING),
            sameSourceActive = sameSource,
            prepared = sameSource && rt.prepared,
            controller = controller,
            sendControlAction = { action ->
                val cmd = if (action == BriefingPlaybackPolicy.ACTION_PAUSE) BriefingPlaybackCommand.PAUSE else BriefingPlaybackCommand.PLAY
                engine.applyCommand(cmd)
            },
            startOrUpdate = { audioPath, briefingId, briefingTitle, chapterTitle, chapterIndex, totalChapters, playbackRate, autoPlay, restartIfSame ->
                val (e2, t2) = BriefingPlaybackBridge.ensureSessionToken()
                engine.handleStartOrUpdate(
                    audioPath = audioPath,
                    briefingId = briefingId,
                    briefingTitle = briefingTitle,
                    chapterTitle = chapterTitle,
                    chapterIndex = chapterIndex,
                    totalChapters = totalChapters,
                    playbackRate = playbackRate,
                    autoPlay = autoPlay,
                    restartIfSame = restartIfSame,
                    epoch = e2,
                    token = t2,
                )
                true
            },
            onStartFailed = {},
        )
        val screenReplayPlayer = players.last()
        assertTrue(screenReplayPlayer !== notifReplayPlayer)
        screenReplayPlayer.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        assertEquals(3, players.sumOf { it.startCount })
    }

    @Test
    fun g_r6_explicitScreenPlayAfterCancellingInitialLoadArmsAutoPlayAndSubsequentPauseDuringPrepareStillSuppresses(): Unit = runBlocking {
        // Exact Codex R5 counterexample [G]:
        // Cold playback (no active service) -> tap Screen Pause during first fetch (autoPlayRequested=false) ->
        // audio arrives (PAUSED, starts=0) -> press Screen Play once -> onPrepared fires ->
        // MUST enter PLAYING with starts==1! Plus a subsequent Pause during prepare MUST stay PAUSED (starts==0)!
        val manifest = BriefingManifestDto(
            id = "brief_explicit_play",
            title = "Explicit Play Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
            ),
        )
        val fetchStarted = CompletableDeferred<Unit>()
        val releaseFetch = CompletableDeferred<Unit>()

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        fetchStarted.complete(Unit)
                        runBlocking { releaseFetch.await() }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/cold_0.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
                override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
            },
        )

        fun pressScreenToggle() {
            val st = controller.briefing.value
            val rt = BriefingPlaybackBridge.runtime.value
            val sameSource = !st.audioPath.isNullOrBlank() && rt.audioPath == st.audioPath
            val effectivePlaying = (sameSource && rt.snapshot.phase == BriefingPlaybackPhase.PLAYING) || st.isPlaying
            val effectiveLoading = st.audioLoading || (sameSource && rt.snapshot.phase == BriefingPlaybackPhase.LOADING)
            handleBriefingScreenTogglePlayPause(
                state = st,
                playbackRuntime = rt,
                effectiveIsPlaying = effectivePlaying,
                effectiveAudioLoading = effectiveLoading,
                sameSourceActive = sameSource,
                prepared = sameSource && rt.prepared,
                controller = controller,
                sendControlAction = { action ->
                    val cmd = if (action == BriefingPlaybackPolicy.ACTION_PAUSE) BriefingPlaybackCommand.PAUSE else BriefingPlaybackCommand.PLAY
                    engine.applyCommand(cmd)
                },
                startOrUpdate = { audioPath, briefingId, briefingTitle, chapterTitle, chapterIndex, totalChapters, playbackRate, autoPlay, restartIfSame ->
                    val (e, t) = BriefingPlaybackBridge.ensureSessionToken()
                    engine.handleStartOrUpdate(
                        audioPath = audioPath,
                        briefingId = briefingId,
                        briefingTitle = briefingTitle,
                        chapterTitle = chapterTitle,
                        chapterIndex = chapterIndex,
                        totalChapters = totalChapters,
                        playbackRate = playbackRate,
                        autoPlay = autoPlay,
                        restartIfSame = restartIfSame,
                        epoch = e,
                        token = t,
                    )
                    true
                },
                onStartFailed = {},
            )
        }

        // 1. Cold load -> hold first fetch
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        fetchStarted.await()
        assertTrue(controller.briefing.value.audioLoading)
        assertTrue(controller.briefing.value.autoPlayRequested)

        // 2. Tap Screen Pause during first fetch -> autoPlayRequested = false
        pressScreenToggle()
        assertFalse(controller.briefing.value.autoPlayRequested)

        // 3. Audio arrives -> stays PAUSED with starts == 0
        releaseFetch.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioLoading && attempts++ < 100) Thread.sleep(10)
        assertEquals("/cache/cold_0.wav", controller.briefing.value.audioPath)
        assertFalse(controller.briefing.value.autoPlayRequested)
        assertEquals(0, players.sumOf { it.startCount })

        // 4. Press Screen Play ONCE -> MUST set autoPlayRequested=true BEFORE starting service!
        pressScreenToggle()
        assertTrue("Screen Play MUST arm controller.autoPlayRequested=true", controller.briefing.value.autoPlayRequested)
        assertEquals(1, players.size)
        val firstPlayer = players.last()
        firstPlayer.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        assertEquals("Explicit Screen Play after cancelled load MUST start playback (starts==1)", 1, firstPlayer.startCount)

        // 5. Sub-case 2: Reset service, press Screen Play to start prepareAsync(), then tap Screen Pause
        //    BEFORE onPrepared fires -> late onPrepared MUST stay PAUSED with starts == 0!
        engine.resetOnStop()
        controller.setBriefingPlaying(false)
        assertFalse(controller.briefing.value.autoPlayRequested)
        pressScreenToggle() // starts prepareAsync() on secondPlayer
        val secondPlayer = players.last()
        assertTrue(secondPlayer !== firstPlayer)
        assertEquals(BriefingPlaybackPhase.LOADING, engine.currentSnapshot.phase)
        assertTrue(controller.briefing.value.autoPlayRequested)

        // Tap Screen Pause DURING prepareAsync()!
        pressScreenToggle()
        assertFalse(controller.briefing.value.autoPlayRequested)
        assertEquals(BriefingPlaybackPhase.PAUSED, engine.currentSnapshot.phase)

        // Late onPrepared fires -> MUST remain PAUSED with 0 starts!
        secondPlayer.firePrepared()
        assertEquals(BriefingPlaybackPhase.PAUSED, engine.currentSnapshot.phase)
        assertEquals("Subsequent Pause during prepare MUST suppress auto-start (starts==0)", 0, secondPlayer.startCount)
    }

    @Test
    fun p2_4_r7_dispatchTimeTrackRequestGenRejectsDelayedPreviousAndCachedNextIntentsBeforeCreatingPlayer(): Unit = runBlocking {
        // Exact Codex R6 schedules [P2-4]:
        // (a) Play 0 of 3 -> press PREVIOUS at 9s (queues same-chapter 0 restart Intent with dispatchTrackGen) ->
        //     press NEXT once while ch1 fetch is held -> deliver delayed ch0 Intent -> MUST be rejected BEFORE
        //     creating a MediaPlayer so controller stays strictly at index 1 (NEVER skips to 2)!
        // (b) NEXT to cached 1 (queues ch1 start Intent) -> NEXT to held 2 -> deliver delayed ch1 Intent ->
        //     MUST be rejected BEFORE creating a MediaPlayer so controller stays strictly at index 2 (NEVER 3)!
        val manifest = BriefingManifestDto(
            id = "brief_delayed_intent",
            title = "Delayed Intent Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
                BriefingChapterDto(index = 2, title = "Ch 2"),
            ),
        )
        val ch1Started = CompletableDeferred<Unit>()
        val releaseCh1 = CompletableDeferred<Unit>()
        val ch2Started = CompletableDeferred<Unit>()
        val releaseCh2 = CompletableDeferred<Unit>()
        var blockCh1 = true

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1 && blockCh1) {
                            ch1Started.complete(Unit)
                            runBlocking { releaseCh1.await() }
                        } else if (idx == 2) {
                            ch2Started.complete(Unit)
                            runBlocking { releaseCh2.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/delay_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
                override fun activeBriefingChapterIndex(): Int? =
                    controller.briefing.value.takeIf { it.manifest != null }?.chapterIndex
                override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
            },
        )

        // Load manifest and start ch0 on player0
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        attempts = 0
        while (controller.briefing.value.audioPath != "/cache/delay_0.wav" && attempts++ < 100) Thread.sleep(10)

        val (ep, tok) = BriefingPlaybackBridge.ensureSessionToken()
        assertTrue(
            engine.handleStartOrUpdate(
                audioPath = "/cache/delay_0.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 0",
                chapterIndex = 0,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = false,
                epoch = ep,
                token = tok,
                trackRequestGen = BriefingPlaybackBridge.currentTrackRequestGen(),
            ),
        )
        val player0 = players.last()
        player0.firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        // Schedule (a): Press PREVIOUS at 9s (>3s -> same-chapter 0 restart queues Intent capturing dispatchGen)
        handleBriefingScreenPreviousChapter(controller = controller, positionMs = 9_000L, autoPlay = true)
        val delayedCh0TrackGen = BriefingPlaybackBridge.currentTrackRequestGen()
        assertEquals(0, controller.briefing.value.chapterIndex)

        // Press NEXT once while ch1 fetch is held -> detaches player0, advances trackRequestGen, moves controller to 1
        assertTrue(handleBriefingScreenNextChapter(controller = controller, autoPlay = true))
        ch1Started.await()
        assertEquals(1, controller.briefing.value.chapterIndex)
        assertNull(engine.mediaPlayer)
        val playersBeforeStaleCh0 = players.size

        // Deliver delayed ch0 restart Intent -> MUST be rejected BEFORE creating a MediaPlayer!
        val staleCh0Accepted = engine.handleStartOrUpdate(
            audioPath = "/cache/delay_0.wav",
            briefingId = manifest.id,
            briefingTitle = manifest.title,
            chapterTitle = "Ch 0",
            chapterIndex = 0,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = true,
            epoch = ep,
            token = tok,
            trackRequestGen = delayedCh0TrackGen,
        )
        assertFalse("Delayed ch0 Intent from PREVIOUS at 9s MUST be rejected", staleCh0Accepted)
        assertEquals("Rejected stale ch0 Intent MUST NOT create any MediaPlayer", playersBeforeStaleCh0, players.size)
        assertNull(engine.mediaPlayer)
        assertEquals("Controller MUST stay at index 1 (NEVER skip to 2)", 1, controller.briefing.value.chapterIndex)

        // Release ch1 so ch1 caches cleanly, then move back to ch0 to set up Schedule (b) (cached ch1 -> held ch2)
        blockCh1 = false
        releaseCh1.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioPath != "/cache/delay_1.wav" && attempts++ < 100) Thread.sleep(10)
        // Return to ch0 (cached) and start playing ch0
        handleBriefingScreenPreviousChapter(controller = controller, positionMs = 500L, autoPlay = true)
        assertEquals(0, controller.briefing.value.chapterIndex)
        assertTrue(
            engine.handleStartOrUpdate(
                audioPath = "/cache/delay_0.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 0",
                chapterIndex = 0,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = false,
                epoch = ep,
                token = tok,
                trackRequestGen = BriefingPlaybackBridge.currentTrackRequestGen(),
            ),
        )
        players.last().firePrepared()
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        // Schedule (b): NEXT to cached ch1 (queues start Intent capturing ch1TrackGen, NOT yet delivered)
        assertTrue(handleBriefingScreenNextChapter(controller = controller, autoPlay = true))
        assertEquals(1, controller.briefing.value.chapterIndex)
        assertEquals("/cache/delay_1.wav", controller.briefing.value.audioPath)
        val delayedCh1TrackGen = BriefingPlaybackBridge.currentTrackRequestGen()

        // Immediately NEXT again to held ch2!
        assertTrue(handleBriefingScreenNextChapter(controller = controller, autoPlay = true))
        ch2Started.await()
        assertEquals(2, controller.briefing.value.chapterIndex)
        val playersBeforeStaleCh1 = players.size

        // Deliver delayed cached ch1 start Intent -> MUST be rejected BEFORE creating a MediaPlayer!
        val staleCh1Accepted = engine.handleStartOrUpdate(
            audioPath = "/cache/delay_1.wav",
            briefingId = manifest.id,
            briefingTitle = manifest.title,
            chapterTitle = "Ch 1",
            chapterIndex = 1,
            totalChapters = 3,
            playbackRate = 1.0f,
            autoPlay = true,
            restartIfSame = false,
            epoch = ep,
            token = tok,
            trackRequestGen = delayedCh1TrackGen,
        )
        assertFalse("Delayed cached ch1 Intent after NEXT to ch2 MUST be rejected", staleCh1Accepted)
        assertEquals("Rejected stale ch1 Intent MUST NOT create any MediaPlayer", playersBeforeStaleCh1, players.size)
        assertNull(engine.mediaPlayer)
        assertEquals("Controller MUST stay at index 2 (NEVER advance to 3)", 2, controller.briefing.value.chapterIndex)

        releaseCh2.complete(Unit)
    }

    @Test
    fun p2_5_r7_coldLoadCancelExposesExplicitPausedWithoutImplyingLiveServiceThenPlaysOnOneTap(): Unit = runBlocking {
        // Exact Codex R6 schedule [P2-5] through compiled BriefingTrackSyncCoordinator:
        // No service active -> cold fetch -> Screen Pause during fetch -> audio arrives ->
        // coordinator runs -> runtime.phase == PAUSED, serviceAttached == false, coldLoadPaused == true,
        // isActive == false, isServiceActive == false, starts == 0, autoPlayRequested == false!
        // One subsequent Screen Play -> PLAYING, starts == 1; Pause during prepare -> PAUSED, starts == 0!
        val manifest = BriefingManifestDto(
            id = "brief_cold_paused",
            title = "Cold Pause Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(BriefingChapterDto(index = 0, title = "Ch 0")),
        )
        val fetchStarted = CompletableDeferred<Unit>()
        val releaseFetch = CompletableDeferred<Unit>()

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        fetchStarted.complete(Unit)
                        runBlocking { releaseFetch.await() }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/cold_paused_0.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
                override fun activeBriefingChapterIndex(): Int? =
                    controller.briefing.value.takeIf { it.manifest != null }?.chapterIndex
                override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
            },
        )
        val coordinator = BriefingTrackSyncCoordinator()

        fun pressScreenToggle() {
            val st = controller.briefing.value
            val rt = BriefingPlaybackBridge.runtime.value
            val sameSource = !st.audioPath.isNullOrBlank() && rt.audioPath == st.audioPath
            val effectivePlaying = (sameSource && rt.snapshot.phase == BriefingPlaybackPhase.PLAYING) || st.isPlaying
            val effectiveLoading = st.audioLoading || (sameSource && rt.snapshot.phase == BriefingPlaybackPhase.LOADING)
            handleBriefingScreenTogglePlayPause(
                state = st,
                playbackRuntime = rt,
                effectiveIsPlaying = effectivePlaying,
                effectiveAudioLoading = effectiveLoading,
                sameSourceActive = sameSource,
                prepared = sameSource && rt.prepared,
                controller = controller,
                sendControlAction = { action ->
                    val cmd = if (action == BriefingPlaybackPolicy.ACTION_PAUSE) BriefingPlaybackCommand.PAUSE else BriefingPlaybackCommand.PLAY
                    engine.applyCommand(cmd)
                },
                startOrUpdate = { audioPath, briefingId, briefingTitle, chapterTitle, chapterIndex, totalChapters, playbackRate, autoPlay, restartIfSame ->
                    val (e, t) = BriefingPlaybackBridge.ensureSessionToken()
                    engine.handleStartOrUpdate(
                        audioPath = audioPath,
                        briefingId = briefingId,
                        briefingTitle = briefingTitle,
                        chapterTitle = chapterTitle,
                        chapterIndex = chapterIndex,
                        totalChapters = totalChapters,
                        playbackRate = playbackRate,
                        autoPlay = autoPlay,
                        restartIfSame = restartIfSame,
                        epoch = e,
                        token = t,
                    )
                },
                onStartFailed = {},
            )
        }

        // 1. Cold load (no service active) -> tap Screen Pause during fetch -> audio arrives -> coordinator runs
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        fetchStarted.await()

        pressScreenToggle() // Pause during cold fetch

        releaseFetch.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioLoading && attempts++ < 100) Thread.sleep(10)

        val bState = controller.briefing.value
        val runtimeAfterColdCancel = BriefingPlaybackBridge.runtime.value
        val decision = coordinator.plan(
            BriefingTrackSyncInput(
                manifestId = bState.manifest?.id,
                chapterIndex = bState.chapterIndex,
                audioPath = bState.audioPath,
                audioReloadToken = bState.audioReloadToken,
                autoPlayRequested = bState.autoPlayRequested,
                audioLoading = bState.audioLoading,
                audioError = bState.audioError,
                playbackRate = bState.playbackRate,
                bargeInSubmitting = bState.bargeInSubmitting,
                serviceActive = runtimeAfterColdCancel.isServiceActive,
                serviceAudioPath = runtimeAfterColdCancel.audioPath,
                controllerEpoch = bState.controllerEpoch,
            ),
        )

        assertEquals(BriefingTrackSyncCommand.NO_OP, decision.command)
        assertEquals("Cold load cancel MUST expose explicit PAUSED (not IDLE!)", BriefingPlaybackPhase.PAUSED, runtimeAfterColdCancel.snapshot.phase)
        assertFalse("Cold paused MUST have serviceAttached == false", runtimeAfterColdCancel.serviceAttached)
        assertTrue("Cold paused MUST set coldLoadPaused == true", runtimeAfterColdCancel.coldLoadPaused)
        assertFalse("Detached cold PAUSED MUST have snapshot.isActive == false", runtimeAfterColdCancel.snapshot.isActive)
        assertFalse("Detached cold PAUSED MUST have isServiceActive == false", runtimeAfterColdCancel.isServiceActive)
        assertFalse(runtimeAfterColdCancel.prepared)
        assertEquals(0, players.sumOf { it.startCount })
        assertFalse(bState.autoPlayRequested)

        // 2. One subsequent Screen Play -> PLAYING, serviceAttached == true, starts == 1!
        pressScreenToggle()
        val play1 = players.last()
        play1.firePrepared()
        val rtPlaying = BriefingPlaybackBridge.runtime.value
        assertEquals(BriefingPlaybackPhase.PLAYING, rtPlaying.snapshot.phase)
        assertTrue(rtPlaying.serviceAttached)
        assertTrue(rtPlaying.isServiceActive)
        assertFalse(rtPlaying.coldLoadPaused)
        assertEquals(1, play1.startCount)

        // 3. Subsequent Pause during prepare -> PAUSED, starts == 0!
        engine.resetOnStop()
        controller.setBriefingPlaying(false)
        pressScreenToggle() // starts prepareAsync on play2
        val play2 = players.last()
        assertEquals(BriefingPlaybackPhase.LOADING, BriefingPlaybackBridge.runtime.value.snapshot.phase)
        pressScreenToggle() // Pause during prepare
        play2.firePrepared()
        assertEquals(BriefingPlaybackPhase.PAUSED, BriefingPlaybackBridge.runtime.value.snapshot.phase)
        assertEquals(0, play2.startCount)
        assertFalse(controller.briefing.value.autoPlayRequested)
    }

    @Test
    fun p2_4_r8_sameChapterRestartAt9sRebindsCompletionListenerSoNaturalCompletionAdvances0To1WhileStaleIntentsStillReject(): Unit = runBlocking {
        // Exact Codex R7 schedule [P2-4]:
        // Play chapter 0 of 3 -> press PREVIOUS at 9s -> deliver valid same-chapter restart Intent
        // normally (NO NEXT pressed!) -> player is reused (seekTo(0)), trackRequestGen bumped 1->2,
        // completion listener MUST be rebound to gen 2 so firing natural completion advances 0 -> 1
        // and leaves chapter 0 PLAYING (while old gen-1 listener AND delayed stale Intents stay rejected)!
        val manifest = BriefingManifestDto(
            id = "brief_restart_rebind",
            title = "Restart Rebind Brief",
            style = "duo",
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(index = 0, title = "Ch 0"),
                BriefingChapterDto(index = 1, title = "Ch 1"),
                BriefingChapterDto(index = 2, title = "Ch 2"),
            ),
        )
        val ch1Started = CompletableDeferred<Unit>()
        val releaseCh1 = CompletableDeferred<Unit>()
        val ch2Started = CompletableDeferred<Unit>()
        val releaseCh2 = CompletableDeferred<Unit>()
        var blockCh1 = true

        val controller = CompanionSurfacesController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            showToast = { _, _ -> },
            strings = { "err" },
            gateway = object : CompanionSurfacesGateway {
                override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                    "briefing.latest" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            BriefingLatestResponseDto(session = BriefingSessionDto(manifest = manifest)),
                        ),
                    )
                    "briefing.chapterAudio" -> {
                        val idx = (payload as? JsonObject)?.get("chapter_index")?.jsonPrimitive?.content?.toInt() ?: 0
                        if (idx == 1 && blockCh1) {
                            ch1Started.complete(Unit)
                            runBlocking { releaseCh1.await() }
                        } else if (idx == 2) {
                            ch2Started.complete(Unit)
                            runBlocking { releaseCh2.await() }
                        }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                BriefingChapterAudioDto(path = "/cache/rebind_$idx.wav", mime = "audio/wav"),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val players = mutableListOf<FakeBriefingMediaPlayerHandle>()
        val engine = BriefingPlaybackEngine(
            playerFactory = { FakeBriefingMediaPlayerHandle().also { players += it } },
            requestAudioFocus = { true },
            abandonAudioFocus = {},
            publishNotification = { true },
            stopService = { _, _ -> },
        )
        BriefingPlaybackBridge.attachEngineForTests(engine)
        BriefingPlaybackBridge.register(
            object : BriefingPlaybackBridgeCallbacks {
                override fun isBriefingSessionSignedIn(): Boolean = true
                override fun isBriefingLockScreenPrivate(): Boolean = false
                override fun isBriefingBiometricLocked(): Boolean = false
                override fun isBriefingBiometricLockEnabled(): Boolean = false
                override fun isBriefingAutoPlayRequested(): Boolean = controller.briefing.value.autoPlayRequested
                override fun activeBriefingChapterIndex(): Int? =
                    controller.briefing.value.takeIf { it.manifest != null }?.chapterIndex
                override fun currentBriefingPlayRequestGen(): Long = controller.currentPlayRequestGen()
                override fun onBriefingExplicitPlayRequestedFromService(): Long = controller.requestExplicitPlay()
                override fun onBriefingPlayingChangedFromService(playing: Boolean) = controller.setBriefingPlaying(playing)
                override fun onBriefingNextChapterFromService(): Boolean = controller.nextBriefingChapter(autoPlay = true)
                override fun onBriefingPreviousChapterFromService(currentPositionMs: Long) =
                    controller.previousBriefingChapter(currentPositionMs, autoPlay = true)
                override fun onBriefingStoppedFromService() = controller.stopBriefingPlayback()
            },
        )

        // 1. Load manifest and play chapter 0 on player0
        controller.loadBriefingLatest()
        var attempts = 0
        while (controller.briefing.value.manifest == null && attempts++ < 100) Thread.sleep(10)
        controller.loadBriefingChapterAudio(chapterIndex = 0, autoPlay = true)
        attempts = 0
        while (controller.briefing.value.audioPath != "/cache/rebind_0.wav" && attempts++ < 100) Thread.sleep(10)

        val genBeforeRestart = BriefingPlaybackBridge.currentTrackRequestGen()
        val (ep, tok) = BriefingPlaybackBridge.ensureSessionToken()
        assertTrue(
            engine.handleStartOrUpdate(
                audioPath = "/cache/rebind_0.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 0",
                chapterIndex = 0,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = false,
                epoch = ep,
                token = tok,
                trackRequestGen = genBeforeRestart,
            ),
        )
        val player0 = players.single()
        player0.firePrepared()
        player0.currentPosition = 9_000
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)
        val preRestartCompletionListener = player0.completionListener
        assertNotNull(preRestartCompletionListener)

        // 2. Press PREVIOUS at 9s -> bumps trackRequestGen, NO NEXT pressed!
        handleBriefingScreenPreviousChapter(controller = controller, positionMs = 9_000L, autoPlay = true)
        val genAfterRestart = BriefingPlaybackBridge.currentTrackRequestGen()
        assertTrue("PREVIOUS at 9s must advance trackRequestGen", genAfterRestart > genBeforeRestart)
        assertEquals(0, controller.briefing.value.chapterIndex)

        // 3. Deliver valid same-chapter restart Intent normally -> reuses player0 and rebinds completion listener!
        assertTrue(
            engine.handleStartOrUpdate(
                audioPath = "/cache/rebind_0.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 0",
                chapterIndex = 0,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = true,
                epoch = ep,
                token = tok,
                trackRequestGen = genAfterRestart,
            ),
        )
        assertEquals("Valid restart reuses existing prepared player", 1, players.size)
        assertEquals(0, player0.currentPosition)
        assertEquals(genAfterRestart, engine.activePlayerTrackGen)
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        // Firing the OLD pre-restart completion listener MUST be dropped as stale
        preRestartCompletionListener!!.invoke(player0)
        assertEquals(0, controller.briefing.value.chapterIndex)
        assertEquals(BriefingPlaybackPhase.PLAYING, engine.currentSnapshot.phase)

        // 4. Firing player0's CURRENT rebound completion listener MUST advance cleanly 0 -> 1!
        player0.fireCompletion()
        ch1Started.await()
        assertEquals("Rebound completion listener MUST advance controller 0 -> 1", 1, controller.briefing.value.chapterIndex)
        assertEquals("Runtime MUST leave chapter 0 PLAYING and enter chapter 1 LOADING", BriefingPlaybackPhase.LOADING, engine.currentSnapshot.phase)
        assertEquals(1, engine.currentSnapshot.chapterIndex)
        assertNull(engine.mediaPlayer)

        // 5. Stale delayed Intents for index 0 (genAfterRestart) AND cached index 1 after NEXT->2 still reject 2/2!
        assertFalse(
            "Delayed ch0 Intent MUST still be rejected after natural advance to ch1",
            engine.handleStartOrUpdate(
                audioPath = "/cache/rebind_0.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 0",
                chapterIndex = 0,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = true,
                epoch = ep,
                token = tok,
                trackRequestGen = genAfterRestart,
            ),
        )
        assertEquals(1, players.size)

        blockCh1 = false
        releaseCh1.complete(Unit)
        attempts = 0
        while (controller.briefing.value.audioPath != "/cache/rebind_1.wav" && attempts++ < 100) Thread.sleep(10)
        val genForCh1 = BriefingPlaybackBridge.currentTrackRequestGen()
        assertTrue(handleBriefingScreenNextChapter(controller = controller, autoPlay = true))
        ch2Started.await()
        assertEquals(2, controller.briefing.value.chapterIndex)

        assertFalse(
            "Delayed ch1 Intent MUST still be rejected after NEXT to ch2",
            engine.handleStartOrUpdate(
                audioPath = "/cache/rebind_1.wav",
                briefingId = manifest.id,
                briefingTitle = manifest.title,
                chapterTitle = "Ch 1",
                chapterIndex = 1,
                totalChapters = 3,
                playbackRate = 1.0f,
                autoPlay = true,
                restartIfSame = false,
                epoch = ep,
                token = tok,
                trackRequestGen = genForCh1,
            ),
        )
        assertEquals(1, players.size)
        assertEquals(2, controller.briefing.value.chapterIndex)
        releaseCh2.complete(Unit)
    }
}
