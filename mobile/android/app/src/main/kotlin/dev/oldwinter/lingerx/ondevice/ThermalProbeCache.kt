package dev.oldwinter.lingerx.ondevice

import android.os.Looper
import java.util.concurrent.atomic.AtomicReference

/**
 * Thread-safe monotonic TTL cache for thermal/hardware status probes invoked from
 * high-frequency per-token inference HUD callbacks.
 *
 * Prevents repeated binder IPC and `/proc`/`/sys` filesystem reads on every generated token,
 * serves cache hits and Main-thread reads completely lock-free via an immutable
 * [AtomicReference] snapshot (never blocking the UI thread behind a slow background sysfs
 * probe), publishes updates atomically via CAS so concurrent [invalidate] can never be
 * overwritten by a stale probe, and falls back gracefully on I/O errors.
 */
class ThermalProbeCache(
    private val ttlMs: Long = DEFAULT_TTL_MS,
    private val fallbackStatus: String = DEFAULT_FALLBACK_STATUS,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val isMainThread: () -> Boolean = {
        runCatching { Looper.myLooper() == Looper.getMainLooper() }.getOrDefault(false)
    },
    private val probe: () -> String,
) {
    private data class CachedThermalSnapshot(
        val status: String,
        val probedAtMs: Long,
    )

    private data class VersionedSnapshot(
        val epoch: Long,
        val snapshot: CachedThermalSnapshot?,
    )

    private val lock = Any()
    private val state = AtomicReference(VersionedSnapshot(epoch = 0L, snapshot = null))

    fun get(): String {
        val safeTtl = ttlMs.coerceAtLeast(0L)
        val snap = state.get().snapshot
        val now = nowMs()
        if (snap != null && (now - snap.probedAtMs) in 0L until safeTtl) {
            return snap.status
        }
        // Main-thread calls MUST remain completely lock-free so a slow background sysfs
        // probe holding `lock` never stalls UI frame rendering.
        if (isMainThread()) {
            return snap?.status ?: fallbackStatus
        }
        synchronized(lock) {
            val observed = state.get()
            val current = observed.snapshot
            val refreshedNow = nowMs()
            if (current != null && (refreshedNow - current.probedAtMs) in 0L until safeTtl) {
                return current.status
            }
            val measured = runCatching { probe().trim() }
                .getOrNull()
                ?.takeIf { it.isNotEmpty() }
            val resolved = measured ?: current?.status ?: fallbackStatus
            val updated = VersionedSnapshot(
                epoch = observed.epoch,
                snapshot = CachedThermalSnapshot(
                    status = resolved,
                    probedAtMs = refreshedNow,
                ),
            )
            // Atomic CAS ensures an invalidate() racing between probe() and publish never
            // resurrects a stale pre-invalidation snapshot.
            state.compareAndSet(observed, updated)
            return resolved
        }
    }

    fun invalidate() {
        while (true) {
            val cur = state.get()
            val next = VersionedSnapshot(epoch = cur.epoch + 1L, snapshot = null)
            if (state.compareAndSet(cur, next)) return
        }
    }

    companion object {
        const val DEFAULT_TTL_MS: Long = 2_500L
        const val DEFAULT_FALLBACK_STATUS: String = "nominal"
    }
}
