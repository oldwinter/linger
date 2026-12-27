package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import kotlin.coroutines.ContinuationInterceptor

/** Long-running More/Settings operation that disables its own control while in flight. */
enum class SettingsBusy {
    SWITCH_HOST,
    ROTATE_TOKEN,
    UNPAIR,
    CLEAR_CACHE,
    REVOKE_DEVICE,
    DIAGNOSTICS,
}

data class SettingsUiState(
    val busy: SettingsBusy? = null,
)

/**
 * Settings and connection management actions for the More tab (host switching,
 * token rotation, unpairing, route preference, composer/biometric preferences,
 * offline cache, updater, paired devices, diagnostics).
 *
 * Owns no snapshot state: scope data stays in [LingerUiState]; this class only
 * dispatches core actions and refreshes the affected scopes.
 */
class SettingsController(
    private val scope: CoroutineScope,
    private val currentState: () -> LingerUiState,
    private val updateState: ((LingerUiState) -> LingerUiState) -> Unit,
    private val refresh: (List<String>) -> Unit,
    private val showMessage: (message: String, isError: Boolean) -> Unit,
    private val strings: (Int) -> String,
    private val onHostSwitched: () -> Unit,
    private val onSignedOut: () -> Unit,
    private val onHostUnpaired: (hostId: String) -> Unit = {},
    private val onBiometricUnlocked: () -> Unit = {},
    private val onBiometricLocked: () -> Unit = {},
    private val changeClient: suspend (() -> Unit) -> Unit = { it() },
    private val dispatch: (String, JsonElement?) -> ActionResponseDto = { type, payload ->
        CoreBridge.dispatch(type, payload)
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher =
        (scope.coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher) ?: Dispatchers.Main.immediate,
    private val permitsHost: (HostProfileDto) -> Boolean = { true },
    private val useClient: suspend (() -> Unit) -> Unit = { it() },
    private val hostGeneration: () -> Long = { 0L },
    private val biometricPromptGeneration: () -> Long = hostGeneration,
    private val serializeSnapshotChange: (() -> Unit) -> Unit = { it() },
    private val isAppInBackground: () -> Boolean = { false },
    private val reserveNativeUnlockSeq: () -> Long = { 1L },
    private val commitNativeUnlockedIfReserved: (reservedSeq: Long) -> Boolean = { true },
    private val cancelNativeUnlockReservation: (reservedSeq: Long) -> Unit = {},
    private val requestCompensatingNativeLockSeq: (rejectedUnlockSeq: Long) -> Long = { rejectedSeq ->
        cancelNativeUnlockReservation(rejectedSeq)
        1L
    },
    private val shouldDispatchCompensatingNativeLock: (lockSeq: Long, currentUiLocked: Boolean) -> Boolean = { _, uiLocked ->
        uiLocked
    },
    private val markCompensatingNativeLockDispatched: (lockSeq: Long, ok: Boolean) -> Unit = { _, _ -> },
) {
    private val _ui = MutableStateFlow(SettingsUiState())
    val ui: StateFlow<SettingsUiState> = _ui.asStateFlow()

    private val nativeActive: Boolean get() = currentState().nativeCoreActive

    internal fun confirmSwitch(host: HostProfileDto) {
        currentState().switchableHosts(includeOtherAccounts = true)
            .singleOrNull { host.sameProfile(it) }?.let(::switchHost)
    }

    fun switchHost(host: HostProfileDto) {
        if (currentState().restricted || currentState().core.biometricLocked || currentState().core.suspended) return
        val generation = hostGeneration()
        run(
            busy = SettingsBusy.SWITCH_HOST,
            changingHost = true,
            type = "host.connect",
            payload = buildJsonObject { put("host_id", host.id) },
            scopes = HOST_SCOPES,
            operation = {
                HostConnection(dispatch, onHostSwitched, permitsHost) {
                    currentState().core.biometricLocked || currentState().core.suspended
                }.connect(host, replace = true) { generation == hostGeneration() }
            },
            onOk = {},
            afterRefresh = { ok ->
                if (ok && !currentState().workspaceBlocked && host.sameProfile(currentState().core.activeHost)) {
                    showMessage(strings(R.string.settings_toast_switched).format(host.name.ifBlank { host.id }), false)
                }
            },
        )
    }

    fun rotateToken() {
        run(
            busy = SettingsBusy.ROTATE_TOKEN,
            type = "host.rotateToken",
            payload = null,
            scopes = listOf("core", "settings"),
            onOk = { showMessage(strings(R.string.settings_toast_token_rotated), false) },
        )
    }

    fun unpair(host: HostProfileDto) {
        val source = currentState()
        if (source.restricted || source.core.biometricLocked || source.core.suspended) return
        val generation = hostGeneration()
        val wasActive = source.core.activeHost?.id == host.id || source.settingsScope.activeHost?.id == host.id
        run(
            busy = SettingsBusy.UNPAIR,
            changingHost = wasActive,
            type = "host.unpair",
            payload = buildJsonObject { put("host_id", host.id) },
            operation = {
                var result = ActionResponseDto()
                fun remove() {
                    val now = currentState()
                    if (generation != hostGeneration() || now.core.biometricLocked || now.core.suspended ||
                        now.restricted || source.identityKey() != now.identityKey() ||
                        now.settingsScope.hosts.any { it.id == host.id && !it.sameProfile(host) } ||
                        !wasActive && now.settingsScope.activeHost?.id == host.id) return
                    try {
                        result = dispatch("host.unpair", buildJsonObject { put("host_id", host.id) })
                    } finally {
                        // Go notifies Disconnect before removing the profile.
                        // Even a failed removal may have changed the active host.
                        if (wasActive) onHostSwitched()
                    }
                }
                if (wasActive) serializeSnapshotChange(::remove) else remove()
                result
            },
            scopes = HOST_SCOPES,
            onOk = { onHostUnpaired(host.id) },
            afterRefresh = { ok ->
                if (ok) {
                    if (wasActive && currentState().settingsScope.hosts.isEmpty()) onSignedOut()
                    showMessage(strings(R.string.settings_toast_unpaired), false)
                }
            },
        )
    }

    fun setPreferredRoute(host: HostProfileDto, route: String) {
        updateState { st ->
            fun HostProfileDto.patched() = if (id == host.id) copy(preferredRoute = route) else this
            st.copy(
                core = st.core.copy(activeHost = st.core.activeHost?.patched()),
                settingsScope = st.settingsScope.copy(
                    hosts = st.settingsScope.hosts.map { it.patched() },
                    activeHost = st.settingsScope.activeHost?.patched(),
                ),
            )
        }
        runQuiet(
            "host.setPreferredRoute",
            buildJsonObject {
                put("host_id", host.id)
                put("route", route)
            },
            listOf("core", "settings"),
        )
    }

    fun setComposerReturnSends(enabled: Boolean) {
        updateState { st ->
            st.copy(
                core = st.core.copy(
                    composerReturnSends = enabled,
                    prefs = st.core.prefs.copy(composerReturnSends = enabled),
                ),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(composerReturnSends = enabled)),
            )
        }
        runQuiet("prefs.setComposerReturnSends", buildJsonObject { put("enabled", enabled) }, listOf("core", "settings"))
    }

    fun setBiometricLock(enabled: Boolean) {
        updateState { st ->
            st.copy(
                core = st.core.copy(prefs = st.core.prefs.copy(biometricLock = enabled)),
                settingsScope = st.settingsScope.copy(prefs = st.settingsScope.prefs.copy(biometricLock = enabled)),
            )
        }
        runQuiet("prefs.setBiometric", buildJsonObject { put("enabled", enabled) }, listOf("core", "settings"))
    }

    fun reportBiometricLocked(locked: Boolean) {
        if (!locked) {
            reportBiometricUnlocked(promptGeneration = biometricPromptGeneration())
            return
        }
        onBiometricLocked()
        updateState { it.withBiometricWorkspaceLock() }
        val generation = hostGeneration()
        scope.launch(ioDispatcher) {
            serializeSnapshotChange {
                if (generation != hostGeneration()) return@serializeSnapshotChange
                if (nativeActive) {
                    dispatch("lifecycle.setBiometricLocked", buildJsonObject { put("locked", true) })
                }
            }
        }
    }

    /**
     * Completes a biometric unlock bound strictly to the [promptGeneration] captured when
     * `BiometricPrompt.authenticate` was launched. Reserves an exclusive native unlock
     * sequence under [serializeSnapshotChange] BEFORE dispatching `setBiometricLocked(false)`
     * so no older pending `setBiometricLocked(true)` can run after unlock and cause native/UI
     * split-brain, and performs the final validation + UI commit atomically on [mainDispatcher].
     */
    fun reportBiometricUnlocked(promptGeneration: Long) {
        if (promptGeneration != biometricPromptGeneration() || isAppInBackground() || currentState().core.suspended) {
            return
        }
        scope.launch(ioDispatcher) {
            // Close immediately, but only reopen once native lock state and
            // the next snapshot agree. Never wait on JNI from the main thread.
            var reservedUnlockSeq = 0L
            var nativeUnlocked = false
            serializeSnapshotChange {
                if (promptGeneration != biometricPromptGeneration() || isAppInBackground() || currentState().core.suspended) {
                    return@serializeSnapshotChange
                }
                reservedUnlockSeq = reserveNativeUnlockSeq()
                if (nativeActive && !dispatch(
                        "lifecycle.setBiometricLocked",
                        buildJsonObject { put("locked", false) },
                    ).ok
                ) {
                    cancelNativeUnlockReservation(reservedUnlockSeq)
                    return@serializeSnapshotChange
                }
                val invalidatedMidFlight = promptGeneration != biometricPromptGeneration() ||
                    isAppInBackground() || currentState().core.suspended
                if (invalidatedMidFlight) {
                    // Backgrounding arrived while native unlock was in flight: keep UI locked
                    // and re-assert the native lock under a sequenced token while still holding
                    // snapshotLock so returning never bypasses auth.
                    val relockSeq = requestCompensatingNativeLockSeq(reservedUnlockSeq)
                    if (nativeActive && relockSeq > 0L && shouldDispatchCompensatingNativeLock(relockSeq, true)) {
                        val relockResp = dispatch(
                            "lifecycle.setBiometricLocked",
                            buildJsonObject { put("locked", true) },
                        )
                        markCompensatingNativeLockDispatched(relockSeq, relockResp.ok)
                    }
                    return@serializeSnapshotChange
                }
                nativeUnlocked = true
            }
            if (!nativeUnlocked) return@launch

            var compensatingLockSeq = 0L
            val committedOnMain = withContext(mainDispatcher) {
                val stillValid = promptGeneration == biometricPromptGeneration() &&
                    !isAppInBackground() &&
                    !currentState().core.suspended &&
                    commitNativeUnlockedIfReserved(reservedUnlockSeq)
                if (!stillValid) {
                    compensatingLockSeq = requestCompensatingNativeLockSeq(reservedUnlockSeq)
                    if (compensatingLockSeq > 0L && !currentState().core.biometricLocked) {
                        updateState { it.withBiometricWorkspaceLock() }
                    }
                    false
                } else {
                    updateState { st -> st.copy(core = st.core.copy(biometricLocked = false)) }
                    onBiometricUnlocked()
                    true
                }
            }
            if (!committedOnMain && compensatingLockSeq > 0L) {
                serializeSnapshotChange {
                    if (nativeActive && shouldDispatchCompensatingNativeLock(
                            compensatingLockSeq,
                            currentState().core.biometricLocked,
                        )
                    ) {
                        val relockResp = dispatch(
                            "lifecycle.setBiometricLocked",
                            buildJsonObject { put("locked", true) },
                        )
                        markCompensatingNativeLockDispatched(compensatingLockSeq, relockResp.ok)
                    }
                }
            }
        }
    }

    fun clearCache() {
        val source = currentState()
        run(
            busy = SettingsBusy.CLEAR_CACHE,
            type = "cache.clear",
            operation = {
                val now = currentState()
                if (now.core.biometricLocked || now.workspaceBlocked || source.identityKey() != now.identityKey())
                    ActionResponseDto() else dispatch("cache.clear", null)
            },
            payload = null,
            scopes = listOf("core", "settings"),
            onOk = { showMessage(strings(R.string.settings_toast_cache_cleared), false) },
        )
    }

    fun checkForUpdate() = runUpdater("updater.check")

    fun downloadUpdate() = runUpdater("updater.download")

    fun cancelUpdateDownload() = runUpdater("updater.cancel")

    fun installUpdate() = runUpdater("updater.install")

    /** Fetches the active Companion host's paired devices; silent on failure. */
    fun refreshDevices() {
        val st = currentState()
        val host = st.core.activeHost ?: return
        if (!nativeActive || st.core.demoMode || !st.core.isConnected || host.mode != "companion") return
        scope.captureWorkspaceOnLaunch().launch(Dispatchers.IO) {
            if (dispatch("companion.devices", null).ok) refresh(listOf("settings"))
        }
    }

    fun revokeDevice(device: CompanionDeviceDto) {
        run(
            busy = SettingsBusy.REVOKE_DEVICE,
            type = "companion.revokeDevice",
            payload = buildJsonObject { put("device_id", device.deviceId) },
            scopes = listOf("settings"),
            onOk = {
                showMessage(
                    strings(R.string.settings_toast_device_revoked).format(device.deviceName.ifBlank { device.deviceId }),
                    false,
                )
            },
        )
    }

    /** Builds the diagnostics report and hands it to [onReady] on the main thread. */
    fun exportDiagnostics(onReady: (String) -> Unit) {
        if (!nativeActive) {
            showMessage(strings(R.string.settings_core_unavailable), true)
            return
        }
        if (_ui.value.busy != null) return
        _ui.update { it.copy(busy = SettingsBusy.DIAGNOSTICS) }
        scope.launch(Dispatchers.IO) {
            try {
                val resp = CoreBridge.snapshot(listOf("diagnostics"))
                val text = resp.data["diagnostics"]?.let { el ->
                    runCatching { CoreBridgeJson.decodeFromJsonElement<DiagnosticsScopeDto>(el) }.getOrNull()?.text
                }.orEmpty()
                if (text.isBlank()) {
                    showMessage(resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.settings_diag_empty), true)
                } else {
                    withContext(Dispatchers.Main) { onReady(text) }
                }
            } finally {
                _ui.update { it.copy(busy = null) }
            }
        }
    }

    private fun runUpdater(type: String) {
        if (!nativeActive) {
            showMessage(strings(R.string.settings_core_unavailable), true)
            return
        }
        scope.launch(Dispatchers.IO) {
            val resp = dispatch(type, null)
            refresh(listOf("settings"))
            if (!resp.ok) {
                showMessage(resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.settings_update_unsupported), true)
            }
        }
    }

    /** Fire-and-forget preference write; optimistic state was already applied. */
    private fun runQuiet(type: String, payload: JsonObject?, scopes: List<String>) {
        if (!nativeActive) return
        scope.launch(Dispatchers.IO) {
            val resp = dispatch(type, payload)
            if (!resp.ok && !resp.message.isNullOrBlank()) showMessage(resp.message, true)
            if (scopes.isNotEmpty()) refresh(scopes)
        }
    }

    private fun run(
        busy: SettingsBusy,
        type: String,
        payload: JsonObject?,
        scopes: List<String>,
        onOk: () -> Unit,
        afterRefresh: (ok: Boolean) -> Unit = {},
        changingHost: Boolean = false,
        operation: (() -> ActionResponseDto)? = null,
    ) {
        if (!nativeActive) {
            showMessage(strings(R.string.settings_core_unavailable), true)
            return
        }
        if (_ui.value.busy != null) return
        _ui.update { it.copy(busy = busy) }
        val jobs = if (workspaceAction(type)) scope.captureWorkspaceOnLaunch() else scope
        jobs.launch(ioDispatcher) {
            try {
                fun execute() {
                    val resp = operation?.invoke() ?: dispatch(type, payload)
                    if (resp.ok) {
                        onOk()
                    } else {
                        showMessage(resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.settings_action_failed), true)
                    }
                    refresh(scopes)
                    afterRefresh(resp.ok)
                }
                when {
                    changingHost -> changeClient(::execute)
                    busy == SettingsBusy.UNPAIR || busy == SettingsBusy.CLEAR_CACHE -> useClient(::execute)
                    else -> execute()
                }
            } finally {
                _ui.update { it.copy(busy = null) }
            }
        }
    }

    private companion object {
        val HOST_SCOPES = workspaceScopes + "hosts"
    }
}
