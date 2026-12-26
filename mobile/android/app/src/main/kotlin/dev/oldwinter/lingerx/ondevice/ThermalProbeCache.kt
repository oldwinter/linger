package dev.oldwinter.lingerx.ondevice

import android.os.Looper

/**
 * Thread-safe monotonic TTL cache for thermal/hardware status probes invoked from
 * high-frequency per-token inference HUD callbacks.
 *
 * Prevents repeated binder IPC and `/proc`/`/sys` filesystem reads on every generated token,
 * refuses blocking probes on Android's Main thread, and falls back gracefully on I/O errors.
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
    private val lock = Any()
    private var hasCached: Boolean = false
    private var cachedStatus: String = fallbackStatus
    private var lastProbeMs: Long = 0L

    fun get(): String {
        val safeTtl = ttlMs.coerceAtLeast(0L)
        synchronized(lock) {
            val now = nowMs()
            if (hasCached) {
                val elapsed = now - lastProbeMs
                if (elapsed in 0L until safeTtl) {
                    return cachedStatus
                }
            }
            if (isMainThread()) {
                return if (hasCached) cachedStatus else fallbackStatus
            }
            val measured = runCatching { probe().trim() }
                .getOrNull()
                ?.takeIf { it.isNotEmpty() }
            val resolved = measured ?: if (hasCached) cachedStatus else fallbackStatus
            cachedStatus = resolved
            lastProbeMs = now
            hasCached = true
            return resolved
        }
    }

    fun invalidate() {
        synchronized(lock) {
            hasCached = false
            cachedStatus = fallbackStatus
            lastProbeMs = 0L
        }
    }

    companion object {
        const val DEFAULT_TTL_MS: Long = 2_500L
        const val DEFAULT_FALLBACK_STATUS: String = "nominal"
    }
}
