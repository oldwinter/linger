package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

object RoutineCadenceCodec {
    private val waitEventKindPattern = Regex("^[a-z0-9][a-z0-9._:-]{0,63}$")
    private val modelOverridePattern = Regex("^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$")
    private const val MAX_PRECHECK_COMMAND_CHARS = 1000

    val WEEKDAYS: List<String> = listOf(
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    )
    val HOUR_INTERVALS: List<Int> = listOf(1, 2, 4, 6, 12, 24)
    val MINUTE_INTERVALS: List<Int> = listOf(10, 20, 30, 40, 50)
    val DEFAULT_TIMEZONES: List<String> = listOf(
        "UTC",
        "America/Los_Angeles",
        "America/New_York",
        "Europe/London",
        "Asia/Shanghai",
    )
    val GITHUB_WAIT_EVENT_KIND_PRESETS: List<String> = listOf(
        "pull_request",
        "pull_request_review",
        "issue_comment",
        "check_run",
        "workflow_finished",
        "workflow_finished:failure",
        "workflow_finished:success",
    )
    val LINEAR_WAIT_EVENT_KIND_PRESETS: List<String> = listOf(
        "issue.create",
        "issue.update",
        "issue.remove",
        "comment.create",
        "comment.update",
        "comment.remove",
    )

    fun waitEventKindPresets(source: String): List<String> = when (source.trim().lowercase()) {
        RoutineWaitEventSource.GITHUB.apiValue -> GITHUB_WAIT_EVENT_KIND_PRESETS
        RoutineWaitEventSource.LINEAR.apiValue -> LINEAR_WAIT_EVENT_KIND_PRESETS
        else -> emptyList()
    }

    fun timezoneOptions(deviceTz: String, preferredTz: String? = null): List<String> {
        val out = LinkedHashSet<String>()
        DEFAULT_TIMEZONES.forEach { out.add(it) }
        deviceTz.trim().takeIf { it.isNotEmpty() }?.let { out.add(it) }
        preferredTz?.trim()?.takeIf { it.isNotEmpty() }?.let { out.add(it) }
        return out.toList()
    }

    fun parseWaitEventKinds(rawText: String): List<String> = rawText
        .split(',', '\n', ' ')
        .map { it.trim().lowercase() }
        .filter { it.isNotEmpty() }
        .distinct()

    fun defaultDraft(
        roomId: String,
        deviceTz: String = ZoneId.systemDefault().id,
        now: ZonedDateTime = ZonedDateTime.now(),
    ): RoutineFormDraft {
        val next = now.plusHours(1)
        val roundedMin = (next.minute / 10) * 10
        return RoutineFormDraft(
            roomId = roomId,
            kind = RoutineCadenceKind.DAILY,
            hour = next.hour,
            minute = roundedMin,
            weekdays = setOf("monday"),
            intervalHours = 2,
            intervalMinutes = 30,
            cronExpression = "0 9 * * 1-5",
            rruleExpression = RRulePreset.EVERY_WEEKDAY.expression,
            eventRules = listOf(RoutineEventListenerCodec.defaultRule("slack")),
            onceDate = next.toLocalDate().toString(),
            timezone = deviceTz.ifBlank { "UTC" },
        )
    }

    fun fromRoutine(
        rt: RoutineRecordDto,
        deviceTz: String = ZoneId.systemDefault().id,
        now: ZonedDateTime = ZonedDateTime.now(),
    ): RoutineFormDraft {
        val cad = rt.parsedCadence()
        val base = defaultDraft(roomId = rt.roomId, deviceTz = deviceTz, now = now)
        val kind = rt.cadenceKind()
        val mention = rt.mentionActorId?.trim().orEmpty()
        val model = rt.modelOverride?.trim().orEmpty()
        val effort = rt.reasoningEffortOverride?.trim()?.lowercase().orEmpty()
        val workItem = rt.effectiveWorkItemId.orEmpty()
        val grace = rt.missedRunGraceMinutes
        val precheck = rt.precheckCommand?.trim().orEmpty()
        val runsIn = rt.parsedRunsInMode()
        val resultsTo = rt.parsedResultsToMode()
        val resultsToTarget = rt.resultsToTarget?.trim().orEmpty()
        val unknownRunsIn = rt.unknownRunsInModeRaw
        val unknownResultsTo = rt.unknownResultsToModeRaw
        val listenerApp = rt.parsedListener()?.app?.trim()?.takeIf { it.isNotEmpty() }

        val baseWithMeta = base.copy(
            editingId = rt.id,
            editingRevision = rt.revision.coerceAtLeast(1L),
            roomId = rt.roomId,
            name = rt.name,
            instruction = rt.instruction,
            nameRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.name),
            instructionRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.instruction),
            precheckCommandRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.precheckCommand),
            kind = kind,
            mentionActorId = mention,
            modelOverride = model,
            reasoningEffortOverride = effort,
            workItemId = workItem,
            missedRunGraceMinutesText = grace?.toString().orEmpty(),
            runsInMode = runsIn,
            resultsToMode = resultsTo,
            resultsToTarget = resultsToTarget,
            precheckCommand = precheck,
            quietWhenUnchanged = rt.effectiveQuietWhenUnchanged,
            failLoudOnMissingSource = rt.effectiveFailLoudOnMissingSource,
            isWatchPr = rt.isWatchPr,
            isQuotaReset = rt.isQuotaReset,
            hasUnsupportedScheduleParameters = rt.hasUnsupportedScheduleParameters,
            unsupportedScheduleDetail = rt.unsupportedScheduleDetail.orEmpty(),
            watchPr = rt.watchPr,
            listenerApp = listenerApp,
            webhookProvisioning = rt.webhookProvisioning,
            initialName = rt.name.trim(),
            initialInstruction = rt.instruction.trim(),
            initialMentionActorId = mention.ifEmpty { null },
            initialModelOverride = model.ifEmpty { null },
            initialReasoningEffortOverride = effort.ifEmpty { null },
            initialWorkItemId = rt.workItemId?.trim()?.takeIf { it.isNotEmpty() },
            initialMissedRunGraceMinutes = grace,
            initialPrecheckCommand = precheck.ifEmpty { null },
            initialRunsInModeApiValue = unknownRunsIn ?: runsIn.apiValue,
            initialResultsToModeApiValue = unknownResultsTo ?: resultsTo.apiValue,
            initialResultsToTarget = resultsToTarget.ifEmpty { null },
            initialQuietWhenUnchanged = rt.effectiveQuietWhenUnchanged,
            initialFailLoudOnMissingSource = rt.effectiveFailLoudOnMissingSource,
            preservedUnknownRunsInMode = unknownRunsIn,
            preservedUnknownResultsToMode = unknownResultsTo,
        )
        if (cad == null) {
            return baseWithMeta
        }

        val tz = cad.timezone.trim().ifEmpty { base.timezone }
        val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.systemDefault() }
        var hour = cad.hour?.coerceIn(0, 23) ?: base.hour
        var minute = cad.minute?.coerceIn(0, 59) ?: base.minute
        var onceDate = base.onceDate
        var initialRunAt: String? = null
        var initialRunAtDate = ""
        var initialRunAtHour = -1
        var initialRunAtMinute = -1
        var initialRunAtTimezone = ""
        cad.runAt?.trim()?.takeIf { it.isNotEmpty() }?.let { rawRunAt ->
            parseIsoInstant(rawRunAt)?.atZone(zone)?.let { zdt ->
                onceDate = zdt.toLocalDate().toString()
                hour = zdt.hour
                minute = zdt.minute
                initialRunAt = rawRunAt
                initialRunAtDate = onceDate
                initialRunAtHour = hour
                initialRunAtMinute = minute
                initialRunAtTimezone = tz
            }
        }
        val rawDays = cad.weekdays
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        val hasUnknownWeekday = rawDays.any { it !in WEEKDAYS }
        val days = when {
            hasUnknownWeekday -> rawDays.toSet()
            rawDays.isEmpty() -> if (kind == RoutineCadenceKind.WEEKLY) emptySet() else setOf("monday")
            else -> rawDays.toSet()
        }
        val rawRRule = cad.rrule?.trim().orEmpty()
        val rawEventRules = cad.eventRules
        val parsedEventRules = if (rawEventRules.isNotEmpty()) {
            RoutineEventListenerCodec.fromJsonList(rawEventRules)
        } else if (kind == RoutineCadenceKind.EVENT_LISTENER) {
            emptyList()
        } else {
            base.eventRules
        }
        val redactedLocked = kind == RoutineCadenceKind.EVENT_LISTENER &&
            RoutineEventListenerCodec.hasRedactedJson(rawEventRules)
        val resolvedIntervalHours = cad.intervalHours ?: base.intervalHours
        val resolvedIntervalMinutes = cad.intervalMinutes ?: base.intervalMinutes
        val resolvedCron = cad.cronExpression?.trim().orEmpty().ifEmpty { base.cronExpression }
        val resolvedWaitSource = cad.waitEventSource?.trim()?.lowercase().orEmpty()
            .ifEmpty { if (kind == RoutineCadenceKind.ONCE_WAIT) "" else RoutineWaitEventSource.GITHUB.apiValue }
        val resolvedWaitKey = cad.waitEventKey?.trim().orEmpty()
        val waitKeyRedactedLocked = kind == RoutineCadenceKind.ONCE_WAIT &&
            RoutineEventListenerCodec.containsRedactedMarker(resolvedWaitKey)
        val resolvedWaitKinds = cad.waitEventKinds
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .distinct()

        return baseWithMeta.copy(
            hour = hour,
            minute = minute,
            weekdays = days,
            intervalHours = resolvedIntervalHours,
            intervalMinutes = resolvedIntervalMinutes,
            cronExpression = resolvedCron,
            rruleExpression = rawRRule.ifEmpty { base.rruleExpression },
            eventRules = parsedEventRules,
            eventRulesRedactedLocked = redactedLocked,
            onceDate = onceDate,
            timezone = tz,
            waitEventSource = resolvedWaitSource,
            waitEventKey = resolvedWaitKey,
            waitEventKeyRedactedLocked = waitKeyRedactedLocked,
            waitEventKindsText = cad.waitEventKinds.joinToString(", "),
            initialKind = kind,
            initialTimezone = tz,
            initialHour = hour,
            initialMinute = minute,
            initialWeekdays = days,
            initialIntervalHours = resolvedIntervalHours,
            initialIntervalMinutes = resolvedIntervalMinutes,
            initialCronExpression = resolvedCron,
            initialOnceDate = onceDate,
            initialWaitEventSource = resolvedWaitSource,
            initialWaitEventKey = resolvedWaitKey,
            initialWaitEventKinds = resolvedWaitKinds,
            initialRunAt = initialRunAt,
            initialRunAtDate = initialRunAtDate,
            initialRunAtHour = initialRunAtHour,
            initialRunAtMinute = initialRunAtMinute,
            initialRunAtTimezone = initialRunAtTimezone,
            initialRRule = rawRRule.ifEmpty { null },
            initialRRuleTimezone = if (kind == RoutineCadenceKind.RRULE) tz else null,
            initialEventRulesJson = if (kind == RoutineCadenceKind.EVENT_LISTENER) rawEventRules else emptyList(),
        )
    }

    fun validateForm(draft: RoutineFormDraft): RoutineFormError? {
        if (draft.kind is RoutineCadenceKind.UNKNOWN) return RoutineFormError.UNSUPPORTED_KIND
        if (draft.kind is RoutineCadenceKind.APP_LISTENER ||
            draft.isWatchPr ||
            draft.isQuotaReset ||
            draft.hasUnsupportedScheduleParameters
        ) {
            return RoutineFormError.READ_ONLY_AUTOMATION
        }
        if (!draft.isEditing && draft.roomId.isBlank()) return RoutineFormError.ROOM_REQUIRED
        val cleanName = draft.name.trim()
        val cleanInstr = draft.instruction.trim()
        if (cleanName.isEmpty()) return RoutineFormError.NAME_REQUIRED
        if (cleanInstr.isEmpty()) return RoutineFormError.INSTRUCTION_REQUIRED
        val nameChanged = !draft.hasInitialBaseline || cleanName != draft.initialName?.trim()
        if (!draft.nameRedactedLocked && nameChanged && RoutineEventListenerCodec.containsRedactedMarker(cleanName)) {
            return RoutineFormError.NAME_REQUIRED
        }
        val instrChanged = !draft.hasInitialBaseline || cleanInstr != draft.initialInstruction?.trim()
        if (!draft.instructionRedactedLocked && instrChanged && RoutineEventListenerCodec.containsRedactedMarker(cleanInstr)) {
            return RoutineFormError.INSTRUCTION_REQUIRED
        }
        val validateCadence = !draft.isEditing || draft.shouldSendCadenceOnUpdate
        if (validateCadence) {
            when (draft.kind) {
                RoutineCadenceKind.CRON -> {
                    val fields = draft.cronExpression.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
                    if (fields.size != 5) return RoutineFormError.CRON_INVALID
                }
                RoutineCadenceKind.RRULE -> {
                    if (draft.rruleUntilDraftText != null) {
                        return RoutineFormError.RRULE_UNTIL_INVALID
                    }
                    when (RoutineRRuleCodec.validate(draft.rruleExpression)) {
                        RoutineRRuleError.TOO_FREQUENT -> return RoutineFormError.RRULE_TOO_FREQUENT
                        RoutineRRuleError.INVALID -> return RoutineFormError.RRULE_INVALID
                        null -> Unit
                    }
                }
                RoutineCadenceKind.EVENT_LISTENER -> {
                    if (!draft.eventRulesRedactedLocked) {
                        val ruleErr = RoutineEventListenerCodec.validateDrafts(draft.eventRules)
                        if (ruleErr != null) return ruleErr
                    }
                }
                RoutineCadenceKind.ONCE -> {
                    val dateValid = runCatching { LocalDate.parse(draft.onceDate.trim()) }.isSuccess
                    if (!dateValid) return RoutineFormError.ONCE_DATE_INVALID
                }
                RoutineCadenceKind.ONCE_WAIT -> {
                    if (draft.waitEventKeyRedactedLocked) {
                        return RoutineFormError.WAIT_KEY_REDACTED
                    }
                    val src = RoutineWaitEventSource.fromApi(draft.waitEventSource)
                    if (src == null || src == RoutineWaitEventSource.QUOTA_RESET) {
                        return RoutineFormError.WAIT_SOURCE_INVALID
                    }
                    val key = draft.waitEventKey.trim()
                    if (RoutineEventListenerCodec.containsRedactedMarker(key)) {
                        return RoutineFormError.WAIT_KEY_REDACTED
                    }
                    if (key.isEmpty() || key.length > 512 || key.any { it.isWhitespace() || it.isISOControl() }) {
                        return RoutineFormError.WAIT_KEY_REQUIRED
                    }
                    val kinds = parseWaitEventKinds(draft.waitEventKindsText)
                    if (kinds.size > 32 || kinds.any { !waitEventKindPattern.matches(it) }) {
                        return RoutineFormError.WAIT_KINDS_INVALID
                    }
                    val dateValid = runCatching { LocalDate.parse(draft.onceDate.trim()) }.isSuccess
                    if (!dateValid) return RoutineFormError.ONCE_DATE_INVALID
                }
                else -> Unit
            }
        }
        val isEventListener = draft.kind == RoutineCadenceKind.EVENT_LISTENER
        val graceText = draft.missedRunGraceMinutesText.trim()
        val graceChanged = !draft.hasInitialBaseline ||
            graceText != (draft.initialMissedRunGraceMinutes?.toString().orEmpty())
        if (!isEventListener && graceChanged && graceText.isNotEmpty()) {
            val parsed = graceText.toIntOrNull()
            if (parsed == null || parsed !in 1..10080) return RoutineFormError.MISSED_GRACE_INVALID
        }
        val model = draft.modelOverride.trim()
        val modelChanged = !draft.hasInitialBaseline || model.ifEmpty { null } != draft.initialModelOverride
        if (modelChanged && model.isNotEmpty() && !modelOverridePattern.matches(model)) {
            return RoutineFormError.MODEL_OVERRIDE_INVALID
        }
        val precheck = draft.precheckCommand.trim()
        val precheckChanged = !draft.precheckCommandRedactedLocked &&
            (!draft.hasInitialBaseline || precheck.ifEmpty { null } != draft.initialPrecheckCommand)
        if (!isEventListener && precheckChanged && precheck.isNotEmpty() &&
            (precheck.codePointCount(0, precheck.length) > MAX_PRECHECK_COMMAND_CHARS ||
                precheck.any { it == '\r' || it == '\n' || it == '\u0000' } ||
                RoutineEventListenerCodec.containsRedactedMarker(precheck))
        ) {
            return RoutineFormError.PRECHECK_COMMAND_INVALID
        }
        val validateOrchestration = !draft.isEditing || draft.hasOrchestrationChanged
        if (validateOrchestration) {
            if (!draft.hasPreservedUnknownOrchestration && !draft.isResultsToAllowed(draft.resultsToMode)) {
                return RoutineFormError.ORCHESTRATION_INVALID
            }
            val hasMention = draft.mentionActorId.trim().isNotEmpty()
            val requiresMentionForRunsIn = draft.preservedUnknownRunsInMode == null &&
                draft.runsInMode == RoutineRunsInMode.FRESH_SESSION
            val requiresMentionForResultsTo = draft.preservedUnknownResultsToMode == null &&
                (draft.resultsToMode == RoutineResultsToMode.NONE || draft.resultsToMode.isExternal)
            if ((requiresMentionForRunsIn || requiresMentionForResultsTo) && !hasMention) {
                return RoutineFormError.MENTION_REQUIRED_FOR_MODE
            }
        }
        val validateExternalTarget = !draft.isEditing || draft.hasExternalTargetChanged
        if (validateExternalTarget && draft.preservedUnknownResultsToMode == null && draft.resultsToMode.isExternal) {
            if (RoutineExternalTargetCodec.normalize(draft.resultsToMode, draft.resultsToTarget) == null) {
                return RoutineFormError.EXTERNAL_TARGET_INVALID
            }
        }
        return null
    }

    fun buildCadence(draft: RoutineFormDraft): RoutineCadenceDto? {
        val tz = draft.timezone.trim().ifEmpty { "UTC" }
        val h = draft.hour.coerceIn(0, 23)
        val m = draft.minute.coerceIn(0, 59)
        return when (draft.kind) {
            RoutineCadenceKind.DAILY -> RoutineCadenceDto(
                kind = "daily",
                timezone = tz,
                hour = h,
                minute = m,
            )
            RoutineCadenceKind.WEEKLY -> {
                val ordered = WEEKDAYS.filter { it in draft.weekdays }.ifEmpty { listOf("monday") }
                RoutineCadenceDto(
                    kind = "weekly",
                    timezone = tz,
                    hour = h,
                    minute = m,
                    weekdays = ordered,
                )
            }
            RoutineCadenceKind.EVERY_N_HOURS -> RoutineCadenceDto(
                kind = "every_n_hours",
                timezone = tz,
                intervalHours = draft.intervalHours.coerceIn(1, 168),
            )
            RoutineCadenceKind.EVERY_N_MINUTES -> RoutineCadenceDto(
                kind = "every_n_minutes",
                timezone = tz,
                intervalMinutes = draft.intervalMinutes.coerceIn(10, 10080),
            )
            RoutineCadenceKind.CRON -> RoutineCadenceDto(
                kind = "cron",
                timezone = tz,
                cronExpression = draft.cronExpression.trim(),
            )
            RoutineCadenceKind.RRULE -> RoutineCadenceDto(
                kind = "rrule",
                timezone = tz,
                rrule = RoutineRRuleCodec.stripPrefix(draft.rruleExpression),
            )
            RoutineCadenceKind.EVENT_LISTENER -> {
                if (draft.eventRulesRedactedLocked || RoutineEventListenerCodec.hasRedactedDrafts(draft.eventRules)) {
                    return null
                }
                val rulesJson = RoutineEventListenerCodec.toJsonList(draft.eventRules)
                if (rulesJson.isEmpty() || RoutineEventListenerCodec.hasRedactedJson(rulesJson)) return null
                RoutineCadenceDto(
                    kind = "event_listener",
                    timezone = tz,
                    eventRules = rulesJson,
                )
            }
            RoutineCadenceKind.ONCE -> RoutineCadenceDto(
                kind = "once",
                timezone = tz,
                runAt = resolveRunAtIso(draft, tz, h, m),
            )
            RoutineCadenceKind.ONCE_WAIT -> {
                if (draft.waitEventKeyRedactedLocked ||
                    RoutineEventListenerCodec.containsRedactedMarker(draft.waitEventKey)
                ) {
                    return null
                }
                val kinds = parseWaitEventKinds(draft.waitEventKindsText)
                RoutineCadenceDto(
                    kind = "once_wait",
                    timezone = tz,
                    runAt = resolveRunAtIso(draft, tz, h, m),
                    waitEventSource = draft.waitEventSource.trim().lowercase(),
                    waitEventKey = draft.waitEventKey.trim(),
                    waitEventKinds = kinds,
                )
            }
            RoutineCadenceKind.APP_LISTENER, is RoutineCadenceKind.UNKNOWN -> null
        }
    }

    private fun resolveRunAtIso(draft: RoutineFormDraft, tz: String, h: Int, m: Int): String {
        val preserved = draft.initialRunAt?.trim()?.takeIf { it.isNotEmpty() }
        if (preserved != null &&
            draft.onceDate.trim() == draft.initialRunAtDate &&
            h == draft.initialRunAtHour &&
            m == draft.initialRunAtMinute &&
            tz == draft.initialRunAtTimezone
        ) {
            return preserved
        }
        val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.of("UTC") }
        val date = runCatching { LocalDate.parse(draft.onceDate.trim()) }.getOrElse { LocalDate.now(zone) }
        return LocalDateTime.of(date.year, date.month, date.dayOfMonth, h, m)
            .atZone(zone)
            .toInstant()
            .toString()
    }

    private fun parseIsoInstant(rawIso: String): Instant? {
        val trimmed = rawIso.trim()
        if (trimmed.isEmpty()) return null
        return runCatching { OffsetDateTime.parse(trimmed).toInstant() }
            .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
    }

    fun buildCreatePayload(draft: RoutineFormDraft): JsonObject? {
        if (validateForm(draft) != null) return null
        val cadence = buildCadence(draft) ?: return null
        val isEventListener = draft.kind == RoutineCadenceKind.EVENT_LISTENER
        val grace = if (isEventListener) null else draft.missedRunGraceMinutesText.trim().toIntOrNull()
        val normalizedTarget = if (draft.resultsToMode.isExternal) {
            draft.canonicalExternalTarget ?: return null
        } else {
            null
        }
        return buildJsonObject {
            put("room_id", draft.roomId.trim())
            put("name", draft.name.trim())
            put("instruction", draft.instruction.trim())
            put("cadence", CoreBridgeJson.encodeToJsonElement(cadence))
            draft.mentionActorId.trim().takeIf { it.isNotEmpty() }?.let { put("mention_actor_id", it) }
            draft.modelOverride.trim().takeIf { it.isNotEmpty() }?.let { put("model_override", it) }
            draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }?.let {
                put("reasoning_effort_override", it)
            }
            draft.workItemId.trim().takeIf { it.isNotEmpty() }?.let { put("work_item_id", it) }
            if (grace != null) put("missed_run_grace_minutes", grace)
            put("runs_in_mode", draft.runsInMode.apiValue)
            put("results_to_mode", draft.resultsToMode.apiValue)
            if (normalizedTarget != null) put("results_to_target", normalizedTarget)
            if (!isEventListener) {
                draft.precheckCommand.trim().takeIf { it.isNotEmpty() }?.let { put("precheck_command", it) }
            }
            put("quiet_when_unchanged", draft.quietWhenUnchanged)
            put("fail_loud_on_missing_source", draft.failLoudOnMissingSource)
        }
    }

    fun buildUpdatePayload(draft: RoutineFormDraft): JsonObject? {
        if (validateForm(draft) != null) return null
        val hasBaseline = draft.hasInitialBaseline
        val includeCadence = draft.shouldSendCadenceOnUpdate
        val cadence = if (includeCadence) buildCadence(draft) ?: return null else null
        val isEventListener = draft.kind == RoutineCadenceKind.EVENT_LISTENER
        val name = draft.name.trim()
        val instruction = draft.instruction.trim()
        val mention = draft.mentionActorId.trim().takeIf { it.isNotEmpty() }
        val model = draft.modelOverride.trim().takeIf { it.isNotEmpty() }
        val effort = draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }
        val workItem = draft.workItemId.trim().takeIf { it.isNotEmpty() }
        val grace = if (isEventListener) null else draft.missedRunGraceMinutesText.trim().toIntOrNull()
        val precheck = if (isEventListener) null else draft.precheckCommand.trim().takeIf { it.isNotEmpty() }
        val sendExternalTarget = draft.preservedUnknownResultsToMode == null &&
            draft.resultsToMode.isExternal &&
            (!hasBaseline || draft.hasExternalTargetChanged)
        val normalizedTarget = if (sendExternalTarget) {
            draft.canonicalExternalTarget ?: return null
        } else {
            null
        }
        var anyField = false
        val payload = buildJsonObject {
            put("routine_id", draft.editingId)
            put("expected_revision", draft.editingRevision.coerceAtLeast(1L))
            if (!draft.nameRedactedLocked && (!hasBaseline || name != draft.initialName?.trim())) {
                if (RoutineEventListenerCodec.containsRedactedMarker(name)) return null
                put("name", name)
                anyField = true
            }
            if (!draft.instructionRedactedLocked && (!hasBaseline || instruction != draft.initialInstruction?.trim())) {
                if (RoutineEventListenerCodec.containsRedactedMarker(instruction)) return null
                put("instruction", instruction)
                anyField = true
            }
            if (cadence != null) {
                put("cadence", CoreBridgeJson.encodeToJsonElement(cadence))
                anyField = true
            }
            if (!hasBaseline || mention != draft.initialMentionActorId) {
                when {
                    mention != null -> {
                        put("mention_actor_id", mention)
                        anyField = true
                    }
                    draft.initialMentionActorId != null -> {
                        put("mention_actor_id", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!hasBaseline || model != draft.initialModelOverride) {
                when {
                    model != null -> {
                        put("model_override", model)
                        anyField = true
                    }
                    draft.initialModelOverride != null -> {
                        put("model_override", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!hasBaseline || effort != draft.initialReasoningEffortOverride) {
                when {
                    effort != null -> {
                        put("reasoning_effort_override", effort)
                        anyField = true
                    }
                    draft.initialReasoningEffortOverride != null -> {
                        put("reasoning_effort_override", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!hasBaseline || workItem != draft.initialWorkItemId) {
                when {
                    workItem != null -> {
                        put("work_item_id", workItem)
                        anyField = true
                    }
                    draft.initialWorkItemId != null -> {
                        put("work_item_id", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!isEventListener && (!hasBaseline || grace != draft.initialMissedRunGraceMinutes)) {
                when {
                    grace != null -> {
                        put("missed_run_grace_minutes", grace)
                        anyField = true
                    }
                    draft.initialMissedRunGraceMinutes != null -> {
                        put("missed_run_grace_minutes", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!hasBaseline || draft.effectiveRunsInModeApiValue != draft.initialRunsInModeApiValue) {
                put("runs_in_mode", draft.effectiveRunsInModeApiValue)
                anyField = true
            }
            if (!hasBaseline || draft.effectiveResultsToModeApiValue != draft.initialResultsToModeApiValue) {
                put("results_to_mode", draft.effectiveResultsToModeApiValue)
                anyField = true
            }
            when {
                normalizedTarget != null -> {
                    put("results_to_target", normalizedTarget)
                    anyField = true
                }
                draft.preservedUnknownResultsToMode == null &&
                    !draft.resultsToMode.isExternal &&
                    draft.initialResultsToTarget != null -> {
                    put("results_to_target", JsonNull)
                    anyField = true
                }
            }
            if (!isEventListener && !draft.precheckCommandRedactedLocked && (!hasBaseline || precheck != draft.initialPrecheckCommand)) {
                when {
                    precheck != null -> {
                        if (RoutineEventListenerCodec.containsRedactedMarker(precheck)) return null
                        put("precheck_command", precheck)
                        anyField = true
                    }
                    draft.initialPrecheckCommand != null -> {
                        put("precheck_command", JsonNull)
                        anyField = true
                    }
                }
            }
            if (!hasBaseline || draft.quietWhenUnchanged != draft.initialQuietWhenUnchanged) {
                put("quiet_when_unchanged", draft.quietWhenUnchanged)
                anyField = true
            }
            if (!hasBaseline || draft.failLoudOnMissingSource != draft.initialFailLoudOnMissingSource) {
                put("fail_loud_on_missing_source", draft.failLoudOnMissingSource)
                anyField = true
            }
        }
        return if (anyField) payload else null
    }

    fun formatSummary(rt: RoutineRecordDto, labels: RoutineSummaryLabels): String {
        rt.watchPr?.let { wp ->
            return labels.formatWatchPr(wp.prSubject, wp.attempt, wp.maxAttempts)
        }
        if (rt.isAppListener) {
            val app = rt.parsedListener()?.app?.trim().orEmpty()
            return if (app.isNotEmpty()) labels.formatAppListener(app) else labels.appListener
        }
        val cad = rt.parsedCadence() ?: return labels.custom
        val hh = (cad.hour ?: 9).coerceIn(0, 23)
        val mm = (cad.minute ?: 0).coerceIn(0, 59)
        val hhmm = "%02d:%02d".format(hh, mm)
        val tz = cad.timezone.trim().ifEmpty { "UTC" }
        return when (val kind = RoutineCadenceKind.fromApi(cad.kind)) {
            RoutineCadenceKind.DAILY -> labels.formatDaily(hhmm, tz)
            RoutineCadenceKind.WEEKLY -> {
                val dayText = cad.weekdays.joinToString(", ") { labels.weekdayLabel(it) }
                labels.formatWeekly(dayText, hhmm)
            }
            RoutineCadenceKind.EVERY_N_HOURS -> cad.intervalHours?.let { labels.formatEveryHours(it) } ?: labels.hourly
            RoutineCadenceKind.EVERY_N_MINUTES -> cad.intervalMinutes?.let { labels.formatEveryMinutes(it) } ?: labels.minutesInterval
            RoutineCadenceKind.CRON -> {
                val expr = cad.cronExpression?.trim().orEmpty()
                if (expr.isNotEmpty()) labels.formatCron(expr, tz) else labels.custom
            }
            RoutineCadenceKind.RRULE -> {
                val expr = cad.rrule?.trim().orEmpty()
                if (expr.isNotEmpty()) labels.formatRRule(expr, tz) else labels.custom
            }
            RoutineCadenceKind.EVENT_LISTENER -> {
                val chips = cad.eventRules.map { RoutineEventListenerCodec.formatRedactedChip(it) }
                labels.formatEventListener(chips, cad.eventRules.size)
            }
            RoutineCadenceKind.ONCE -> {
                val formatted = cad.runAt?.let { formatIsoShortDateTime(it) }
                if (!formatted.isNullOrBlank()) labels.formatOnceAt(formatted) else labels.once
            }
            RoutineCadenceKind.ONCE_WAIT -> {
                val source = labels.waitSourceLabel(cad.waitEventSource?.trim().orEmpty())
                val key = cad.waitEventKey?.trim().orEmpty()
                val deadline = cad.runAt?.let { formatIsoShortDateTime(it) }?.takeIf { it.isNotBlank() }
                labels.formatOnceWait(source, key, deadline)
            }
            RoutineCadenceKind.APP_LISTENER -> labels.appListener
            is RoutineCadenceKind.UNKNOWN -> labels.formatUnknownKind(kind.raw)
        }
    }

    fun formatIsoShortDateTime(rawIso: String): String {
        val trimmed = rawIso.trim()
        if (trimmed.isEmpty()) return ""
        val instant = parseIsoInstant(trimmed) ?: return trimmed
        val local = instant.atZone(ZoneId.systemDefault())
        return DateTimeFormatter.ofPattern("MMM d, HH:mm").format(local)
    }
}
