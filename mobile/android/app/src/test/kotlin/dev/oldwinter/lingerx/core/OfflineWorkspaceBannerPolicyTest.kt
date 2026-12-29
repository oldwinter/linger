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
        activeHostId: String? = "host_studio",
        activeHostName: String? = "Studio Mac",
        online: Boolean = true,
        phase: String = "disconnected",
        biometricLocked: Boolean = false,
        restricted: Boolean = false,
        awaitingRelayApproval: Boolean = false,
        relayPendingCode: String = "",
        hasPendingPairConfirmation: Boolean = false,
        isReconnectInFlight: Boolean = false,
        isRefreshing: Boolean = false,
        busy: Boolean = false,
        canReconnect: Boolean = true,
        route: AppRoute = AppRoute.Main(RootTab.ROOMS),
        sessionExpiredBannerVisible: Boolean = false,
        rawErrorHint: String? = null,
    ): OfflineWorkspaceBannerState? = resolveOfflineWorkspaceBannerState(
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
        assertEquals("Studio Mac", state!!.hostLabel)
        assertEquals(OfflineWorkspaceBannerMode.OFFLINE, state.mode)
        assertFalse(state.reconnectLoading)
        assertTrue(state.reconnectEnabled)
        assertEquals(OfflineBannerDetailKind.NONE, state.detailKind)
    }

    @Test
    fun `distinguishes idle reconnecting backoff from active in-flight reconnect attempts`() {
        val idleReconnecting = resolve(online = true, phase = "reconnecting", isReconnectInFlight = false)
        assertNotNull(idleReconnecting)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, idleReconnecting!!.mode)
        assertFalse(idleReconnecting.reconnectLoading)
        assertTrue(idleReconnecting.reconnectEnabled)

        val activeManualReconnect = resolve(online = true, phase = "reconnecting", isReconnectInFlight = true)
        assertNotNull(activeManualReconnect)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, activeManualReconnect!!.mode)
        assertTrue(activeManualReconnect.reconnectLoading)
        assertFalse(activeManualReconnect.reconnectEnabled)

        val connecting = resolve(online = true, phase = "connecting")
        assertNotNull(connecting)
        assertEquals(OfflineWorkspaceBannerMode.RECONNECTING, connecting!!.mode)
        assertTrue(connecting.reconnectLoading)
        assertFalse(connecting.reconnectEnabled)

        val busyState = resolve(online = false, phase = "disconnected", busy = true)
        assertNotNull(busyState)
        assertTrue(busyState!!.reconnectLoading)
        assertFalse(busyState.reconnectEnabled)

        val noTarget = resolve(online = false, phase = "disconnected", canReconnect = false)
        assertNotNull(noTarget)
        assertFalse(noTarget!!.reconnectEnabled)
        assertFalse(noTarget.reconnectLoading)
    }

    @Test
    fun `manual reconnect gate blocks concurrent duplicate taps until released`() {
        val gate = ManualReconnectGate()
        assertFalse(gate.inFlight.value)
        assertTrue(gate.tryAcquire())
        assertTrue(gate.inFlight.value)
        assertFalse(gate.tryAcquire())
        assertTrue(gate.inFlight.value)

        gate.release()
        assertFalse(gate.inFlight.value)
        assertTrue(gate.tryAcquire())
        gate.release()
        assertFalse(gate.inFlight.value)
    }

    @Test
    fun `hides banner when activeHostId is blank or pendingPairConfirmation is active`() {
        assertNull(resolve(activeHostId = null, online = false, phase = "disconnected"))
        assertNull(resolve(activeHostId = "", online = false, phase = "disconnected"))
        assertNull(resolve(activeHostId = "   ", online = false, phase = "disconnected"))
        assertNull(resolve(hasPendingPairConfirmation = true, online = false, phase = "disconnected"))

        assertFalse(
            shouldShowOfflineHostSwitcher(
                requested = true,
                biometricLocked = false,
                restricted = false,
                hasPendingPairConfirmation = true,
                sessionExpiredBannerVisible = false,
            ),
        )
        assertFalse(
            shouldShowOfflineHostSwitcher(
                requested = true,
                biometricLocked = false,
                restricted = false,
                hasPendingPairConfirmation = false,
                sessionExpiredBannerVisible = true,
            ),
        )
        assertTrue(
            shouldShowOfflineHostSwitcher(
                requested = true,
                biometricLocked = false,
                restricted = false,
                hasPendingPairConfirmation = false,
                sessionExpiredBannerVisible = false,
            ),
        )
    }

    @Test
    fun `exclusive recovery slot prevents offline exit overlap on expired, connect, revoked, or pair gate`() {
        val reconnecting = resolveWorkspaceRecoverySlot(
            demoMode = false,
            activeHostId = "host_studio",
            activeHostName = "Studio Mac",
            online = false,
            phase = "reconnecting",
            biometricLocked = false,
            restricted = false,
            awaitingRelayApproval = false,
            relayPendingCode = "",
            hasPendingPairConfirmation = false,
            isReconnectInFlight = false,
            isRefreshing = false,
            busy = false,
            canReconnect = true,
            route = AppRoute.Main(RootTab.ROOMS),
        )
        assertTrue(reconnecting.slot is WorkspaceRecoverySlot.Offline)
        assertTrue(reconnecting.hasActiveBanner)

        // Transition reconnecting -> expired: exclusive SessionExpired slot with zero offline exit overlap
        val expired = resolveWorkspaceRecoverySlot(
            demoMode = false,
            activeHostId = "host_studio",
            activeHostName = "Studio Mac",
            online = false,
            phase = "expired",
            biometricLocked = false,
            restricted = false,
            awaitingRelayApproval = false,
            relayPendingCode = "",
            hasPendingPairConfirmation = false,
            isReconnectInFlight = false,
            isRefreshing = false,
            busy = false,
            canReconnect = true,
            route = AppRoute.Main(RootTab.ROOMS),
        )
        assertEquals(WorkspaceRecoverySlot.SessionExpired, expired.slot)
        assertFalse(expired.allowOfflineExitAnimation)
        assertTrue(expired.hasActiveBanner)

        // Transition reconnecting -> Connect route: immediate None with allowOfflineExitAnimation=false
        val onConnect = resolveWorkspaceRecoverySlot(
            demoMode = false,
            activeHostId = "host_studio",
            activeHostName = "Studio Mac",
            online = false,
            phase = "reconnecting",
            biometricLocked = false,
            restricted = false,
            awaitingRelayApproval = false,
            relayPendingCode = "",
            hasPendingPairConfirmation = false,
            isReconnectInFlight = false,
            isRefreshing = false,
            busy = false,
            canReconnect = true,
            route = AppRoute.Connect,
        )
        assertEquals(WorkspaceRecoverySlot.None, onConnect.slot)
        assertFalse(onConnect.allowOfflineExitAnimation)
        assertFalse(onConnect.hasActiveBanner)

        // Transition reconnecting -> pendingPairConfirmation or revoked: immediate None, no exit overlap
        val pairing = resolveWorkspaceRecoverySlot(
            demoMode = false,
            activeHostId = "host_studio",
            activeHostName = "Studio Mac",
            online = false,
            phase = "reconnecting",
            biometricLocked = false,
            restricted = false,
            awaitingRelayApproval = false,
            relayPendingCode = "",
            hasPendingPairConfirmation = true,
            isReconnectInFlight = false,
            isRefreshing = false,
            busy = false,
            canReconnect = true,
            route = AppRoute.Main(RootTab.ROOMS),
        )
        assertEquals(WorkspaceRecoverySlot.None, pairing.slot)
        assertFalse(pairing.allowOfflineExitAnimation)

        // Recovery reconnecting -> online & connected on workspace route allows smooth exit animation
        val recovered = resolveWorkspaceRecoverySlot(
            demoMode = false,
            activeHostId = "host_studio",
            activeHostName = "Studio Mac",
            online = true,
            phase = "connected",
            biometricLocked = false,
            restricted = false,
            awaitingRelayApproval = false,
            relayPendingCode = "",
            hasPendingPairConfirmation = false,
            isReconnectInFlight = false,
            isRefreshing = false,
            busy = false,
            canReconnect = true,
            route = AppRoute.Main(RootTab.ROOMS),
        )
        assertEquals(WorkspaceRecoverySlot.None, recovered.slot)
        assertTrue(recovered.allowOfflineExitAnimation)
        assertFalse(recovered.hasActiveBanner)
    }

    @Test
    fun `strictly mutually exclusive with expired, revoked, demo, locked, restricted, and relay approval`() {
        assertNull(resolve(online = false, phase = "expired", sessionExpiredBannerVisible = true))
        assertNull(resolve(online = false, phase = "expired", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "EXPIRED", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "revoked", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = true, phase = "REVOKED", sessionExpiredBannerVisible = false))
        assertNull(resolve(online = false, phase = "disconnected", sessionExpiredBannerVisible = true))
        assertNull(resolve(demoMode = true, online = false, phase = "disconnected"))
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
    fun `strict allowlist error classification and host label sanitization block all raw leaks`() {
        // Codex R1 repro payloads MUST collapse strictly to NONE (zero raw passthrough)
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("/relay?code=123456&sig=DEMO"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("""{"password":"synthetic"}"""))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("ftp://example.test/path"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("token=secret timeout"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("Arbitrary unknown error text"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("   "))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail(null))

        // Allowed structured transport categories map cleanly to static enum values
        assertEquals(OfflineBannerDetailKind.TIMEOUT, classifyOfflineBannerDetail("corebridge: i/o timeout"))
        assertEquals(OfflineBannerDetailKind.DNS_UNREACHABLE, classifyOfflineBannerDetail("api 503 HOST_UNREACHABLE: no such host"))
        assertEquals(OfflineBannerDetailKind.TLS_ERROR, classifyOfflineBannerDetail("x509: certificate signed by unknown authority"))
        assertEquals(OfflineBannerDetailKind.AUTH_REQUIRED, classifyOfflineBannerDetail("api 401 UNAUTHORIZED"))
        assertEquals(OfflineBannerDetailKind.CONNECTION_REFUSED, classifyOfflineBannerDetail("dial tcp: connection refused"))
        assertEquals(OfflineBannerDetailKind.NETWORK_OFFLINE, classifyOfflineBannerDetail("network unavailable"))

        // Host label sanitization rejects URL/IP/path/JSON fallbacks and preserves clean display names
        assertEquals("Studio Mac", sanitizeOfflineHostLabel("  Studio Mac  "))
        assertNull(sanitizeOfflineHostLabel("https://host.example/x"))
        assertNull(sanitizeOfflineHostLabel("ws://10.0.0.1:48220"))
        assertNull(sanitizeOfflineHostLabel("http://192.168.1.42:48210"))
        assertNull(sanitizeOfflineHostLabel("ftp://example.test/path"))
        assertNull(sanitizeOfflineHostLabel("10.0.0.1:48220"))
        assertNull(sanitizeOfflineHostLabel("studio.local:48210"))
        assertNull(sanitizeOfflineHostLabel("/relay?code=123456&sig=DEMO"))
        assertNull(sanitizeOfflineHostLabel("""{"password":"synthetic"}"""))
        assertNull(sanitizeOfflineHostLabel("user@host"))
        assertNull(sanitizeOfflineHostLabel("line1\nline2"))
        assertNull(sanitizeOfflineHostLabel("a".repeat(65)))
    }

    @Test
    fun `banner toast sanitization suppresses raw transientError payloads and preserves safe app strings`() {
        // Core transientError origin strictly uses allowlist only
        assertNull(resolveBannerToastContent("/relay?code=123456&sig=DEMO", isFromCoreTransientError = true))
        assertNull(resolveBannerToastContent("""{"password":"synthetic"}""", isFromCoreTransientError = true))
        assertNull(resolveBannerToastContent("ftp://example.test/path", isFromCoreTransientError = true))
        assertNull(resolveBannerToastContent("Unknown arbitrary server string", isFromCoreTransientError = true))
        assertEquals(
            BannerToastContent.LocalizedDetail(OfflineBannerDetailKind.TIMEOUT),
            resolveBannerToastContent("Get https://10.0.0.1:48210/v0/ping: i/o timeout", isFromCoreTransientError = true),
        )

        // Non-transientError app strings reject leaks while keeping friendly localized app copy
        assertNull(resolveBannerToastContent("/relay?code=123456&sig=DEMO", isFromCoreTransientError = false))
        assertNull(resolveBannerToastContent("""{"password":"synthetic"}""", isFromCoreTransientError = false))
        assertNull(resolveBannerToastContent("ftp://example.test/path", isFromCoreTransientError = false))
        assertEquals(
            BannerToastContent.SafeText("Couldn't sync that change. Try again."),
            resolveBannerToastContent("Couldn't sync that change. Try again.", isFromCoreTransientError = false),
        )
    }

    @Test
    fun `uiState overload suppresses URL host names, raw transient errors, blank IDs, and pending pair gate`() {
        val urlHost = HostProfileDto(
            id = "host_studio",
            name = "https://host.example/x",
            primaryUrl = "https://host.example/x",
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val uiState = LingerUiState(
            route = AppRoute.Main(RootTab.ROOMS),
            nativeCoreActive = true,
            core = CoreScopeDto(
                demoMode = false,
                activeHost = urlHost,
                phase = "disconnected",
                online = false,
                tenantId = "ten_1",
                transientError = "/relay?code=123456&sig=DEMO",
            ),
            settingsScope = SettingsScopeDto(
                hosts = listOf(urlHost),
                activeHost = urlHost,
            ),
        )

        val resolved = resolveWorkspaceRecoverySlot(state = uiState, reconnectInFlight = false)
        val offlineSlot = resolved.slot as? WorkspaceRecoverySlot.Offline
        assertNotNull(offlineSlot)
        assertNull(offlineSlot!!.banner.hostLabel)
        assertEquals(OfflineBannerDetailKind.NONE, offlineSlot.banner.detailKind)
        assertTrue(offlineSlot.banner.reconnectEnabled)

        // Active manual reconnect disables Reconnect button & shows loading
        val retrying = resolveWorkspaceRecoverySlot(state = uiState, reconnectInFlight = true)
        val retryingSlot = retrying.slot as? WorkspaceRecoverySlot.Offline
        assertNotNull(retryingSlot)
        assertTrue(retryingSlot!!.banner.reconnectLoading)
        assertFalse(retryingSlot.banner.reconnectEnabled)

        // Blank host ID hides banner
        val blankIdState = uiState.copy(core = uiState.core.copy(activeHost = urlHost.copy(id = "   ")))
        assertEquals(WorkspaceRecoverySlot.None, resolveWorkspaceRecoverySlot(blankIdState).slot)

        // Pending pair confirmation hides banner
        val pairState = uiState.copy(
            pendingPairConfirmation = PendingPairConfirmation(
                rawUri = "lingerx://pair?v=1",
                isRelayUri = true,
                hostName = "Studio Mac",
                targetAddress = "https://studio.local:48210",
                mode = PairConfirmationMode.RELAY,
                identityKind = PairIdentityKind.RELAY_HOST_KEY,
                identitySummary = "ABCD-1234",
            ),
        )
        assertEquals(WorkspaceRecoverySlot.None, resolveWorkspaceRecoverySlot(pairState).slot)
    }
}
