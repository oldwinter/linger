package dev.oldwinter.lingerx.core

import android.content.Intent
import java.security.MessageDigest

/**
 * Pure launch-intent replay guard preventing shortcuts, deep links, or notification drafts
 * from replaying on Activity recreation (`savedInstanceState != null`) or Recents relaunch
 * (`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`).
 */
object LaunchIntentGuard {
    fun shouldConsumeLaunchIntent(
        isRestoredInstance: Boolean,
        intentFlags: Int,
    ): Boolean {
        if (isRestoredInstance) return false
        if ((intentFlags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false
        return true
    }
}

/** Parsed allowlisted target from static/dynamic launcher shortcuts and Quick Settings tile. */
sealed interface ShortcutActionTarget {
    data object QuickTalk : ShortcutActionTarget
    data object Approvals : ShortcutActionTarget
    data object ResumeVoice : ShortcutActionTarget
    data class OpenRoom(
        val roomId: String,
        val hostKey: String? = null,
        val workspaceKey: String? = null,
    ) : ShortcutActionTarget
}

/** Pure dynamic shortcut specification published through [AppShortcutsManager]. */
data class DynamicRoomShortcutSpec(
    val shortcutId: String,
    val roomId: String,
    val hostKey: String,
    val workspaceKey: String,
    val shortLabel: String,
    val longLabel: String,
    val rank: Int,
)

/**
 * Pure policy for static and dynamic Android launcher shortcuts.
 *
 * Security & privacy invariants:
 * - Dynamic room shortcuts require live connected ownership (`hasLiveConnectedOwnership`),
 *   valid `(hostKey, workspaceKey)` binding, and unlocked/unrestricted state;
 * - When Biometric App Lock engages, the user disconnects/signs out, enters offline-cache-only
 *   mode, or switches workspaces, [selectDynamicRoomShortcuts] returns `emptyList()` so private
 *   room titles are immediately removed from dynamic slots and redacted/disabled on pinned copies;
 * - Respects launcher slot limits (`maxShortcutCountPerActivity - STATIC_SHORTCUT_COUNT`).
 */
object AppShortcutsPolicy {
    const val EXTRA_SHORTCUT_ACTION: String = "dev.oldwinter.lingerx.EXTRA_SHORTCUT_ACTION"

    const val ACTION_QUICK_TALK: String = "quick_talk"
    const val ACTION_APPROVALS: String = "approvals"
    const val ACTION_RESUME_VOICE: String = "resume_voice"
    const val ACTION_ROOM_PREFIX: String = "room:"

    const val STATIC_SHORTCUT_COUNT: Int = 2
    const val MAX_DYNAMIC_ROOM_SHORTCUTS: Int = 3
    const val MAX_SHORT_LABEL_CHARS: Int = 18
    const val MAX_LONG_LABEL_CHARS: Int = 36

    const val SHORTCUT_ID_PREFIX: String = "dyn_room_"

    /** Computes the dynamic room shortcut cap respecting launcher slot limits (e.g. 4 - 2 = 2). */
    fun resolveDynamicShortcutCap(maxShortcutCountPerActivity: Int): Int =
        (maxShortcutCountPerActivity - STATIC_SHORTCUT_COUNT).coerceIn(0, MAX_DYNAMIC_ROOM_SHORTCUTS)

    /** Builds a deterministic, workspace-scoped shortcut ID so pinned shortcuts never collide across workspaces. */
    fun buildScopedRoomShortcutId(hostKey: String, workspaceKey: String, roomId: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$hostKey|$workspaceKey".toByteArray(Charsets.UTF_8))
        val prefix = buildString(8) {
            for (i in 0 until 4) {
                append("%02x".format(digest[i]))
            }
        }
        return "${SHORTCUT_ID_PREFIX}${prefix}_$roomId"
    }

    fun isManagedRoomShortcutId(shortcutId: String?): Boolean =
        shortcutId != null && shortcutId.startsWith(SHORTCUT_ID_PREFIX)

    /** Strict allowlist parser for [EXTRA_SHORTCUT_ACTION] values carried on incoming intents. */
    fun parseShortcutAction(
        rawAction: String?,
        rawHostKey: String? = null,
        rawWorkspaceKey: String? = null,
    ): ShortcutActionTarget? {
        val clean = rawAction?.trim().orEmpty()
        if (clean.isEmpty()) return null
        return when {
            clean == ACTION_QUICK_TALK -> ShortcutActionTarget.QuickTalk
            clean == ACTION_APPROVALS -> ShortcutActionTarget.Approvals
            clean == ACTION_RESUME_VOICE -> ShortcutActionTarget.ResumeVoice
            clean.startsWith(ACTION_ROOM_PREFIX) -> {
                val roomId = clean.removePrefix(ACTION_ROOM_PREFIX).trim()
                if (NotificationActionPolicy.isValidEntityId(roomId)) {
                    val hostKey = rawHostKey?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
                    val workspaceKey = rawWorkspaceKey?.trim()?.takeIf(NotificationActionPolicy::isValidWorkspaceKey)
                    ShortcutActionTarget.OpenRoom(
                        roomId = roomId,
                        hostKey = hostKey,
                        workspaceKey = workspaceKey,
                    )
                } else {
                    null
                }
            }
            else -> null
        }
    }

    /**
     * Selects ALL authorized, eligible room shortcut specs for the active live connected workspace
     * (uncapped) so launcher pinned copies for lower-ranked rooms remain enabled within the same
     * live workspace (P2-J). Returns an empty map when locked, disconnected, offline-cache, or restricted.
     */
    fun selectAuthorizedRoomShortcutSpecs(
        rooms: List<RoomListItemDto>,
        biometricLocked: Boolean,
        restricted: Boolean,
        hasWorkspaceOwner: Boolean,
        biometricLockEnabled: Boolean = false,
        hasLiveConnectedOwnership: Boolean = hasWorkspaceOwner,
        hostKey: String = "",
        workspaceKey: String = "",
        fallbackRoomLabel: String = "Room",
    ): Map<String, DynamicRoomShortcutSpec> {
        val cleanHost = hostKey.trim().takeIf(NotificationActionPolicy::isValidEntityId)
        val cleanWorkspace = workspaceKey.trim().takeIf(NotificationActionPolicy::isValidWorkspaceKey)
        if (biometricLocked ||
            biometricLockEnabled ||
            restricted ||
            !hasWorkspaceOwner ||
            !hasLiveConnectedOwnership ||
            cleanHost == null ||
            cleanWorkspace == null ||
            rooms.isEmpty()
        ) {
            return emptyMap()
        }

        val eligible = rooms
            .asSequence()
            .filter { room ->
                NotificationActionPolicy.isValidEntityId(room.id) &&
                    !room.isArchived &&
                    !room.isLeft &&
                    room.kind != "thread"
            }
            .distinctBy { it.id }
            .sortedWith(
                compareByDescending<RoomListItemDto> { it.isPinned }
                    .thenByDescending { it.pinnedAt.orEmpty() }
                    .thenByDescending { it.unreadMessageCount > 0L }
                    .thenByDescending { it.updatedAt }
                    .thenByDescending { it.latestRoomSeq }
                    .thenBy { it.id },
            )
            .toList()

        val result = LinkedHashMap<String, DynamicRoomShortcutSpec>(eligible.size)
        eligible.forEachIndexed { idx, room ->
            val rawName = room.name.ifBlank { room.directPeer?.displayName.orEmpty() }
            val spec = DynamicRoomShortcutSpec(
                shortcutId = buildScopedRoomShortcutId(cleanHost, cleanWorkspace, room.id),
                roomId = room.id,
                hostKey = cleanHost,
                workspaceKey = cleanWorkspace,
                shortLabel = sanitizeShortcutLabel(rawName, MAX_SHORT_LABEL_CHARS, fallbackRoomLabel),
                longLabel = sanitizeShortcutLabel(rawName, MAX_LONG_LABEL_CHARS, fallbackRoomLabel),
                rank = idx,
            )
            result[spec.shortcutId] = spec
        }
        return result
    }

    /**
     * Selects up to [maxDynamicShortcuts] top pinned/active rooms for launcher shortcuts, or
     * returns an empty list whenever privacy, offline-cache, or ownership guards disallow publishing.
     */
    fun selectDynamicRoomShortcuts(
        rooms: List<RoomListItemDto>,
        biometricLocked: Boolean,
        restricted: Boolean,
        hasWorkspaceOwner: Boolean,
        biometricLockEnabled: Boolean = false,
        hasLiveConnectedOwnership: Boolean = hasWorkspaceOwner,
        hostKey: String = "",
        workspaceKey: String = "",
        maxDynamicShortcuts: Int = MAX_DYNAMIC_ROOM_SHORTCUTS,
        fallbackRoomLabel: String = "Room",
    ): List<DynamicRoomShortcutSpec> {
        val cap = maxDynamicShortcuts.coerceIn(0, MAX_DYNAMIC_ROOM_SHORTCUTS)
        if (cap == 0) return emptyList()
        return selectAuthorizedRoomShortcutSpecs(
            rooms = rooms,
            biometricLocked = biometricLocked,
            restricted = restricted,
            hasWorkspaceOwner = hasWorkspaceOwner,
            biometricLockEnabled = biometricLockEnabled,
            hasLiveConnectedOwnership = hasLiveConnectedOwnership,
            hostKey = hostKey,
            workspaceKey = workspaceKey,
            fallbackRoomLabel = fallbackRoomLabel,
        ).values.take(cap)
    }

    /** Sanitizes a room title to a single-line bounded string safe for Android launcher menus. */
    fun sanitizeShortcutLabel(
        raw: String?,
        maxChars: Int,
        fallback: String = "Room",
    ): String {
        val cap = maxChars.coerceAtLeast(1)
        val cleanFallback = cleanSingleLine(fallback).ifEmpty { "Room" }.take(cap)
        val cleaned = cleanSingleLine(raw.orEmpty())
        if (cleaned.isEmpty()) return cleanFallback
        if (cleaned.length <= cap) return cleaned
        if (cap == 1) return "\u2026"
        return cleaned.take(cap - 1).trimEnd() + "\u2026"
    }

    /** Returns `true` only when [next] differs from [previous] (suppresses redundant IPC). */
    fun shouldPublishUpdate(
        previous: List<DynamicRoomShortcutSpec>?,
        next: List<DynamicRoomShortcutSpec>,
    ): Boolean = previous != next

    private fun cleanSingleLine(raw: String): String {
        if (raw.isEmpty()) return ""
        val sb = StringBuilder(raw.length)
        var lastWasSpace = true
        for (ch in raw) {
            val code = ch.code
            val isUnsafe = code < 0x20 ||
                code in 0x7F..0x9F ||
                ch == '\u2028' ||
                ch == '\u2029' ||
                ch == '\uFEFF' ||
                ch == '\u200E' ||
                ch == '\u200F' ||
                ch == '\u061C' ||
                ch in '\u202A'..'\u202E' ||
                ch in '\u2066'..'\u2069'
            if (isUnsafe || ch.isWhitespace()) {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        return sb.toString().trim()
    }
}
