package dev.oldwinter.lingerx.ui

import androidx.compose.runtime.Composable
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.HostProfileDto
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.RouteDiagnosticsDto
import dev.oldwinter.lingerx.core.connectBackDestination
import dev.oldwinter.lingerx.core.openLocalChat
import dev.oldwinter.lingerx.core.tryLanUpgrade
import dev.oldwinter.lingerx.resolveSafeBannerErrorMessage
import dev.oldwinter.lingerx.ui.screens.ConnectScreen

internal data class CompanionConnectRouteStatus(
    val activeHost: HostProfileDto?,
    val phase: String,
    val online: Boolean,
    val routeDiagnostics: RouteDiagnosticsDto?,
    val activeRouteTier: String?,
    val activeVia: String?,
    val activeEndpoint: String?,
    val rttMs: Int,
    val relayEncrypted: Boolean,
    val relayHost: String?,
    val staticPublicKeyPinned: Boolean,
    val spkiPinned: Boolean,
)

internal fun buildCompanionConnectRouteStatus(state: LingerUiState): CompanionConnectRouteStatus {
    val connected = state.core.phase == "connected" && state.core.online &&
        (!state.nativeCoreActive || state.core.activeHost != null)
    return CompanionConnectRouteStatus(
        activeHost = state.core.activeHost ?: state.settingsScope.activeHost.takeIf { connected },
        phase = state.core.phase,
        online = state.core.online,
        routeDiagnostics = state.core.routeDiagnostics ?: state.settingsScope.routeDiagnostics.takeIf { connected },
        activeRouteTier = state.core.activeRouteTier,
        activeVia = state.core.activeVia,
        activeEndpoint = state.core.activeEndpoint,
        rttMs = state.core.rttMs,
        relayEncrypted = state.core.relayEncrypted,
        relayHost = state.core.relayHost,
        staticPublicKeyPinned = state.core.staticPublicKeyPinned,
        spkiPinned = state.core.spkiPinned,
    )
}

@Composable
internal fun RenderCompanionConnectDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    isDark: Boolean,
    cameraGranted: Boolean,
    onRequestCameraPermission: () -> Unit,
) {
    val routeStatus = buildCompanionConnectRouteStatus(state)
    ConnectScreen(
        discovered = state.discovered,
        themePref = state.core.prefs.theme,
        languagePref = state.core.prefs.language,
        isDark = isDark,
        busy = state.busy,
        errorMessage = resolveSafeBannerErrorMessage(state),
        relayPendingCode = state.core.relayPendingCode,
        canNavigateBack = state.connectBackDestination() != null,
        pinProbe = state.pinProbe,
        pinProbeBusy = state.pinProbeBusy,
        cameraPermissionGranted = cameraGranted,
        isActiveDestination = state.route is AppRoute.Connect,
        activeHost = routeStatus.activeHost,
        phase = routeStatus.phase,
        online = routeStatus.online,
        routeDiagnostics = routeStatus.routeDiagnostics,
        activeRouteTier = routeStatus.activeRouteTier,
        activeVia = routeStatus.activeVia,
        activeEndpoint = routeStatus.activeEndpoint,
        rttMs = routeStatus.rttMs,
        relayEncrypted = routeStatus.relayEncrypted,
        relayHost = routeStatus.relayHost,
        staticPublicKeyPinned = routeStatus.staticPublicKeyPinned,
        spkiPinned = routeStatus.spkiPinned,
        onTryLanUpgrade = { viewModel.tryLanUpgrade() },
        onNavigateBack = { viewModel.navigateBack() },
        onClearError = { viewModel.clearBannerError() },
        onCancelRelayPairing = { viewModel.cancelRelayPairing() },
        onPairHost = { viewModel.enableDemoAndEnter() },
        onPairWithPin = { url, pin, confirmedFp, allowHttp ->
            viewModel.pairWithPin(url, pin, confirmedFp, allowHttp)
        },
        onProbePin = { url, allowHttp -> viewModel.probePin(url, allowHttp) },
        onClearPinProbe = { viewModel.clearPinProbe() },
        onPairWithUri = { uri, allowHttp ->
            viewModel.pairWithUri(uri, allowHttp)
        },
        onPairWithRelayUri = { uri -> viewModel.pairWithUri(uri, relay = true) },
        onDirectLogin = { url, email, pass, allowHttp ->
            viewModel.loginDirect(url, email, pass, allowHttp)
        },
        onSelectTheme = { viewModel.setThemePreference(it) },
        onSelectLanguage = { viewModel.setLanguagePreference(it) },
        onEnterDemo = { viewModel.enableDemoAndEnter() },
        onOpenLocalChat = { viewModel.openLocalChat(returnTo = AppRoute.Connect) },
        onRequestCameraPermission = onRequestCameraPermission,
        onDecodeQrFrame = { width, height, luma ->
            viewModel.decodeQrFrame(width, height, luma)
        },
        onDiscoveryActiveChange = { active ->
            viewModel.setDiscoveryActive(active)
        },
    )
}
