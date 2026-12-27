package dev.oldwinter.lingerx.core

import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.JsonElement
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
}
