package dev.oldwinter.lingerx.core

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Handover-safe default network tracker.
 *
 * During Wi-Fi <-> Cellular handovers Android delivers `onAvailable(newNet)` before
 * `onLost(oldNet)`. Tracking active networks by identity ensures a late `onLost` for
 * the superseded network never flips an active replacement connection offline.
 */
internal class NetworkHandoverTracker<T : Any> {
    private val networkInternet: LinkedHashMap<T, Boolean> = LinkedHashMap()
    private var lastReportedOnline: Boolean? = null

    val isOnline: Boolean
        get() = networkInternet.values.any { it }

    fun seedInitial(network: T?, hasInternet: Boolean): Boolean? {
        networkInternet.clear()
        if (network != null && hasInternet) {
            networkInternet[network] = true
        }
        return emitIfChanged()
    }

    fun onAvailable(network: T, hasInternet: Boolean = true): Boolean? {
        networkInternet[network] = hasInternet
        return emitIfChanged()
    }

    fun onCapabilitiesChanged(network: T, hasInternet: Boolean): Boolean? {
        if (hasInternet || network in networkInternet) {
            networkInternet[network] = hasInternet
        }
        return emitIfChanged()
    }

    fun onLost(network: T): Boolean? {
        networkInternet.remove(network)
        return emitIfChanged()
    }

    fun onUnavailable(): Boolean? {
        networkInternet.clear()
        return emitIfChanged()
    }

    private fun emitIfChanged(): Boolean? {
        val current = isOnline
        if (lastReportedOnline == current) return null
        lastReportedOnline = current
        return current
    }
}

/** Deduplicated native command produced by [DiscoveryLifecycleGate]. */
internal sealed interface DiscoveryCommand {
    data object NONE : DiscoveryCommand
    data class START(val generation: Long) : DiscoveryCommand
    data object STOP : DiscoveryCommand
}

/**
 * Deduplicating gate for LAN mDNS discovery (`discovery.start` / `discovery.stop`).
 * Discovery runs only while ConnectScreen desires it, native core is ready, and
 * the app is not suspended in the background. A monotonic [startGeneration] ensures
 * stale async start-failure callbacks can never clear a newer start or stopped state.
 */
internal class DiscoveryLifecycleGate {
    private var desiredActive: Boolean = false
    private var nativeReady: Boolean = false
    private var suspended: Boolean = false
    private var dispatchedActive: Boolean = false
    private var startGeneration: Long = 0L

    val isActive: Boolean
        get() = dispatchedActive

    @Synchronized
    fun setDesiredActive(active: Boolean): DiscoveryCommand {
        desiredActive = active
        return reconcile()
    }

    @Synchronized
    fun setNativeReady(ready: Boolean): DiscoveryCommand {
        nativeReady = ready
        return reconcile()
    }

    @Synchronized
    fun setSuspended(isSuspended: Boolean): DiscoveryCommand {
        suspended = isSuspended
        return reconcile()
    }

    @Synchronized
    fun onStartFailed(generation: Long): Boolean {
        if (!dispatchedActive || generation != startGeneration) return false
        dispatchedActive = false
        return true
    }

    @Synchronized
    fun reconcileNow(): DiscoveryCommand = reconcile()

    @Synchronized
    fun reset(): DiscoveryCommand {
        desiredActive = false
        nativeReady = false
        return reconcile()
    }

    private fun reconcile(): DiscoveryCommand {
        val shouldRun = desiredActive && nativeReady && !suspended
        return when {
            shouldRun && !dispatchedActive -> {
                dispatchedActive = true
                startGeneration += 1L
                DiscoveryCommand.START(startGeneration)
            }
            !shouldRun && dispatchedActive -> {
                dispatchedActive = false
                startGeneration += 1L
                DiscoveryCommand.STOP
            }
            else -> DiscoveryCommand.NONE
        }
    }
}

/**
 * Observes Android default network reachability using handover-safe [NetworkHandoverTracker]
 * and invokes [onOnlineChanged] strictly on online/offline transitions.
 */
class NetworkConnectivityObserver(
    appContext: Context,
    private val onOnlineChanged: (Boolean) -> Unit,
) {
    private val context: Context = appContext.applicationContext
    private val connectivityManager: ConnectivityManager? =
        runCatching { context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager }.getOrNull()

    private val lock = Any()
    private val tracker = NetworkHandoverTracker<Network>()
    private val started = AtomicBoolean(false)

    val isCurrentlyOnline: Boolean
        get() = if (connectivityManager == null) true else synchronized(lock) { tracker.isOnline }

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val hasInternet = hasInternetCapability(network)
            val transition = synchronized(lock) { tracker.onAvailable(network, hasInternet) }
            if (transition != null) onOnlineChanged(transition)
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val hasInternet = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            val transition = synchronized(lock) { tracker.onCapabilitiesChanged(network, hasInternet) }
            if (transition != null) onOnlineChanged(transition)
        }

        override fun onLost(network: Network) {
            val transition = synchronized(lock) { tracker.onLost(network) }
            if (transition != null) onOnlineChanged(transition)
        }

        override fun onUnavailable() {
            val transition = synchronized(lock) { tracker.onUnavailable() }
            if (transition != null) onOnlineChanged(transition)
        }
    }

    fun start() {
        if (!started.compareAndSet(false, true)) return
        val cm = connectivityManager ?: run {
            started.set(false)
            return
        }
        val initial = runCatching {
            val active = cm.activeNetwork
            val hasInternet = active != null && hasInternetCapability(active)
            synchronized(lock) { tracker.seedInitial(active, hasInternet) }
        }.getOrNull()
        if (initial != null) onOnlineChanged(initial)

        val registered = runCatching {
            cm.registerDefaultNetworkCallback(callback)
            true
        }.getOrDefault(false)
        if (!registered) {
            started.set(false)
        }
    }

    fun stop() {
        if (!started.compareAndSet(true, false)) return
        runCatching { connectivityManager?.unregisterNetworkCallback(callback) }
    }

    private fun hasInternetCapability(network: Network): Boolean {
        val cm = connectivityManager ?: return true
        return runCatching {
            val caps = cm.getNetworkCapabilities(network)
            caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        }.getOrDefault(true)
    }
}
