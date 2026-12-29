package dev.oldwinter.lingerx.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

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

/**
 * Explicit typed origin for `LingerUiState.bannerError` so trust is never inferred
 * from string equality against `lastCoreTransientError`.
 * - [TRUSTED_LOCAL_RESOURCE]: Static localized Android string resource owned by the app.
 * - [UNTRUSTED_CORE_OR_NETWORK]: Any message originating from Go Core, reconnect/refresh
 *   responses, network transport, or snapshots; strictly allowlisted through
 *   [OfflineBannerDetailKind] and NEVER passed through verbatim.
 */
enum class BannerErrorOrigin {
    TRUSTED_LOCAL_RESOURCE,
    UNTRUSTED_CORE_OR_NETWORK,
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

/**
 * Single-owner status-bar inset policy for `MainActivity`.
 * Keeping one stable outer status-bar owner across offline, 180ms healthy-recovery exit,
 * session-expired, minimized-voice, and steady-state workspace routes guarantees total
 * top status-bar padding remains invariant `1 * S` with zero double-inset jumps.
 */
data class TopStatusBarInsetOwnership(
    val outerOwnsStatusBarInset: Boolean,
    val bannerAppliesStatusBarPadding: Boolean,
    val contentConsumesStatusBarInsets: Boolean,
)

sealed interface BannerToastContent {
    data class LocalizedDetail(val kind: OfflineBannerDetailKind) : BannerToastContent
    data class SafeText(val text: String) : BannerToastContent
}

/**
 * Token-owned single-flight gate for manual host reconnect requests so rapid taps never
 * cancel running jobs or invoke `voiceClient.change` (`endCall()`) redundantly, and an
 * earlier job's `invokeOnCompletion` can NEVER release a successor job's lease.
 */
internal class ReconnectFlightGate {
    private val lock = Any()
    private val nextToken = AtomicLong(0L)
    private val activeToken = AtomicLong(0L)
    private val _inFlight = MutableStateFlow(false)
    val inFlight: StateFlow<Boolean> = _inFlight.asStateFlow()

    fun tryAcquire(): Long? = synchronized(lock) {
        if (activeToken.get() != 0L) return null
        val token = nextToken.incrementAndGet().let { if (it == 0L) nextToken.incrementAndGet() else it }
        if (!activeToken.compareAndSet(0L, token)) return null
        _inFlight.value = true
        token
    }

    fun release(token: Long): Boolean = synchronized(lock) {
        if (token == 0L) return false
        if (!activeToken.compareAndSet(token, 0L)) return false
        _inFlight.value = false
        true
    }
}

private val OFFLINE_RECONNECTING_PHASES: Set<String> = setOf("connecting", "reconnecting")
private val OFFLINE_DISCONNECTED_PHASES: Set<String> = setOf("disconnected", "offline")
private val OFFLINE_EXCLUDED_PHASES: Set<String> = setOf("expired", "revoked")

private val SAFE_HOST_LABEL_RE = Regex("""^[\p{L}\p{N} .\-_'()]+$""")
private val HOST_RAW_TOKEN_SPLIT_RE = Regex("""[\s.\-'()]+""")
private val HOST_SUB_TOKEN_SPLIT_RE = Regex("""[\s.\-_'()]+""")
private val INTERNAL_SPACE_RUN_RE = Regex(""" +""")

private val FORBIDDEN_HOST_LABEL_EXACT_WORDS: Set<String> = setOf(
    "bearer",
    "basic",
    "token",
    "secret",
    "password",
    "passwd",
    "apikey",
    "api_key",
    "cookie",
    "authorization",
    "session_id",
    "jwt",
    "oauth",
    "null",
    "undefined",
    "http",
    "https",
    "ws",
    "wss",
    "ftp",
    "file",
    "data",
)

private val FORBIDDEN_HOST_LABEL_PREFIXES: List<String> = listOf(
    "bearer",
    "token",
    "secret",
    "password",
    "passwd",
    "apikey",
    "api_key",
    "cookie",
    "authorization",
    "session_id",
    "jwt",
    "oauth",
    "http",
    "https",
    "ftp",
)

private val SECRET_OR_SENSITIVE_RE = Regex(
    """(?i)(?:\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{4,}|(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|set-cookie|x-api-key|session[_-]?id|sig|signature|code|request[_-]?id|key)\s*[:=]|"password"|"secret"|"token"|-----BEGIN\s+[A-Z ]*KEY-----|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\b(?:sk-|ghp_|gho_|ghu_|glpat-|xox[baprs]-|lingertok_)[A-Za-z0-9_-]+)""",
)
private val ANY_URI_SCHEME_RE = Regex("""(?i)\b[a-z][a-z0-9+.-]*://""")
private val NON_TRANSPORT_SCHEME_RE = Regex("""(?i)\b(?:ftp|ftps|file|javascript|data|mailto|tel|content|intent):""")
private val RAW_IPV4_RE = Regex("""\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b""")
private val URL_PATH_OR_QUERY_RE = Regex("""(?:^|\s)/(?:[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]*)*)(?:\?\S*)?|\?[A-Za-z0-9._~-]+=|[A-Za-z]:\\\S+""")
private val WHITESPACE_RUN_RE = Regex("""\s+""")

private const val MAX_HOST_LABEL_CHARS = 48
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
 * Resolves single-owner status-bar inset ownership across workspace and immersive routes.
 */
fun resolveTopStatusBarInsetOwnership(
    route: AppRoute,
    hasMinimizedVoice: Boolean,
    showSessionExpiredBanner: Boolean,
): TopStatusBarInsetOwnership {
    val outerOwns = isOfflineWorkspaceBannerRoute(route) || hasMinimizedVoice || showSessionExpiredBanner
    return TopStatusBarInsetOwnership(
        outerOwnsStatusBarInset = outerOwns,
        bannerAppliesStatusBarPadding = !outerOwns,
        contentConsumesStatusBarInsets = outerOwns,
    )
}

/**
 * Strict allowlist sanitizer for an active host display label rendered in the banner or TalkBack.
 * - Rejects control characters, non-space whitespace, and labels outside `1..48` characters.
 * - Allows ONLY Unicode letters/digits, space, `.`, `-`, `_`, `'`, `(`, `)` (immediately
 *   rejecting JSON `[]{}`, quotes, URLs/paths `:/\?&@=`, and special punctuation).
 * - Requires at least one Unicode letter and rejects raw IPv4 literals.
 * - Rejects credential, auth, serialization, and URI-scheme keywords (`bearer`, `basic`,
 *   `token`, `secret`, `password`, `passwd`, `apikey`, `api_key`, `cookie`, `authorization`,
 *   `session_id`, `jwt`, `oauth`, `null`, `undefined`, `http`, `https`, `ws`, `wss`, `ftp`,
 *   `file`, `data`).
 */
fun sanitizeHostDisplayLabel(rawHostName: String?): String? {
    if (rawHostName == null) return null
    if (rawHostName.any { it.isISOControl() }) return null
    val collapsed = rawHostName.trim().replace(INTERNAL_SPACE_RUN_RE, " ")
    if (collapsed.isEmpty() || collapsed.length > MAX_HOST_LABEL_CHARS) return null
    if (!SAFE_HOST_LABEL_RE.matches(collapsed)) return null
    if (!collapsed.any { it.isLetter() }) return null
    if (RAW_IPV4_RE.containsMatchIn(collapsed)) return null

    val lower = collapsed.lowercase(Locale.ROOT)
    val rawTokens = HOST_RAW_TOKEN_SPLIT_RE.split(lower).filter { it.isNotEmpty() }
    val subTokens = HOST_SUB_TOKEN_SPLIT_RE.split(lower).filter { it.isNotEmpty() }
    for (token in rawTokens + subTokens) {
        if (token in FORBIDDEN_HOST_LABEL_EXACT_WORDS) return null
        if (FORBIDDEN_HOST_LABEL_PREFIXES.any { prefix ->
                token.startsWith(prefix) &&
                    (token.length == prefix.length || !token[prefix.length].isLetter())
            }
        ) {
            return null
        }
        if (token.startsWith("bearer") ||
            token.startsWith("token") ||
            token.startsWith("secret") ||
            token.startsWith("password") ||
            token.startsWith("passwd") ||
            token.startsWith("apikey") ||
            token.startsWith("api_key") ||
            token.startsWith("authorization") ||
            token.startsWith("session_id") ||
            token.startsWith("oauth") ||
            token.startsWith("jwt")
        ) {
            return null
        }
    }
    return collapsed
}

/**
 * Maps an arbitrary error string to a strict allowlist [OfflineBannerDetailKind].
 * Always fails closed to [OfflineBannerDetailKind.NONE] on JSON blobs/arrays, credentials,
 * query strings, non-transport URL schemes, or unrecognized text.
 * Checks `HOST_UNREACHABLE` / DNS markers before timeout phrases so wrapped desktop errors
 * like `"api 503 HOST_UNREACHABLE: Desktop did not respond in time."` classify cleanly
 * before prefix stripping AND still retain a non-NONE category after prefix stripping.
 */
fun classifyOfflineBannerDetail(raw: String?): OfflineBannerDetailKind {
    val text = raw?.trim().orEmpty()
    if (text.isEmpty()) return OfflineBannerDetailKind.NONE
    if (text.contains('{') || text.contains('}') || text.contains('?') || text.startsWith("[")) {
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
            "auth_required" in lower || "session_expired" in lower || "forbidden" in lower ||
            "sign in again" in lower || "re-authenticate" in lower || "session expired" in lower ->
            OfflineBannerDetailKind.AUTH_REQUIRED
        "no such host" in lower || "unknownhost" in lower || "dns" in lower ||
            "host_unreachable" in lower || "unreachable" in lower || "no route to host" in lower ||
            "ehostunreach" in lower || "enetunreach" in lower ->
            OfflineBannerDetailKind.DNS_UNREACHABLE
        "timeout" in lower || "timed out" in lower || "deadline exceeded" in lower ||
            "deadline_exceeded" in lower || "etimedout" in lower ||
            "desktop did not respond in time" in lower || "did not respond in time" in lower ->
            OfflineBannerDetailKind.TIMEOUT
        "connection refused" in lower || "econnrefused" in lower || "reset by peer" in lower ||
            "broken pipe" in lower || "econnreset" in lower ->
            OfflineBannerDetailKind.CONNECTION_REFUSED
        "network offline" in lower || "no internet" in lower || "network unavailable" in lower ||
            "network_offline" in lower ->
            OfflineBannerDetailKind.NETWORK_OFFLINE
        else -> OfflineBannerDetailKind.NONE
    }
}

/**
 * Resolves safe content for `bannerError` toasts (`MainActivity.rememberActiveToast`) using
 * explicit typed [BannerErrorOrigin]:
 * - [BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK]: ONLY passes through the strict
 *   [OfflineBannerDetailKind] allowlist (preserving pre-strip [preClassifiedDetailKind] when
 *   available) and NEVER emits raw [BannerToastContent.SafeText].
 * - [BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE]: Emits [BannerToastContent.SafeText] only after
 *   defense-in-depth checks reject secrets, JSON, URLs, query parameters, paths, or raw IPs.
 */
fun resolveBannerToastContent(
    rawBannerError: String?,
    origin: BannerErrorOrigin,
    preClassifiedDetailKind: OfflineBannerDetailKind = OfflineBannerDetailKind.NONE,
): BannerToastContent? {
    val trimmed = rawBannerError?.trim().orEmpty()
    if (trimmed.isEmpty()) return null

    val effectiveDetail = preClassifiedDetailKind.takeIf { it != OfflineBannerDetailKind.NONE }
        ?: classifyOfflineBannerDetail(trimmed)
    if (origin == BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK) {
        return effectiveDetail.takeIf { it != OfflineBannerDetailKind.NONE }
            ?.let { BannerToastContent.LocalizedDetail(it) }
    }

    val unsafeRaw = trimmed.contains('{') ||
        trimmed.contains('}') ||
        trimmed.contains('[') ||
        trimmed.contains(']') ||
        trimmed.contains('?') ||
        trimmed.contains('=') ||
        trimmed.contains('&') ||
        trimmed.any { it.isISOControl() } ||
        SECRET_OR_SENSITIVE_RE.containsMatchIn(trimmed) ||
        ANY_URI_SCHEME_RE.containsMatchIn(trimmed) ||
        NON_TRANSPORT_SCHEME_RE.containsMatchIn(trimmed) ||
        RAW_IPV4_RE.containsMatchIn(trimmed) ||
        URL_PATH_OR_QUERY_RE.containsMatchIn(trimmed)
    if (unsafeRaw) {
        return effectiveDetail.takeIf { it != OfflineBannerDetailKind.NONE }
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
 * Returns `true` when a hard recovery/security gate (`SessionExpiredRecoveryBanner`,
 * `phase == "expired"`, deep-link pairing confirmation, biometric lock, or account
 * quarantine) is active and must dismiss/block any modal host or device chooser sheet.
 */
fun isHardRecoveryGateActive(
    sessionExpiredBannerVisible: Boolean,
    hasPendingPairConfirmation: Boolean,
    biometricLocked: Boolean,
    restricted: Boolean,
    phase: String = "",
): Boolean = sessionExpiredBannerVisible ||
    hasPendingPairConfirmation ||
    biometricLocked ||
    restricted ||
    phase.trim().equals("expired", ignoreCase = true)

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
    phase: String = "",
): Boolean = requested && !isHardRecoveryGateActive(
    sessionExpiredBannerVisible = sessionExpiredBannerVisible,
    hasPendingPairConfirmation = hasPendingPairConfirmation,
    biometricLocked = biometricLocked,
    restricted = restricted,
    phase = phase,
)

/**
 * Pure visibility gate for `BotHome`'s local Sessions `DeviceChooser` modal sheet,
 * ensuring it dismisses immediately and cannot compose over `SessionExpiredRecoveryBanner`,
 * `pendingPairConfirmation`, biometric lock, or account quarantine.
 */
fun shouldShowLocalDeviceChooser(
    requested: Boolean,
    sessionExpiredBannerVisible: Boolean,
    hasPendingPairConfirmation: Boolean,
    biometricLocked: Boolean,
    restricted: Boolean,
    phase: String = "",
): Boolean = requested && !isHardRecoveryGateActive(
    sessionExpiredBannerVisible = sessionExpiredBannerVisible,
    hasPendingPairConfirmation = hasPendingPairConfirmation,
    biometricLocked = biometricLocked,
    restricted = restricted,
    phase = phase,
)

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
    preClassifiedDetailKind: OfflineBannerDetailKind = OfflineBannerDetailKind.NONE,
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
        preClassifiedDetailKind.takeIf { it != OfflineBannerDetailKind.NONE }
            ?: classifyOfflineBannerDetail(rawErrorHint)
    }

    return OfflineWorkspaceBannerState(
        hostLabel = sanitizeHostDisplayLabel(activeHostName),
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
    preClassifiedDetailKind: OfflineBannerDetailKind = OfflineBannerDetailKind.NONE,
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
        preClassifiedDetailKind = preClassifiedDetailKind,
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
    val preClassifiedDetail = when {
        !state.bannerError.isNullOrBlank() -> state.bannerErrorDetailKind
        !state.core.transientError.isNullOrBlank() -> state.lastCoreTransientDetailKind
        else -> OfflineBannerDetailKind.NONE
    }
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
        preClassifiedDetailKind = preClassifiedDetail,
    )
}
