package dev.oldwinter.lingerx.core

import android.app.Notification
import androidx.core.app.NotificationCompat
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.Locale

/** Logical notification category used to resolve lock-screen visibility and redacted public copy. */
enum class NotificationPrivacyCategory {
    CHAT_MESSAGE,
    APPROVAL_REQUEST,
    ROOM_MENTION,
    VOICE_ALERT,
    HANDOFF_PROGRESS,
    VOICE_PACK_INSTALL,
}

/**
 * Localized, strictly generic titles and bodies for redacted lock-screen public notifications.
 * Intentionally carries zero sender, room, message preview, or approval payload fields.
 */
data class PublicNotificationTitles(
    val appTitle: String = "LingerX",
    val chatSingleTitle: String = "New message",
    val chatSingleBody: String = "Unlock to read",
    val chatPluralTitleFormat: String = "%1\$d new messages",
    val approvalSingleTitle: String = "Approval needed",
    val approvalBody: String = "Unlock to review",
    val approvalPluralTitleFormat: String = "%1\$d approvals needed",
    val mentionTitle: String = "New mention",
    val mentionBody: String = "Unlock to view",
    val voiceAlertTitle: String = "Voice update",
    val voiceAlertBody: String = "Unlock to view",
    val handoffProgressTitle: String = "LingerX",
    val handoffProgressBody: String = "Task in progress",
    val voicePackInstallTitle: String = "Voice pack ready",
    val voicePackInstallBody: String = "Tap to return to voice",
)

/** Content-free notification title and body rendered on the Android lock screen. */
data class SanitizedPublicNotificationContent(
    val title: String,
    val body: String,
)

/**
 * Pure lock-screen notification privacy policy.
 *
 * Guarantees that sensitive workspace notifications (`CHAT_MESSAGE`, `APPROVAL_REQUEST`,
 * `ROOM_MENTION`, `VOICE_ALERT`, `HANDOFF_PROGRESS`) default to [NotificationCompat.VISIBILITY_PRIVATE]
 * and pair with a strictly content-free public notification containing zero sender names,
 * room titles, message previews, or approval command payloads.
 */
object LockScreenNotificationPrivacyPolicy {

    private const val MAX_PUBLIC_TEXT_CHARS: Int = 96

    /** Returns whether [category] can carry private workspace, room, or approval content. */
    fun isSensitive(category: NotificationPrivacyCategory): Boolean = when (category) {
        NotificationPrivacyCategory.CHAT_MESSAGE,
        NotificationPrivacyCategory.APPROVAL_REQUEST,
        NotificationPrivacyCategory.ROOM_MENTION,
        NotificationPrivacyCategory.VOICE_ALERT,
        NotificationPrivacyCategory.HANDOFF_PROGRESS,
        -> true

        NotificationPrivacyCategory.VOICE_PACK_INSTALL -> false
    }

    /**
     * Resolves Android notification visibility for [category].
     *
     * Sensitive notifications always resolve to [NotificationCompat.VISIBILITY_PRIVATE] whenever
     * [lockScreenPrivateMode] is enabled (default `true`) or app-level [biometricLockEnabled] is
     * enabled. Non-sensitive install status notifications stay [NotificationCompat.VISIBILITY_PUBLIC].
     */
    fun resolveVisibility(
        category: NotificationPrivacyCategory,
        lockScreenPrivateMode: Boolean = true,
        biometricLockEnabled: Boolean = false,
    ): Int {
        if (!isSensitive(category)) {
            return NotificationCompat.VISIBILITY_PUBLIC
        }
        return if (lockScreenPrivateMode || biometricLockEnabled) {
            NotificationCompat.VISIBILITY_PRIVATE
        } else {
            NotificationCompat.VISIBILITY_PUBLIC
        }
    }

    /** Resolves default channel lock-screen visibility (`VISIBILITY_PRIVATE` for sensitive channels). */
    fun resolveChannelLockscreenVisibility(isSensitiveChannel: Boolean): Int =
        if (isSensitiveChannel) Notification.VISIBILITY_PRIVATE else Notification.VISIBILITY_PUBLIC

    /**
     * Infers a fail-closed [NotificationPrivacyCategory] from push payload JSON or deep-link URI
     * when no explicit category is provided.
     *
     * Non-sensitive categories such as [NotificationPrivacyCategory.VOICE_PACK_INSTALL] are never
     * inferred from untrusted remote push JSON or deep-link URIs; they may only be supplied via
     * [explicitCategory] by a trusted local caller with no remote push payload.
     */
    fun inferCategory(
        deepLinkUri: String? = null,
        pushPayloadJson: String? = null,
        explicitCategory: NotificationPrivacyCategory? = null,
    ): NotificationPrivacyCategory {
        if (explicitCategory != null && (isSensitive(explicitCategory) || pushPayloadJson.isNullOrBlank())) {
            return explicitCategory
        }

        val uriLower = deepLinkUri?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val afterScheme = when {
            uriLower.startsWith("lingerx://") -> uriLower.removePrefix("lingerx://")
            uriLower.startsWith("linger://") -> uriLower.removePrefix("linger://")
            else -> ""
        }
        val host = afterScheme.substringBefore('/').substringBefore('?').substringBefore('#')
        val deepLinkCategory: NotificationPrivacyCategory? = when (host) {
            "approval", "approvals" -> NotificationPrivacyCategory.APPROVAL_REQUEST
            "talk", "voice" -> NotificationPrivacyCategory.VOICE_ALERT
            "room", "rooms" -> NotificationPrivacyCategory.CHAT_MESSAGE
            else -> null
        }

        // Explicit approval deep links stay APPROVAL_REQUEST regardless of untrusted push JSON kind.
        if (deepLinkCategory == NotificationPrivacyCategory.APPROVAL_REQUEST) {
            return NotificationPrivacyCategory.APPROVAL_REQUEST
        }

        val kind = extractPushField(pushPayloadJson, "kind")?.lowercase(Locale.ROOT).orEmpty()
        val kindCategory: NotificationPrivacyCategory? = when (kind) {
            "decision", "approval", "approvals", "terminal_blocked" -> {
                NotificationPrivacyCategory.APPROVAL_REQUEST
            }
            "mention", "room_mention" -> {
                NotificationPrivacyCategory.ROOM_MENTION
            }
            "voice", "voice_alert", "call" -> {
                NotificationPrivacyCategory.VOICE_ALERT
            }
            "progress", "handoff_progress" -> {
                NotificationPrivacyCategory.HANDOFF_PROGRESS
            }
            "message", "chat", "reply" -> {
                NotificationPrivacyCategory.CHAT_MESSAGE
            }
            else -> null
        }

        val inferred = kindCategory ?: deepLinkCategory ?: NotificationPrivacyCategory.CHAT_MESSAGE
        return if (isSensitive(inferred)) inferred else NotificationPrivacyCategory.CHAT_MESSAGE
    }

    /**
     * Builds strictly content-free title and body text for `NotificationCompat.Builder.setPublicVersion`.
     * Never accepts or embeds sender names, room titles, message bodies, or approval payloads.
     */
    fun buildSanitizedPublicContent(
        category: NotificationPrivacyCategory,
        count: Int = 1,
        localizedTitles: PublicNotificationTitles = PublicNotificationTitles(),
    ): SanitizedPublicNotificationContent {
        val safeCount = count.coerceAtLeast(1)
        val rawPair = when (category) {
            NotificationPrivacyCategory.CHAT_MESSAGE -> {
                val title = if (safeCount > 1) {
                    formatCount(localizedTitles.chatPluralTitleFormat, safeCount, localizedTitles.chatSingleTitle)
                } else {
                    localizedTitles.chatSingleTitle
                }
                title to localizedTitles.chatSingleBody
            }

            NotificationPrivacyCategory.APPROVAL_REQUEST -> {
                val title = if (safeCount > 1) {
                    formatCount(localizedTitles.approvalPluralTitleFormat, safeCount, localizedTitles.approvalSingleTitle)
                } else {
                    localizedTitles.approvalSingleTitle
                }
                title to localizedTitles.approvalBody
            }

            NotificationPrivacyCategory.ROOM_MENTION -> {
                localizedTitles.mentionTitle to localizedTitles.mentionBody
            }

            NotificationPrivacyCategory.VOICE_ALERT -> {
                localizedTitles.voiceAlertTitle to localizedTitles.voiceAlertBody
            }

            NotificationPrivacyCategory.HANDOFF_PROGRESS -> {
                localizedTitles.handoffProgressTitle to localizedTitles.handoffProgressBody
            }

            NotificationPrivacyCategory.VOICE_PACK_INSTALL -> {
                localizedTitles.voicePackInstallTitle to localizedTitles.voicePackInstallBody
            }
        }
        val safeFallbackTitle = sanitizeSingleLine(localizedTitles.appTitle, "LingerX")
        val title = sanitizeSingleLine(rawPair.first, safeFallbackTitle)
        val body = sanitizeSingleLine(rawPair.second, safeFallbackTitle)
        return SanitizedPublicNotificationContent(title = title, body = body)
    }

    internal fun extractPushField(pushPayloadJson: String?, key: String): String? {
        val raw = pushPayloadJson?.trim().orEmpty()
        if (raw.isEmpty()) return null
        val top = runCatching { CoreBridgeJson.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: return null
        val nested = top["data"] as? JsonObject
        val primary = (nested?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()
        if (!primary.isNullOrEmpty()) return primary
        return (top[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun formatCount(template: String, count: Int, fallback: String): String {
        val cleanTemplate = template.trim()
        if (cleanTemplate.isEmpty()) return fallback
        return runCatching {
            String.format(Locale.ROOT, cleanTemplate, count)
        }.getOrElse { fallback }
    }

    private fun sanitizeSingleLine(raw: String, fallback: String): String {
        val sb = StringBuilder(minOf(raw.length, MAX_PUBLIC_TEXT_CHARS))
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
                if (!lastWasSpace && sb.length < MAX_PUBLIC_TEXT_CHARS) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else if (sb.length < MAX_PUBLIC_TEXT_CHARS) {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        return sb.toString().trim().ifEmpty { fallback }
    }
}
