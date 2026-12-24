package dev.oldwinter.lingerx.core

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceClientTest {
    private val session = VoicePreparedSessionDto(
        allowed = true, sessionId = "same", roomId = "room", endpoint = "wss://example.invalid", token = "sample",
    )
    private val origin = LingerUiState(nativeCoreActive = true)

    private fun CountDownLatch.reached() = assertTrue("timed out at test barrier", await(5, TimeUnit.SECONDS))

    @Test fun aLateRefreshCannotOverlapReplacementOrPublishAnOldFailure() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            for (switch in listOf(false, true)) {
                val entered = CountDownLatch(1)
                val release = CountDownLatch(1)
                val changeStarted = CountDownLatch(1)
                val epoch = java.util.concurrent.atomic.AtomicLong()
                val events = Collections.synchronizedList(mutableListOf<String>())
                val client = VoiceClient({ changeStarted.countDown() }, {}, main)
                val bridge = HostConnection({ _, _ ->
                    entered.countDown()
                    release.reached()
                    events.add("returned")
                    ActionResponseDto(ok = false, message = "old error")
                }, {}, { true }, { false })
                val refresh = launch(Dispatchers.Default) {
                    client.start {
                        if (bridge.refresh { epoch.get() == 0L } != null) events.add("published")
                    }
                }
                entered.reached()
                epoch.incrementAndGet()
                val next = if (switch) launch(Dispatchers.Default) { client.change { events.add("switched") } } else null
                if (switch) changeStarted.reached()
                assertTrue(events.isEmpty())
                release.countDown()
                refresh.join()
                next?.join()
                assertEquals(if (switch) listOf("returned", "switched") else listOf("returned"), events)
                withContext(main) { client.close {} }.join()
            }
        }
    }

    @Test fun missingCallUiAndSuspensionRevokeTheMicrophone() {
        val chat = AppRoute.RoomChat(session.roomId)
        val call = origin.copy(route = AppRoute.Voice(session.roomId, "Scout", "bot", chat))
        assertTrue(call.hasVoiceSurface(session))
        assertFalse(call.copy(route = chat).hasVoiceSurface(session))
        assertFalse(call.copy(core = call.core.copy(suspended = true)).hasVoiceSurface(session))
        assertFalse(call.copy(core = call.core.copy(biometricLocked = true)).hasVoiceSurface(session))
        assertFalse(call.hasVoiceSurface(session.copy(roomId = "other")))
    }

    @Test fun lockingDuringPreparationRevokesResumeEvenAfterTheSameRouteUnlocks() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val prepared = CountDownLatch(1)
            val finish = CountDownLatch(1)
            val released = CountDownLatch(1)
            val events = Collections.synchronizedList(mutableListOf<String>())
            val client = VoiceClient({ events.add("disconnect") }, {
                events.add("release")
                released.countDown()
            }, main)
            val epoch = withContext(main) {
                val attempt = checkNotNull(client.begin())
                client.prepare(attempt, origin, {
                    prepared.countDown()
                    finish.reached()
                    session
                }) { events.add("unexpected connection"); true }
                client.generation
            }
            prepared.reached()
            withContext(main) {
                client.endCall()
                assertFalse(client.current(epoch))
            }
            finish.countDown()
            released.reached()
            withContext(main) {
                assertFalse(client.current(epoch))
                assertTrue(client.begin() != null)
                client.close {}
            }.join()
            assertEquals(listOf("disconnect", "release", "disconnect"), events)
        }
    }

    @Test fun changingClientDuringPrepareReleasesBeforeSwitchAndRejectsCallsUntilItReturns() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val events = Collections.synchronizedList(mutableListOf<String>())
            val preparing = CountDownLatch(1)
            val finish = CountDownLatch(1)
            val disconnected = CountDownLatch(1)
            val switching = CountDownLatch(1)
            val switched = CountDownLatch(1)
            val thread = withContext(main) { Thread.currentThread() }
            val client = VoiceClient(disconnect = {
                assertTrue(Thread.currentThread() === thread)
                events.add("disconnect")
                disconnected.countDown()
            }, release = {
                assertTrue(Thread.currentThread() !== thread)
                assertTrue(it.activeVoiceSession === session)
                events.add("release")
            }, main = main)
            withContext(main) {
                client.prepare(checkNotNull(client.begin()), origin, request = {
                    preparing.countDown()
                    finish.reached()
                    session
                }) { events.add("connect"); true }
            }
            preparing.reached()
            val change = launch(Dispatchers.Default) {
                client.change {
                    events.add("switch")
                    switching.countDown()
                    switched.reached()
                }
            }
            disconnected.reached()
            withContext(main) { assertNull(client.begin()) }
            finish.countDown()
            switching.reached()
            withContext(main) { assertNull(client.begin()) }
            switched.countDown()
            change.join()
            assertEquals(listOf("disconnect", "release", "switch"), events)
            withContext(main) {
                assertTrue(client.begin() != null)
                client.close {}
                Unit
            }
        }
    }

    @Test fun switchQueuedAtConnectCannotOvertakeMediaEvenWhenSwitchFails() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val events = Collections.synchronizedList(mutableListOf<String>())
            val connecting = CountDownLatch(1)
            val resume = CountDownLatch(1)
            val queued = CountDownLatch(1)
            val client = VoiceClient({ events.add("disconnect") }, { events.add("release") }, main)
            withContext(main) {
                client.prepare(checkNotNull(client.begin()), origin, { session }) {
                    connecting.countDown()
                    resume.reached()
                    events.add("connect")
                    true
                }
            }
            connecting.reached()
            val change = launch(Dispatchers.Default) {
                val job = launch(main) {
                    val failed = runCatching { client.change {
                        events.add("failed switch")
                        error("switch failed")
                    } }
                    assertTrue(failed.isFailure)
                }
                queued.countDown()
                job.join()
            }
            queued.reached()
            resume.countDown()
            change.join()
            assertEquals(listOf("connect", "disconnect", "release", "failed switch"), events)
            assertNull(client.refresh(session) { error("stale token refresh") })
            withContext(main) {
                assertTrue(client.begin() != null)
                client.close {}
            }.join()
        }
    }

    @Test fun teardownDrainsInFlightResponseExactlyOnceWithoutWaitingOnMain() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val started = CountDownLatch(1)
            val finish = CountDownLatch(1)
            val stopped = CountDownLatch(1)
            val events = Collections.synchronizedList(mutableListOf<String>())
            val client = VoiceClient({ events.add("disconnect") }, { events.add("release") }, main)
            withContext(main) {
                client.prepare(checkNotNull(client.begin()), origin, {
                    started.countDown()
                    finish.reached()
                    session
                }) { events.add("connect"); true }
            }
            started.reached()
            withContext(main) {
                client.close { events.add("stop"); stopped.countDown() }
                assertNull(client.begin())
            }
            finish.countDown()
            stopped.reached()
            assertEquals(listOf("disconnect", "release", "stop"), events)
        }
    }

    @Test fun rejectionDrainsTheOldSessionBeforeRetryEvenWithTheSameServerId() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val retried = CountDownLatch(1)
            val events = Collections.synchronizedList(mutableListOf<String>())
            val next = session.copy()
            val client = VoiceClient({}, { owner ->
                events.add(if (owner.activeVoiceSession === session) "release old" else "release new")
            }, main)
            withContext(main) {
                client.prepare(checkNotNull(client.begin()), origin, { session }) {
                    client.retire()
                    client.prepare(checkNotNull(client.begin()), origin, {
                        events.add("retry")
                        next
                    }) {
                        retried.countDown()
                        true
                    }
                    false
                }
            }
            retried.reached()
            assertNull(client.refresh(session) { error("the previous permission result used the new lease") })
            client.refresh(next) { events.add("refresh new"); null }
            withContext(main) { client.close {} }.join()
            assertEquals(listOf("release old", "retry", "refresh new", "release new"), events)
        }
    }

    @Test fun failedOrBlockedCallsAndPendingPermissionAreNeverMinimized() {
        val active = origin.copy(activeVoiceSession = session)
        for (phase in VoiceSessionPhase.entries) {
            val state = VoiceLiveState(sessionId = session.sessionId, phase = phase)
            val viable = phase in listOf(VoiceSessionPhase.CONNECTED, VoiceSessionPhase.CONNECTING, VoiceSessionPhase.RECONNECTING)
            assertEquals(viable, active.canMinimizeVoice(state))
            assertFalse(active.copy(activeVoiceSession = session.copy(allowed = false)).canMinimizeVoice(state))
            assertFalse(active.canMinimizeVoice(state.copy(sessionId = "another")))
            assertFalse(origin.canMinimizeVoice(state))
        }
    }

    @Test fun stalePermissionCallbacksCannotConnectOrFailAnotherCallWithTheSameId() {
        val failures = mutableListOf<VoicePreparedSessionDto>()
        val controller = LiveKitVoiceMediaController(
            null, CoroutineScope(Dispatchers.Unconfined), hasMicPermission = { false }, onFailure = { failures.add(it) },
        )
        controller.connect(session)
        assertEquals(VoiceSessionPhase.PERMISSION_REQUIRED, controller.state.value.phase)
        controller.disconnect()
        val replacement = session.copy()
        controller.connect(replacement)
        controller.onMicrophonePermissionResult(session, true)
        controller.onMicrophonePermissionResult(session, false)
        assertEquals(VoiceSessionPhase.PERMISSION_REQUIRED, controller.state.value.phase)
        assertTrue(failures.isEmpty())
        controller.onMicrophonePermissionResult(replacement, false, true)
        assertEquals(VoiceSessionPhase.PERMISSION_DENIED, controller.state.value.phase)
        assertTrue(failures.single() === replacement)
        controller.onMicrophonePermissionResult(replacement, true)
        assertEquals(VoiceSessionPhase.PERMISSION_DENIED, controller.state.value.phase)
        controller.connect(session.copy(allowed = false))
        assertEquals(VoiceSessionPhase.POLICY_BLOCKED, controller.state.value.phase)
        controller.connect(session.copy(token = null))
        assertEquals(VoiceSessionPhase.ERROR, controller.state.value.phase)
        assertEquals(3, failures.size)
        assertFalse(controller.state.value.connected)
        controller.disconnect()
        assertEquals(VoiceSessionPhase.IDLE, controller.state.value.phase)
    }
}
