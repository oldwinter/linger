package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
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
 */
class EdgeOfflineStreamController(
    private val scope: CoroutineScope,
    private val gateway: EdgeOfflineStreamGateway = NativeEdgeOfflineStreamGateway,
    private val workspaceProvider: () -> EdgeStreamWorkspaceContext,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val stateLock = Any()
    private val requestEpoch = AtomicLong(0L)
    private val _state = MutableStateFlow(EdgeOfflineStreamState())
    val state: StateFlow<EdgeOfflineStreamState> = _state.asStateFlow()

    fun startStream(question: String, sourceHint: String = "") {
        val cleanQuestion = question.trim()
        if (cleanQuestion.isEmpty()) return
        val ws = workspaceProvider()
        val epoch = requestEpoch.incrementAndGet()

        val previousStreamToCancel: String?
        synchronized(stateLock) {
            val transition = EdgeOfflineStreamGuard.beginStart(
                current = _state.value,
                question = cleanQuestion,
                sourceHint = sourceHint,
                workspaceScope = ws.scope,
                workspaceGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
            _state.value = transition.state
            previousStreamToCancel = transition.streamIdToCancel
        }

        if (!gateway.isActive) {
            synchronized(stateLock) {
                if (requestEpoch.get() == epoch) {
                    _state.value = EdgeOfflineStreamGuard.failStart(
                        current = _state.value,
                        code = "EDGE_UNAVAILABLE",
                        message = null,
                    )
                }
            }
            return
        }

        val cleanHint = sourceHint.trim().lowercase()
        scope.launch(ioDispatcher) {
            if (!previousStreamToCancel.isNullOrBlank()) {
                gateway.dispatch(
                    "edge.cancelOfflineEmergencyStream",
                    buildJsonObject { put("stream_id", previousStreamToCancel) },
                )
            }
            val payload = buildJsonObject {
                put("question", cleanQuestion)
                if (cleanHint.isNotEmpty()) {
                    put("source_hint", cleanHint)
                }
            }
            val resp = gateway.dispatch("edge.streamOfflineEmergency", payload)
            withContext(mainDispatcher) {
                if (requestEpoch.get() != epoch) {
                    // Canceled or superseded while RPC was in-flight: cancel any orphan stream.
                    val orphanId = resp.data?.takeIf { resp.ok }?.let { raw ->
                        runCatching { CoreBridgeJson.decodeFromJsonElement<EdgeStreamStartDto>(raw) }
                            .getOrNull()
                            ?.streamId
                            ?.takeIf { it.isNotBlank() }
                    }
                    if (orphanId != null) {
                        dispatchCancelAsync(orphanId)
                    }
                    return@withContext
                }
                if (!resp.ok) {
                    if (resp.code == "WORKSPACE_CHANGED" || resp.code == "STALE_SCOPE") {
                        resetForScopeChange()
                        return@withContext
                    }
                    synchronized(stateLock) {
                        _state.value = EdgeOfflineStreamGuard.failStart(
                            current = _state.value,
                            code = resp.code,
                            message = resp.message,
                        )
                    }
                    return@withContext
                }
                val startDto = resp.data?.let { raw ->
                    runCatching { CoreBridgeJson.decodeFromJsonElement<EdgeStreamStartDto>(raw) }.getOrNull()
                } ?: EdgeStreamStartDto(accepted = false)

                val orphanToCancel: String?
                synchronized(stateLock) {
                    val transition = EdgeOfflineStreamGuard.acceptStart(_state.value, startDto)
                    _state.value = transition.state
                    orphanToCancel = transition.streamIdToCancel
                }
                if (!orphanToCancel.isNullOrBlank()) {
                    dispatchCancelAsync(orphanToCancel)
                }
            }
        }
    }

    fun stopStream() {
        requestEpoch.incrementAndGet()
        val idToCancel: String?
        synchronized(stateLock) {
            val transition = EdgeOfflineStreamGuard.requestStop(_state.value)
            _state.value = transition.state
            idToCancel = transition.streamIdToCancel
        }
        // Only cancel on Go when a concrete stream_id exists; if still STARTING,
        // the epoch bump ensures any delayed start response cancels its own orphan stream_id.
        if (!idToCancel.isNullOrBlank() && gateway.isActive) {
            dispatchCancelAsync(idToCancel)
        }
    }

    fun retryLastPrompt() {
        val cur = _state.value
        if (cur.question.isBlank()) return
        startStream(question = cur.question, sourceHint = cur.sourceHint)
    }

    fun clearResponse() {
        val ws = workspaceProvider()
        requestEpoch.incrementAndGet()
        val idToCancel: String?
        synchronized(stateLock) {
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
        requestEpoch.incrementAndGet()
        val idToCancel: String?
        synchronized(stateLock) {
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
            _state.value = EdgeOfflineStreamGuard.applyEvent(
                current = _state.value,
                event = event,
                currentScope = ws.scope,
                currentGeneration = ws.generation,
                isDemoMode = ws.isDemoMode,
            )
        }
    }

    private fun dispatchCancelAsync(streamId: String) {
        if (!gateway.isActive) return
        val cleanId = streamId.trim()
        if (cleanId.isEmpty()) return
        scope.launch(ioDispatcher) {
            gateway.dispatch(
                "edge.cancelOfflineEmergencyStream",
                buildJsonObject { put("stream_id", cleanId) },
            )
        }
    }
}
