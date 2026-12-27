package dev.oldwinter.lingerx.ondevice

import android.os.Looper
import java.util.concurrent.atomic.AtomicLong

/**
 * Thread-safe monotonic TTL cache for thermal/hardware status probes invoked from
 * high-frequency per-token inference HUD callbacks.
 *
 * Prevents repeated binder IPC and `/proc`/`/sys` filesystem reads on every generated token,
 * serves cache hits and Main-thread reads completely lock-free via an immutable `@Volatile`
 * snapshot (never blocking the UI thread behind a slow background sysfs probe), and falls
 * back gracefully on I/O errors.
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

    private val lock = Any()

    @Volatile
    private var latestSnapshot: CachedThermalSnapshot? = null

    private val invalidationEpoch = AtomicLong(0L)

    fun get(): String {
        val safeTtl = ttlMs.coerceAtLeast(0L)
        val snap = latestSnapshot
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
            val current = latestSnapshot
            val refreshedNow = nowMs()
            if (current != null && (refreshedNow - current.probedAtMs) in 0L until safeTtl) {
                return current.status
            }
            val epochBeforeProbe = invalidationEpoch.get()
            val measured = runCatching { probe().trim() }
                .getOrNull()
                ?.takeIf { it.isNotEmpty() }
            val resolved = measured ?: current?.status ?: fallbackStatus
            if (invalidationEpoch.get() == epochBeforeProbe) {
                latestSnapshot = CachedThermalSnapshot(
                    status = resolved,
                    probedAtMs = refreshedNow,
                )
            }
            return resolved
        }
    }

    fun invalidate() {
        invalidationEpoch.incrementAndGet()
        latestSnapshot = null
    }

    companion object {
        const val DEFAULT_TTL_MS: Long = 2_500L
        const val DEFAULT_FALLBACK_STATUS: String = "nominal"
    }
}
