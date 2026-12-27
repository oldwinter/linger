package dev.oldwinter.lingerx.core

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.Base64
import dev.oldwinter.lingerx.BuildConfig
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets

/**
 * Thread-safe host callback bridge invoked from Go OS threads via lingercore_jni.c.
 * Method names and signatures must remain strictly synced with ProGuard rules and JNI:
 *   - onEvent([B)V
 *   - callHost([B)[B
 */
class HostBridge(
    context: Context,
    private val appVersion: String,
    private val versionCode: Long,
    private val onEventEnvelope: (EventEnvelopeDto) -> Unit,
    private val onOpenExternalUrl: (String) -> Boolean = { false },
    private val voiceNativeLibsBundled: Boolean = BuildConfig.VOICE_NATIVE_LIBS_BUNDLED,
) {
    private val appContext: Context = context.applicationContext
    private val secretStore = KeystoreSecretStore(appContext)
    private val prefs: SharedPreferences = appContext.getSharedPreferences(
        "linger_host_prefs_v1",
        Context.MODE_PRIVATE,
    )

    @Suppress("unused") // Invoked by lingercore_jni.c
    fun onEvent(eventJson: ByteArray) {
        if (eventJson.isEmpty()) return
        val raw = eventJson.toString(StandardCharsets.UTF_8)
        val envelope = runCatching {
            CoreBridgeJson.decodeFromString<EventEnvelopeDto>(raw)
        }.getOrNull() ?: return
        onEventEnvelope(envelope)
    }

    @Suppress("unused") // Invoked by lingercore_jni.c
    fun callHost(reqJson: ByteArray): ByteArray {
        val resp = runCatching {
            val req = CoreBridgeJson.decodeFromString<HostCallRequestDto>(
                reqJson.toString(StandardCharsets.UTF_8),
            )
            handleOp(req)
        }.getOrElse { err ->
            HostCallResponseDto(
                ok = false,
                code = "HOST_ERROR",
                message = err.message ?: "Host bridge invocation failed",
            )
        }
        return CoreBridgeJson.encodeToString(resp).toByteArray(StandardCharsets.UTF_8)
    }

    private fun handleOp(req: HostCallRequestDto): HostCallResponseDto {
        val key = (req.args["key"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        return when (req.op) {
            "secrets.get" -> {
                if (key.isBlank()) {
                    return HostCallResponseDto(ok = false, code = "INVALID_ARGS", message = "key required")
                }
                val value = secretStore.get(key)
                    ?: return HostCallResponseDto(ok = false, code = "NotFound", message = "secret not found")
                val b64 = Base64.encodeToString(value, Base64.NO_WRAP)
                HostCallResponseDto(
                    ok = true,
                    data = buildJsonObject { put("value_base64", b64) },
                )
            }

            "secrets.set" -> {
                val b64 = (req.args["value_base64"] as? JsonPrimitive)?.contentOrNull
                if (key.isBlank() || b64 == null) {
                    return HostCallResponseDto(ok = false, code = "INVALID_ARGS", message = "key and value_base64 required")
                }
                val decoded = Base64.decode(b64, Base64.DEFAULT)
                secretStore.set(key, decoded)
                HostCallResponseDto(ok = true)
            }

            "secrets.delete" -> {
                if (key.isBlank()) {
                    return HostCallResponseDto(ok = false, code = "INVALID_ARGS", message = "key required")
                }
                secretStore.delete(key)
                HostCallResponseDto(ok = true)
            }

            "prefs.get" -> {
                val raw = prefs.getString(key, null)
                if (raw == null) {
                    HostCallResponseDto(
                        ok = true,
                        data = buildJsonObject { put("found", false) },
                    )
                } else {
                    val parsed = CoreBridgeJson.parseToJsonElement(raw)
                    HostCallResponseDto(
                        ok = true,
                        data = buildJsonObject {
                            put("found", true)
                            put("value", parsed)
                        },
                    )
                }
            }

            "prefs.set" -> {
                val value = req.args["value"]
                    ?: return HostCallResponseDto(ok = false, code = "INVALID_ARGS", message = "value required")
                prefs.edit().putString(key, value.toString()).apply()
                HostCallResponseDto(ok = true)
            }

            "prefs.delete" -> {
                prefs.edit().remove(key).apply()
                HostCallResponseDto(ok = true)
            }

            "updater.appInfo" -> {
                val abis = Build.SUPPORTED_ABIS.toList()
                val canInstall = appContext.packageManager.canRequestPackageInstalls()
                HostCallResponseDto(
                    ok = true,
                    data = buildUpdaterAppInfoData(
                        appVersion = appVersion,
                        versionCode = versionCode,
                        supportedAbis = abis,
                        canInstallPackages = canInstall,
                        cacheDir = appContext.cacheDir.absolutePath,
                        voiceNativeLibsBundled = voiceNativeLibsBundled,
                    ),
                )
            }

            "updater.canInstall" -> {
                val canInstall = appContext.packageManager.canRequestPackageInstalls()
                HostCallResponseDto(
                    ok = true,
                    data = buildJsonObject { put("can_install_packages", canInstall) },
                )
            }

            "updater.openUnknownSources" -> {
                val granted = ApkInstaller.openUnknownSourcesSettings(appContext)
                HostCallResponseDto(
                    ok = true,
                    data = buildJsonObject { put("can_install_packages", granted) },
                )
            }

            "updater.installApk" -> {
                val path = (req.args["path"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                try {
                    ApkInstaller.install(appContext, path)
                    HostCallResponseDto(ok = true, data = buildJsonObject { put("launched", true) })
                } catch (failure: ApkInstaller.InstallFailure) {
                    HostCallResponseDto(ok = false, code = failure.code, message = failure.message)
                }
            }

            "shell.openUrl" -> {
                val url = (req.args["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val opened = url.startsWith("https://") && onOpenExternalUrl(url)
                if (opened) {
                    HostCallResponseDto(ok = true)
                } else {
                    HostCallResponseDto(ok = false, code = "Unsupported", message = "URL launch declined")
                }
            }

            "push.configure" -> {
                val projectId = (req.args["project_id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val appId = (req.args["app_id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val apiKey = (req.args["api_key"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val senderId = (req.args["sender_id"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                PushBridgeHost.ensureChannels(appContext)
                PushBridgeHost.currentProvider().configure(projectId, appId, apiKey, senderId).fold(
                    onSuccess = { HostCallResponseDto(ok = true) },
                    onFailure = { err ->
                        val code = if (err is UnsupportedOperationException) "Unsupported" else "PUSH_ERROR"
                        HostCallResponseDto(ok = false, code = code, message = err.message ?: "Push configure failed")
                    },
                )
            }

            "push.register" -> {
                PushBridgeHost.ensureChannels(appContext)
                PushBridgeHost.currentProvider().registerToken().fold(
                    onSuccess = { token ->
                        HostCallResponseDto(
                            ok = true,
                            data = buildJsonObject { put("token", token) },
                        )
                    },
                    onFailure = { err ->
                        val code = if (err is UnsupportedOperationException) "Unsupported" else "PUSH_ERROR"
                        HostCallResponseDto(ok = false, code = code, message = err.message ?: "Push register unavailable")
                    },
                )
            }

            "notify.androidProgress" -> {
                // P1-2: Never re-stamp on receiver side — validate Go's source-captured session stamp verbatim.
                val handled = PushBridgeHost.handleAndroidProgressOp(appContext, req.args)
                HostCallResponseDto(
                    ok = handled,
                    code = if (handled) null else "NOTIFICATION_UNAVAILABLE",
                    message = if (handled) null else "Android notification permission disabled or invalid payload",
                )
            }

            else -> HostCallResponseDto(
                ok = false,
                code = "Unsupported",
                message = "Host op not wired yet: ${req.op}",
            )
        }
    }

    companion object {
        const val BUILD_PROFILE_SLIM: String = "slim"
        const val BUILD_PROFILE_OFFLINE_FULL: String = "offline-full"

        /**
         * Pure payload builder for `updater.appInfo`, propagating the local
         * `VOICE_NATIVE_LIBS_BUNDLED` flavor flag so Go corebridge stays on the
         * `offline-full` APK track instead of silently downgrading to slim.
         */
        fun buildUpdaterAppInfoData(
            appVersion: String,
            versionCode: Long,
            supportedAbis: List<String>,
            canInstallPackages: Boolean,
            cacheDir: String,
            voiceNativeLibsBundled: Boolean,
        ): JsonObject = buildJsonObject {
            put("version_name", appVersion)
            put("version_code", versionCode)
            put("primary_abi", supportedAbis.firstOrNull() ?: "arm64-v8a")
            put("supported_abis", buildJsonArray { supportedAbis.forEach { add(JsonPrimitive(it)) } })
            put("can_install_packages", canInstallPackages)
            put("can_self_install", true)
            put("cache_dir", cacheDir)
            put("voice_native_libs_bundled", voiceNativeLibsBundled)
            put(
                "build_profile",
                if (voiceNativeLibsBundled) BUILD_PROFILE_OFFLINE_FULL else BUILD_PROFILE_SLIM,
            )
        }
    }
}
