package dev.oldwinter.lingerx.core

import androidx.annotation.MainThread
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * Media and its UI have one writer (Main). Native calls address the current Go
 * client, so a prepared session must be returned to that client before replacing
 * it. This lane outlives a cancelled viewModelScope just long enough to do that.
 * Main never waits for a lock or runs bridge calls.
 */
internal class VoiceClient(
    private val disconnect: () -> Unit,
    private val release: (LingerUiState) -> Unit,
    private val main: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val io: CoroutineDispatcher = Dispatchers.IO,
) {
    private val cleanup = CoroutineScope(SupervisorJob() + io)
    private val client = Mutex()
    private data class Lease(val attempt: Long, val owner: LingerUiState)
    private var lease: Lease? = null // only under client, on IO
    @Volatile private var reboundOwner: Pair<VoicePreparedSessionDto, LingerUiState>? = null

    @Volatile var generation = 0L
        private set
    @Volatile private var closed = false
    private var changes = 0

    suspend fun <T> start(block: () -> T): T? = withContext(io) {
        client.withLock { if (closed) null else block() }
    }

    @MainThread
    fun begin(): Long? = if (closed || changes != 0) null else ++generation

    @MainThread
    fun current(attempt: Long) = attempt == generation && !closed && changes == 0

    private fun effectiveLeaseOwner(active: Lease): LingerUiState {
        val rebound = reboundOwner
        val activeSession = active.owner.activeVoiceSession
        if (rebound != null && activeSession != null && rebound.first === activeSession &&
            LockedVoiceContinuationPolicy.matchesOriginalOwner(
                origin = active.owner.identityKey(),
                candidate = rebound.second.identityKey(),
            )
        ) {
            return rebound.second.copy(activeVoiceSession = activeSession)
        }
        return active.owner
    }

    /**
     * Rebinds the active voice lease to a newly verified same-owner workspace generation
     * (e.g. G7 -> G9 after biometric unlock) so subsequent `voice.endSession` and
     * `voice.refreshToken` carry the updated generation without crossing accounts/hosts.
     */
    @MainThread
    fun rebindOwner(session: VoicePreparedSessionDto, newOwner: LingerUiState) {
        if (closed) return
        reboundOwner = session to newOwner
    }

    private fun drain() {
        val previous = lease ?: return
        val owner = effectiveLeaseOwner(previous)
        lease = null
        reboundOwner = null
        try {
            release(owner)
        } catch (_: Exception) {
            // Best-effort once. A retry might target the next client.
        }
    }

    @MainThread
    fun endCall() {
        disconnect()
        retire()
    }

    @MainThread
    fun retire() {
        val cutoff = ++generation
        cleanup.launch {
            client.withLock { if (lease?.let { it.attempt < cutoff } == true) drain() }
        }
    }

    @MainThread
    fun prepare(
        attempt: Long,
        origin: LingerUiState,
        request: () -> VoicePreparedSessionDto?,
        deliver: (VoicePreparedSessionDto?) -> Boolean,
    ) {
        cleanup.launch {
            client.withLock {
                if (closed || generation != attempt) return@withLock
                drain()
                if (closed || generation != attempt) return@withLock
                val session = try {
                    request()
                } catch (_: Exception) {
                    null
                }
                if (session != null && !session.demo && !session.sessionId.isNullOrBlank()) {
                    lease = Lease(attempt, origin.copy(activeVoiceSession = session))
                }
                var accepted = false
                try {
                    accepted = withContext(main) { current(attempt) && deliver(session) && current(attempt) }
                } finally {
                    if (!accepted) drain()
                }
            }
        }
    }

    suspend fun refresh(
        session: VoicePreparedSessionDto,
        request: () -> VoiceConnectionCredentialDto?,
    ) = refreshWithOwner(session) { request() }

    suspend fun refreshWithOwner(
        session: VoicePreparedSessionDto,
        request: (LingerUiState) -> VoiceConnectionCredentialDto?,
    ) = withContext(io) {
        client.withLock {
            val active = lease
            if (!closed && active?.attempt == generation && active.owner.activeVoiceSession === session) {
                request(effectiveLeaseOwner(active))
            } else {
                null
            }
        }
    }

    // All switch paths stay closed to new calls until their snapshot is published,
    // including failed switches and overlapping attempts to reconnect.
    suspend fun change(block: () -> Unit) = withContext(main) {
        if (closed) return@withContext
        changes++
        try {
            endCall()
            withContext(io + NonCancellable) {
                client.withLock {
                    drain()
                    if (!closed) block()
                }
            }
        } finally {
            changes--
        }
    }

    @MainThread
    fun close(stop: suspend () -> Unit): Job {
        check(!closed)
        closed = true
        generation++
        disconnect()
        return cleanup.launch {
            try {
                client.withLock {
                    try {
                        drain()
                    } finally {
                        stop()
                    }
                }
            } finally {
                cleanup.cancel()
            }
        }
    }
}

internal fun LingerUiState.canMinimizeVoice(media: VoiceLiveState): Boolean {
    val active = activeVoiceSession ?: return false
    return active.allowed && media.sessionId == active.sessionId &&
        (media.phase == VoiceSessionPhase.CONNECTED || media.phase == VoiceSessionPhase.CONNECTING ||
            media.phase == VoiceSessionPhase.RECONNECTING)
}
