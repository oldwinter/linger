package dev.oldwinter.lingerx.core

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R

/** Outcome of [AppShortcutsManager.syncWithStatus], distinguishing unchanged no-ops from retryable failures (#13). */
enum class ShortcutSyncResult {
    NO_OP_UNCHANGED,
    SUCCEEDED,
    FAILED_RETRYABLE,
}

/** Platform shortcut operations seam allowing deterministic JVM unit tests without Robolectric. */
internal interface AppShortcutsOperations {
    fun maxShortcutCountPerActivity(): Int

    /**
     * Returns managed pinned room shortcut IDs, or `null` if querying `ShortcutManager` threw
     * (never conflating a query failure with an empty pinned set, P2-J).
     */
    fun getPinnedRoomShortcutIds(): List<String>?

    fun setDynamicShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean
    fun removeAllDynamicShortcuts(): Boolean
    fun redactPinnedShortcuts(ids: List<String>, genericLabel: String): Boolean
    fun disableShortcuts(ids: List<String>, disabledMessage: String): Boolean
    fun enableShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean
}

private class AndroidShortcutManagerOps(
    appContext: Context,
) : AppShortcutsOperations {
    private val context: Context = appContext.applicationContext

    override fun maxShortcutCountPerActivity(): Int = runCatching {
        ShortcutManagerCompat.getMaxShortcutCountPerActivity(context)
    }.getOrDefault(AppShortcutsPolicy.STATIC_SHORTCUT_COUNT + AppShortcutsPolicy.MAX_DYNAMIC_ROOM_SHORTCUTS)

    override fun getPinnedRoomShortcutIds(): List<String>? = runCatching {
        ShortcutManagerCompat.getShortcuts(context, ShortcutManagerCompat.FLAG_MATCH_PINNED)
            .mapNotNull { it.id.takeIf(AppShortcutsPolicy::isManagedRoomShortcutId) }
    }.getOrNull()

    override fun setDynamicShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean = runCatching {
        val shortcuts = specs.map(::buildRoomShortcutInfo)
        ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts)
    }.getOrDefault(false)

    override fun removeAllDynamicShortcuts(): Boolean = runCatching {
        ShortcutManagerCompat.removeAllDynamicShortcuts(context)
        true
    }.getOrDefault(false)

    override fun redactPinnedShortcuts(ids: List<String>, genericLabel: String): Boolean {
        if (ids.isEmpty()) return true
        return runCatching {
            val icon = runCatching {
                IconCompat.createWithResource(context, R.drawable.ic_town_rooms)
            }.getOrNull()
            val safeLabel = AppShortcutsPolicy.sanitizeShortcutLabel(
                raw = genericLabel,
                maxChars = AppShortcutsPolicy.MAX_SHORT_LABEL_CHARS,
                fallback = "LingerX Room",
            )
            val redacted = ids.distinct().map { id ->
                val intent = Intent(context, MainActivity::class.java).apply {
                    action = Intent.ACTION_MAIN
                    setPackage(context.packageName)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                ShortcutInfoCompat.Builder(context, id)
                    .setShortLabel(safeLabel)
                    .setLongLabel(safeLabel)
                    .apply { if (icon != null) setIcon(icon) }
                    .setIntent(intent)
                    .build()
            }
            ShortcutManagerCompat.updateShortcuts(context, redacted)
        }.getOrDefault(false)
    }

    override fun disableShortcuts(ids: List<String>, disabledMessage: String): Boolean {
        if (ids.isEmpty()) return true
        return runCatching {
            ShortcutManagerCompat.disableShortcuts(context, ids.distinct(), disabledMessage)
            true
        }.getOrDefault(false)
    }

    override fun enableShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean {
        if (specs.isEmpty()) return true
        return runCatching {
            val shortcuts = specs.map(::buildRoomShortcutInfo)
            ShortcutManagerCompat.enableShortcuts(context, shortcuts)
            ShortcutManagerCompat.updateShortcuts(context, shortcuts)
        }.getOrDefault(false)
    }

    private fun buildRoomShortcutInfo(spec: DynamicRoomShortcutSpec): ShortcutInfoCompat {
        val icon = runCatching {
            IconCompat.createWithResource(context, R.drawable.ic_town_rooms)
        }.getOrNull()
        val intent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            setPackage(context.packageName)
            data = Uri.parse("lingerx://room/${spec.roomId}")
            putExtra(
                AppShortcutsPolicy.EXTRA_SHORTCUT_ACTION,
                "${AppShortcutsPolicy.ACTION_ROOM_PREFIX}${spec.roomId}",
            )
            putExtra(NotificationActionPolicy.EXTRA_HOST_ID, spec.hostKey)
            putExtra(NotificationActionPolicy.EXTRA_WORKSPACE_KEY, spec.workspaceKey)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return ShortcutInfoCompat.Builder(context, spec.shortcutId)
            .setShortLabel(spec.shortLabel)
            .setLongLabel(spec.longLabel)
            .setRank(spec.rank)
            .apply { if (icon != null) setIcon(icon) }
            .setIntent(intent)
            .build()
    }
}

/**
 * Deduplicating publisher for Android dynamic and pinned launcher room shortcuts using
 * `ShortcutManagerCompat` (zero extra dependencies).
 *
 * Security & reliability invariants (P2-4, P2-5, P2-J, P3-1):
 * - Querying pinned shortcuts returns `null` on IPC failure and NEVER caches clean, ensuring retry;
 * - On workspace switch, old-scope redaction & disable ALWAYS run FIRST independently before
 *   publishing new-scope shortcuts so a failed new publish never leaves old pins exposed;
 * - Within the same live workspace, ALL authorized pinned rooms (even those ranked below the
 *   2-slot dynamic cap) remain enabled; only unauthorized/deleted/other-workspace pins are disabled;
 * - Caps dynamic room count to `(maxShortcutCountPerActivity - STATIC_SHORTCUT_COUNT)`.
 */
class AppShortcutsManager internal constructor(
    private val ops: AppShortcutsOperations,
    private val genericRedactedLabelProvider: () -> String,
    private val disabledMessageProvider: () -> String,
) {
    constructor(appContext: Context) : this(
        ops = AndroidShortcutManagerOps(appContext),
        genericRedactedLabelProvider = {
            safeString(appContext, R.string.shortcut_room_redacted_label, "LingerX Room")
        },
        disabledMessageProvider = {
            safeString(appContext, R.string.shortcut_room_disabled_message, "Unlock LingerX to open this room")
        },
    )

    private val lock = Any()
    private var lastPublished: List<DynamicRoomShortcutSpec>? = null
    private var lastAuthorizedIds: Set<String>? = null
    private val knownShortcutIds = LinkedHashSet<String>()

    /** Returns the dynamic room shortcut budget for the active launcher (respecting 4-slot cap). */
    fun dynamicShortcutCap(): Int =
        AppShortcutsPolicy.resolveDynamicShortcutCap(ops.maxShortcutCountPerActivity())

    /**
     * Publishes [specs] if changed from the last published set or authorized pinned scope.
     * Returns `true` only when a shortcut IPC update succeeded (false for unchanged no-op OR failure).
     */
    fun sync(
        specs: List<DynamicRoomShortcutSpec>,
        authorizedRoomSpecs: Map<String, DynamicRoomShortcutSpec> = specs.associateBy { it.shortcutId },
    ): Boolean = syncWithStatus(specs, authorizedRoomSpecs) == ShortcutSyncResult.SUCCEEDED

    /**
     * Publishes [specs] returning an explicit [ShortcutSyncResult] so callers can schedule bounded
     * retries on [ShortcutSyncResult.FAILED_RETRYABLE] even when input state stays unchanged (#13):
     * - If pinned query fails (`null`): STILL cleans up `knownShortcutIds` not in `authorizedIds`
     *   and aborts new publish (`FAILED_RETRYABLE`);
     * - If old-scope teardown (redact/disable) fails: ABORTS publishing Workspace B shortcuts so
     *   Workspace B never publishes alongside exposed Workspace A pins (`FAILED_RETRYABLE`).
     */
    fun syncWithStatus(
        specs: List<DynamicRoomShortcutSpec>,
        authorizedRoomSpecs: Map<String, DynamicRoomShortcutSpec> = specs.associateBy { it.shortcutId },
    ): ShortcutSyncResult {
        synchronized(lock) {
            val effectiveAuthorized = if (authorizedRoomSpecs.isEmpty() && specs.isNotEmpty()) {
                specs.associateBy { it.shortcutId }
            } else {
                authorizedRoomSpecs
            }
            if (!AppShortcutsPolicy.shouldPublishUpdate(lastPublished, specs) &&
                lastAuthorizedIds == effectiveAuthorized.keys
            ) {
                return ShortcutSyncResult.NO_OP_UNCHANGED
            }
            if (specs.isEmpty() && effectiveAuthorized.isEmpty()) {
                return if (clearLocked()) ShortcutSyncResult.SUCCEEDED else ShortcutSyncResult.FAILED_RETRYABLE
            }

            val authorizedIds = effectiveAuthorized.keys
            // #13: Query pinned shortcuts; if query fails (null), STILL lock down known stale IDs
            // independently and abort publishing new workspace shortcuts until query recovers!
            val pinnedIds = ops.getPinnedRoomShortcutIds()
            if (pinnedIds == null) {
                val knownStaleIds = knownShortcutIds.filterNot { it in authorizedIds }.distinct()
                if (knownStaleIds.isNotEmpty()) {
                    val redacted = ops.redactPinnedShortcuts(knownStaleIds, genericRedactedLabelProvider())
                    val disabled = ops.disableShortcuts(knownStaleIds, disabledMessageProvider())
                    if (redacted && disabled) {
                        knownShortcutIds.removeAll(knownStaleIds.toSet())
                    }
                }
                lastPublished = null
                lastAuthorizedIds = null
                return ShortcutSyncResult.FAILED_RETRYABLE
            }

            val unauthorizedOrStaleIds = (knownShortcutIds + pinnedIds)
                .filterNot { it in authorizedIds }
                .distinct()

            // #13: Old-scope teardown MUST succeed BEFORE publishing new workspace B shortcuts!
            if (unauthorizedOrStaleIds.isNotEmpty()) {
                val redacted = ops.redactPinnedShortcuts(unauthorizedOrStaleIds, genericRedactedLabelProvider())
                val disabled = ops.disableShortcuts(unauthorizedOrStaleIds, disabledMessageProvider())
                if (!redacted || !disabled) {
                    lastPublished = null
                    lastAuthorizedIds = null
                    return ShortcutSyncResult.FAILED_RETRYABLE
                }
                knownShortcutIds.removeAll(unauthorizedOrStaleIds.toSet())
            }

            val published = if (specs.isNotEmpty()) {
                ops.setDynamicShortcuts(specs)
            } else {
                ops.removeAllDynamicShortcuts()
            }
            if (!published) {
                lastPublished = null
                lastAuthorizedIds = null
                return ShortcutSyncResult.FAILED_RETRYABLE
            }

            // P2-J: Keep ALL accessible pinned shortcuts in the current live workspace enabled.
            val accessiblePinnedSpecs = pinnedIds
                .distinct()
                .mapNotNull { id -> effectiveAuthorized[id] }
            val enabledOk = if (accessiblePinnedSpecs.isNotEmpty()) {
                ops.enableShortcuts(accessiblePinnedSpecs)
            } else {
                true
            }

            knownShortcutIds.addAll(specs.map { it.shortcutId })
            knownShortcutIds.addAll(accessiblePinnedSpecs.map { it.shortcutId })

            if (enabledOk) {
                lastPublished = specs
                lastAuthorizedIds = authorizedIds.toSet()
                return ShortcutSyncResult.SUCCEEDED
            }
            lastPublished = null
            lastAuthorizedIds = null
            return ShortcutSyncResult.FAILED_RETRYABLE
        }
    }

    /**
     * Immediately removes all dynamic room shortcuts AND redacts/disables any pinned launcher copies.
     * Returns `true` only when every cleanup step (including pinned query) succeeded; on any
     * failure leaves cache invalidated so the next state tick retries clearing.
     */
    fun clear(): Boolean = synchronized(lock) {
        val pinnedIds = ops.getPinnedRoomShortcutIds()
        if (pinnedIds == null) {
            clearLocked(pinnedIdsOverride = null)
            return@synchronized false
        }
        if (lastPublished?.isEmpty() == true &&
            lastAuthorizedIds?.isEmpty() == true &&
            pinnedIds.isEmpty() &&
            knownShortcutIds.isEmpty()
        ) {
            return@synchronized true
        }
        clearLocked(pinnedIdsOverride = pinnedIds)
    }

    private fun clearLocked(pinnedIdsOverride: List<String>? = ops.getPinnedRoomShortcutIds()): Boolean {
        val dynamicRemoved = ops.removeAllDynamicShortcuts()
        val pinnedQuerySucceeded = pinnedIdsOverride != null
        val pinnedIds = pinnedIdsOverride.orEmpty()
        val idsToLockDown = (knownShortcutIds + pinnedIds).distinct()
        val pinnedRedacted = if (idsToLockDown.isNotEmpty()) {
            ops.redactPinnedShortcuts(idsToLockDown, genericRedactedLabelProvider())
        } else {
            true
        }
        val disabled = if (idsToLockDown.isNotEmpty()) {
            ops.disableShortcuts(idsToLockDown, disabledMessageProvider())
        } else {
            true
        }
        return if (dynamicRemoved && pinnedQuerySucceeded && pinnedRedacted && disabled) {
            knownShortcutIds.clear()
            lastPublished = emptyList()
            lastAuthorizedIds = emptySet()
            true
        } else {
            // Do NOT cache emptyList() on failure (including pinned query failure) so next tick retries.
            lastPublished = null
            lastAuthorizedIds = null
            false
        }
    }

    private companion object {
        fun safeString(context: Context, resId: Int, fallback: String): String = runCatching {
            context.applicationContext.getString(resId)
        }.getOrDefault(fallback)
    }
}
