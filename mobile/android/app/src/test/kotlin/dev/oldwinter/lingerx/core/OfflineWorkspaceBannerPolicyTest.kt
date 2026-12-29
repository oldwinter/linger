package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineWorkspaceBannerPolicyTest {

    private fun resolve(
        demoMode: Boolean = false,
        hasActiveHost: Boolean = true,
        activeHostName: String? = "Studio Mac",
        online: Boolean = true,
        phase: String = "disconnected",
        biometricLocked: Boolean = false,
        restricted: Boolean = false,
        awaitingRelayApproval: Boolean = false,
        relayPendingCode: String = "",
        isRefreshing: Boolean = false,
        busy: Boolean = false,
        canReconnect: Boolean = true,
        route: AppRoute = AppRoute.Main(RootTab.ROOMS),
        sessionExpiredBannerVisible: Boolean = false,
        rawErrorHint: String? = null,
    ): OfflineWorkspaceBannerState? = resolveOfflineWorkspaceBannerState(
        demoMode = demoMode,
        hasActiveHost = hasActiveHost,
        activeHostName = activeHostName,
        online = online,
        phase = phase,
        biometricLocked = biometricLocked,
        restricted = restricted,
        awaitingRelayApproval = awaitingRelayApproval,
        relayPendingCode = relayPendingCode,
        isRefreshing = isRefreshing,
        busy = busy,
        canReconnect = canReconnect,
        route = route,
        sessionExpiredBannerVisible = sessionExpiredBannerVisible,
        rawErrorHint = rawErrorHint,
    )

    @Test
    fun `hidden when connected and online`() {
        assertNull(resolve(online = true, phase = "connected"))
    }

    @Test
    fun `shows offline banner when connected phase loses network online signal`() {
        val state = resolve(online = false, phase = "connected")
        assertNotNull(state)
        assertEquals("Studio Mac", state!!.hostName)
        assertEquals(OfflineWorkspaceBannerMode.OFFLINE, state.mode)
        assertFalse(state.reconnectLoading)
        assertTrue(state.reconnectEnabled)
    }

    @Test
    fun `shows reconnecting mode for reconnecting and connecting phases with distinct loading states`() {
        val reconnecting = resolve(online = true, phase = "reconnecting")
        assertNotNull(reconnecting)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, reconnecting!!.mode)
        assertFalse(reconnecting.reconnectLoading)
        assertTrue(reconnecting.reconnectEnabled)

        val reconnectingOffline = resolve(online = false, phase = "reconnecting")
        assertNotNull(reconnectingOffline)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, reconnectingOffline!!.mode)

        val connecting = resolve(online = true, phase = "connecting")
        assertNotNull(connecting)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, connecting!!.mode)
        assertTrue(connecting.reconnectLoading)
        assertFalse(connecting.reconnectEnabled)
    }

    @Test
    fun `shows offline mode for disconnected and offline phases and transitions smoothly while reconnecting`() {
        val disconnected = resolve(
            online = false,
            phase = "disconnected",
            rawErrorHint = "api 503 HOST_UNREACHABLE: Desktop did not respond in time.",
        )
        assertNotNull(disconnected)
        assertEquals(OfflineWorkspaceBannerMode.OFFLINE, disconnected!!.mode)
        assertFalse(disconnected.reconnectLoading)
        assertTrue(disconnected.reconnectEnabled)
        assertEquals("Desktop did not respond in time.", disconnected.errorHint)

        val explicitOffline = resolve(online = true, phase = "offline")
        assertNotNull(explicitOffline)
        assertEquals(OfflineWorkspaceBannerMode.OFFLINE, explicitOffline!!.mode)

        // Manual reconnect tap sets isRefreshing=true -> transitions to RECONNECTING, disables button, clears stale hint
        val retrying = resolve(
            online = false,
            phase = "disconnected",
            isRefreshing = true,
            rawErrorHint = "Desktop did not respond in time.",
        )
        assertNotNull(retrying)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, retrying!!.mode)
        assertTrue(retrying.reconnectLoading)
        assertFalse(retrying.reconnectEnabled)
        assertNull(retrying.errorHint)
    }

    @Test
    fun `strictly mutually exclusive with SessionExpiredRecoveryBanner and expired or revoked phases`() {
        assertNull(resolve(online = false, phase = "expired", sessionExpiredBannerVisible = true))
        assertNull(resolve(online = false, phase = "expired", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "EXPIRED", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "revoked", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = true, phase = "REVOKED", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "disconnected", sessionExpiredBannerVisible = true))
    }

    @Test
    fun `hidden in demo mode, when unpaired, locked, restricted, or awaiting relay approval`() {
        assertNull(resolve(demoMode = true, online = false, phase = "disconnected"))
        assertNull(resolve(hasActiveHost = false, activeHostName = null, online = false, phase = "disconnected"))
        assertNull(resolve(biometricLocked = true, online = false, phase = "disconnected"))
        assertNull(resolve(restricted = true, online = false, phase = "disconnected"))
        assertNull(resolve(awaitingRelayApproval = true, online = false, phase = "connecting"))
        assertNull(resolve(relayPendingCode = "314159", online = false, phase = "connecting"))
    }

    @Test
    fun `respects route eligibility across workspace tabs and excludes onboarding or voice routes`() {
        assertNull(resolve(route = AppRoute.Connect, online = false, phase = "disconnected"))
        assertNull(resolve(route = AppRoute.Voice("r1", "Room", "a1"), online = false, phase = "disconnected"))
        assertNull(resolve(route = AppRoute.LocalChat(returnRoute = AppRoute.Connect), online = false, phase = "disconnected"))
        assertNull(resolve(route = AppRoute.OnDeviceSettings(returnRoute = AppRoute.Connect), online = false, phase = "disconnected"))

        val eligibleRoutes = listOf(
            AppRoute.Main(RootTab.ROOMS),
            AppRoute.Main(RootTab.LIVE),
            AppRoute.Main(RootTab.WORK),
            AppRoute.Main(RootTab.LIBRARY),
            AppRoute.Main(RootTab.MORE),
            AppRoute.Main(RootTab.FEED),
            AppRoute.RoomChat(roomId = "room_1"),
            AppRoute.Briefing(),
            AppRoute.LocalChat(returnRoute = AppRoute.Main(RootTab.FEED)),
        )
        for (route in eligibleRoutes) {
            assertNotNull("Expected offline banner on $route", resolve(route = route, online = false, phase = "disconnected"))
        }
    }

    @Test
    fun `disables reconnect action when busy or reconnect target unavailable`() {
        val busyState = resolve(online = false, phase = "disconnected", busy = true)
        assertNotNull(busyState)
        assertFalse(busyState!!.reconnectEnabled)
        assertFalse(busyState.reconnectLoading)

        val noTarget = resolve(online = false, phase = "disconnected", canReconnect = false)
        assertNotNull(noTarget)
        assertFalse(noTarget!!.reconnectEnabled)
    }

    @Test
    fun `uiState overload integrates reconnectTarget, restricted state, and transient error precedence`() {
        val host = HostProfileDto(
            id = "host_studio",
            name = "Studio Mac",
            primaryUrl = "https://studio.local:48210",
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val uiState = LingerUiState(
            route = AppRoute.Main(RootTab.ROOMS),
            nativeCoreActive = true,
            core = CoreScopeDto(
                demoMode = false,
                activeHost = host,
                phase = "disconnected",
                online = false,
                tenantId = "ten_1",
                transientError = "corebridge: Temporary relay timeout.",
            ),
            settingsScope = SettingsScopeDto(
                hosts = listOf(host),
                activeHost = host,
            ),
            bannerError = null,
        )

        val resolved = resolveOfflineWorkspaceBannerState(
            state = uiState,
            sessionExpiredBannerVisible = false,
        )
        assertNotNull(resolved)
        assertEquals("Studio Mac", resolved!!.hostName)
        assertEquals(OfflineWorkspaceBannerMode.OFFLINE, resolved.mode)
        assertTrue(resolved.reconnectEnabled)
        assertEquals("Temporary relay timeout.", resolved.errorHint)

        // Quarantine / workspaceBlocked makes state.restricted == true -> banner hidden
        val blocked = uiState.copy(workspaceBlocked = true)
        assertNull(resolveOfflineWorkspaceBannerState(blocked, sessionExpiredBannerVisible = false))
    }

    @Test
    fun `sanitizeOfflineBannerErrorHint keeps calm errors and fails closed on secrets, tokens, URLs, IPs, and paths`() {
        assertEquals(
            "Host is temporarily unreachable.",
            sanitizeOfflineBannerErrorHint("api 503 UNAVAILABLE: Host is temporarily unreachable."),
        )
        assertNull(sanitizeOfflineBannerErrorHint("   "))
        assertNull(sanitizeOfflineBannerErrorHint(null))

        // Secrets & tokens MUST fail closed to null
        assertNull(sanitizeOfflineBannerErrorHint("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"))
        assertNull(sanitizeOfflineBannerErrorHint("Request failed with token=super_secret_123"))
        assertNull(sanitizeOfflineBannerErrorHint("Auth error password=hunter2"))
        assertNull(sanitizeOfflineBannerErrorHint("Provider key sk-live1234567890 rejected"))
        assertNull(sanitizeOfflineBannerErrorHint("-----BEGIN PRIVATE KEY-----"))

        // Raw URLs, IPv4 addresses, and local file paths MUST fail closed to null
        assertNull(sanitizeOfflineBannerErrorHint("Get https://192.168.1.42:48210/v0/events: i/o timeout"))
        assertNull(sanitizeOfflineBannerErrorHint("wss://relay.internal.example/ws disconnected"))
        assertNull(sanitizeOfflineBannerErrorHint("Cannot open lingerx://pair?code=123456"))
        assertNull(sanitizeOfflineBannerErrorHint("dial tcp 10.0.0.15:48210: connection refused"))
        assertNull(sanitizeOfflineBannerErrorHint("failed reading /Users/alice/.linger/state.db"))
        assertNull(sanitizeOfflineBannerErrorHint("failed reading /data/user/0/dev.oldwinter.lingerx/files/cache"))

        // Long clean hint is truncated to <= 120 chars with ellipsis
        val longClean = "Desktop host did not reply before the connection deadline because the local network changed while waking from sleep mode right now."
        val truncated = sanitizeOfflineBannerErrorHint(longClean)
        assertNotNull(truncated)
        assertTrue(truncated!!.length <= 120)
        assertTrue(truncated.endsWith("…"))
    }
}
