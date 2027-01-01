package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.CoroutineContext

class EdgeOfflineStreamControllerTest {

    private object ImmediateDispatcher : CoroutineDispatcher() {
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            block.run()
        }
    }

    private class ReorderableQueueDispatcher : CoroutineDispatcher() {
        private val queue = mutableListOf<Runnable>()

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            synchronized(queue) {
                queue.add(block)
            }
        }

        fun size(): Int = synchronized(queue) { queue.size }

        fun runAt(index: Int) {
            val task = synchronized(queue) { queue.removeAt(index) }
            task.run()
        }

        fun drainAll() {
            while (true) {
                val task = synchronized(queue) {
                    if (queue.isEmpty()) null else queue.removeAt(0)
                } ?: break
                task.run()
            }
        }
    }

    /**
     * Mirrors Go's single-slot supersession in mobile/internal/state/edge_stream.go:205-211,
     * where starting a new stream silently supersedes any prior active stream with no terminal event.
     */
    private class SingleSlotGoEdgeGateway(
        private val scopeProvider: () -> EdgeStreamWorkspaceContext,
        private val onStartHook: ((question: String, streamId: String) -> Unit)? = null,
        private val beforeDispatch: ((type: String, payload: JsonElement?) -> Unit)? = null,
    ) : EdgeOfflineStreamGateway {
        private val mu = Any()
        private var nextSeq = 0
        override var isActive: Boolean = true

        @Volatile
        var activeStreamId: String? = null
            private set

        val startedQuestions = mutableListOf<String>()
        val supersededIds = mutableListOf<String>()
        val canceledIds = mutableListOf<String>()
        val callLog = mutableListOf<String>()

        fun snapshotCallLog(): List<String> = synchronized(mu) { callLog.toList() }
        fun snapshotStartedQuestions(): List<String> = synchronized(mu) { startedQuestions.toList() }
        fun snapshotSupersededIds(): List<String> = synchronized(mu) { supersededIds.toList() }
        fun snapshotCanceledIds(): List<String> = synchronized(mu) { canceledIds.toList() }

        fun completeStream(streamId: String, seq: Long, latencyMs: Long = 0L): EdgeStreamEventDto {
            val ws = scopeProvider()
            synchronized(mu) {
                if (activeStreamId == streamId) activeStreamId = null
            }
            return EdgeStreamEventDto(
                streamId = streamId,
                workspaceScope = ws.scope.orEmpty(),
                workspaceGeneration = ws.generation ?: 0uL,
                seq = seq,
                phase = "completed",
                done = true,
                latencyMs = latencyMs,
            )
        }

        override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
            beforeDispatch?.invoke(type, payload)
            val obj = payload as? JsonObject
            return when (type) {
                "edge.streamOfflineEmergency" -> {
                    val question = obj?.get("question")?.jsonPrimitive?.content.orEmpty()
                    val ws = scopeProvider()
                    val streamId = synchronized(mu) {
                        activeStreamId?.let { prev ->
                            supersededIds.add(prev)
                        }
                        nextSeq += 1
                        val id = "stream_$nextSeq"
                        activeStreamId = id
                        startedQuestions.add(question)
                        callLog.add("start:$question->$id")
                        id
                    }
                    onStartHook?.invoke(question, streamId)
                    val dto = EdgeStreamStartDto(
                        streamId = streamId,
                        accepted = true,
                        workspaceScope = ws.scope.orEmpty(),
                        workspaceGeneration = ws.generation ?: 0uL,
                    )
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(dto)),
                    )
                }

                "edge.cancelOfflineEmergencyStream" -> {
                    val targetId = obj?.get("stream_id")?.jsonPrimitive?.content?.trim().orEmpty()
                    val canceled = synchronized(mu) {
                        val cur = activeStreamId
                        callLog.add("cancel:$targetId")
                        if (cur != null && (targetId.isEmpty() || targetId == cur)) {
                            canceledIds.add(cur)
                            activeStreamId = null
                            true
                        } else {
                            false
                        }
                    }
                    val dto = EdgeStreamCancelDto(streamId = targetId, canceled = canceled)
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(dto)),
                    )
                }

                else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
            }
        }
    }

    private fun deltaEvent(
        streamId: String,
        seq: Long,
        delta: String,
        scope: String = "ws_1",
        gen: ULong = 2uL,
    ) = EdgeStreamEventDto(
        streamId = streamId,
        workspaceScope = scope,
        workspaceGeneration = gen,
        seq = seq,
        phase = "delta",
        delta = delta,
        accumulatedChars = delta.length,
        done = false,
        engineKind = "llama_cpp",
        provider = "llama_cpp",
        modelId = "qwen2.5-1.5b-instruct",
    )

    private fun awaitCondition(timeoutMs: Long = 5_000L, predicate: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (predicate()) return
            Thread.sleep(5L)
        }
        assertTrue("Condition was not satisfied within ${timeoutMs}ms", predicate())
    }

    @Test
    fun reproA_concurrentStartStreamReorderedNeverWedgesUiOrSupersedesWinner() {
        val ioQueue = ReorderableQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            val gateway = SingleSlotGoEdgeGateway(scopeProvider = { ws })
            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioQueue,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.startStream("Question 1")
            controller.startStream("Question 2")
            assertEquals(2, ioQueue.size())

            // Reorder IO execution: coroutine #2 runs before coroutine #1.
            ioQueue.runAt(1)
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)
            assertEquals("stream_1", controller.state.value.streamId)
            assertEquals("stream_1", gateway.activeStreamId)

            // Drain stale coroutine #1: must NOT call Go or silently supersede stream_1.
            ioQueue.drainAll()

            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)
            assertEquals("stream_1", controller.state.value.streamId)
            assertEquals("stream_1", gateway.activeStreamId)
            assertTrue("Expected zero superseded streams, got ${gateway.snapshotSupersededIds()}", gateway.snapshotSupersededIds().isEmpty())
            assertEquals(listOf("Question 2"), gateway.snapshotStartedQuestions())
            assertTrue("Expected zero cancel calls, got ${gateway.snapshotCanceledIds()}", gateway.snapshotCanceledIds().isEmpty())

            // Stream 1 still receives deltas and completes cleanly.
            controller.handleStreamEvent(deltaEvent("stream_1", 1L, "Answer 2"))
            controller.handleStreamEvent(gateway.completeStream("stream_1", seq = 2L, latencyMs = 18L))
            assertEquals(EdgeOfflineStreamStatus.COMPLETED, controller.state.value.status)
            assertEquals("Answer 2", controller.state.value.text)
            assertNull(gateway.activeStreamId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun reproB_stopStreamWhileStartingBeforeIoRunsSkipsGoCompletely() {
        val ioQueue = ReorderableQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            val gateway = SingleSlotGoEdgeGateway(scopeProvider = { ws })
            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioQueue,
                mainDispatcher = ImmediateDispatcher,
            )

            // stopStream() while STARTING before IO runs -> 0 Go calls.
            controller.startStream("Canceled before IO runs")
            assertEquals(EdgeOfflineStreamStatus.STARTING, controller.state.value.status)
            controller.stopStream()
            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            ioQueue.drainAll()

            // clearResponse() while STARTING before IO runs -> 0 Go calls.
            controller.startStream("Cleared before IO runs")
            controller.clearResponse()
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
            ioQueue.drainAll()

            // resetForScopeChange() while STARTING before IO runs -> 0 Go calls.
            controller.startStream("Reset before IO runs")
            controller.resetForScopeChange()
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
            ioQueue.drainAll()

            // close() while STARTING before IO runs -> 0 Go calls.
            controller.startStream("Closed before IO runs")
            controller.close()
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
            ioQueue.drainAll()

            assertTrue("Expected zero Go starts, got ${gateway.snapshotStartedQuestions()}", gateway.snapshotStartedQuestions().isEmpty())
            assertTrue("Expected zero Go cancels, got ${gateway.snapshotCanceledIds()}", gateway.snapshotCanceledIds().isEmpty())
            assertNull(gateway.activeStreamId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun stopDuringGatewayAvailabilityCheckSkipsStartDispatch() {
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext()
            val go = SingleSlotGoEdgeGateway(scopeProvider = { ws })
            lateinit var controller: EdgeOfflineStreamController
            var checks = 0
            val gateway = object : EdgeOfflineStreamGateway by go {
                override val isActive: Boolean
                    get() {
                        if (++checks == 2) controller.stopStream()
                        return true
                    }
            }
            controller = EdgeOfflineStreamController(scope, gateway, { ws }, ImmediateDispatcher)

            controller.startStream("Stop before dispatch")

            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            assertEquals(emptyList<String>(), go.snapshotCallLog())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun gatewayCancellationExceptionFailsStartWhileScopeIsActive() {
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext()
            val gateway = SingleSlotGoEdgeGateway(
                scopeProvider = { ws },
                beforeDispatch = { _, _ -> throw CancellationException("bridge canceled") },
            )
            val controller = EdgeOfflineStreamController(scope, gateway, { ws }, ImmediateDispatcher)

            controller.startStream("Bridge failure")

            assertTrue(scope.isActive)
            assertTrue(scope.coroutineContext.job.children.none())
            assertEquals(EdgeOfflineStreamStatus.FAILED, controller.state.value.status)
            assertEquals("EDGE_STREAM_FAILED", controller.state.value.errorCode)
            assertEquals("bridge canceled", controller.state.value.errorMessage)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun replacementWaitsForAcceptedStreamCancelEvenWhenIoRunsInReverse() {
        val ioQueue = ReorderableQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext()
            val gateway = SingleSlotGoEdgeGateway(scopeProvider = { ws })
            val controller = EdgeOfflineStreamController(scope, gateway, { ws }, ioQueue)
            controller.startStream("Accepted")
            ioQueue.drainAll()

            controller.startStream("Replacement")
            while (ioQueue.size() > 0) ioQueue.runAt(ioQueue.size() - 1)

            assertEquals(
                listOf("start:Accepted->stream_1", "cancel:stream_1", "start:Replacement->stream_2"),
                gateway.snapshotCallLog(),
            )
            assertEquals("stream_2", gateway.activeStreamId)
            assertEquals("stream_2", controller.state.value.streamId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun closeDeliversExactCancelAfterScopeCancellationBeforeQueueDrain() {
        assertCloseCancelsAcceptedStream(queueReplacement = false)
    }

    @Test
    fun closePreservesPendingCancelWhenReplacementStartLosesItsScope() {
        assertCloseCancelsAcceptedStream(queueReplacement = true)
    }

    private fun assertCloseCancelsAcceptedStream(queueReplacement: Boolean) {
        val ioQueue = ReorderableQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext()
            val gateway = SingleSlotGoEdgeGateway(scopeProvider = { ws })
            val controller = EdgeOfflineStreamController(scope, gateway, { ws }, ioQueue)
            controller.startStream("Accepted")
            ioQueue.drainAll()
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)
            assertEquals("stream_1", gateway.activeStreamId)

            if (queueReplacement) controller.startStream("Replacement")
            controller.close()
            scope.cancel()
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
            assertEquals("stream_1", gateway.activeStreamId)
            ioQueue.drainAll()

            assertEquals(listOf("start:Accepted->stream_1", "cancel:stream_1"), gateway.snapshotCallLog())
            assertNull(gateway.activeStreamId)
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun reproC_startQ2WhileQ1RpcInFlightCancelsQ1StrictlyBeforeQ2Starts() {
        val executor = Executors.newFixedThreadPool(4)
        val ioDispatcher = executor.asCoroutineDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            val q1EnteredGo = CountDownLatch(1)
            val releaseQ1 = CountDownLatch(1)
            val q2EnteredWhileQ1Held = AtomicInteger(0)

            val gateway = SingleSlotGoEdgeGateway(
                scopeProvider = { ws },
                onStartHook = { question, _ ->
                    if (question == "Question 1") {
                        q1EnteredGo.countDown()
                        assertTrue(releaseQ1.await(5, TimeUnit.SECONDS))
                    } else if (question == "Question 2" && releaseQ1.count > 0) {
                        q2EnteredWhileQ1Held.incrementAndGet()
                    }
                },
            )
            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioDispatcher,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.startStream("Question 1")
            assertTrue("Q1 never entered Go", q1EnteredGo.await(5, TimeUnit.SECONDS))

            // Supersede Q1 with Q2 while Q1's Go dispatch is still in flight.
            controller.startStream("Question 2")
            Thread.sleep(40L)
            assertEquals("Q2 must wait on dispatchMutex while Q1 is in flight", 0, q2EnteredWhileQ1Held.get())

            releaseQ1.countDown()

            awaitCondition {
                controller.state.value.status == EdgeOfflineStreamStatus.STREAMING &&
                    controller.state.value.streamId == "stream_2"
            }

            assertEquals(
                listOf("start:Question 1->stream_1", "cancel:stream_1", "start:Question 2->stream_2"),
                gateway.snapshotCallLog(),
            )
            assertTrue("Expected zero silent supersessions", gateway.snapshotSupersededIds().isEmpty())
            assertEquals("stream_2", gateway.activeStreamId)

            controller.handleStreamEvent(deltaEvent("stream_2", 1L, "Winner Q2"))
            assertEquals("Winner Q2", controller.state.value.text)
        } finally {
            scope.cancel()
            executor.shutdownNow()
        }
    }

    @Test
    fun reproC_stopAndCloseWhileStartRpcInFlightCancelOrphanAndRejectFutureStarts() {
        val executor = Executors.newFixedThreadPool(4)
        val ioDispatcher = executor.asCoroutineDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            val enteredGo = CountDownLatch(1)
            val releaseGo = CountDownLatch(1)

            val gateway = SingleSlotGoEdgeGateway(
                scopeProvider = { ws },
                onStartHook = { _, _ ->
                    enteredGo.countDown()
                    assertTrue(releaseGo.await(5, TimeUnit.SECONDS))
                },
            )
            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioDispatcher,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.startStream("In-flight before close")
            assertTrue(enteredGo.await(5, TimeUnit.SECONDS))

            controller.close()
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)

            // Subsequent startStream after close() must be ignored completely.
            controller.startStream("After close")
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)

            releaseGo.countDown()

            awaitCondition { gateway.snapshotCanceledIds().contains("stream_1") }
            assertNull(gateway.activeStreamId)
            assertEquals(listOf("start:In-flight before close->stream_1", "cancel:stream_1"), gateway.snapshotCallLog())
            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
        } finally {
            scope.cancel()
            executor.shutdownNow()
        }
    }

    @Test
    fun reproC_gatewayRuntimeExceptionFailsCurrentEpochWithoutWedgingAndIgnoresStaleEpoch() {
        val ioQueue = ReorderableQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            val faultQuestion = AtomicReference("ThrowMe")
            lateinit var controller: EdgeOfflineStreamController
            val gateway = SingleSlotGoEdgeGateway(
                scopeProvider = { ws },
                beforeDispatch = { type, payload ->
                    if (type == "edge.streamOfflineEmergency") {
                        val q = (payload as? JsonObject)?.get("question")?.jsonPrimitive?.content.orEmpty()
                        if (q == faultQuestion.get()) {
                            throw IllegalStateException("simulated bridge fault")
                        }
                        if (q == "ThrowAfterStop") {
                            controller.stopStream()
                            throw IllegalStateException("stale epoch fault")
                        }
                    }
                },
            )
            controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioQueue,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.startStream("ThrowMe")
            ioQueue.drainAll()

            assertEquals(EdgeOfflineStreamStatus.FAILED, controller.state.value.status)
            assertEquals("EDGE_STREAM_FAILED", controller.state.value.errorCode)
            assertEquals("simulated bridge fault", controller.state.value.errorMessage)

            // If epoch is stopped before the fault unwinds, stale error must NOT overwrite CANCELED.
            controller.startStream("ThrowAfterStop")
            ioQueue.drainAll()
            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            assertNull(controller.state.value.errorCode)

            // Subsequent healthy stream succeeds cleanly after errors.
            controller.startStream("Healthy prompt")
            ioQueue.drainAll()
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)
            assertEquals("stream_1", controller.state.value.streamId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun highConcurrencyStressInterleavedStartsStopsResetsNeverWedgesOrLeaks() {
        val executor = Executors.newFixedThreadPool(4)
        val ioDispatcher = executor.asCoroutineDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
        try {
            var currentWs = EdgeStreamWorkspaceContext(scope = "ws_stress", generation = 1uL, isDemoMode = false)
            val gateway = SingleSlotGoEdgeGateway(
                scopeProvider = { currentWs },
                beforeDispatch = { _, _ ->
                    Thread.sleep(1L)
                },
            )
            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { currentWs },
                ioDispatcher = ioDispatcher,
                mainDispatcher = ImmediateDispatcher,
            )

            for (i in 1..60) {
                when (i % 5) {
                    0 -> controller.stopStream()
                    1 -> {
                        currentWs = EdgeStreamWorkspaceContext(
                            scope = "ws_stress",
                            generation = (1 + (i / 5)).toULong(),
                            isDemoMode = false,
                        )
                        controller.resetForScopeChange()
                    }
                    2 -> controller.clearResponse()
                    else -> controller.startStream("Burst question $i")
                }
                gateway.activeStreamId?.let { liveId ->
                    controller.handleStreamEvent(
                        deltaEvent(
                            streamId = liveId,
                            seq = i.toLong(),
                            delta = "tok$i ",
                            scope = currentWs.scope.orEmpty(),
                            gen = currentWs.generation ?: 1uL,
                        ),
                    )
                }
            }

            // Finish phase 1 with a winning stream and verify Go + UI converge identically.
            controller.startStream("Final winning question")
            awaitCondition(timeoutMs = 10_000L) {
                val st = controller.state.value
                st.status == EdgeOfflineStreamStatus.STREAMING &&
                    st.question == "Final winning question" &&
                    st.streamId != null &&
                    st.streamId == gateway.activeStreamId
            }

            val winnerId = requireNotNull(controller.state.value.streamId)
            assertEquals(winnerId, gateway.activeStreamId)

            controller.handleStreamEvent(
                deltaEvent(
                    streamId = winnerId,
                    seq = 1000L,
                    delta = "Final answer",
                    scope = currentWs.scope.orEmpty(),
                    gen = currentWs.generation ?: 1uL,
                ),
            )
            controller.handleStreamEvent(gateway.completeStream(winnerId, seq = 1001L))
            assertEquals(EdgeOfflineStreamStatus.COMPLETED, controller.state.value.status)
            assertEquals("Final answer", controller.state.value.text)
            assertNull(gateway.activeStreamId)

            // Phase 2: 50 rapid interleaved start/stop operations ending with stopStream() -> zero leaks.
            for (i in 1..50) {
                controller.startStream("Stop-burst $i")
                if (i % 2 == 0) {
                    controller.stopStream()
                }
            }
            controller.stopStream()

            awaitCondition(timeoutMs = 10_000L) {
                scope.coroutineContext.job.children.none() &&
                    controller.state.value.status == EdgeOfflineStreamStatus.CANCELED &&
                    gateway.activeStreamId == null
            }
            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            assertNull(gateway.activeStreamId)
        } finally {
            scope.cancel()
            executor.shutdownNow()
        }
    }

    @Test
    fun boundedOutputAccumulationEnforcesCapPreservesSurrogatePairsAndStaysLinear() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Large bounded output",
            sourceHint = "memory",
            workspaceScope = "ws_cap",
            workspaceGeneration = 3uL,
            isDemoMode = false,
        ).state
        st = EdgeOfflineStreamGuard.acceptStart(
            current = st,
            start = EdgeStreamStartDto(
                streamId = "s_bound",
                accepted = true,
                workspaceScope = "ws_cap",
                workspaceGeneration = 3uL,
            ),
        ).state

        // Stream 20,000 small 10-byte deltas (200 KiB) to verify O(1) append without O(N^2) copy.
        val chunk10 = "0123456789"
        for (seq in 1L..20_000L) {
            st = EdgeOfflineStreamGuard.applyEvent(
                current = st,
                event = deltaEvent("s_bound", seq, chunk10, scope = "ws_cap", gen = 3uL),
                currentScope = "ws_cap",
                currentGeneration = 3uL,
                isDemoMode = false,
            )
        }
        assertFalse(st.textTruncated)
        assertEquals(200_000, st.textUtf8Bytes)

        // Fill right up to MAX_ACCUMULATED_TEXT_BYTES - 2 bytes.
        var seq = 20_001L
        val targetBeforeEmoji = EdgeOfflineStreamGuard.MAX_ACCUMULATED_TEXT_BYTES - 2
        while (st.textUtf8Bytes < targetBeforeEmoji) {
            val need = minOf(EdgeOfflineStreamGuard.MAX_DELTA_BYTES, targetBeforeEmoji - st.textUtf8Bytes)
            st = EdgeOfflineStreamGuard.applyEvent(
                current = st,
                event = deltaEvent("s_bound", seq++, "B".repeat(need), scope = "ws_cap", gen = 3uL),
                currentScope = "ws_cap",
                currentGeneration = 3uL,
                isDemoMode = false,
            )
        }
        assertEquals(targetBeforeEmoji, st.textUtf8Bytes)
        assertFalse(st.textTruncated)

        // A 4-byte UTF-8 surrogate-pair rocket emoji must NOT be split across the 2-byte remaining gap.
        val rocket = "\uD83D\uDE80"
        st = EdgeOfflineStreamGuard.applyEvent(
            current = st,
            event = deltaEvent("s_bound", seq++, rocket + "tail", scope = "ws_cap", gen = 3uL),
            currentScope = "ws_cap",
            currentGeneration = 3uL,
            isDemoMode = false,
        )
        assertTrue(st.textTruncated)
        assertEquals(targetBeforeEmoji, st.textUtf8Bytes)

        // A 1-byte ASCII char followed by a 4-byte emoji fits only the 1-byte ASCII char cleanly.
        st = EdgeOfflineStreamGuard.applyEvent(
            current = st,
            event = deltaEvent("s_bound", seq++, "Z" + rocket, scope = "ws_cap", gen = 3uL),
            currentScope = "ws_cap",
            currentGeneration = 3uL,
            isDemoMode = false,
        )
        assertEquals(targetBeforeEmoji + 1, st.textUtf8Bytes)

        // Complete stream and validate materialized UTF-8 cap + zero unpaired surrogates.
        st = EdgeOfflineStreamGuard.applyEvent(
            current = st,
            event = EdgeStreamEventDto(
                streamId = "s_bound",
                workspaceScope = "ws_cap",
                workspaceGeneration = 3uL,
                seq = seq,
                phase = "completed",
                done = true,
            ),
            currentScope = "ws_cap",
            currentGeneration = 3uL,
            isDemoMode = false,
        )
        assertEquals(EdgeOfflineStreamStatus.COMPLETED, st.status)
        val finalText = st.text
        val finalBytes = finalText.toByteArray(Charsets.UTF_8).size
        assertTrue(finalBytes <= EdgeOfflineStreamGuard.MAX_ACCUMULATED_TEXT_BYTES)
        assertEquals(targetBeforeEmoji + 1, finalBytes)
        assertTrue(finalText.endsWith("BZ"))
        for (idx in finalText.indices) {
            val ch = finalText[idx]
            if (Character.isHighSurrogate(ch)) {
                assertTrue("Unpaired high surrogate at $idx", idx + 1 < finalText.length && Character.isLowSurrogate(finalText[idx + 1]))
            }
            if (Character.isLowSurrogate(ch)) {
                assertTrue("Unpaired low surrogate at $idx", idx > 0 && Character.isHighSurrogate(finalText[idx - 1]))
            }
        }
    }
}
