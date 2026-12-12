package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

// --- Briefing DTOs ---

@Serializable
data class BriefingContextCountsDto(
    @SerialName("away_recap") val awayRecap: Int = 0,
    @SerialName("calendar_events") val calendarEvents: Int = 0,
    @SerialName("meeting_follow_ups") val meetingFollowUps: Int = 0,
    @SerialName("pocket_notes") val pocketNotes: Int = 0,
    @SerialName("highlights") val highlights: Int = 0,
)

@Serializable
data class BriefingAwayRecapItemDto(
    @SerialName("room_name") val roomName: String = "",
    @SerialName("summary") val summary: String = "",
    @SerialName("unread_count") val unreadCount: Int = 0,
    @SerialName("highlighted_by") val highlightedBy: String = "",
)

@Serializable
data class BriefingCalendarEventDto(
    @SerialName("title") val title: String = "",
    @SerialName("start_time") val startTime: String = "",
    @SerialName("end_time") val endTime: String = "",
    @SerialName("location") val location: String = "",
    @SerialName("attendees") val attendees: List<String> = emptyList(),
    @SerialName("notes") val notes: String = "",
)

@Serializable
data class BriefingMeetingFollowUpDto(
    @SerialName("meeting_title") val meetingTitle: String = "",
    @SerialName("action") val action: String = "",
    @SerialName("owner") val owner: String = "",
    @SerialName("due_at") val dueAt: String = "",
    @SerialName("status") val status: String = "",
)

@Serializable
data class BriefingPocketNoteDto(
    @SerialName("id") val id: String = "",
    @SerialName("title") val title: String = "",
    @SerialName("content") val content: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class BriefingHighlightDto(
    @SerialName("source") val source: String = "",
    @SerialName("summary") val summary: String = "",
    @SerialName("importance") val importance: String = "",
)

@Serializable
data class BriefingContextDto(
    @SerialName("date_label") val dateLabel: String = "",
    @SerialName("listener_name") val listenerName: String = "",
    @SerialName("away_recap") val awayRecap: List<BriefingAwayRecapItemDto> = emptyList(),
    @SerialName("calendar_events") val calendarEvents: List<BriefingCalendarEventDto> = emptyList(),
    @SerialName("meeting_follow_ups") val meetingFollowUps: List<BriefingMeetingFollowUpDto> = emptyList(),
    @SerialName("pocket_notes") val pocketNotes: List<BriefingPocketNoteDto> = emptyList(),
    @SerialName("highlights") val highlights: List<BriefingHighlightDto> = emptyList(),
    @SerialName("counts") val counts: BriefingContextCountsDto = BriefingContextCountsDto(),
)

@Serializable
data class BriefingChapterDto(
    @SerialName("chapter_id") val chapterId: String = "",
    @SerialName("index") val index: Int = 0,
    @SerialName("title") val title: String = "",
    @SerialName("speaker") val speaker: String = "",
    @SerialName("speaker_role") val speakerRole: String = "podcast_host",
    @SerialName("text") val text: String = "",
    @SerialName("start_ms") val startMs: Long = 0L,
    @SerialName("end_ms") val endMs: Long = 0L,
    @SerialName("duration_ms") val durationMs: Long = 0L,
    @SerialName("content_type") val contentType: String = "",
    @SerialName("sample_rate_hz") val sampleRateHz: Int = 0,
)

@Serializable
data class BriefingManifestDto(
    @SerialName("id") val id: String = "",
    @SerialName("title") val title: String = "",
    @SerialName("style") val style: String = "duo",
    @SerialName("generated_by") val generatedBy: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("total_duration_ms") val totalDurationMs: Long = 0L,
    @SerialName("target_duration_sec") val targetDurationSec: Int = 0,
    @SerialName("audio_format") val audioFormat: String = "script_only",
    @SerialName("chapters") val chapters: List<BriefingChapterDto> = emptyList(),
) {
    val hasSynthesizedAudio: Boolean
        get() = audioFormat.isNotBlank() && !audioFormat.equals("script_only", ignoreCase = true)
}

@Serializable
data class BriefingBargeInHandoffDto(
    @SerialName("handoff_id") val handoffId: String = "",
    @SerialName("briefing_id") val briefingId: String = "",
    @SerialName("interrupted_at_ms") val interruptedAtMs: Long = 0L,
    @SerialName("resume_position_ms") val resumePositionMs: Long = 0L,
    @SerialName("chapter_id") val chapterId: String = "",
    @SerialName("chapter_index") val chapterIndex: Int = 0,
    @SerialName("chapter_title") val chapterTitle: String = "",
    @SerialName("chapter_speaker") val chapterSpeaker: String = "",
    @SerialName("chapter_excerpt") val chapterExcerpt: String = "",
    @SerialName("user_utterance") val userUtterance: String = "",
    @SerialName("created_at_ms") val createdAtMs: Long = 0L,
)

@Serializable
data class BriefingPlaybackDto(
    @SerialName("kind") val kind: String = "idle",
    @SerialName("position_ms") val positionMs: Long = 0L,
    @SerialName("chapter_index") val chapterIndex: Int = 0,
    @SerialName("playback_rate") val playbackRate: Double = 1.0,
    @SerialName("reason") val reason: String = "",
    @SerialName("started_at_ms") val startedAtMs: Long = 0L,
    @SerialName("handoff") val handoff: BriefingBargeInHandoffDto? = null,
)

@Serializable
data class BriefingSessionDto(
    @SerialName("manifest") val manifest: BriefingManifestDto = BriefingManifestDto(),
    @SerialName("playback") val playback: BriefingPlaybackDto = BriefingPlaybackDto(),
)

@Serializable
data class BriefingLatestResponseDto(
    @SerialName("context") val context: BriefingContextDto? = null,
    @SerialName("session") val session: BriefingSessionDto? = null,
    @SerialName("host_offline") val hostOffline: Boolean = false,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class BriefingGenerateResponseDto(
    @SerialName("context") val context: BriefingContextDto? = null,
    @SerialName("session") val session: BriefingSessionDto = BriefingSessionDto(),
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class BriefingChapterAudioDto(
    @SerialName("briefing_id") val briefingId: String = "",
    @SerialName("chapter_index") val chapterIndex: Int = 0,
    @SerialName("path") val path: String = "",
    @SerialName("mime") val mime: String = "audio/wav",
    @SerialName("bytes") val bytes: Long = 0L,
    @SerialName("cached") val cached: Boolean = false,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class BriefingControlResponseDto(
    @SerialName("playback") val playback: BriefingPlaybackDto = BriefingPlaybackDto(),
    @SerialName("handoff") val handoff: BriefingBargeInHandoffDto? = null,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class BriefingBargeInResponseDto(
    @SerialName("room_id") val roomId: String = "",
    @SerialName("message_id") val messageId: String = "",
    @SerialName("run_id") val runId: String = "",
    @SerialName("acknowledgement_text") val acknowledgementText: String = "",
    @SerialName("utterance") val utterance: String = "",
    @SerialName("chapter_title") val chapterTitle: String = "",
    @SerialName("audio_path") val audioPath: String = "",
    @SerialName("content_type") val contentType: String = "",
    @SerialName("demo") val demo: Boolean = false,
)

// --- QuickTalk DTOs ---

@Serializable
data class QuickTalkTranscribeResponseDto(
    @SerialName("transcript") val transcript: String = "",
    @SerialName("duration_ms") val durationMs: Long = 0L,
    @SerialName("language") val language: String = "",
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class QuickTalkSubmitResponseDto(
    @SerialName("status") val status: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("message_id") val messageId: String = "",
    @SerialName("run_id") val runId: String = "",
    @SerialName("reply_text") val replyText: String = "",
    @SerialName("friendly_status_message") val friendlyStatusMessage: String = "",
    @SerialName("audio_path") val audioPath: String = "",
    @SerialName("content_type") val contentType: String = "",
    @SerialName("offline_queued") val offlineQueued: Boolean = false,
    @SerialName("pending_count") val pendingCount: Int = 0,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class QuickTalkPendingItemDto(
    @SerialName("idempotency_key") val idempotencyKey: String = "",
    @SerialName("utterance") val utterance: String = "",
    @SerialName("source") val source: String = "mobile",
    @SerialName("queued_at") val queuedAt: String = "",
)

@Serializable
data class QuickTalkPendingResponseDto(
    @SerialName("items") val items: List<QuickTalkPendingItemDto> = emptyList(),
    @SerialName("count") val count: Int = 0,
    @SerialName("can_flush") val canFlush: Boolean = false,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class QuickTalkFlushResponseDto(
    @SerialName("flushed") val flushed: Int = 0,
    @SerialName("remaining") val remaining: Int = 0,
    @SerialName("items") val items: List<QuickTalkPendingItemDto> = emptyList(),
    @SerialName("demo") val demo: Boolean = false,
)

// --- Pinned Widget Cards DTOs ---

enum class PinnedWidgetSizePreset(val wire: String) {
    COMPACT("compact"),
    MEDIUM("medium"),
    WIDE("wide");

    companion object {
        fun fromWire(raw: String?): PinnedWidgetSizePreset = when (raw?.trim()?.lowercase(Locale.US)) {
            "compact" -> COMPACT
            "wide" -> WIDE
            else -> MEDIUM
        }
    }
}

enum class PinnedWidgetMetricTone(val wire: String) {
    NEUTRAL("neutral"),
    POSITIVE("positive"),
    WARNING("warning"),
    DANGER("danger");

    companion object {
        fun fromWire(raw: String?): PinnedWidgetMetricTone = when (raw?.trim()?.lowercase(Locale.US)) {
            "positive" -> POSITIVE
            "warning" -> WARNING
            "danger" -> DANGER
            else -> NEUTRAL
        }
    }
}

enum class PinnedCardsFilter {
    ALL,
    DESKTOP,
}

@Serializable
data class PinnedWidgetMetricDto(
    @SerialName("label") val label: String = "",
    @SerialName("value") val value: String = "",
    @SerialName("tone") val tone: String = "neutral",
) {
    val resolvedTone: PinnedWidgetMetricTone
        get() = PinnedWidgetMetricTone.fromWire(tone)
}

@Serializable
data class CommuteSettings(
    val days: Int,
    val seconds: Int,
    @SerialName("room_ids") val roomIds: List<String>,
)

@Serializable
data class CommuteOutline(
    val outline: List<String>,
    @SerialName("outline_id") val outlineId: String,
    @SerialName("audio_base64") val audio: String? = null,
)

@Serializable
data class PinnedWidgetSummaryDto(
    val briefing: CommuteSettings? = null,
    @SerialName("headline") val headline: String = "",
    @SerialName("metrics") val metrics: List<PinnedWidgetMetricDto> = emptyList(),
    @SerialName("updated_label") val updatedLabel: String = "",
)

@Serializable
data class PinnedWidgetDto(
    @SerialName("id") val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("owner_actor_id") val ownerActorId: String = "",
    @SerialName("source_room_id") val sourceRoomId: String = "",
    @SerialName("source_message_id") val sourceMessageId: String = "",
    @SerialName("title") val title: String = "",
    @SerialName("plain_fallback") val plainFallback: String = "",
    @SerialName("summary_json") val summary: PinnedWidgetSummaryDto = PinnedWidgetSummaryDto(),
    @SerialName("size_preset") val sizePreset: String = "medium",
    @SerialName("desktop_pinned") val desktopPinned: Boolean = false,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val resolvedSizePreset: PinnedWidgetSizePreset
        get() = PinnedWidgetSizePreset.fromWire(sizePreset)
}

@Serializable
data class PinnedWidgetListResponseDto(
    @SerialName("items") val items: List<PinnedWidgetDto> = emptyList(),
    @SerialName("max_widgets") val maxWidgets: Int = 20,
    @SerialName("max_desktop_pinned") val maxDesktopPinned: Int = 3,
    @SerialName("desktop_pinned_count") val desktopPinnedCount: Int = 0,
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class PinnedWidgetMutationResponseDto(
    @SerialName("widget") val widget: PinnedWidgetDto = PinnedWidgetDto(),
    @SerialName("list") val list: PinnedWidgetListResponseDto = PinnedWidgetListResponseDto(),
    @SerialName("demo") val demo: Boolean = false,
)

@Serializable
data class PinnedWidgetDeleteResponseDto(
    @SerialName("deleted_id") val deletedId: String = "",
    @SerialName("list") val list: PinnedWidgetListResponseDto = PinnedWidgetListResponseDto(),
    @SerialName("demo") val demo: Boolean = false,
)

// --- Pure Companion Surfaces Helpers (JVM-testable) ---

object BriefingPlaybackHelpers {
    val PLAYBACK_RATES: List<Float> = listOf(1.0f, 1.25f, 1.5f, 2.0f, 0.75f)
    const val PREVIOUS_RESTART_THRESHOLD_MS: Long = 3_000L

    fun clampPlaybackRate(rate: Float): Float {
        if (!rate.isFinite() || rate <= 0f) return 1.0f
        return rate.coerceIn(0.75f, 2.0f)
    }

    fun nextPlaybackRate(current: Float): Float {
        val safe = clampPlaybackRate(current)
        val idx = PLAYBACK_RATES.indexOfFirst { abs(it - safe) < 0.05f }
        return if (idx >= 0) {
            PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.size]
        } else {
            1.25f
        }
    }

    fun formatPlaybackRate(rate: Float): String {
        val safe = clampPlaybackRate(rate)
        val rounded = safe.roundToInt().toFloat()
        return if (abs(safe - rounded) < 0.01f) {
            String.format(Locale.US, "%.1fx", safe)
        } else {
            val formatted = String.format(Locale.US, "%.2f", safe).trimEnd('0').trimEnd('.')
            "${formatted}x"
        }
    }

    fun formatDurationClock(ms: Long): String {
        val clamped = ms.coerceAtLeast(0L)
        val totalSec = clamped / 1000L
        val mins = totalSec / 60L
        val secs = totalSec % 60L
        return String.format(Locale.US, "%02d:%02d", mins, secs)
    }

    /**
     * Returns the target chapter index when pressing Previous:
     * if more than 3 seconds into the active chapter (or already at chapter 0),
     * stays on the current chapter so the caller restarts it from 0;
     * otherwise moves to currentIndex - 1.
     */
    fun resolvePreviousChapterIndex(
        currentIndex: Int,
        chapterPositionMs: Long,
        totalChapters: Int,
    ): Int {
        if (totalChapters <= 0) return 0
        val clamped = currentIndex.coerceIn(0, totalChapters - 1)
        if (chapterPositionMs > PREVIOUS_RESTART_THRESHOLD_MS || clamped == 0) {
            return clamped
        }
        return clamped - 1
    }

    /**
     * Returns the next chapter index, or null when already on the last chapter.
     */
    fun resolveNextChapterIndex(currentIndex: Int, totalChapters: Int): Int? {
        if (totalChapters <= 0) return null
        val next = currentIndex + 1
        return if (next in 0 until totalChapters) next else null
    }

    fun buildChapterSummaryMarkdown(
        manifest: BriefingManifestDto,
        activeChapterIndex: Int,
    ): String {
        val chapter = manifest.chapters.getOrNull(activeChapterIndex)
            ?: manifest.chapters.firstOrNull()
        if (chapter != null && chapter.text.isNotBlank()) {
            return chapter.text.trim()
        }
        if (manifest.chapters.isEmpty()) return ""
        return manifest.chapters.joinToString("\n\n") { ch ->
            buildString {
                if (ch.title.isNotBlank()) append("**").append(ch.title).append("**\n")
                append(ch.text.trim())
            }
        }
    }
}

object PinnedCardsHelpers {
    fun filterWidgets(
        items: List<PinnedWidgetDto>,
        filter: PinnedCardsFilter,
        query: String = "",
    ): List<PinnedWidgetDto> {
        val trimmed = query.trim().lowercase(Locale.US)
        return items.filter { card ->
            val matchesFilter = when (filter) {
                PinnedCardsFilter.ALL -> true
                PinnedCardsFilter.DESKTOP -> card.desktopPinned
            }
            if (!matchesFilter) return@filter false
            if (trimmed.isEmpty()) return@filter true
            card.title.lowercase(Locale.US).contains(trimmed) ||
                card.summary.headline.lowercase(Locale.US).contains(trimmed) ||
                card.plainFallback.lowercase(Locale.US).contains(trimmed) ||
                card.summary.metrics.any { m ->
                    m.label.lowercase(Locale.US).contains(trimmed) ||
                        m.value.lowercase(Locale.US).contains(trimmed)
                }
        }
    }

    fun canEnableDesktopPin(
        editingCard: PinnedWidgetDto?,
        currentDesktopCount: Int,
        maxDesktop: Int,
    ): Boolean {
        val ceiling = if (maxDesktop > 0) maxDesktop else 3
        if (editingCard != null && editingCard.desktopPinned) return true
        return currentDesktopCount < ceiling
    }

    fun metricColumnsForPreset(preset: PinnedWidgetSizePreset, metricCount: Int): Int = when {
        metricCount <= 1 -> 1
        preset == PinnedWidgetSizePreset.WIDE && metricCount >= 3 -> 3
        else -> 2
    }
}
