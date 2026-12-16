package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.YearMonth
import java.util.Base64

@Serializable
data class RoutineWebhookProvisioningSummaryDto(
    val provider: String = "",
    val target: String = "",
    val status: String = "",
    val hint: String = "",
)

@Serializable
data class RoutineWebhookOptionDto(
    val id: String = "",
    val name: String = "",
    val adapter: String = "",
    val enabled: Boolean = true,
)

@Serializable
data class WorkRoutineWebhooksResultDto(
    val items: List<RoutineWebhookOptionDto> = emptyList(),
)

enum class RoutineWebhooksLoadState {
    IDLE,
    LOADING,
    LOADED,
    UNAVAILABLE_PAIRED,
    FAILED,
}

enum class RoutineExternalDeliveryStatus(val apiValue: String) {
    PENDING("pending"),
    DELIVERED("delivered"),
    FAILED("failed"),
    BLOCKED_AIRGAP("blocked_airgap"),
    BLOCKED_FORBIDDEN("blocked_forbidden"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineExternalDeliveryStatus? {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty()) return null
            return entries.firstOrNull { it != UNKNOWN && it.apiValue.equals(trimmed, ignoreCase = true) }
                ?: UNKNOWN
        }
    }
}

// --- Persistent Event Listener Rules (P2) ---

data class RoutineEventSourceSpec(
    val source: String,
    val events: List<String>,
    val supportsIn: Boolean = false,
    val supportsFromExcept: Boolean = true,
    val supportsLabel: Boolean = false,
    val supportsProject: Boolean = false,
    val supportsWebhookId: Boolean = false,
)

data class RoutineEventRuleDraft(
    val source: String = "slack",
    val event: String = "message",
    val inItems: List<String> = emptyList(),
    val fromItems: List<String> = emptyList(),
    val exceptItems: List<String> = emptyList(),
    val inTextOverride: String? = null,
    val fromTextOverride: String? = null,
    val exceptTextOverride: String? = null,
    val subject: String = "",
    val contains: String = "",
    val savedContainsRaw: String? = null,
    val label: String = "",
    val project: String = "",
    val on: String = "",
    val webhookId: String = "",
    val extraFields: Map<String, JsonElement> = emptyMap(),
) {
    val displayInText: String get() = inTextOverride ?: inItems.joinToString(", ")
    val displayFromText: String get() = fromTextOverride ?: fromItems.joinToString(", ")
    val displayExceptText: String get() = exceptTextOverride ?: exceptItems.joinToString(", ")

    fun effectiveInItems(stripHash: Boolean = source.equals("slack", ignoreCase = true)): List<String> =
        if (inTextOverride != null) RoutineEventListenerCodec.parseList(inTextOverride, stripHash = stripHash) else inItems

    fun effectiveFromItems(): List<String> =
        if (fromTextOverride != null) RoutineEventListenerCodec.parseList(fromTextOverride) else fromItems

    fun effectiveExceptItems(): List<String> =
        if (exceptTextOverride != null) RoutineEventListenerCodec.parseList(exceptTextOverride) else exceptItems
}

object RoutineEventListenerCodec {
    const val MAX_RULES = 8
    const val MAX_LIST_ITEMS = 16

    private val knownRuleKeys = setOf(
        "source",
        "event",
        "in",
        "from",
        "except",
        "subject",
        "contains",
        "label",
        "project",
        "on",
        "webhook_id",
    )

    val SOURCES: List<RoutineEventSourceSpec> = listOf(
        RoutineEventSourceSpec(
            source = "slack",
            events = listOf("message", "mention", "reaction"),
            supportsIn = true,
            supportsFromExcept = true,
        ),
        RoutineEventSourceSpec(
            source = "linear",
            events = listOf(
                "assigned",
                "mentioned",
                "issue_created",
                "issue_moved",
                "issue_updated",
                "issue_removed",
                "comment_created",
                "comment_updated",
                "comment_removed",
            ),
            supportsIn = true,
            supportsFromExcept = true,
            supportsLabel = true,
            supportsProject = true,
        ),
        RoutineEventSourceSpec(
            source = "github",
            events = listOf(
                "workflow_finished",
                "ci_failed",
                "ci_passed",
                "ci_finished",
                "pr_opened",
                "pr_merged",
                "pr_closed",
                "pr_ready",
                "pr_pushed",
                "pr_conflicted",
                "review",
                "review_comment",
                "review_requested",
                "comment",
                "issue_opened",
                "issue_closed",
                "labeled",
                "mentioned",
                "assigned",
                "deploy_finished",
                "security_alert",
            ),
            supportsIn = true,
            supportsFromExcept = true,
            supportsLabel = true,
        ),
        RoutineEventSourceSpec(
            source = "webhook",
            events = listOf("call"),
            supportsIn = false,
            supportsFromExcept = false,
            supportsWebhookId = true,
        ),
        RoutineEventSourceSpec(
            source = "gmail",
            events = listOf("new_mail"),
            supportsFromExcept = true,
        ),
        RoutineEventSourceSpec(
            source = "outlook",
            events = listOf("new_mail"),
            supportsFromExcept = true,
        ),
        RoutineEventSourceSpec(
            source = "feishu_mail",
            events = listOf("new_mail"),
            supportsFromExcept = true,
        ),
        RoutineEventSourceSpec(
            source = "calendar",
            events = listOf("created", "updated", "cancelled"),
            supportsFromExcept = true,
        ),
    )

    fun sourceSpec(source: String): RoutineEventSourceSpec? =
        SOURCES.firstOrNull { it.source.equals(source.trim(), ignoreCase = true) }

    fun defaultRule(source: String = "slack"): RoutineEventRuleDraft {
        val spec = sourceSpec(source) ?: SOURCES.first()
        return RoutineEventRuleDraft(source = spec.source, event = spec.events.first())
    }

    fun parseList(raw: String, stripHash: Boolean = false): List<String> = raw
        .split(',', '\n')
        .map { part ->
            val trimmed = part.trim()
            val cleaned = if (stripHash) trimmed.trimStart('#').trim() else trimmed
            cleaned
        }
        .filter { it.isNotEmpty() }
        .distinct()

    private const val MAX_EVENT_RULE_SCOPE_RUNES = 200
    private val githubRepoSegmentRegex = Regex("^[a-z0-9](?:[a-z0-9._-]{0,99})$", RegexOption.IGNORE_CASE)
    private val redactedMarkerRegex = Regex("""\[redacted(?:-path)?\]""", RegexOption.IGNORE_CASE)

    fun containsRedactedMarker(raw: String?): Boolean =
        !raw.isNullOrEmpty() && redactedMarkerRegex.containsMatchIn(raw)

    /**
     * Stored event-rule filter contract mirroring TeamHub `reminder/event_rules.go:451-459`:
     * accepts any nonempty two-part `owner/repo` scope (including `org/.github`) up to 200 runes
     * with no whitespace or control characters.
     */
    fun isValidGitHubFilterRepoScope(raw: String): Boolean {
        val cleaned = raw.trim().lowercase()
        if (cleaned.isEmpty() ||
            cleaned.codePointCount(0, cleaned.length) > MAX_EVENT_RULE_SCOPE_RUNES ||
            cleaned.any { it.isWhitespace() || it.isISOControl() }
        ) {
            return false
        }
        val parts = cleaned.split('/')
        return parts.size == 2 && parts[0].isNotEmpty() && parts[1].isNotEmpty()
    }

    /**
     * Stricter GitHub `owner/repo` grammar mirroring TeamHub `webhook/oauth_provision.go:183-199`
     * used strictly to determine OAuth automatic webhook provisioning eligibility.
     */
    fun isValidGitHubRepoScope(raw: String): Boolean {
        val cleaned = raw.trim().lowercase()
        val slashIdx = cleaned.indexOf('/')
        if (slashIdx <= 0 || slashIdx == cleaned.lastIndex) return false
        val owner = cleaned.substring(0, slashIdx)
        val repo = cleaned.substring(slashIdx + 1)
        if (repo.contains('/')) return false
        return githubRepoSegmentRegex.matches(owner) &&
            githubRepoSegmentRegex.matches(repo) &&
            !RoutineExternalTargetCodec.containsSensitiveValue(cleaned)
    }

    fun hasRedactedJson(rules: List<JsonObject>): Boolean =
        rules.any { containsRedactedElement(it) }

    fun hasRedactedDrafts(rules: List<RoutineEventRuleDraft>): Boolean = rules.any { r ->
        listOf(
            r.source,
            r.event,
            r.inTextOverride.orEmpty(),
            r.fromTextOverride.orEmpty(),
            r.exceptTextOverride.orEmpty(),
            r.subject,
            r.contains,
            r.label,
            r.project,
            r.on,
            r.webhookId,
        ).any { containsRedactedMarker(it) } ||
            r.inItems.any { containsRedactedMarker(it) } ||
            r.fromItems.any { containsRedactedMarker(it) } ||
            r.exceptItems.any { containsRedactedMarker(it) } ||
            containsRedactedMarker(r.savedContainsRaw) ||
            r.extraFields.entries.any { (k, v) -> containsRedactedMarker(k) || containsRedactedElement(v) }
    }

    private fun containsRedactedElement(el: JsonElement): Boolean = when (el) {
        is JsonPrimitive -> containsRedactedMarker(el.contentOrNull)
        is JsonArray -> el.any { containsRedactedElement(it) }
        is JsonObject -> el.entries.any { (k, v) -> containsRedactedMarker(k) || containsRedactedElement(v) }
    }

    fun fromJsonList(rules: List<JsonObject>): List<RoutineEventRuleDraft> = rules.map { obj ->
        val src = obj["source"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase().orEmpty().ifEmpty { "slack" }
        val evt = obj["event"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase().orEmpty().ifEmpty {
            sourceSpec(src)?.events?.firstOrNull() ?: "message"
        }
        val inList = stringListOf(obj["in"])
        val fromList = stringListOf(obj["from"])
        val exceptList = stringListOf(obj["except"])
        val rawContains = obj["contains"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val extra = obj.filterKeys { it !in knownRuleKeys }
        RoutineEventRuleDraft(
            source = src,
            event = evt,
            inItems = inList,
            fromItems = fromList,
            exceptItems = exceptList,
            subject = obj["subject"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
            contains = "",
            savedContainsRaw = rawContains.takeIf { it.isNotEmpty() },
            label = obj["label"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
            project = obj["project"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
            on = obj["on"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase().orEmpty(),
            webhookId = obj["webhook_id"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
            extraFields = extra,
        )
    }

    fun toJsonList(rules: List<RoutineEventRuleDraft>): List<JsonObject> = rules.map { r ->
        val src = r.source.trim().lowercase()
        val evt = r.event.trim().lowercase()
        val inList = r.effectiveInItems(stripHash = src == "slack")
        val fromList = r.effectiveFromItems()
        val exceptList = r.effectiveExceptItems()
        val effectiveContains = r.contains.trim().ifEmpty { r.savedContainsRaw?.trim().orEmpty() }
        buildJsonObject {
            r.extraFields.forEach { (k, v) ->
                if (k !in knownRuleKeys) put(k, v)
            }
            put("source", src)
            put("event", evt)
            if (inList.isNotEmpty()) put("in", JsonArray(inList.map { JsonPrimitive(it) }))
            if (fromList.isNotEmpty()) put("from", JsonArray(fromList.map { JsonPrimitive(it) }))
            if (exceptList.isNotEmpty()) put("except", JsonArray(exceptList.map { JsonPrimitive(it) }))
            r.subject.trim().takeIf { it.isNotEmpty() }?.let { put("subject", it) }
            effectiveContains.takeIf { it.isNotEmpty() }?.let { put("contains", it) }
            r.label.trim().takeIf { it.isNotEmpty() }?.let { put("label", it) }
            r.project.trim().takeIf { it.isNotEmpty() }?.let { put("project", it) }
            r.on.trim().lowercase().takeIf { it.isNotEmpty() }?.let { put("on", it) }
            r.webhookId.trim().takeIf { it.isNotEmpty() }?.let { put("webhook_id", it) }
        }
    }

    fun transitionRule(
        current: RoutineEventRuleDraft,
        nextSource: String,
        nextEvent: String? = null,
    ): RoutineEventRuleDraft {
        val normSrc = nextSource.trim().lowercase()
        val sourceChanged = !current.source.equals(normSrc, ignoreCase = true)
        val spec = sourceSpec(normSrc)
        val resolvedEvent = nextEvent?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: if (!sourceChanged && current.event.isNotBlank()) {
                current.event.trim().lowercase()
            } else {
                spec?.events?.firstOrNull() ?: "message"
            }
        val nextInItems = if (!sourceChanged && spec?.supportsIn == true) current.inItems else emptyList()
        val nextInOverride = if (!sourceChanged && spec?.supportsIn == true) current.inTextOverride else null
        val nextSubject = if (sourceChanged) "" else current.subject
        val currentFrom = current.effectiveFromItems()
        val (nextFromItems, nextFromOverride) = when {
            spec?.supportsFromExcept != true -> emptyList<String>() to null
            normSrc == "github" && resolvedEvent == "pr_opened" -> current.fromItems to current.fromTextOverride
            else -> {
                val filtered = currentFrom.filterNot { it.equals("me", ignoreCase = true) }
                if (filtered != currentFrom) {
                    filtered to null
                } else {
                    current.fromItems to current.fromTextOverride
                }
            }
        }
        val nextExceptItems = if (spec?.supportsFromExcept == true) current.exceptItems else emptyList()
        val nextExceptOverride = if (spec?.supportsFromExcept == true) current.exceptTextOverride else null
        val keepLabel = !sourceChanged && ((normSrc == "github" && resolvedEvent == "labeled") || normSrc == "linear")
        val nextLabel = if (keepLabel) current.label else ""
        val nextProject = if (!sourceChanged && normSrc == "linear") current.project else ""
        val nextWebhook = if (!sourceChanged && normSrc == "webhook") current.webhookId else ""
        val nextOn = if (!sourceChanged && normSrc == "slack" && resolvedEvent == "reaction") current.on else ""
        return current.copy(
            source = normSrc,
            event = resolvedEvent,
            inItems = nextInItems,
            inTextOverride = nextInOverride,
            fromItems = nextFromItems,
            fromTextOverride = nextFromOverride,
            exceptItems = nextExceptItems,
            exceptTextOverride = nextExceptOverride,
            subject = nextSubject,
            label = nextLabel,
            project = nextProject,
            webhookId = nextWebhook,
            on = nextOn,
        )
    }

    fun validateDrafts(rules: List<RoutineEventRuleDraft>): RoutineFormError? {
        if (rules.isEmpty() || rules.size > MAX_RULES) return RoutineFormError.EVENT_RULES_INVALID
        if (hasRedactedDrafts(rules)) return RoutineFormError.EVENT_RULES_REDACTED
        for (r in rules) {
            val src = r.source.trim().lowercase()
            val evt = r.event.trim().lowercase()
            if (src.isEmpty() || evt.isEmpty()) return RoutineFormError.EVENT_RULES_INVALID
            val spec = sourceSpec(src)
            val inItems = r.effectiveInItems(stripHash = src == "slack")
            val fromItems = r.effectiveFromItems()
            val exceptItems = r.effectiveExceptItems()
            if (inItems.size > MAX_LIST_ITEMS || fromItems.size > MAX_LIST_ITEMS || exceptItems.size > MAX_LIST_ITEMS) {
                return RoutineFormError.EVENT_RULES_INVALID
            }
            if (spec != null) {
                if (!spec.supportsIn && inItems.isNotEmpty()) return RoutineFormError.EVENT_RULES_INVALID
                if (src == "github" && inItems.any { !isValidGitHubFilterRepoScope(it) }) {
                    return RoutineFormError.EVENT_RULES_INVALID
                }
                if (!spec.supportsFromExcept && (fromItems.isNotEmpty() || exceptItems.isNotEmpty())) {
                    return RoutineFormError.EVENT_RULES_INVALID
                }
                if (fromItems.any { it.equals("me", ignoreCase = true) } && !(src == "github" && evt == "pr_opened")) {
                    return RoutineFormError.EVENT_RULES_INVALID
                }
                if (r.label.isNotBlank() && !((src == "github" && evt == "labeled") || src == "linear")) {
                    return RoutineFormError.EVENT_RULES_INVALID
                }
                if (r.project.isNotBlank() && src != "linear") return RoutineFormError.EVENT_RULES_INVALID
                if (r.on.isNotBlank() && !(src == "slack" && evt == "reaction" && r.on.equals("mine", ignoreCase = true))) {
                    return RoutineFormError.EVENT_RULES_INVALID
                }
                if (r.webhookId.isNotBlank() && src != "webhook") return RoutineFormError.EVENT_RULES_INVALID
            }
        }
        return null
    }

    /** Formats one event_rule JSON object for display, strictly masking contains & webhook_id. */
    fun formatRedactedChip(rule: JsonObject): String {
        val src = rule["source"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val evt = rule["event"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val head = if (src.isNotEmpty() && evt.isNotEmpty()) "$src.$evt" else src.ifEmpty { evt }
        val parts = mutableListOf(head)
        val inList = stringListOf(rule["in"])
        if (inList.isNotEmpty()) parts.add("in=${inList.joinToString(",")}")
        rule["label"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let {
            parts.add("label=$it")
        }
        rule["project"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let {
            parts.add("group=$it")
        }
        rule["on"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let {
            parts.add("on=$it")
        }
        rule["subject"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.let {
            parts.add("subject=$it")
        }
        val fromList = stringListOf(rule["from"])
        if (fromList.isNotEmpty()) parts.add("from=${fromList.joinToString(",")}")
        val exceptList = stringListOf(rule["except"])
        if (exceptList.isNotEmpty()) parts.add("except=${exceptList.joinToString(",")}")
        if (!rule["contains"]?.jsonPrimitive?.contentOrNull.isNullOrBlank()) {
            parts.add("contains=\u2022\u2022\u2022")
        }
        if (!rule["webhook_id"]?.jsonPrimitive?.contentOrNull.isNullOrBlank()) {
            parts.add("webhook=\u2022\u2022\u2022")
        }
        return parts.filter { it.isNotBlank() }.joinToString(" ")
    }

    private fun stringListOf(el: JsonElement?): List<String> {
        val arr = runCatching { el?.jsonArray }.getOrNull() ?: return emptyList()
        return arr.mapNotNull { it.jsonPrimitive.contentOrNull?.trim()?.takeIf { s -> s.isNotEmpty() } }
    }
}

// --- RFC 5545 RRULE Visual Codec (P2) ---

enum class RRulePreset(val expression: String) {
    EVERY_WEEKDAY("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0"),
    BIWEEKLY("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9;BYMINUTE=0"),
    FIRST_MONDAY("FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0"),
    LAST_DAY_OF_MONTH("FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0"),
    CUSTOM(""),
}

enum class RRuleVisualFreq { HOURLY, DAILY, WEEKLY, MONTHLY, YEARLY }

enum class RRuleMonthlyMode { DAY_OF_MONTH, NTH_WEEKDAY }

enum class RRuleEndMode { NEVER, COUNT, UNTIL }

enum class RRuleUntilFormat { DATE_ONLY, UTC_END_OF_DAY }

enum class RoutineRRuleError { INVALID, TOO_FREQUENT }

data class RRuleVisualState(
    val freq: RRuleVisualFreq = RRuleVisualFreq.WEEKLY,
    val interval: Int = 1,
    val weekdays: Set<String> = setOf("MO", "TU", "WE", "TH", "FR"),
    val monthlyMode: RRuleMonthlyMode = RRuleMonthlyMode.DAY_OF_MONTH,
    val monthDay: Int = 1, // 1..31 or -1 for last day
    val nthOrdinal: Int = 1, // 1,2,3,4,-1
    val nthWeekday: String = "MO",
    val hasExplicitTime: Boolean = true,
    val hour: Int = 9,
    val minute: Int = 0,
    val endMode: RRuleEndMode = RRuleEndMode.NEVER,
    val count: Int = 10,
    val untilDate: String = "", // YYYY-MM-DD
    val untilFormat: RRuleUntilFormat = RRuleUntilFormat.DATE_ONLY,
)

data class ParsedRRuleResult(
    val visual: RRuleVisualState,
    val losslesslyVisualizable: Boolean,
    val normalized: String,
)

data class RoutineRRuleSummaryLabels(
    val formatHourly: (interval: Int, minute: String) -> String,
    val formatDaily: (interval: Int, time: String) -> String,
    val formatWeekly: (interval: Int, days: String, time: String) -> String,
    val formatMonthlyDay: (interval: Int, day: Int, time: String) -> String,
    val formatMonthlyLastDay: (interval: Int, time: String) -> String,
    val formatMonthlyNth: (interval: Int, ordinal: String, weekday: String, time: String) -> String,
    val formatYearlyDay: (interval: Int, day: Int, time: String) -> String,
    val formatYearlyLastDay: (interval: Int, time: String) -> String,
    val formatYearlyNth: (interval: Int, ordinal: String, weekday: String, time: String) -> String,
    val formatWithCount: (base: String, count: Int) -> String,
    val formatWithUntil: (base: String, date: String) -> String,
    val formatWithUntilUtc: (base: String, date: String) -> String = formatWithUntil,
    val weekdayShort: (code: String) -> String,
    val ordinalLabel: (ordinal: Int) -> String,
)

object RoutineRRuleCodec {
    val WEEKDAY_CODES: List<String> = listOf("MO", "TU", "WE", "TH", "FR", "SA", "SU")
    val NTH_ORDINALS: List<Int> = listOf(1, 2, 3, 4, -1)

    private val supportedBackendFreqs = setOf("HOURLY", "DAILY", "WEEKLY", "MONTHLY")
    private val supportedBackendKeys = setOf(
        "FREQ",
        "INTERVAL",
        "BYDAY",
        "BYHOUR",
        "BYMINUTE",
        "BYMONTHDAY",
        "COUNT",
        "UNTIL",
        "WKST",
    )
    private val posIntRegex = Regex("^[1-9][0-9]*$")
    private val byDayAtomRegex = Regex("^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$")
    private val isoDateRegex = Regex("^\\d{4}-\\d{2}-\\d{2}$")
    private val untilDateRegex = Regex("^(\\d{4})(\\d{2})(\\d{2})$")
    private val untilDateTimeRegex = Regex("^(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})(Z)?$")
    private val rfc3339Regex = Regex(
        "^(\\d{4})-(\\d{2})-(\\d{2})[Tt](\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d{1,9})?(?:([Zz])|([+-])(\\d{2}):(\\d{2}))$",
    )
    private val weekdayCodeToDow: Map<String, DayOfWeek> = mapOf(
        "MO" to DayOfWeek.MONDAY,
        "TU" to DayOfWeek.TUESDAY,
        "WE" to DayOfWeek.WEDNESDAY,
        "TH" to DayOfWeek.THURSDAY,
        "FR" to DayOfWeek.FRIDAY,
        "SA" to DayOfWeek.SATURDAY,
        "SU" to DayOfWeek.SUNDAY,
    )

    fun isValidIsoDate(raw: String): Boolean {
        val trimmed = raw.trim()
        if (!isoDateRegex.matches(trimmed)) return false
        return runCatching { LocalDate.parse(trimmed) }.isSuccess
    }

    fun stripPrefix(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.startsWith("RRULE:", ignoreCase = true)) {
            trimmed.substring(6).trim()
        } else {
            trimmed
        }
    }

    fun detectPreset(raw: String): RRulePreset {
        val norm = stripPrefix(raw).uppercase()
        return RRulePreset.entries.firstOrNull { it != RRulePreset.CUSTOM && it.expression == norm }
            ?: RRulePreset.CUSTOM
    }

    fun buildExpression(state: RRuleVisualState): String {
        val parts = mutableListOf<String>()
        val interval = if (state.freq == RRuleVisualFreq.YEARLY) {
            state.interval.coerceIn(1, 83)
        } else {
            state.interval.coerceIn(1, 1000)
        }
        val hh = state.hour.coerceIn(0, 23)
        val mm = state.minute.coerceIn(0, 59)

        when (state.freq) {
            RRuleVisualFreq.HOURLY -> {
                parts.add("FREQ=HOURLY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                if (state.hasExplicitTime) parts.add("BYMINUTE=$mm")
            }
            RRuleVisualFreq.DAILY -> {
                parts.add("FREQ=DAILY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                if (state.hasExplicitTime) {
                    parts.add("BYHOUR=$hh")
                    parts.add("BYMINUTE=$mm")
                }
            }
            RRuleVisualFreq.WEEKLY -> {
                parts.add("FREQ=WEEKLY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                val ordered = WEEKDAY_CODES.filter { it in state.weekdays }.ifEmpty { listOf("MO") }
                parts.add("BYDAY=${ordered.joinToString(",")}")
                if (state.hasExplicitTime) {
                    parts.add("BYHOUR=$hh")
                    parts.add("BYMINUTE=$mm")
                }
            }
            RRuleVisualFreq.MONTHLY, RRuleVisualFreq.YEARLY -> {
                val monthInterval = if (state.freq == RRuleVisualFreq.YEARLY) {
                    (interval * 12).coerceIn(12, 1000)
                } else {
                    interval
                }
                parts.add("FREQ=MONTHLY")
                if (monthInterval > 1) parts.add("INTERVAL=$monthInterval")
                if (state.monthlyMode == RRuleMonthlyMode.NTH_WEEKDAY) {
                    val ord = if (state.nthOrdinal in NTH_ORDINALS) state.nthOrdinal else 1
                    val code = if (state.nthWeekday in WEEKDAY_CODES) state.nthWeekday else "MO"
                    parts.add("BYDAY=$ord$code")
                } else {
                    val day = if (state.monthDay == -1) -1 else state.monthDay.coerceIn(1, 31)
                    parts.add("BYMONTHDAY=$day")
                }
                if (state.hasExplicitTime) {
                    parts.add("BYHOUR=$hh")
                    parts.add("BYMINUTE=$mm")
                }
            }
        }

        when (state.endMode) {
            RRuleEndMode.COUNT -> parts.add("COUNT=${state.count.coerceIn(1, 100000)}")
            RRuleEndMode.UNTIL -> {
                val cleanDate = state.untilDate.trim()
                if (isValidIsoDate(cleanDate)) {
                    val compact = cleanDate.replace("-", "")
                    val clause = if (state.untilFormat == RRuleUntilFormat.UTC_END_OF_DAY) {
                        "UNTIL=${compact}T235959Z"
                    } else {
                        "UNTIL=$compact"
                    }
                    parts.add(clause)
                }
            }
            RRuleEndMode.NEVER -> Unit
        }
        return parts.joinToString(";")
    }

    private enum class ParsedUntilKind { DATE_ONLY, UTC_END_OF_DAY, UTC_DATETIME, FLOATING, RFC3339 }

    private data class ParsedUntil(
        val isoDate: String,
        val kind: ParsedUntilKind,
    )

    private data class RawRRule(
        val freq: String,
        val interval: Int,
        val byDay: List<Pair<Int, String>>,
        val byHour: List<Int>,
        val byMinute: List<Int>,
        val byMonthDay: List<Int>,
        val count: Int?,
        val untilRaw: String?,
        val untilDate: String?,
        val untilKind: ParsedUntilKind?,
        val wkst: String,
    )

    private fun parseRaw(raw: String): Pair<RawRRule?, RoutineRRuleError?> {
        val cleaned = stripPrefix(raw)
        if (cleaned.isEmpty() || cleaned.length > 512 || cleaned.any { it.isWhitespace() || it.isISOControl() }) {
            return null to RoutineRRuleError.INVALID
        }
        var freq = ""
        var interval = 1
        var byDay = emptyList<Pair<Int, String>>()
        var byHour = emptyList<Int>()
        var byMinute = emptyList<Int>()
        var byMonthDay = emptyList<Int>()
        var count: Int? = null
        var untilRaw: String? = null
        var untilDate: String? = null
        var untilKind: ParsedUntilKind? = null
        var wkst = "MO"
        val seen = mutableSetOf<String>()

        for (token in cleaned.split(';')) {
            val idx = token.indexOf('=')
            if (idx <= 0 || idx == token.lastIndex) return null to RoutineRRuleError.INVALID
            val key = token.substring(0, idx).trim().uppercase()
            val value = token.substring(idx + 1).trim()
            if (value.contains('=') || !seen.add(key) || key !in supportedBackendKeys) {
                return null to RoutineRRuleError.INVALID
            }
            when (key) {
                "FREQ" -> {
                    val up = value.uppercase()
                    if (up !in supportedBackendFreqs) return null to RoutineRRuleError.INVALID
                    freq = up
                }
                "INTERVAL" -> {
                    if (!posIntRegex.matches(value)) return null to RoutineRRuleError.INVALID
                    val n = value.toIntOrNull() ?: return null to RoutineRRuleError.INVALID
                    if (n !in 1..1000) return null to RoutineRRuleError.INVALID
                    interval = n
                }
                "BYDAY" -> {
                    val parsed = mutableListOf<Pair<Int, String>>()
                    for (atom in value.split(',')) {
                        val m = byDayAtomRegex.matchEntire(atom.trim().uppercase())
                            ?: return null to RoutineRRuleError.INVALID
                        val ord = m.groupValues[1].takeIf { it.isNotEmpty() }?.toIntOrNull() ?: 0
                        val code = m.groupValues[2]
                        if (ord to code !in parsed) parsed.add(ord to code)
                    }
                    if (parsed.isEmpty()) return null to RoutineRRuleError.INVALID
                    byDay = parsed
                }
                "BYHOUR" -> {
                    byHour = parseStrictIntList(value, 0, 23, allowNegative = false)
                        ?: return null to RoutineRRuleError.INVALID
                }
                "BYMINUTE" -> {
                    byMinute = parseStrictIntList(value, 0, 59, allowNegative = false)
                        ?: return null to RoutineRRuleError.INVALID
                }
                "BYMONTHDAY" -> {
                    byMonthDay = parseStrictIntList(value, -31, 31, allowNegative = true)
                        ?: return null to RoutineRRuleError.INVALID
                }
                "COUNT" -> {
                    if (!posIntRegex.matches(value)) return null to RoutineRRuleError.INVALID
                    val n = value.toIntOrNull() ?: return null to RoutineRRuleError.INVALID
                    if (n !in 1..100000) return null to RoutineRRuleError.INVALID
                    count = n
                }
                "UNTIL" -> {
                    val parsedUntil = parseUntilClause(value) ?: return null to RoutineRRuleError.INVALID
                    untilRaw = value
                    untilDate = parsedUntil.isoDate
                    untilKind = parsedUntil.kind
                }
                "WKST" -> {
                    val up = value.uppercase()
                    if (up !in WEEKDAY_CODES) return null to RoutineRRuleError.INVALID
                    wkst = up
                }
            }
        }
        if (freq.isEmpty()) return null to RoutineRRuleError.INVALID
        if (count != null && untilRaw != null) return null to RoutineRRuleError.INVALID
        if (freq != "MONTHLY" && byDay.any { it.first != 0 }) return null to RoutineRRuleError.INVALID

        val candidate = RawRRule(
            freq = freq,
            interval = interval,
            byDay = byDay,
            byHour = byHour,
            byMinute = byMinute,
            byMonthDay = byMonthDay,
            count = count,
            untilRaw = untilRaw,
            untilDate = untilDate,
            untilKind = untilKind,
            wkst = wkst,
        )
        if (violatesMinIntervalUtc(candidate)) {
            return null to RoutineRRuleError.TOO_FREQUENT
        }
        return candidate to null
    }

    private fun dayMatchesByMonthDay(date: LocalDate, byMonthDay: List<Int>): Boolean {
        if (byMonthDay.isEmpty()) return true
        val dim = YearMonth.of(date.year, date.monthValue).lengthOfMonth()
        val day = date.dayOfMonth
        return byMonthDay.any { md -> if (md > 0) md == day else dim + 1 + md == day }
    }

    private fun dayMatchesByDay(date: LocalDate, byDay: List<Pair<Int, String>>): Boolean {
        if (byDay.isEmpty()) return true
        val dim = YearMonth.of(date.year, date.monthValue).lengthOfMonth()
        val day = date.dayOfMonth
        val dow = date.dayOfWeek
        val posOrd = (day - 1) / 7 + 1
        val negOrd = -((dim - day) / 7 + 1)
        return byDay.any { (ord, code) ->
            weekdayCodeToDow[code] == dow && (ord == 0 || ord == posOrd || ord == negOrd)
        }
    }

    /**
     * Evaluates consecutive UTC candidate firing timestamps (including midnight
     * wrap-around such as 23:55 -> 00:00 and month-end wrap-around) to catch
     * guaranteed < 10-minute spacing violations without falsely rejecting valid
     * sparse rules like `FREQ=HOURLY;BYHOUR=9;BYMINUTE=0,55`.
     */
    private fun violatesMinIntervalUtc(parsed: RawRRule): Boolean {
        // Finite COUNT / UNTIL windows depend on TeamHub's authoritative anchor,
        // timezone, remaining fire count, and UNTIL horizon (cadence.go:590-594).
        if (parsed.count != null || parsed.untilRaw != null) return false
        if (parsed.byMinute.size < 2) return false

        for (i in 1 until parsed.byMinute.size) {
            if (parsed.byMinute[i] - parsed.byMinute[i - 1] < 10) return true
        }
        val wrapGap = 60 - parsed.byMinute.last() + parsed.byMinute.first()
        if (wrapGap >= 10) return false

        val maxOccurrences = minOf(parsed.count ?: 160, 160)
        // 2024-01-01 is a Monday in a leap year (mirrors TeamHub rrule.go).
        val refDate = LocalDate.of(2024, 1, 1)
        var prevMinute: Long? = null
        var countEmitted = 0

        fun emitMinute(absMinute: Long): Boolean {
            val prev = prevMinute
            if (prev != null && absMinute - prev < 10L) return true
            prevMinute = absMinute
            countEmitted += 1
            return false
        }

        if (parsed.freq == "HOURLY") {
            val byHourSet = parsed.byHour.takeIf { it.isNotEmpty() }?.toSet()
            val maxHours = 400 * 24
            var anchorHour = -1
            for (h in 0 until maxHours) {
                val date = refDate.plusDays((h / 24).toLong())
                val hour = h % 24
                if (byHourSet != null && hour !in byHourSet) continue
                if (!dayMatchesByMonthDay(date, parsed.byMonthDay)) continue
                if (!dayMatchesByDay(date, parsed.byDay)) continue
                anchorHour = h
                break
            }
            if (anchorHour < 0) return false
            var h = anchorHour
            while (h < anchorHour + maxHours && countEmitted < maxOccurrences) {
                val date = refDate.plusDays((h / 24).toLong())
                val hour = h % 24
                if ((byHourSet == null || hour in byHourSet) &&
                    dayMatchesByMonthDay(date, parsed.byMonthDay) &&
                    dayMatchesByDay(date, parsed.byDay)
                ) {
                    for (m in parsed.byMinute) {
                        if (emitMinute(h.toLong() * 60L + m.toLong())) return true
                        if (countEmitted >= maxOccurrences) break
                    }
                }
                h += parsed.interval
            }
            return false
        }

        val effectiveHours = parsed.byHour.ifEmpty { listOf(0) }
        val wkstDow = weekdayCodeToDow[parsed.wkst]?.value ?: DayOfWeek.MONDAY.value // 1=Mon..7=Sun
        val refDow = refDate.dayOfWeek.value // 1=Mon
        val refWeekOffset = (refDow - wkstDow + 7) % 7
        val maxDays = if (parsed.freq == "MONTHLY") 1461 else 400

        for (dayIdx in 0 until maxDays) {
            if (countEmitted >= maxOccurrences) break
            val date = refDate.plusDays(dayIdx.toLong())
            val dow = date.dayOfWeek.value
            val matchesDay = when (parsed.freq) {
                "DAILY" -> dayIdx % parsed.interval == 0 &&
                    dayMatchesByMonthDay(date, parsed.byMonthDay) &&
                    dayMatchesByDay(date, parsed.byDay)
                "WEEKLY" -> {
                    val dayWeekStart = dayIdx - ((dow - wkstDow + 7) % 7)
                    val refWeekStart = -refWeekOffset
                    val weekDiff = Math.floorDiv(dayWeekStart - refWeekStart, 7)
                    weekDiff >= 0 &&
                        weekDiff % parsed.interval == 0 &&
                        dayMatchesByMonthDay(date, parsed.byMonthDay) &&
                        if (parsed.byDay.isNotEmpty()) {
                            dayMatchesByDay(date, parsed.byDay)
                        } else {
                            dow == refDow
                        }
                }
                "MONTHLY" -> {
                    val monthDiff = (date.year - 2024) * 12 + (date.monthValue - 1)
                    monthDiff % parsed.interval == 0 &&
                        if (parsed.byMonthDay.isEmpty() && parsed.byDay.isEmpty()) {
                            date.dayOfMonth == 1
                        } else {
                            dayMatchesByMonthDay(date, parsed.byMonthDay) &&
                                dayMatchesByDay(date, parsed.byDay)
                        }
                }
                else -> false
            }
            if (!matchesDay) continue

            for (h in effectiveHours) {
                for (m in parsed.byMinute) {
                    if (emitMinute(dayIdx.toLong() * 1440L + h.toLong() * 60L + m.toLong())) return true
                    if (countEmitted >= maxOccurrences) break
                }
                if (countEmitted >= maxOccurrences) break
            }
        }
        return false
    }

    private fun parseStrictIntList(raw: String, min: Int, max: Int, allowNegative: Boolean): List<Int>? {
        val out = sortedSetOf<Int>()
        for (part in raw.split(',')) {
            val trimmed = part.trim()
            if (trimmed.isEmpty()) return null
            val n = trimmed.toIntOrNull() ?: return null
            if (n < min || n > max) return null
            if (allowNegative && n == 0) return null
            out.add(n)
        }
        return out.toList().takeIf { it.isNotEmpty() }
    }

    private fun parseUntilClause(raw: String): ParsedUntil? {
        val up = raw.trim().uppercase()
        untilDateRegex.matchEntire(up)?.let { m ->
            val candidate = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}"
            return if (isValidIsoDate(candidate)) {
                ParsedUntil(isoDate = candidate, kind = ParsedUntilKind.DATE_ONLY)
            } else {
                null
            }
        }
        untilDateTimeRegex.matchEntire(up)?.let { m ->
            val candidate = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}"
            val hh = m.groupValues[4].toIntOrNull() ?: return null
            val mm = m.groupValues[5].toIntOrNull() ?: return null
            val ss = m.groupValues[6].toIntOrNull() ?: return null
            val zFlag = m.groupValues[7].isNotEmpty()
            if (hh !in 0..23 || mm !in 0..59 || ss !in 0..59) return null
            if (!isValidIsoDate(candidate)) return null
            val kind = when {
                !zFlag -> ParsedUntilKind.FLOATING
                hh == 23 && mm == 59 && ss == 59 -> ParsedUntilKind.UTC_END_OF_DAY
                else -> ParsedUntilKind.UTC_DATETIME
            }
            return ParsedUntil(isoDate = candidate, kind = kind)
        }
        rfc3339Regex.matchEntire(raw.trim())?.let { m ->
            val candidate = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}"
            val hh = m.groupValues[4].toIntOrNull() ?: return null
            val mm = m.groupValues[5].toIntOrNull() ?: return null
            val ss = m.groupValues[6].toIntOrNull() ?: return null
            if (hh !in 0..23 || mm !in 0..59 || ss !in 0..59) return null
            if (!isValidIsoDate(candidate)) return null
            val zFlag = m.groupValues[7].isNotEmpty()
            if (!zFlag) {
                val offH = m.groupValues[9].toIntOrNull() ?: return null
                val offM = m.groupValues[10].toIntOrNull() ?: return null
                if (offH !in 0..23 || offM !in 0..59) return null
            }
            val parsed = runCatching { OffsetDateTime.parse(raw.trim()) }.getOrNull() ?: return null
            return ParsedUntil(
                isoDate = parsed.toInstant().atZone(java.time.ZoneOffset.UTC).toLocalDate().toString(),
                kind = ParsedUntilKind.RFC3339,
            )
        }
        return null
    }

    fun validate(raw: String): RoutineRRuleError? = parseRaw(raw).second

    fun parseToVisual(raw: String): ParsedRRuleResult {
        val normalized = stripPrefix(raw)
        val fallback = RRuleVisualState()
        val parsed = parseRaw(normalized).first
            ?: return ParsedRRuleResult(fallback, losslesslyVisualizable = false, normalized = normalized)

        val simpleUntil = parsed.untilKind == null ||
            parsed.untilKind == ParsedUntilKind.DATE_ONLY ||
            parsed.untilKind == ParsedUntilKind.UTC_END_OF_DAY
        val untilFormat = if (parsed.untilKind == ParsedUntilKind.UTC_END_OF_DAY) {
            RRuleUntilFormat.UTC_END_OF_DAY
        } else {
            RRuleUntilFormat.DATE_ONLY
        }
        val hasExplicitTime = if (parsed.freq == "HOURLY") {
            parsed.byMinute.size == 1
        } else {
            parsed.byHour.size == 1 && parsed.byMinute.size == 1
        }
        val partialTimeOnly = parsed.freq != "HOURLY" && parsed.byHour.size != parsed.byMinute.size
        var losslessly = parsed.byHour.size <= 1 &&
            parsed.byMinute.size <= 1 &&
            parsed.wkst == "MO" &&
            simpleUntil &&
            !partialTimeOnly

        val hh = parsed.byHour.firstOrNull() ?: 9
        val mm = parsed.byMinute.firstOrNull() ?: 0
        var visualFreq = RRuleVisualFreq.valueOf(parsed.freq)
        var visualInterval = parsed.interval
        if (parsed.freq == "MONTHLY" && parsed.interval >= 12 && parsed.interval % 12 == 0) {
            visualFreq = RRuleVisualFreq.YEARLY
            visualInterval = parsed.interval / 12
        }

        var weekdays = setOf("MO", "TU", "WE", "TH", "FR")
        var monthlyMode = RRuleMonthlyMode.DAY_OF_MONTH
        var monthDay = 1
        var nthOrdinal = 1
        var nthWeekday = "MO"

        when (parsed.freq) {
            "HOURLY" -> {
                if (parsed.byDay.isNotEmpty() || parsed.byMonthDay.isNotEmpty() || parsed.byHour.isNotEmpty()) {
                    losslessly = false
                }
            }
            "DAILY" -> {
                if (parsed.byDay.isNotEmpty() || parsed.byMonthDay.isNotEmpty()) losslessly = false
            }
            "WEEKLY" -> {
                if (parsed.byMonthDay.isNotEmpty() || parsed.byDay.isEmpty() || parsed.byDay.any { it.first != 0 }) {
                    losslessly = false
                } else {
                    weekdays = parsed.byDay.map { it.second }.toSet()
                }
            }
            "MONTHLY" -> {
                when {
                    parsed.byMonthDay.isNotEmpty() && parsed.byDay.isNotEmpty() -> losslessly = false
                    parsed.byMonthDay.size == 1 -> {
                        val mday = parsed.byMonthDay.first()
                        if (mday == -1 || mday in 1..31) {
                            monthlyMode = RRuleMonthlyMode.DAY_OF_MONTH
                            monthDay = mday
                        } else {
                            losslessly = false
                        }
                    }
                    parsed.byDay.size == 1 -> {
                        val (ord, code) = parsed.byDay.first()
                        if (ord in NTH_ORDINALS) {
                            monthlyMode = RRuleMonthlyMode.NTH_WEEKDAY
                            nthOrdinal = ord
                            nthWeekday = code
                        } else {
                            losslessly = false
                        }
                    }
                    else -> losslessly = false
                }
            }
        }

        val endMode = when {
            parsed.count != null -> RRuleEndMode.COUNT
            parsed.untilDate != null -> RRuleEndMode.UNTIL
            else -> RRuleEndMode.NEVER
        }
        return ParsedRRuleResult(
            visual = RRuleVisualState(
                freq = visualFreq,
                interval = visualInterval,
                weekdays = weekdays,
                monthlyMode = monthlyMode,
                monthDay = monthDay,
                nthOrdinal = nthOrdinal,
                nthWeekday = nthWeekday,
                hasExplicitTime = hasExplicitTime,
                hour = hh,
                minute = mm,
                endMode = endMode,
                count = parsed.count ?: 10,
                untilDate = parsed.untilDate.orEmpty(),
                untilFormat = untilFormat,
            ),
            losslesslyVisualizable = losslessly,
            normalized = normalized,
        )
    }

    fun formatSummary(raw: String, labels: RoutineRRuleSummaryLabels): String? {
        val parsed = parseToVisual(raw)
        if (!parsed.losslesslyVisualizable || !parsed.visual.hasExplicitTime) return null
        val v = parsed.visual
        val timeText = "%02d:%02d".format(v.hour, v.minute)
        val base = when (v.freq) {
            RRuleVisualFreq.HOURLY -> labels.formatHourly(v.interval, "%02d".format(v.minute))
            RRuleVisualFreq.DAILY -> labels.formatDaily(v.interval, timeText)
            RRuleVisualFreq.WEEKLY -> {
                val days = WEEKDAY_CODES.filter { it in v.weekdays }.joinToString(", ") { labels.weekdayShort(it) }
                labels.formatWeekly(v.interval, days, timeText)
            }
            RRuleVisualFreq.MONTHLY -> when {
                v.monthlyMode == RRuleMonthlyMode.NTH_WEEKDAY -> labels.formatMonthlyNth(
                    v.interval,
                    labels.ordinalLabel(v.nthOrdinal),
                    labels.weekdayShort(v.nthWeekday),
                    timeText,
                )
                v.monthDay == -1 -> labels.formatMonthlyLastDay(v.interval, timeText)
                else -> labels.formatMonthlyDay(v.interval, v.monthDay, timeText)
            }
            RRuleVisualFreq.YEARLY -> when {
                v.monthlyMode == RRuleMonthlyMode.NTH_WEEKDAY -> labels.formatYearlyNth(
                    v.interval,
                    labels.ordinalLabel(v.nthOrdinal),
                    labels.weekdayShort(v.nthWeekday),
                    timeText,
                )
                v.monthDay == -1 -> labels.formatYearlyLastDay(v.interval, timeText)
                else -> labels.formatYearlyDay(v.interval, v.monthDay, timeText)
            }
        }
        return when (v.endMode) {
            RRuleEndMode.COUNT -> labels.formatWithCount(base, v.count)
            RRuleEndMode.UNTIL -> if (v.untilDate.isNotBlank()) {
                if (v.untilFormat == RRuleUntilFormat.UTC_END_OF_DAY) {
                    labels.formatWithUntilUtc(base, v.untilDate)
                } else {
                    labels.formatWithUntil(base, v.untilDate)
                }
            } else {
                base
            }
            RRuleEndMode.NEVER -> base
        }
    }
}

// --- Cross-Channel External Delivery Target Codec (P2) ---

data class NormalizedExternalTarget(
    val canonical: String,
    val display: String,
)

object RoutineExternalTargetCodec {
    // Mirrors TeamHub apps/teamhub/internal/reminder/external_delivery.go:38-41, 238-318,
    // apps/teamhub/internal/agentruntimestate/redact.go:77-97, and
    // apps/teamhub/internal/webhook/filter.go:658-742.
    private val externalTargetTokenRegex = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
    private val linearKeyRegex = Regex("^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*$")
    private val linearUrlRegex = Regex(
        """^https?://(?:www\.)?linear\.app/[^/\s]+/issue/([A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*)(?:[/?#].*)?$""",
        RegexOption.IGNORE_CASE,
    )
    private val externalSecretPrefixRegex = Regex(
        """(?i)^(?:xox[baprs]-|sk_[a-z0-9]+_|gh[pousr]_|lin_api_|whsec_|hooks\.slack\.com|bearer_)""",
    )
    private val webhookNameSecretPrefixRegex = Regex(
        """(?i)^(?:xox[abprsec]-|xapp-|th_(?:agent|run|sess|usr|api|pat)_|(?:sk|rk)_[a-z0-9]+_|gh[pousr]_|github_pat_|lin_api_|whsec_|hooks\.slack\.com|bearer[ \t]|bearer-|bearer_)""",
    )
    private val secretShapeRegex = Regex(
        """(?i)(?:/(?:hooks/v1|webhooks|ingest)/[^\s"'`<>)}\]]+|hooks\.slack\.com/[^\s"'`<>)}\]]+|\bwh_[A-Za-z0-9_-]{8,}\b|whsec_|github_pat_|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}|\bxox[abprsec]-[A-Za-z0-9-]{8,}\b|\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b|\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}|\bbearer-[A-Za-z0-9._~+/=-]+|-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key)""",
    )
    private val basicAuthInlineRegex = Regex(
        """(?i)(?:^|[^a-z0-9_])basic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?:$|[^A-Za-z0-9+/=])""",
    )

    private const val MAX_EXTERNAL_TARGET_RUNES = 256

    private fun decodesToBasicCredentials(token: String): Boolean {
        val decoded = runCatching {
            val padded = if (token.length % 4 == 0) token else token + "=".repeat((4 - token.length % 4) % 4)
            Base64.getDecoder().decode(padded)
        }.getOrNull() ?: return false
        if (decoded.size < 3 || !decoded.contains(':'.code.toByte())) return false
        val text = String(decoded, Charsets.UTF_8)
        return text.all { ch -> ch.code >= 0x20 && ch.code != 0x7f }
    }

    private fun isLikelyOpaqueBasicToken(token: String): Boolean {
        if (token.length < 8) return false
        if (token.any { it == '+' || it == '/' || it == '=' }) return true
        val hasLower = token.any { it in 'a'..'z' }
        val hasUpper = token.any { it in 'A'..'Z' }
        val hasDigit = token.any { it in '0'..'9' }
        return (hasDigit && (hasLower || hasUpper)) || (hasLower && hasUpper)
    }

    private fun containsBasicAuthSecret(trimmed: String): Boolean {
        val lowerTrimmed = trimmed.lowercase()
        for (match in basicAuthInlineRegex.findAll(trimmed)) {
            val token = match.groupValues.getOrNull(1).orEmpty()
            if (token.isEmpty()) continue
            if (decodesToBasicCredentials(token)) return true
            val opaque = isLikelyOpaqueBasicToken(token)
            if (token.length >= 16 && opaque) return true
            if (lowerTrimmed.startsWith("basic ") &&
                trimmed.substring(6).trim() == token &&
                opaque
            ) {
                return true
            }
        }
        return false
    }

    fun containsSensitiveValue(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return false
        return secretShapeRegex.containsMatchIn(trimmed) || containsBasicAuthSecret(trimmed)
    }

    private fun isSafeExternalTargetToken(token: String): Boolean =
        externalTargetTokenRegex.matches(token) &&
            !externalSecretPrefixRegex.containsMatchIn(token) &&
            !containsSensitiveValue(token)

    fun normalize(mode: RoutineResultsToMode, raw: String): NormalizedExternalTarget? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            trimmed.codePointCount(0, trimmed.length) > MAX_EXTERNAL_TARGET_RUNES ||
            trimmed.any { it.isWhitespace() || it.isISOControl() } ||
            containsSensitiveValue(trimmed)
        ) {
            return null
        }
        return when (mode) {
            RoutineResultsToMode.EXTERNAL_CHANNEL -> {
                val stripped = if (trimmed.startsWith("channel:", ignoreCase = true)) {
                    trimmed.substring(8)
                } else {
                    trimmed
                }.removePrefix("#")
                if (stripped.isEmpty() ||
                    stripped.contains("://") ||
                    stripped.contains('/') ||
                    stripped.contains('\\')
                ) {
                    return null
                }
                val canonicalBody = if (stripped.contains(':')) {
                    val colonIdx = stripped.indexOf(':')
                    val scope = stripped.substring(0, colonIdx)
                    val channelPart = stripped.substring(colonIdx + 1).removePrefix("#")
                    if (scope.isEmpty() ||
                        channelPart.isEmpty() ||
                        channelPart.contains(':') ||
                        !isSafeExternalTargetToken(scope) ||
                        !isSafeExternalTargetToken(channelPart)
                    ) {
                        return null
                    }
                    "$scope:$channelPart"
                } else {
                    if (!isSafeExternalTargetToken(stripped)) return null
                    stripped
                }
                val canonical = "channel:$canonicalBody"
                if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                NormalizedExternalTarget(canonical = canonical, display = canonicalBody)
            }
            RoutineResultsToMode.LINEAR_ISSUE -> {
                val stripped = if (trimmed.startsWith("linear:", ignoreCase = true)) {
                    trimmed.substring(7)
                } else {
                    trimmed
                }
                if (stripped.isEmpty()) return null
                linearUrlRegex.matchEntire(stripped)?.let { m ->
                    val key = m.groupValues[1].uppercase()
                    val canonical = "linear:$key"
                    if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                    return NormalizedExternalTarget(canonical = canonical, display = key)
                }
                val colonIdx = stripped.indexOf(':')
                val scope: String
                val issueKey: String
                if (colonIdx >= 0) {
                    scope = stripped.substring(0, colonIdx)
                    val rest = stripped.substring(colonIdx + 1)
                    if (scope.isEmpty() || rest.isEmpty() || rest.contains(':')) return null
                    if (!isSafeExternalTargetToken(scope)) return null
                    issueKey = rest.uppercase()
                } else {
                    scope = ""
                    issueKey = stripped.uppercase()
                }
                if (!linearKeyRegex.matches(issueKey)) return null
                val canonical = if (scope.isNotEmpty()) "linear:$scope:$issueKey" else "linear:$issueKey"
                if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                NormalizedExternalTarget(canonical = canonical, display = issueKey)
            }
            else -> null
        }
    }

    fun canonicalOrNull(mode: RoutineResultsToMode, raw: String): String? =
        if (mode.isExternal) normalize(mode, raw)?.canonical else null

    fun sanitizeDisplay(raw: String?, mode: RoutineResultsToMode? = null): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || containsSensitiveValue(trimmed)) return null
        if (mode != null) {
            normalize(mode, trimmed)?.let { return it.display }
        }
        return trimmed
            .removePrefix("channel:")
            .removePrefix("linear:")
            .trim()
            .takeIf { it.isNotEmpty() }
    }

    fun sanitizeWebhookDisplayName(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() ||
            trimmed.any { it == '\r' || it == '\n' || it == '\u0000' || it.isISOControl() } ||
            RoutineEventListenerCodec.containsRedactedMarker(trimmed) ||
            containsSensitiveValue(trimmed) ||
            webhookNameSecretPrefixRegex.containsMatchIn(trimmed)
        ) {
            return null
        }
        return trimmed
    }

    fun sanitizeDeliveryDetail(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        val firstPass = secretShapeRegex.replace(trimmed, "[redacted]")
        return basicAuthInlineRegex.replace(firstPass) { match ->
            val token = match.groupValues.getOrNull(1).orEmpty()
            if (decodesToBasicCredentials(token) || (token.length >= 16 && isLikelyOpaqueBasicToken(token))) {
                "[redacted]"
            } else {
                match.value
            }
        }.trim()
    }
}

// --- Webhook Provisioning Multi-Target Outcome Formatter (P1-6 / F07) ---

data class RoutineWebhookProvisioningMessage(
    val text: String,
    val isError: Boolean,
)

data class RoutineProvisioningAlertItem(
    val provider: String,
    val target: String,
    val status: String,
    val statusLabel: String,
    val hint: String,
)

data class RoutineProvisioningAlertState(
    val routineId: String,
    val routineName: String,
    val items: List<RoutineProvisioningAlertItem>,
    val summaryText: String,
)

object RoutineWebhookProvisioningFormatter {
    fun buildAlertState(
        routineId: String,
        routineName: String,
        entries: List<RoutineWebhookProvisioningSummaryDto>,
        statusLabel: (status: String) -> String,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): RoutineProvisioningAlertState? {
        if (entries.isEmpty()) return null
        val nonSuccess = entries.filter { entry ->
            val st = entry.status.trim().lowercase()
            st != "active" && st != "reused"
        }
        if (nonSuccess.isEmpty()) return null
        val items = nonSuccess.map { entry ->
            val provider = entry.provider.trim().ifEmpty { "webhook" }
            val target = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target).ifEmpty { "*" }
            val normStatus = entry.status.trim().lowercase().ifEmpty { "manual_required" }
            val stLabel = statusLabel(normStatus)
            val hint = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.hint)
            RoutineProvisioningAlertItem(
                provider = provider,
                target = target,
                status = normStatus,
                statusLabel = stLabel,
                hint = hint,
            )
        }
        val lines = items.map { item ->
            if (item.hint.isNotEmpty()) {
                formatEntryWithHint(item.provider, item.target, item.statusLabel, item.hint)
            } else {
                formatEntry(item.provider, item.target, item.statusLabel)
            }
        }
        return RoutineProvisioningAlertState(
            routineId = routineId,
            routineName = routineName.trim(),
            items = items,
            summaryText = lines.joinToString("\n"),
        )
    }

    fun summarize(
        entries: List<RoutineWebhookProvisioningSummaryDto>,
        statusLabel: (status: String) -> String,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): RoutineWebhookProvisioningMessage? {
        val state = buildAlertState(
            routineId = "",
            routineName = "",
            entries = entries,
            statusLabel = statusLabel,
            formatEntry = formatEntry,
            formatEntryWithHint = formatEntryWithHint,
        ) ?: return null
        return RoutineWebhookProvisioningMessage(
            text = state.summaryText,
            isError = true,
        )
    }
}

// --- Full Event Catalog Localization Mapping (P2-3) ---

object RoutineEventCatalogResources {
    private val map: Map<Pair<String, String>, Int> = mapOf(
        ("slack" to "message") to R.string.work_routines_evt_slack_message,
        ("slack" to "mention") to R.string.work_routines_evt_slack_mention,
        ("slack" to "reaction") to R.string.work_routines_evt_slack_reaction,
        ("linear" to "assigned") to R.string.work_routines_evt_linear_assigned,
        ("linear" to "mentioned") to R.string.work_routines_evt_linear_mentioned,
        ("linear" to "issue_created") to R.string.work_routines_evt_linear_created,
        ("linear" to "issue_moved") to R.string.work_routines_evt_linear_moved,
        ("linear" to "issue_updated") to R.string.work_routines_evt_linear_updated,
        ("linear" to "issue_removed") to R.string.work_routines_evt_linear_removed,
        ("linear" to "comment_created") to R.string.work_routines_evt_linear_comment_created,
        ("linear" to "comment_updated") to R.string.work_routines_evt_linear_comment_updated,
        ("linear" to "comment_removed") to R.string.work_routines_evt_linear_comment_removed,
        ("github" to "workflow_finished") to R.string.work_routines_evt_github_workflow,
        ("github" to "ci_failed") to R.string.work_routines_evt_github_ci_failed,
        ("github" to "ci_passed") to R.string.work_routines_evt_github_ci_passed,
        ("github" to "ci_finished") to R.string.work_routines_evt_github_ci_finished,
        ("github" to "pr_opened") to R.string.work_routines_evt_github_pr_opened,
        ("github" to "pr_merged") to R.string.work_routines_evt_github_pr_merged,
        ("github" to "pr_closed") to R.string.work_routines_evt_github_pr_closed,
        ("github" to "pr_ready") to R.string.work_routines_evt_github_pr_ready,
        ("github" to "pr_pushed") to R.string.work_routines_evt_github_pr_pushed,
        ("github" to "pr_conflicted") to R.string.work_routines_evt_github_pr_conflicted,
        ("github" to "review") to R.string.work_routines_evt_github_review,
        ("github" to "review_comment") to R.string.work_routines_evt_github_review_comment,
        ("github" to "review_requested") to R.string.work_routines_evt_github_review_requested,
        ("github" to "comment") to R.string.work_routines_evt_github_comment,
        ("github" to "issue_opened") to R.string.work_routines_evt_github_issue_opened,
        ("github" to "issue_closed") to R.string.work_routines_evt_github_issue_closed,
        ("github" to "labeled") to R.string.work_routines_evt_github_labeled,
        ("github" to "mentioned") to R.string.work_routines_evt_github_mentioned,
        ("github" to "assigned") to R.string.work_routines_evt_github_assigned,
        ("github" to "deploy_finished") to R.string.work_routines_evt_github_deploy_finished,
        ("github" to "security_alert") to R.string.work_routines_evt_github_security_alert,
        ("webhook" to "call") to R.string.work_routines_evt_webhook_call,
        ("gmail" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("outlook" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("feishu_mail" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("calendar" to "created") to R.string.work_routines_evt_calendar_created,
        ("calendar" to "updated") to R.string.work_routines_evt_calendar_updated,
        ("calendar" to "cancelled") to R.string.work_routines_evt_calendar_cancelled,
    )

    fun eventLabelResId(source: String, event: String): Int? =
        map[source.trim().lowercase() to event.trim().lowercase()]
}

// --- Folded Event Count Badge Formatting (P2-6) ---

fun formatFoldedEventCountBadge(
    count: Int,
    oneLabel: String,
    manyFormat: (Int) -> String,
): String? = when {
    count <= 0 -> null
    count == 1 -> oneLabel
    else -> manyFormat(count)
}
