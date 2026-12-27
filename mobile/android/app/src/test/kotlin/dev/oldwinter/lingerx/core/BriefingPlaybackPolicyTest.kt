package dev.oldwinter.lingerx.core

import android.media.AudioManager
import androidx.core.app.NotificationCompat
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BriefingPlaybackPolicyTest {

    @After
    fun tearDown() {
        PushBridgeHost.clearGenerationTrackingForTests()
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
}
