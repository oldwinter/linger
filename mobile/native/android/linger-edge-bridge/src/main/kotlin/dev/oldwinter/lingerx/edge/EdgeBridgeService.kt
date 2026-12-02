package dev.oldwinter.lingerx.edge

import android.content.ComponentCallbacks2
import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.io.Closeable
import java.security.SecureRandom
import java.util.Base64

/**
 * Android lifecycle coordinator that starts and stops the loopback LiteRT bridge
 * cleanly across foreground/background and low-memory transitions.
 *
 * Host activities or ProcessLifecycleOwner can attach this observer directly, or
 * call [onForeground] / [onBackground] / [onTrimMemory] / [destroy] manually.
 */
class EdgeBridgeService(
    context: Context,
    private val backend: LiteRTBackend,
    port: Int = EdgeLoopbackServer.DEFAULT_PORT,
    maxMemoryLimitMb: Int = 1024,
    minBatteryPercent: Int = 20,
    enableBearerToken: Boolean = true,
    private val unloadModelOnBackground: Boolean = false
) : DefaultLifecycleObserver, Closeable {

    private val guardrails = DeviceGuardrails(
        context = context.applicationContext,
        maxMemoryLimitMb = maxMemoryLimitMb,
        minBatteryPercent = minBatteryPercent
    )

    val bearerToken: String? = if (enableBearerToken) generateProcessToken() else null

    private val server = EdgeLoopbackServer(
        backend = backend,
        guardrailProvider = guardrails,
        config = EdgeLoopbackServer.Config(
            port = port,
            bearerToken = bearerToken
        )
    )

    /** Active loopback bridge URL (e.g. "http://127.0.0.1:11437"), or null while stopped. */
    val bridgeUrl: String?
        get() = server.baseUrl

    /** Active bound local port, or 0 while stopped. */
    val listeningPort: Int
        get() = server.listeningPort

    /** True while the loopback HTTP listener is active. */
    val isRunning: Boolean
        get() = server.isRunning

    /** Starts the loopback server when the app enters the foreground. */
    @Synchronized
    fun onForeground(): Int {
        val bound = server.start()
        return bound
    }

    /** Stops the loopback server cleanly when the app moves to the background. */
    @Synchronized
    fun onBackground() {
        server.stop()
        if (unloadModelOnBackground) {
            backend.close()
        }
    }

    /** Releases loaded LiteRT model handles under OS memory pressure. */
    @Synchronized
    fun onLowMemory() {
        backend.close()
    }

    /** Responds to Android ComponentCallbacks2 memory trim levels cleanly. */
    @Synchronized
    fun onTrimMemory(level: Int) {
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            backend.close()
        }
    }

    /** Stops the loopback server and releases all backend native handles. */
    @Synchronized
    fun destroy() {
        server.stop()
        backend.close()
    }

    override fun close() {
        destroy()
    }

    override fun onStart(owner: LifecycleOwner) {
        onForeground()
    }

    override fun onStop(owner: LifecycleOwner) {
        onBackground()
    }

    companion object {
        private fun generateProcessToken(): String {
            val bytes = ByteArray(24)
            SecureRandom().nextBytes(bytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }
    }
}
