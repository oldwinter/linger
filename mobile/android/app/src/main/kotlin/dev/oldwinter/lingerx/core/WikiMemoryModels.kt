package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale

// --- Personal Wiki & Knowledge Graph DTOs ---

@Serializable
data class PersonalWikiDto(
    val id: String? = null,
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("owner_actor_id") val ownerActorId: String = "",
    val state: String = "uninitialized",
    @SerialName("published_generation") val publishedGeneration: Long = 0L,
    @SerialName("current_revision_id") val currentRevisionId: String? = null,
    @SerialName("latest_refresh_id") val latestRefreshId: String? = null,
    @SerialName("preview_revision") val previewRevision: Long? = null,
    @SerialName("failure_reason") val failureReason: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
)

@Serializable
data class WikiGraphNodeDto(
    val id: String = "",
    val title: String = "",
    val category: String = "",
    val description: String = "",
    val body: String = "",
    val tags: List<String> = emptyList(),
    val links: List<String> = emptyList(),
    val backlinks: List<String> = emptyList(),
    val size: Int = 0,
) {
    val normalizedCategory: String
        get() = category.trim().ifEmpty { "Other" }
}

@Serializable
data class WikiGraphEdgeDto(
    val source: String = "",
    val target: String = "",
    val kind: String = "",
    val strength: Double = 0.0,
)

@Serializable
data class WikiGraphDataDto(
    val root: String = "",
    @SerialName("generatedAt") val generatedAt: String = "",
    val types: List<String> = emptyList(),
    val nodes: List<WikiGraphNodeDto> = emptyList(),
    val edges: List<WikiGraphEdgeDto> = emptyList(),
)

@Serializable
data class WikiLoadErrorsDto(
    val wiki: String = "",
    val graph: String = "",
    val documents: String = "",
)

@Serializable
data class WikiLoadResultDto(
    val wiki: PersonalWikiDto? = null,
    val graph: WikiGraphDataDto? = null,
    val documents: List<RemoteDocumentDto> = emptyList(),
    @SerialName("preview_count") val previewCount: Int = 0,
    val refreshed: Boolean = false,
    val errors: WikiLoadErrorsDto = WikiLoadErrorsDto(),
    val demo: Boolean = false,
)

@Serializable
data class WikiPageNeighborDto(
    val id: String = "",
    val title: String = "",
    val category: String = "",
    val relation: String = "",
)

@Serializable
data class WikiPageResultDto(
    val id: String = "",
    val title: String = "",
    val category: String = "",
    val description: String = "",
    val path: String = "",
    val body: String = "",
    @SerialName("from_preview") val fromPreview: Boolean = false,
    val tags: List<String> = emptyList(),
    val links: List<String> = emptyList(),
    val backlinks: List<String> = emptyList(),
    val neighbors: List<WikiPageNeighborDto> = emptyList(),
    @SerialName("preview_keys") val previewKeys: List<String> = emptyList(),
    val demo: Boolean = false,
)

// --- Personal Memory & Voice Capture DTOs ---

@Serializable
data class MemoryMeetingFilesDto(
    @SerialName("capture_id") val captureId: String = "",
    @SerialName("recording_document_id") val recordingDocumentId: String = "",
    @SerialName("recording_filename") val recordingFilename: String = "",
    @SerialName("recording_version_id") val recordingVersionId: String = "",
    @SerialName("started_at") val startedAt: String = "",
    @SerialName("summary_path") val summaryPath: String? = null,
    @SerialName("summary_ready") val summaryReady: Boolean = false,
    @SerialName("transcript_document_id") val transcriptDocumentId: String = "",
    @SerialName("transcript_version_id") val transcriptVersionId: String = "",
)

@Serializable
data class PersonalMemoryEntryDto(
    val id: String = "",
    val kind: String = "",
    val title: String = "",
    val summary: String = "",
    val content: String = "",
    val date: String? = null,
    val path: String = "",
    val meeting: MemoryMeetingFilesDto? = null,
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class VoiceCaptureDto(
    val id: String = "",
    @SerialName("voice_session_id") val voiceSessionId: String = "",
    @SerialName("room_id") val roomId: String = "",
    val status: String = "",
    @SerialName("requested_start_offset_ms") val requestedStartOffsetMs: Long = 0L,
    @SerialName("archived_through_ms") val archivedThroughMs: Long? = null,
    @SerialName("audio_document_version_id") val audioDocumentVersionId: String? = null,
    @SerialName("transcript_document_version_id") val transcriptDocumentVersionId: String? = null,
    @SerialName("transcript_recovery_status") val transcriptRecoveryStatus: String? = null,
    @SerialName("gap_count") val gapCount: Long = 0L,
    @SerialName("gap_duration_ms") val gapDurationMs: Long = 0L,
    @SerialName("last_failure_code") val lastFailureCode: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isActive: Boolean
        get() = status.trim().lowercase(Locale.ROOT) in ACTIVE_STATUSES

    val canStop: Boolean
        get() = status.trim().lowercase(Locale.ROOT) in STOPPABLE_STATUSES

    val needsTranscriptRecovery: Boolean
        get() = gapCount > 0L || transcriptRecoveryStatus?.trim().equals("needed", ignoreCase = true)

    companion object {
        private val ACTIVE_STATUSES = setOf("recording", "active", "starting", "capturing", "paused")
        private val STOPPABLE_STATUSES = setOf("recording", "active")
    }
}

@Serializable
data class VoiceCaptureQuestionDto(
    val id: String = "",
    val kind: String = "",
    val question: String = "",
    val answer: String = "",
    val answered: Boolean = false,
    @SerialName("cutoff_offset_ms") val cutoffOffsetMs: Long = 0L,
    @SerialName("task_title") val taskTitle: String? = null,
    @SerialName("sent_message_id") val sentMessageId: String? = null,
    @SerialName("created_at") val createdAt: String = "",
) {
    val isSentToTask: Boolean
        get() = !taskTitle.isNullOrBlank() || !sentMessageId.isNullOrBlank()
}

@Serializable
data class VoiceTranscriptEventDto(
    val id: String = "",
    @SerialName("event_id") val eventId: String = "",
    @SerialName("voice_session_id") val voiceSessionId: String = "",
    @SerialName("capture_session_id") val captureSessionId: String? = null,
    val kind: String = "",
    val lane: String = "",
    @SerialName("media_epoch") val mediaEpoch: Int = 0,
    @SerialName("speaker_id") val speakerId: String? = null,
    @SerialName("start_offset_ms") val startOffsetMs: Long = 0L,
    @SerialName("end_offset_ms") val endOffsetMs: Long = 0L,
    val text: String = "",
    @SerialName("accepted_at") val acceptedAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val stableKey: String
        get() = eventId.ifBlank { id }.ifBlank { "$startOffsetMs:$lane:${text.hashCode()}" }

    val speakerLabel: String
        get() = speakerId?.trim()?.takeIf { it.isNotEmpty() } ?: lane.trim().ifEmpty { "mic" }
}

@Serializable
data class MemoryListResultDto(
    val items: List<PersonalMemoryEntryDto> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
    @SerialName("active_capture") val activeCapture: VoiceCaptureDto? = null,
    @SerialName("active_room_name") val activeRoomName: String = "",
    val demo: Boolean = false,
)

@Serializable
data class MemoryEntryResultDto(
    val entry: PersonalMemoryEntryDto = PersonalMemoryEntryDto(),
    val demo: Boolean = false,
)

@Serializable
data class VoiceCaptureDetailDto(
    val capture: VoiceCaptureDto = VoiceCaptureDto(),
    val questions: List<VoiceCaptureQuestionDto> = emptyList(),
    val transcripts: List<VoiceTranscriptEventDto> = emptyList(),
    @SerialName("partial_transcript") val partialTranscript: String = "",
    @SerialName("event_cursor") val eventCursor: String? = null,
    val demo: Boolean = false,
)

@Serializable
data class VoiceCaptureTranscriptPollDto(
    @SerialName("voice_session_id") val voiceSessionId: String = "",
    val capture: VoiceCaptureDto? = null,
    val items: List<VoiceTranscriptEventDto> = emptyList(),
    @SerialName("partial_transcript") val partialTranscript: String = "",
    @SerialName("event_cursor") val eventCursor: String? = null,
    val incremental: Boolean = false,
    val reset: Boolean = false,
    @SerialName("total_count") val totalCount: Int = 0,
    val demo: Boolean = false,
)

@Serializable
data class VoiceCaptureMutationDto(
    val capture: VoiceCaptureDto = VoiceCaptureDto(),
    val demo: Boolean = false,
)

@Serializable
data class VoiceCaptureQuestionResultDto(
    val question: VoiceCaptureQuestionDto = VoiceCaptureQuestionDto(),
    val demo: Boolean = false,
)

// --- Pure Filter & Transcript Helpers (JVM-testable) ---

enum class MemoryFilterKind(val wireValue: String) {
    ALL(""),
    DAILY("daily"),
    WEEKLY("weekly"),
    MEETINGS("meeting"),
}

enum class WikiViewMode {
    GRAPH,
    PAGES,
}

object MemoryHelpers {
    /** Filters memory journal entries by [MemoryFilterKind]. */
    fun filterEntries(
        entries: List<PersonalMemoryEntryDto>,
        filter: MemoryFilterKind,
    ): List<PersonalMemoryEntryDto> {
        if (filter == MemoryFilterKind.ALL) return entries
        val want = filter.wireValue
        return entries.filter { it.kind.trim().equals(want, ignoreCase = true) }
    }

    /**
     * Merges an incremental or full-reset transcript poll into [existing], preserving order
     * and deduplicating by [VoiceTranscriptEventDto.stableKey].
     */
    fun mergeTranscriptEvents(
        existing: List<VoiceTranscriptEventDto>,
        incoming: List<VoiceTranscriptEventDto>,
        reset: Boolean,
    ): List<VoiceTranscriptEventDto> {
        if (reset) {
            val seen = LinkedHashMap<String, VoiceTranscriptEventDto>(incoming.size)
            incoming.forEach { seen[it.stableKey] = it }
            return seen.values.toList()
        }
        if (incoming.isEmpty()) return existing
        val merged = LinkedHashMap<String, VoiceTranscriptEventDto>(existing.size + incoming.size)
        existing.forEach { merged[it.stableKey] = it }
        incoming.forEach { merged[it.stableKey] = it }
        return merged.values.toList()
    }

    /** Formats a millisecond offset or audio duration as MM:SS or H:MM:SS. */
    fun formatDurationMs(ms: Long): String {
        val totalSeconds = (ms.coerceAtLeast(0L)) / 1000L
        val hours = totalSeconds / 3600L
        val minutes = (totalSeconds % 3600L) / 60L
        val seconds = totalSeconds % 60L
        return if (hours > 0L) {
            String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
        } else {
            String.format(Locale.US, "%02d:%02d", minutes, seconds)
        }
    }
}
