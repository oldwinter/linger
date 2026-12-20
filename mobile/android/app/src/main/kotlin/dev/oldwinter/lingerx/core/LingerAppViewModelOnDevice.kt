package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.ondevice.LocalSearchSnippet

/**
 * Navigation and local-notes bridge helpers for the native on-device LLM surface,
 * keeping [LingerAppViewModel] minimal while preserving 100% coexistence with desktop hosts.
 */
fun LingerAppViewModel.openLocalChat(returnTo: AppRoute? = null) {
    val current = uiState.value.route
    val backRoute = returnTo ?: when (current) {
        is AppRoute.LocalChat -> current.returnRoute
        is AppRoute.OnDeviceSettings -> current.returnRoute
        else -> current
    }
    setRoute(AppRoute.LocalChat(returnRoute = backRoute))
}

fun LingerAppViewModel.openOnDeviceSettings(returnTo: AppRoute? = null) {
    val current = uiState.value.route
    val backRoute = returnTo ?: when (current) {
        is AppRoute.OnDeviceSettings -> current.returnRoute
        else -> current
    }
    setRoute(AppRoute.OnDeviceSettings(returnRoute = backRoute))
}

internal fun LingerAppViewModel.navigateBackFromOnDeviceRoute(route: AppRoute): Boolean = when (route) {
    is AppRoute.OnDeviceSettings -> {
        val dest = route.returnRoute ?: AppRoute.LocalChat()
        setRoute(dest)
        true
    }
    is AppRoute.LocalChat -> {
        val dest = route.returnRoute ?: if (
            uiState.value.core.isConnected ||
            uiState.value.core.demoMode ||
            uiState.value.core.activeHost != null ||
            uiState.value.settingsScope.hosts.isNotEmpty()
        ) {
            AppRoute.Main(RootTab.ROOMS)
        } else {
            AppRoute.Connect
        }
        setRoute(dest)
        true
    }
    else -> false
}

internal fun LingerAppViewModel.collectCachedLocalSnippets(): List<LocalSearchSnippet> {
    val state = uiState.value
    val out = ArrayList<LocalSearchSnippet>()
    state.roomsScope.rooms.take(20).forEach { room ->
        val preview = room.latestMessage?.rawMessage?.trim().orEmpty()
        if (preview.isNotEmpty()) {
            out += LocalSearchSnippet(
                source = "cached_room",
                title = room.name.ifBlank { room.id },
                text = preview,
            )
        }
    }
    state.libraryDocs.take(20).forEach { doc ->
        val title = doc.title.trim()
        val body = doc.summary.trim().ifBlank { title }
        if (title.isNotEmpty() || body.isNotEmpty()) {
            out += LocalSearchSnippet(
                source = "cached_doc",
                title = title.ifBlank { doc.id },
                text = body,
            )
        }
    }
    return out
}
