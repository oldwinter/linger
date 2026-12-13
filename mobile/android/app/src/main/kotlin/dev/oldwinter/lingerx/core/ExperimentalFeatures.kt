package dev.oldwinter.lingerx.core

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

/**
 * Canonical cross-platform experimental feature IDs applicable to Android.
 * Wire IDs intentionally match `apps/web/src/features/labs/experimental-features.ts`.
 */
enum class ExperimentalFeatureId(
    val wireId: String,
    val isDiagnostic: Boolean,
    val allowInSimpleMode: Boolean = false,
) {
    TEAR_OFF_PINNED_CARDS("tear-off-pinned-cards", isDiagnostic = false),
    LOCAL_JURY("local-jury", isDiagnostic = false),
    VOICE_COMPANION_BOT_FM("voice-companion-bot-fm", isDiagnostic = false),
    INSTANT_REPLAY("instant-replay", isDiagnostic = true);

    companion object {
        private val byWireId = entries.associateBy { it.wireId }

        fun fromWireId(wireId: String): ExperimentalFeatureId? = byWireId[wireId]
    }
}

@Serializable
internal data class ExperimentalFeaturesPayload(
    val version: Int = 1,
    val enabled: Map<String, Boolean> = emptyMap(),
)

/**
 * Account-scoped Compose session holding the raw opt-in map for one account.
 * Unknown future wire IDs are preserved across writes so downgrades or mixed
 * versions never lose persisted flags.
 */
class ExperimentalFeaturesSession(
    val ownerKey: String,
    initialPayload: Map<String, Boolean>,
    private val save: (Map<String, Boolean>) -> Unit,
) {
    private var rawFlags: Map<String, Boolean> = initialPayload.filterValues { it }

    var enabledFeatures by mutableStateOf(extractKnown(rawFlags))
        private set

    val enabledCount: Int
        get() = enabledFeatures.size

    fun isRawEnabled(id: ExperimentalFeatureId): Boolean = id in enabledFeatures

    /**
     * Effective activation state enforcing strict orthogonal Simple Mode isolation:
     * when Simple Mode is active, in-app experimental entries stay hidden unless
     * the feature explicitly sets `allowInSimpleMode = true`.
     */
    fun isEffectiveEnabled(id: ExperimentalFeatureId, simple: Boolean): Boolean {
        if (id !in enabledFeatures) return false
        if (simple && !id.allowInSimpleMode) return false
        return true
    }

    fun setEnabled(id: ExperimentalFeatureId, enabled: Boolean) {
        val currentlyEnabled = id in enabledFeatures
        if (currentlyEnabled == enabled) return
        val next = rawFlags.toMutableMap()
        if (enabled) {
            next[id.wireId] = true
        } else {
            next.remove(id.wireId)
        }
        commit(next)
    }

    /** Turns off all known Android experimental features and returns what was active. */
    fun disableAll(): Set<ExperimentalFeatureId> {
        val previous = enabledFeatures
        if (previous.isEmpty()) return emptySet()
        val next = rawFlags.toMutableMap()
        for (id in ExperimentalFeatureId.entries) {
            next.remove(id.wireId)
        }
        commit(next)
        return previous
    }

    /** Restores a set of previously disabled features (Undo). */
    fun restore(ids: Set<ExperimentalFeatureId>) {
        if (ids.isEmpty()) return
        val next = rawFlags.toMutableMap()
        for (id in ids) {
            next[id.wireId] = true
        }
        commit(next)
    }

    private fun commit(next: Map<String, Boolean>) {
        rawFlags = next.filterValues { it }
        enabledFeatures = extractKnown(rawFlags)
        save(rawFlags)
    }

    companion object {
        private fun extractKnown(raw: Map<String, Boolean>): Set<ExperimentalFeatureId> =
            raw.entries.mapNotNull { (wireId, on) ->
                if (on) ExperimentalFeatureId.fromWireId(wireId) else null
            }.toSet()
    }
}

/**
 * Device-private, account-scoped store backed by `SharedPreferences("experimental_features_v1")`.
 * Mirrors [InterfaceModeStore] account hashing (`SHA-256`) so different accounts on
 * the same phone remain isolated and all features default to OFF.
 */
class ExperimentalFeaturesStore internal constructor(
    private val readRaw: (String) -> String?,
    private val writeRaw: (String, String?) -> Unit,
) {
    constructor(context: Context) : this(
        readRaw = { key ->
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(key, null)
        },
        writeRaw = { key, value ->
            val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            if (value == null) editor.remove(key) else editor.putString(key, value)
            editor.apply()
        },
    )

    @Volatile
    var current: ExperimentalFeaturesSession? = null
        private set

    fun bind(core: CoreScopeDto): ExperimentalFeaturesSession {
        val owner = core.modeAccount() ?: localKey("host", core.activeHost?.id.orEmpty())
        current?.takeIf { it.ownerKey == owner }?.let { return it }
        val storageKey = "flags.$owner"
        val initial = parsePayload(readRaw(storageKey))
        return ExperimentalFeaturesSession(owner, initial) { updated ->
            if (updated.isEmpty()) {
                writeRaw(storageKey, null)
            } else {
                writeRaw(
                    storageKey,
                    CoreBridgeJson.encodeToString(ExperimentalFeaturesPayload(version = 1, enabled = updated)),
                )
            }
        }.also { current = it }
    }

    companion object {
        const val PREFS_NAME = "experimental_features_v1"

        internal fun parsePayload(raw: String?): Map<String, Boolean> {
            if (raw.isNullOrBlank()) return emptyMap()
            return runCatching {
                CoreBridgeJson.decodeFromString<ExperimentalFeaturesPayload>(raw)
                    .enabled
                    .filterValues { it }
            }.getOrDefault(emptyMap())
        }
    }
}
