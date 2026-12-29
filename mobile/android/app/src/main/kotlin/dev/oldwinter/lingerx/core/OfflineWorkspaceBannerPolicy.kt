package dev.oldwinter.lingerx.core

import java.util.Locale

enum class OfflineWorkspaceBannerMode {
    RECONNECTING,
    OFFLINE,
}

data class OfflineWorkspaceBannerState(
    val hostName: String,
    val mode: OfflineWorkspaceBannerMode,
    val reconnectLoading: Boolean,
    val reconnectEnabled: Boolean,
    val errorHint: String? = null,
)

private val OFFLINE_RECONNECTING_PHASES: Set<String> = setOf("connecting", "reconnecting")
private val OFFLINE_DISCONNECTED_PHASES: Set<String> = setOf("disconnected", "offline")
private val OFFLINE_EXCLUDED_PHASES: Set<String> = setOf("expired", "revoked")

private val SECRET_OR_CREDENTIAL_RE = Regex(
    """(?i)(?:\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{6,}|(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|set-cookie|x-api-key|session[_-]?id)\s*[:=]|-----BEGIN\s+[A-Z ]*KEY-----|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\b(?:sk-|ghp_|gho_|ghu_|glpat-|xox[baprs]-|lingertok_)[A-Za-z0-9_-]+)""",
)
private val RAW_URL_OR_SCHEME_RE = Regex(
    """(?i)\b(?:https?|wss?|lingerx?)://\S+""",
)
private val RAW_IPV4_RE = Regex(
    """\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b""",
)
private val LOCAL_PATH_RE = Regex(
    """(?:^|\s)(?:/(?:Users|home|var|data|etc|tmp|private|storage)/\S+|[A-Za-z]:\\\S+)""",
)
private val WHITESPACE_RUN_RE = Regex("""\s+""")

private const val MAX_OFFLINE_HINT_CHARS = 120

/**
 * Pure route eligibility check matching `SessionExpiredRecoveryBanner` while also
 * excluding onboarding-scoped local-AI routes that return to `AppRoute.Connect`.
 */
internal fun isOfflineWorkspaceBannerRoute(route: AppRoute): Boolean = when (route) {
    is AppRoute.Connect, is AppRoute.Voice -> false
    is AppRoute.LocalChat -> route.returnRoute !is AppRoute.Connect
    is AppRoute.OnDeviceSettings -> route.returnRoute !is AppRoute.Connect
    else -> true
}

/**
 * Sanitizes an optional connection error hint for the global offline banner.
 * Fails closed (`null`) whenever the text contains credentials, tokens, raw URLs,
 * raw IPv4 endpoints, or local filesystem paths so transport internals never leak to UI.
 */
fun sanitizeOfflineBannerErrorHint(raw: String?): String? {
    val cleaned = sanitizeCoreErrorMessage(raw)
        ?.replace(WHITESPACE_RUN_RE, " ")
        ?.trim()
        .orEmpty()
    if (cleaned.isEmpty()) return null
    if (SECRET_OR_CREDENTIAL_RE.containsMatchIn(cleaned)) return null
    if (RAW_URL_OR_SCHEME_RE.containsMatchIn(cleaned)) return null
    if (RAW_IPV4_RE.containsMatchIn(cleaned)) return null
    if (LOCAL_PATH_RE.containsMatchIn(cleaned)) return null
    return if (cleaned.length > MAX_OFFLINE_HINT_CHARS) {
        cleaned.take(MAX_OFFLINE_HINT_CHARS - 1).trimEnd() + "…"
    } else {
        cleaned
    }
}

/**
 * Pure, deterministic visibility and presentation policy for Android's global
 * `OfflineWorkspaceBanner`, aligned 1:1 with iOS `LingerAppStore.shouldShowOfflineBanner`
 * and strictly mutually exclusive with `SessionExpiredRecoveryBanner`, biometric lock,
 * onboarding/pairing gates, and revoked sessions.
 */
fun resolveOfflineWorkspaceBannerState(
    demoMode: Boolean,
    hasActiveHost: Boolean,
    activeHostName: String?,
    online: Boolean,
    phase: String,
    biometricLocked: Boolean,
    restricted: Boolean,
    awaitingRelayApproval: Boolean,
    relayPendingCode: String,
    isRefreshing: Boolean,
    busy: Boolean,
    canReconnect: Boolean,
    route: AppRoute,
    sessionExpiredBannerVisible: Boolean,
    rawErrorHint: String? = null,
): OfflineWorkspaceBannerState? {
    if (demoMode) return null
    if (!hasActiveHost) return null
    if (biometricLocked || restricted) return null
    if (awaitingRelayApproval || relayPendingCode.isNotBlank()) return null
    if (sessionExpiredBannerVisible) return null
    if (!isOfflineWorkspaceBannerRoute(route)) return null

    val normalizedPhase = phase.trim().lowercase(Locale.ROOT)
    if (normalizedPhase in OFFLINE_EXCLUDED_PHASES) return null
    if (online && normalizedPhase == "connected") return null

    val isConnectingOrReconnecting = normalizedPhase in OFFLINE_RECONNECTING_PHASES
    val isDisconnectedOrOffline = normalizedPhase in OFFLINE_DISCONNECTED_PHASES
    if (online && !isConnectingOrReconnecting && !isDisconnectedOrOffline) return null

    val mode = if (isConnectingOrReconnecting || isRefreshing) {
        OfflineWorkspaceBannerMode.RECONNECTING
    } else {
        OfflineWorkspaceBannerMode.OFFLINE
    }
    val reconnectLoading = isRefreshing || normalizedPhase == "connecting"
    val reconnectEnabled = !reconnectLoading && !busy && canReconnect
    val errorHint = if (isRefreshing) null else sanitizeOfflineBannerErrorHint(rawErrorHint)

    return OfflineWorkspaceBannerState(
        hostName = activeHostName?.trim().orEmpty(),
        mode = mode,
        reconnectLoading = reconnectLoading,
        reconnectEnabled = reconnectEnabled,
        errorHint = errorHint,
    )
}

internal fun resolveOfflineWorkspaceBannerState(
    state: LingerUiState,
    sessionExpiredBannerVisible: Boolean,
): OfflineWorkspaceBannerState? {
    val activeHost = state.core.activeHost
    return resolveOfflineWorkspaceBannerState(
        demoMode = state.core.demoMode,
        hasActiveHost = activeHost != null,
        activeHostName = activeHost?.name,
        online = state.core.online,
        phase = state.core.phase,
        biometricLocked = state.core.biometricLocked,
        restricted = state.restricted,
        awaitingRelayApproval = state.awaitingRelayApproval,
        relayPendingCode = state.core.relayPendingCode,
        isRefreshing = state.isRefreshing,
        busy = state.busy,
        canReconnect = state.reconnectTarget() != null,
        route = state.route,
        sessionExpiredBannerVisible = sessionExpiredBannerVisible,
        rawErrorHint = state.bannerError ?: state.core.transientError,
    )
}
