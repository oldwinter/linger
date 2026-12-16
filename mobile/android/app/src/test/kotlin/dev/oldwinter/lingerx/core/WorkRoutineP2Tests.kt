package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class WorkRoutineP2Tests {

    @Test
    fun `RoutineCadenceKind models EVENT_LISTENER and RRULE first-class while preserving UNKNOWN without downgrading`() {
        assertEquals(RoutineCadenceKind.EVENT_LISTENER, RoutineCadenceKind.fromApi("event_listener"))
        assertEquals(RoutineCadenceKind.RRULE, RoutineCadenceKind.fromApi("rrule"))
        assertFalse(RoutineCadenceKind.EVENT_LISTENER.isReadOnly)
        assertFalse(RoutineCadenceKind.RRULE.isReadOnly)

        val unknown = RoutineCadenceKind.fromApi("future_stream_v9")
        assertTrue(unknown is RoutineCadenceKind.UNKNOWN)
        assertEquals("future_stream_v9", (unknown as RoutineCadenceKind.UNKNOWN).raw)
        assertTrue(unknown.isReadOnly)

        val unknownRecord = RoutineRecordDto(
            id = "rt_future",
            roomId = "room_1",
            name = "Future Trigger",
            instruction = "Do not downgrade",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"future_stream_v9","timezone":"UTC"}"""),
        )
        val hydrated = RoutineCadenceCodec.fromRoutine(unknownRecord)
        assertEquals(RoutineCadenceKind.UNKNOWN("future_stream_v9"), hydrated.kind)
        assertTrue(hydrated.isReadOnly)
        assertEquals(RoutineFormError.UNSUPPORTED_KIND, RoutineCadenceCodec.validateForm(hydrated))
    }

    @Test
    fun `event_listener lossless round-trip preserves unknown fields masks secrets and omits untouched or uppercase REDACTED cadence on update`() {
        val rawJson = """
            {
              "id": "rt_evt_p2",
              "room_id": "room_1",
              "name": "Multi-source triage",
              "instruction": "Investigate urgent signals",
              "enabled": true,
              "revision": 6,
              "mention_actor_id": "act_agent_1",
              "cadence": {
                "kind": "event_listener",
                "timezone": "UTC",
                "event_rules": [
                  {
                    "source": "slack",
                    "event": "reaction",
                    "in": ["ops-alerts"],
                    "on": "mine",
                    "contains": "secret-phrase-do-not-render",
                    "future_cli_flag": "keep-verbatim"
                  },
                  {
                    "source": "webhook",
                    "event": "call",
                    "webhook_id": "wh_0123456789abcdef0123456789abcdef"
                  }
                ]
              },
              "webhook_provisioning": [
                {"provider":"github","target":"oldwinter/linger","status":"active","hint":"Managed webhook active"}
              ],
              "results_to_mode": "external_channel",
              "results_to_target": "channel:T_ACME:C_OPS"
            }
        """.trimIndent()
        val rt = CoreBridgeJson.decodeFromString<RoutineRecordDto>(rawJson)
        assertEquals(RoutineCadenceKind.EVENT_LISTENER, rt.cadenceKind())
        assertTrue(rt.isEditableSchedule)
        assertEquals("channel:T_ACME:C_OPS", rt.resultsToTarget)
        assertEquals(1, rt.webhookProvisioning.size)

        // Redacted chips must never expose raw contains or wh_ tokens.
        val chips = rt.parsedCadence()!!.eventRules.map { RoutineEventListenerCodec.formatRedactedChip(it) }
        assertTrue(chips[0].contains("contains=\u2022\u2022\u2022"))
        assertFalse(chips[0].contains("secret-phrase-do-not-render"))
        assertTrue(chips[1].contains("webhook=\u2022\u2022\u2022"))
        assertFalse(chips[1].contains("wh_0123456789abcdef"))

        // Hydrate draft: contains input stays blank (masked), savedContainsRaw holds original for lossless round-trip.
        val draft = RoutineCadenceCodec.fromRoutine(rt)
        assertEquals(2, draft.eventRules.size)
        assertEquals("", draft.eventRules[0].contains)
        assertEquals("secret-phrase-do-not-render", draft.eventRules[0].savedContainsRaw)
        assertEquals("keep-verbatim", draft.eventRules[0].extraFields["future_cli_flag"]?.jsonPrimitive?.content)

        // Renaming without modifying rules or external delivery omits cadence AND untouched mention/runs_in/results_to (P1-4, P1-5).
        val renamed = draft.copy(name = "Multi-source triage v2")
        val renamePatch = RoutineCadenceCodec.buildUpdatePayload(renamed)
        assertNotNull(renamePatch)
        assertFalse("Untouched event_listener cadence should be omitted on PATCH", renamePatch!!.containsKey("cadence"))
        assertFalse(renamePatch.containsKey("precheck_command"))
        assertFalse("Untouched mention_actor_id must be omitted", renamePatch.containsKey("mention_actor_id"))
        assertFalse("Untouched runs_in_mode must be omitted", renamePatch.containsKey("runs_in_mode"))
        assertFalse("Untouched results_to_mode must be omitted", renamePatch.containsKey("results_to_mode"))
        assertFalse("Untouched results_to_target must be omitted", renamePatch.containsKey("results_to_target"))

        // Editing rule filters sends updated cadence while preserving unknown CLI field and original contains.
        val editedRules = draft.eventRules.mapIndexed { idx, r ->
            if (idx == 0) r.copy(inTextOverride = "ops-alerts, incidents") else r
        }
        val editedPatch = RoutineCadenceCodec.buildUpdatePayload(draft.copy(eventRules = editedRules))
        assertNotNull(editedPatch)
        val sentRules = editedPatch!!["cadence"]!!.jsonObject["event_rules"]!!.jsonArray
        val rule0 = sentRules[0].jsonObject
        assertEquals("keep-verbatim", rule0["future_cli_flag"]?.jsonPrimitive?.content)
        assertEquals("secret-phrase-do-not-render", rule0["contains"]?.jsonPrimitive?.content)
        assertEquals("mine", rule0["on"]?.jsonPrimitive?.content)

        // P0-1: Both uppercase [REDACTED] (TeamHub server) and lowercase [redacted] lock rules across sibling edits.
        val redactedRecord = rt.copy(
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"slack","event":"message","contains":"[REDACTED]"},{"source":"github","event":"pr_opened","in":["oldwinter/linger"]}]}""",
            ),
        )
        val redactedDraft = RoutineCadenceCodec.fromRoutine(redactedRecord)
        assertTrue("Uppercase [REDACTED] must lock event rules", redactedDraft.eventRulesRedactedLocked)
        val redactedPatch = RoutineCadenceCodec.buildUpdatePayload(redactedDraft.copy(name = "Safe rename"))
        assertNotNull(redactedPatch)
        assertFalse(redactedPatch!!.containsKey("cadence"))
        assertFalse(redactedPatch.toString().contains("redacted", ignoreCase = true))
    }

    @Test
    fun `P1-5 preserves comma-containing filter values like smith,jr and omits untouched cadence across all cadence kinds`() {
        val commaRecord = RoutineRecordDto(
            id = "rt_comma",
            roomId = "room_1",
            name = "Author watch",
            instruction = "Track author PRs",
            revision = 2L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/linger"],"from":["smith,jr","alice"]}]}""",
            ),
        )
        val draft = RoutineCadenceCodec.fromRoutine(commaRecord)
        assertEquals(listOf("smith,jr", "alice"), draft.eventRules[0].fromItems)
        assertFalse(draft.shouldSendCadenceOnUpdate)

        // Renaming omits cadence completely.
        val renamePatch = RoutineCadenceCodec.buildUpdatePayload(draft.copy(name = "Author watch v2"))
        assertNotNull(renamePatch)
        assertFalse(renamePatch!!.containsKey("cadence"))

        // Editing sibling field (subject) preserves from=["smith,jr", "alice"] without splitting on comma.
        val siblingEdited = draft.copy(
            eventRules = listOf(draft.eventRules[0].copy(subject = "oldwinter/linger#42")),
        )
        val siblingPatch = RoutineCadenceCodec.buildUpdatePayload(siblingEdited)
        assertNotNull(siblingPatch)
        val sentFrom = siblingPatch!!["cadence"]!!.jsonObject["event_rules"]!!.jsonArray[0]
            .jsonObject["from"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("smith,jr", "alice"), sentFrom)

        // Every known cadence kind omits cadence on rename-only update.
        val cadenceSamples = listOf(
            """{"kind":"daily","timezone":"UTC","hour":9,"minute":0}""",
            """{"kind":"weekly","timezone":"UTC","hour":9,"minute":0,"weekdays":["monday","friday"]}""",
            """{"kind":"every_n_hours","timezone":"UTC","interval_hours":4}""",
            """{"kind":"every_n_minutes","timezone":"UTC","interval_minutes":30}""",
            """{"kind":"cron","timezone":"UTC","cron_expression":"0 9 * * 1-5"}""",
            """{"kind":"once","timezone":"UTC","run_at":"2026-12-20T09:00:00Z"}""",
            """{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"github","wait_event_key":"org/repo#1","wait_event_kinds":["pr_merged"]}""",
            """{"kind":"rrule","timezone":"UTC","rrule":"FREQ=DAILY;COUNT=3"}""",
        )
        cadenceSamples.forEach { cadJson ->
            val rec = RoutineRecordDto(
                id = "rt_sample",
                roomId = "room_1",
                name = "Orig",
                instruction = "Do work",
                revision = 1L,
                cadence = CoreBridgeJson.parseToJsonElement(cadJson),
            )
            val d = RoutineCadenceCodec.fromRoutine(rec, deviceTz = "UTC").copy(name = "Renamed")
            val patch = RoutineCadenceCodec.buildUpdatePayload(d)
            assertNotNull("Expected valid sparse patch for $cadJson", patch)
            assertFalse("Untouched cadence must be omitted for $cadJson", patch!!.containsKey("cadence"))
            assertEquals("Renamed", patch["name"]?.jsonPrimitive?.content)
        }
    }

    @Test
    fun `P1-9 source switching clears incompatible scopes and stale text overrides`() {
        val slackRule = RoutineEventRuleDraft(
            source = "slack",
            event = "reaction",
            inItems = listOf("ops"),
            inTextOverride = "ops, alerts",
            on = "mine",
            subject = "thread-123",
            fromItems = listOf("alice"),
        )
        val switchedToGitHub = RoutineEventListenerCodec.transitionRule(slackRule, "github")
        assertEquals("github", switchedToGitHub.source)
        assertTrue("Slack channels must not leak into GitHub repo scope", switchedToGitHub.inItems.isEmpty())
        assertNull("inTextOverride must be cleared on source change", switchedToGitHub.inTextOverride)
        assertEquals("", switchedToGitHub.on)
        assertEquals("", switchedToGitHub.subject)
        assertNull(RoutineEventListenerCodec.validateDrafts(listOf(switchedToGitHub)))

        // Leaving github.pr_opened strips "me" and clears stale fromTextOverride.
        val prOpenedRule = RoutineEventRuleDraft(
            source = "github",
            event = "pr_opened",
            fromItems = listOf("alice"),
            fromTextOverride = "alice, me",
        )
        val switchedToPrMerged = RoutineEventListenerCodec.transitionRule(prOpenedRule, "github", "pr_merged")
        assertEquals(listOf("alice"), switchedToPrMerged.effectiveFromItems())
        assertNull(switchedToPrMerged.fromTextOverride)
    }

    @Test
    fun `RRULE visual codec presets yearly mapping P1-1 until buffer P1-2 omitted time and P1-3 min-interval & RFC3339`() {
        for (preset in listOf(
            RRulePreset.EVERY_WEEKDAY,
            RRulePreset.BIWEEKLY,
            RRulePreset.FIRST_MONDAY,
            RRulePreset.LAST_DAY_OF_MONTH,
        )) {
            val parsed = RoutineRRuleCodec.parseToVisual(preset.expression)
            assertTrue("Preset ${preset.name} must be losslessly visualizable", parsed.losslesslyVisualizable)
            assertEquals(preset.expression, RoutineRRuleCodec.buildExpression(parsed.visual))
            assertEquals(preset, RoutineRRuleCodec.detectPreset(preset.expression))
            assertNull(RoutineRRuleCodec.validate(preset.expression))
        }

        // Yearly maps cleanly onto TeamHub-valid FREQ=MONTHLY;INTERVAL=12*N.
        val yearlyExpr = RoutineRRuleCodec.buildExpression(
            RRuleVisualState(
                freq = RRuleVisualFreq.YEARLY,
                interval = 2,
                monthlyMode = RRuleMonthlyMode.DAY_OF_MONTH,
                monthDay = 15,
                hour = 10,
                minute = 30,
                endMode = RRuleEndMode.COUNT,
                count = 4,
            ),
        )
        assertEquals("FREQ=MONTHLY;INTERVAL=24;BYMONTHDAY=15;BYHOUR=10;BYMINUTE=30;COUNT=4", yearlyExpr)
        assertNull(RoutineRRuleCodec.validate(yearlyExpr))
        val parsedYearly = RoutineRRuleCodec.parseToVisual(yearlyExpr)
        assertTrue(parsedYearly.losslesslyVisualizable)
        assertEquals(RRuleVisualFreq.YEARLY, parsedYearly.visual.freq)
        assertEquals(2, parsedYearly.visual.interval)

        // P1-2: Omitted BYHOUR/BYMINUTE must NOT fabricate 09:00 on visual edit.
        val omittedTimeParsed = RoutineRRuleCodec.parseToVisual("FREQ=DAILY;COUNT=3")
        assertTrue(omittedTimeParsed.losslesslyVisualizable)
        assertFalse(omittedTimeParsed.visual.hasExplicitTime)
        assertEquals("FREQ=DAILY;COUNT=3", RoutineRRuleCodec.buildExpression(omittedTimeParsed.visual))
        assertEquals(
            "FREQ=DAILY;COUNT=5",
            RoutineRRuleCodec.buildExpression(omittedTimeParsed.visual.copy(count = 5)),
        )

        // P1-2: Preserve DATE_ONLY vs UTC_END_OF_DAY UNTIL semantics losslessly; keep non-EOD UTC/RFC3339 in raw mode.
        val localUntil = RoutineRRuleCodec.parseToVisual("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231")
        assertTrue(localUntil.losslesslyVisualizable)
        assertEquals(RRuleUntilFormat.DATE_ONLY, localUntil.visual.untilFormat)
        assertEquals("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231", RoutineRRuleCodec.buildExpression(localUntil.visual))

        val utcUntil = RoutineRRuleCodec.parseToVisual("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231T235959Z")
        assertTrue(utcUntil.losslesslyVisualizable)
        assertEquals(RRuleUntilFormat.UTC_END_OF_DAY, utcUntil.visual.untilFormat)
        assertEquals("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231T235959Z", RoutineRRuleCodec.buildExpression(utcUntil.visual))

        val nonEodUtcUntil = RoutineRRuleCodec.parseToVisual("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231T120000Z")
        assertFalse(nonEodUtcUntil.losslesslyVisualizable)

        // P1-1: Partial or empty buffered UNTIL blocks form validation and payload generation.
        val bufferedDraft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Custom repeat",
            instruction = "Check",
            kind = RoutineCadenceKind.RRULE,
            rruleExpression = "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231",
            rruleUntilDraftText = "2026-1",
        )
        assertEquals(RoutineFormError.RRULE_UNTIL_INVALID, RoutineCadenceCodec.validateForm(bufferedDraft))
        assertNull(RoutineCadenceCodec.buildCreatePayload(bufferedDraft))

        // P1-3: Minimum 10-minute spacing including midnight wrap-around, sparse HOURLY acceptance, and strict RFC3339.
        assertEquals(RoutineRRuleError.TOO_FREQUENT, RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,5"))
        assertEquals(RoutineRRuleError.TOO_FREQUENT, RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=55,2"))
        assertEquals(
            RoutineRRuleError.TOO_FREQUENT,
            RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55"),
        )
        assertEquals(
            RoutineRRuleError.TOO_FREQUENT,
            RoutineRRuleCodec.validate("FREQ=WEEKLY;BYDAY=MO,TU;BYHOUR=0,23;BYMINUTE=0,55"),
        )
        assertEquals(
            RoutineRRuleError.TOO_FREQUENT,
            RoutineRRuleCodec.validate("FREQ=MONTHLY;BYMONTHDAY=-1,1;BYHOUR=0,23;BYMINUTE=0,55"),
        )
        assertNull("Valid sparse hourly rule must be accepted", RoutineRRuleCodec.validate("FREQ=HOURLY;BYHOUR=9;BYMINUTE=0,55"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;INTERVAL=2;BYHOUR=0,23;BYMINUTE=0,55"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=9;BYMINUTE=0,5;COUNT=1"))
        assertNull(RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,15,30,45"))
        assertEquals(RoutineRRuleError.INVALID, RoutineRRuleCodec.validate("FREQ=DAILY;COUNT=2;UNTIL=20270101"))
        assertEquals(RoutineRRuleError.INVALID, RoutineRRuleCodec.validate("FREQ=DAILY;UNTIL=2026-12-31TNOTATIME"))
        assertEquals(RoutineRRuleError.INVALID, RoutineRRuleCodec.validate("FREQ=DAILY;UNTIL=2026-12-31T12:00:00"))
        assertEquals(RoutineRRuleError.INVALID, RoutineRRuleCodec.validate("FREQ=DAILY;UNTIL=2026-02-30T12:00:00Z"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;UNTIL=2026-12-31T23:59:59Z"))

        // P2-2: OpenAPI-compliant RRULE fixture (no rrule_dtstart) and create/update payloads omit rrule_dtstart.
        val complexExpr = "FREQ=WEEKLY;WKST=SU;BYDAY=MO,WE,FR;BYHOUR=9,17;BYMINUTE=0,30"
        val complexParsed = RoutineRRuleCodec.parseToVisual(complexExpr)
        assertFalse(complexParsed.losslesslyVisualizable)
        assertNull(RoutineRRuleCodec.validate(complexExpr))

        val rruleRecord = RoutineRecordDto(
            id = "rt_rrule_cli",
            roomId = "room_1",
            name = "CLI RRULE",
            instruction = "Summarize",
            revision = 4L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"rrule","timezone":"Asia/Shanghai","rrule":"$complexExpr"}""",
            ),
        )
        val rruleDraft = RoutineCadenceCodec.fromRoutine(rruleRecord)
        assertEquals(RoutineCadenceKind.RRULE, rruleDraft.kind)
        val untouchedPatch = RoutineCadenceCodec.buildUpdatePayload(rruleDraft.copy(name = "CLI RRULE v2"))
        assertNotNull(untouchedPatch)
        assertFalse("Untouched RRULE cadence should be omitted on PATCH", untouchedPatch!!.containsKey("cadence"))

        val createRRulePayload = RoutineCadenceCodec.buildCreatePayload(
            RoutineCadenceCodec.defaultDraft("room_1").copy(
                name = "Weekday report",
                instruction = "Post report",
                kind = RoutineCadenceKind.RRULE,
                rruleExpression = RRulePreset.EVERY_WEEKDAY.expression,
            ),
        )
        assertNotNull(createRRulePayload)
        assertFalse(
            "Public RRULE create payload must not emit non-OpenAPI rrule_dtstart",
            createRRulePayload!!["cadence"]!!.jsonObject.containsKey("rrule_dtstart"),
        )
    }

    @Test
    fun `P1-4 and P0-4 external targets accept long Linear IDs and scoped channels while guarding secret webhook names`() {
        assertEquals(
            NormalizedExternalTarget("channel:C0123456", "C0123456"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "C0123456"),
        )
        assertEquals(
            NormalizedExternalTarget("linear:ENG-42", "ENG-42"),
            RoutineExternalTargetCodec.normalize(
                RoutineResultsToMode.LINEAR_ISSUE,
                "https://linear.app/acme/issue/eng-42/fix-bug",
            ),
        )
        // P1-4: Long Linear issue numbers and long scoped channel IDs match TeamHub external_delivery.go.
        assertEquals(
            NormalizedExternalTarget("linear:ENG-123456789", "ENG-123456789"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "linear:ENG-123456789"),
        )
        val longScope = "W" + "a".repeat(100)
        val longChan = "C" + "b".repeat(100)
        assertEquals(
            NormalizedExternalTarget("channel:$longScope:$longChan", "$longScope:$longChan"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:$longScope:$longChan"),
        )
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "wh_secret_12345"))
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "not-an-issue"))

        // P0-4: Secret-shaped or ingest-path-shaped webhook display names return null so UI renders localized fallback.
        assertEquals("Deploy Hook", RoutineExternalTargetCodec.sanitizeWebhookDisplayName("Deploy Hook"))
        assertNull(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("wh_0123456789abcdef"))
        assertNull(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("https://api.example.com/webhooks/ingest/abc"))
        assertNull(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("Hook /hooks/v1/wh_1234"))
        assertNull(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("sk_live_abc123456"))
        assertNull(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("[REDACTED]"))

        // Creating external_channel routine requires mention & forbids new_thread.
        val base = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "External digest",
            instruction = "Send daily summary",
            resultsToMode = RoutineResultsToMode.EXTERNAL_CHANNEL,
            resultsToTarget = "T_ACME:C_OPS",
        )
        assertEquals(RoutineFormError.MENTION_REQUIRED_FOR_MODE, RoutineCadenceCodec.validateForm(base))

        val withMention = base.copy(mentionActorId = "act_agent_1")
        assertNull(RoutineCadenceCodec.validateForm(withMention))
        val createPayload = RoutineCadenceCodec.buildCreatePayload(withMention)
        assertNotNull(createPayload)
        assertEquals("external_channel", createPayload!!["results_to_mode"]?.jsonPrimitive?.content)
        assertEquals("channel:T_ACME:C_OPS", createPayload["results_to_target"]?.jsonPrimitive?.content)

        // Switching an existing external routine back to room sends explicit results_to_target = null.
        val existingExternal = RoutineRecordDto(
            id = "rt_ext_1",
            roomId = "room_1",
            name = "External digest",
            instruction = "Send daily summary",
            mentionActorId = "act_agent_1",
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"UTC","hour":9,"minute":0}"""),
            resultsToMode = "linear_issue",
            resultsToTarget = "linear:ENG-42",
        )
        val switchedToRoom = RoutineCadenceCodec.fromRoutine(existingExternal)
            .copy(resultsToMode = RoutineResultsToMode.ROOM, resultsToTarget = "")
        val clearPatch = RoutineCadenceCodec.buildUpdatePayload(switchedToRoom)
        assertNotNull(clearPatch)
        assertEquals("room", clearPatch!!["results_to_mode"]?.jsonPrimitive?.content)
        assertEquals(JsonNull, clearPatch["results_to_target"])
    }

    @Test
    fun `P0-3 fetchRoutineForEdit fetches live owner record and P1-6 surfaces all non-active webhook provisioning outcomes across refreshes`() = runBlocking {
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val calls = mutableListOf<String>()
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                calls.add(type)
                return when (type) {
                    "work.routine.get" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine":{"id":"rt_ev","room_id":"room_1","name":"Fresh Owner","instruction":"Act","revision":9,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"webhook","event":"call","webhook_id":"wh_live_owner_only"}]}}}""",
                        ),
                    )
                    "work.routine.create" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine":{"id":"rt_new","room_id":"room_1","name":"Multi","instruction":"Act","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["org/a","org/b"]}]},"webhook_provisioning":[{"provider":"github","target":"org/a","status":"manual_required","hint":"Missing repo scope"},{"provider":"linear","target":"ENG","status":"air_gapped_blocked","hint":"Blocked in flight mode"}]}}""",
                        ),
                    )
                    "work.routine.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"items":[{"id":"rt_new","room_id":"room_1","name":"Multi","instruction":"Act","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["org/a","org/b"]}]}}],"offline":false}""",
                        ),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, err -> toasts.add(msg to err) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // P0-3: Cached SQLite list entry has [REDACTED], but fetchRoutineForEdit fetches live owner rule.
        val cachedRedacted = RoutineRecordDto(
            id = "rt_ev",
            roomId = "room_1",
            name = "Cached",
            instruction = "Act",
            revision = 8L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"webhook","event":"call","webhook_id":"[REDACTED]"}]}""",
            ),
        )
        val loaded = CompletableDeferred<RoutineRecordDto>()
        controller.fetchRoutineForEdit(cachedRedacted) { loaded.complete(it) }
        val fresh = withTimeout(2000) { loaded.await() }
        assertTrue(calls.contains("work.routine.get"))
        assertEquals("Fresh Owner", fresh.name)
        assertEquals(9L, fresh.revision)
        assertFalse(RoutineCadenceCodec.fromRoutine(fresh).eventRulesRedactedLocked)

        // P1-6: Save with two non-active targets reports BOTH in error toast and persists alert across refresh.
        val createDraft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Multi",
            instruction = "Act",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(
                RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("org/a", "org/b")),
            ),
        )
        val savedDone = CompletableDeferred<Unit>()
        controller.saveRoutine(createDraft, successToast = "Saved") { savedDone.complete(Unit) }
        withTimeout(2000) { savedDone.await() }

        val alert = controller.state.value.routineProvisioningAlert
        assertNotNull("Non-active provisioning outcomes must set persistent alert", alert)
        assertTrue(alert!!.contains("org/a"))
        assertTrue(alert.contains("ENG"))
        assertTrue(alert.contains("Missing repo scope"))
        assertTrue(alert.contains("Blocked in flight mode"))
        assertTrue("Toast must surface error flag for non-active provisioning", toasts.last().second)
        assertTrue(toasts.last().first.contains("org/a") && toasts.last().first.contains("ENG"))

        // Subsequent list refresh must NOT wipe the provisioning alert until explicitly dismissed.
        controller.refreshRoutines(refresh = true)
        assertEquals(alert, controller.state.value.routineProvisioningAlert)
        controller.dismissRoutineProvisioningAlert()
        assertNull(controller.state.value.routineProvisioningAlert)
    }

    @Test
    fun `P2-3 all event catalog entries are mapped and fully localized in EN and zh-CN without English fallbacks`() {
        val enXml = parseStringsXml(File("src/main/res/values/strings_work.xml"))
        val zhXml = parseStringsXml(File("src/main/res/values-zh-rCN/strings_work.xml"))
        val idToName = R.string::class.java.fields.associate { field ->
            field.getInt(null) to field.name
        }
        val cjkRegex = Regex("[\\u4E00-\\u9FFF]")

        var totalChecked = 0
        for (spec in RoutineEventListenerCodec.SOURCES) {
            for (evt in spec.events) {
                val resId = RoutineEventCatalogResources.eventLabelResId(spec.source, evt)
                assertNotNull("Missing RoutineEventCatalogResources mapping for ${spec.source}.$evt", resId)
                val resName = idToName[resId]
                assertNotNull("Unknown R.string field for ${spec.source}.$evt", resName)
                val enText = enXml[resName]
                val zhText = zhXml[resName]
                assertFalse("Missing EN string $resName for ${spec.source}.$evt", enText.isNullOrBlank())
                assertFalse("Missing zh-CN string $resName for ${spec.source}.$evt", zhText.isNullOrBlank())
                assertTrue(
                    "zh-CN string $resName='$zhText' for ${spec.source}.$evt must contain localized Chinese characters",
                    cjkRegex.containsMatchIn(zhText!!),
                )
                totalChecked += 1
            }
        }
        assertTrue("Expected at least 35 catalog event pairs, checked $totalChecked", totalChecked >= 35)
    }

    @Test
    fun `P2-6 RoutineRunDto decodes folded_event_count 0 1 20 external_delivery_status and sanitizes delivery detail`() {
        fun decodeRun(foldedCount: Int): RoutineRunDto {
            val runJson = """
                {
                  "id": "rr_p2_$foldedCount",
                  "tenant_id": "ten_1",
                  "room_id": "room_1",
                  "routine_id": "rt_evt_p2",
                  "trigger_kind": "event_listener",
                  "status": "succeeded",
                  "started_at": "2026-12-16T08:00:00Z",
                  "finished_at": "2026-12-16T08:01:00Z",
                  "folded_event_count": $foldedCount,
                  "external_delivery_status": "blocked_airgap",
                  "external_delivery_detail": "Paused (token wh_0123456789abcdef /ingest/secret-hook)",
                  "created_at": "2026-12-16T08:00:00Z",
                  "updated_at": "2026-12-16T08:01:00Z"
                }
            """.trimIndent()
            return CoreBridgeJson.decodeFromJsonElement(CoreBridgeJson.parseToJsonElement(runJson))
        }

        val runZero = decodeRun(0)
        assertEquals(0, runZero.foldedEventCount)
        assertNull(formatFoldedEventCountBadge(runZero.foldedEventCount, "Folded 1 follow-up event") { "Folded $it follow-up events" })

        val runOne = decodeRun(1)
        assertEquals(1, runOne.foldedEventCount)
        assertEquals(
            "Folded 1 follow-up event",
            formatFoldedEventCountBadge(runOne.foldedEventCount, "Folded 1 follow-up event") { "Folded $it follow-up events" },
        )

        val runCap = decodeRun(20)
        assertEquals(RoutineRunTriggerKind.EVENT_LISTENER, runCap.parsedTriggerKind)
        assertEquals(20, runCap.foldedEventCount)
        assertEquals(
            "Folded 20 follow-up events",
            formatFoldedEventCountBadge(runCap.foldedEventCount, "Folded 1 follow-up event") { "Folded $it follow-up events" },
        )
        assertEquals(RoutineExternalDeliveryStatus.BLOCKED_AIRGAP, runCap.parsedExternalDeliveryStatus)
        val sanitized = RoutineExternalTargetCodec.sanitizeDeliveryDetail(runCap.externalDeliveryDetail)
        assertFalse(sanitized.contains("wh_0123456789abcdef"))
        assertFalse(sanitized.contains("/ingest/secret-hook"))
        assertTrue(sanitized.contains("[redacted]"))
    }

    private fun parseStringsXml(file: File): Map<String, String> {
        assertTrue("Expected strings XML at ${file.absolutePath}", file.exists())
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val out = mutableMapOf<String, String>()
        for (i in 0 until nodes.length) {
            val node = nodes.item(i)
            val name = node.attributes?.getNamedItem("name")?.nodeValue ?: continue
            out[name] = node.textContent.orEmpty()
        }
        return out
    }
}
