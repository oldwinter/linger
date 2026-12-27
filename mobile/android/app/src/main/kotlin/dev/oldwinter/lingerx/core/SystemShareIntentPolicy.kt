package dev.oldwinter.lingerx.core

import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.core.content.IntentCompat
import java.net.URI
import java.util.Locale
import java.util.UUID

/** Raw attachment item extracted from an incoming `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent. */
data class RawSharedAttachment(
    val uriString: String,
    val mimeType: String? = null,
    val displayLabel: String? = null,
)

/** Framework-free representation of an incoming Android share intent for pure policy evaluation. */
data class RawSystemShareInput(
    val action: String?,
    val intentFlags: Int = 0,
    val isRestoredInstance: Boolean = false,
    val mimeType: String? = null,
    val subject: String? = null,
    val text: String? = null,
    val streamUris: List<RawSharedAttachment> = emptyList(),
    val clipUris: List<RawSharedAttachment> = emptyList(),
)

/** Validated, fail-closed `content://` attachment accepted for explicit user review. */
@Immutable
data class SanitizedSharedAttachment(
    val uriString: String,
    val authority: String,
    val mimeType: String,
    val displayLabel: String,
)

/** Sanitized, bounded external share payload staged for explicit room confirmation (NEVER auto-sent). */
@Immutable
data class PendingSystemShare(
    val id: String,
    val subject: String = "",
    val text: String = "",
    val textTruncated: Boolean = false,
    val attachments: List<SanitizedSharedAttachment> = emptyList(),
    val rejectedUriCount: Int = 0,
    val droppedAttachmentCount: Int = 0,
) {
    val hasText: Boolean get() = subject.isNotBlank() || text.isNotBlank()
    val hasAttachments: Boolean get() = attachments.isNotEmpty()

    /** Text placed into the chosen room's composer after explicit confirmation. */
    val combinedComposerText: String
        get() = when {
            subject.isNotBlank() && text.isNotBlank() -> "$subject\n\n$text"
            text.isNotBlank() -> text
            else -> subject
        }
}

enum class SharePayloadRejectionReason {
    NOT_SHARE_ACTION,
    LAUNCHED_FROM_HISTORY,
    RESTORED_INSTANCE,
    EMPTY_PAYLOAD,
    ALL_URIS_REJECTED,
}

sealed interface SystemShareParseResult {
    data class Accepted(val payload: PendingSystemShare) : SystemShareParseResult
    data class Rejected(val reason: SharePayloadRejectionReason) : SystemShareParseResult
}

/** Fail-closed presentation decision enforcing biometric lock and sign-in boundaries. */
enum class SystemShareGateDecision {
    /** Unlocked and signed in: show the in-app ShareTargetSheet room picker (still never auto-sends). */
    SHOW_PICKER,

    /** Biometric-locked or startup reconnect/hydration in progress: stash in-memory ONLY, leak zero UI. */
    HOLD_PENDING_LOCKED,

    /** Signed out, restricted, or workspace-blocked: reject and discard cleanly. */
    REJECT_SIGNED_OUT,
}

/**
 * Pure, fail-closed policy for external Android `ACTION_SEND` and `ACTION_SEND_MULTIPLE` intents.
 *
 * Security invariants:
 * - Strictly ignores `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY` and recreated Activity instances.
 * - Sanitizes control/BiDi characters, bounds shared text to [MAX_SHARED_TEXT_CHARS] (16,384 chars)
 *   with an explicit truncation flag, and caps attachments to [MAX_SHARED_ATTACHMENTS] (8 items).
 * - Accepts ONLY external `content://` URIs; strictly rejects `file://`, network schemes, path
 *   traversal, and any URI targeting our own applicationId / FileProvider authorities.
 * - Never exposes room lists while biometric-locked or signed out, and NEVER auto-sends.
 */
object SystemShareIntentPolicy {
    const val MAX_SHARED_TEXT_CHARS: Int = 16_384
    const val MAX_SHARED_SUBJECT_CHARS: Int = 256
    const val MAX_SHARED_ATTACHMENTS: Int = 8
    const val MAX_URI_LENGTH: Int = 2_048
    const val DEFAULT_OWN_PACKAGE: String = "dev.oldwinter.lingerx.mobile"

    private const val INTERNAL_PACKAGE_PREFIX: String = "dev.oldwinter.lingerx."
    private val SUPPORTED_ACTIONS: Set<String> = setOf(
        Intent.ACTION_SEND,
        Intent.ACTION_SEND_MULTIPLE,
    )

    fun isShareAction(action: String?): Boolean = action != null && action in SUPPORTED_ACTIONS

    /** Extracts raw share fields from an Android [Intent] without performing any I/O. */
    fun extractRawInput(
        intent: Intent,
        isRestoredInstance: Boolean = false,
    ): RawSystemShareInput {
        val action = intent.action
        val mimeType = intent.type
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
            ?: intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()

        val streamUris = mutableListOf<RawSharedAttachment>()
        when (action) {
            Intent.ACTION_SEND -> {
                val single = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                if (single != null) {
                    streamUris += RawSharedAttachment(
                        uriString = single.toString(),
                        mimeType = mimeType,
                        displayLabel = single.lastPathSegment,
                    )
                }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val list = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                list?.forEach { uri ->
                    if (uri != null) {
                        streamUris += RawSharedAttachment(
                            uriString = uri.toString(),
                            mimeType = mimeType,
                            displayLabel = uri.lastPathSegment,
                        )
                    }
                }
            }
        }

        val clipUris = mutableListOf<RawSharedAttachment>()
        val clip = intent.clipData
        if (clip != null) {
            val clipMime = clip.description?.takeIf { it.mimeTypeCount > 0 }?.getMimeType(0) ?: mimeType
            for (i in 0 until clip.itemCount) {
                val item = clip.getItemAt(i) ?: continue
                val uri = item.uri
                if (uri != null) {
                    clipUris += RawSharedAttachment(
                        uriString = uri.toString(),
                        mimeType = clipMime,
                        displayLabel = uri.lastPathSegment,
                    )
                }
            }
        }

        return RawSystemShareInput(
            action = action,
            intentFlags = intent.flags,
            isRestoredInstance = isRestoredInstance,
            mimeType = mimeType,
            subject = subject,
            text = text,
            streamUris = streamUris,
            clipUris = clipUris,
        )
    }

    /** Parses, sanitizes, and bounds an incoming share payload fail-closed. */
    fun parse(
        input: RawSystemShareInput,
        ownPackageName: String = DEFAULT_OWN_PACKAGE,
        ownAuthorities: Set<String> = emptySet(),
        idFactory: () -> String = { "share_${UUID.randomUUID().toString().replace("-", "").take(12)}" },
    ): SystemShareParseResult {
        if (!isShareAction(input.action)) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.NOT_SHARE_ACTION)
        }
        if (input.isRestoredInstance) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.RESTORED_INSTANCE)
        }
        if ((input.intentFlags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.LAUNCHED_FROM_HISTORY)
        }

        val cleanSubject = sanitizeSingleLine(input.subject.orEmpty(), MAX_SHARED_SUBJECT_CHARS)
        val (cleanText, textTruncated) = sanitizeMultilineBounded(input.text.orEmpty(), MAX_SHARED_TEXT_CHARS)

        val candidates = input.streamUris + input.clipUris
        val seenUris = LinkedHashSet<String>()
        val acceptedAttachments = mutableListOf<SanitizedSharedAttachment>()
        var rejectedUriCount = 0
        var droppedAttachmentCount = 0

        for (candidate in candidates) {
            val rawUri = candidate.uriString.trim()
            if (rawUri.isEmpty()) continue
            val validated = validateAttachmentUri(
                rawUri = rawUri,
                fallbackMime = candidate.mimeType ?: input.mimeType,
                displayLabel = candidate.displayLabel,
                ownPackageName = ownPackageName,
                ownAuthorities = ownAuthorities,
            )
            if (validated == null) {
                rejectedUriCount += 1
                continue
            }
            if (!seenUris.add(validated.uriString)) continue
            if (acceptedAttachments.size < MAX_SHARED_ATTACHMENTS) {
                acceptedAttachments += validated
            } else {
                droppedAttachmentCount += 1
            }
        }

        val hasAnyContent = cleanSubject.isNotEmpty() || cleanText.isNotEmpty() || acceptedAttachments.isNotEmpty()
        if (!hasAnyContent) {
            return if (rejectedUriCount > 0) {
                SystemShareParseResult.Rejected(SharePayloadRejectionReason.ALL_URIS_REJECTED)
            } else {
                SystemShareParseResult.Rejected(SharePayloadRejectionReason.EMPTY_PAYLOAD)
            }
        }

        return SystemShareParseResult.Accepted(
            PendingSystemShare(
                id = idFactory(),
                subject = cleanSubject,
                text = cleanText,
                textTruncated = textTruncated,
                attachments = acceptedAttachments,
                rejectedUriCount = rejectedUriCount,
                droppedAttachmentCount = droppedAttachmentCount,
            ),
        )
    }

    /**
     * Validates a single external share URI fail-closed:
     * - Strictly requires `content://` scheme (rejects `file://`, `http://`, `https://`, etc.).
     * - Strictly rejects control/whitespace characters, userinfo (`@`), backslashes, and path traversal.
     * - Strictly rejects authorities belonging to this app's package / FileProvider to prevent
     *   internal-file exfiltration via crafted third-party share intents.
     */
    fun validateAttachmentUri(
        rawUri: String,
        fallbackMime: String? = null,
        displayLabel: String? = null,
        ownPackageName: String = DEFAULT_OWN_PACKAGE,
        ownAuthorities: Set<String> = emptySet(),
    ): SanitizedSharedAttachment? {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URI_LENGTH) return null
        if (containsUnsafeUriChars(trimmed)) return null

        val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = parsed.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "content") return null
        if (parsed.rawUserInfo != null) return null

        val rawAuthority = parsed.rawAuthority?.trim().orEmpty()
        if (rawAuthority.isEmpty() || rawAuthority.contains('@') || rawAuthority.contains(':')) {
            return null
        }
        val authority = rawAuthority.lowercase(Locale.ROOT)
        if (!isValidAuthoritySyntax(authority)) return null
        if (isOwnOrInternalAuthority(authority, ownPackageName, ownAuthorities)) return null

        val rawPath = parsed.rawPath.orEmpty()
        if (hasPathTraversal(rawPath)) return null

        val safeMime = sanitizeMimeType(fallbackMime)
        val fallbackLabel = rawPath.substringAfterLast('/').takeIf { it.isNotBlank() } ?: authority
        val safeLabel = sanitizeSingleLine(displayLabel.orEmpty(), 96)
            .ifEmpty { sanitizeSingleLine(fallbackLabel, 96).ifEmpty { "Shared item" } }

        return SanitizedSharedAttachment(
            uriString = trimmed,
            authority = authority,
            mimeType = safeMime,
            displayLabel = safeLabel,
        )
    }

    /**
     * Determines whether an accepted external share can open the in-app picker, must be held
     * silently in memory while locked/booting, or must be rejected when signed out / restricted.
     */
    fun resolveGateDecision(
        biometricLocked: Boolean,
        restricted: Boolean,
        workspaceBlocked: Boolean,
        isSignedIn: Boolean,
        isStartupPending: Boolean = false,
    ): SystemShareGateDecision {
        if (restricted || workspaceBlocked) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        if (biometricLocked) {
            return SystemShareGateDecision.HOLD_PENDING_LOCKED
        }
        if (isStartupPending) {
            return SystemShareGateDecision.HOLD_PENDING_LOCKED
        }
        if (!isSignedIn) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        return SystemShareGateDecision.SHOW_PICKER
    }

    /** Filters rooms strictly to active, writable destinations eligible for prefill. */
    fun selectWritableRooms(
        rooms: List<RoomListItemDto>,
        canWriteRoom: (String) -> Boolean,
    ): List<RoomListItemDto> = rooms
        .asSequence()
        .filter { room ->
            room.id.isNotBlank() &&
                !room.isArchived &&
                !room.isLeft &&
                room.kind != "thread" &&
                canWriteRoom(room.id)
        }
        .distinctBy { it.id }
        .sortedWith(
            compareByDescending<RoomListItemDto> { it.isPinned }
                .thenByDescending { it.updatedAt }
                .thenBy { it.name.lowercase(Locale.ROOT) },
        )
        .toList()

    /**
     * Merges confirmed shared text into a room's existing unsent draft without clobbering
     * prior user edits (and NEVER triggers an automatic send).
     */
    fun mergeSharedTextIntoDraft(
        existingDraft: String,
        sharedText: String,
    ): String {
        val cleanShared = sharedText.trim()
        if (cleanShared.isEmpty()) return existingDraft
        if (existingDraft.isBlank()) return cleanShared
        val separator = if (existingDraft.endsWith("\n\n")) {
            ""
        } else if (existingDraft.endsWith("\n")) {
            "\n"
        } else {
            "\n\n"
        }
        return existingDraft + separator + cleanShared
    }

    internal fun isOwnOrInternalAuthority(
        normalizedAuthority: String,
        ownPackageName: String,
        ownAuthorities: Set<String>,
    ): Boolean {
        val cleanPkg = ownPackageName.trim().lowercase(Locale.ROOT)
        if (cleanPkg.isNotEmpty()) {
            if (normalizedAuthority == cleanPkg || normalizedAuthority.startsWith("$cleanPkg.")) {
                return true
            }
            val basePkg = cleanPkg.removeSuffix(".debug")
            if (basePkg.isNotEmpty() && (normalizedAuthority == basePkg || normalizedAuthority.startsWith("$basePkg."))) {
                return true
            }
        }
        if (normalizedAuthority == INTERNAL_PACKAGE_PREFIX.removeSuffix(".") ||
            normalizedAuthority.startsWith(INTERNAL_PACKAGE_PREFIX)
        ) {
            return true
        }
        return ownAuthorities.any { own ->
            val cleanOwn = own.trim().lowercase(Locale.ROOT)
            cleanOwn.isNotEmpty() && (normalizedAuthority == cleanOwn || normalizedAuthority.startsWith("$cleanOwn."))
        }
    }

    private fun isValidAuthoritySyntax(authority: String): Boolean {
        if (authority.isEmpty() || authority.length > 253) return false
        return authority.all { ch ->
            ch in 'a'..'z' || ch in '0'..'9' || ch == '.' || ch == '-' || ch == '_'
        } && !authority.startsWith('.') && !authority.endsWith('.') && !authority.contains("..")
    }

    private fun hasPathTraversal(rawPath: String): Boolean {
        if (rawPath.isEmpty()) return false
        val lower = rawPath.lowercase(Locale.ROOT)
        if (lower.contains("%2e") || lower.contains("%5c") || lower.contains("%00") || lower.contains('\\')) {
            return true
        }
        return rawPath.split('/').any { it == "." || it == ".." }
    }

    private fun containsUnsafeUriChars(raw: String): Boolean {
        for (ch in raw) {
            val code = ch.code
            if (code <= 0x20 || code in 0x7F..0x9F || ch == '\\' || isBidiOrFormatChar(ch)) {
                return true
            }
        }
        return false
    }

    private fun sanitizeMimeType(raw: String?): String {
        val cleaned = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (cleaned.isEmpty() || cleaned == "*/*") return "application/octet-stream"
        val valid = cleaned.length <= 128 &&
            cleaned.indexOf('/') in 1 until (cleaned.length - 1) &&
            cleaned.all { it in 'a'..'z' || it in '0'..'9' || it in "/.-+_" }
        return if (valid) cleaned else "application/octet-stream"
    }

    private fun sanitizeSingleLine(raw: String, maxChars: Int): String {
        if (raw.isEmpty()) return ""
        val sb = StringBuilder(minOf(raw.length, maxChars))
        var lastWasSpace = true
        for (ch in raw) {
            val code = ch.code
            val unsafe = code < 0x20 || code in 0x7F..0x9F || isBidiOrFormatChar(ch)
            if (unsafe || ch.isWhitespace()) {
                if (!lastWasSpace && sb.length < maxChars) {
                    sb.append(' ')
                    lastWasSpace = true
                }
            } else if (sb.length < maxChars) {
                sb.append(ch)
                lastWasSpace = false
            }
        }
        return sb.toString().trim()
    }

    private fun sanitizeMultilineBounded(raw: String, maxChars: Int): Pair<String, Boolean> {
        if (raw.isEmpty()) return "" to false
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val sb = StringBuilder(minOf(normalized.length, maxChars))
        var truncated = false
        for (ch in normalized) {
            val code = ch.code
            val allowedControl = ch == '\n' || ch == '\t'
            val unsafe = (!allowedControl && code < 0x20) || code in 0x7F..0x9F || isBidiOrFormatChar(ch)
            if (unsafe) continue
            if (sb.length < maxChars) {
                sb.append(ch)
            } else {
                truncated = true
                break
            }
        }
        return sb.toString().trim() to truncated
    }

    private fun isBidiOrFormatChar(ch: Char): Boolean =
        ch == '\u2028' ||
            ch == '\u2029' ||
            ch == '\uFEFF' ||
            ch == '\u200E' ||
            ch == '\u200F' ||
            ch == '\u061C' ||
            ch in '\u202A'..'\u202E' ||
            ch in '\u2066'..'\u2069'
}
