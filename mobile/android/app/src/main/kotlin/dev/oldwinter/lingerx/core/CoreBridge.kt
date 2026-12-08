package dev.oldwinter.lingerx.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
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

    fun start(config: StartConfigDto, hostBridge: HostBridge): Result<Unit> {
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
        started = true
        return Result.success(Unit)
    }

    fun dispatch(type: String, payload: JsonElement? = null, id: String? = null): ActionResponseDto {
        if (!isNativeAvailable || !started) {
            return ActionResponseDto(
                ok = false,
                id = id,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        val req = ActionRequestDto(id = id, type = type, payload = payload)
        val bytes = CoreBridgeJson.encodeToString(req).toByteArray(StandardCharsets.UTF_8)
        val rawResp = nativeDispatch(bytes)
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
        if (!isNativeAvailable || !started) {
            return SnapshotResponseDto(
                ok = false,
                code = "NATIVE_UNAVAILABLE",
                message = "Native corebridge is not active",
            )
        }
        val req = SnapshotRequestDto(
            scopes = scopes,
            roomId = roomId,
            runId = runId,
            sinceRev = sinceRev,
        )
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
        return nativeStop()
    }

    private external fun nativeStart(cfgJson: ByteArray, hostBridge: HostBridge): ByteArray?
    private external fun nativeDispatch(actionJson: ByteArray): ByteArray?
    private external fun nativeSnapshot(scopeJson: ByteArray): ByteArray?
    private external fun nativeStop(): Int
}
