package dev.oldwinter.lingerx.core

import androidx.lifecycle.viewModelScope
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.serialization.json.decodeFromJsonElement

internal fun LingerAppViewModel.handleRouteChangedEvent(event: EventEnvelopeDto) {
    val routeEv = event.data?.let {
        runCatching { CoreBridgeJson.decodeFromJsonElement<RouteEventDto>(it) }.getOrNull()
    }
    if (routeEv != null && routeEv.kind == "upgrade" && routeEv.reason == "try_lan_upgrade") {
        val rtt = routeEv.rttMs.toInt().coerceAtLeast(0)
        showToast(localizedAppContext().getString(R.string.route_lan_upgraded_toast, rtt))
    }
    viewModelScope.launch(Dispatchers.IO) {
        refreshScopes(listOf("core", "settings"))
    }
}

fun LingerAppViewModel.tryLanUpgrade() {
    val st = uiState.value
    if (!st.nativeCoreActive) return
    viewModelScope.launch(Dispatchers.IO) {
        val resp = CoreBridge.dispatch("host.tryLanUpgrade", null)
        refreshScopes(listOf("core", "settings"))
        if (!resp.ok) {
            val err = sanitizeCoreErrorMessage(resp.message)
            if (!err.isNullOrBlank()) {
                showToast(err, isError = true)
            }
            return@launch
        }
        val result = decodeTryLanUpgradeResult(resp.data)
        if (result?.upgraded == true) {
            val rtt = result.routeDiagnostics.rttMs.toInt().coerceAtLeast(0)
            showToast(localizedAppContext().getString(R.string.route_lan_upgraded_toast, rtt))
        } else {
            showToast(localizedAppContext().getString(R.string.route_lan_not_available_toast))
        }
    }
}
