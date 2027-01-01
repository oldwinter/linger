package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.encodeToJsonElement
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
        preClassifiedDetailKind: OfflineBannerDetailKind? = null,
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
        preClassifiedDetailKind = preClassifiedDetailKind,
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
    fun `token-owned ReconnectFlightGate blocks stale completion release from freeing successor lease`() {
        val gate = ReconnectFlightGate()
        assertFalse(gate.inFlight.value)

        // Job A acquires
        val tokenA = gate.tryAcquire()
        assertNotNull(tokenA)
        assertTrue(gate.inFlight.value)
        assertNull(gate.tryAcquire())

        // Job A finally block releases tokenA
        assertTrue(gate.release(tokenA!!))
        assertFalse(gate.inFlight.value)

        // Job B immediately acquires tokenB
        val tokenB = gate.tryAcquire()
        assertNotNull(tokenB)
        assertTrue(tokenB!! != tokenA)
        assertTrue(gate.inFlight.value)

        // Job A invokeOnCompletion runs late with tokenA: MUST NOT release Job B's gate!
        assertFalse(gate.release(tokenA))
        assertTrue(gate.inFlight.value)

        // Job C MUST still be rejected while Job B holds the lease
        assertNull(gate.tryAcquire())
        assertTrue(gate.inFlight.value)

        // Invalid zero token release is ignored
        assertFalse(gate.release(0L))
        assertTrue(gate.inFlight.value)

        // Job B releases tokenB -> gate is free and Job C can now acquire
        assertTrue(gate.release(tokenB))
        assertFalse(gate.inFlight.value)
        assertFalse(gate.release(tokenB))

        val tokenC = gate.tryAcquire()
        assertNotNull(tokenC)
        assertTrue(gate.inFlight.value)
        assertTrue(gate.release(tokenC!!))
        assertFalse(gate.inFlight.value)
    }

    @Test
    fun `hides banner and blocks global and local choosers on blank host ID, pairing gate, and expired phase`() {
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

        // BotHome local device chooser opens during reconnecting, then MUST clear & block on expired
        assertTrue(
            shouldShowLocalDeviceChooser(
                requested = true,
                sessionExpiredBannerVisible = false,
                hasPendingPairConfirmation = false,
                biometricLocked = false,
                restricted = false,
                phase = "reconnecting",
            ),
        )
        assertTrue(
            isHardRecoveryGateActive(
                sessionExpiredBannerVisible = false,
                hasPendingPairConfirmation = false,
                biometricLocked = false,
                restricted = false,
                phase = "expired",
            ),
        )
        assertFalse(
            shouldShowLocalDeviceChooser(
                requested = true,
                sessionExpiredBannerVisible = false,
                hasPendingPairConfirmation = false,
                biometricLocked = false,
                restricted = false,
                phase = "expired",
            ),
        )
        assertFalse(
            shouldShowLocalDeviceChooser(
                requested = true,
                sessionExpiredBannerVisible = true,
                hasPendingPairConfirmation = false,
                biometricLocked = false,
                restricted = false,
                phase = "reconnecting",
            ),
        )
        assertFalse(
            shouldShowLocalDeviceChooser(
                requested = true,
                sessionExpiredBannerVisible = false,
                hasPendingPairConfirmation = true,
                biometricLocked = false,
                restricted = false,
                phase = "connected",
            ),
        )
    }

    @Test
    fun `single stable outer status-bar inset ownership stays invariant across offline, 180ms exit, and healthy states`() {
        val workspaceRoutes = listOf(
            AppRoute.Main(RootTab.FEED),
            AppRoute.Main(RootTab.SESSIONS),
            AppRoute.Main(RootTab.ROOMS),
            AppRoute.Main(RootTab.MORE),
            AppRoute.RoomChat(roomId = "room_1"),
            AppRoute.WorldRadio(),
            AppRoute.Briefing(),
        )
        for (route in workspaceRoutes) {
            val offlineOrHealthy = resolveTopStatusBarInsetOwnership(
                route = route,
                hasMinimizedVoice = false,
                showSessionExpiredBanner = false,
            )
            val expired = resolveTopStatusBarInsetOwnership(
                route = route,
                hasMinimizedVoice = false,
                showSessionExpiredBanner = true,
            )
            val withVoice = resolveTopStatusBarInsetOwnership(
                route = route,
                hasMinimizedVoice = true,
                showSessionExpiredBanner = false,
            )
            for (ownership in listOf(offlineOrHealthy, expired, withVoice)) {
                assertTrue("Outer shell must own status bar on $route", ownership.outerOwnsStatusBarInset)
                assertFalse("Banner must not duplicate status bar on $route", ownership.bannerAppliesStatusBarPadding)
                assertTrue("Content pane must consume status bar on $route", ownership.contentConsumesStatusBarInsets)
            }
        }

        // Immersive Connect (without minimized voice) owns its own edge-to-edge status bar
        val connectImmersive = resolveTopStatusBarInsetOwnership(
            route = AppRoute.Connect,
            hasMinimizedVoice = false,
            showSessionExpiredBanner = false,
        )
        assertFalse(connectImmersive.outerOwnsStatusBarInset)
        assertFalse(connectImmersive.contentConsumesStatusBarInsets)
        assertFalse(connectImmersive.allowMinimizedVoiceExitAnimation)

        val connectWithMinimizedVoice = resolveTopStatusBarInsetOwnership(
            route = AppRoute.Connect,
            hasMinimizedVoice = true,
            showSessionExpiredBanner = false,
        )
        assertTrue(connectWithMinimizedVoice.outerOwnsStatusBarInset)
        assertFalse(connectWithMinimizedVoice.bannerAppliesStatusBarPadding)
        assertTrue(connectWithMinimizedVoice.contentConsumesStatusBarInsets)
        assertTrue(connectWithMinimizedVoice.allowMinimizedVoiceExitAnimation)

        // Codex R3 P3-2: MinimizedVoiceBar -> VoiceScreen resume transition keeps outer 1*S ownership
        // constant across minimized bar on Main AND 180ms exit + steady-state VoiceScreen (never 2*S!)
        val voiceRoute = AppRoute.Voice("r1", "Room", "a1")
        val beforeResume = resolveTopStatusBarInsetOwnership(
            route = AppRoute.Main(RootTab.FEED),
            hasMinimizedVoice = true,
            showSessionExpiredBanner = false,
        )
        val duringAndAfterVoiceResume = resolveTopStatusBarInsetOwnership(
            route = voiceRoute,
            hasMinimizedVoice = false,
            showSessionExpiredBanner = false,
        )
        for (ownership in listOf(beforeResume, duringAndAfterVoiceResume)) {
            assertTrue(ownership.outerOwnsStatusBarInset)
            assertFalse(ownership.bannerAppliesStatusBarPadding)
            assertTrue(ownership.contentConsumesStatusBarInsets)
            assertTrue(ownership.allowMinimizedVoiceExitAnimation)
        }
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
    fun `strict host display label allowlist blocks auth headers, JSON, URLs, and allows clean names`() {
        // Legitimate human host names pass cleanly (including CJK via Unicode escapes)
        assertEquals("Office Mac", sanitizeHostDisplayLabel("  Office   Mac  "))
        assertEquals("MacBook Pro (M4)", sanitizeHostDisplayLabel("MacBook Pro (M4)"))
        assertEquals("Alice's Studio-1_2", sanitizeHostDisplayLabel("Alice's Studio-1_2"))
        assertEquals("\u5DE5\u4F5C\u5BA4\u4E3B\u529B\u673A", sanitizeHostDisplayLabel("\u5DE5\u4F5C\u5BA4\u4E3B\u529B\u673A"))

        // Codex R1 & R2 adversarial host names MUST sanitize strictly to null
        assertNull(sanitizeHostDisplayLabel("Bearer SYNTHETIC"))
        assertNull(sanitizeHostDisplayLabel("""["synthetic"]"""))
        assertNull(sanitizeHostDisplayLabel("""{"a":1}"""))
        assertNull(sanitizeHostDisplayLabel("token=abc"))
        assertNull(sanitizeHostDisplayLabel("token_abc"))
        assertNull(sanitizeHostDisplayLabel("Basic credentials"))
        assertNull(sanitizeHostDisplayLabel("api_key host"))
        assertNull(sanitizeHostDisplayLabel("session_id 123"))
        assertNull(sanitizeHostDisplayLabel("jwt payload"))
        assertNull(sanitizeHostDisplayLabel("null"))
        assertNull(sanitizeHostDisplayLabel("undefined"))
        assertNull(sanitizeHostDisplayLabel("https://host.example/x"))
        assertNull(sanitizeHostDisplayLabel("ws://10.0.0.1:48220"))
        assertNull(sanitizeHostDisplayLabel("http://192.168.1.42:48210"))
        assertNull(sanitizeHostDisplayLabel("ftp://example.test/path"))
        assertNull(sanitizeHostDisplayLabel("10.0.0.1:48220"))
        assertNull(sanitizeHostDisplayLabel("10.0.0.1"))
        assertNull(sanitizeHostDisplayLabel("studio.local:48210"))
        assertNull(sanitizeHostDisplayLabel("/relay?code=123456&sig=DEMO"))
        assertNull(sanitizeHostDisplayLabel("""{"password":"synthetic"}"""))
        assertNull(sanitizeHostDisplayLabel("user@host"))
        assertNull(sanitizeHostDisplayLabel("line1\nline2"))
        assertNull(sanitizeHostDisplayLabel("a".repeat(49)))
        assertNull(sanitizeHostDisplayLabel("   "))
        assertNull(sanitizeHostDisplayLabel(null))
    }

    @Test
    fun `strict allowlist error classification retains categories before and after WorkspaceSnapshot prefix stripping`() {
        // Adversarial payloads collapse strictly to NONE
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("/relay?code=123456&sig=DEMO"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("""{"password":"synthetic"}"""))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("""["synthetic"]"""))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("request_id=sample&key=synthetic"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("ftp://example.test/path"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("token=secret timeout"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("Arbitrary unknown error text"))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail("   "))
        assertEquals(OfflineBannerDetailKind.NONE, classifyOfflineBannerDetail(null))

        // Allowed structured transport categories map cleanly to static enum values
        assertEquals(OfflineBannerDetailKind.TIMEOUT, classifyOfflineBannerDetail("corebridge: i/o timeout"))
        assertEquals(OfflineBannerDetailKind.TLS_ERROR, classifyOfflineBannerDetail("x509: certificate signed by unknown authority"))
        assertEquals(OfflineBannerDetailKind.CONNECTION_REFUSED, classifyOfflineBannerDetail("dial tcp: connection refused"))
        assertEquals(OfflineBannerDetailKind.NETWORK_OFFLINE, classifyOfflineBannerDetail("network unavailable"))
        assertEquals(OfflineBannerDetailKind.RELAY_DISCONNECTED, classifyOfflineBannerDetail("api 503 RELAY_DISCONNECTED: timed out"))

        // Codex R3 P3-1: authoritative leading HTTP/API status & error code MUST win over conflicting prose
        assertEquals(
            OfflineBannerDetailKind.AUTH_REQUIRED,
            classifyOfflineBannerDetail("api 401 UNAUTHORIZED: TLS certificate timeout"),
        )
        assertEquals(
            OfflineBannerDetailKind.DNS_UNREACHABLE,
            classifyOfflineBannerDetail("api 503 HOST_UNREACHABLE: Unauthorized response."),
        )
        assertEquals(
            OfflineBannerDetailKind.TIMEOUT,
            classifyOfflineBannerDetail("api 504 TIMEOUT: no route to host"),
        )
        assertEquals(
            OfflineBannerDetailKind.TLS_ERROR,
            classifyOfflineBannerDetail("TLS_HANDSHAKE_FAILED: connection refused"),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("api 404 NOT_FOUND: Room not found."),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("api 400 INVALID_PAYLOAD: [\"synthetic\"]"),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("api 502 UNKNOWN: synthetic"),
        )

        // Codex R4 P3-1: structured non-connectivity API codes MUST NOT fall through to prose scanning,
        // and unstructured prose numeric status matching MUST require word boundaries.
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("api 404 NOT_FOUND: Room 4031 not found"),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("""api 400 INVALID_PAYLOAD: ["timeout"]"""),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("Room 4031 not found"),
        )
        assertEquals(
            OfflineBannerDetailKind.NONE,
            classifyOfflineBannerDetail("Ticket 14012 unavailable"),
        )
        assertEquals(
            OfflineBannerDetailKind.DNS_UNREACHABLE,
            classifyOfflineBannerDetail("api 503 SERVICE_UNAVAILABLE: no such host"),
        )
        assertEquals(
            OfflineBannerDetailKind.CONNECTION_REFUSED,
            classifyOfflineBannerDetail("api 502 BAD_GATEWAY: connection refused"),
        )

        // Codex R2 P3-1: wrapped API errors retain non-NONE category BOTH before and after sanitizeCoreErrorMessage stripping
        val rawUnreachable = "api 503 HOST_UNREACHABLE: Desktop did not respond in time."
        assertEquals(OfflineBannerDetailKind.DNS_UNREACHABLE, classifyOfflineBannerDetail(rawUnreachable))
        val strippedUnreachable = sanitizeCoreErrorMessage(rawUnreachable)
        assertEquals("Desktop did not respond in time.", strippedUnreachable)
        assertEquals(OfflineBannerDetailKind.TIMEOUT, classifyOfflineBannerDetail(strippedUnreachable))

        val rawUnauth = "api 401 UNAUTHORIZED: Sign in again."
        assertEquals(OfflineBannerDetailKind.AUTH_REQUIRED, classifyOfflineBannerDetail(rawUnauth))
        val strippedUnauth = sanitizeCoreErrorMessage(rawUnauth)
        assertEquals("Sign in again.", strippedUnauth)
        assertEquals(OfflineBannerDetailKind.AUTH_REQUIRED, classifyOfflineBannerDetail(strippedUnauth))

        // End-to-end WorkspaceSnapshot.merge preserves pre-strip DNS_UNREACHABLE and AUTH_REQUIRED categories
        val host = HostProfileDto(
            id = "host_studio",
            name = "Studio Mac",
            primaryUrl = "https://studio.local:48210",
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human", displayName = "Owner")),
            account = AccountRefDto(id = "acc_1"),
        )
        val baseCore = CoreScopeDto(
            demoMode = false,
            activeHost = host,
            phase = "connected",
            online = true,
            tenantId = "ten_1",
            identity = identity,
        )
        val baseState = LingerUiState(
            route = AppRoute.Main(RootTab.ROOMS),
            nativeCoreActive = true,
            core = baseCore,
            settingsScope = SettingsScopeDto(hosts = listOf(host), activeHost = host),
        )
        val snap503Core = baseCore.copy(phase = "disconnected", online = false, transientError = rawUnreachable)
        val merged503 = requireNotNull(
            WorkspaceSnapshot(
                SnapshotResponseDto(
                    ok = true,
                    rev = 2,
                    data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(snap503Core)),
                ),
                baseState.identityKey(),
            ).merge(baseState),
        )
        assertEquals(BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK, merged503.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.DNS_UNREACHABLE, merged503.bannerErrorDetailKind)
        assertEquals(OfflineBannerDetailKind.DNS_UNREACHABLE, merged503.lastCoreTransientDetailKind)
        val slot503 = resolveWorkspaceRecoverySlot(merged503).slot as? WorkspaceRecoverySlot.Offline
        assertNotNull(slot503)
        assertEquals(OfflineBannerDetailKind.DNS_UNREACHABLE, slot503!!.banner.detailKind)
        assertEquals(
            BannerToastContent.LocalizedDetail(OfflineBannerDetailKind.DNS_UNREACHABLE),
            resolveBannerToastContent(merged503.bannerError, merged503.bannerErrorOrigin, merged503.bannerErrorDetailKind),
        )

        val snap401Core = baseCore.copy(phase = "disconnected", online = false, transientError = rawUnauth)
        val merged401 = requireNotNull(
            WorkspaceSnapshot(
                SnapshotResponseDto(
                    ok = true,
                    rev = 3,
                    data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(snap401Core)),
                ),
                merged503.identityKey(),
            ).merge(merged503),
        )
        assertEquals(BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK, merged401.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.AUTH_REQUIRED, merged401.bannerErrorDetailKind)
        assertEquals(
            BannerToastContent.LocalizedDetail(OfflineBannerDetailKind.AUTH_REQUIRED),
            resolveBannerToastContent(merged401.bannerError, merged401.bannerErrorOrigin, merged401.bannerErrorDetailKind),
        )

        // Codex R5 P3-1: authoritative pre-classified NONE MUST NOT re-scan stripped prose ("timeout" / "forbidden")
        for (rawNonConnectivity in listOf(
            "api 409 CONFLICT: timeout",
            "api 422 UNPROCESSABLE_ENTITY: forbidden",
            "api 404 NOT_FOUND: Room 4031 not found",
        )) {
            val snapCore = baseCore.copy(phase = "disconnected", online = false, transientError = rawNonConnectivity)
            val merged = requireNotNull(
                WorkspaceSnapshot(
                    SnapshotResponseDto(
                        ok = true,
                        rev = 4,
                        data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(snapCore)),
                    ),
                    baseState.identityKey(),
                ).merge(baseState),
            )
            assertEquals(BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK, merged.bannerErrorOrigin)
            assertEquals(OfflineBannerDetailKind.NONE, merged.bannerErrorDetailKind)
            assertEquals(OfflineBannerDetailKind.NONE, merged.lastCoreTransientDetailKind)
            val offlineSlot = resolveWorkspaceRecoverySlot(merged).slot as? WorkspaceRecoverySlot.Offline
            assertNotNull(offlineSlot)
            assertEquals(OfflineBannerDetailKind.NONE, offlineSlot!!.banner.detailKind)
            assertEquals(
                BannerToastContent.GenericFallback,
                resolveBannerToastContent(merged.bannerError, merged.bannerErrorOrigin, merged.bannerErrorDetailKind),
            )

            // Same guarantee via LingerUiState.withUntrustedBannerError (without fallback -> GenericFallback; with fallback -> SafeText)
            val stateNoFallback = baseState.copy(core = snapCore.copy(transientError = null))
                .withUntrustedBannerError(rawNonConnectivity)
            assertEquals(OfflineBannerDetailKind.NONE, stateNoFallback.bannerErrorDetailKind)
            assertEquals(
                BannerToastContent.GenericFallback,
                resolveBannerToastContent(
                    stateNoFallback.bannerError,
                    stateNoFallback.bannerErrorOrigin,
                    stateNoFallback.bannerErrorDetailKind,
                ),
            )
            val noFallbackSlot = resolveWorkspaceRecoverySlot(stateNoFallback).slot as? WorkspaceRecoverySlot.Offline
            assertNotNull(noFallbackSlot)
            assertEquals(OfflineBannerDetailKind.NONE, noFallbackSlot!!.banner.detailKind)

            val stateWithFallback = baseState.copy(core = snapCore.copy(transientError = null))
                .withUntrustedBannerError(rawNonConnectivity, fallbackTrustedMessage = "Couldn't sync that change. Try again.")
            assertEquals(BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE, stateWithFallback.bannerErrorOrigin)
            assertEquals(OfflineBannerDetailKind.NONE, stateWithFallback.bannerErrorDetailKind)
            assertEquals(
                BannerToastContent.SafeText("Couldn't sync that change. Try again."),
                resolveBannerToastContent(
                    stateWithFallback.bannerError,
                    stateWithFallback.bannerErrorOrigin,
                    stateWithFallback.bannerErrorDetailKind,
                ),
            )
        }
    }

    @Test
    fun `typed BannerErrorOrigin blocks untrusted raw leaks on toast and Connect without dropping unknown errors`() {
        // Blank or null bannerError ALWAYS returns null
        assertNull(resolveBannerToastContent(null, BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK))
        assertNull(resolveBannerToastContent("", BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK))
        assertNull(resolveBannerToastContent("   ", BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK))
        assertNull(resolveBannerToastContent(null, BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE))
        assertNull(resolveBannerToastContent("   ", BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE))

        // Codex R3 P2-1 & P1-2: non-blank unknown untrusted errors NEVER emit SafeText AND NEVER drop to null
        val notFoundContent = resolveBannerToastContent(
            rawBannerError = "api 404 NOT_FOUND: Room not found.",
            origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
        )
        assertEquals(BannerToastContent.GenericFallback, notFoundContent)
        assertFalse(notFoundContent is BannerToastContent.SafeText)

        val unknown502Content = resolveBannerToastContent(
            rawBannerError = "api 502 UNKNOWN: synthetic",
            origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
        )
        assertEquals(BannerToastContent.GenericFallback, unknown502Content)
        assertFalse(unknown502Content is BannerToastContent.SafeText)

        // Codex R3 P1-2: Connect route error `api 400 INVALID_PAYLOAD: ["synthetic"]` never leaks raw payload
        val connectRouteState = LingerUiState(route = AppRoute.Connect)
            .withUntrustedBannerError("""api 400 INVALID_PAYLOAD: ["synthetic"]""")
        assertEquals(BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK, connectRouteState.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.NONE, connectRouteState.bannerErrorDetailKind)
        val connectContent = resolveBannerToastContent(
            rawBannerError = connectRouteState.bannerError,
            origin = connectRouteState.bannerErrorOrigin,
            preClassifiedDetailKind = connectRouteState.bannerErrorDetailKind,
        )
        assertEquals(BannerToastContent.GenericFallback, connectContent)
        assertFalse(connectContent is BannerToastContent.SafeText)

        // Adversarial raw strings collapse to GenericFallback (zero raw leakage into SafeText)
        for (raw in listOf(
            """["synthetic"]""",
            "request_id=sample&key=synthetic",
            "/relay?code=123456&sig=DEMO",
            """{"password":"synthetic"}""",
            "ftp://example.test/path",
            "Unknown arbitrary server string",
        )) {
            val resolved = resolveBannerToastContent(
                rawBannerError = raw,
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            )
            assertEquals("Expected GenericFallback for $raw", BannerToastContent.GenericFallback, resolved)
            assertFalse(resolved is BannerToastContent.SafeText)
        }
        assertEquals(
            BannerToastContent.LocalizedDetail(OfflineBannerDetailKind.TIMEOUT),
            resolveBannerToastContent(
                rawBannerError = "Get https://10.0.0.1:48210/v0/ping: i/o timeout",
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            ),
        )

        // Action errors with trusted fallback preserve specific network details OR fall back to trusted resource
        val action404 = LingerUiState().withUntrustedBannerError(
            rawMessage = "api 404 NOT_FOUND: Room not found.",
            fallbackTrustedMessage = "Couldn't sync that change. Try again.",
        )
        assertEquals(BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE, action404.bannerErrorOrigin)
        assertEquals("Couldn't sync that change. Try again.", action404.bannerError)
        assertEquals(
            BannerToastContent.SafeText("Couldn't sync that change. Try again."),
            resolveBannerToastContent(action404.bannerError, action404.bannerErrorOrigin, action404.bannerErrorDetailKind),
        )

        // Codex R4 P3-1: structured non-connectivity API codes containing prose digits/keywords still use fallback/GenericFallback
        val action404Room4031 = LingerUiState().withUntrustedBannerError(
            rawMessage = "api 404 NOT_FOUND: Room 4031 not found",
            fallbackTrustedMessage = "Couldn't sync that change. Try again.",
        )
        assertEquals(BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE, action404Room4031.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.NONE, action404Room4031.bannerErrorDetailKind)
        assertEquals(
            BannerToastContent.SafeText("Couldn't sync that change. Try again."),
            resolveBannerToastContent(
                action404Room4031.bannerError,
                action404Room4031.bannerErrorOrigin,
                action404Room4031.bannerErrorDetailKind,
            ),
        )
        assertEquals(
            BannerToastContent.GenericFallback,
            resolveBannerToastContent(
                rawBannerError = "api 404 NOT_FOUND: Room 4031 not found",
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            ),
        )

        val action400TimeoutProse = LingerUiState().withUntrustedBannerError(
            rawMessage = """api 400 INVALID_PAYLOAD: ["timeout"]""",
            fallbackTrustedMessage = "Couldn't sync that change. Try again.",
        )
        assertEquals(BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE, action400TimeoutProse.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.NONE, action400TimeoutProse.bannerErrorDetailKind)
        assertEquals(
            BannerToastContent.SafeText("Couldn't sync that change. Try again."),
            resolveBannerToastContent(
                action400TimeoutProse.bannerError,
                action400TimeoutProse.bannerErrorOrigin,
                action400TimeoutProse.bannerErrorDetailKind,
            ),
        )
        assertEquals(
            BannerToastContent.GenericFallback,
            resolveBannerToastContent(
                rawBannerError = """api 400 INVALID_PAYLOAD: ["timeout"]""",
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            ),
        )

        val action401 = LingerUiState().withUntrustedBannerError(
            rawMessage = "api 401 UNAUTHORIZED: TLS certificate timeout",
            fallbackTrustedMessage = "Couldn't sync that change. Try again.",
        )
        assertEquals(BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK, action401.bannerErrorOrigin)
        assertEquals(OfflineBannerDetailKind.AUTH_REQUIRED, action401.bannerErrorDetailKind)
        assertEquals(
            BannerToastContent.LocalizedDetail(OfflineBannerDetailKind.AUTH_REQUIRED),
            resolveBannerToastContent(action401.bannerError, action401.bannerErrorOrigin, action401.bannerErrorDetailKind),
        )

        // OfflineWorkspaceBanner detail stays NONE for unknown untrusted errors (no generic request text on connectivity banner)
        val offlineWith404 = LingerUiState(
            route = AppRoute.Main(RootTab.ROOMS),
            nativeCoreActive = true,
            core = CoreScopeDto(
                demoMode = false,
                activeHost = HostProfileDto(
                    id = "host_studio",
                    name = "Studio Mac",
                    primaryUrl = "https://studio.local:48210",
                    accountId = "acc_1",
                    tenantId = "ten_1",
                ),
                phase = "disconnected",
                online = false,
                tenantId = "ten_1",
            ),
        ).withUntrustedBannerError("api 404 NOT_FOUND: Room not found.")
        val offlineBanner404 = resolveWorkspaceRecoverySlot(offlineWith404).slot as? WorkspaceRecoverySlot.Offline
        assertNotNull(offlineBanner404)
        assertEquals(OfflineBannerDetailKind.NONE, offlineBanner404!!.banner.detailKind)

        // Trusted local Android string resource passes cleanly while still blocking unsafe shapes
        val trustedState = LingerUiState().withTrustedBannerError("Couldn't sync that change. Try again.")
        assertEquals(BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE, trustedState.bannerErrorOrigin)
        assertEquals(
            BannerToastContent.SafeText("Couldn't sync that change. Try again."),
            resolveBannerToastContent(
                rawBannerError = trustedState.bannerError,
                origin = trustedState.bannerErrorOrigin,
            ),
        )
        assertEquals(
            BannerToastContent.GenericFallback,
            resolveBannerToastContent("""["synthetic"]""", BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE),
        )
        assertEquals(
            BannerToastContent.GenericFallback,
            resolveBannerToastContent("request_id=sample&key=synthetic", BannerErrorOrigin.TRUSTED_LOCAL_RESOURCE),
        )
    }

    @Test
    fun `uiState overload suppresses adversarial host names, raw transient errors, blank IDs, and pending pair gate`() {
        val urlHost = HostProfileDto(
            id = "host_studio",
            name = "Bearer SYNTHETIC",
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
