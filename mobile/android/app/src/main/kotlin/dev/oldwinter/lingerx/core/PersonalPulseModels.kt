package dev.oldwinter.lingerx.core

import androidx.annotation.StringRes
import dev.oldwinter.lingerx.R
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale

// --- Personal Pulse v2 CoreBridge DTOs (aligned with mobile/corebridge/personal_pulse_actions.go) ---

@Serializable
data class PersonalIdeaEvidenceItemDto(
    val label: String = "",
    val kind: String = "",
    val ref: String = "",
    val date: String = "",
)

@Serializable
data class PersonalMomentProofDto(
    val label: String = "",
    val status: String = "",
    val digest: String = "",
    val detail: String = "",
)

@Serializable
data class PersonalMomentRecommendedActionDto(
    val label: String = "",
    @SerialName("action_kind") val actionKind: String = "",
    @SerialName("route_path") val routePath: String = "",
    @SerialName("run_prompt") val runPrompt: String = "",
)

@Serializable
data class PersonalMomentItemDto(
    val key: String = "",
    val category: String = "",
    val kind: String = "",
    val title: String = "",
    val summary: String = "",
    val timestamp: String = "",
    @SerialName("source_label") val sourceLabel: String = "",
    @SerialName("source_ref") val sourceRef: String = "",
    @SerialName("route_path") val routePath: String = "",
    val proof: PersonalMomentProofDto? = null,
    @SerialName("feedback_action") val feedbackAction: String = "",
    @SerialName("feedback_rule_id") val feedbackRuleId: String = "",
    @SerialName("is_new") val isNew: Boolean = false,
    @SerialName("snoozed_until") val snoozedUntil: String = "",
    val muted: Boolean = false,
    @SerialName("priority_score") val priorityScore: Int = 0,
    @SerialName("goal_id") val goalId: String = "",
    @SerialName("evidence_refs") val evidenceRefs: List<PersonalIdeaEvidenceItemDto> = emptyList(),
    @SerialName("recommended_action") val recommendedAction: PersonalMomentRecommendedActionDto? = null,
    @SerialName("topic_signature") val topicSignature: String = "",
)

@Serializable
data class PersonalMomentsFocusPriorityDto(
    val rank: Int = 1,
    val kind: String = "",
    val title: String = "",
    val subtitle: String = "",
    @SerialName("status_label") val statusLabel: String = "",
    @SerialName("route_path") val routePath: String = "",
)

@Serializable
data class PersonalMomentsDreamingRuleDto(
    val id: String = "",
    val text: String = "",
    val status: String = "",
    val source: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class PersonalMomentsMetricsDto(
    @SerialName("active_goals") val activeGoals: Int = 0,
    @SerialName("locked_contracts") val lockedContracts: Int = 0,
    @SerialName("verified_checkpoints") val verifiedCheckpoints: Int = 0,
    @SerialName("fresh_ideas") val freshIdeas: Int = 0,
    @SerialName("completed_work_items") val completedWorkItems: Int = 0,
    @SerialName("active_proactive_rules") val activeProactiveRules: Int = 0,
)

@Serializable
data class PersonalMomentsEditionResponseDto(
    @SerialName("edition_slot") val editionSlot: String = "morning",
    @SerialName("reference_day") val referenceDay: String = "",
    @SerialName("generated_at") val generatedAt: String = "",
    val headline: String = "",
    @SerialName("summary_narration") val summaryNarration: String = "",
    val metrics: PersonalMomentsMetricsDto = PersonalMomentsMetricsDto(),
    @SerialName("focus_priorities") val focusPriorities: List<PersonalMomentsFocusPriorityDto> = emptyList(),
    val moments: List<PersonalMomentItemDto> = emptyList(),
    @SerialName("dreaming_rules") val dreamingRules: List<PersonalMomentsDreamingRuleDto> = emptyList(),
    @SerialName("last_seen_at") val lastSeenAt: String = "",
    @SerialName("hidden_count") val hiddenCount: Int = 0,
    @SerialName("new_count") val newCount: Int = 0,
    @SerialName("clues_count") val cluesCount: Int = 0,
    val locale: String = "",
    @SerialName("synthesis_mode") val synthesisMode: String = "",
    val highlights: List<String> = emptyList(),
    @SerialName("generation_source") val generationSource: String = "",
    val generating: Boolean = false,
    @SerialName("model_name") val modelName: String = "",
    @SerialName("curated_count") val curatedCount: Int = 0,
    @SerialName("overflow_moments") val overflowMoments: List<PersonalMomentItemDto> = emptyList(),
)

@Serializable
data class PersonalMomentFeedbackResponseDto(
    @SerialName("moment_key") val momentKey: String = "",
    val action: String = "",
    @SerialName("applied_rule_id") val appliedRuleId: String = "",
    @SerialName("applied_rule_text") val appliedRuleText: String = "",
    @SerialName("recorded_clue") val recordedClue: Boolean = false,
    @SerialName("snoozed_until") val snoozedUntil: String = "",
    val muted: Boolean = false,
    @SerialName("saved_to_pocket_note") val savedToPocketNote: Boolean = false,
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class PersonalPulseCurationDto(
    @SerialName("focus_prompt") val focusPrompt: String = "",
    @SerialName("muted_topics") val mutedTopics: List<String> = emptyList(),
    @SerialName("auto_nightly_enabled") val autoNightlyEnabled: Boolean = true,
    @SerialName("local_morning_hour") val localMorningHour: Int = 7,
    val timezone: String = "UTC",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class PersonalIdeaDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("owner_actor_id") val ownerActorId: String = "",
    @SerialName("source_key") val sourceKey: String = "",
    @SerialName("origin_kind") val originKind: String = "manual",
    val status: String = "fresh",
    val title: String = "",
    val summary: String = "",
    @SerialName("why_now") val whyNow: String = "",
    @SerialName("suggested_first_step") val suggestedFirstStep: String = "",
    val evidence: List<PersonalIdeaEvidenceItemDto> = emptyList(),
    val tags: List<String> = emptyList(),
    val confidence: Int = 0,
    @SerialName("promoted_goal_id") val promotedGoalId: String = "",
    @SerialName("last_run_room_id") val lastRunRoomId: String = "",
    val locale: String = "",
    @SerialName("suggestion_category") val suggestionCategory: String = "manual",
    @SerialName("run_prompt") val runPrompt: String = "",
    @SerialName("topic_signature") val topicSignature: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class PersonalPulseBriefDto(
    val edition: PersonalMomentsEditionResponseDto = PersonalMomentsEditionResponseDto(),
    val curation: PersonalPulseCurationDto? = null,
    @SerialName("curation_loaded") val curationLoaded: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class PersonalPulseSeenDto(
    @SerialName("last_seen_at") val lastSeenAt: String = "",
    val demo: Boolean = false,
)

@Serializable
data class PersonalPulseFeedbackResultDto(
    val result: PersonalMomentFeedbackResponseDto = PersonalMomentFeedbackResponseDto(),
    val demo: Boolean = false,
)

@Serializable
data class PersonalPulsePreferencesDto(
    val curation: PersonalPulseCurationDto = PersonalPulseCurationDto(),
    val demo: Boolean = false,
)

@Serializable
data class PersonalPulseIdeaResultDto(
    val idea: PersonalIdeaDto = PersonalIdeaDto(),
    val demo: Boolean = false,
)

// --- Domain Helpers & UI State ---

enum class PersonalPulseCategoryFilter(val wireValue: String) {
    ALL("all"),
    NEEDS_YOU("needs_you"),
    GOAL_PROOF("goal_proof"),
    AGENT_WORK("agent_work"),
    REFLECTIONS("reflections"),
}

enum class PersonalPulseFeedbackKind(val wireValue: String) {
    GOT_IT("acknowledge"),
    SNOOZE_8H("follow_up_later"),
    SAVE_TO_POCKET("keep_note"),
    LESS_LIKE_THIS("stay_silent"),
}

data class PersonalPulseUndoBanner(
    val moment: PersonalMomentItemDto,
    val action: PersonalPulseFeedbackKind,
    val fromOverflow: Boolean = false,
    @param:StringRes val messageRes: Int,
    val canUndo: Boolean = true,
    val token: Long = 0L,
    val committedAfterSeq: Long = 0L,
    val editionDate: String = "",
)

data class PersonalPulsePreferencesPatch(
    val focusPrompt: String? = null,
    val mutedTopics: List<String>? = null,
    val autoNightlyEnabled: Boolean? = null,
    val localMorningHour: Int? = null,
    val timezone: String? = null,
)

/**
 * Per-field dirty-tracked draft for the Brief Preferences sheet.
 * Untouched fields continuously sync from the latest live [PersonalPulseCurationDto],
 * and [toPatch] emits ONLY user-dirtied fields so background updates (such as newly
 * added muted topics or server timezone) are never erased by a partial edit.
 */
data class PersonalPulsePreferencesDraft(
    val hydrated: Boolean = false,
    val focusPrompt: String = "",
    val mutedTopics: List<String> = emptyList(),
    val autoNightlyEnabled: Boolean = true,
    val localMorningHour: Int = PersonalPulseValidation.DEFAULT_MORNING_HOUR,
    val focusDirty: Boolean = false,
    val mutedTopicsDirty: Boolean = false,
    val autoNightlyDirty: Boolean = false,
    val morningHourDirty: Boolean = false,
) {
    fun syncedWithLive(curation: PersonalPulseCurationDto): PersonalPulsePreferencesDraft = copy(
        hydrated = true,
        focusPrompt = if (focusDirty) focusPrompt else curation.focusPrompt,
        mutedTopics = if (mutedTopicsDirty) mutedTopics else curation.mutedTopics,
        autoNightlyEnabled = if (autoNightlyDirty) autoNightlyEnabled else curation.autoNightlyEnabled,
        localMorningHour = if (morningHourDirty) {
            localMorningHour
        } else {
            PersonalPulseValidation.clampMorningHour(curation.localMorningHour)
        },
    )

    fun withFocusPrompt(value: String): PersonalPulsePreferencesDraft = copy(
        focusPrompt = value,
        focusDirty = true,
    )

    fun withAutoNightly(value: Boolean): PersonalPulsePreferencesDraft = copy(
        autoNightlyEnabled = value,
        autoNightlyDirty = true,
    )

    fun withMorningHour(hour: Int): PersonalPulsePreferencesDraft = copy(
        localMorningHour = PersonalPulseValidation.clampMorningHour(hour),
        morningHourDirty = true,
    )

    fun withoutMutedTopic(topic: String): PersonalPulsePreferencesDraft = copy(
        mutedTopics = mutedTopics.filterNot { it == topic },
        mutedTopicsDirty = true,
    )

    fun toPatch(): PersonalPulsePreferencesPatch = PersonalPulsePreferencesPatch(
        focusPrompt = if (focusDirty) focusPrompt else null,
        mutedTopics = if (mutedTopicsDirty) mutedTopics else null,
        autoNightlyEnabled = if (autoNightlyDirty) autoNightlyEnabled else null,
        localMorningHour = if (morningHourDirty) localMorningHour else null,
    )
}

data class PersonalPulseUiState(
    val hostEpoch: Long = 0L,
    val loading: Boolean = false,
    val isRefreshing: Boolean = false,
    val generatingPollingActive: Boolean = false,
    val generatingPollExhausted: Boolean = false,
    val loaded: Boolean = false,
    val demo: Boolean = false,
    val offline: Boolean = false,
    val category: PersonalPulseCategoryFilter = PersonalPulseCategoryFilter.ALL,
    val edition: PersonalMomentsEditionResponseDto? = null,
    val curation: PersonalPulseCurationDto? = null,
    val curationLoaded: Boolean = false,
    val curationLoading: Boolean = false,
    @param:StringRes val curationLoadErrorRes: Int? = null,
    val pendingFeedbackKeys: Set<String> = emptySet(),
    val acknowledgedKeys: Set<String> = emptySet(),
    val savedPocketKeys: Set<String> = emptySet(),
    val undoBanner: PersonalPulseUndoBanner? = null,
    val undoing: Boolean = false,
    val savingPreferences: Boolean = false,
    val savingIdea: Boolean = false,
    val overflowExpanded: Boolean = false,
    @param:StringRes val errorRes: Int? = null,
    @param:StringRes val prefsErrorRes: Int? = null,
    @param:StringRes val ideaErrorRes: Int? = null,
)

object PersonalPulseValidation {
    const val FOCUS_PROMPT_MAX_CODE_POINTS = 400
    const val IDEA_TITLE_MAX_CODE_POINTS = 140
    const val IDEA_SUMMARY_MAX_CODE_POINTS = 600
    const val DEFAULT_MORNING_HOUR = 7
    const val SNOOZE_HOURS_DEFAULT = 8

    fun countCodePoints(text: String): Int = text.codePointCount(0, text.length)

    fun matchesCategory(moment: PersonalMomentItemDto, filter: PersonalPulseCategoryFilter): Boolean =
        filter == PersonalPulseCategoryFilter.ALL || moment.category == filter.wireValue

    fun clampMorningHour(hour: Int): Int = hour.coerceIn(0, 23)

    fun formatMorningHour(hour: Int): String =
        String.format(Locale.US, "%02d:00", clampMorningHour(hour))

    fun normalizeMutedTopics(topics: List<String>): List<String> {
        val seen = HashSet<String>()
        val out = ArrayList<String>()
        for (raw in topics) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val key = trimmed.lowercase(Locale.ROOT)
            if (seen.add(key)) {
                out.add(trimmed)
                if (out.size >= 32) break
            }
        }
        return out
    }

    /**
     * Resolves an untrusted CoreBridge or network error strictly through
     * [BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK] so raw backend text, tokens,
     * JSON payloads, URLs, or IPs never surface in UI state or toasts.
     */
    @StringRes
    fun resolveSafeErrorRes(
        rawMessage: String?,
        rawCode: String?,
        @StringRes fallbackRes: Int,
    ): Int {
        fun mapDetail(kind: OfflineBannerDetailKind): Int = when (kind) {
            OfflineBannerDetailKind.TIMEOUT -> R.string.offline_workspace_banner_detail_timeout
            OfflineBannerDetailKind.DNS_UNREACHABLE -> R.string.offline_workspace_banner_detail_dns_unreachable
            OfflineBannerDetailKind.TLS_ERROR -> R.string.offline_workspace_banner_detail_tls_error
            OfflineBannerDetailKind.AUTH_REQUIRED -> R.string.offline_workspace_banner_detail_auth_required
            OfflineBannerDetailKind.CONNECTION_REFUSED -> R.string.offline_workspace_banner_detail_connection_refused
            OfflineBannerDetailKind.NETWORK_OFFLINE -> R.string.offline_workspace_banner_detail_network_offline
            OfflineBannerDetailKind.RELAY_DISCONNECTED -> R.string.offline_workspace_banner_detail_relay_disconnected
            OfflineBannerDetailKind.NONE -> fallbackRes
        }

        val cleanCode = rawCode?.trim().orEmpty()
        if (cleanCode.isNotEmpty()) {
            val codeContent = resolveBannerToastContent(
                rawBannerError = "$cleanCode:",
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            )
            if (codeContent is BannerToastContent.LocalizedDetail && codeContent.kind != OfflineBannerDetailKind.NONE) {
                return mapDetail(codeContent.kind)
            }
        }
        return when (
            val msgContent = resolveBannerToastContent(
                rawBannerError = rawMessage,
                origin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
            )
        ) {
            is BannerToastContent.LocalizedDetail -> mapDetail(msgContent.kind)
            BannerToastContent.GenericFallback, is BannerToastContent.SafeText, null -> fallbackRes
        }
    }
}
