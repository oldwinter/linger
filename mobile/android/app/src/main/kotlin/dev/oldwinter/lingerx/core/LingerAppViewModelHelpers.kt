package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement

/**
 * Navigation and snapshot extensions for the novice-facing My Helpers surface,
 * keeping [LingerAppViewModel] focused on core lifecycle and multi-host session management.
 */
fun LingerAppViewModel.openHelpers() {
    setRoute(AppRoute.Helpers)
    helpers.loadHelpers(refresh = false)
}

fun LingerAppViewModel.openHelperDetail(helperId: String, fromArchived: Boolean = false) {
    val clean = helperId.trim()
    if (clean.isEmpty()) return
    setRoute(AppRoute.HelperDetail(helperId = clean, fromArchived = fromArchived))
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
        is DeepLinkDestination.Pair -> pairWithUri(uri)
        is DeepLinkDestination.Room -> openRoom(dest.roomId)
        is DeepLinkDestination.Approvals -> setRoute(AppRoute.Main(RootTab.LIVE))
        is DeepLinkDestination.Helpers -> openHelpers()
        is DeepLinkDestination.Helper -> openHelperDetail(dest.helperId)
        DeepLinkDestination.None -> Unit
    }
}

internal fun LingerAppViewModel.navigateBackFromHelpersRoute(route: AppRoute): Boolean = when (route) {
    is AppRoute.HelperDetail -> {
        setRoute(if (route.fromArchived) AppRoute.ArchivedHelpers else AppRoute.Helpers)
        true
    }
    is AppRoute.ArchivedHelpers -> {
        setRoute(AppRoute.Helpers)
        true
    }
    is AppRoute.Helpers -> {
        setRoute(AppRoute.Main(RootTab.ROOMS))
        true
    }
    else -> false
}
