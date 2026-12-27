package dev.oldwinter.lingerx.core

import androidx.core.app.NotificationCompat
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
}
