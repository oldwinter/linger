package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.coroutines.CoroutineContext

class EdgeOfflineStreamGuardTest {

    private object ImmediateDispatcher : CoroutineDispatcher() {
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            block.run()
        }
    }

    private class ManualQueueDispatcher : CoroutineDispatcher() {
        private val queue = ArrayDeque<Runnable>()

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            queue.addLast(block)
        }

        fun drainAll() {
            while (queue.isNotEmpty()) {
                queue.removeFirst().run()
            }
        }
    }

    private class RecordingGateway(
        override var isActive: Boolean = true,
        private val responder: (type: String, payload: JsonElement?) -> ActionResponseDto,
    ) : EdgeOfflineStreamGateway {
        val calls = mutableListOf<Pair<String, JsonElement?>>()

        override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
            calls.add(type to payload)
            return responder(type, payload)
        }
    }

    private fun deltaEvent(
        streamId: String,
        seq: Long,
        delta: String,
        scope: String = "ws_alpha",
        gen: ULong = 7uL,
        engineKind: String = "llama_cpp",
        modelId: String = "qwen2.5-1.5b-instruct",
        fallbackUsed: Boolean = false,
    ) = EdgeStreamEventDto(
        streamId = streamId,
        workspaceScope = scope,
        workspaceGeneration = gen,
        seq = seq,
        phase = "delta",
        delta = delta,
        accumulatedChars = delta.length,
        done = false,
        engineKind = engineKind,
        provider = engineKind,
        modelId = modelId,
        fallbackUsed = fallbackUsed,
    )

    @Test
    fun renderingEveryDeltaReleasesPreviousPrefixesAndRespectsByteCap() {
        val prev = EdgeStreamTextBuffer::class.java.getDeclaredField("prev").apply { isAccessible = true }
        var state = EdgeOfflineStreamState(streamId = "s", status = EdgeOfflineStreamStatus.STREAMING)
        val delta = "0123456789"
        for (seq in 1L..6_500L) {
            state = EdgeOfflineStreamGuard.applyEvent(state, deltaEvent("s", seq, delta), "ws_alpha", 7uL, false)
            val text = state.text
            assertNull(prev.get(state.textBuffer))
            assertEquals(seq.toInt() * 10, text.length)
            assertEquals(text.length, state.textUtf8Bytes)
            if (seq == 4_096L || seq == 6_500L) assertEquals(delta.repeat(seq.toInt()), text)
        }
        assertFalse(state.textTruncated)

        val fill = "x".repeat(16 * 1024)
        for (seq in 6_501L..6_513L) {
            state = EdgeOfflineStreamGuard.applyEvent(state, deltaEvent("s", seq, fill), "ws_alpha", 7uL, false)
        }
        assertTrue(state.textTruncated)
        assertEquals(256 * 1024, state.textUtf8Bytes)
        assertEquals(delta.repeat(6_500) + "x".repeat(256 * 1024 - 65_000), state.text)
        assertNull(prev.get(state.textBuffer))
    }

    @Test
    fun accumulatesDeltasEnforcesMonotonicSeqAndCompletesWithMetadata() {
        val startTx = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Rotate TLS tokens?",
            sourceHint = "memory",
            workspaceScope = "ws_alpha",
            workspaceGeneration = 7uL,
            isDemoMode = false,
        )
        assertNull(startTx.streamIdToCancel)
        assertEquals(EdgeOfflineStreamStatus.STARTING, startTx.state.status)

        var st = EdgeOfflineStreamGuard.acceptStart(
            startTx.state,
            EdgeStreamStartDto(
                streamId = "s_1",
                accepted = true,
                workspaceScope = "ws_alpha",
                workspaceGeneration = 7uL,
            ),
        ).state
        assertEquals(EdgeOfflineStreamStatus.STREAMING, st.status)

        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 1L, "Rotate "), "ws_alpha", 7uL, false)
        // Duplicate seq 1 and out-of-order seq 0 must be dropped.
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 1L, "DUP "), "ws_alpha", 7uL, false)
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 0L, "ZERO "), "ws_alpha", 7uL, false)
        // Stale streamId and wrong workspace/generation must be dropped.
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_other", 2L, "STALE "), "ws_alpha", 7uL, false)
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 2L, "WRONG_WS ", scope = "ws_beta"), "ws_alpha", 7uL, false)
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 2L, "WRONG_GEN ", gen = 8uL), "ws_alpha", 7uL, false)

        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 2L, "Monday [1]."), "ws_alpha", 7uL, false)
        assertEquals("Rotate Monday [1].", st.text)
        assertEquals(2L, st.lastSeq)
        assertFalse(st.usedFallback)
        assertEquals("llama_cpp", st.engineKind)
        assertEquals("qwen2.5-1.5b-instruct", st.modelId)

        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            EdgeStreamEventDto(
                streamId = "s_1",
                workspaceScope = "ws_alpha",
                workspaceGeneration = 7uL,
                seq = 3L,
                phase = "completed",
                accumulatedChars = 18,
                done = true,
                engineKind = "llama_cpp",
                provider = "llama_cpp",
                modelId = "qwen2.5-1.5b-instruct",
                fallbackUsed = false,
                grounded = true,
                citations = listOf(GroundingItemDto(sourceType = "memory", sourceId = "m1", title = "TLS Checklist")),
                handoffMarkdown = "### Handoff",
                latencyMs = 142L,
            ),
            "ws_alpha",
            7uL,
            false,
        )
        assertEquals(EdgeOfflineStreamStatus.COMPLETED, st.status)
        assertFalse(st.isStreaming)
        assertTrue(st.grounded)
        assertEquals(1, st.citations.size)
        assertEquals(142L, st.latencyMs)

        // Late delta after terminal completion must be ignored.
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_1", 4L, " LATE"), "ws_alpha", 7uL, false)
        assertEquals("Rotate Monday [1].", st.text)
    }

    @Test
    fun buffersPreAckEventsAndReplaysInOrderOnAcceptStart() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Fast builtin answer?",
            sourceHint = "",
            workspaceScope = "ws_alpha",
            workspaceGeneration = 3uL,
            isDemoMode = false,
        ).state

        // Events arrive out of order before start RPC returns streamId.
        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            EdgeStreamEventDto(
                streamId = "s_fast",
                workspaceScope = "ws_alpha",
                workspaceGeneration = 3uL,
                seq = 2L,
                phase = "completed",
                done = true,
                engineKind = "builtin",
                provider = "builtin",
                modelId = "builtin",
                fallbackUsed = true,
                grounded = true,
                latencyMs = 8L,
            ),
            "ws_alpha",
            3uL,
            false,
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            deltaEvent(
                "s_fast",
                1L,
                "Cached fallback.",
                scope = "ws_alpha",
                gen = 3uL,
                engineKind = "builtin",
                modelId = "builtin",
                fallbackUsed = true,
            ),
            "ws_alpha",
            3uL,
            false,
        )
        // Unrelated stream buffered before ack must be discarded.
        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            deltaEvent("s_other", 1L, "IGNORE", scope = "ws_alpha", gen = 3uL),
            "ws_alpha",
            3uL,
            false,
        )

        val accepted = EdgeOfflineStreamGuard.acceptStart(
            st,
            EdgeStreamStartDto(
                streamId = "s_fast",
                accepted = true,
                workspaceScope = "ws_alpha",
                workspaceGeneration = 3uL,
            ),
        )
        assertNull(accepted.streamIdToCancel)
        assertEquals(EdgeOfflineStreamStatus.COMPLETED, accepted.state.status)
        assertEquals("Cached fallback.", accepted.state.text)
        assertTrue(accepted.state.usedFallback)
        assertEquals("builtin", accepted.state.engineKind)
    }

    @Test
    fun stopPreservesPartialTextAndWorkspaceResetCancelsAndClears() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Long answer",
            sourceHint = "wiki",
            workspaceScope = "ws_alpha",
            workspaceGeneration = 4uL,
            isDemoMode = false,
        ).state
        st = EdgeOfflineStreamGuard.acceptStart(
            st,
            EdgeStreamStartDto(
                streamId = "s_live",
                accepted = true,
                workspaceScope = "ws_alpha",
                workspaceGeneration = 4uL,
            ),
        ).state
        st = EdgeOfflineStreamGuard.applyEvent(st, deltaEvent("s_live", 1L, "First half ", gen = 4uL), "ws_alpha", 4uL, false)

        val stopped = EdgeOfflineStreamGuard.requestStop(st)
        assertEquals("s_live", stopped.streamIdToCancel)
        assertEquals(EdgeOfflineStreamStatus.CANCELED, stopped.state.status)
        assertTrue(stopped.state.wasCanceled)
        assertEquals("First half ", stopped.state.text)
        assertNull(stopped.state.errorCode)

        // Reset during active stream cancels active stream and clears output.
        val resetTx = EdgeOfflineStreamGuard.resetForWorkspaceChange(
            current = st,
            nextScope = "ws_beta",
            nextGeneration = 9uL,
            isDemoMode = false,
        )
        assertEquals("s_live", resetTx.streamIdToCancel)
        assertEquals(EdgeOfflineStreamStatus.IDLE, resetTx.state.status)
        assertEquals("", resetTx.state.text)
        assertNull(resetTx.state.streamId)
        assertEquals("ws_beta", resetTx.state.workspaceScope)
        assertEquals(9uL, resetTx.state.workspaceGeneration)
    }

    @Test
    fun controllerStreamsStopsRetriesAndCancelsOnScopeChange() {
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            var currentWs = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            var nextId = 0

            val gateway = RecordingGateway { type, _ ->
                when (type) {
                    "edge.streamOfflineEmergency" -> {
                        nextId++
                        val dto = EdgeStreamStartDto(
                            streamId = "stream_$nextId",
                            accepted = true,
                            workspaceScope = currentWs.scope.orEmpty(),
                            workspaceGeneration = currentWs.generation ?: 0uL,
                        )
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(dto)),
                        )
                    }

                    "edge.cancelOfflineEmergencyStream" -> {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                CoreBridgeJson.encodeToString(EdgeStreamCancelDto(canceled = true)),
                            ),
                        )
                    }

                    else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
                }
            }

            val controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { currentWs },
                ioDispatcher = ImmediateDispatcher,
                mainDispatcher = ImmediateDispatcher,
            )

            controller.startStream("Check offline schedule", "routine")
            assertEquals("stream_1", controller.state.value.streamId)
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)

            controller.handleStreamEvent(deltaEvent("stream_1", 1L, "Daily sync ", scope = "ws_1", gen = 2uL))
            assertEquals("Daily sync ", controller.state.value.text)

            controller.stopStream()
            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            assertEquals("Daily sync ", controller.state.value.text)
            assertTrue(gateway.calls.any { it.first == "edge.cancelOfflineEmergencyStream" })

            // Simulate failure then retry.
            controller.retryLastPrompt()
            assertEquals("stream_2", controller.state.value.streamId)
            controller.handleStreamEvent(
                EdgeStreamEventDto(
                    streamId = "stream_2",
                    workspaceScope = "ws_1",
                    workspaceGeneration = 2uL,
                    seq = 1L,
                    phase = "failed",
                    done = true,
                    errorCode = "EDGE_SSE_INCOMPLETE",
                    errorMessage = "truncated",
                ),
            )
            assertEquals(EdgeOfflineStreamStatus.FAILED, controller.state.value.status)
            assertEquals("EDGE_SSE_INCOMPLETE", controller.state.value.errorCode)

            // Start a 3rd stream, then switch workspace: must cancel stream_3 and clear state.
            controller.startStream("After retry")
            assertEquals("stream_3", controller.state.value.streamId)
            currentWs = EdgeStreamWorkspaceContext(scope = "ws_2", generation = 5uL, isDemoMode = false)
            controller.resetForScopeChange()

            assertEquals(EdgeOfflineStreamStatus.IDLE, controller.state.value.status)
            assertEquals("", controller.state.value.text)
            val cancelCall = gateway.calls.last { it.first == "edge.cancelOfflineEmergencyStream" }
            assertEquals("stream_3", (cancelCall.second as? JsonObject)?.get("stream_id")?.jsonPrimitive?.content)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun controllerCancelsOrphanStreamIfStoppedWhileStartRpcInFlight() {
        val ioQueue = ManualQueueDispatcher()
        val mainQueue = ManualQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            lateinit var controller: EdgeOfflineStreamController
            val gateway = RecordingGateway { type, _ ->
                when (type) {
                    "edge.streamOfflineEmergency" -> {
                        // User taps Stop while the start RPC is already executing on IO.
                        controller.stopStream()
                        assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
                        val dto = EdgeStreamStartDto(
                            streamId = "orphan_stream_9",
                            accepted = true,
                            workspaceScope = "ws_1",
                            workspaceGeneration = 2uL,
                        )
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(dto)),
                        )
                    }

                    "edge.cancelOfflineEmergencyStream" -> {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                CoreBridgeJson.encodeToString(EdgeStreamCancelDto(canceled = true)),
                            ),
                        )
                    }

                    else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
                }
            }

            controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioQueue,
                mainDispatcher = mainQueue,
            )

            controller.startStream("Will cancel while start RPC in flight")
            assertEquals(EdgeOfflineStreamStatus.STARTING, controller.state.value.status)

            ioQueue.drainAll()
            mainQueue.drainAll()
            ioQueue.drainAll()

            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
            assertTrue(
                gateway.calls.any { (type, payload) ->
                    type == "edge.cancelOfflineEmergencyStream" &&
                        (payload as? JsonObject)?.get("stream_id")?.jsonPrimitive?.content == "orphan_stream_9"
                },
            )
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun stopWhileStartingNeverDispatchesWildcardCancelAndPreservesSubsequentStreamB() {
        val ioQueue = ManualQueueDispatcher()
        val mainQueue = ManualQueueDispatcher()
        val scope = CoroutineScope(SupervisorJob() + ImmediateDispatcher)
        try {
            val ws = EdgeStreamWorkspaceContext(scope = "ws_1", generation = 2uL, isDemoMode = false)
            lateinit var controller: EdgeOfflineStreamController
            val gateway = RecordingGateway { type, payload ->
                when (type) {
                    "edge.streamOfflineEmergency" -> {
                        val q = (payload as? JsonObject)?.get("question")?.jsonPrimitive?.content.orEmpty()
                        if (q == "Prompt A") {
                            // Stop A while its start RPC is in flight -> ZERO wildcard cancels may run.
                            controller.stopStream()
                            assertEquals(EdgeOfflineStreamStatus.CANCELED, controller.state.value.status)
                            // Queue Prompt B while A still holds the serialized dispatch lock.
                            controller.startStream("Prompt B")
                        }
                        val id = if (q == "Prompt A") "id_A" else "id_B"
                        val dto = EdgeStreamStartDto(
                            streamId = id,
                            accepted = true,
                            workspaceScope = "ws_1",
                            workspaceGeneration = 2uL,
                        )
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(dto)),
                        )
                    }

                    "edge.cancelOfflineEmergencyStream" -> {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                CoreBridgeJson.encodeToString(EdgeStreamCancelDto(canceled = true)),
                            ),
                        )
                    }

                    else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
                }
            }

            controller = EdgeOfflineStreamController(
                scope = scope,
                gateway = gateway,
                workspaceProvider = { ws },
                ioDispatcher = ioQueue,
                mainDispatcher = mainQueue,
            )

            // 1. Start A; draining ioQueue runs A (which triggers stop + queues B), cancels id_A
            // strictly before releasing the dispatch lock, then starts and settles B.
            controller.startStream("Prompt A")
            assertEquals(EdgeOfflineStreamStatus.STARTING, controller.state.value.status)
            ioQueue.drainAll()
            mainQueue.drainAll()
            ioQueue.drainAll()

            assertEquals("id_B", controller.state.value.streamId)
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)

            val callOrder = gateway.calls.map { (type, payload) ->
                val obj = payload as? JsonObject
                when (type) {
                    "edge.streamOfflineEmergency" -> "start:${obj?.get("question")?.jsonPrimitive?.content}"
                    "edge.cancelOfflineEmergencyStream" -> "cancel:${obj?.get("stream_id")?.jsonPrimitive?.content}"
                    else -> type
                }
            }
            assertEquals(
                listOf("start:Prompt A", "cancel:id_A", "start:Prompt B"),
                callOrder,
            )

            // 2. Stream B receives its deltas cleanly.
            controller.handleStreamEvent(deltaEvent("id_B", 1L, "Stream B ", scope = "ws_1", gen = 2uL))
            controller.handleStreamEvent(deltaEvent("id_B", 2L, "healthy.", scope = "ws_1", gen = 2uL))
            assertEquals("Stream B healthy.", controller.state.value.text)
            assertEquals(EdgeOfflineStreamStatus.STREAMING, controller.state.value.status)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun preAckBufferEnforces256KiBByteBudgetAndUtf8SafeFieldCaps() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Stress pre-ack buffer",
            sourceHint = "memory",
            workspaceScope = "ws_cap",
            workspaceGeneration = 5uL,
            isDemoMode = false,
        ).state

        // 4-byte UTF-8 rocket emoji repeated past 16 KiB to verify surrogate-pair-safe truncation.
        val oversizedEmojiDelta = "A".repeat(16 * 1024 - 2) + "\uD83D\uDE80".repeat(200)
        for (seq in 1L..64L) {
            st = EdgeOfflineStreamGuard.applyEvent(
                current = st,
                event = deltaEvent(
                    streamId = "s_cap",
                    seq = seq,
                    delta = oversizedEmojiDelta,
                    scope = "ws_cap",
                    gen = 5uL,
                ),
                currentScope = "ws_cap",
                currentGeneration = 5uL,
                isDemoMode = false,
            )
            assertTrue(
                "pending bytes ${EdgeOfflineStreamGuard.pendingBufferBytes(st)} exceeded 256 KiB at seq $seq",
                EdgeOfflineStreamGuard.pendingBufferBytes(st) <= EdgeOfflineStreamGuard.MAX_PENDING_BYTES,
            )
            assertTrue(EdgeOfflineStreamGuard.pendingBufferCount(st) <= EdgeOfflineStreamGuard.MAX_PENDING_EVENTS)
        }

        // Terminal event with oversized errorMessage, 32 citations (2 KiB fields), and 32 KiB handoff.
        val oversizedField = "X".repeat(2048) + "\uD83D\uDE80".repeat(50)
        val manyCitations = (1..32).map { i ->
            GroundingItemDto(
                sourceType = "memory",
                sourceId = "id_$i",
                title = oversizedField,
                snippet = oversizedField,
                score = 0.9,
                updatedAt = "2026-12-30T00:00:00Z",
            )
        }
        st = EdgeOfflineStreamGuard.applyEvent(
            current = st,
            event = EdgeStreamEventDto(
                streamId = "s_cap",
                workspaceScope = "ws_cap",
                workspaceGeneration = 5uL,
                seq = 65L,
                phase = "completed",
                done = true,
                engineKind = "llama_cpp",
                provider = "llama_cpp",
                modelId = "qwen2.5-1.5b-instruct",
                grounded = true,
                citations = manyCitations,
                handoffMarkdown = "H".repeat(32 * 1024),
                errorMessage = "E".repeat(4096),
                latencyMs = 200L,
            ),
            currentScope = "ws_cap",
            currentGeneration = 5uL,
            isDemoMode = false,
        )
        assertTrue(EdgeOfflineStreamGuard.pendingBufferBytes(st) <= EdgeOfflineStreamGuard.MAX_PENDING_BYTES)
        assertTrue(EdgeOfflineStreamGuard.pendingBufferCount(st) <= EdgeOfflineStreamGuard.MAX_PENDING_EVENTS)

        // Verify direct clampEvent caps on errorMessage + UTF-8/surrogate integrity.
        val clampedFail = EdgeOfflineStreamGuard.clampEvent(
            EdgeStreamEventDto(
                streamId = "s_cap",
                seq = 66L,
                phase = "failed",
                delta = oversizedEmojiDelta,
                errorMessage = "E".repeat(1022) + "\uD83D\uDE80".repeat(20),
                citations = manyCitations,
                handoffMarkdown = "H".repeat(32 * 1024),
            ),
        )
        assertTrue(clampedFail.delta.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_DELTA_BYTES)
        assertFalse(Character.isHighSurrogate(clampedFail.delta.last()))
        assertTrue(clampedFail.errorMessage.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_ERROR_MESSAGE_BYTES)
        assertFalse(Character.isHighSurrogate(clampedFail.errorMessage.last()))
        assertEquals(EdgeOfflineStreamGuard.MAX_CITATIONS, clampedFail.citations.size)
        for (c in clampedFail.citations) {
            assertTrue(c.title.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_CITATION_FIELD_BYTES)
            assertTrue(c.snippet.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_CITATION_FIELD_BYTES)
        }
        assertTrue(clampedFail.handoffMarkdown.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_HANDOFF_BYTES)

        val accepted = EdgeOfflineStreamGuard.acceptStart(
            st,
            EdgeStreamStartDto(
                streamId = "s_cap",
                accepted = true,
                workspaceScope = "ws_cap",
                workspaceGeneration = 5uL,
            ),
        )
        assertEquals(EdgeOfflineStreamStatus.COMPLETED, accepted.state.status)
        assertEquals(0, EdgeOfflineStreamGuard.pendingBufferBytes(accepted.state))
        assertEquals(EdgeOfflineStreamGuard.MAX_CITATIONS, accepted.state.citations.size)
        assertTrue(accepted.state.handoffMarkdown.toByteArray(Charsets.UTF_8).size <= EdgeOfflineStreamGuard.MAX_HANDOFF_BYTES)
    }

    @Test
    fun preAckBufferEvictsGloballyOldestNonTerminalAcrossStreamsParity() {
        var st = EdgeOfflineStreamGuard.beginStart(
            current = EdgeOfflineStreamState(),
            question = "Multi-stream pre-ack parity",
            sourceHint = "memory",
            workspaceScope = "ws_parity",
            workspaceGeneration = 4uL,
            isDemoMode = false,
        ).state

        val zDelta = "Z".repeat(16 * 1024)
        val aDelta = "A".repeat(16 * 1024)
        val mDelta = "M".repeat(16 * 1024)

        // Arrival order: "z" first, then "a", then 14 deltas for "m" pushing total past 256 KiB.
        // Global FIFO eviction MUST evict "z" (globally oldest) first and preserve "a" regardless of key sort order.
        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            deltaEvent("z", 1L, zDelta, scope = "ws_parity", gen = 4uL),
            "ws_parity",
            4uL,
            false,
        )
        st = EdgeOfflineStreamGuard.applyEvent(
            st,
            deltaEvent("a", 1L, aDelta, scope = "ws_parity", gen = 4uL),
            "ws_parity",
            4uL,
            false,
        )
        for (seq in 1L..14L) {
            st = EdgeOfflineStreamGuard.applyEvent(
                st,
                deltaEvent("m", seq, mDelta, scope = "ws_parity", gen = 4uL),
                "ws_parity",
                4uL,
                false,
            )
            assertTrue(EdgeOfflineStreamGuard.pendingBufferBytes(st) <= EdgeOfflineStreamGuard.MAX_PENDING_BYTES)
            assertTrue(EdgeOfflineStreamGuard.pendingBufferCount(st) <= EdgeOfflineStreamGuard.MAX_PENDING_EVENTS)
        }

        val acceptedZ = EdgeOfflineStreamGuard.acceptStart(
            st,
            EdgeStreamStartDto(
                streamId = "z",
                accepted = true,
                workspaceScope = "ws_parity",
                workspaceGeneration = 4uL,
            ),
        )
        assertEquals("", acceptedZ.state.text)

        val acceptedA = EdgeOfflineStreamGuard.acceptStart(
            st,
            EdgeStreamStartDto(
                streamId = "a",
                accepted = true,
                workspaceScope = "ws_parity",
                workspaceGeneration = 4uL,
            ),
        )
        assertEquals(aDelta, acceptedA.state.text)
    }

    @Test
    fun offlineAuthenticatedPartitionAllowsEdgeStreamActions() {
        val offlineState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                workspaceScope = "ws_offline",
                workspaceGeneration = 3uL,
                workspaceVerified = false,
                online = false,
                activeHost = HostProfileDto(
                    id = "host_1",
                    name = "Desk Mac",
                    accountId = "acct_1",
                    tenantId = "ten_1",
                ),
            ),
        )
        assertTrue(offlineState.canAccessContent("edge.streamOfflineEmergency"))
        assertTrue(offlineState.canAccessContent("edge.cancelOfflineEmergencyStream"))
    }
}
