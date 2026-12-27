package dev.oldwinter.lingerx.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets

/**
 * Low-level JNI wrapper for mobile/cmd/liblingercore via lingercore_jni.c.
 * Catches UnsatisfiedLinkError cleanly so Compose @Preview and preview-only APKs
 * built without prebuilt .so libraries run seamlessly against local demo seeds.
 */
object CoreBridge {

    val isNativeAvailable: Boolean by lazy {
        runCatching {
            System.loadLibrary("lingercore")
            System.loadLibrary("lingercore_jni")
            true
        }.getOrElse { err ->
            when (err) {
                is UnsatisfiedLinkError, is SecurityException -> false
                else -> false
            }
        }
    }

    @Volatile
    private var started: Boolean = false

    @Volatile private var currentState: (() -> LingerUiState)? = null

    @Volatile private var runtime = 0L

    @Volatile internal var nativeDispatchOverrideForTests: ((ByteArray) -> ByteArray?)? = null

    internal fun attachForTests(
        state: () -> LingerUiState,
        nativeDispatch: (ByteArray) -> ByteArray?,
    ) {
        runtime++
        currentState = state
        nativeDispatchOverrideForTests = nativeDispatch
        started = true
    }

    internal fun resetForTests() {
        started = false
        currentState = null
        nativeDispatchOverrideForTests = null
    }

    internal fun visit(): WorkspaceVisit? =
        currentState?.invoke()?.let { WorkspaceVisit(it.identityKey(), runtime) }

    internal fun capture(type: String): WorkspaceVisit? =
        (queuedVisit.get() ?: visit())?.takeIf { current(it, type) }

    internal fun current(visit: WorkspaceVisit, type: String): Boolean {
        val state = currentState?.invoke() ?: return false
        return started && runtime == visit.runtime && state.identityKey() == visit.owner && state.canAccessContent(type)
    }

    /**
     * Verifies runtime & workspace-owner continuity for non-UI draft settlement (P1-1):
     * permits plain background suspension (`biometricLocked == false`, same runtime & owner),
     * and fails closed on stop/restart, biometric lock, host/workspace change, expiry, or block.
     */
    internal fun canSettleVisit(visit: WorkspaceVisit): Boolean {
        if (!started || runtime != visit.runtime) return false
        val state = currentState?.invoke() ?: return false
        return state.canSettleContentVisit(visit.owner)
    }

    private fun canTeardown(visit: WorkspaceVisit): Boolean {
        val state = currentState?.invoke() ?: return false
        return state.canTeardownVisit(visit, runtime)
    }

    private fun canRefreshVoice(visit: WorkspaceVisit): Boolean {
        val state = currentState?.invoke() ?: return false
        return state.canRefreshVoiceVisit(visit, runtime)
    }

    fun start(config: StartConfigDto, hostBridge: HostBridge, state: () -> LingerUiState): Result<Unit> {
        if (!isNativeAvailable) {
            return Result.failure(IllegalStateException("Native liblingercore is not bundled"))
        }
        val payload = CoreBridgeJson.encodeToString(config).toByteArray(StandardCharsets.UTF_8)
        val errBytes = nativeStart(payload, hostBridge)
        if (errBytes != null && errBytes.isNotEmpty()) {
            val raw = errBytes.toString(StandardCharsets.UTF_8)
            val parsed = runCatching { CoreBridgeJson.decodeFromString<ActionResponseDto>(raw) }.getOrNull()
            return Result.failure(IllegalStateException(parsed?.message ?: raw))
        }
        runtime++
        currentState = state
        started = true
        return Result.success(Unit)
    }

    fun dispatch(type: String, payload: JsonElement? = null, id: String? = null): ActionResponseDto {
        if (currentState?.invoke()?.allowsNativeAction(type) == false) {
            return ActionResponseDto(ok = false, id = id, code = "STALE_SCOPE")
        }
        if ((nativeDispatchOverrideForTests == null && !isNativeAvailable) || !started) {
            return ActionResponseDto(
                ok = false,
                id = id,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        if (!workspaceAction(type)) return send(ActionRequestDto(id = id, type = type, payload = payload))
        if (isNativeTeardownAction(type)) {
            return dispatchTeardown(
                visit = queuedVisit.get() ?: visit(),
                type = type,
                payload = payload,
                id = id,
                canTeardown = ::canTeardown,
                send = ::send,
            )
        }
        if (type == "voice.prepareSession") {
            val visit = capture(type) ?: return staleAction(id)
            return dispatchVoicePrepare(
                visit = visit,
                payload = payload,
                id = id,
                canCommit = ::current,
                send = ::send,
                onOrphanPreparedSession = ::cleanupOrphanPreparedVoiceSession,
            )
        }
        val visit = capture(type) ?: return staleAction(id)
        return dispatchContent(visit, type, payload, id, ::current, ::send)
    }

    private fun cleanupOrphanPreparedVoiceSession(staleVisit: WorkspaceVisit, sessionId: String) {
        dispatchTeardown(
            visit = staleVisit,
            type = "voice.endSession",
            payload = buildJsonObject { put("session_id", sessionId) },
            id = null,
            canTeardown = ::canTeardown,
            send = ::send,
        )
    }

    internal fun dispatchVoicePrepare(
        owner: WorkIdentityScopeKey,
        payload: JsonElement? = null,
    ): ActionResponseDto {
        if (currentState?.invoke()?.allowsNativeAction("voice.prepareSession") == false) {
            return staleAction(null)
        }
        if (!isNativeAvailable || !started) {
            return ActionResponseDto(
                ok = false,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        return dispatchVoicePrepare(
            visit = WorkspaceVisit(owner, runtime),
            payload = payload,
            id = null,
            canCommit = ::current,
            send = ::send,
            onOrphanPreparedSession = ::cleanupOrphanPreparedVoiceSession,
        )
    }

    /**
     * Dispatches a content action while preserving the raw native JNI disposition on a private
     * settlement channel before UI-level `canAccessContent` filtering maps plain background
     * suspension to `STALE_SCOPE` (P1-1). Ordinary UI delivery still uses [ContentDispatchOutcome.uiResponse].
     */
    internal fun dispatchWithRawSettlement(
        type: String,
        payload: JsonElement? = null,
        id: String? = null,
    ): ContentDispatchOutcome {
        if (currentState?.invoke()?.allowsNativeAction(type) == false) {
            val stale = staleAction(id)
            return ContentDispatchOutcome(
                uiResponse = stale,
                settlementResponse = stale,
                settlementAllowed = false,
                dispatchedToNative = false,
            )
        }
        if ((nativeDispatchOverrideForTests == null && !isNativeAvailable) || !started) {
            val unavailable = ActionResponseDto(
                ok = false,
                id = id,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
            return ContentDispatchOutcome(
                uiResponse = unavailable,
                settlementResponse = unavailable,
                settlementAllowed = false,
                dispatchedToNative = false,
            )
        }
        if (!workspaceAction(type)) {
            val resp = send(ActionRequestDto(id = id, type = type, payload = payload))
            return ContentDispatchOutcome(
                uiResponse = resp,
                settlementResponse = resp,
                settlementAllowed = true,
                dispatchedToNative = true,
            )
        }
        if (isNativeTeardownAction(type)) {
            val resp = dispatchTeardown(
                visit = queuedVisit.get() ?: visit(),
                type = type,
                payload = payload,
                id = id,
                canTeardown = ::canTeardown,
                send = ::send,
            )
            return ContentDispatchOutcome(
                uiResponse = resp,
                settlementResponse = resp,
                settlementAllowed = false,
                dispatchedToNative = true,
            )
        }
        val visit = queuedVisit.get() ?: visit()
        if (visit == null) {
            val stale = staleAction(id)
            return ContentDispatchOutcome(
                uiResponse = stale,
                settlementResponse = stale,
                settlementAllowed = false,
                dispatchedToNative = false,
            )
        }
        return dispatchContentWithSettlement(
            visit = visit,
            type = type,
            payload = payload,
            id = id,
            current = ::current,
            canSettleAfterReturn = ::canSettleVisit,
            send = ::send,
        )
    }

    internal fun dispatch(visit: WorkspaceVisit, type: String, payload: JsonElement?): ActionResponseDto =
        if (isNativeTeardownAction(type)) {
            dispatchTeardown(visit, type, payload, null, ::canTeardown, ::send)
        } else {
            dispatchContent(visit, type, payload, null, ::current, ::send)
        }

    internal fun dispatchTeardown(
        owner: WorkIdentityScopeKey,
        type: String,
        payload: JsonElement? = null,
    ): ActionResponseDto {
        if (currentState?.invoke()?.allowsNativeAction(type) == false) {
            return staleAction(null)
        }
        if (!isNativeAvailable || !started) {
            return ActionResponseDto(
                ok = false,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        return dispatchTeardown(WorkspaceVisit(owner, runtime), type, payload, null, ::canTeardown, ::send)
    }

    internal fun dispatchVoiceTokenRefresh(
        owner: WorkIdentityScopeKey,
        payload: JsonElement? = null,
    ): ActionResponseDto {
        if (!isNativeAvailable || !started) {
            return ActionResponseDto(
                ok = false,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        return dispatchVoiceRefresh(
            visit = WorkspaceVisit(owner, runtime),
            type = "voice.refreshToken",
            payload = payload,
            id = null,
            canRefresh = ::canRefreshVoice,
            send = ::send,
        )
    }

    private fun send(req: ActionRequestDto): ActionResponseDto {
        val id = req.id
        val bytes = CoreBridgeJson.encodeToString(req).toByteArray(StandardCharsets.UTF_8)
        val rawResp = nativeDispatchOverrideForTests?.invoke(bytes) ?: nativeDispatch(bytes)
        if (rawResp == null || rawResp.isEmpty()) {
            return ActionResponseDto(ok = false, id = id, code = "EMPTY_RESPONSE", message = "Empty response")
        }
        return runCatching {
            CoreBridgeJson.decodeFromString<ActionResponseDto>(rawResp.toString(StandardCharsets.UTF_8))
        }.getOrElse { err ->
            ActionResponseDto(ok = false, id = id, code = "DECODE_ERROR", message = err.message)
        }
    }

    fun snapshot(
        scopes: List<String>,
        roomId: String? = null,
        runId: String? = null,
        sinceRev: Long = 0L,
    ): SnapshotResponseDto {
        if (currentState?.invoke()?.let { it.restricted || it.busy || it.core.biometricLocked } == true &&
            (scopes.isEmpty() || scopes.any { it != "core" && it != "settings" } || roomId != null || runId != null)) {
            return SnapshotResponseDto(ok = false, code = "STALE_SCOPE")
        }
        if (!isNativeAvailable || !started) {
            return SnapshotResponseDto(
                ok = false,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        val content = roomId != null || runId != null || scopes.hasWorkspaceContent()
        // Discovery of the first owner and transitions never needs content.
        if (!content) return readSnapshot(SnapshotRequestDto(scopes = scopes, sinceRev = sinceRev))
        val origin = queuedVisit.get() ?: visit() ?: return staleSnapshot()
        // The bundled demo is populated before nativeCoreActive is published.
        val initialDemo = origin.owner.demoMode && !origin.owner.nativeCoreActive && origin == visit()
        if (!initialDemo && !current(origin, "snapshot")) return staleSnapshot()
        val request = origin.snapshot(scopes, roomId, runId, sinceRev)
        if (initialDemo) return readSnapshot(request)
        return dispatchSnapshotContent(origin, request, ::current, ::readSnapshot)
    }

    private fun readSnapshot(req: SnapshotRequestDto): SnapshotResponseDto {
        val bytes = CoreBridgeJson.encodeToString(req).toByteArray(StandardCharsets.UTF_8)
        val rawResp = nativeSnapshot(bytes)
        if (rawResp == null || rawResp.isEmpty()) {
            return SnapshotResponseDto(ok = false, code = "EMPTY_RESPONSE", message = "Empty snapshot")
        }
        return runCatching {
            CoreBridgeJson.decodeFromString<SnapshotResponseDto>(rawResp.toString(StandardCharsets.UTF_8))
        }.getOrElse { err ->
            SnapshotResponseDto(ok = false, code = "DECODE_ERROR", message = err.message)
        }
    }

    fun stop(): Int {
        if (!isNativeAvailable || !started) return 0
        started = false
        currentState = null
        return nativeStop()
    }

    private external fun nativeStart(cfgJson: ByteArray, hostBridge: HostBridge): ByteArray?
    private external fun nativeDispatch(actionJson: ByteArray): ByteArray?
    private external fun nativeSnapshot(scopeJson: ByteArray): ByteArray?
    private external fun nativeStop(): Int
}

// Every controller, including background refreshes outside the main view
// model, passes this boundary. Only lifecycle, teardown and the actual
// authentication request may run before the owner has been established.
internal fun LingerUiState.allowsNativeAction(type: String): Boolean = when (type) {
    "host.disconnect", "voice.endSession", "lifecycle.setSuspended", "lifecycle.setBiometricLocked",
    "lifecycle.setNotificationPrivacyEpoch", "lifecycle.setOnline", "discovery.stop" -> true
    "prefs.setBiometric" -> !restricted
    "pair.withPin", "pair.withUri", "pair.withRelayUri", "auth.loginDirect", "host.connect", "demo.enable",
    "discovery.start" ->
        !restricted && !core.biometricLocked && !core.suspended
    else -> !restricted && !busy && !core.biometricLocked
}
