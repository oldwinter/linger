package dev.oldwinter.lingerx.core

import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

/**
 * Navigation and snapshot extensions for the novice-facing My Helpers surface,
 * keeping [LingerAppViewModel] focused on core lifecycle and multi-host session management.
 */
fun LingerAppViewModel.openHelpers() {
    setRoute(AppRoute.Helpers)
    helpers.loadHelpers(refresh = false)
}

fun LingerAppViewModel.openHelperDetail(helperId: String, fromArchived: Boolean = false, returnRoute: AppRoute? = null) {
    val clean = helperId.trim()
    if (clean.isEmpty()) return
    setRoute(AppRoute.HelperDetail(helperId = clean, fromArchived = fromArchived, returnRoute = returnRoute))
    helpers.loadDetail(clean, refresh = false)
}

fun LingerAppViewModel.openArchivedHelpers() {
    setRoute(AppRoute.ArchivedHelpers)
    helpers.loadHelpers(refresh = false)
}

internal fun LingerAppViewModel.applyHelpersSnapshotElement(el: JsonElement?) {
    if (el == null) return
    runCatching { CoreBridgeJson.decodeFromJsonElement<HelpersScopeDto>(el) }
        .onSuccess { scope -> helpers.applySnapshotScope(scope) }
}

internal fun LingerAppViewModel.routeDeepLinkUri(uri: String) {
    when (val dest = DeepLinkRoutes.resolve(uri)) {
        is DeepLinkDestination.Pair -> requestExternalPairConfirmation(uri)
        is DeepLinkDestination.Rooms -> selectTab(RootTab.ROOMS)
        is DeepLinkDestination.Room -> openRoom(dest.roomId)
        is DeepLinkDestination.Approvals -> openApprovalsTab(
            decisionId = DeepLinkRoutes.extractApprovalDecisionId(uri),
            roomId = DeepLinkRoutes.extractQueryParams(uri, "room_id")
                .firstOrNull(NotificationActionPolicy::isValidEntityId),
        )
        is DeepLinkDestination.Helpers -> openHelpers()
        is DeepLinkDestination.Helper -> openHelperDetail(dest.helperId)
        DeepLinkDestination.None -> Unit
    }
}

internal fun LingerAppViewModel.navigateBackFromHelpersRoute(route: AppRoute): Boolean = when (route) {
    is AppRoute.HelperDetail -> {
        setRoute(route.returnRoute ?: if (route.fromArchived) AppRoute.ArchivedHelpers else AppRoute.Helpers)
        true
    }
    is AppRoute.ArchivedHelpers -> {
        setRoute(AppRoute.Helpers)
        true
    }
    is AppRoute.Helpers -> {
        selectTab(RootTab.MORE)
        true
    }
    else -> false
}

/**
 * Syncs push notification preferences to Go CoreBridge immediately after the user
 * grants Android 13+ POST_NOTIFICATIONS from the post-pairing onboarding card.
 */
fun LingerAppViewModel.enablePushAlertsAfterPermission(enabledToast: String = "") {
    val snapshot = uiState.value
    if (!snapshot.nativeCoreActive || snapshot.core.demoMode) {
        if (enabledToast.isNotBlank()) showToast(enabledToast)
        return
    }
    val hostId = snapshot.core.activeHost?.id.orEmpty()
    val visit = CoreBridge.capture("push.configure") ?: return
    viewModelScope.launch(Dispatchers.IO) {
        val payload = buildJsonObject {
            if (hostId.isNotBlank()) put("host_id", hostId)
            put("enabled", true)
            put("replies", true)
            put("decisions", true)
            put("when_active", false)
        }
        val resp = CoreBridge.dispatch(visit, "push.configure", payload)
        withContext(Dispatchers.Main) {
            refreshSettingsScope()
            if (resp.ok && enabledToast.isNotBlank()) {
                showToast(enabledToast)
            }
        }
    }
}
