package dev.oldwinter.lingerx

import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.RootTab

internal fun resolveNavigationRailTab(route: AppRoute, fallbackTab: RootTab): RootTab = when (route) {
    is AppRoute.Main -> route.tab
    is AppRoute.RoomChat -> route.sourceTab ?: RootTab.ROOMS
    is AppRoute.RoomInspector -> route.returnChat?.sourceTab ?: RootTab.ROOMS
    is AppRoute.LocalChat -> (route.returnRoute as? AppRoute.Main)?.tab ?: RootTab.FEED
    is AppRoute.Helpers, is AppRoute.ArchivedHelpers -> RootTab.MORE
    is AppRoute.HelperDetail -> route.returnRoute?.let { resolveNavigationRailTab(it, fallbackTab) } ?: RootTab.MORE
    is AppRoute.RunWatch -> route.returnChat?.sourceTab ?: if (route.fromChat) RootTab.ROOMS else RootTab.LIVE
    is AppRoute.Terminals -> if (fallbackTab == RootTab.MORE) RootTab.MORE else RootTab.LIVE
    is AppRoute.TerminalDetail -> route.returnTab ?: if (fallbackTab == RootTab.MORE) RootTab.MORE else RootTab.LIVE
    is AppRoute.DocumentReader -> when (val ret = route.returnRoute) {
        is AppRoute.Main -> ret.tab
        is AppRoute.RoomInspector, is AppRoute.RoomChat -> resolveNavigationRailTab(ret, fallbackTab)
        else -> RootTab.LIBRARY
    }
    is AppRoute.SettingsDetail -> route.returnTab
    is AppRoute.OnDeviceSettings, is AppRoute.Briefing, is AppRoute.WorldRadio, is AppRoute.PinnedCards, is AppRoute.PersonalPulse, is AppRoute.VoiceVocabulary, is AppRoute.Workspace -> RootTab.MORE
    is AppRoute.Search -> route.returnTab
    is AppRoute.Connect, is AppRoute.Voice -> fallbackTab
}

internal enum class FoldableShellKind {
    IMMERSIVE,
    ROOMS_TWO_PANE,
    MORE_TWO_PANE,
    TERMINALS_TWO_PANE,
    LIVE_RUN_TWO_PANE,
    LIBRARY_DOC_TWO_PANE,
    HELPERS_TWO_PANE,
    SINGLE_PANE,
}

internal fun resolveFoldableShellKind(route: AppRoute, supportsTwoPane: Boolean): FoldableShellKind {
    if (route is AppRoute.Connect || route is AppRoute.Voice) return FoldableShellKind.IMMERSIVE
    if (route is AppRoute.LocalChat || route is AppRoute.OnDeviceSettings) {
        val fromConnect = (route as? AppRoute.LocalChat)?.returnRoute is AppRoute.Connect ||
            (route as? AppRoute.OnDeviceSettings)?.returnRoute is AppRoute.Connect
        return if (fromConnect) FoldableShellKind.IMMERSIVE else FoldableShellKind.SINGLE_PANE
    }
    if (!supportsTwoPane) return FoldableShellKind.SINGLE_PANE
    val chat = when (route) {
        is AppRoute.RoomChat -> route
        is AppRoute.RoomInspector -> route.returnChat
        is AppRoute.RunWatch -> route.returnChat
        else -> null
    }
    if (chat?.sourceTab != null && chat.sourceTab != RootTab.ROOMS ||
        route is AppRoute.SettingsDetail && route.returnTab == RootTab.PREFERENCES ||
        route is AppRoute.TerminalDetail && route.returnTab == RootTab.FEED ||
        route is AppRoute.HelperDetail && route.returnRoute != null
    ) return FoldableShellKind.SINGLE_PANE
    return when (route) {
        is AppRoute.Main -> when (route.tab) {
            RootTab.ROOMS -> FoldableShellKind.ROOMS_TWO_PANE
            RootTab.MORE -> FoldableShellKind.MORE_TWO_PANE
            else -> FoldableShellKind.SINGLE_PANE
        }
        is AppRoute.RoomChat, is AppRoute.RoomInspector -> FoldableShellKind.ROOMS_TWO_PANE
        is AppRoute.RunWatch -> if (route.fromChat) FoldableShellKind.ROOMS_TWO_PANE else FoldableShellKind.LIVE_RUN_TWO_PANE
        is AppRoute.SettingsDetail -> FoldableShellKind.MORE_TWO_PANE
        is AppRoute.Terminals, is AppRoute.TerminalDetail -> FoldableShellKind.TERMINALS_TWO_PANE
        is AppRoute.Helpers, is AppRoute.HelperDetail -> FoldableShellKind.HELPERS_TWO_PANE
        is AppRoute.DocumentReader -> {
            val ret = route.returnRoute
            if (ret == null || (ret is AppRoute.Main && ret.tab == RootTab.LIBRARY)) {
                FoldableShellKind.LIBRARY_DOC_TWO_PANE
            } else {
                FoldableShellKind.SINGLE_PANE
            }
        }
        else -> FoldableShellKind.SINGLE_PANE
    }
}
