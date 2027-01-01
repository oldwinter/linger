package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Personal Room participation states accepted by `rooms.setParticipation`. */
object RoomParticipation {
    const val JOINED: String = "joined"
    const val LEFT: String = "left"
}

/** A document version attached to a Message (`api.MessageAttachment`). */
@Serializable
data class MessageAttachmentDto(
    @SerialName("document_id") val documentId: String = "",
    @SerialName("document_version_id") val documentVersionId: String = "",
    val filename: String = "",
    @SerialName("media_type") val mediaType: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val sha256: String = "",
    val available: Boolean? = null,
) {
    /** Raster images Android can decode; SVG falls back to a file row. */
    val isImage: Boolean
        get() {
            val type = mediaType.trim().lowercase()
            return type.startsWith("image/") && type != "image/svg+xml"
        }

    /** Host-relative content path that `media.fetch` resolves against the active endpoint. */
    val contentPath: String?
        get() = documentVersionId.trim().takeIf { it.isNotEmpty() }
            ?.let { "/v0/document-versions/$it/content" }
}

/** Result of `media.fetch`: an authenticated asset cached on disk by the core. */
@Serializable
data class MediaFetchResultDto(
    val path: String = "",
    val mime: String = "",
    val bytes: Long = 0L,
    val cached: Boolean = false,
)

/** One merged global search match from `search.query`. */
@Serializable
data class SearchHitDto(
    val kind: String = "",
    val source: String = "",
    @SerialName("entity_id") val entityId: String = "",
    @SerialName("room_id") val roomId: String? = null,
    @SerialName("room_name") val roomName: String? = null,
    val title: String = "",
    val snippet: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
) {
    val isOfflineCache: Boolean get() = source == SearchSource.OFFLINE_CACHE
}

object SearchSource {
    const val LIVE: String = "live"
    const val OFFLINE_CACHE: String = "offline_cache"
}

/** `search.query` response envelope. */
@Serializable
data class SearchResultsDto(
    val query: String = "",
    val results: List<SearchHitDto> = emptyList(),
    @SerialName("live_searched") val liveSearched: Boolean = false,
    @SerialName("live_error") val liveError: String? = null,
)
