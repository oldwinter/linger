package dev.oldwinter.lingerx.core

import androidx.compose.ui.text.style.TextOverflow
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.PairConfirmEndpointDisplayPolicy
import dev.oldwinter.lingerx.ui.components.buildPairConfirmEndpointDisplay
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

class DeepLinkSecurityControllerTest {

    private val sampleDigestBytes: ByteArray = ByteArray(32) { idx -> (idx + 1).toByte() }
    private val sampleFp: String = Base64.getUrlEncoder().withoutPadding().encodeToString(sampleDigestBytes)
    private val sampleFpShort: String = "0102-0304-0506-0708"

    private val sampleHostKeyBytes: ByteArray = ByteArray(32) { idx -> (0xA0 + idx).toByte() }
    private val sampleHostKey: String = Base64.getUrlEncoder().withoutPadding().encodeToString(sampleHostKeyBytes)
    private val sampleHostKeyShort: String = expectedGroupedSha256(sampleHostKeyBytes)

    private val existingHost = HostProfileDto(
        id = "host_existing",
        name = "Workstation Pro",
        primaryUrl = "https://192.168.1.10:48210",
    )

    private val connected = CoreScopeDto(phase = "connected", tenantId = "t",
        activeHost = existingHost.copy(accountId = "a", tenantId = "t"),
        identity = CurrentIdentityDto(listOf(ActorDto("me", "t", "human")), AccountRefDto("a")))

    private fun expectedGroupedSha256(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val hex = digest.take(8).joinToString("") { b -> "%02X".format(b.toInt() and 0xFF) }
        return "${hex.substring(0, 4)}-${hex.substring(4, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}"
    }

    @Test fun coldOrUnlockRouteMustWaitForTheSelectedAccountAndOnlyRunOnce() {
        val target = "lingerx://room/second_page"
        val host = existingHost.copy(accountId = "a", tenantId = "t")
        val h = Harness(LingerUiState(settingsScope = SettingsScopeDto(hosts = listOf(host), activeHost = host)))
        h.controller.handleDeepLink(target)
        h.state = h.state.copy(nativeCoreActive = true)
        h.controller.flushPendingIfReady()
        assertEquals(target, h.controller.pendingDeepLink)
        h.state = h.state.copy(core = CoreScopeDto(activeHost = host, phase = "connected", sseState = "connected"))
        h.controller.flushPendingIfReady()
        assertTrue(h.dispatched.isEmpty())
        h.state = h.state.copy(core = h.state.core.copy(identity = CurrentIdentityDto(
            listOf(ActorDto("me", "t", "human")), AccountRefDto("a")), tenantId = "t"))
        repeat(2) { h.controller.flushPendingIfReady() }
        assertEquals(listOf(target), h.routedLinks)
        assertNull(h.controller.pendingDeepLink)
    }

    @Test fun quarantineNeverDispatchesOrReplaysARoomLink() {
        val h = Harness(LingerUiState(nativeCoreActive = true, workspaceBlocked = true))
        h.controller.handleDeepLink("lingerx://room/secret")
        h.state = h.state.copy(workspaceBlocked = false)
        h.controller.flushPendingIfReady()
        assertTrue(h.dispatched.isEmpty())
        assertNull(h.controller.pendingDeepLink)
    }

    @Test fun savedHostHydrationCannotDismissAPairPreviewOrCarryItAcrossAccounts() {
        val boot = LingerUiState(settingsScope = SettingsScopeDto(activeHost = connected.activeHost))
        for (locked in listOf(false, true)) {
            val h = Harness(boot.copy(nativeCoreActive = locked, core = CoreScopeDto(biometricLocked = locked)))
            val uri = if (locked) relayPairUri() else lanPairUri()
            h.controller.handleDeepLink(uri)
            h.state = boot.copy(nativeCoreActive = true)
            assertTrue(h.controller.holdsStartup(h.state))
            h.controller.flushPendingIfReady()
            assertTrue(h.controller.holdsStartup(h.state))
            assertEquals(boot.route, h.state.route)
            val preview = checkNotNull(h.state.pendingPairConfirmation)
            assertEquals(uri, preview.rawUri)
            assertEquals(preview, h.state.withWorkspaceCore(connected).pendingPairConfirmation)
            assertNull(h.state.withWorkspaceCore(connected.copy(activeHost =
                connected.activeHost!!.copy(accountId = "other"))).pendingPairConfirmation)
            h.controller.cancelPendingPair()
            assertFalse(h.controller.holdsStartup(h.state))
            assertNull(h.state.withWorkspaceCore(connected).pendingPairConfirmation)
            assertTrue(h.confirmedPairs.isEmpty())
        }
    }

    @Test fun waitingRoomLinkNeverCrossesProfilesOrSurvivesRevocation() {
        val target = "lingerx://room/shared"
        val boot = LingerUiState(nativeCoreActive = true, settingsScope = SettingsScopeDto(activeHost = connected.activeHost))
        for (cancel in listOf(false, true)) {
            val h = Harness(boot)
            h.controller.handleDeepLink(target)
            assertEquals(target, h.controller.pendingDeepLink)
            if (cancel) h.controller.revoke()
            h.state = boot.copy(core = if (cancel) connected else connected.copy(
                activeHost = connected.activeHost!!.copy(id = "different")))
            h.controller.flushPendingIfReady()
            assertNull(h.controller.pendingDeepLink)
            assertTrue(h.routedLinks.isEmpty())
            assertTrue(h.dispatched.isEmpty())
        }
    }

    @Test fun unlockWaitsForNativeAcknowledgmentAndANewerLockAlwaysWins() {
        for (mode in listOf("ok", "failed", "relocked")) {
            var screen = LingerUiState(nativeCoreActive = true, core = connected.copy(biometricLocked = true))
            var generation = 1L
            var resumed = false
            val settings = SettingsController(scope = CoroutineScope(Dispatchers.Unconfined),
                currentState = { screen }, updateState = { screen = it(screen) },
                refresh = {}, showMessage = { _, _ -> }, strings = { "" }, onHostSwitched = {}, onSignedOut = {},
                onBiometricUnlocked = { resumed = true }, hostGeneration = { generation },
                dispatch = { type, _ ->
                    assertEquals("lifecycle.setBiometricLocked", type)
                    assertTrue(screen.core.biometricLocked && !resumed)
                    if (mode == "relocked") generation++
                    ActionResponseDto(ok = mode != "failed")
                }, ioDispatcher = Dispatchers.Unconfined)
            settings.reportBiometricLocked(false)
            assertEquals(mode == "ok", resumed)
            assertEquals(mode != "ok", screen.core.biometricLocked)
        }
    }

    private fun lanPairUri(
        host: String = "192.168.1.42",
        port: Int = 48210,
        name: String = "Studio+Mac",
        extraQuery: String = "",
    ): String = buildString {
        append("lingerx://pair?v=1&host=")
        append(host)
        append("&port=")
        append(port)
        append("&tls=1&fp=")
        append(sampleFp)
        append("&code=pair_secret_123&name=")
        append(name)
        if (extraQuery.isNotEmpty()) {
            append('&')
            append(extraQuery)
        }
    }

    private fun relayPairUri(
        name: String = "Home Mac Mini",
        relayUrl: String = "wss://relay.linger.example/ws",
        lanUrl: String = "wss://192.168.1.55:48211/ws",
    ): String {
        val json = """
            {
              "v": 1,
              "name": "$name",
              "host_key": "$sampleHostKey",
              "invite": "inv_token_abc123",
              "relays": [{"id": "r1", "url": "$relayUrl", "label": "Primary"}],
              "lan": ["$lanUrl"]
            }
        """.trimIndent()
        val encoded = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(json.toByteArray(StandardCharsets.UTF_8))
        return "lingerx://pair?d=$encoded"
    }

    @Test fun failedPairReleasesStartupButSuccessfulPreviewAndLockHoldIt() {
        val idle = LingerUiState(nativeCoreActive = true,
            settingsScope = SettingsScopeDto(activeHost = existingHost, hosts = listOf(existingHost)))
        val failure = Harness(idle, failOpen = true)
        failure.controller.handleDeepLink(lanPairUri())
        assertTrue(failure.bannerErrors.isNotEmpty())
        assertEquals(1, failure.idleCallbacks)
        val preview = Harness(idle)
        preview.controller.handleDeepLink(lanPairUri())
        assertTrue(preview.controller.holdsStartup(preview.state))
        assertEquals(0, preview.idleCallbacks)
        assertFalse(preview.state.canStartHost(existingHost))
        preview.controller.cancelPendingPair()
        assertTrue(preview.state.canStartHost(existingHost))
        val locked = Harness(idle.copy(core = CoreScopeDto(biometricLocked = true)), failOpen = true)
        locked.controller.handleDeepLink(lanPairUri())
        assertEquals(0, locked.idleCallbacks)
        assertTrue(locked.dispatched.isEmpty())
        val invalid = Harness(idle.copy(core = CoreScopeDto(pendingPairUri = "lingerx://pair?invalid")))
        invalid.controller.flushPendingIfReady()
        assertFalse(invalid.controller.holdsStartup(invalid.state))
        assertEquals(1, invalid.idleCallbacks)
        assertTrue(invalid.confirmedPairs.isEmpty())
        val malformed = Harness(idle.copy(core = CoreScopeDto(pendingPairUri = "invalid")))
        malformed.controller.flushPendingIfReady()
        assertFalse(malformed.controller.holdsStartup(malformed.state))
        assertEquals(1, malformed.idleCallbacks)
        assertTrue(malformed.confirmedPairs.isEmpty())
    }

    @Test fun successfulConsumptionWinsOverAConcurrentStopWithoutReplayingAcrossTheLock() {
        val uri = lanPairUri()
        for (locked in listOf(false, true)) {
            val h = Harness(LingerUiState(nativeCoreActive = true, core = CoreScopeDto(pendingPairUri = uri)))
            h.afterConsume = {
                h.controller.revoke()
                h.state = h.state.copy(core = h.state.core.copy(suspended = true, biometricLocked = locked))
            }
            h.controller.flushPendingIfReady()
            assertTrue(h.state.core.pendingPairUri.isBlank())
            h.state = h.state.copy(core = h.state.core.copy(suspended = false, biometricLocked = false))
            h.controller.flushPendingIfReady()
            assertEquals(1, h.dispatched.count { it.first == "lifecycle.consumePendingPairUri" })
            assertTrue(h.bannerErrors.isEmpty())
            assertNull(h.state.pendingPairConfirmation)
            assertTrue(h.confirmedPairs.isEmpty())
        }
    }

    @Test fun emptyNativePairQueueDoesNotReportAnInvalidLinkOrEraseANewerRequest() {
        val link = lanPairUri()
        val h = Harness(LingerUiState(nativeCoreActive = true))
        h.state = h.state.copy(core = h.state.core.copy(pendingPairUri = link))
        h.afterConsume = {}
        h.controller.flushPendingIfReady()
        assertTrue(h.state.core.pendingPairUri.isEmpty())
        assertTrue(h.bannerErrors.isEmpty())
        val newer = relayPairUri()
        val replacement = Harness(LingerUiState(nativeCoreActive = true, core = CoreScopeDto(pendingPairUri = link)))
        replacement.afterConsume = {
            replacement.state = replacement.state.copy(core = replacement.state.core.copy(pendingPairUri = newer))
        }
        replacement.controller.flushPendingIfReady()
        assertEquals(newer, replacement.state.core.pendingPairUri)
        assertNull(replacement.state.pendingPairConfirmation)
        assertTrue(replacement.bannerErrors.isEmpty())
    }

    @Test fun aStopAfterOpenRevokesBothNativeQueuesEvenWhenTheSnapshotArrivesLate() {
        for (link in listOf(lanPairUri(), "lingerx://room/second_page")) {
            for (locked in listOf(false, true)) for (late in listOf(false, true)) {
                val h = Harness(LingerUiState(nativeCoreActive = true, core = connected))
                h.afterOpen = {
                    if (!late) h.publishQueue()
                    h.controller.revoke()
                    h.state = h.state.copy(core = connected.copy(suspended = !locked, biometricLocked = locked))
                }
                h.controller.handleDeepLink(link)
                assertEquals(1, h.dispatched.size)
                h.state = h.state.copy(core = connected)
                if (late) h.controller.flushPendingIfReady()
                h.publishQueue()
                repeat(2) { h.controller.flushPendingIfReady() }
                assertNull(h.state.pendingPairConfirmation)
                assertTrue(h.routedLinks.isEmpty() && h.confirmedPairs.isEmpty() && h.bannerErrors.isEmpty())
                assertTrue(h.state.core.pendingPairUri.isEmpty() && h.state.core.pendingDeepLink.isEmpty())
                h.afterOpen = null
                h.controller.handleDeepLink(link)
                if (link == lanPairUri()) {
                    assertNotNull(h.state.pendingPairConfirmation)
                    assertTrue(h.confirmedPairs.isEmpty())
                    h.controller.confirmPendingPair()
                    assertEquals(1, h.confirmedPairs.size)
                } else assertEquals(listOf(link), h.routedLinks)
            }
        }
    }

    @Test fun aNewTapWhileTheRevokedOpenIsReturningIsNotLost() {
        for (newer in listOf(lanPairUri(), relayPairUri(), "lingerx://room/second_page")) {
            val h = Harness(LingerUiState(nativeCoreActive = true, core = connected))
            h.afterOpen = {
                h.afterOpen = null
                h.publishQueue()
                h.controller.revoke()
                h.state = h.state.copy(core = h.state.core.copy(biometricLocked = true))
                h.controller.flushPendingIfReady()
                h.state = h.state.copy(core = h.state.core.copy(biometricLocked = false))
                h.controller.handleDeepLink(newer)
            }
            h.controller.handleDeepLink(lanPairUri())
            h.publishQueue()
            h.controller.flushPendingIfReady()
            assertEquals(2, h.dispatched.count { it.first == "lifecycle.openUrl" })
            if (newer.startsWith("lingerx://room")) {
                assertEquals(listOf(newer), h.routedLinks)
                assertNull(h.state.pendingPairConfirmation)
            } else assertTrue(h.state.pendingPairConfirmation?.rawUri == newer)
            assertTrue(h.confirmedPairs.isEmpty())
            assertTrue(h.bannerErrors.isEmpty())
        }
    }

    @Test fun aForegroundPocketOrApprovalOverwriteWinsOnlyInTheSameUnlockedVisit() {
        val first = "lingerx://room/first"
        val initial = LingerUiState(nativeCoreActive = true, core = connected)
        val foreign = Harness(initial)
        foreign.afterOpen = { foreign.replaceFromNative("lingerx://room/first?host_id=another") }
        foreign.controller.handleDeepLink(first)
        assertTrue(foreign.routedLinks.isEmpty())
        for (replacement in listOf("lingerx://approval/d1?room_id=r", "lingerx://room/r?message=m&host_id=host_existing")) {
            val h = Harness(initial)
            h.afterOpen = { h.publishQueue(); h.replaceFromNative(replacement) }
            h.controller.handleDeepLink(first)
            h.controller.flushPendingIfReady()
            assertEquals(listOf(replacement), h.routedLinks)

            val onRead = Harness(initial.copy(core = connected.copy(pendingDeepLink = first)))
            onRead.replaceFromNative(replacement)
            onRead.controller.flushPendingIfReady()
            assertEquals(listOf(replacement), onRead.routedLinks)

            val other = Harness(initial)
            other.afterOpen = {
                other.replaceFromNative(replacement)
                other.state = initial.copy(core = connected.copy(activeHost = existingHost.copy(id = "other")))
            }
            other.controller.handleDeepLink(first)
            assertTrue(other.routedLinks.isEmpty())

            val locked = Harness(initial)
            locked.afterOpen = {
                locked.controller.revoke()
                locked.state = initial.copy(core = connected.copy(biometricLocked = true))
                locked.replaceFromNative(first)
                locked.publishQueue()
            }
            locked.controller.handleDeepLink(first)
            assertEquals(1, locked.dispatched.size)
            locked.state = initial
            locked.controller.flushPendingIfReady()
            assertTrue(locked.routedLinks.isEmpty())
            locked.replaceFromNative(replacement)
            locked.publishQueue()
            locked.controller.flushPendingIfReady()
            assertEquals(listOf(replacement), locked.routedLinks)
        }
    }

    @Test fun aDelayedNativeConnectionEventDoesNotResetTheRouteAfterRevocation() {
        val idle = LingerUiState(nativeCoreActive = true, route = AppRoute.Main(RootTab.MORE),
            settingsScope = SettingsScopeDto(hosts = listOf(existingHost)))
        for (origin in listOf(idle, idle.copy(core = connected), idle.copy(core = CoreScopeDto(demoMode = true)))) {
            val h = Harness(origin)
            h.controller.revoke()
            assertEquals(origin, h.controller.connectionDestination(origin))
        }
        val fresh = idle.copy(settingsScope = SettingsScopeDto())
        assertEquals(AppRoute.Connect, Harness(fresh).controller.connectionDestination(fresh).route)
    }

    @Test fun aRejectedConsumeCannotPresentOnRetryOrLoop() {
        val h = Harness(LingerUiState(nativeCoreActive = true, core = connected))
        val link = relayPairUri()
        // Go also accepts an otherwise valid d payload with a fragment.
        assertNull(PairUriPreviewParser.parse(link + "#extra"))
        h.deny = true
        h.afterOpen = { h.publishQueue() }
        h.controller.handleDeepLink(link)
        assertEquals(2, h.dispatched.size)
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.controller.holdsStartup(h.state))
        h.deny = false
        h.controller.flushPendingIfReady()
        assertNull(h.state.pendingPairConfirmation)
        assertFalse(h.controller.holdsStartup(h.state))
        assertTrue(h.bannerErrors.isEmpty())
        h.controller.handleDeepLink(link)
        assertNotNull(h.state.pendingPairConfirmation)
    }

    private class Harness(initialState: LingerUiState, failOpen: Boolean = false) {
        var deny = false
        fun replaceFromNative(link: String) { corePendingDeepLink = link }
        var afterOpen: (() -> Unit)? = null
        fun publishQueue() {
            state = state.copy(core = state.core.copy(
                pendingPairUri = corePendingPairUri, pendingDeepLink = corePendingDeepLink))
        }
        var afterConsume: (() -> Unit)? = null
        var idleCallbacks = 0
        var state: LingerUiState = initialState
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val routedLinks = mutableListOf<String>()
        val confirmedPairs = mutableListOf<Pair<String, Boolean>>()
        val bannerErrors = mutableListOf<String>()
        private var corePendingPairUri: String = initialState.core.pendingPairUri
        private var corePendingDeepLink: String = initialState.core.pendingDeepLink

        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        private fun nativeConnectRoute() {
            state = controller.connectionDestination(state)
        }

        val controller: DeepLinkSecurityController = DeepLinkSecurityController(
            scope = scope,
            currentState = { state },
            updateState = { transform -> state = transform(state) },
            dispatch = { type, payload ->
                dispatched += type to payload
                if (failOpen && type == "lifecycle.openUrl" || deny && type.startsWith("lifecycle.consume"))
                    ActionResponseDto(ok = false) else when (type) {
                    "lifecycle.openUrl" -> {
                        val url = ((payload as? JsonObject)?.get("url") as? JsonPrimitive)?.contentOrNull.orEmpty()
                        when (DeepLinkRoutes.resolve(url)) {
                            is DeepLinkDestination.Pair -> {
                                corePendingPairUri = url
                                nativeConnectRoute()
                                afterOpen?.invoke()
                                ActionResponseDto(
                                    ok = true,
                                    data = buildJsonObject {
                                        put("kind", "pair")
                                        put("raw_uri", url)
                                    },
                                )
                            }

                            DeepLinkDestination.None -> ActionResponseDto(
                                ok = false,
                                code = "INVALID_DEEP_LINK",
                                message = "invalid deep-link URI",
                            )

                            else -> {
                                corePendingDeepLink = url
                                afterOpen?.invoke()
                                ActionResponseDto(
                                    ok = true,
                                    data = buildJsonObject {
                                        put("kind", "route")
                                        put("raw_uri", url)
                                    },
                                )
                            }
                        }
                    }

                    "lifecycle.consumePendingPairUri" -> {
                        val uri = corePendingPairUri
                        corePendingPairUri = ""
                        afterConsume?.invoke() ?: run { state = state.copy(core = state.core.copy(pendingPairUri = "")) }
                        ActionResponseDto(ok = true, data = buildJsonObject { put("uri", uri) })
                    }

                    "lifecycle.consumePendingDeepLink" -> {
                        val uri = corePendingDeepLink
                        corePendingDeepLink = ""
                        state = state.copy(core = state.core.copy(pendingDeepLink = ""))
                        ActionResponseDto(ok = true, data = buildJsonObject { put("uri", uri) })
                    }

                    else -> ActionResponseDto(ok = true)
                }
            },
            refreshScopes = {},
            onRouteDeepLink = { uri -> routedLinks += uri },
            onConfirmPairUri = { uri, isRelay -> confirmedPairs += uri to isRelay },
            onBannerError = { msg ->
                bannerErrors += msg
                state = state.copy(bannerError = msg)
            },
            strings = { resId ->
                when (resId) {
                    R.string.connect_pair_link_invalid -> "INVALID_PAIR_LINK"
                    else -> "STR_$resId"
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            onPairSettled = { if (state.pendingPairConfirmation == null) idleCallbacks++ },
        )

        val settings = SettingsController(
            scope = scope,
            currentState = { state },
            updateState = { transform -> state = transform(state) },
            refresh = {},
            showMessage = { _, _ -> },
            strings = { "ok" },
            onHostSwitched = {},
            onSignedOut = {},
            onBiometricUnlocked = { controller.flushPendingIfReady() },
            dispatch = { type, payload ->
                dispatched += type to payload
                ActionResponseDto(ok = true)
            },
            ioDispatcher = Dispatchers.Unconfined,
        )
    }

    @Test
    fun `biometric lock defers pair deep link until unlock and still requires explicit confirmation`() {
        val pairUri = lanPairUri(extraQuery = "ts=100.64.1.8")
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(
                    phase = "connected",
                    activeHost = existingHost,
                    biometricLocked = true,
                    prefs = AppPreferencesDto(biometricLock = true),
                ),
            ),
        )

        // Incoming external pair intent while locked MUST NOT dispatch, pair, or mutate active host.
        h.controller.handleDeepLink(pairUri)
        assertTrue(h.confirmedPairs.isEmpty())
        assertTrue(h.dispatched.isEmpty())
        assertNull(h.state.pendingPairConfirmation)
        assertEquals("host_existing", h.state.core.activeHost?.id)
        assertEquals(pairUri, h.controller.pendingDeepLink)

        // Calling confirmPendingPair while locked is also blocked (fail closed).
        h.controller.confirmPendingPair()
        assertTrue(h.confirmedPairs.isEmpty())

        // Unlocking via SettingsController releases the stashed link ONLY into pending confirmation.
        h.settings.reportBiometricLocked(false)
        assertFalse(h.state.core.biometricLocked)
        assertNull(h.controller.pendingDeepLink)
        assertTrue(
            "Unlocking must never silently invoke pairWithUri",
            h.confirmedPairs.isEmpty(),
        )
        assertEquals("host_existing", h.state.core.activeHost?.id)

        val pending = h.state.pendingPairConfirmation
        assertNotNull(pending)
        assertEquals("Studio Mac", pending!!.hostName)
        assertEquals("https://192.168.1.42:48210", pending.targetAddress)
        assertEquals("https://100.64.1.8:48210", pending.secondaryEndpoint)
        assertEquals(PairConfirmationMode.LAN, pending.mode)
        assertEquals(PairIdentityKind.TLS_FINGERPRINT, pending.identityKind)
        assertEquals(sampleFpShort, pending.identitySummary)
        assertFalse(pending.isRelayUri)
        assertTrue(pending.tlsEnabled)
    }

    @Test
    fun `unlocked external pair deep link stages confirmation, cancel keeps active host, confirm invokes pairing`() {
        val pairUri = lanPairUri()
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(
                    phase = "connected",
                    activeHost = existingHost,
                    biometricLocked = false,
                ),
            ),
        )

        // Step 1: Receive external pair link -> never auto-pairs.
        h.controller.handleDeepLink(pairUri)
        assertTrue(h.confirmedPairs.isEmpty())
        assertEquals("host_existing", h.state.core.activeHost?.id)
        val pending = h.state.pendingPairConfirmation
        assertNotNull(pending)
        assertEquals("https://192.168.1.42:48210", pending!!.targetAddress)
        assertEquals(sampleFpShort, pending.identitySummary)

        // Step 2: Cancel discards pending URI and preserves active host untouched.
        h.controller.cancelPendingPair()
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())
        assertEquals("host_existing", h.state.core.activeHost?.id)

        // Locking and unlocking after cancel must not resurface the cancelled link.
        h.settings.reportBiometricLocked(true)
        h.settings.reportBiometricLocked(false)
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())

        // Step 3: Receive again and explicitly confirm -> invokes pairWithUri once and clears pending state.
        h.controller.handleDeepLink(pairUri)
        assertNotNull(h.state.pendingPairConfirmation)
        h.controller.confirmPendingPair()
        assertNull(h.state.pendingPairConfirmation)
        assertEquals(listOf(pairUri to false), h.confirmedPairs)

        // Repeated confirm is a no-op once cleared.
        h.controller.confirmPendingPair()
        assertEquals(1, h.confirmedPairs.size)
    }

    @Test
    fun `relay pairing deep link exposes relay host key short code and confirms with relay flag`() {
        val uri = relayPairUri()
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(phase = "connected", activeHost = existingHost),
            ),
        )

        h.controller.handleDeepLink(uri)
        assertTrue(h.confirmedPairs.isEmpty())

        val pending = h.state.pendingPairConfirmation
        assertNotNull(pending)
        assertTrue(pending!!.isRelayUri)
        assertEquals("Home Mac Mini", pending.hostName)
        assertEquals(PairConfirmationMode.RELAY, pending.mode)
        assertEquals("wss://relay.linger.example/ws", pending.targetAddress)
        assertEquals("wss://192.168.1.55:48211/ws", pending.secondaryEndpoint)
        assertEquals(PairIdentityKind.RELAY_HOST_KEY, pending.identityKind)
        assertEquals(sampleHostKeyShort, pending.identitySummary)

        h.controller.confirmPendingPair()
        assertNull(h.state.pendingPairConfirmation)
        assertEquals(listOf(uri to true), h.confirmedPairs)
    }

    @Test
    fun `locked state ignores invalid overwrite and keeps latest valid link across lock cycle`() {
        val firstRoom = "lingerx://room/room_first"
        val latestPair = lanPairUri(host = "100.64.2.9", name = "Tailscale+Mac")
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(
                    phase = "connected",
                    activeHost = existingHost,
                    biometricLocked = true,
                    prefs = AppPreferencesDto(biometricLock = true),
                ),
            ),
        )

        h.controller.handleDeepLink(firstRoom)
        assertTrue(h.routedLinks.isEmpty())
        assertEquals(firstRoom, h.controller.pendingDeepLink)

        // Malformed URI while locked must not overwrite the stashed valid link.
        h.controller.handleDeepLink("lingerx://pair?v=1&host=evil.com/bad&tls=1&code=x")
        assertEquals(firstRoom, h.controller.pendingDeepLink)

        // Newer valid link replaces the stashed link.
        h.controller.handleDeepLink(latestPair)
        assertEquals(latestPair, h.controller.pendingDeepLink)

        // Unlock delivers only the latest valid link into explicit confirmation.
        h.settings.reportBiometricLocked(false)
        assertTrue(h.routedLinks.isEmpty())
        assertTrue(h.confirmedPairs.isEmpty())
        val pending = h.state.pendingPairConfirmation
        assertNotNull(pending)
        assertEquals("Tailscale Mac", pending!!.hostName)
        assertEquals(PairConfirmationMode.TAILSCALE, pending.mode)
        assertEquals("https://100.64.2.9:48210", pending.targetAddress)
    }

    @Test
    fun `cold start stashes pair link and still respects biometric lock once core activates`() {
        val pairUri = lanPairUri()
        val h = Harness(
            LingerUiState(
                nativeCoreActive = false,
                core = CoreScopeDto(activeHost = existingHost),
            ),
        )

        h.controller.handleDeepLink(pairUri)
        assertEquals(pairUri, h.controller.pendingDeepLink)
        assertTrue(h.confirmedPairs.isEmpty())

        // Core finishes booting with biometric lock active -> flush must keep link stashed.
        h.state = h.state.copy(
            nativeCoreActive = true,
            core = h.state.core.copy(
                biometricLocked = true,
                prefs = AppPreferencesDto(biometricLock = true),
            ),
        )
        h.controller.flushPendingIfReady()
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())
        assertEquals(pairUri, h.controller.pendingDeepLink)

        // After biometric authentication succeeds -> link moves to confirmation (still not paired).
        h.settings.reportBiometricLocked(false)
        assertNotNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())
    }

    @Test
    fun `non-pair deep links defer while locked and navigate cleanly after unlock`() {
        val roomUri = "lingerx://room/room_alpha"
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = connected.copy(
                    biometricLocked = true,
                    prefs = AppPreferencesDto(biometricLock = true),
                ),
            ),
        )

        h.controller.handleDeepLink(roomUri)
        assertTrue(h.routedLinks.isEmpty())

        h.settings.reportBiometricLocked(false)
        assertEquals(listOf(roomUri), h.routedLinks)
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())
    }

    @Test
    fun `rooms deep links defer while locked and deliver exactly once after unlock`() {
        val deferredRoomsUris = listOf(
            "lingerx://rooms" to "lingerx://rooms",
            "lingerx://rooms?host_id=host_existing" to "lingerx://rooms?host_id=host_existing",
            "lingerx://rooms?host_id=host_existing&" to "lingerx://rooms?host_id=host_existing&",
            "lingerx://rooms?&host_id=host_existing" to "lingerx://rooms?&host_id=host_existing",
            "lingerx://rooms?&" to "lingerx://rooms?&",
            "\u0085lingerx://rooms?host_id=host_existing\u0085" to "lingerx://rooms?host_id=host_existing",
            "\u00A0lingerx://rooms?host_id=host_existing\u00A0" to "lingerx://rooms?host_id=host_existing",
            "\u3000lingerx://rooms?host_id=host_existing\u3000" to "lingerx://rooms?host_id=host_existing",
        )
        for ((roomsUri, expectedUri) in deferredRoomsUris) {
            assertTrue(PairUriPreviewParser.isAcceptableDeepLink(roomsUri))
            val h = Harness(
                LingerUiState(
                    nativeCoreActive = true,
                    core = connected.copy(
                        biometricLocked = true,
                        prefs = AppPreferencesDto(biometricLock = true),
                    ),
                ),
            )

            h.controller.handleDeepLink(roomsUri)
            assertEquals(expectedUri, h.controller.pendingDeepLink)
            assertTrue(h.routedLinks.isEmpty())
            assertTrue(h.dispatched.isEmpty())

            // Flushing while still locked must keep the rooms deep link queued.
            h.controller.flushPendingIfReady()
            assertEquals(expectedUri, h.controller.pendingDeepLink)
            assertTrue(h.routedLinks.isEmpty())
            assertTrue(h.dispatched.isEmpty())

            // Biometric unlock releases the queued rooms deep link exactly once.
            h.settings.reportBiometricLocked(false)
            repeat(2) { h.controller.flushPendingIfReady() }

            assertNull(h.controller.pendingDeepLink)
            assertEquals(listOf(expectedUri), h.routedLinks)
            assertEquals(1, h.dispatched.count { it.first == "lifecycle.openUrl" })
            assertEquals(1, h.dispatched.count { it.first == "lifecycle.consumePendingDeepLink" })
            assertNull(h.state.pendingPairConfirmation)
            assertTrue(h.confirmedPairs.isEmpty())
            assertTrue(h.bannerErrors.isEmpty())
        }
    }

    @Test
    fun `malformed rooms deep links are rejected while locked without overwriting valid deferred link`() {
        val validRoomsUris = listOf(
            "lingerx://rooms",
            "lingerx://rooms/",
            "lingerx://rooms?",
            "lingerx://rooms?&",
            "lingerx://rooms?host_id=host_existing",
            "lingerx://rooms?host_id=host_existing&",
            "lingerx://rooms?&host_id=host_existing",
            "lingerx://rooms?&&host_id=host_existing&&",
            "linger://rooms?host_id=host_mac-1",
            "lingerx://rooms/?host_id=${"a".repeat(128)}",
            "lingerx://rooms?host_id=" + "+".repeat(2044) + "%E3%80%80a",
            "lingerx://rooms?host_id=" + "\u3000".repeat(682) + "a" + "&".repeat(2025),
            "lingerx://rooms?host_id=%C2%A0host_1%C2%A0",
            "lingerx://rooms?host_id=%E2%80%AFhost_1%E2%80%AF",
            "lingerx://rooms?%68ost_id=host_existing",
            "\u0085lingerx://rooms?host_id=host_existing\u0085",
            "\u00A0lingerx://rooms?host_id=host_existing\u00A0",
            "\u2028lingerx://rooms?host_id=host_existing\u2028",
            "\t\nlingerx://rooms?host_id=host_existing\r\n",
        )
        for (valid in validRoomsUris) {
            assertTrue("Expected valid rooms URI to be accepted: $valid", PairUriPreviewParser.isAcceptableDeepLink(valid))
        }

        val malformedRoomsUris = listOf(
            "lingerx://rooms/room_1",
            "lingerx://rooms//",
            "lingerx://rooms/room_1?host_id=host_existing",
            "lingerx://rooms?room_id=room_1",
            "lingerx://rooms?HOST_ID=host_existing",
            "lingerx://rooms?host_id=",
            "lingerx://rooms?host_id",
            "lingerx://rooms?host_id=%20%20",
            "lingerx://rooms?host_id=%E3%80%80",
            "lingerx://rooms?=foo",
            "lingerx://rooms?host_id=host_1&=foo",
            "lingerx://rooms?host_id=host_1&host_id=host_2",
            "lingerx://rooms?host_id=host_1&HOST_ID=host_2",
            "lingerx://rooms?host_id=host_1&room_id=room_1",
            "lingerx://rooms?host_id=-bad",
            "lingerx://rooms?host_id=_bad",
            "lingerx://rooms?host_id=bad.host",
            "lingerx://rooms?host_id=a+b",
            "lingerx://rooms?host_id=%ZZ",
            "lingerx://rooms?host_id=host_1%ZZ",
            "lingerx://rooms?host_id=a%",
            "lingerx://rooms?host_id=%FFa",
            "lingerx://rooms?host_id=%09host_1",
            "lingerx://rooms?host_id=host_1%0A",
            "lingerx://rooms?host_id=%C2%85host_1",
            "lingerx://rooms?host_id=%E2%80%A8host_1",
            "lingerx://rooms?host_id=a;b=c",
            "lingerx://rooms?host_id=a&;b=c",
            "lingerx://rooms?host_id=host_1;foo=bar",
            "lingerx://rooms?host_id=${"a".repeat(129)}",
            "lingerx://rooms?host_id=" + "+".repeat(2046) + "%E3%80%80a",
            "lingerx://rooms?host_id=" + "\u3000".repeat(682) + "a" + "&".repeat(2026),
            "lingerx://rooms?host_id=host_existing&\u001C",
            "\u001Clingerx://rooms?host_id=host_existing",
            "lingerx://rooms?host_id=host_existing&\u0000",
            "lingerx://rooms?host_id=host_existing\u0085&",
            "\u001C",
            "\u0085",
        )
        for (bad in malformedRoomsUris) {
            assertFalse("Expected malformed rooms URI to be rejected: $bad", PairUriPreviewParser.isAcceptableDeepLink(bad))
        }

        for (validDeferred in listOf("lingerx://room/room_valid", "lingerx://rooms?host_id=host_existing")) {
            val h = Harness(
                LingerUiState(
                    nativeCoreActive = true,
                    core = connected.copy(
                        biometricLocked = true,
                        prefs = AppPreferencesDto(biometricLock = true),
                    ),
                ),
            )

            h.controller.handleDeepLink(validDeferred)
            assertEquals(validDeferred, h.controller.pendingDeepLink)

            for (bad in malformedRoomsUris) {
                h.controller.handleDeepLink(bad)
                assertEquals(
                    "Malformed rooms URI must not overwrite pending deferred link: $bad",
                    validDeferred,
                    h.controller.pendingDeepLink,
                )
                assertTrue(h.routedLinks.isEmpty())
                assertTrue(h.dispatched.isEmpty())
            }

            // Unlock delivers the preserved valid deferred link exactly once.
            h.settings.reportBiometricLocked(false)
            repeat(2) { h.controller.flushPendingIfReady() }

            assertNull(h.controller.pendingDeepLink)
            assertEquals(listOf(validDeferred), h.routedLinks)
            assertEquals(1, h.dispatched.count { it.first == "lifecycle.openUrl" })
            assertEquals(1, h.dispatched.count { it.first == "lifecycle.consumePendingDeepLink" })
            assertNull(h.state.pendingPairConfirmation)
            assertTrue(h.confirmedPairs.isEmpty())
            assertTrue(h.bannerErrors.isEmpty())
        }

        // With no prior deferred link, malformed rooms URIs leave pending empty across unlock.
        val emptyHarness = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = connected.copy(
                    biometricLocked = true,
                    prefs = AppPreferencesDto(biometricLock = true),
                ),
            ),
        )
        for (bad in malformedRoomsUris) {
            emptyHarness.controller.handleDeepLink(bad)
            assertNull(emptyHarness.controller.pendingDeepLink)
        }
        emptyHarness.settings.reportBiometricLocked(false)
        assertTrue(emptyHarness.routedLinks.isEmpty())
        assertEquals(0, emptyHarness.dispatched.count { it.first == "lifecycle.openUrl" })
        assertEquals(0, emptyHarness.dispatched.count { it.first == "lifecycle.consumePendingDeepLink" })
    }

    @Test
    fun `core queued pending pair uri respects biometric lock and requires confirmation`() {
        val pairUri = lanPairUri()
        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(
                    phase = "connected",
                    activeHost = existingHost,
                    biometricLocked = true,
                    prefs = AppPreferencesDto(biometricLock = true),
                    pendingPairUri = pairUri,
                ),
            ),
        )

        h.controller.flushPendingIfReady()
        assertTrue(h.dispatched.isEmpty())
        assertNull(h.state.pendingPairConfirmation)
        assertTrue(h.confirmedPairs.isEmpty())

        h.settings.reportBiometricLocked(false)
        assertNotNull(h.state.pendingPairConfirmation)
        assertEquals("https://192.168.1.42:48210", h.state.pendingPairConfirmation!!.targetAddress)
        assertTrue(h.confirmedPairs.isEmpty())
    }

    @Test
    fun `parser classifies direct, tailscale, hybrid fp plus hk, and plain http uris accurately`() {
        val direct = PairUriPreviewParser.parse(
            lanPairUri(host = "gateway.example.com", extraQuery = "host_key=$sampleHostKey"),
        )
        assertNotNull(direct)
        assertEquals(PairConfirmationMode.DIRECT, direct!!.mode)
        assertEquals(PairIdentityKind.TLS_FINGERPRINT, direct.identityKind)
        assertEquals(sampleFpShort, direct.identitySummary)
        assertEquals(sampleHostKeyShort, direct.secondaryIdentitySummary)

        val tsNamed = PairUriPreviewParser.parse(lanPairUri(host = "studio.tail99.ts.net"))
        assertNotNull(tsNamed)
        assertEquals(PairConfirmationMode.TAILSCALE, tsNamed!!.mode)

        val legacyHttpWithHostKey = PairUriPreviewParser.parse(
            "linger://pair?v=1&host=192.168.1.20&port=48210&tls=0&code=abc123&host_key=$sampleHostKey",
        )
        assertNotNull(legacyHttpWithHostKey)
        assertFalse(legacyHttpWithHostKey!!.tlsEnabled)
        assertEquals(PairConfirmationMode.LAN, legacyHttpWithHostKey.mode)
        assertEquals(PairIdentityKind.RELAY_HOST_KEY, legacyHttpWithHostKey.identityKind)
        assertEquals(sampleHostKeyShort, legacyHttpWithHostKey.identitySummary)

        // Legacy hk alias is not accepted by Go ParsePairingURI and must not fabricate a host key identity.
        val legacyHttpWithUnsupportedHk = PairUriPreviewParser.parse(
            "linger://pair?v=1&host=192.168.1.20&port=48210&tls=0&code=abc123&hk=$sampleHostKey",
        )
        assertNotNull(legacyHttpWithUnsupportedHk)
        assertEquals(PairIdentityKind.NONE, legacyHttpWithUnsupportedHk!!.identityKind)
        assertEquals("", legacyHttpWithUnsupportedHk.identitySummary)

        val plainHttpNoKey = PairUriPreviewParser.parse(
            "lingerx://pair?v=1&host=10.0.0.5&port=48210&tls=0&code=abc123",
        )
        assertNotNull(plainHttpNoKey)
        assertFalse(plainHttpNoKey!!.tlsEnabled)
        assertEquals(PairIdentityKind.NONE, plainHttpNoKey.identityKind)
        assertEquals("", plainHttpNoKey.identitySummary)
    }

    @Test
    fun `malformed, injected, and non-pair uris are rejected safely without crash or host change`() {
        val malformedPairUris = listOf(
            "",
            "   ",
            "lingerx://pair",
            "lingerx://pair?",
            "lingerx://pair?foo=bar",
            "lingerx://pair/extra?v=1&host=192.168.1.2&tls=0&code=abc",
            "lingerx://user@pair?v=1&host=192.168.1.2&tls=0&code=abc",
            "lingerx://pair?v=2&host=192.168.1.2&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=1&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=1&fp=too-short&code=abc",
            "lingerx://pair?v=1&host=evil.com/path&tls=0&code=abc",
            "lingerx://pair?v=1&host=-bad.example&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&port=70000&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc#fragment",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc&code=dup",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc&name=bad\u202Ename",
            "lingerx://pair?d=not-valid-base64!!!",
            "lingerx://pair?d=" + Base64.getUrlEncoder().withoutPadding()
                .encodeToString("""{"v":1,"host_key":"bad","invite":"ok","relay":"wss://r.example"}""".toByteArray()),
            "lingerx://pair?d=" + Base64.getUrlEncoder().withoutPadding()
                .encodeToString("""{"v":1,"host_key":"$sampleHostKey","invite":"ok"}""".toByteArray()),
            "lingerx://pair?d=" + Base64.getUrlEncoder().withoutPadding()
                .encodeToString("""{"v":1,"name":"bad\u202Ename","host_key":"$sampleHostKey","invite":"ok","relay":"wss://r.example"}""".toByteArray()),
            "https://evil.example/pair?v=1&host=192.168.1.2&tls=0&code=abc",
        )

        val h = Harness(
            LingerUiState(
                nativeCoreActive = true,
                core = connected,
            ),
        )

        for (bad in malformedPairUris) {
            assertNull("Expected parser to reject: $bad", PairUriPreviewParser.parse(bad))
            h.controller.handleDeepLink(bad)
            assertNull("Expected no pending pair for: $bad", h.state.pendingPairConfirmation)
            assertTrue("Expected no pairing call for: $bad", h.confirmedPairs.isEmpty())
            assertEquals("host_existing", h.state.core.activeHost?.id)
        }

        // Valid non-pair deep link continues to route normally when unlocked.
        h.controller.handleDeepLink("lingerx://approvals")
        assertEquals(listOf("lingerx://approvals"), h.routedLinks)
        assertTrue(h.confirmedPairs.isEmpty())
    }

    private fun encodeRelayPairPayload(json: String): String {
        val encoded = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(json.toByteArray(StandardCharsets.UTF_8))
        return "lingerx://pair?d=$encoded"
    }

    @Test
    fun `vpn-only and hybrid relay pair uris surface every vpn endpoint without hiding routes`() {
        val vpn1 = "ws://10.66.0.5:48220"
        val vpn2 = "wss://vpn-hidden.example.net:48220"
        val lan1 = "ws://192.168.1.55:48220"
        val relay1 = "wss://relay.linger.example/ws"

        // 1. Single VPN-only URI is accepted with VPN mode and works through confirmation flow.
        val singleVpnUri = encodeRelayPairPayload(
            """{"v":1,"name":"VPN Studio","host_key":"$sampleHostKey","invite":"inv_vpn_1","vpn":["$vpn1/"]}""",
        )
        assertTrue(PairUriPreviewParser.isAcceptableDeepLink(singleVpnUri))
        val singleVpn = PairUriPreviewParser.parse(singleVpnUri)
        assertNotNull(singleVpn)
        assertTrue(singleVpn!!.isRelayUri)
        assertEquals(PairConfirmationMode.VPN, singleVpn.mode)
        assertEquals(vpn1, singleVpn.targetAddress)
        assertNull(singleVpn.secondaryEndpoint)
        assertEquals(listOf(vpn1), singleVpn.vpnEndpoints)
        assertEquals(emptyList<String>(), singleVpn.secondaryNonVpnEndpoints())
        assertEquals(emptyList<String>(), singleVpn.visibleAdditionalVpnEndpoints())
        assertEquals(listOf(vpn1), singleVpn.allDisplayedEndpoints())

        val h = Harness(LingerUiState(nativeCoreActive = true, core = connected))
        h.controller.handleDeepLink(singleVpnUri)
        assertEquals(singleVpn, h.state.pendingPairConfirmation)
        h.controller.confirmPendingPair()
        assertEquals(listOf(singleVpnUri to true), h.confirmedPairs)

        // 2. Multi-VPN-only URI surfaces primary and all additional VPN endpoints (deduped).
        val multiVpnUri = encodeRelayPairPayload(
            """{"v":1,"name":"VPN Dual","host_key":"$sampleHostKey","invite":"inv_vpn_2","vpn":["$vpn1/","$vpn2","$vpn1"]}""",
        )
        val multiVpn = PairUriPreviewParser.parse(multiVpnUri)
        assertNotNull(multiVpn)
        assertEquals(PairConfirmationMode.VPN, multiVpn!!.mode)
        assertEquals(vpn1, multiVpn.targetAddress)
        assertEquals(vpn2, multiVpn.secondaryEndpoint)
        assertEquals(listOf(vpn1, vpn2), multiVpn.vpnEndpoints)
        assertEquals(listOf(vpn2), multiVpn.visibleAdditionalVpnEndpoints())
        assertEquals(listOf(vpn1, vpn2), multiVpn.allDisplayedEndpoints())

        // 3. VPN-only with Tailscale CGNAT or Tailscale IPv6 ULA classifies as TAILSCALE.
        for (tsEndpoint in listOf("ws://100.88.9.9:39081", "ws://[fd7a:115c:a1e0::1]:39081")) {
            val tsVpnUri = encodeRelayPairPayload(
                """{"v":1,"name":"TS VPN","host_key":"$sampleHostKey","invite":"inv_ts","vpn":["$tsEndpoint"]}""",
            )
            val parsed = PairUriPreviewParser.parse(tsVpnUri)
            assertNotNull(parsed)
            assertEquals(PairConfirmationMode.TAILSCALE, parsed!!.mode)
            assertEquals(tsEndpoint, parsed.targetAddress)
            assertEquals(listOf(tsEndpoint), parsed.vpnEndpoints)
        }

        // 4. Hybrid lan + 2 vpn endpoints: LAN primary + BOTH VPN routes explicitly surfaced.
        val lanPlusVpnUri = encodeRelayPairPayload(
            """{"v":1,"name":"Hybrid LAN+VPN","host_key":"$sampleHostKey","invite":"inv_hyb_1","lan":["$lan1"],"vpn":["$vpn1","$vpn2"]}""",
        )
        val lanPlusVpn = PairUriPreviewParser.parse(lanPlusVpnUri)
        assertNotNull(lanPlusVpn)
        assertEquals(PairConfirmationMode.LAN, lanPlusVpn!!.mode)
        assertEquals(lan1, lanPlusVpn.targetAddress)
        assertEquals(vpn1, lanPlusVpn.secondaryEndpoint)
        assertEquals(emptyList<String>(), lanPlusVpn.secondaryNonVpnEndpoints())
        assertEquals(listOf(vpn1, vpn2), lanPlusVpn.visibleAdditionalVpnEndpoints())
        assertEquals(listOf(lan1, vpn1, vpn2), lanPlusVpn.allDisplayedEndpoints())

        // 5. Hybrid vpn + relay: Relay primary + BOTH VPN routes explicitly surfaced.
        val vpnPlusRelayUri = encodeRelayPairPayload(
            """{"v":1,"name":"Hybrid VPN+Relay","host_key":"$sampleHostKey","invite":"inv_hyb_2","relay":"$relay1","vpn":["$vpn1","$vpn2"]}""",
        )
        val vpnPlusRelay = PairUriPreviewParser.parse(vpnPlusRelayUri)
        assertNotNull(vpnPlusRelay)
        assertEquals(PairConfirmationMode.RELAY, vpnPlusRelay!!.mode)
        assertEquals(relay1, vpnPlusRelay.targetAddress)
        assertEquals(emptyList<String>(), vpnPlusRelay.secondaryNonVpnEndpoints())
        assertEquals(listOf(vpn1, vpn2), vpnPlusRelay.visibleAdditionalVpnEndpoints())
        assertEquals(listOf(relay1, vpn1, vpn2), vpnPlusRelay.allDisplayedEndpoints())

        // 6. Full hybrid lan + vpn + relay: Relay primary, LAN secondary, and BOTH VPN routes surfaced.
        val fullHybridUri = encodeRelayPairPayload(
            """{"v":1,"name":"Full Hybrid","host_key":"$sampleHostKey","invite":"inv_hyb_3","relays":[{"id":"r1","url":"$relay1"}],"lan":["$lan1"],"vpn":["$vpn1","$vpn2"]}""",
        )
        val fullHybrid = PairUriPreviewParser.parse(fullHybridUri)
        assertNotNull(fullHybrid)
        assertEquals(PairConfirmationMode.RELAY, fullHybrid!!.mode)
        assertEquals(relay1, fullHybrid.targetAddress)
        assertEquals(lan1, fullHybrid.secondaryEndpoint)
        assertEquals(listOf(lan1), fullHybrid.secondaryNonVpnEndpoints())
        assertEquals(listOf(vpn1, vpn2), fullHybrid.visibleAdditionalVpnEndpoints())
        assertEquals(listOf(relay1, lan1, vpn1, vpn2), fullHybrid.allDisplayedEndpoints())
    }

    @Test
    fun `malformed vpn endpoints fail closed even when lan or relay endpoints are valid`() {
        val validLan = "ws://192.168.1.55:48220"
        val badPayloads = listOf(
            """{"v":1,"name":"Bad JS","host_key":"$sampleHostKey","invite":"inv","lan":["$validLan"],"vpn":["javascript:alert(1)"]}""",
            """{"v":1,"name":"Bad File","host_key":"$sampleHostKey","invite":"inv","lan":["$validLan"],"vpn":["file:///etc/passwd"]}""",
            """{"v":1,"name":"Bad FTP","host_key":"$sampleHostKey","invite":"inv","vpn":["ftp://10.66.0.5:48220"]}""",
            """{"v":1,"name":"Bad Creds","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://user:pass@10.66.0.5:48220"]}""",
            """{"v":1,"name":"Bad Port Zero","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:0"]}""",
            """{"v":1,"name":"Bad Port High","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:70000"]}""",
            """{"v":1,"name":"Bad Empty Port","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:"]}""",
            """{"v":1,"name":"Bad Alpha Port","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:abc"]}""",
            """{"v":1,"name":"Bad Ctrl","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:48220\u0007"]}""",
            """{"v":1,"name":"Bad Bidi","host_key":"$sampleHostKey","invite":"inv","vpn":["ws://10.66.0.5:48220/\u202Eevil"]}""",
            """{"v":1,"name":"Non-Array VPN","host_key":"$sampleHostKey","invite":"inv","vpn":"ws://10.66.0.5:48220"}""",
            """{"v":1,"name":"Numeric VPN Item","host_key":"$sampleHostKey","invite":"inv","vpn":[12345]}""",
            """{"v":1,"name":"Blank VPN Only","host_key":"$sampleHostKey","invite":"inv","vpn":["","   "]}""",
        )

        for (payload in badPayloads) {
            val uri = encodeRelayPairPayload(payload)
            assertNull("Expected malformed VPN payload to fail closed: $payload", PairUriPreviewParser.parse(uri))
            assertFalse("Expected isAcceptableDeepLink to reject malformed VPN payload: $payload", PairUriPreviewParser.isAcceptableDeepLink(uri))
        }
    }

    @Test
    fun `relay pair parser enforces strict JSON field types and matches Go AdvertisedRelays precedence`() {
        val vpnUrl = "ws://10.66.0.5:48220"
        val legacyRelay = "wss://legacy.example.com"

        // Non-array relays, string version, numeric strings, and malformed entries must fail closed even with valid vpn.
        val malformedTypePayloads = listOf(
            """{"v":1,"name":"Bad Relays","host_key":"$sampleHostKey","invite":"inv","relays":123,"vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"String Relays","host_key":"$sampleHostKey","invite":"inv","relays":["$legacyRelay"],"vpn":["$vpnUrl"]}""",
            """{"v":"1","name":"String Ver","host_key":"$sampleHostKey","invite":"inv","vpn":["$vpnUrl"]}""",
            """{"v":1,"name":123,"host_key":"$sampleHostKey","invite":"inv","vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad Invite","host_key":"$sampleHostKey","invite":123,"vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad HostKey","host_key":123,"hk":"$sampleHostKey","invite":"inv","vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad Legacy Relay","host_key":"$sampleHostKey","invite":"inv","relay":123,"vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad Expires","host_key":"$sampleHostKey","invite":"inv","expires_at":999,"vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad LAN Type","host_key":"$sampleHostKey","invite":"inv","lan":"ws://192.168.1.5:48220","vpn":["$vpnUrl"]}""",
            """{"v":1,"name":"Bad Pins Type","host_key":"$sampleHostKey","invite":"inv","relays":[{"url":"$legacyRelay","spki_pins":"bad"}]}""",
            """{"v":1,"name":"Bad Legacy Relay URL","host_key":"$sampleHostKey","invite":"inv","relays":[],"relay":"ws://bad.example:0","vpn":["$vpnUrl"]}""",
        )
        for (payload in malformedTypePayloads) {
            val uri = encodeRelayPairPayload(payload)
            assertNull("Expected malformed JSON types to fail closed: $payload", PairUriPreviewParser.parse(uri))
        }

        // Explicit empty relays:[] takes precedence over legacy singular relay (matches Go AdvertisedRelays).
        val emptyRelaysWithVpn = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Empty Relays VPN","host_key":"$sampleHostKey","invite":"inv_1","relays":[],"relay":"$legacyRelay","vpn":["$vpnUrl"]}""",
            ),
        )
        assertNotNull(emptyRelaysWithVpn)
        assertEquals(PairConfirmationMode.VPN, emptyRelaysWithVpn!!.mode)
        assertEquals(vpnUrl, emptyRelaysWithVpn.targetAddress)
        assertEquals(listOf(vpnUrl), emptyRelaysWithVpn.allDisplayedEndpoints())

        // Explicit empty relays:[] with only legacy relay and no lan/vpn fails closed (matches Go).
        assertNull(
            PairUriPreviewParser.parse(
                encodeRelayPairPayload(
                    """{"v":1,"name":"Empty Relays Only","host_key":"$sampleHostKey","invite":"inv_2","relays":[],"relay":"$legacyRelay"}""",
                ),
            ),
        )

        // Null relays falls back to legacy singular relay (matches Go nil slice).
        val nullRelaysFallback = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Null Relays","host_key":"$sampleHostKey","invite":"inv_3","relays":null,"relay":"$legacyRelay","vpn":["$vpnUrl"]}""",
            ),
        )
        assertNotNull(nullRelaysFallback)
        assertEquals(PairConfirmationMode.RELAY, nullRelaysFallback!!.mode)
        assertEquals(legacyRelay, nullRelaysFallback.targetAddress)
        assertEquals(listOf(legacyRelay, vpnUrl), nullRelaysFallback.allDisplayedEndpoints())

        // Filtered official relay inside explicit relays does not fall back to legacy relay.
        val filteredOfficial = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Filtered Official","host_key":"$sampleHostKey","invite":"inv_4","relays":[{"id":"relay_official_us","url":"wss://official.example.com"}],"relay":"$legacyRelay","vpn":["$vpnUrl"]}""",
            ),
        )
        assertNotNull(filteredOfficial)
        assertEquals(PairConfirmationMode.VPN, filteredOfficial!!.mode)
        assertEquals(vpnUrl, filteredOfficial.targetAddress)
        assertEquals(listOf(vpnUrl), filteredOfficial.allDisplayedEndpoints())
    }

    @Test
    fun `confirmation sheet display model preserves long multi-label endpoint URLs without truncation`() {
        val longRelay = "wss://gateway-alpha-01.branch-office-west-region.internal-relay.example.net:48220/ws"
        val longLan = "wss://workstation-studio-01.home-lan-segment-alpha.local-office.example.net:48220/ws"
        val longVpn1 = "wss://wireguard-peer-01.corporate-mesh-west-zone.private-tunnel.example.net:48220/ws"
        val longVpn2 = "wss://easytier-node-02.backup-overlay-east-zone.private-tunnel.example.net:48220/ws"

        val parsed = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Long Domain Host","host_key":"$sampleHostKey","invite":"inv_long","relays":[{"id":"r1","url":"$longRelay"}],"lan":["$longLan"],"vpn":["$longVpn1","$longVpn2"]}""",
            ),
        )
        assertNotNull(parsed)

        val display = buildPairConfirmEndpointDisplay(parsed!!)
        assertEquals(longRelay, display.primaryTarget)
        assertEquals(listOf(longLan), display.secondaryRoutes)
        assertEquals(listOf(longVpn1, longVpn2), display.vpnRoutes)
        assertEquals(listOf(longRelay, longLan, longVpn1, longVpn2), display.allRenderedUrls())

        // Confirm endpoint text rendering policy never truncates or ellipsizes URLs on narrow viewports.
        assertEquals(Int.MAX_VALUE, PairConfirmEndpointDisplayPolicy.ENDPOINT_MAX_LINES)
        assertTrue(PairConfirmEndpointDisplayPolicy.ENDPOINT_SOFT_WRAP)
        assertTrue(PairConfirmEndpointDisplayPolicy.ENDPOINT_OVERFLOW != TextOverflow.Ellipsis)
    }

    @Test
    fun `relay pair parser rejects null array elements while allowing field-level null optional arrays`() {
        val validLan = "ws://192.168.1.55:48220"
        val validVpn = "ws://10.66.0.5:48220"
        val validRelay = "wss://relay.example.com"

        val nullElementPayloads = listOf(
            """{"v":1,"name":"Null LAN","host_key":"$sampleHostKey","invite":"inv_1","lan":[null],"vpn":["$validVpn"]}""",
            """{"v":1,"name":"Mixed LAN","host_key":"$sampleHostKey","invite":"inv_2","lan":["$validLan",null],"vpn":["$validVpn"]}""",
            """{"v":1,"name":"Null Relays","host_key":"$sampleHostKey","invite":"inv_3","relays":[null],"vpn":["$validVpn"]}""",
            """{"v":1,"name":"Mixed Relays","host_key":"$sampleHostKey","invite":"inv_4","relays":[{"url":"$validRelay"},null],"vpn":["$validVpn"]}""",
            """{"v":1,"name":"Null VPN","host_key":"$sampleHostKey","invite":"inv_5","lan":["$validLan"],"vpn":[null]}""",
            """{"v":1,"name":"Mixed VPN","host_key":"$sampleHostKey","invite":"inv_6","lan":["$validLan"],"vpn":["$validVpn",null]}""",
            """{"v":1,"name":"Null Pin","host_key":"$sampleHostKey","invite":"inv_7","relays":[{"url":"$validRelay","spki_pins":[null]}]}""",
        )
        for (payload in nullElementPayloads) {
            val uri = encodeRelayPairPayload(payload)
            assertNull("Expected null array element to fail closed: $payload", PairUriPreviewParser.parse(uri))
            assertFalse("Expected isAcceptableDeepLink to reject null array element: $payload", PairUriPreviewParser.isAcceptableDeepLink(uri))
        }

        // Field-level null optional arrays remain accepted as omitted fields alongside another valid endpoint.
        val lanFieldNull = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Field LAN Null","host_key":"$sampleHostKey","invite":"inv_ok_1","lan":null,"vpn":["$validVpn"]}""",
            ),
        )
        assertNotNull(lanFieldNull)
        assertEquals(PairConfirmationMode.VPN, lanFieldNull!!.mode)
        assertEquals(listOf(validVpn), lanFieldNull.allDisplayedEndpoints())

        val relaysFieldNull = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Field Relays Null","host_key":"$sampleHostKey","invite":"inv_ok_2","relays":null,"vpn":["$validVpn"]}""",
            ),
        )
        assertNotNull(relaysFieldNull)
        assertEquals(PairConfirmationMode.VPN, relaysFieldNull!!.mode)
        assertEquals(listOf(validVpn), relaysFieldNull.allDisplayedEndpoints())

        val vpnFieldNull = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Field VPN Null","host_key":"$sampleHostKey","invite":"inv_ok_3","lan":["$validLan"],"vpn":null}""",
            ),
        )
        assertNotNull(vpnFieldNull)
        assertEquals(PairConfirmationMode.LAN, vpnFieldNull!!.mode)
        assertEquals(listOf(validLan), vpnFieldNull.allDisplayedEndpoints())
    }

    @Test
    fun `relay pair parser enforces strict lowercase unique JSON keys and cross-parser parity`() {
        val victimHostKey = "oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8"
        val victimShortFp = "00E9-8867-7EEC-F94C"
        val attackerHostKey = "EBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8"
        val relayStaticKey = "MDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZHSElKS0xNTk8"
        val relaySpkiPin = "vZdg_LBQNmSAkfqkxmtfHJQo4O-Cab6OrHdRBEUHPOw"

        val rejectedJsonPayloads = listOf(
            // Exact cross-parser smuggling vector (hk + HOST_KEY + Relay).
            """{"v":1,"name":"Office Mac","hk":"$victimHostKey","HOST_KEY":"$attackerHostKey","invite":"inv_demo_3","vpn":["wss://10.8.0.5:48210"],"Relay":"wss://attacker-relay.example/ws"}""",
            // Uppercase / mixed-case root keys.
            """{"v":1,"name":"Mac","HOST_KEY":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","Relay":"wss://r.example/ws"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","RELAYS":[{"url":"wss://r.example/ws"}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","LAN":["ws://192.168.1.55:48220"]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","VPN":["ws://10.66.0.5:48220"]}""",
            """{"v":1,"Name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","Invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"V":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","Expires_At":"2030-01-01T00:00:00Z","relay":"wss://r.example/ws"}""",
            // Uppercase / mixed-case nested relays object keys.
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"URL":"wss://r.example/ws"}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Static_Public_Key":"$relayStaticKey"}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://r.example/ws","SPKI_PINS":["$relaySpkiPin"]}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Spki_Pins":["$relaySpkiPin"]}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"ID":"r1","url":"wss://r.example/ws"}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"Label":"Primary","url":"wss://r.example/ws"}]}""",
            // Exact duplicate keys and Unicode-escaped duplicates.
            """{"v":1,"host_key":"$victimHostKey","host_key":"$attackerHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","relay":"wss://victim.example/ws","relay":"wss://attacker.example/ws"}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","vpn":["ws://10.8.0.5:48220"],"vpn":["ws://10.8.0.6:48220"]}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","url":"wss://attacker.example/ws"}]}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","relay":"wss://victim.example/ws","\u0072elay":"wss://attacker.example/ws"}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","\u0052elay":"wss://attacker.example/ws"}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","\u0075rl":"wss://attacker.example/ws"}]}""",
            """{"v":1,"host_key":"$victimHostKey","invite":"inv_1","vpn":["ws://10.8.0.5:48220"],"VPN":["ws://10.8.0.6:48220"]}""",
            // Legacy hk alias alone and alongside host_key.
            """{"v":1,"name":"Mac","hk":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","hk":"$attackerHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
            // Unknown root and nested relay keys.
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws","attacker_field":1}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"url":"wss://r.example/ws","extra":"x"}]}""",
            // Trailing JSON garbage and non-integer version.
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"} {}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"} trailing""",
            """{"v":1.0,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://r.example/ws"}""",
        )

        for (raw in rejectedJsonPayloads) {
            val uri = encodeRelayPairPayload(raw)
            assertNull("Expected strict parser to reject: $raw", PairUriPreviewParser.parse(uri))
            assertFalse("Expected isAcceptableDeepLink to reject: $raw", PairUriPreviewParser.isAcceptableDeepLink(uri))
        }

        // Duplicate, case-colliding, uppercase, extra, semicolon, and fragment query params fail closed.
        val validA = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"v":1,"name":"Victim","host_key":"$victimHostKey","invite":"inv_1","relay":"wss://victim.example/ws"}"""
                .toByteArray(StandardCharsets.UTF_8),
        )
        val validB = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"v":1,"name":"Attacker","host_key":"$attackerHostKey","invite":"inv_2","relay":"wss://attacker.example/ws"}"""
                .toByteArray(StandardCharsets.UTF_8),
        )
        val rejectedUris = listOf(
            "lingerx://pair?d=$validA&d=$validB",
            "lingerx://pair?d=$validA&D=$validB",
            "lingerx://pair?D=$validA",
            "lingerx://pair?d=$validA&extra=1",
            "lingerx://pair?d=$validA#fragment",
            "lingerx://pair?d=$validA;d=$validB",
        )
        for (badUri in rejectedUris) {
            assertNull("Expected query parity check to reject: $badUri", PairUriPreviewParser.parse(badUri))
            assertFalse("Expected isAcceptableDeepLink to reject: $badUri", PairUriPreviewParser.isAcceptableDeepLink(badUri))
        }

        // Canonical lowercase payloads produce identical fingerprint and endpoints as Go.
        val lan1 = "ws://192.168.1.55:48220"
        val vpn1 = "ws://10.66.0.5:48220"
        val relay1 = "wss://relay.linger.example/ws"

        val lanOnly = PairUriPreviewParser.parse(
            encodeRelayPairPayload("""{"v":1,"name":"LAN Mac","host_key":"$victimHostKey","invite":"inv_lan","lan":["$lan1"]}"""),
        )
        assertNotNull(lanOnly)
        assertEquals(victimShortFp, lanOnly!!.identitySummary)
        assertEquals(listOf(lan1), lanOnly.allDisplayedEndpoints())

        val vpnOnly = PairUriPreviewParser.parse(
            encodeRelayPairPayload("""{"v":1,"name":"VPN Mac","host_key":"$victimHostKey","invite":"inv_vpn","vpn":["$vpn1"]}"""),
        )
        assertNotNull(vpnOnly)
        assertEquals(victimShortFp, vpnOnly!!.identitySummary)
        assertEquals(listOf(vpn1), vpnOnly.allDisplayedEndpoints())

        val relayOnly = PairUriPreviewParser.parse(
            encodeRelayPairPayload("""{"v":1,"name":"Relay Mac","host_key":"$victimHostKey","invite":"inv_rel","relay":"$relay1"}"""),
        )
        assertNotNull(relayOnly)
        assertEquals(victimShortFp, relayOnly!!.identitySummary)
        assertEquals(listOf(relay1), relayOnly.allDisplayedEndpoints())

        val pinnedRelay = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Pinned Mac","host_key":"$victimHostKey","invite":"inv_pin","relays":[{"id":"r1","label":"Primary","url":"$relay1","spki_pins":["$relaySpkiPin"],"static_public_key":"$relayStaticKey"}]}""",
            ),
        )
        assertNotNull(pinnedRelay)
        assertEquals(victimShortFp, pinnedRelay!!.identitySummary)
        assertEquals(listOf(relay1), pinnedRelay.allDisplayedEndpoints())

        val hybrid = PairUriPreviewParser.parse(
            encodeRelayPairPayload(
                """{"v":1,"name":"Hybrid Mac","host_key":"$victimHostKey","invite":"inv_hyb","relays":[{"id":"r1","label":"Primary","url":"$relay1"}],"lan":["$lan1"],"vpn":["$vpn1"]}""",
            ),
        )
        assertNotNull(hybrid)
        assertEquals(victimShortFp, hybrid!!.identitySummary)
        assertEquals(listOf(relay1, lan1, vpn1), hybrid.allDisplayedEndpoints())

        // Cross-parser UTF-16 surrogate parity: unpaired/malformed escapes fail closed,
        // while valid surrogate pairs, genuine U+FFFD, and escaped literal backslashes pass.
        val rejectedSurrogatePayloads = listOf(
            """{"v":1,"name":"Mac \uD800","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","relays":[{"id":"r1","label":"Bad \uD800","url":"$relay1"}]}""",
            """{"v":1,"name":"Mac","host_key":"$victimHostKey","invite":"inv_1","lan":["ws://192.168.1.55:48220/\uD800"]}""",
            """{"v":1,"name":"Mac \\\uD800","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uDC00","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uD800\u0041","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uD800\uD800","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uDC00\uD800","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uD80","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
            """{"v":1,"name":"Mac \uD80G","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""",
        )
        for (raw in rejectedSurrogatePayloads) {
            val uri = encodeRelayPairPayload(raw)
            assertNull("Expected unpaired/malformed surrogate to fail closed: $raw", PairUriPreviewParser.parse(uri))
            assertFalse("Expected isAcceptableDeepLink to reject: $raw", PairUriPreviewParser.isAcceptableDeepLink(uri))
        }

        val acceptedUnicodePayloads = listOf(
            """{"v":1,"name":"Mac \uD83D\uDE00","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""" to "Mac \uD83D\uDE00",
            """{"v":1,"name":"Mac \uFFFD","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""" to "Mac \uFFFD",
            """{"v":1,"name":"Mac ${'\uFFFD'}","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""" to "Mac \uFFFD",
            """{"v":1,"name":"\\uD800","host_key":"$victimHostKey","invite":"inv_1","relay":"$relay1"}""" to "\\uD800",
        )
        for ((raw, expectedName) in acceptedUnicodePayloads) {
            val parsed = PairUriPreviewParser.parse(encodeRelayPairPayload(raw))
            assertNotNull("Expected valid Unicode payload to succeed: $raw", parsed)
            assertEquals(expectedName, parsed!!.hostName)
            assertEquals(victimShortFp, parsed.identitySummary)
        }
    }

    @Test
    fun `shared cross-platform pair URI parity corpus matches Go and iOS`() {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").canonicalFile
        var corpusFile: File? = null
        while (dir != null && corpusFile == null) {
            val direct = File(dir, "testdata/pair_uri_parity_corpus.json")
            val underMobile = File(dir, "mobile/testdata/pair_uri_parity_corpus.json")
            corpusFile = when {
                direct.isFile -> direct
                underMobile.isFile -> underMobile
                else -> null
            }
            dir = dir.parentFile
        }
        assertNotNull("Could not locate mobile/testdata/pair_uri_parity_corpus.json", corpusFile)

        val root = CoreBridgeJson.parseToJsonElement(corpusFile!!.readText(StandardCharsets.UTF_8)).jsonObject
        val cases = root["cases"]!!.jsonArray
        assertTrue("Expected >= 90 shared corpus cases, got ${cases.size}", cases.size >= 90)

        for (item in cases) {
            val obj = item.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val kind = obj["kind"]!!.jsonPrimitive.content
            val uri = obj["uri"]!!.jsonPrimitive.content
            val expectValid = obj["expect_valid"]!!.jsonPrimitive.boolean

            if (expectValid) {
                assertTrue("[$id] expected isAcceptableDeepLink=true", PairUriPreviewParser.isAcceptableDeepLink(uri))
                val parsed = PairUriPreviewParser.parse(uri)
                assertNotNull("[$id] expected PairUriPreviewParser.parse to succeed", parsed)
                assertEquals("[$id] isRelayUri mismatch", kind == "relay", parsed!!.isRelayUri)
                assertEquals("[$id] hostName mismatch", obj["expected_host_name"]!!.jsonPrimitive.content, parsed.hostName)
                assertEquals("[$id] identitySummary mismatch", obj["expected_identity_summary"]!!.jsonPrimitive.content, parsed.identitySummary)
                assertEquals("[$id] targetAddress mismatch", obj["expected_primary_target"]!!.jsonPrimitive.content, parsed.targetAddress)
            } else {
                assertNull("[$id] expected PairUriPreviewParser.parse to reject", PairUriPreviewParser.parse(uri))
                assertFalse("[$id] expected isAcceptableDeepLink=false", PairUriPreviewParser.isAcceptableDeepLink(uri))
            }
        }
    }

    @Test
    fun `outer controller rejects pre-trim oversized, control, and BiDi pair URIs before trimming`() {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").canonicalFile
        var corpusFile: File? = null
        while (dir != null && corpusFile == null) {
            val direct = File(dir, "testdata/pair_uri_parity_corpus.json")
            val underMobile = File(dir, "mobile/testdata/pair_uri_parity_corpus.json")
            corpusFile = when {
                direct.isFile -> direct
                underMobile.isFile -> underMobile
                else -> null
            }
            dir = dir.parentFile
        }
        assertNotNull("Could not locate mobile/testdata/pair_uri_parity_corpus.json", corpusFile)

        val casesById = CoreBridgeJson.parseToJsonElement(corpusFile!!.readText(StandardCharsets.UTF_8))
            .jsonObject["cases"]!!.jsonArray
            .associate { item ->
                val obj = item.jsonObject
                obj["id"]!!.jsonPrimitive.content to obj["uri"]!!.jsonPrimitive.content
            }

        val rejectedIds = listOf(
            "relay_reject_pretrim_space_padded_gt_4096_bytes",
            "relay_reject_pretrim_crlf_suffix",
            "relay_reject_pretrim_bidi_prefix",
            "companion_reject_pretrim_crlf_suffix",
        )
        for (id in rejectedIds) {
            val badUri = checkNotNull(casesById[id]) { "Missing corpus case $id" }

            // Locked: handleDeepLink and requestPairConfirmation must NOT stash or overwrite a valid pending link.
            val locked = Harness(
                LingerUiState(
                    nativeCoreActive = true,
                    core = connected.copy(
                        biometricLocked = true,
                        prefs = AppPreferencesDto(biometricLock = true),
                    ),
                ),
            )
            locked.controller.handleDeepLink("lingerx://room/room_keep")
            assertEquals("lingerx://room/room_keep", locked.controller.pendingDeepLink)
            locked.controller.handleDeepLink(badUri)
            assertEquals("[$id] locked handleDeepLink must not overwrite pending link", "lingerx://room/room_keep", locked.controller.pendingDeepLink)
            assertFalse("[$id] locked requestPairConfirmation must return false", locked.controller.requestPairConfirmation(badUri))
            assertEquals("[$id] locked requestPairConfirmation must not overwrite pending link", "lingerx://room/room_keep", locked.controller.pendingDeepLink)
            assertNull("[$id] locked must not stage pair confirmation", locked.state.pendingPairConfirmation)
            assertTrue("[$id] locked must not confirm pair", locked.confirmedPairs.isEmpty())

            // Unlocked: handleDeepLink and requestPairConfirmation must NOT stage or confirm.
            val unlocked = Harness(LingerUiState(nativeCoreActive = true, core = connected))
            unlocked.controller.handleDeepLink(badUri)
            assertNull("[$id] unlocked handleDeepLink must not stage pair confirmation", unlocked.state.pendingPairConfirmation)
            assertTrue("[$id] unlocked handleDeepLink must not confirm pair", unlocked.confirmedPairs.isEmpty())
            assertFalse("[$id] unlocked requestPairConfirmation must return false", unlocked.controller.requestPairConfirmation(badUri))
            assertNull("[$id] unlocked requestPairConfirmation must not stage pair confirmation", unlocked.state.pendingPairConfirmation)
            assertTrue("[$id] unlocked requestPairConfirmation must not confirm pair", unlocked.confirmedPairs.isEmpty())
        }

        // Valid outer ASCII-space-padded URI within 4096B still stages through outer controller.
        val validPadded = checkNotNull(casesById["relay_accept_outer_ascii_spaces_within_limit"])
        val okHarness = Harness(LingerUiState(nativeCoreActive = true, core = connected))
        assertTrue(okHarness.controller.requestPairConfirmation(validPadded))
        assertNotNull(okHarness.state.pendingPairConfirmation)
        assertEquals("Studio Mac", okHarness.state.pendingPairConfirmation!!.hostName)
    }
}
