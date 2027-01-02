package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Matches corebridge/chat_actions.go maxAttachmentUploadBytes (25 MiB). */
const val MAX_ATTACHMENT_UPLOAD_BYTES: Long = 25L * 1024L * 1024L

@Serializable
data class MessageReactionDto(
    @SerialName("reaction_id") val reactionId: String = "",
    @SerialName("actor_ids") val actorIds: List<String> = emptyList(),
) {
    val count: Int get() = actorIds.size

    fun isReactedBy(actorId: String): Boolean =
        actorId.isNotBlank() && actorIds.contains(actorId)

    val displayEmoji: String get() = ReactionCatalog.displayEmoji(reactionId)
}

@Serializable
data class MessageThreadSummaryDto(
    @SerialName("thread_room_id") val threadRoomId: String = "",
    @SerialName("reply_count") val replyCount: Long = 0L,
    @SerialName("latest_reply_at") val latestReplyAt: String? = null,
)

@Serializable
data class MessageAttachmentUploadDto(
    val id: String = "",
    @SerialName("room_id") val roomId: String = "",
    val filename: String = "",
    @SerialName("media_type") val mediaType: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val sha256: String = "",
    val status: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("expires_at") val expiresAt: String = "",
)

@Serializable
data class UploadAttachmentResponseDto(
    val upload: MessageAttachmentUploadDto = MessageAttachmentUploadDto(),
    val demo: Boolean = false,
)

@Serializable
data class ThreadRoomDto(
    val id: String = "",
    val kind: String = "thread",
    val name: String = "",
    @SerialName("parent_room_id") val parentRoomId: String? = null,
    @SerialName("root_message_id") val rootMessageId: String? = null,
)

@Serializable
data class OpenThreadResponseDto(
    @SerialName("thread_room_id") val threadRoomId: String = "",
    val room: ThreadRoomDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class ListPinsResponseDto(
    @SerialName("room_id") val roomId: String = "",
    val messages: List<MessageDto> = emptyList(),
)

@Serializable
data class ForwardMessageResponseDto(
    val message: MessageDto = MessageDto(),
    @SerialName("target_room_id") val targetRoomId: String = "",
    val demo: Boolean = false,
)

data class QuickReaction(
    val id: String,
    val emoji: String,
)

/**
 * Canonical @emoji-mart/data reaction IDs accepted by TeamHub (`messagereaction/reaction-ids.txt`),
 * plus glyph lookup for legacy alias IDs on existing messages.
 */
object ReactionCatalog {
    val quickReactions: List<QuickReaction> = listOf(
        QuickReaction(id = "+1", emoji = "\uD83D\uDC4D"),
        QuickReaction(id = "heart", emoji = "\u2764\uFE0F"),
        QuickReaction(id = "joy", emoji = "\uD83D\uDE02"),
        QuickReaction(id = "eyes", emoji = "\uD83D\uDC40"),
        QuickReaction(id = "tada", emoji = "\uD83C\uDF89"),
        QuickReaction(id = "white_check_mark", emoji = "\u2705"),
    )

    private val emojiById: Map<String, String> = mapOf(
        "+1" to "\uD83D\uDC4D",
        "thumbsup" to "\uD83D\uDC4D",
        "thumbs_up" to "\uD83D\uDC4D",
        "heart" to "\u2764\uFE0F",
        "ok_hand" to "\uD83D\uDC4C",
        "smile" to "\uD83D\uDE04",
        "joy" to "\uD83D\uDE02",
        "laughing" to "\uD83D\uDE06",
        "eyes" to "\uD83D\uDC40",
        "tada" to "\uD83C\uDF89",
        "white_check_mark" to "\u2705",
        "check" to "\u2705",
        "fire" to "\uD83D\uDD25",
        "rocket" to "\uD83D\uDE80",
        "clap" to "\uD83D\uDC4F",
        "pray" to "\uD83D\uDE4F",
        "100" to "\uD83D\uDCAF",
        "thinking_face" to "\uD83E\uDD14",
    )

    fun displayEmoji(reactionId: String): String =
        emojiById[reactionId.trim()] ?: reactionId
}

enum class ComposerUploadStatus {
    UPLOADING,
    UPLOADED,
    FAILED,
}

data class ComposerUploadItem(
    val localId: String,
    val roomId: String,
    val filename: String,
    val mediaType: String,
    val sizeBytes: Long,
    val stagedPath: String,
    val idempotencyKey: String,
    val status: ComposerUploadStatus = ComposerUploadStatus.UPLOADING,
    val uploadId: String? = null,
    val errorMessage: String? = null,
    val isImage: Boolean = mediaType.startsWith("image/", ignoreCase = true),
)

/**
 * Pure helper: whether the composer primary button should show Send instead of Voice
 * and allow submitting. Blocks sending while an upload is still in flight so pending
 * attachments are not dropped silently.
 */
fun isComposerSendEnabled(draft: String, uploads: List<ComposerUploadItem>): Boolean {
    if (uploads.any { it.status == ComposerUploadStatus.UPLOADING }) return false
    return draft.isNotBlank() || uploads.any { it.status == ComposerUploadStatus.UPLOADED && !it.uploadId.isNullOrBlank() }
}

/** Filters candidate target rooms for Forward: excludes the current room and thread rooms. */
fun eligibleForwardRooms(rooms: List<RoomListItemDto>, currentRoomId: String): List<RoomListItemDto> =
    rooms.filter { rm ->
        rm.id.isNotBlank() &&
            rm.id != currentRoomId &&
            !rm.kind.equals("thread", ignoreCase = true)
    }

/** Applies an optimistic add/remove of [actorId] on [reactionId], removing empty groups. */
fun applyOptimisticReaction(
    reactions: List<MessageReactionDto>,
    reactionId: String,
    actorId: String,
    add: Boolean,
): List<MessageReactionDto> {
    if (reactionId.isBlank() || actorId.isBlank()) return reactions
    val mutable = reactions.toMutableList()
    val idx = mutable.indexOfFirst { it.reactionId == reactionId }
    if (add) {
        if (idx < 0) {
            mutable += MessageReactionDto(reactionId = reactionId, actorIds = listOf(actorId))
        } else if (!mutable[idx].actorIds.contains(actorId)) {
            val existing = mutable[idx]
            mutable[idx] = existing.copy(actorIds = existing.actorIds + actorId)
        }
    } else if (idx >= 0) {
        val existing = mutable[idx]
        val remaining = existing.actorIds.filterNot { it == actorId }
        if (remaining.isEmpty()) {
            mutable.removeAt(idx)
        } else {
            mutable[idx] = existing.copy(actorIds = remaining)
        }
    }
    return mutable.toList()
}

private const val MAX_ATTACHMENT_FILENAME_UTF8_BYTES = 180
private const val MAX_ATTACHMENT_EXTENSION_UTF8_BYTES = 32

private fun utf8ByteLength(codePoint: Int): Int = when {
    codePoint <= 0x7F -> 1
    codePoint <= 0x7FF -> 2
    codePoint <= 0xFFFF -> 3
    else -> 4
}

private fun String.trimFilenameEdges(): String = trim { it.isWhitespace() || it == '.' }

private fun String.trimStemTrailingEdges(): String = trimEnd { it.isWhitespace() || it == '.' }

private fun truncateUTF8CodePoints(value: String, maxBytes: Int): String {
    if (maxBytes <= 0) return ""
    return buildString(maxBytes.coerceAtMost(value.length)) {
        var usedBytes = 0
        var i = 0
        while (i < value.length) {
            val cp = value.codePointAt(i)
            val byteLen = utf8ByteLength(cp)
            if (usedBytes + byteLen > maxBytes) break
            appendCodePoint(cp)
            usedBytes += byteLen
            i += Character.charCount(cp)
        }
    }
}

/** Strips path separators, control characters, and Unicode Format/Bidi overrides, enforcing a 180-byte UTF-8 cap. */
fun sanitizeAttachmentFilename(raw: String?, fallback: String = "attachment"): String {
    val base = raw.orEmpty()
        .replace('\\', '/')
        .substringAfterLast('/')
    val cleaned = buildString(base.length.coerceAtMost(256)) {
        var i = 0
        while (i < base.length) {
            val cp = base.codePointAt(i)
            val count = Character.charCount(cp)
            val type = Character.getType(cp).toByte()
            if (!Character.isISOControl(cp) && type != Character.FORMAT) {
                if (cp < 0x80 && cp.toChar() in "<>:\"/|?*") append('_')
                else appendCodePoint(cp)
            }
            i += count
        }
    }.trimFilenameEdges()
    if (cleaned.isEmpty()) return fallback
    if (cleaned.toByteArray(Charsets.UTF_8).size <= MAX_ATTACHMENT_FILENAME_UTF8_BYTES) return cleaned

    val dot = cleaned.lastIndexOf('.')
    val ext = if (dot > 0) {
        cleaned.substring(dot).takeIf { candidate ->
            val extBytes = candidate.toByteArray(Charsets.UTF_8).size
            extBytes in 2..MAX_ATTACHMENT_EXTENSION_UTF8_BYTES && extBytes < MAX_ATTACHMENT_FILENAME_UTF8_BYTES
        }
    } else null
    val extBytes = ext?.toByteArray(Charsets.UTF_8)?.size ?: 0
    val stem = if (ext != null) cleaned.substring(0, dot) else cleaned
    val truncatedStem = truncateUTF8CodePoints(stem, MAX_ATTACHMENT_FILENAME_UTF8_BYTES - extBytes)
        .trimStemTrailingEdges()
    val result = if (truncatedStem.isNotEmpty()) truncatedStem + ext.orEmpty() else ext.orEmpty().trimFilenameEdges()
    return if (result.isEmpty() || result == "." || result == "..") fallback else result
}
