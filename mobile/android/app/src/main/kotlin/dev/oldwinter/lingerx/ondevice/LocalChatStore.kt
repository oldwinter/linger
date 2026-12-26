package dev.oldwinter.lingerx.ondevice

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

/**
 * Isolated local persistence for on-device chat sessions, imported `.litertlm`
 * metadata, and on-device runtime preferences.
 *
 * All files live strictly under `filesDir/ondevice-llm/` and session IDs use the
 * `local_chat_` prefix so they can never collide with or pollute desktop Room sync.
 */
class LocalChatStore(
    private val rootDir: File,
    private val importedModelsRootDir: File = File(rootDir, "models/imported"),
) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        prettyPrint = false
    }
    private val sessionsFile = File(rootDir, "sessions.json")
    private val configFile = File(rootDir, "config.json")
    private val importedModelsFile = File(rootDir, "imported_models.json")
    private val secretsFile = File(rootDir, "loopback_tokens.json")
    private val lock = Any()

    init {
        rootDir.mkdirs()
    }

    fun loadConfig(defaultHardware: DeviceHardwareProfile): OnDeviceSettingsConfig = synchronized(lock) {
        val loaded = readJson<OnDeviceSettingsConfig>(configFile)
        if (loaded != null) {
            val migratedEffort = loaded.thinkingEffort ?: ThinkingEffort.fromLegacyBoolean(loaded.enableThinking)
            val safeVisionEdge = when {
                loaded.visionResolution <= 256 -> 256
                loaded.visionResolution <= 512 -> 512
                else -> 1024
            }
            return loaded.copy(
                maxContextTokens = loaded.maxContextTokens.coerceIn(512, 65536),
                shareServerPort = loaded.shareServerPort.coerceIn(1024, 65535),
                thinkingEffort = migratedEffort,
                enableThinking = migratedEffort != ThinkingEffort.NONE,
                visionResolution = safeVisionEdge,
            )
        }
        val recommendedModel = if (defaultHardware.isHighMemoryTier) {
            "qwen3-4b-instruct-2507"
        } else {
            "qwen3-1.7b"
        }
        OnDeviceSettingsConfig(
            selectedModelId = recommendedModel,
            maxContextTokens = defaultHardware.recommendedMaxContext,
        )
    }

    fun saveConfig(config: OnDeviceSettingsConfig) = synchronized(lock) {
        writeAtomic(configFile, json.encodeToString(config))
    }

    fun loadSessions(): List<LocalChatSession> = synchronized(lock) {
        val raw = readJson<List<LocalChatSession>>(sessionsFile).orEmpty()
        raw.filter { it.id.startsWith(LOCAL_SESSION_PREFIX) }
            .sortedByDescending { it.updatedAtMs }
    }

    fun saveSessions(sessions: List<LocalChatSession>) = synchronized(lock) {
        val safe = sessions
            .filter { it.id.startsWith(LOCAL_SESSION_PREFIX) }
            .take(MAX_STORED_SESSIONS)
        writeAtomic(sessionsFile, json.encodeToString(safe))
    }

    fun createNewSession(
        title: String,
        source: LocalExecutionSource,
    ): LocalChatSession {
        val now = System.currentTimeMillis()
        val suffix = UUID.randomUUID().toString().replace("-", "").take(12)
        return LocalChatSession(
            id = "$LOCAL_SESSION_PREFIX$suffix",
            title = title,
            createdAtMs = now,
            updatedAtMs = now,
            preferredSource = source,
            messages = emptyList(),
        )
    }

    fun loadImportedModels(): List<OnDeviceModelSpec> = synchronized(lock) {
        readJson<List<OnDeviceModelSpec>>(importedModelsFile)
            .orEmpty()
            .filter { spec -> isValidImportedTarget(spec) }
    }

    private fun isValidImportedTarget(spec: OnDeviceModelSpec): Boolean {
        val rawPath = spec.localPathOverride?.trim()
        if (rawPath.isNullOrEmpty()) return false
        val target = File(rawPath)
        if (target.isFile) {
            return target.length() > 0L
        }
        if (!target.isDirectory) return false

        val canonicalRoot = runCatching { importedModelsRootDir.canonicalFile.toPath() }.getOrNull() ?: return false
        val canonicalDir = runCatching { target.canonicalFile.toPath() }.getOrNull() ?: return false
        if (!canonicalDir.startsWith(canonicalRoot) || canonicalDir == canonicalRoot) {
            return false
        }

        val requiredArtifacts = spec.resolvedArtifacts().filterNot { it.optional }
        if (requiredArtifacts.isEmpty()) return false
        var hasValidGgufWeights = false
        for (artifact in requiredArtifacts) {
            val fileName = artifact.fileName.trim()
            if (fileName.isEmpty() ||
                fileName.contains('/') ||
                fileName.contains('\\') ||
                fileName.contains("..") ||
                !fileName.endsWith(".gguf", ignoreCase = true)
            ) {
                return false
            }
            val artFile = File(canonicalDir.toFile(), fileName)
            val canonicalArt = runCatching { artFile.canonicalFile.toPath() }.getOrNull() ?: return false
            if (!canonicalArt.startsWith(canonicalDir) || canonicalArt == canonicalDir) {
                return false
            }
            if (!artFile.isFile || artFile.length() <= 0L) {
                return false
            }
            if (artifact.role == ModelArtifactRole.WEIGHTS) {
                hasValidGgufWeights = true
            }
        }
        return hasValidGgufWeights
    }

    fun saveImportedModels(models: List<OnDeviceModelSpec>) = synchronized(lock) {
        writeAtomic(importedModelsFile, json.encodeToString(models))
    }

    fun loadLoopbackTokens(): Map<String, String> = synchronized(lock) {
        readJson<Map<String, String>>(secretsFile).orEmpty()
    }

    fun getOrCreateShareServerToken(): String = synchronized(lock) {
        val map = loadLoopbackTokens().toMutableMap()
        val existing = map[KEY_SHARE_SERVER_TOKEN]?.trim()
        if (!existing.isNullOrEmpty()) return existing
        val fresh = generateRandomToken()
        map[KEY_SHARE_SERVER_TOKEN] = fresh
        writeAtomic(secretsFile, json.encodeToString(map))
        fresh
    }

    fun rotateShareServerToken(): String = synchronized(lock) {
        val map = loadLoopbackTokens().toMutableMap()
        val fresh = generateRandomToken()
        map[KEY_SHARE_SERVER_TOKEN] = fresh
        writeAtomic(secretsFile, json.encodeToString(map))
        fresh
    }

    fun getToken(key: String): String = synchronized(lock) {
        loadLoopbackTokens()[key].orEmpty()
    }

    fun setToken(key: String, value: String) = synchronized(lock) {
        val map = loadLoopbackTokens().toMutableMap()
        val trimmed = value.trim()
        if (trimmed.isEmpty()) {
            map.remove(key)
        } else {
            map[key] = trimmed
        }
        writeAtomic(secretsFile, json.encodeToString(map))
    }

    private inline fun <reified T> readJson(file: File): T? {
        if (!file.isFile) return null
        return runCatching {
            json.decodeFromString<T>(file.readText(Charsets.UTF_8))
        }.getOrNull()
    }

    private fun writeAtomic(target: File, content: String) {
        rootDir.mkdirs()
        val tmp = File(rootDir, "${target.name}.tmp")
        tmp.writeText(content, Charsets.UTF_8)
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
    }

    companion object {
        const val LOCAL_SESSION_PREFIX = "local_chat_"
        const val KEY_SHARE_SERVER_TOKEN = "share_server_token"
        const val KEY_LOCAL_SERVER_TOKEN = "local_server_token"
        const val KEY_PHONE_PI_TOKEN = "phone_pi_token"
        private const val MAX_STORED_SESSIONS = 40

        fun generateRandomToken(): String {
            val bytes = ByteArray(24)
            SecureRandom().nextBytes(bytes)
            return "lx_" + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }

        fun maskToken(token: String): String {
            val t = token.trim()
            if (t.length <= 8) return if (t.isEmpty()) "" else "••••"
            return "${t.take(5)}••••${t.takeLast(4)}"
        }
    }
}
