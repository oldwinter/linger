package dev.oldwinter.lingerx.core

import android.media.AudioDeviceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceSensorPolicyTest {

    // --- ProximityRoutingPolicy ---

    @Test
    fun `proximity isNear handles binary sensors, multi-cm sensors, and invalid ranges`() {
        // Binary proximity sensor (maxRange = 1.0cm: 0 = near, 1 = far)
        assertTrue(ProximityRoutingPolicy.isNear(distanceCm = 0.0f, maxRangeCm = 1.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 1.0f, maxRangeCm = 1.0f))

        // Analog proximity sensor (maxRange = 10.0cm -> clamped at 5.0cm threshold)
        assertTrue(ProximityRoutingPolicy.isNear(distanceCm = 0.0f, maxRangeCm = 10.0f))
        assertTrue(ProximityRoutingPolicy.isNear(distanceCm = 4.99f, maxRangeCm = 10.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 5.0f, maxRangeCm = 10.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 8.0f, maxRangeCm = 10.0f))

        // Invalid / non-finite / negative / zero maxRange
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 0.0f, maxRangeCm = 0.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 0.0f, maxRangeCm = -5.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = -1.0f, maxRangeCm = 5.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = Float.NaN, maxRangeCm = 5.0f))
        assertFalse(ProximityRoutingPolicy.isNear(distanceCm = 1.0f, maxRangeCm = Float.POSITIVE_INFINITY))
    }

    @Test
    fun `external audio device detection matches BT, BLE, wired, and USB headsets but excludes built-in`() {
        val externalTypes = listOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_ACCESSORY,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_HEARING_AID,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLE_SPEAKER,
            AudioDeviceInfo.TYPE_BLE_BROADCAST,
        )
        for (type in externalTypes) {
            assertTrue("Expected external audio type $type", ProximityRoutingPolicy.isExternalAudioDeviceType(type))
        }

        val builtinTypes = listOf(
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            AudioDeviceInfo.TYPE_BUILTIN_MIC,
        )
        for (type in builtinTypes) {
            assertFalse("Expected built-in audio type $type", ProximityRoutingPolicy.isExternalAudioDeviceType(type))
        }
    }

    @Test
    fun `proximity state machine routes to earpiece with wake lock when near and restores speaker when far`() {
        val sm = ProximityRoutingStateMachine(initialUserRequestedSpeaker = true)

        // Idle: never engages even if near
        sm.update(enabled = true, callActive = false, externalAudioRouteActive = false, userRequestedSpeaker = true)
        val idleNear = sm.onProximityReading(distanceCm = 0f, maxRangeCm = 5f)
        assertFalse(idleNear.forceEarpiece)
        assertFalse(idleNear.holdProximityScreenOffWakeLock)
        assertTrue(idleNear.desiredSpeakerOn)

        // Active call + far: stays on user-requested speaker
        val activeFar = sm.update(enabled = true, callActive = true, externalAudioRouteActive = false, userRequestedSpeaker = true)
        assertFalse(activeFar.forceEarpiece)
        assertFalse(activeFar.holdProximityScreenOffWakeLock)
        assertTrue(activeFar.desiredSpeakerOn)

        // Brought to ear: switches to earpiece and acquires proximity screen-off wake lock
        val near = sm.onProximityReading(distanceCm = 0.5f, maxRangeCm = 8f)
        assertTrue(near.forceEarpiece)
        assertTrue(near.holdProximityScreenOffWakeLock)
        assertFalse(near.desiredSpeakerOn)
        assertTrue(sm.currentUserRequestedSpeaker)

        // Moved away from ear: releases wake lock and restores speaker = true
        val far = sm.onProximityReading(distanceCm = 8f, maxRangeCm = 8f)
        assertFalse(far.forceEarpiece)
        assertFalse(far.holdProximityScreenOffWakeLock)
        assertTrue(far.desiredSpeakerOn)
    }

    @Test
    fun `proximity policy bypasses earpiece and wake lock whenever external headset is connected`() {
        val sm = ProximityRoutingStateMachine(initialUserRequestedSpeaker = true)
        sm.update(enabled = true, callActive = true, externalAudioRouteActive = false, userRequestedSpeaker = true)

        // Phone is near ear -> active override
        val nearBeforeHeadset = sm.onProximityReading(distanceCm = 0f, maxRangeCm = 5f)
        assertTrue(nearBeforeHeadset.forceEarpiece)
        assertTrue(nearBeforeHeadset.holdProximityScreenOffWakeLock)

        // Plugging in wired/USB headset or connecting Bluetooth immediately releases wake lock & bypasses earpiece
        val headsetConnected = sm.onExternalAudioChanged(active = true)
        assertFalse(headsetConnected.forceEarpiece)
        assertFalse(headsetConnected.holdProximityScreenOffWakeLock)
        assertTrue(headsetConnected.desiredSpeakerOn)

        // Subsequent near readings while headset active stay bypassed
        val stillNearWithHeadset = sm.onProximityReading(distanceCm = 0f, maxRangeCm = 5f)
        assertFalse(stillNearWithHeadset.forceEarpiece)
        assertFalse(stillNearWithHeadset.holdProximityScreenOffWakeLock)

        // Disconnecting headset while still near re-engages earpiece + wake lock
        val headsetRemoved = sm.onExternalAudioChanged(active = false)
        assertTrue(headsetRemoved.forceEarpiece)
        assertTrue(headsetRemoved.holdProximityScreenOffWakeLock)

        // Disabling preference or ending call immediately releases wake lock and preserves earpiece preference
        sm.onUserSpeakerSelected(false)
        val disabled = sm.update(enabled = false)
        assertFalse(disabled.forceEarpiece)
        assertFalse(disabled.holdProximityScreenOffWakeLock)
        assertFalse(disabled.desiredSpeakerOn)
    }

    // --- FlipToMuteDetector & GravityLowPassFilter ---

    @Test
    fun `flip to mute starts disarmed so starting a call already face-down never spuriously mutes`() {
        val detector = FlipToMuteDetector(sustainedDurationMs = 350L)
        assertFalse(detector.isArmed)

        // Phone is already resting face-down on desk at call start for 2 full seconds
        for (t in 0L..2_000L step 100L) {
            assertEquals(
                FlipToMuteEvent.NONE,
                detector.onGravitySample(x = 0.1f, y = 0.2f, z = -9.7f, elapsedMs = t, currentlyMuted = false),
            )
            assertFalse(detector.isArmed)
        }
    }

    @Test
    fun `flip to mute arms upright, triggers once after 350ms sustained face-down, and picking up never auto-unmutes`() {
        val detector = FlipToMuteDetector(sustainedDurationMs = 350L)

        // 1. Observe upright orientation -> arms detector
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 4.0f, z = 8.9f, elapsedMs = 1_000L, currentlyMuted = false),
        )
        assertTrue(detector.isArmed)

        // 2. Flip face-down; sustained for 349ms -> must NOT trigger yet
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.2f, y = -0.3f, z = -9.6f, elapsedMs = 2_000L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.2f, y = -0.3f, z = -9.6f, elapsedMs = 2_349L, currentlyMuted = false),
        )

        // 3. Exact 350ms boundary -> triggers TRIGGER_MUTE ONCE and disarms
        assertEquals(
            FlipToMuteEvent.TRIGGER_MUTE,
            detector.onGravitySample(x = 0.1f, y = 0.1f, z = -9.7f, elapsedMs = 2_350L, currentlyMuted = false),
        )
        assertFalse(detector.isArmed)

        // 4. Staying face-down (even if unmuted) never fires a duplicate trigger while disarmed
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 3_000L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 3_500L, currentlyMuted = false),
        )

        // 5. Partial tilt (z = -4.0 <= -3.0) does NOT re-arm
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 2.0f, y = 2.0f, z = -4.0f, elapsedMs = 3_800L, currentlyMuted = true),
        )
        assertFalse(detector.isArmed)

        // 6. Picking phone back up upright while muted NEVER auto-unmutes and stays disarmed until unmuted
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 6.0f, z = 7.5f, elapsedMs = 4_000L, currentlyMuted = true),
        )
        assertFalse(detector.isArmed)

        // 7. Flipping face-down while already muted does NOT emit TRIGGER_MUTE
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 5_000L, currentlyMuted = true),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 5_500L, currentlyMuted = true),
        )

        // 8. Unmuting upright re-arms cleanly for a subsequent intentional flip
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 6.0f, z = 7.5f, elapsedMs = 6_000L, currentlyMuted = false),
        )
        assertTrue(detector.isArmed)
    }

    @Test
    fun `flip to mute disarms while muted face-down so remote unmute never auto-mutes without a fresh flip`() {
        val detector = FlipToMuteDetector(sustainedDurationMs = 350L)

        // 1. Upright while unmuted -> arms detector
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 2.0f, z = 9.5f, elapsedMs = 1_000L, currentlyMuted = false),
        )
        assertTrue(detector.isArmed)

        // 2. User manually mutes and places phone face-down -> MUST disarm immediately
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.1f, y = 0.1f, z = -9.7f, elapsedMs = 1_500L, currentlyMuted = true),
        )
        assertFalse(detector.isArmed)

        // 3. User taps Unmute remotely (notification / BT) while phone is still face-down for >= 500ms -> MUST stay NONE
        for (t in 2_000L..2_700L step 100L) {
            assertEquals(
                FlipToMuteEvent.NONE,
                detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = t, currentlyMuted = false),
            )
            assertFalse(detector.isArmed)
        }

        // 4. Returning upright while unmuted arms again, and a fresh >= 350ms flip face-down triggers mute
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 3.0f, z = 9.0f, elapsedMs = 3_000L, currentlyMuted = false),
        )
        assertTrue(detector.isArmed)
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 3_200L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.TRIGGER_MUTE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 3_550L, currentlyMuted = false),
        )
        assertFalse(detector.isArmed)

        // 5. Explicit disarm() handles zero-sample mute transitions cleanly
        detector.onGravitySample(x = 0.0f, y = 0.0f, z = 9.8f, elapsedMs = 4_000L, currentlyMuted = false)
        assertTrue(detector.isArmed)
        detector.disarm()
        assertFalse(detector.isArmed)
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 4_100L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.0f, y = 0.0f, z = -9.8f, elapsedMs = 4_600L, currentlyMuted = false),
        )
    }

    @Test
    fun `flip to mute rejects high horizontal XY tilt, non-continuous tilts, backward timestamps, and NaN`() {
        val detector = FlipToMuteDetector(sustainedDurationMs = 350L)
        detector.onGravitySample(x = 0f, y = 0f, z = 9.8f, elapsedMs = 100L, currentlyMuted = false)
        assertTrue(detector.isArmed)

        // High XY tilt: hypot(3.0, 2.5) = 3.905 >= 3.5 -> rejected even though z < -8.0
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 3.0f, y = 2.5f, z = -8.5f, elapsedMs = 500L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 3.0f, y = 2.5f, z = -8.5f, elapsedMs = 1_200L, currentlyMuted = false),
        )

        // Valid face-down starts at 2000ms
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 1.0f, y = 1.0f, z = -9.5f, elapsedMs = 2_000L, currentlyMuted = false),
        )
        // Backward timestamp ignored (must not reset or trigger)
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 1.0f, y = 1.0f, z = -9.5f, elapsedMs = 1_900L, currentlyMuted = false),
        )
        // NaN sample ignored
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = Float.NaN, y = 0f, z = -9.8f, elapsedMs = 2_400L, currentlyMuted = false),
        )
        // Brief tilt out of face-down at 2200ms resets timer
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 4.0f, y = 0f, z = -7.5f, elapsedMs = 2_200L, currentlyMuted = false),
        )
        // Restart face-down at 2300ms -> 2600ms is only 300ms (must NOT trigger)
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.5f, y = 0.5f, z = -9.6f, elapsedMs = 2_300L, currentlyMuted = false),
        )
        assertEquals(
            FlipToMuteEvent.NONE,
            detector.onGravitySample(x = 0.5f, y = 0.5f, z = -9.6f, elapsedMs = 2_600L, currentlyMuted = false),
        )
        // Continuous through 2650ms (350ms elapsed) -> triggers
        assertEquals(
            FlipToMuteEvent.TRIGGER_MUTE,
            detector.onGravitySample(x = 0.5f, y = 0.5f, z = -9.6f, elapsedMs = 2_650L, currentlyMuted = false),
        )
    }

    @Test
    fun `accelerometer low-pass filter seeds on first reading so face-down start never falsely arms`() {
        val filter = GravityLowPassFilter(alpha = 0.8f)
        val detector = FlipToMuteDetector(sustainedDurationMs = 350L)

        assertNull(filter.filter(Float.NaN, 0f, -9.8f))

        // Phone starts face-down; first sample seeds directly at z = -9.8 (no ramp through 0)
        for (t in 0L..1_000L step 100L) {
            val g = filter.filter(0f, 0f, -9.8f)!!
            assertEquals(
                FlipToMuteEvent.NONE,
                detector.onGravitySample(g[0], g[1], g[2], elapsedMs = t, currentlyMuted = false),
            )
            assertFalse(detector.isArmed)
        }
    }

    @Test
    fun `ux preferences store persists proximity earpiece and flip-to-mute defaults and updates`() {
        val backing = mutableMapOf<String, Boolean>()
        val store = UxPreferencesStore(
            readBool = { k, d -> backing[k] ?: d },
            writeBool = { k, v -> backing[k] = v },
        )

        assertTrue(store.state.value.proximityEarpieceEnabled)
        assertTrue(store.state.value.flipToMuteEnabled)

        store.setProximityEarpieceEnabled(false)
        store.setFlipToMuteEnabled(false)
        assertFalse(store.state.value.proximityEarpieceEnabled)
        assertFalse(store.state.value.flipToMuteEnabled)
        assertEquals(false, backing[UxPreferencesStore.KEY_PROXIMITY_EARPIECE])
        assertEquals(false, backing[UxPreferencesStore.KEY_FLIP_TO_MUTE])

        // Rehydrated store preserves saved preferences
        val reloaded = UxPreferencesStore(
            readBool = { k, d -> backing[k] ?: d },
            writeBool = { k, v -> backing[k] = v },
        )
        assertFalse(reloaded.state.value.proximityEarpieceEnabled)
        assertFalse(reloaded.state.value.flipToMuteEnabled)
    }

    // --- VoiceAudioRoutingGuard (P2-4: defer AudioManager mutation until Room + pre-call snapshot) ---

    @Test
    fun `audio routing guard defers proximity override during connecting and leaks nothing on failed connect`() {
        val guard = VoiceAudioRoutingGuard(initialSpeakerOn = true)

        // Before room attaches (CONNECTING): proximity override records preference but MUST NOT mutate AudioManager
        assertNull(guard.onProximityOverrideChanged(forceEarpiece = true))
        assertTrue(guard.proximityForceEarpiece)
        assertFalse(guard.effectiveSpeakerOn())
        assertFalse(guard.audioRoutingMutated)
        assertFalse(guard.canMutateAudioManager())

        // User speaker toggle before room attaches also defers safely
        assertNull(guard.onUserSpeakerChanged(enabled = false))
        assertFalse(guard.audioRoutingMutated)

        // Connect fails/cancels before room creation -> zero AudioManager mutations occurred, teardown needs no restore
        assertFalse(guard.onTeardown())
        assertFalse(guard.proximityForceEarpiece)
        assertFalse(guard.audioRoutingMutated)
    }

    @Test
    fun `audio routing guard applies deferred proximity override once room attaches and restores on teardown`() {
        val guard = VoiceAudioRoutingGuard(initialSpeakerOn = true)

        // Proximity goes near during CONNECTING -> deferred
        assertNull(guard.onProximityOverrideChanged(forceEarpiece = true))
        assertFalse(guard.audioRoutingMutated)

        // Room attaches after pre-call AudioManager snapshot is captured
        guard.onRoomAttached(capturedPreCallState = true)
        assertTrue(guard.canMutateAudioManager())

        // Room finishes connecting -> applies deferred earpiece override (speakerOn = false)
        assertEquals(false, guard.onRoomConnected())
        assertTrue(guard.audioRoutingMutated)

        // Moving away from ear -> immediately restores user speakerOn = true
        assertEquals(true, guard.onProximityOverrideChanged(forceEarpiece = false))

        // Duplicate override is a no-op
        assertNull(guard.onProximityOverrideChanged(forceEarpiece = false))

        // Teardown signals AudioManager restore and clears state cleanly
        assertTrue(guard.onTeardown())
        assertFalse(guard.roomAttached)
        assertFalse(guard.preCallStateCaptured)
        assertFalse(guard.audioRoutingMutated)
        assertFalse(guard.proximityForceEarpiece)
    }

    @Test
    fun `LiveKitVoiceMediaController defers proximity override cleanly when no room is attached`() {
        val controller = LiveKitVoiceMediaController(
            appContext = null,
            hasMicPermission = { false },
        )
        // Proximity override while IDLE / CONNECTING before room creation must record state without mutating audio
        controller.setProximityEarpieceOverride(true)
        assertTrue(controller.audioRoutingGuard.proximityForceEarpiece)
        assertFalse(controller.audioRoutingGuard.audioRoutingMutated)
        assertFalse(controller.audioRoutingGuard.effectiveSpeakerOn())

        // Disconnect clears override cleanly
        controller.disconnect()
        assertFalse(controller.audioRoutingGuard.proximityForceEarpiece)
        assertFalse(controller.audioRoutingGuard.audioRoutingMutated)
    }

    // --- P2-5: WakeLock immediate release on forced exit vs WAIT_FOR_NO_PROXIMITY on move-away ---

    @Test
    fun `proximity wake lock uses WAIT_FOR_NO_PROXIMITY on normal move-away and IMMEDIATE on forced exits`() {
        val machine = ProximityRoutingStateMachine(initialUserRequestedSpeaker = true)
        machine.update(enabled = true, callActive = true, externalAudioRouteActive = false, userRequestedSpeaker = true)

        // Near ear -> holds wake lock
        val near = machine.onProximityReading(distanceCm = 0.0f, maxRangeCm = 5.0f)
        assertTrue(near.holdProximityScreenOffWakeLock)

        // 1. Normal move-away while call active & enabled & no headset -> WAIT_FOR_NO_PROXIMITY
        val far = machine.onProximityReading(distanceCm = 5.0f, maxRangeCm = 5.0f)
        assertFalse(far.holdProximityScreenOffWakeLock)
        assertEquals(ProximityWakeLockReleaseMode.WAIT_FOR_NO_PROXIMITY, far.wakeLockReleaseMode)

        // 2. Headset plugs in while near -> IMMEDIATE wake lock release
        machine.onProximityReading(distanceCm = 0.0f, maxRangeCm = 5.0f)
        val headsetIn = machine.onExternalAudioChanged(true)
        assertFalse(headsetIn.holdProximityScreenOffWakeLock)
        assertEquals(ProximityWakeLockReleaseMode.IMMEDIATE, headsetIn.wakeLockReleaseMode)

        // 3. Proximity toggle disabled while near -> IMMEDIATE wake lock release
        machine.onExternalAudioChanged(false)
        machine.onProximityReading(distanceCm = 0.0f, maxRangeCm = 5.0f)
        val toggleOff = machine.update(enabled = false, callActive = true)
        assertFalse(toggleOff.holdProximityScreenOffWakeLock)
        assertEquals(ProximityWakeLockReleaseMode.IMMEDIATE, toggleOff.wakeLockReleaseMode)

        // 4. Call ends while near -> IMMEDIATE wake lock release
        machine.update(enabled = true, callActive = true)
        machine.onProximityReading(distanceCm = 0.0f, maxRangeCm = 5.0f)
        val callEnded = machine.update(enabled = true, callActive = false)
        assertFalse(callEnded.holdProximityScreenOffWakeLock)
        assertEquals(ProximityWakeLockReleaseMode.IMMEDIATE, callEnded.wakeLockReleaseMode)

        // 5. Controller stopping -> IMMEDIATE
        assertEquals(
            ProximityWakeLockReleaseMode.IMMEDIATE,
            ProximityRoutingPolicy.wakeLockReleaseMode(
                callActive = true,
                proximityEnabled = true,
                externalAudioRouteActive = false,
                stopping = true,
            ),
        )
    }

    // --- P2-6: VoiceAudioRoutingGuard refuses mutation when pre-call state capture failed ---

    @Test
    fun `audio routing guard blocks all AudioManager mutations when pre-call state capture failed`() {
        val guard = VoiceAudioRoutingGuard(initialSpeakerOn = true)
        guard.onRoomAttached(capturedPreCallState = false)

        assertTrue(guard.roomAttached)
        assertFalse(guard.preCallStateCaptured)
        assertFalse(guard.canMutateAudioManager())

        // onRoomConnected, proximity override, and speaker toggle MUST ALL defer (return null, zero mutation)
        assertNull(guard.onRoomConnected())
        assertNull(guard.onProximityOverrideChanged(forceEarpiece = true))
        assertNull(guard.onUserSpeakerChanged(enabled = false))
        assertFalse(guard.audioRoutingMutated)

        // Teardown reports no restore needed because AudioManager was never mutated
        assertFalse(guard.onTeardown())
    }

    // --- Finding J: Platform-specific complete pre-call AudioManager snapshot ---

    @Test
    fun `pre-call audio snapshot requires both mode and speakerphone on API below 31 and blocks partial capture`() {
        // API < 31 (e.g. API 29 / 30): partial capture (mode != null, speaker == null) MUST return false!
        assertFalse(
            VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 29,
                savedAudioMode = 0,
                savedSpeakerphoneOn = null,
            ),
        )
        assertFalse(
            VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 30,
                savedAudioMode = null,
                savedSpeakerphoneOn = false,
            ),
        )
        assertTrue(
            VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 30,
                savedAudioMode = 0,
                savedSpeakerphoneOn = false,
            ),
        )

        // API 31+: audioMode alone suffices because communication device routing does not read legacy speaker flag
        assertTrue(
            VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 31,
                savedAudioMode = 0,
                savedSpeakerphoneOn = null,
            ),
        )
        assertFalse(
            VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 31,
                savedAudioMode = null,
                savedSpeakerphoneOn = true,
            ),
        )

        // Feeding partial API-29 capture result into VoiceAudioRoutingGuard blocks all AudioManager mutations
        val guard = VoiceAudioRoutingGuard(initialSpeakerOn = true)
        guard.onRoomAttached(
            capturedPreCallState = VoiceAudioRoutingGuard.isPreCallAudioStateComplete(
                sdkInt = 29,
                savedAudioMode = 0,
                savedSpeakerphoneOn = null,
            ),
        )
        assertFalse(guard.canMutateAudioManager())
        assertNull(guard.onRoomConnected())
        assertNull(guard.onProximityOverrideChanged(forceEarpiece = true))
        assertFalse(guard.audioRoutingMutated)
    }

    @Test
    fun `R4 P2-J PreCallAudioStateStore discards partial API-29 snapshot and writes zero AudioManager fields on teardown`() {
        val guard = VoiceAudioRoutingGuard(initialSpeakerOn = true)
        val store = PreCallAudioStateStore(guard)

        // API 29: audioMode reads cleanly (0), but isSpeakerphoneOn throws -> incomplete snapshot!
        val captured = store.capture(
            sdkInt = 29,
            readMode = { 0 },
            readSpeakerphone = { throw SecurityException("oem speaker read error") },
        )
        assertFalse("Partial API-29 snapshot must fail capture", captured)
        assertNull("Partial savedAudioMode must be discarded immediately", store.savedAudioMode)
        assertNull("Partial savedSpeakerphoneOn must be null", store.savedSpeakerphoneOn)
        assertFalse(guard.preCallStateCaptured)
        assertFalse(guard.canMutateAudioManager())

        // Teardown must NOT call writeMode, writeSpeakerphone, or clearCommunicationDevice!
        val shouldRestore = guard.onTeardown()
        assertFalse(shouldRestore)
        var modeWrites = 0
        var speakerWrites = 0
        var clearCommCalls = 0
        val restored = store.restoreIfNeeded(
            sdkInt = 29,
            shouldRestore = shouldRestore,
            clearCommunicationDevice = { clearCommCalls += 1 },
            writeSpeakerphone = { speakerWrites += 1 },
            writeMode = { modeWrites += 1 },
        )
        assertFalse(restored)
        assertEquals(0, modeWrites)
        assertEquals(0, speakerWrites)
        assertEquals(0, clearCommCalls)

        // Contrast: complete API-29 snapshot retains both fields and restores cleanly on teardown
        assertTrue(store.capture(sdkInt = 29, readMode = { 0 }, readSpeakerphone = { false }))
        assertEquals(0, store.savedAudioMode)
        assertEquals(false, store.savedSpeakerphoneOn)
        assertTrue(guard.preCallStateCaptured)
        val shouldRestoreFull = guard.onTeardown()
        assertTrue(shouldRestoreFull)
        val restoredFull = store.restoreIfNeeded(
            sdkInt = 29,
            shouldRestore = shouldRestoreFull,
            clearCommunicationDevice = { clearCommCalls += 1 },
            writeSpeakerphone = { speakerWrites += 1 },
            writeMode = { modeWrites += 1 },
        )
        assertTrue(restoredFull)
        assertEquals(1, modeWrites)
        assertEquals(1, speakerWrites)
        assertEquals(0, clearCommCalls)
    }
}
