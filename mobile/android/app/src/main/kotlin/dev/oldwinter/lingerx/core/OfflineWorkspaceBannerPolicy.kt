package dev.oldwinter.lingerx.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

enum class OfflineWorkspaceBannerMode {
    RECONNECTING,
    OFFLINE,
}

/**
 * Strict allowlist of user-safe structured offline error categories.
 * Free-form transport errors, URLs, query parameters, JSON blobs, and credentials
 * always collapse to [NONE] so arbitrary raw strings are never rendered in UI or TalkBack.
 */
enum class OfflineBannerDetailKind {
    NONE,
    TIMEOUT,
    DNS_UNREACHABLE,
    TLS_ERROR,
    AUTH_REQUIRED,
    CONNECTION_REFUSED,
    NETWORK_OFFLINE,
}

data class OfflineWorkspaceBannerState(
    val hostLabel: String?,
    val mode: OfflineWorkspaceBannerMode,
    val reconnectLoading: Boolean,
    val reconnectEnabled: Boolean,
    val detailKind: OfflineBannerDetailKind = OfflineBannerDetailKind.NONE,
)

sealed interface WorkspaceRecoverySlot {
    data object None : WorkspaceRecoverySlot
    data object SessionExpired : WorkspaceRecoverySlot
    data class Offline(val banner: OfflineWorkspaceBannerState) : WorkspaceRecoverySlot
}

data class WorkspaceRecoveryPresentation(
    val slot: WorkspaceRecoverySlot,
    val allowOfflineExitAnimation: Boolean,
) {
    val hasActiveBanner: Boolean get() = slot !is WorkspaceRecoverySlot.None
}

sealed interface BannerToastContent {
    data class LocalizedDetail(val kind: OfflineBannerDetailKind) : BannerToastContent
    data class SafeText(val text: String) : BannerToastContent
}

/**
 * Atomic single-flight gate for manual host reconnect requests so rapid taps never
 * cancel running jobs or invoke `voiceClient.change` (`endCall()`) redundantly.
 */
internal class ManualReconnectGate {
    private val active = AtomicBoolean(false)
    private val _inFlight = MutableStateFlow(false)
    val inFlight: StateFlow<Boolean> = _inFlight.asStateFlow()

    fun tryAcquire(): Boolean {
        if (!active.compareAndSet(false, true)) return false
        _inFlight.value = true
        return true
    }

    fun release() {
        if (active.compareAndSet(true, false)) {
            _inFlight.value = false
        }
    }
}

private val OFFLINE_RECONNECTING_PHASES: Set<String> = setOf("connecting", "reconnecting")
private val OFFLINE_DISCONNECTED_PHASES: Set<String> = setOf("disconnected", "offline")
private val OFFLINE_EXCLUDED_PHASES: Set<String> = setOf("expired", "revoked")

private val SECRET_OR_SENSITIVE_RE = Regex(
    """(?i)(?:\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{4,}|(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|set-cookie|x-api-key|session[_-]?id|sig|signature|code)\s*[:=]|"password"|"secret"|"token"|-----BEGIN\s+[A-Z ]*KEY-----|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\b(?:sk-|ghp_|gho_|ghu_|glpat-|xox[baprs]-|lingertok_)[A-Za-z0-9_-]+)""",
)
private val ANY_URI_SCHEME_RE = Regex("""(?i)\b[a-z][a-z0-9+.-]*://""")
private val NON_TRANSPORT_SCHEME_RE = Regex("""(?i)\b(?:ftp|ftps|file|javascript|data|mailto|tel|content|intent):""")
private val RAW_IPV4_RE = Regex("""\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b""")
private val BARE_HOST_PORT_RE = Regex("""(?i)^[a-z0-9.-]+:\d{2,5}$""")
private val URL_PATH_OR_QUERY_RE = Regex("""(?:^|\s)/(?:[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]*)*)(?:\?\S*)?|\?[A-Za-z0-9._~-]+=|[A-Za-z]:\\\S+""")
private val WHITESPACE_RUN_RE = Regex("""\s+""")

private const val MAX_HOST_LABEL_CHARS = 64
private const val MAX_SAFE_TOAST_CHARS = 140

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
 * Sanitizes an active host display name before showing it in the banner or TalkBack.
 * Rejects URL/URI fallbacks (e.g. `https://...`, `ws://...`, `10.0.0.1:48220`), paths,
 * query strings, credentials, JSON blobs, control characters, and overly long strings.
 */
fun sanitizeOfflineHostLabel(rawHostName: String?): String? {
    val trimmed = rawHostName?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed.length > MAX_HOST_LABEL_CHARS) return null
    if (trimmed.any { it.isISOControl() }) return null
    val lower = trimmed.lowercase(Locale.ROOT)
    if (trimmed.contains("://") ||
        lower.startsWith("http:") ||
        lower.startsWith("https:") ||
        lower.startsWith("ws:") ||
        lower.startsWith("wss:") ||
        lower.startsWith("ftp:") ||
        lower.startsWith("linger:") ||
        lower.startsWith("lingerx:")
    ) {
        return null
    }
    if (trimmed.contains('/') ||
        trimmed.contains('\\') ||
        trimmed.contains('?') ||
        trimmed.contains('&') ||
        trimmed.contains('@') ||
        trimmed.contains('{') ||
        trimmed.contains('}') ||
        trimmed.contains('=') ||
        trimmed.contains('#')
    ) {
        return null
    }
    if (RAW_IPV4_RE.containsMatchIn(trimmed) || BARE_HOST_PORT_RE.matches(trimmed)) {
        return null
    }
    return trimmed
}

/**
 * Maps an arbitrary error string to a strict allowlist [OfflineBannerDetailKind].
 * Always fails closed to [OfflineBannerDetailKind.NONE] on JSON blobs, credentials,
 * query strings, non-transport URL schemes, or unrecognized text.
 */
fun classifyOfflineBannerDetail(raw: String?): OfflineBannerDetailKind {
    val text = raw?.trim().orEmpty()
    if (text.isEmpty()) return OfflineBannerDetailKind.NONE
    if (text.contains('{') || text.contains('}') || text.contains('?')) {
        return OfflineBannerDetailKind.NONE
    }
    if (SECRET_OR_SENSITIVE_RE.containsMatchIn(text)) {
        return OfflineBannerDetailKind.NONE
    }
    if (NON_TRANSPORT_SCHEME_RE.containsMatchIn(text)) {
        return OfflineBannerDetailKind.NONE
    }

    val lower = text.lowercase(Locale.ROOT)
    return when {
        "tls" in lower || "x509" in lower || "certificate" in lower || "ssl" in lower || "spki" in lower ->
            OfflineBannerDetailKind.TLS_ERROR
        "401" in lower || "403" in lower || "unauthorized" in lower || "unauthenticated" in lower ||
            "auth_required" in lower || "session_expired" in lower || "forbidden" in lower ->
            OfflineBannerDetailKind.AUTH_REQUIRED
        "timeout" in lower || "timed out" in lower || "deadline exceeded" in lower ||
            "deadline_exceeded" in lower || "etimedout" in lower ->
            OfflineBannerDetailKind.TIMEOUT
        "connection refused" in lower || "econnrefused" in lower || "reset by peer" in lower ||
            "broken pipe" in lower || "econnreset" in lower ->
            OfflineBannerDetailKind.CONNECTION_REFUSED
        "no such host" in lower || "unknownhost" in lower || "dns" in lower ||
            "host_unreachable" in lower || "unreachable" in lower || "no route to host" in lower ||
            "ehostunreach" in lower || "enetunreach" in lower ->
            OfflineBannerDetailKind.DNS_UNREACHABLE
        "network offline" in lower || "no internet" in lower || "network unavailable" in lower ||
            "network_offline" in lower ->
            OfflineBannerDetailKind.NETWORK_OFFLINE
        else -> OfflineBannerDetailKind.NONE
    }
}

/**
 * Resolves safe content for `bannerError` toasts (`MainActivity.rememberActiveToast`).
 * - Errors originating from Go `core.transientError` (`isFromCoreTransientError == true`)
 *   ONLY pass through the strict [OfflineBannerDetailKind] allowlist (never raw text).
 * - Other app-level `bannerError` strings are rejected if they contain secrets, JSON,
 *   URLs, query parameters, paths, or raw IPv4 addresses (mapping known transport errors
 *   to static localized copy and failing closed to `null` otherwise).
 */
fun resolveBannerToastContent(
    rawBannerError: String?,
    isFromCoreTransientError: Boolean,
): BannerToastContent? {
    val trimmed = rawBannerError?.trim().orEmpty()
    if (trimmed.isEmpty()) return null

    val classified = classifyOfflineBannerDetail(trimmed)
    if (isFromCoreTransientError) {
        return classified.takeIf { it != OfflineBannerDetailKind.NONE }
            ?.let { BannerToastContent.LocalizedDetail(it) }
    }

    val unsafeRaw = trimmed.contains('{') ||
        trimmed.contains('}') ||
        trimmed.contains('?') ||
        trimmed.any { it.isISOControl() } ||
        SECRET_OR_SENSITIVE_RE.containsMatchIn(trimmed) ||
        ANY_URI_SCHEME_RE.containsMatchIn(trimmed) ||
        NON_TRANSPORT_SCHEME_RE.containsMatchIn(trimmed) ||
        RAW_IPV4_RE.containsMatchIn(trimmed) ||
        URL_PATH_OR_QUERY_RE.containsMatchIn(trimmed)
    if (unsafeRaw) {
        return classified.takeIf { it != OfflineBannerDetailKind.NONE }
            ?.let { BannerToastContent.LocalizedDetail(it) }
    }

    val cleaned = sanitizeCoreErrorMessage(trimmed)
        ?.replace(WHITESPACE_RUN_RE, " ")
        ?.trim()
        .orEmpty()
    if (cleaned.isEmpty()) return null
    val safe = if (cleaned.length > MAX_SAFE_TOAST_CHARS) {
        cleaned.take(MAX_SAFE_TOAST_CHARS - 1).trimEnd() + "…"
    } else {
        cleaned
    }
    return BannerToastContent.SafeText(safe)
}

/**
 * Pure visibility gate for the global host switcher modal sheet triggered from
 * `OfflineWorkspaceBanner`, guaranteeing it never stacks with deep-link pairing
 * confirmation, biometric lock, account quarantine, or session-expired recovery.
 */
fun shouldShowOfflineHostSwitcher(
    requested: Boolean,
    biometricLocked: Boolean,
    restricted: Boolean,
    hasPendingPairConfirmation: Boolean,
    sessionExpiredBannerVisible: Boolean,
): Boolean = requested &&
    !biometricLocked &&
    !restricted &&
    !hasPendingPairConfirmation &&
    !sessionExpiredBannerVisible

/**
 * Pure, deterministic visibility and presentation policy for Android's global
 * `OfflineWorkspaceBanner`, aligned 1:1 with iOS `LingerAppStore.shouldShowOfflineBanner`
 * and strictly mutually exclusive with `SessionExpiredRecoveryBanner`, biometric lock,
 * onboarding/pairing gates, blank host IDs, and revoked sessions.
 */
fun resolveOfflineWorkspaceBannerState(
    demoMode: Boolean,
    activeHostId: String?,
    activeHostName: String?,
    online: Boolean,
    phase: String,
    biometricLocked: Boolean,
    restricted: Boolean,
    awaitingRelayApproval: Boolean,
    relayPendingCode: String,
    hasPendingPairConfirmation: Boolean,
    isReconnectInFlight: Boolean,
    isRefreshing: Boolean,
    busy: Boolean,
    canReconnect: Boolean,
    route: AppRoute,
    sessionExpiredBannerVisible: Boolean,
    rawErrorHint: String? = null,
): OfflineWorkspaceBannerState? {
    if (demoMode) return null
    if (activeHostId.isNullOrBlank()) return null
    if (biometricLocked || restricted) return null
    if (awaitingRelayApproval || relayPendingCode.isNotBlank()) return null
    if (hasPendingPairConfirmation) return null
    if (sessionExpiredBannerVisible) return null
    if (!isOfflineWorkspaceBannerRoute(route)) return null

    val normalizedPhase = phase.trim().lowercase(Locale.ROOT)
    if (normalizedPhase in OFFLINE_EXCLUDED_PHASES) return null
    if (online && normalizedPhase == "connected") return null

    val isConnectingOrReconnecting = normalizedPhase in OFFLINE_RECONNECTING_PHASES
    val isDisconnectedOrOffline = normalizedPhase in OFFLINE_DISCONNECTED_PHASES
    if (online && !isConnectingOrReconnecting && !isDisconnectedOrOffline) return null

    val activeRetry = isReconnectInFlight || isRefreshing || busy || normalizedPhase == "connecting"
    val mode = if (isConnectingOrReconnecting || isReconnectInFlight || isRefreshing) {
        OfflineWorkspaceBannerMode.RECONNECTING
    } else {
        OfflineWorkspaceBannerMode.OFFLINE
    }
    val detailKind = if (isReconnectInFlight || isRefreshing) {
        OfflineBannerDetailKind.NONE
    } else {
        classifyOfflineBannerDetail(rawErrorHint)
    }

    return OfflineWorkspaceBannerState(
        hostLabel = sanitizeOfflineHostLabel(activeHostName),
        mode = mode,
        reconnectLoading = activeRetry,
        reconnectEnabled = !activeRetry && canReconnect,
        detailKind = detailKind,
    )
}

/**
 * Resolves the single exclusive top recovery slot for the workspace shell.
 * `allowOfflineExitAnimation` is `true` ONLY when recovering back to a healthy
 * `online && connected` state on an eligible workspace route, ensuring zero stale
 * fade/shrink overlap when transitioning to `SessionExpired`, `Connect`, `Voice`,
 * `revoked`, lock, or `pendingPairConfirmation`.
 */
fun resolveWorkspaceRecoverySlot(
    demoMode: Boolean,
    activeHostId: String?,
    activeHostName: String?,
    online: Boolean,
    phase: String,
    biometricLocked: Boolean,
    restricted: Boolean,
    awaitingRelayApproval: Boolean,
    relayPendingCode: String,
    hasPendingPairConfirmation: Boolean,
    isReconnectInFlight: Boolean,
    isRefreshing: Boolean,
    busy: Boolean,
    canReconnect: Boolean,
    route: AppRoute,
    rawErrorHint: String? = null,
): WorkspaceRecoveryPresentation {
    val normalizedPhase = phase.trim().lowercase(Locale.ROOT)
    val showSessionExpired = !demoMode &&
        !activeHostId.isNullOrBlank() &&
        !biometricLocked &&
        !restricted &&
        normalizedPhase == "expired" &&
        route !is AppRoute.Connect &&
        route !is AppRoute.Voice
    if (showSessionExpired) {
        return WorkspaceRecoveryPresentation(
            slot = WorkspaceRecoverySlot.SessionExpired,
            allowOfflineExitAnimation = false,
        )
    }

    val offlineBanner = resolveOfflineWorkspaceBannerState(
        demoMode = demoMode,
        activeHostId = activeHostId,
        activeHostName = activeHostName,
        online = online,
        phase = phase,
        biometricLocked = biometricLocked,
        restricted = restricted,
        awaitingRelayApproval = awaitingRelayApproval,
        relayPendingCode = relayPendingCode,
        hasPendingPairConfirmation = hasPendingPairConfirmation,
        isReconnectInFlight = isReconnectInFlight,
        isRefreshing = isRefreshing,
        busy = busy,
        canReconnect = canReconnect,
        route = route,
        sessionExpiredBannerVisible = false,
        rawErrorHint = rawErrorHint,
    )
    if (offlineBanner != null) {
        return WorkspaceRecoveryPresentation(
            slot = WorkspaceRecoverySlot.Offline(offlineBanner),
            allowOfflineExitAnimation = false,
        )
    }

    val recoveredOnWorkspace = !demoMode &&
        !activeHostId.isNullOrBlank() &&
        !biometricLocked &&
        !restricted &&
        !awaitingRelayApproval &&
        relayPendingCode.isBlank() &&
        !hasPendingPairConfirmation &&
        isOfflineWorkspaceBannerRoute(route) &&
        online &&
        normalizedPhase == "connected"
    return WorkspaceRecoveryPresentation(
        slot = WorkspaceRecoverySlot.None,
        allowOfflineExitAnimation = recoveredOnWorkspace,
    )
}

internal fun resolveWorkspaceRecoverySlot(
    state: LingerUiState,
    reconnectInFlight: Boolean = false,
): WorkspaceRecoveryPresentation {
    val activeHost = state.core.activeHost
    return resolveWorkspaceRecoverySlot(
        demoMode = state.core.demoMode,
        activeHostId = activeHost?.id,
        activeHostName = activeHost?.name,
        online = state.core.online,
        phase = state.core.phase,
        biometricLocked = state.core.biometricLocked,
        restricted = state.restricted,
        awaitingRelayApproval = state.awaitingRelayApproval,
        relayPendingCode = state.core.relayPendingCode,
        hasPendingPairConfirmation = state.pendingPairConfirmation != null,
        isReconnectInFlight = reconnectInFlight,
        isRefreshing = state.isRefreshing,
        busy = state.busy,
        canReconnect = state.reconnectTarget() != null,
        route = state.route,
        rawErrorHint = state.bannerError ?: state.core.transientError,
    )
}
