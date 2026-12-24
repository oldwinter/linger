package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SettingsModelsTest {
    @Test fun failureAfterActiveUnpairDisconnectStillReleasesTheOldWorkspace() {
        val host = HostProfileDto(id = "current")
        var state = LingerUiState(nativeCoreActive = true, core = CoreScopeDto(activeHost = host))
        val events = mutableListOf<String>()
        val settings = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined), ioDispatcher = Dispatchers.Unconfined,
            currentState = { state }, updateState = { state = it(state) },
            refresh = { events += "refresh"; assertNull(state.core.activeHost) },
            showMessage = { _, failure -> assertTrue(failure); events += "failure" }, strings = { "" },
            dispatch = { type, _ -> events += type; ActionResponseDto(ok = false) },
            onHostSwitched = { events += "reset"; state = state.afterNativeDisconnect() },
            onSignedOut = { error("profile removal failed") },
        )
        settings.unpair(host)
        assertEquals(listOf("host.unpair", "reset", "failure", "refresh"), events)
        assertFalse(state.restricted)
    }

    @Test
    fun changingTheActiveHostClosesVoiceBeforeConnectingAndReloadsTheEntireWorkspace() {
        val events = mutableListOf<String>()
        val current = HostProfileDto(id = "current")
        val target = HostProfileDto(id = "target")
        val state = LingerUiState(nativeCoreActive = true, core = CoreScopeDto(activeHost = current))
        val settings = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined), ioDispatcher = Dispatchers.Unconfined,
            currentState = { state }, updateState = {}, refresh = { scopes ->
                assertTrue(scopes.containsAll(workspaceScopes))
                events.add("refresh")
            },
            showMessage = { _, _ -> }, strings = { "%s" },
            changeClient = { switch ->
                events.add("endVoice")
                switch()
            },
            onHostSwitched = { events.add("reset") }, onSignedOut = {},
            dispatch = { type, _ -> events.add(type); ActionResponseDto(ok = true) },
        )
        settings.switchHost(target)
        assertEquals(listOf("endVoice", "host.disconnect", "reset", "host.connect", "refresh"), events)
        events.clear()
        settings.unpair(target)
        assertEquals(listOf("host.unpair", "refresh"), events)
        events.clear()
        settings.unpair(current)
        assertEquals(listOf("endVoice", "host.unpair", "reset", "refresh"), events)
    }


    @Test fun switchConfirmationRechecksTheSavedProfileAndRequiresAnUnlockedVisit() {
        val target = HostProfileDto("cabin", "Cabin PC", accountId = "person", tenantId = "team")
        val saved = SettingsScopeDto(activeHost = target, hosts = listOf(target))
        val idle = LingerUiState(nativeCoreActive = true, settingsScope = saved)
        var state = idle
        val events = mutableListOf<String>()
        val controller = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined), ioDispatcher = Dispatchers.Unconfined,
            currentState = { state }, updateState = {}, refresh = {}, showMessage = { _, _ -> },
            strings = { "%s" }, onHostSwitched = { events += "reset" }, onSignedOut = {},
            dispatch = { type, _ -> events += type; ActionResponseDto(ok = true) })
        for (changed in listOf(idle.copy(core = CoreScopeDto(suspended = true)),
            idle.copy(core = CoreScopeDto(biometricLocked = true)), idle.copy(workspaceBlocked = true),
            idle.copy(settingsScope = SettingsScopeDto()),
            idle.copy(settingsScope = saved.copy(hosts = listOf(target.copy(accountId = "other")))))) {
            state = changed
            controller.confirmSwitch(target)
            assertTrue(events.isEmpty())
        }
        state = idle.copy(settingsScope = saved.copy(hosts = listOf(target.copy(lastRttMs = 38))))
        controller.confirmSwitch(target)
        assertEquals(listOf("host.disconnect", "reset", "host.connect"), events)
    }

    @Test fun disconnectFailureNeverConnectsOrAdoptsAnotherOwner() {
        val events = mutableListOf<String>()
        val controller = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined), ioDispatcher = Dispatchers.Unconfined,
            currentState = { LingerUiState(nativeCoreActive = true) }, updateState = {}, refresh = { events += "refresh" },
            strings = { "failed" }, showMessage = { _, failed -> assertTrue(failed); events += "failure" },
            onHostSwitched = { error("no disconnect") }, onSignedOut = {},
            dispatch = { type, _ -> events.add(type); ActionResponseDto(ok = false) },
        )
        controller.switchHost(HostProfileDto("other"))
        assertEquals(listOf("host.disconnect", "failure", "refresh"), events)
    }

    @Test
    fun `settings scope decodes Go updater and cache keys plus devices`() {
        // cache.CacheStats, updater.Snapshot and DownloadProgress have no JSON tags in Go.
        val raw = """
            {
              "prefs": {"theme": "dark", "composer_return_sends": true, "biometric_lock": true},
              "hosts": [{"id": "h1", "name": "Studio", "mode": "relay", "host_public_key": "pk",
                         "relay_urls": ["wss://relay.example"], "preferred_route": "relay"}],
              "companion_devices": [
                {"device_id": "d1", "device_name": "Pixel", "platform": "android", "is_current": true,
                 "active_connections": 2},
                {"device_id": "d2", "device_name": "iPad", "platform": "ios"}
              ],
              "cache_stats": {"Rooms": 3, "Messages": 40, "Documents": 2, "Outbox": 1},
              "update": {"Status": "downloading", "CurrentVersion": "0.4.0", "CanSelfInstall": true,
                         "Release": {"version": "0.5.0", "tag_name": "v0.5.0"},
                         "Progress": {"DownloadedBytes": 512, "TotalBytes": 1024, "Percent": 50},
                         "LastCheckedAt": "0001-01-01T00:00:00Z", "ErrorCode": ""}
            }
        """.trimIndent()
        val scope = CoreBridgeJson.decodeFromString<SettingsScopeDto>(raw)

        assertTrue(scope.prefs.composerReturnSends)
        assertTrue(scope.prefs.biometricLock)
        assertEquals(2, scope.companionDevices.size)
        assertTrue(scope.companionDevices[0].isCurrent)
        assertFalse(scope.companionDevices[1].isCurrent)
        assertEquals(46L, scope.cacheStats.totalRows)
        assertEquals(40L, scope.cacheStats.messages)
        assertEquals(UpdatePhase.DOWNLOADING, scope.update.phase())
        assertEquals("0.5.0", scope.update.release?.version)
        assertEquals(0.5f, scope.update.progress.fraction()!!, 0.0001f)
        assertTrue(scope.hosts.single().hasRelayConfig())
        assertEquals(RoutePreference.RELAY, scope.hosts.single().effectivePreferredRoute())
    }

    @Test
    fun `missing settings fields fall back to safe defaults`() {
        val scope = CoreBridgeJson.decodeFromString<SettingsScopeDto>("{}")
        assertTrue(scope.companionDevices.isEmpty())
        assertEquals(0L, scope.cacheStats.totalRows)
        assertEquals(UpdatePhase.UNSUPPORTED, scope.update.phase())
    }

    @Test
    fun `updater phase requires self install support`() {
        assertEquals(UpdatePhase.UNSUPPORTED, UpdaterSnapshotDto(status = "available").phase())
        assertEquals(UpdatePhase.AVAILABLE, UpdaterSnapshotDto(status = "available", canSelfInstall = true).phase())
        assertEquals(
            UpdatePhase.PERMISSION_NEEDED,
            UpdaterSnapshotDto(status = "permission_needed", canSelfInstall = true).phase(),
        )
        assertEquals(UpdatePhase.IDLE, UpdaterSnapshotDto(status = "something_new", canSelfInstall = true).phase())
    }

    @Test
    fun `download fraction handles unknown totals`() {
        assertNull(DownloadProgressDto(downloadedBytes = 10, totalBytes = 0, percent = -1).fraction())
        assertEquals(0.25f, DownloadProgressDto(downloadedBytes = 25, totalBytes = 100, percent = -1).fraction()!!, 0.0001f)
    }

    @Test
    fun `route options only appear when a host has a non LAN route`() {
        val lanOnly = HostProfileDto(id = "h", mode = "companion")
        assertTrue(lanOnly.routeOptions().isEmpty())
        assertFalse(lanOnly.hasRelayConfig())

        val tailscale = lanOnly.copy(tailscaleUrl = "https://studio.ts.net")
        assertEquals(listOf("auto", "lan", "tailscale"), tailscale.routeOptions())

        // A relay URL without the pinned host key is not usable (config.HasRelayConfig).
        val relayNoKey = lanOnly.copy(relayUrl = "wss://relay")
        assertFalse(relayNoKey.hasRelayConfig())

        val relay = lanOnly.copy(hostPublicKey = "pk", lanNoiseUrls = listOf("tcp://192.168.1.2:48211"))
        assertEquals(listOf("auto", "lan", "relay"), relay.routeOptions())
        assertEquals(RoutePreference.AUTO, relay.copy(preferredRoute = "bogus").effectivePreferredRoute())
        assertEquals(RoutePreference.LAN, relay.copy(preferredRoute = " LAN ").effectivePreferredRoute())
    }

    @Test
    fun `token rotation is companion only`() {
        assertTrue(HostProfileDto(mode = "companion").canRotateToken())
        assertFalse(HostProfileDto(mode = "relay").canRotateToken())
        assertFalse(HostProfileDto(mode = "direct").canRotateToken())
    }

    @Test
    fun `relay QR payloads route to relay pairing`() {
        assertTrue(QrDecodeResultDto(found = true, isPairingUri = true, mode = "relay").isRelayPairing())
        assertFalse(QrDecodeResultDto(found = true, isPairingUri = true, mode = "companion").isRelayPairing())
        assertFalse(QrDecodeResultDto(found = true, isPairingUri = false, mode = "relay").isRelayPairing())
    }

    @Test
    fun `byte sizes format compactly`() {
        assertEquals("512 B", formatByteSize(512))
        assertEquals("1.5 KB", formatByteSize(1536))
        assertEquals("12.0 MB", formatByteSize(12L * 1024 * 1024))
    }

    @Test
    fun `apk installer only accepts apks inside the updates cache`() {
        val root = File("/data/cache/linger-core/updates").path
        assertTrue(ApkInstaller.isInsideUpdatesDir(root, "$root/lingerx-0.5.0-arm64.apk"))
        assertFalse(ApkInstaller.isInsideUpdatesDir(root, "$root/notes.txt"))
        assertFalse(ApkInstaller.isInsideUpdatesDir(root, "/data/cache/linger-core/updates-evil/x.apk"))
        assertFalse(ApkInstaller.isInsideUpdatesDir(root, "/sdcard/Download/x.apk"))
    }

    @Test
    fun `preview mode applies preference changes locally without dispatching`() {
        var state = LingerUiState(
            nativeCoreActive = false,
            settingsScope = SettingsScopeDto(
                hosts = listOf(HostProfileDto(id = "h1", hostPublicKey = "pk", relayUrl = "wss://r")),
            ),
        )
        val messages = mutableListOf<Pair<String, Boolean>>()
        val dispatched = mutableListOf<String>()
        val controller = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            currentState = { state },
            updateState = { transform -> state = transform(state) },
            refresh = {},
            showMessage = { msg, isError -> messages += msg to isError },
            strings = { resId -> if (resId == R.string.settings_core_unavailable) "unavailable" else "other" },
            onHostSwitched = {},
            onSignedOut = {},
            dispatch = { type, _ ->
                dispatched += type
                ActionResponseDto(ok = true)
            },
        )

        controller.setComposerReturnSends(true)
        controller.setPreferredRoute(state.settingsScope.hosts.single(), RoutePreference.RELAY)
        controller.clearCache()

        assertTrue(state.core.composerReturnSends)
        assertTrue(state.settingsScope.prefs.composerReturnSends)
        assertEquals(RoutePreference.RELAY, state.settingsScope.hosts.single().preferredRoute)
        assertTrue(dispatched.isEmpty())
        assertEquals(listOf("unavailable" to true), messages)
    }

    @Test
    fun `diagnostics scope decodes report text`() {
        val el = CoreBridgeJson.parseToJsonElement("""{"text":"LingerX diag","cache_stats":{"Rooms":1}}""")
        val dto = CoreBridgeJson.decodeFromJsonElement<DiagnosticsScopeDto>(el)
        assertEquals("LingerX diag", dto.text)
        assertEquals(1L, dto.cacheStats.rooms)
    }

    @Test
    fun `unpair notifies host draft cleanup and signs out when last active host is removed`() {
        val host = HostProfileDto(id = "host_1", name = "Studio Mac")
        var state = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(activeHost = host),
            settingsScope = SettingsScopeDto(hosts = listOf(host)),
        )
        val unpairedIds = mutableListOf<String>()
        var signedOut = false
        val controller = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            currentState = { state },
            updateState = { transform -> state = transform(state) },
            refresh = {
                state = state.copy(
                    core = state.core.copy(activeHost = null),
                    settingsScope = SettingsScopeDto(hosts = emptyList()),
                )
            },
            showMessage = { _, _ -> },
            strings = { "ok" },
            onHostSwitched = {},
            onSignedOut = { signedOut = true },
            onHostUnpaired = { unpairedIds += it },
            dispatch = { _, _ -> ActionResponseDto(ok = true) },
            ioDispatcher = Dispatchers.Unconfined,
        )

        controller.unpair(host)
        assertEquals(listOf("host_1"), unpairedIds)
        assertTrue(signedOut)
    }

    @Test
    fun `HostBridge updater appInfo propagates offline-full flavor and slim fallback detection`() {
        val fullInfo = HostBridge.buildUpdaterAppInfoData(
            appVersion = "0.6.0",
            versionCode = 1_000_600L,
            supportedAbis = listOf("arm64-v8a"),
            canInstallPackages = true,
            cacheDir = "/tmp/cache",
            voiceNativeLibsBundled = true,
        )
        assertTrue(fullInfo["voice_native_libs_bundled"]!!.jsonPrimitive.boolean)
        assertEquals("offline-full", fullInfo["build_profile"]!!.jsonPrimitive.content)

        val slimInfo = HostBridge.buildUpdaterAppInfoData(
            appVersion = "0.6.0",
            versionCode = 1_000_600L,
            supportedAbis = listOf("arm64-v8a"),
            canInstallPackages = true,
            cacheDir = "/tmp/cache",
            voiceNativeLibsBundled = false,
        )
        assertFalse(slimInfo["voice_native_libs_bundled"]!!.jsonPrimitive.boolean)
        assertEquals("slim", slimInfo["build_profile"]!!.jsonPrimitive.content)

        // Matching offline-full release for an offline-full build has zero downgrade risk.
        val matchingFull = CoreBridgeJson.decodeFromString<UpdaterSnapshotDto>(
            """
            {
              "Status": "available",
              "CurrentVersion": "0.6.0",
              "BuildProfile": "offline-full",
              "CanSelfInstall": true,
              "Release": {
                "tag_name": "v0.6.1",
                "version": "0.6.1",
                "apk_asset": {"name": "LingerX-0.6.1-android-arm64-offline-full.apk"},
                "apk_variant": "offline-full",
                "variant_fallback_to_slim": false
              }
            }
            """.trimIndent(),
        )
        assertFalse(matchingFull.isOfflineFullFallbackToSlim(localVoiceLibsBundled = true))

        // Offline-full build falling back to slim APK flags downgrade risk explicitly.
        val slimFallback = CoreBridgeJson.decodeFromString<UpdaterSnapshotDto>(
            """
            {
              "Status": "available",
              "CurrentVersion": "0.6.0",
              "BuildProfile": "offline-full",
              "CanSelfInstall": true,
              "Release": {
                "tag_name": "v0.6.1",
                "version": "0.6.1",
                "apk_asset": {"name": "LingerX-0.6.1-android-arm64.apk"},
                "apk_variant": "slim",
                "variant_fallback_to_slim": true
              }
            }
            """.trimIndent(),
        )
        assertTrue(slimFallback.isOfflineFullFallbackToSlim(localVoiceLibsBundled = true))

        // Even if server/legacy snapshot omits variant_fallback_to_slim, local bundled flag catches slim APK.
        val legacySlimFallback = UpdaterSnapshotDto(
            status = "ready_to_install",
            canSelfInstall = true,
            release = ReleaseInfoDto(
                version = "0.6.1",
                apkAsset = ReleaseAssetDto(name = "LingerX-0.6.1-android-arm64.apk"),
            ),
        )
        assertTrue(legacySlimFallback.isOfflineFullFallbackToSlim(localVoiceLibsBundled = true))
        assertFalse(legacySlimFallback.isOfflineFullFallbackToSlim(localVoiceLibsBundled = false))
    }

    @Test fun switchAndUnpairConfirmationsSurviveTheHostReset() {
        val target = HostProfileDto(id = "second", name = "Review")
        var state = LingerUiState(nativeCoreActive = true)
        val order = mutableListOf<String>()
        val controller = SettingsController(
            scope = CoroutineScope(Dispatchers.Unconfined), ioDispatcher = Dispatchers.Unconfined,
            currentState = { state }, updateState = {}, refresh = {
                order += "refresh"
                state = state.withWorkspaceCore(CoreScopeDto(activeHost = target.takeIf { state.core.activeHost == null }))
            },
            strings = { if (it == R.string.settings_toast_switched) "switch %s" else "removed" },
            showMessage = { text, _ -> order += text },
            onHostSwitched = { order += "reset" }, onSignedOut = { order += "signout" },
            dispatch = { _, _ -> ActionResponseDto(ok = true) },
        )
        controller.switchHost(target)
        assertEquals(listOf("reset", "refresh", "switch Review"), order)
        order.clear()
        controller.unpair(target)
        assertEquals(listOf("reset", "refresh", "signout", "removed"), order)
    }
}
