package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so EdgeOfflineStreamController stays JVM-testable. */
interface EdgeOfflineStreamGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement?): ActionResponseDto
}

object NativeEdgeOfflineStreamGateway : EdgeOfflineStreamGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

/** Snapshot of active workspace identity used to fence live edge stream events. */
data class EdgeStreamWorkspaceContext(
    val scope: String? = null,
    val generation: ULong? = null,
    val isDemoMode: Boolean = false,
)

/**
 * Coordinates workspace-scoped on-device offline emergency streaming (`edge.streamOfflineEmergency`,
 * `edge.cancelOfflineEmergencyStream`, and `edge.stream` events) while keeping
 * `LingerAppViewModel` lean.
 *
 * Lock ordering invariant: `dispatchMutex` (outer, IO-only) -> `stateLock` (leaf, in-memory only).
 * Every Go edge-stream gateway transition is strictly serialized through `dispatchMutex` so
 * reordered coroutines can never supersede a newer stream in Go's single active-stream slot,
 * stopped epochs skip Go completely, and any in-flight superseded start cancels its exact orphan
 * stream ID strictly before a subsequent start enters Go.
 */
class EdgeOfflineStreamController(
    private val scope: CoroutineScope,
    private val gateway: EdgeOfflineStreamGateway = NativeEdgeOfflineStreamGateway,
    private val workspaceProvider: () -> EdgeStreamWorkspaceContext,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    @Suppress("UNUSED_PARAMETER") mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val dispatchMutex = Mutex()
    private val stateLock = Any()
    private val requestEpoch = AtomicLong(0L)
    private val closed = AtomicBoolean(false)
    private val _state = MutableStateFlow(EdgeOfflineStreamState())
    val state: StateFlow<EdgeOfflineStreamState> = _state.asStateFlow()

    fun startStream(question: String, sourceHint: String = "") {
        val cleanQuestion = question.trim()
        if (cleanQuestion.isEmpty()) return
        val cleanHint = sourceHint.trim().lowercase()
        val ws = workspaceProvider()

        val epoch: Long
        val previousStreamToCancel: String?
        synchronized(stateLock) {
            if (closed.get()) return
            epoch = requestEpoch.incrementAndGet()
            val transition = EdgeOfflineStreamGuard.beginStart(
                current = _state.value,
                question = cleanQuestion,
                sourceHint = cleanHint,
                workspaceScope = ws.scope,
                workspaceGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
            _state.value = transition.state
            previousStreamToCancel = transition.streamIdToCancel
        }

        if (!gateway.isActive) {
            synchronized(stateLock) {
                if (!closed.get() && requestEpoch.get() == epoch) {
                    _state.value = EdgeOfflineStreamGuard.failStart(
                        current = _state.value,
                        code = "EDGE_UNAVAILABLE",
                        message = null,
                    )
                }
            }
            return
        }

        scope.launch(ioDispatcher) {
            dispatchMutex.withLock {
                // Cancel any previously active concrete stream ID first so it never leaks even
                // if this start epoch was already stopped or superseded before entering Go.
                if (!previousStreamToCancel.isNullOrBlank()) {
                    dispatchCancelLocked(previousStreamToCancel)
                }

                // Re-check epoch and closed strictly before invoking Go so stopped or superseded
                // epochs never spawn wasted inference or supersede a newer winning stream.
                if (!isActive || closed.get() || requestEpoch.get() != epoch) {
                    return@withLock
                }

                if (!gateway.isActive) {
                    synchronized(stateLock) {
                        if (!closed.get() && requestEpoch.get() == epoch) {
                            _state.value = EdgeOfflineStreamGuard.failStart(
                                current = _state.value,
                                code = "EDGE_UNAVAILABLE",
                                message = null,
                            )
                        }
                    }
                    return@withLock
                }

                val payload = buildJsonObject {
                    put("question", cleanQuestion)
                    if (cleanHint.isNotEmpty()) {
                        put("source_hint", cleanHint)
                    }
                }
                val resp = try {
                    gateway.dispatch("edge.streamOfflineEmergency", payload)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: Throwable) {
                    synchronized(stateLock) {
                        if (!closed.get() && requestEpoch.get() == epoch) {
                            _state.value = EdgeOfflineStreamGuard.failStart(
                                current = _state.value,
                                code = "EDGE_STREAM_FAILED",
                                message = err.message,
                            )
                        }
                    }
                    return@withLock
                }

                val decodedStart = resp.data?.takeIf { resp.ok }?.let { raw ->
                    runCatching { CoreBridgeJson.decodeFromJsonElement<EdgeStreamStartDto>(raw) }.getOrNull()
                }

                var orphanToCancel: String? = null
                var workspaceResetNeeded = false
                synchronized(stateLock) {
                    if (!isActive || closed.get() || requestEpoch.get() != epoch) {
                        // Canceled, closed, or superseded while RPC was in flight: cancel orphan
                        // right here inside dispatchMutex before any newer start can enter Go.
                        orphanToCancel = decodedStart?.streamId?.trim()?.takeIf { it.isNotEmpty() }
                    } else if (!resp.ok) {
                        if (resp.code == "WORKSPACE_CHANGED" || resp.code == "STALE_SCOPE") {
                            workspaceResetNeeded = true
                        } else {
                            _state.value = EdgeOfflineStreamGuard.failStart(
                                current = _state.value,
                                code = resp.code,
                                message = resp.message,
                            )
                        }
                    } else {
                        val startDto = decodedStart ?: EdgeStreamStartDto(accepted = false)
                        val transition = EdgeOfflineStreamGuard.acceptStart(_state.value, startDto)
                        _state.value = transition.state
                        orphanToCancel = transition.streamIdToCancel?.trim()?.takeIf { it.isNotEmpty() }
                    }
                }

                if (workspaceResetNeeded) {
                    val nextWs = workspaceProvider()
                    val resetCancelId: String?
                    synchronized(stateLock) {
                        if (!closed.get() && requestEpoch.get() == epoch) {
                            requestEpoch.incrementAndGet()
                            val transition = EdgeOfflineStreamGuard.resetForWorkspaceChange(
                                current = _state.value,
                                nextScope = nextWs.scope,
                                nextGeneration = nextWs.generation,
                                isDemoMode = nextWs.isDemoMode,
                            )
                            _state.value = transition.state
                            resetCancelId = transition.streamIdToCancel
                        } else {
                            resetCancelId = null
                        }
                    }
                    if (!resetCancelId.isNullOrBlank()) {
                        dispatchCancelLocked(resetCancelId)
                    }
                    return@withLock
                }

                orphanToCancel?.let { dispatchCancelLocked(it) }
            }
        }
    }

    fun stopStream() {
        val idToCancel: String?
        synchronized(stateLock) {
            requestEpoch.incrementAndGet()
            val transition = EdgeOfflineStreamGuard.requestStop(_state.value)
            _state.value = transition.state
            idToCancel = transition.streamIdToCancel
        }
        // Only cancel on Go when a concrete stream_id exists; if still STARTING,
        // the epoch bump ensures queued starts skip Go and in-flight starts cancel their exact orphan.
        if (!idToCancel.isNullOrBlank() && gateway.isActive) {
            dispatchCancelAsync(idToCancel)
        }
    }

    fun retryLastPrompt() {
        if (closed.get()) return
        val cur = _state.value
        if (cur.question.isBlank()) return
        startStream(question = cur.question, sourceHint = cur.sourceHint)
    }

    fun clearResponse() {
        val ws = workspaceProvider()
        val idToCancel: String?
        synchronized(stateLock) {
            requestEpoch.incrementAndGet()
            val transition = EdgeOfflineStreamGuard.resetForWorkspaceChange(
                current = _state.value,
                nextScope = ws.scope,
                nextGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
            _state.value = transition.state
            idToCancel = transition.streamIdToCancel
        }
        if (!idToCancel.isNullOrBlank() && gateway.isActive) {
            dispatchCancelAsync(idToCancel)
        }
    }

    fun resetForScopeChange() {
        val ws = workspaceProvider()
        val idToCancel: String?
        synchronized(stateLock) {
            requestEpoch.incrementAndGet()
            val transition = EdgeOfflineStreamGuard.resetForWorkspaceChange(
                current = _state.value,
                nextScope = ws.scope,
                nextGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
            _state.value = transition.state
            idToCancel = transition.streamIdToCancel
        }
        if (!idToCancel.isNullOrBlank() && gateway.isActive) {
            dispatchCancelAsync(idToCancel)
        }
    }

    fun close() {
        val ws = workspaceProvider()
        val idToCancel: String?
        synchronized(stateLock) {
            if (closed.getAndSet(true)) return
            requestEpoch.incrementAndGet()
            val transition = EdgeOfflineStreamGuard.resetForWorkspaceChange(
                current = _state.value,
                nextScope = ws.scope,
                nextGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
            _state.value = transition.state
            idToCancel = transition.streamIdToCancel
        }
        if (!idToCancel.isNullOrBlank() && gateway.isActive) {
            dispatchCancelAsync(idToCancel)
        }
    }

    fun handleStreamEvent(event: EdgeStreamEventDto) {
        val ws = workspaceProvider()
        synchronized(stateLock) {
            if (closed.get()) return
            _state.value = EdgeOfflineStreamGuard.applyEvent(
                current = _state.value,
                event = event,
                currentScope = ws.scope,
                currentGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
        }
    }

    private fun dispatchCancelLocked(streamId: String) {
        if (!gateway.isActive) return
        val cleanId = streamId.trim()
        if (cleanId.isEmpty()) return
        try {
            gateway.dispatch(
                "edge.cancelOfflineEmergencyStream",
                buildJsonObject { put("stream_id", cleanId) },
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            // Best-effort cancel; never wedge subsequent stream transitions.
        }
    }

    private fun dispatchCancelAsync(streamId: String) {
        if (!gateway.isActive) return
        val cleanId = streamId.trim()
        if (cleanId.isEmpty()) return
        scope.launch(ioDispatcher) {
            dispatchMutex.withLock {
                dispatchCancelLocked(cleanId)
            }
        }
    }
}
