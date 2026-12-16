package dev.oldwinter.lingerx.core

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
import java.time.LocalDate

@Serializable
data class RoutineWebhookProvisioningSummaryDto(
    val provider: String = "",
    val target: String = "",
    val status: String = "",
    val hint: String = "",
)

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
    val inText: String = "",
    val fromText: String = "",
    val exceptText: String = "",
    val subject: String = "",
    val contains: String = "",
    val savedContainsRaw: String? = null,
    val label: String = "",
    val project: String = "",
    val on: String = "",
    val webhookId: String = "",
    val extraFields: Map<String, JsonElement> = emptyMap(),
)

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

    fun hasRedactedJson(rules: List<JsonObject>): Boolean =
        rules.any { containsRedactedElement(it) }

    fun hasRedactedDrafts(rules: List<RoutineEventRuleDraft>): Boolean = rules.any { r ->
        listOf(r.source, r.event, r.inText, r.fromText, r.exceptText, r.subject, r.contains, r.label, r.project, r.on, r.webhookId)
            .any { it.contains("[redacted]", ignoreCase = true) } ||
            r.savedContainsRaw?.contains("[redacted]", ignoreCase = true) == true ||
            r.extraFields.values.any { containsRedactedElement(it) }
    }

    private fun containsRedactedElement(el: JsonElement): Boolean = when (el) {
        is JsonPrimitive -> el.contentOrNull?.contains("[redacted]", ignoreCase = true) == true
        is JsonArray -> el.any { containsRedactedElement(it) }
        is JsonObject -> el.values.any { containsRedactedElement(it) }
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
            inText = inList.joinToString(", "),
            fromText = fromList.joinToString(", "),
            exceptText = exceptList.joinToString(", "),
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
        val inList = parseList(r.inText, stripHash = src == "slack")
        val fromList = parseList(r.fromText)
        val exceptList = parseList(r.exceptText)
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
        val spec = sourceSpec(normSrc)
        val resolvedEvent = nextEvent?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            ?: if (current.source.equals(normSrc, ignoreCase = true) && current.event.isNotBlank()) {
                current.event.trim().lowercase()
            } else {
                spec?.events?.firstOrNull() ?: "message"
            }
        val nextIn = if (spec?.supportsIn == true) current.inText else ""
        val nextFrom = when {
            spec?.supportsFromExcept != true -> ""
            normSrc == "github" && resolvedEvent == "pr_opened" -> current.fromText
            else -> parseList(current.fromText).filterNot { it.equals("me", ignoreCase = true) }.joinToString(", ")
        }
        val nextExcept = if (spec?.supportsFromExcept == true) current.exceptText else ""
        val keepLabel = (normSrc == "github" && resolvedEvent == "labeled") || normSrc == "linear"
        val nextLabel = if (keepLabel) current.label else ""
        val nextProject = if (normSrc == "linear") current.project else ""
        val nextWebhook = if (normSrc == "webhook") current.webhookId else ""
        val nextOn = if (normSrc == "slack" && resolvedEvent == "reaction") current.on else ""
        return current.copy(
            source = normSrc,
            event = resolvedEvent,
            inText = nextIn,
            fromText = nextFrom,
            exceptText = nextExcept,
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
            val inItems = parseList(r.inText, stripHash = src == "slack")
            val fromItems = parseList(r.fromText)
            val exceptItems = parseList(r.exceptText)
            if (inItems.size > MAX_LIST_ITEMS || fromItems.size > MAX_LIST_ITEMS || exceptItems.size > MAX_LIST_ITEMS) {
                return RoutineFormError.EVENT_RULES_INVALID
            }
            if (spec != null) {
                if (!spec.supportsIn && inItems.isNotEmpty()) return RoutineFormError.EVENT_RULES_INVALID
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

enum class RoutineRRuleError { INVALID, TOO_FREQUENT }

data class RRuleVisualState(
    val freq: RRuleVisualFreq = RRuleVisualFreq.WEEKLY,
    val interval: Int = 1,
    val weekdays: Set<String> = setOf("MO", "TU", "WE", "TH", "FR"),
    val monthlyMode: RRuleMonthlyMode = RRuleMonthlyMode.DAY_OF_MONTH,
    val monthDay: Int = 1, // 1..31 or -1 for last day
    val nthOrdinal: Int = 1, // 1,2,3,4,-1
    val nthWeekday: String = "MO",
    val hour: Int = 9,
    val minute: Int = 0,
    val endMode: RRuleEndMode = RRuleEndMode.NEVER,
    val count: Int = 10,
    val untilDate: String = "", // YYYY-MM-DD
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
    private val untilDateRegex = Regex("^(\\d{4})(\\d{2})(\\d{2})$")
    private val untilDateTimeRegex = Regex("^(\\d{4})(\\d{2})(\\d{2})T(\\d{2})(\\d{2})(\\d{2})Z?$")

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
        val interval = state.interval.coerceIn(1, 1000)
        val hh = state.hour.coerceIn(0, 23)
        val mm = state.minute.coerceIn(0, 59)

        when (state.freq) {
            RRuleVisualFreq.HOURLY -> {
                parts.add("FREQ=HOURLY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                parts.add("BYMINUTE=$mm")
            }
            RRuleVisualFreq.DAILY -> {
                parts.add("FREQ=DAILY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                parts.add("BYHOUR=$hh")
                parts.add("BYMINUTE=$mm")
            }
            RRuleVisualFreq.WEEKLY -> {
                parts.add("FREQ=WEEKLY")
                if (interval > 1) parts.add("INTERVAL=$interval")
                val ordered = WEEKDAY_CODES.filter { it in state.weekdays }.ifEmpty { listOf("MO") }
                parts.add("BYDAY=${ordered.joinToString(",")}")
                parts.add("BYHOUR=$hh")
                parts.add("BYMINUTE=$mm")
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
                parts.add("BYHOUR=$hh")
                parts.add("BYMINUTE=$mm")
            }
        }

        when (state.endMode) {
            RRuleEndMode.COUNT -> parts.add("COUNT=${state.count.coerceIn(1, 100000)}")
            RRuleEndMode.UNTIL -> {
                val cleanDate = state.untilDate.trim()
                if (runCatching { LocalDate.parse(cleanDate) }.isSuccess) {
                    parts.add("UNTIL=${cleanDate.replace("-", "")}T235959Z")
                }
            }
            RRuleEndMode.NEVER -> Unit
        }
        return parts.joinToString(";")
    }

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
        val wkst: String,
    )

    private fun parseRaw(raw: String): Pair<RawRRule?, RoutineRRuleError?> {
        val cleaned = stripPrefix(raw)
        if (cleaned.isEmpty() || cleaned.length > 512 || cleaned.any { it == '\r' || it == '\n' || it == '\u0000' }) {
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
                    val parsedDate = parseUntilDate(value) ?: return null to RoutineRRuleError.INVALID
                    untilRaw = value
                    untilDate = parsedDate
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

        // Enforce >= 10-minute spacing when multiple BYMINUTE values exist.
        if ((count == null || count > 1) && byMinute.size >= 2) {
            for (i in 1 until byMinute.size) {
                if (byMinute[i] - byMinute[i - 1] < 10) return null to RoutineRRuleError.TOO_FREQUENT
            }
            val wrapGap = 60 - byMinute.last() + byMinute.first()
            if (wrapGap < 10) {
                if (freq == "HOURLY" && interval == 1) return null to RoutineRRuleError.TOO_FREQUENT
                if (byHour.size >= 2) {
                    val hourSet = byHour.toSet()
                    if ((0..22).any { it in hourSet && (it + 1) in hourSet } || (23 in hourSet && 0 in hourSet)) {
                        return null to RoutineRRuleError.TOO_FREQUENT
                    }
                }
            }
        }
        return RawRRule(
            freq = freq,
            interval = interval,
            byDay = byDay,
            byHour = byHour,
            byMinute = byMinute,
            byMonthDay = byMonthDay,
            count = count,
            untilRaw = untilRaw,
            untilDate = untilDate,
            wkst = wkst,
        ) to null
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

    private fun parseUntilDate(raw: String): String? {
        val up = raw.trim().uppercase()
        untilDateRegex.matchEntire(up)?.let { m ->
            val candidate = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}"
            return if (runCatching { LocalDate.parse(candidate) }.isSuccess) candidate else null
        }
        untilDateTimeRegex.matchEntire(up)?.let { m ->
            val candidate = "${m.groupValues[1]}-${m.groupValues[2]}-${m.groupValues[3]}"
            val hh = m.groupValues[4].toIntOrNull() ?: return null
            val mm = m.groupValues[5].toIntOrNull() ?: return null
            val ss = m.groupValues[6].toIntOrNull() ?: return null
            if (hh !in 0..23 || mm !in 0..59 || ss !in 0..59) return null
            return if (runCatching { LocalDate.parse(candidate) }.isSuccess) candidate else null
        }
        if (raw.length >= 10 && Regex("^\\d{4}-\\d{2}-\\d{2}T").containsMatchIn(raw)) {
            val candidate = raw.substring(0, 10)
            return if (runCatching { LocalDate.parse(candidate) }.isSuccess) candidate else null
        }
        return null
    }

    fun validate(raw: String): RoutineRRuleError? = parseRaw(raw).second

    fun parseToVisual(raw: String): ParsedRRuleResult {
        val normalized = stripPrefix(raw)
        val fallback = RRuleVisualState()
        val parsed = parseRaw(normalized).first
            ?: return ParsedRRuleResult(fallback, losslesslyVisualizable = false, normalized = normalized)

        val simpleUntil = parsed.untilRaw == null ||
            untilDateRegex.matches(parsed.untilRaw.uppercase()) ||
            Regex("^\\d{8}T235959Z$").matches(parsed.untilRaw.uppercase())
        var losslessly = parsed.byHour.size <= 1 &&
            parsed.byMinute.size <= 1 &&
            parsed.wkst == "MO" &&
            simpleUntil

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
                hour = hh,
                minute = mm,
                endMode = endMode,
                count = parsed.count ?: 10,
                untilDate = parsed.untilDate.orEmpty(),
            ),
            losslesslyVisualizable = losslessly,
            normalized = normalized,
        )
    }

    fun formatSummary(raw: String, labels: RoutineRRuleSummaryLabels): String? {
        val parsed = parseToVisual(raw)
        if (!parsed.losslesslyVisualizable) return null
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
            RRuleEndMode.UNTIL -> if (v.untilDate.isNotBlank()) labels.formatWithUntil(base, v.untilDate) else base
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
    private val channelIdRegex = Regex("^[A-Za-z0-9][A-Za-z0-9._:@#-]{0,127}$")
    private val linearKeyRegex = Regex("^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]{0,7}$")
    private val linearUrlRegex = Regex(
        """^https?://(?:www\.)?linear\.app/[^/\s]+/issue/([A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]{0,7})(?:[/?#].*)?$""",
        RegexOption.IGNORE_CASE,
    )
    private val secretShapeRegex = Regex(
        """(?i)\b(?:wh_[a-z0-9_-]{4,}|xox[abprs]-[a-z0-9-]+|gh[pousr]_[a-z0-9_]+|lin_api_[a-z0-9_-]+|bearer\s+\S+)\b|/ingest/[^\s,;)]+""",
    )

    fun normalize(mode: RoutineResultsToMode, raw: String): NormalizedExternalTarget? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > 256 || secretShapeRegex.containsMatchIn(trimmed)) {
            return null
        }
        return when (mode) {
            RoutineResultsToMode.EXTERNAL_CHANNEL -> {
                val stripped = if (trimmed.startsWith("channel:", ignoreCase = true)) {
                    trimmed.substring(8).trim()
                } else {
                    trimmed
                }
                if (stripped.isEmpty() || stripped.contains("://") || stripped.contains('/') || stripped.any { it.isWhitespace() || it.isISOControl() }) {
                    return null
                }
                if (!channelIdRegex.matches(stripped)) return null
                NormalizedExternalTarget(canonical = "channel:$stripped", display = stripped)
            }
            RoutineResultsToMode.LINEAR_ISSUE -> {
                linearUrlRegex.matchEntire(trimmed)?.let { m ->
                    val key = m.groupValues[1].uppercase()
                    return NormalizedExternalTarget(canonical = "linear:$key", display = key)
                }
                val stripped = if (trimmed.startsWith("linear:", ignoreCase = true)) {
                    trimmed.substring(7).trim()
                } else {
                    trimmed
                }
                val colonIdx = stripped.lastIndexOf(':')
                val scope = if (colonIdx > 0) stripped.substring(0, colonIdx).trim() else ""
                val issueKey = (if (colonIdx > 0) stripped.substring(colonIdx + 1) else stripped).trim().uppercase()
                if (!linearKeyRegex.matches(issueKey)) return null
                if (scope.isNotEmpty() && !channelIdRegex.matches(scope)) return null
                val canonical = if (scope.isNotEmpty()) "linear:$scope:$issueKey" else "linear:$issueKey"
                NormalizedExternalTarget(canonical = canonical, display = issueKey)
            }
            else -> null
        }
    }

    fun canonicalOrNull(mode: RoutineResultsToMode, raw: String): String? =
        if (mode.isExternal) normalize(mode, raw)?.canonical else null

    fun sanitizeDisplay(raw: String?, mode: RoutineResultsToMode? = null): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || secretShapeRegex.containsMatchIn(trimmed)) return null
        if (mode != null) {
            normalize(mode, trimmed)?.let { return it.display }
        }
        return trimmed
            .removePrefix("channel:")
            .removePrefix("linear:")
            .trim()
            .takeIf { it.isNotEmpty() }
    }

    fun sanitizeDeliveryDetail(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        return secretShapeRegex.replace(trimmed, "[redacted]").trim()
    }
}
