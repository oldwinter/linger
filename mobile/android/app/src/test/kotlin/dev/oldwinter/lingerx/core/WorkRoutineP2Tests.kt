package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.screens.renderRoutineRunFoldedBadgeLabel
import dev.oldwinter.lingerx.ui.screens.resolveRoutineRunFoldedBadgeSpec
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

class WorkRoutineP2Tests {

    @Test
    fun `event rules ignore non-string fields and malformed array members in drafts and chips`() {
        val rule = CoreBridgeJson.parseToJsonElement(
            """{"source":{},"event":[],"in":[{},null,42," ops "],"from":[[],false,"dev"],"except":{},"subject":[],"label":{},"project":[],"on":{},"contains":[],"webhook_id":{}}""",
        ).jsonObject
        val draft = RoutineEventListenerCodec.fromJsonList(listOf(rule)).single()
        assertEquals("slack", draft.source)
        assertEquals(listOf("ops"), draft.inItems)
        assertEquals(listOf("dev"), draft.fromItems)
        assertTrue(draft.exceptItems.isEmpty())
        assertNull(draft.savedContainsRaw)
        assertEquals("in=ops from=dev", RoutineEventListenerCodec.formatRedactedChip(rule))
    }

    @Test
    fun `work dirty resets alerts and webhooks and ignores an old save after scope changes`() = runBlocking {
        val toasts = mutableListOf<String>()
        var savedCount = 0
        var resetDuringSave = false
        lateinit var controller: WorkController
        val gateway = object : WorkCoreGateway {
            override val isActive = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                if (type == "work.routine.webhooks") {
                    return ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"items":[{"id":"hook","name":"Test"}]}"""),
                    )
                }
                if (type != "work.routine.create") return ActionResponseDto(ok = true)
                if (resetDuringSave) controller.resetRoutineScope()
                return ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"routine":{"id":"rt_old","room_id":"room_1","name":"Old","instruction":"Watch","revision":1,"webhook_provisioning":[{"provider":"github","target":"org/repo","status":"failed"}]}}""",
                    ),
                )
            }
        }
        controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, _ -> toasts.add(msg) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val draft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Watch",
            instruction = "Watch",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("org/repo"))),
        )
        controller.loadRoutineWebhooks()
        controller.saveRoutine(draft, "Saved") { savedCount++ }
        assertEquals(1, controller.state.value.routineWebhooks.size)
        assertEquals(1, controller.state.value.routineProvisioningAlerts.size)
        controller.onDirty(listOf("work"))
        val reset = controller.state.value
        assertTrue(reset.routineWebhooks.isEmpty())
        assertEquals(RoutineWebhooksLoadState.IDLE, reset.routineWebhooksState)
        assertTrue(reset.routineProvisioningAlerts.isEmpty())

        resetDuringSave = true
        controller.saveRoutine(draft, "Saved") { savedCount++ }
        assertTrue(controller.state.value.routineScopeToken > reset.routineScopeToken)
        assertTrue(controller.state.value.routineProvisioningAlerts.isEmpty())
        assertFalse(controller.state.value.routineSaveBusy)
        assertEquals(1, savedCount)
        assertEquals(1, toasts.size)
    }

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

        // F12: Exercise WorkRoutineDetailSheet's actual folded-badge branch against real EN and zh-CN XML resources.
        val enXml = parseStringsXml(File("src/main/res/values/strings_work.xml"))
        val zhXml = parseStringsXml(File("src/main/res/values-zh-rCN/strings_work.xml"))
        val idToName = R.string::class.java.fields.associate { field ->
            field.getInt(null) to field.name
        }
        val resolveEn: (Int) -> String = { resId ->
            val key = idToName[resId] ?: error("Unknown string resource id $resId")
            enXml[key] ?: error("Missing EN string $key")
        }
        val resolveZh: (Int) -> String = { resId ->
            val key = idToName[resId] ?: error("Unknown string resource id $resId")
            zhXml[key] ?: error("Missing zh-CN string $key")
        }

        // 0 -> badge omitted
        assertNull(resolveRoutineRunFoldedBadgeSpec(runZero))
        assertNull(renderRoutineRunFoldedBadgeLabel(runZero, resolveEn))
        assertNull(renderRoutineRunFoldedBadgeLabel(runZero, resolveZh))

        // 1 -> singular resource (exact match, never plural)
        val specOne = resolveRoutineRunFoldedBadgeSpec(runOne)
        assertEquals(R.string.work_routines_run_folded_event_one, specOne?.resId)
        assertNull(specOne?.formatArg)
        assertEquals("Folded 1 follow-up event", renderRoutineRunFoldedBadgeLabel(runOne, resolveEn))
        assertEquals(
            "\u672c\u6b21\u5408\u5e76\u5904\u7406 1 \u6761\u540e\u7eed\u4e8b\u4ef6",
            renderRoutineRunFoldedBadgeLabel(runOne, resolveZh),
        )

        // 20 -> cap plural resource
        val specCap = resolveRoutineRunFoldedBadgeSpec(runCap)
        assertEquals(R.string.work_routines_run_folded_events, specCap?.resId)
        assertEquals(20, specCap?.formatArg)
        assertEquals("Folded 20 follow-up events", renderRoutineRunFoldedBadgeLabel(runCap, resolveEn))
        assertEquals(
            "\u672c\u6b21\u5408\u5e76\u5904\u7406 20 \u6761\u540e\u7eed\u4e8b\u4ef6",
            renderRoutineRunFoldedBadgeLabel(runCap, resolveZh),
        )
    }

    @Test
    fun `F01 F10 two-rule redacted-path locks session and org dot github is allowed for manual filter`() {
        // F01: Both [REDACTED] and [redacted-path] (mixed case & embedded) lock the entire session
        // when rule A contains a placeholder and rule B is normal.
        val markers = listOf(
            "[REDACTED]",
            "[redacted]",
            "[redacted-path]",
            "[Redacted-Path]",
            "failed reading [redacted-path]/build.log",
            "prefix [ReDaCtEd] suffix",
        )
        for (marker in markers) {
            val rt = RoutineRecordDto(
                id = "rt_f01",
                roomId = "room_1",
                name = "Path watcher",
                instruction = "Check build log",
                revision = 5L,
                cadence = CoreBridgeJson.parseToJsonElement(
                    """{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"slack","event":"message","contains":"$marker"},{"source":"github","event":"pr_opened","in":["org/repo"]}]}""",
                ),
            )
            val draft = RoutineCadenceCodec.fromRoutine(rt)
            assertTrue("Expected marker '$marker' to lock event_listener rules", draft.eventRulesRedactedLocked)

            // Attempting to edit sibling rule B must NOT submit cadence.
            val editedSibling = draft.copy(
                name = "Path watcher v2",
                eventRules = draft.eventRules.mapIndexed { i, r ->
                    if (i == 1) r.copy(event = "pr_merged") else r
                },
            )
            val renamePayload = RoutineCadenceCodec.buildUpdatePayload(editedSibling)
            assertNotNull("Name-only PATCH must still succeed when rules are locked", renamePayload)
            assertEquals("Path watcher v2", renamePayload!!["name"]?.jsonPrimitive?.content)
            assertFalse("Locked redacted rules must omit cadence on PATCH", renamePayload.containsKey("cadence"))
            assertNull("buildCadence must reject locked redacted rules", RoutineCadenceCodec.buildCadence(editedSibling))

            // Manually introducing either marker into unlocked drafts is also rejected.
            val introducedDraft = RoutineCadenceCodec.defaultDraft("room_1").copy(
                name = "Bad",
                instruction = "Run",
                kind = RoutineCadenceKind.EVENT_LISTENER,
                eventRules = listOf(
                    RoutineEventRuleDraft(source = "slack", event = "message", contains = marker),
                    RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("org/repo")),
                ),
            )
            assertEquals(RoutineFormError.EVENT_RULES_REDACTED, RoutineCadenceCodec.validateForm(introducedDraft))
            assertNull(RoutineCadenceCodec.buildCadence(introducedDraft))
        }

        // F10 & R4-06: `org/.github` and `bearer-tools/alerts` are ineligible for strict auto-provision.
        assertTrue(RoutineEventListenerCodec.isValidGitHubFilterRepoScope("org/.github"))
        assertFalse(RoutineEventListenerCodec.isValidGitHubRepoScope("org/.github"))
        assertFalse(RoutineEventListenerCodec.isValidGitHubRepoScope("bearer-tools/alerts"))
        assertTrue(RoutineEventListenerCodec.isValidGitHubRepoScope("oldwinter/linger"))
        assertFalse(RoutineEventListenerCodec.isValidGitHubFilterRepoScope("just-repo"))
        val dotGithubDraft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Org dot github watcher",
            instruction = "Watch org/.github",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(
                RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("org/.github")),
                RoutineEventRuleDraft(source = "slack", event = "message", inItems = listOf("ops")),
            ),
        )
        assertNull(RoutineCadenceCodec.validateForm(dotGithubDraft))
        assertNotNull(RoutineCadenceCodec.buildCreatePayload(dotGithubDraft))
    }

    @Test
    fun `F03 F06 webhook picker sanitizes all secret families clears stale options on paired rejection and preserves opaque selection`() = runBlocking {
        // F03: Aligned synthetic webhook display name guard across all backend secret families.
        assertEquals("Deploy Alerts", RoutineExternalTargetCodec.sanitizeWebhookDisplayName("Deploy Alerts"))
        assertEquals("Basic Alerts", RoutineExternalTargetCodec.sanitizeWebhookDisplayName("Basic Alerts"))
        val sensitiveNames = listOf(
            "Bearer-prod-token-12345",
            "bearer-short",
            "Bearer supersecrettoken123",
            "xapp-1-a0123456789-0123456789abcdef",
            "XApp-2-A0987654321-AbCdEf0123456789",
            "th_pat_abcdef1234567890",
            "th_agent_0123456789abcdef",
            "wh_0123456789abcdef",
            "/webhooks/prod-secret-path",
            "/hooks/v1/wh_abc12345678",
            "whsec_abcdef123456",
            "Basic dXNlcjpwYXNz",
            "deploy_ghp_1234567890abcdef",
            "ci_gho_abcdef1234",
            "prod_AKIAIOSFODNN7EXAMPLE",
            "prod_ASIAIOSFODNN7EXAMPLE",
            "deploy_ASIAIOSFODNN7EXAMPLE_hook",
            "AIzaSyDummySyntheticKey1234567890abc",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456",
        )
        for (bad in sensitiveNames) {
            assertNull("Expected sensitive webhook name '$bad' to be masked", RoutineExternalTargetCodec.sanitizeWebhookDisplayName(bad))
        }

        // R3-02: Verify rendered localized fallback labels (EN + zh-CN XML) for underscore-separated
        // GitHub/AWS webhook names while benign labels such as "Basic Alerts" stay visible.
        val enXml = parseStringsXml(File("src/main/res/values/strings_work.xml"))
        val zhXml = parseStringsXml(File("src/main/res/values-zh-rCN/strings_work.xml"))
        val enHiddenTmpl = enXml["work_routines_filter_webhook_hidden_name"] ?: error("Missing EN hidden webhook name")
        val zhHiddenTmpl = zhXml["work_routines_filter_webhook_hidden_name"] ?: error("Missing zh-CN hidden webhook name")
        assertEquals(
            "Basic Alerts",
            RoutineExternalTargetCodec.renderWebhookOptionDisplayLabel("Basic Alerts", 1) { String.format(enHiddenTmpl, it) },
        )
        for ((idx, underscoreSecret) in listOf(
            "deploy_ghp_1234567890abcdef",
            "prod_AKIAIOSFODNN7EXAMPLE",
            "prod_ASIAIOSFODNN7EXAMPLE",
        ).withIndex()) {
            val enLabel = RoutineExternalTargetCodec.renderWebhookOptionDisplayLabel(underscoreSecret, idx + 1) {
                String.format(enHiddenTmpl, it)
            }
            val zhLabel = RoutineExternalTargetCodec.renderWebhookOptionDisplayLabel(underscoreSecret, idx + 1) {
                String.format(zhHiddenTmpl, it)
            }
            assertEquals("Hidden-name webhook #${idx + 1}", enLabel)
            assertFalse(enLabel.contains(underscoreSecret))
            assertTrue(zhLabel.contains("#${idx + 1}"))
            assertFalse(zhLabel.contains(underscoreSecret))
        }

        // F06: (a) Available endpoint list loads sanitized named options; (b) paired route rejection clears stale options.
        var mode = "available"
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                if (type == "work.routine.webhooks") {
                    return when (mode) {
                        "available" -> ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"items":[{"id":"wh_live_1","name":"Deploy Alerts","adapter":"generic","enabled":true},{"id":"wh_live_2","name":"Bearer-prod-secret","adapter":"generic","enabled":true},{"id":"wh_live_3","name":"xapp-1-a0123456789-0123456789abcdef","adapter":"generic","enabled":true},{"id":"wh_live_4","name":"deploy_ghp_1234567890abcdef","adapter":"generic","enabled":true},{"id":"wh_live_5","name":"prod_AKIAIOSFODNN7EXAMPLE","adapter":"generic","enabled":true},{"id":"wh_live_6","name":"Basic Alerts","adapter":"generic","enabled":true}]}""",
                            ),
                        )
                        "paired_rejected" -> ActionResponseDto(
                            ok = false,
                            code = "WEBHOOKS_UNSUPPORTED_VIA_GATEWAY",
                            message = "path not allowed on paired gateway",
                        )
                        else -> ActionResponseDto(ok = false, code = "TIMEOUT", message = "timed out")
                    }
                }
                return ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // (a) Named webhooks available -> sanitized before caching into WorkUiState.
        controller.loadRoutineWebhooks()
        assertEquals(RoutineWebhooksLoadState.LOADED, controller.state.value.routineWebhooksState)
        assertEquals(6, controller.state.value.routineWebhooks.size)
        assertEquals("Deploy Alerts", controller.state.value.routineWebhooks[0].name)
        assertEquals("", controller.state.value.routineWebhooks[1].name)
        assertEquals("", controller.state.value.routineWebhooks[2].name)
        assertEquals("", controller.state.value.routineWebhooks[3].name)
        assertEquals("", controller.state.value.routineWebhooks[4].name)
        assertEquals("Basic Alerts", controller.state.value.routineWebhooks[5].name)

        // Existing rule with an opaque configured webhookId preserves it cleanly.
        val existingRule = RoutineEventRuleDraft(source = "webhook", event = "call", webhookId = "wh_existing_opaque")

        // (b) Paired route rejection MUST immediately clear stale options, expose UNAVAILABLE_PAIRED + error,
        //     while existing opaque webhook selection remains untouched in draft/JSON.
        mode = "paired_rejected"
        controller.loadRoutineWebhooks()
        assertTrue("Stale webhook options must be cleared on paired rejection", controller.state.value.routineWebhooks.isEmpty())
        assertEquals(RoutineWebhooksLoadState.UNAVAILABLE_PAIRED, controller.state.value.routineWebhooksState)
        assertFalse(controller.state.value.routineWebhooksError.isNullOrBlank())

        val jsonRules = RoutineEventListenerCodec.toJsonList(listOf(existingRule))
        assertEquals("wh_existing_opaque", jsonRules.first()["webhook_id"]?.jsonPrimitive?.content)

        // Retry after transport becomes available reloads named options cleanly.
        mode = "available"
        controller.loadRoutineWebhooks()
        assertEquals(RoutineWebhooksLoadState.LOADED, controller.state.value.routineWebhooksState)
        assertEquals(6, controller.state.value.routineWebhooks.size)
        assertNull(controller.state.value.routineWebhooksError)
    }

    @Test
    fun `F04 failed live owner read blocks cached redacted once_wait from writing placeholder back on deadline change`() = runBlocking {
        val toasts = mutableListOf<Pair<String, Boolean>>()
        val calls = mutableListOf<String>()
        var getMode = "error_response"
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                calls.add(type)
                return when (type) {
                    "work.routine.get" -> when (getMode) {
                        "error_response" -> ActionResponseDto(ok = false, code = "NOT_CONNECTED", message = "offline")
                        "exception" -> throw RuntimeException("socket reset")
                        else -> ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_wait_1","room_id":"room_1","name":"Wait hook","instruction":"Run","revision":4,"cadence":{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"webhook","wait_event_key":"wh_live_owner_key_999"}}}""",
                            ),
                        )
                    }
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

        val cachedMaskedWait = RoutineRecordDto(
            id = "rt_wait_1",
            roomId = "room_1",
            name = "Wait hook",
            instruction = "Run",
            revision = 4L,
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"webhook","wait_event_key":"[redacted]"}""",
            ),
        )
        assertTrue(cachedMaskedWait.requiresLiveOwnerFetchForEdit)

        // 1. Error response path: onLoaded MUST NOT be called with cached [redacted] wait key.
        var loadedCount = 0
        controller.fetchRoutineForEdit(cachedMaskedWait) { loadedCount += 1 }
        assertEquals(0, loadedCount)
        assertTrue(toasts.last().second)

        // 2. Exception path: onLoaded MUST NOT be called with cached [redacted] wait key.
        getMode = "exception"
        controller.fetchRoutineForEdit(cachedMaskedWait) { loadedCount += 1 }
        assertEquals(0, loadedCount)
        assertTrue(toasts.last().second)

        // 3. Defense in depth: even if a draft is created from cached [redacted] / [redacted-path] wait key,
        //    changing the deadline after reconnect NEVER serializes cadence with [redacted], while rename-only omits cadence.
        val cachedDraft = RoutineCadenceCodec.fromRoutine(cachedMaskedWait)
        assertTrue(cachedDraft.waitEventKeyRedactedLocked)
        val deadlineMoved = cachedDraft.copy(onceDate = "2026-12-25", hour = 14)
        assertFalse(deadlineMoved.shouldSendCadenceOnUpdate)
        assertNull(RoutineCadenceCodec.buildCadence(deadlineMoved))
        assertNull(RoutineCadenceCodec.buildUpdatePayload(deadlineMoved))

        val renameOnly = cachedDraft.copy(name = "Wait hook renamed")
        val renamePayload = RoutineCadenceCodec.buildUpdatePayload(renameOnly)
        assertNotNull(renamePayload)
        assertFalse(renamePayload!!.containsKey("cadence"))

        // 4. After reconnect, live owner fetch returns real unmasked key -> deadline change submits real key.
        getMode = "live_ok"
        var freshRecord: RoutineRecordDto? = null
        controller.fetchRoutineForEdit(cachedMaskedWait) { freshRecord = it }
        assertNotNull(freshRecord)
        val liveDraft = RoutineCadenceCodec.fromRoutine(freshRecord!!)
        assertFalse(liveDraft.waitEventKeyRedactedLocked)
        val liveDeadlineMoved = liveDraft.copy(onceDate = "2026-12-25", hour = 14)
        val livePayload = RoutineCadenceCodec.buildUpdatePayload(liveDeadlineMoved)
        assertNotNull(livePayload)
        val sentKey = livePayload!!["cadence"]?.jsonObject?.get("wait_event_key")?.jsonPrimitive?.content
        assertEquals("wh_live_owner_key_999", sentKey)
    }

    @Test
    fun `R3-03 daily routine with masked instruction and precheck requires live owner read and blocks partial placeholder writeback`() = runBlocking {
        val toasts = mutableListOf<Pair<String, Boolean>>()
        var getMode = "error_response"
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.routine.get" -> when (getMode) {
                    "error_response" -> ActionResponseDto(ok = false, code = "NOT_CONNECTED", message = "offline")
                    "exception" -> throw RuntimeException("connection reset")
                    else -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"routine":{"id":"rt_daily_masked","room_id":"room_1","name":"Daily secret sync","instruction":"Sync with token live-owner-value-42","precheck_command":"curl -H \"Authorization: Bearer live-owner-value-42\" https://api.example.com","revision":7,"cadence":{"kind":"daily","timezone":"UTC","hour":9,"minute":0}}}""",
                        ),
                    )
                }
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, err -> toasts.add(msg to err) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val cachedDailyMasked = RoutineRecordDto(
            id = "rt_daily_masked",
            roomId = "room_1",
            name = "Daily secret sync",
            instruction = "Sync with token [REDACTED]",
            precheckCommand = "curl -H \"Authorization: [REDACTED]\" https://api.example.com",
            revision = 7L,
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"UTC","hour":9,"minute":0}"""),
        )
        assertTrue(cachedDailyMasked.requiresLiveOwnerFetchForEdit)

        // Also verify a masked name alone requires live owner fetch.
        val cachedMaskedNameOnly = RoutineRecordDto(
            id = "rt_daily_name_masked",
            roomId = "room_1",
            name = "Sync [REDACTED]",
            instruction = "Plain instruction",
            revision = 2L,
            cadence = CoreBridgeJson.parseToJsonElement("""{"kind":"daily","timezone":"UTC","hour":9,"minute":0}"""),
        )
        assertTrue(cachedMaskedNameOnly.requiresLiveOwnerFetchForEdit)

        // 1. Live read error response -> MUST NOT open cached masked Daily routine.
        var loadedCount = 0
        controller.fetchRoutineForEdit(cachedDailyMasked) { loadedCount += 1 }
        assertEquals(0, loadedCount)
        assertTrue(toasts.last().second)

        // 2. Live read exception -> MUST NOT open cached masked Daily routine.
        getMode = "exception"
        controller.fetchRoutineForEdit(cachedDailyMasked) { loadedCount += 1 }
        assertEquals(0, loadedCount)
        assertTrue(toasts.last().second)

        // 3. Defense in depth: even if a draft is built from the cached masked Daily routine,
        //    projected fields are locked and partial text appends NEVER write placeholders back.
        val cachedDraft = RoutineCadenceCodec.fromRoutine(cachedDailyMasked)
        assertFalse(cachedDraft.nameRedactedLocked)
        assertTrue(cachedDraft.instructionRedactedLocked)
        assertTrue(cachedDraft.precheckCommandRedactedLocked)

        val appendedInstruction = cachedDraft.copy(instruction = "${cachedDraft.instruction}\nExtra note")
        assertFalse(appendedInstruction.hasAnyUpdateChange)
        assertNull(RoutineCadenceCodec.buildUpdatePayload(appendedInstruction))

        val appendedPrecheck = cachedDraft.copy(precheckCommand = "${cachedDraft.precheckCommand} && echo ok")
        assertFalse(appendedPrecheck.hasAnyUpdateChange)
        assertNull(RoutineCadenceCodec.buildUpdatePayload(appendedPrecheck))

        // Renaming an unmasked field omits locked masked instruction & precheck_command.
        val safeRename = cachedDraft.copy(
            name = "Daily secret sync v2",
            instruction = "${cachedDraft.instruction}\nAppended while locked",
            precheckCommand = "${cachedDraft.precheckCommand} && echo bad",
        )
        val renamePayload = RoutineCadenceCodec.buildUpdatePayload(safeRename)
        assertNotNull(renamePayload)
        assertEquals("Daily secret sync v2", renamePayload!!["name"]?.jsonPrimitive?.content)
        assertFalse(renamePayload.containsKey("instruction"))
        assertFalse(renamePayload.containsKey("precheck_command"))

        // 4. After reconnect, live owner read succeeds -> partial text edits submit real unmasked content.
        getMode = "live_ok"
        var fresh: RoutineRecordDto? = null
        controller.fetchRoutineForEdit(cachedDailyMasked) { fresh = it }
        assertNotNull(fresh)
        val liveDraft = RoutineCadenceCodec.fromRoutine(fresh!!)
        assertFalse(liveDraft.instructionRedactedLocked)
        assertFalse(liveDraft.precheckCommandRedactedLocked)
        val liveEdited = liveDraft.copy(
            instruction = "${liveDraft.instruction} and post summary",
            precheckCommand = "${liveDraft.precheckCommand} --fail",
        )
        val livePayload = RoutineCadenceCodec.buildUpdatePayload(liveEdited)
        assertNotNull(livePayload)
        assertEquals(
            "Sync with token live-owner-value-42 and post summary",
            livePayload!!["instruction"]?.jsonPrimitive?.content,
        )
        assertEquals(
            "curl -H \"Authorization: Bearer live-owner-value-42\" https://api.example.com --fail",
            livePayload["precheck_command"]?.jsonPrimitive?.content,
        )
    }

    @Test
    fun `F05 bounded COUNT and UNTIL RRULEs defer to TeamHub while unbounded violations are still caught`() {
        // Bounded valid schedules deferred to TeamHub (anchor/remaining count/UNTIL horizon are server-authoritative).
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=9;BYMINUTE=0,5;COUNT=2"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=9;BYMINUTE=0,5;UNTIL=20261216T090400Z"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55;UNTIL=20261216T235000Z"))
        // Unbounded violations still caught.
        assertEquals(
            RoutineRRuleError.TOO_FREQUENT,
            RoutineRRuleCodec.validate("FREQ=DAILY;BYHOUR=0,23;BYMINUTE=0,55"),
        )
        assertEquals(
            RoutineRRuleError.TOO_FREQUENT,
            RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,5"),
        )
        // Valid sparse unbounded rules remain accepted.
        assertNull(RoutineRRuleCodec.validate("FREQ=HOURLY;BYHOUR=9;BYMINUTE=0,55"))
        assertNull(RoutineRRuleCodec.validate("FREQ=DAILY;INTERVAL=2;BYHOUR=0,23;BYMINUTE=0,55"))
    }

    @Test
    fun `F07 retains 4 mixed non-success provisioning outcomes with long hints across refreshes until dismissed`() = runBlocking {
        val hint1 = "Repository oldwinter/alpha needs admin:repo_hook OAuth permission or a manual GitHub webhook."
        val hint2 = "Linear team OPS is blocked in flight mode; reconnect and save again or configure manually."
        val hint3 = "Repository oldwinter/gamma returned 403 Forbidden due to missing repository admin access."
        val hint4 = "Repository oldwinter/delta failed upstream registration after retries; please configure manually."

        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.routine.create" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"routine":{"id":"rt_f07","room_id":"room_1","name":"Four targets","instruction":"Monitor","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]},"webhook_provisioning":[{"provider":"github","target":"oldwinter/ok","status":"active","hint":"Active"},{"provider":"github","target":"oldwinter/alpha","status":"manual_required","hint":"$hint1"},{"provider":"linear","target":"OPS","status":"air_gapped_blocked","hint":"$hint2"},{"provider":"github","target":"oldwinter/gamma","status":"forbidden","hint":"$hint3"},{"provider":"github","target":"oldwinter/delta","status":"failed","hint":"$hint4"}]}}""",
                    ),
                )
                "work.routine.list" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"items":[{"id":"rt_f07","room_id":"room_1","name":"Four targets","instruction":"Monitor","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]}}],"offline":false}""",
                    ),
                )
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val draft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Four targets",
            instruction = "Monitor",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(
                RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("oldwinter/alpha")),
            ),
        )
        val done = CompletableDeferred<Unit>()
        controller.saveRoutine(draft, successToast = "Saved") { done.complete(Unit) }
        withTimeout(2000) { done.await() }

        // Refresh list (which omits webhook_provisioning) -> all 4 items remain individually accessible without truncation.
        controller.refreshRoutines(refresh = true)
        val alertState = controller.state.value.routineProvisioningAlertState
        assertNotNull(alertState)
        assertEquals(4, alertState!!.items.size)
        assertEquals("oldwinter/alpha", alertState.items[0].target)
        assertEquals(hint1, alertState.items[0].hint)
        assertEquals("OPS", alertState.items[1].target)
        assertEquals(hint2, alertState.items[1].hint)
        assertEquals("oldwinter/gamma", alertState.items[2].target)
        assertEquals("forbidden", alertState.items[2].status)
        assertEquals(hint3, alertState.items[2].hint)
        assertEquals("oldwinter/delta", alertState.items[3].target)
        assertEquals("failed", alertState.items[3].status)
        assertEquals(hint4, alertState.items[3].hint)

        // Only explicit dismissal clears the alert state.
        controller.dismissRoutineProvisioningAlert()
        assertNull(controller.state.value.routineProvisioningAlertState)
        assertNull(controller.state.value.routineProvisioningAlert)
    }

    @Test
    fun `R3-04 rename without provisioning keeps unresolved alerts and second routine failure coexists without overwriting`() = runBlocking {
        var updateCount = 0
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.routine.create" -> {
                    val name = payload?.jsonObject?.get("name")?.jsonPrimitive?.content.orEmpty()
                    if (name == "Routine One") {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_1","room_id":"room_1","name":"Routine One","instruction":"Monitor 1","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]},"webhook_provisioning":[{"provider":"github","target":"oldwinter/alpha","status":"manual_required","hint":"Need scope"},{"provider":"linear","target":"OPS","status":"air_gapped_blocked","hint":"Flight mode"}]}}""",
                            ),
                        )
                    } else {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_2","room_id":"room_1","name":"Routine Two","instruction":"Monitor 2","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/beta"]}]},"webhook_provisioning":[{"provider":"github","target":"oldwinter/beta","status":"forbidden","hint":"403 Forbidden"}]}}""",
                            ),
                        )
                    }
                }
                "work.routine.list" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"items":[{"id":"rt_1","room_id":"room_1","name":"Routine One","instruction":"Monitor 1","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]}}],"offline":false}""",
                    ),
                )
                "work.routine.update" -> {
                    updateCount += 1
                    if (updateCount == 1) {
                        // Rename-only PATCH omits webhook_provisioning completely.
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_1","room_id":"room_1","name":"Routine One Renamed","instruction":"Monitor 1","revision":2,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]}}}""",
                            ),
                        )
                    } else {
                        // Explicit per-target resolution for oldwinter/alpha ONLY.
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_1","room_id":"room_1","name":"Routine One Renamed","instruction":"Monitor 1","revision":3,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["oldwinter/alpha"]}]},"webhook_provisioning":[{"provider":"github","target":"oldwinter/alpha","status":"active","hint":"Auto-connected"}]}}""",
                            ),
                        )
                    }
                }
                "work.routine.delete" -> ActionResponseDto(ok = true, data = CoreBridgeJson.parseToJsonElement("""{"deleted":true}"""))
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. Create Routine One with 2 unresolved targets.
        val draft1 = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Routine One",
            instruction = "Monitor 1",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("oldwinter/alpha"))),
        )
        val done1 = CompletableDeferred<Unit>()
        controller.saveRoutine(draft1, successToast = "Saved") { done1.complete(Unit) }
        withTimeout(2000) { done1.await() }
        assertEquals(1, controller.state.value.routineProvisioningAlerts.size)
        assertEquals(2, controller.state.value.routineProvisioningAlerts.first().items.size)

        // 2. Refresh list, then rename Routine One (PATCH without cadence -> empty provisioning) -> MUST retain both unresolved targets!
        controller.refreshRoutines(refresh = true)
        val rt1 = controller.state.value.routines.first { it.id == "rt_1" }
        val renameDraft = RoutineCadenceCodec.fromRoutine(rt1).copy(name = "Routine One Renamed")
        val doneRename = CompletableDeferred<Unit>()
        controller.saveRoutine(renameDraft, successToast = "Saved") { doneRename.complete(Unit) }
        withTimeout(2000) { doneRename.await() }
        assertEquals(1, controller.state.value.routineProvisioningAlerts.size)
        assertEquals("Routine One Renamed", controller.state.value.routineProvisioningAlerts.first().routineName)
        assertEquals(2, controller.state.value.routineProvisioningAlerts.first().items.size)

        // 3. Create Routine Two with a failing target BEFORE dismissing Routine One -> BOTH coexist!
        val draft2 = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Routine Two",
            instruction = "Monitor 2",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("oldwinter/beta"))),
        )
        val done2 = CompletableDeferred<Unit>()
        controller.saveRoutine(draft2, successToast = "Saved") { done2.complete(Unit) }
        withTimeout(2000) { done2.await() }
        assertEquals(2, controller.state.value.routineProvisioningAlerts.size)
        assertEquals(3, controller.state.value.routineProvisioningAlertState?.items?.size)

        // 4. Resolve ONLY oldwinter/alpha on Routine One -> OPS on Routine One AND beta on Routine Two stay!
        val rt1v2 = controller.state.value.routines.first { it.id == "rt_1" }
        val resolveAlphaDraft = RoutineCadenceCodec.fromRoutine(rt1v2).copy(
            eventRules = listOf(RoutineEventRuleDraft(source = "github", event = "pr_merged", inItems = listOf("oldwinter/alpha"))),
        )
        val doneResolve = CompletableDeferred<Unit>()
        controller.saveRoutine(resolveAlphaDraft, successToast = "Saved") { doneResolve.complete(Unit) }
        withTimeout(2000) { doneResolve.await() }
        val rt1Alert = controller.state.value.routineProvisioningAlerts.first { it.routineId == "rt_1" }
        assertEquals(listOf("OPS"), rt1Alert.items.map { it.target })
        assertEquals(2, controller.state.value.routineProvisioningAlerts.size)

        // 5. Delete Routine Two -> ONLY Routine Two's alert is removed; Routine One's OPS remains!
        val rt2 = controller.state.value.routines.first { it.id == "rt_2" }
        controller.deleteRoutine(rt2, deletedToast = "Deleted")
        assertEquals(listOf("rt_1"), controller.state.value.routineProvisioningAlerts.map { it.routineId })

        // 6. Explicit per-routine dismiss clears Routine One.
        controller.dismissRoutineProvisioningAlert("rt_1")
        assertTrue(controller.state.value.routineProvisioningAlerts.isEmpty())
        assertNull(controller.state.value.routineProvisioningAlertState)
    }

    @Test
    fun `R4-01 colliding redacted targets org wh_frontend and org wh_backend2 stay distinct via opaque SHA-256 keys`() = runBlocking {
        // Prove the production display sanitizer genuinely collapses both repository names to the same display text.
        assertEquals("org/[redacted]", RoutineExternalTargetCodec.sanitizeDeliveryDetail("org/wh_frontend"))
        assertEquals("org/[redacted]", RoutineExternalTargetCodec.sanitizeDeliveryDetail("org/wh_backend2"))

        val frontendKey = RoutineWebhookProvisioningFormatter.deriveTargetKey("GitHub", "ORG/wh_frontend")
        val backendKey = RoutineWebhookProvisioningFormatter.deriveTargetKey("github", "org/wh_backend2")
        assertEquals(64, frontendKey.length)
        assertEquals(64, backendKey.length)
        assertNotEquals(frontendKey, backendKey)
        assertFalse(frontendKey.contains("wh_frontend"))
        assertFalse(backendKey.contains("wh_backend2"))

        var updateStep = 0
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "work.routine.create" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"routine":{"id":"rt_collide","room_id":"room_1","name":"Colliding repos","instruction":"Watch repos","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["org/wh_frontend","org/wh_backend2"]}]},"webhook_provisioning":[{"provider":"github","target":"org/wh_frontend","status":"manual_required","hint":"Frontend hook required"},{"provider":"github","target":"org/wh_backend2","status":"forbidden","hint":"Backend2 permission denied"}]}}""",
                    ),
                )
                "work.routine.list" -> ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"items":[{"id":"rt_collide","room_id":"room_1","name":"Colliding repos","instruction":"Watch repos","revision":1,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_opened","in":["org/wh_frontend","org/wh_backend2"]}]}}],"offline":false}""",
                    ),
                )
                "work.routine.update" -> {
                    updateStep += 1
                    if (updateStep == 1) {
                        // Resolve ONLY org/wh_frontend; org/wh_backend2 must stay unresolved.
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_collide","room_id":"room_1","name":"Colliding repos","instruction":"Watch repos","revision":2,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_merged","in":["org/wh_frontend","org/wh_backend2"]}]},"webhook_provisioning":[{"provider":"github","target":"org/wh_frontend","status":"active","hint":"Auto-connected"}]}}""",
                            ),
                        )
                    } else {
                        // Resolve org/wh_backend2 -> alert clears cleanly.
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_collide","room_id":"room_1","name":"Colliding repos","instruction":"Watch repos","revision":3,"cadence":{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"github","event":"pr_closed","in":["org/wh_frontend","org/wh_backend2"]}]},"webhook_provisioning":[{"provider":"github","target":"org/wh_backend2","status":"reused","hint":"Reused"}]}}""",
                            ),
                        )
                    }
                }
                else -> ActionResponseDto(ok = true)
            }
        }

        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val createDraft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Colliding repos",
            instruction = "Watch repos",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(
                RoutineEventRuleDraft(
                    source = "github",
                    event = "pr_opened",
                    inItems = listOf("org/wh_frontend", "org/wh_backend2"),
                ),
            ),
        )
        val createDone = CompletableDeferred<Unit>()
        controller.saveRoutine(createDraft, successToast = "Saved") { createDone.complete(Unit) }
        withTimeout(2000) { createDone.await() }

        val alertBoth = controller.state.value.routineProvisioningAlerts.single()
        assertEquals(2, alertBoth.items.size)
        assertEquals(listOf("org/[redacted]", "org/[redacted]"), alertBoth.items.map { it.target })
        assertEquals(listOf(frontendKey, backendKey), alertBoth.items.map { it.targetKey })
        assertFalse(alertBoth.summaryText.contains(frontendKey))
        assertFalse(alertBoth.summaryText.contains(backendKey))
        assertFalse(alertBoth.summaryText.contains("wh_frontend"))
        assertFalse(alertBoth.summaryText.contains("wh_backend2"))
        assertFalse(alertBoth.items.first().toString().contains(frontendKey))
        assertFalse(alertBoth.items.last().toString().contains(backendKey))

        // Resolve ONLY org/wh_frontend -> org/wh_backend2 alert remains intact.
        val rt1 = controller.state.value.routines.first { it.id == "rt_collide" }
        val resolveOneDraft = RoutineCadenceCodec.fromRoutine(rt1).copy(
            eventRules = listOf(
                RoutineEventRuleDraft(
                    source = "github",
                    event = "pr_merged",
                    inItems = listOf("org/wh_frontend", "org/wh_backend2"),
                ),
            ),
        )
        val resolveOneDone = CompletableDeferred<Unit>()
        controller.saveRoutine(resolveOneDraft, successToast = "Saved") { resolveOneDone.complete(Unit) }
        withTimeout(2000) { resolveOneDone.await() }

        val alertRemaining = controller.state.value.routineProvisioningAlerts.single()
        assertEquals(1, alertRemaining.items.size)
        val remainingItem = alertRemaining.items.single()
        assertEquals(backendKey, remainingItem.targetKey)
        assertEquals("org/[redacted]", remainingItem.target)
        assertEquals("forbidden", remainingItem.status)
        assertEquals("Backend2 permission denied", remainingItem.hint)

        // Resolve org/wh_backend2 -> alert clears cleanly.
        val rt2 = controller.state.value.routines.first { it.id == "rt_collide" }
        val resolveTwoDraft = RoutineCadenceCodec.fromRoutine(rt2).copy(
            eventRules = listOf(
                RoutineEventRuleDraft(
                    source = "github",
                    event = "pr_closed",
                    inItems = listOf("org/wh_frontend", "org/wh_backend2"),
                ),
            ),
        )
        val resolveTwoDone = CompletableDeferred<Unit>()
        controller.saveRoutine(resolveTwoDraft, successToast = "Saved") { resolveTwoDone.complete(Unit) }
        withTimeout(2000) { resolveTwoDone.await() }

        assertTrue(controller.state.value.routineProvisioningAlerts.isEmpty())
        assertNull(controller.state.value.routineProvisioningAlertState)
    }

    @Test
    fun `F13 external target parity normalizes scoped hash enforces per-segment secret prefixes and canonical 256 limit`() {
        // Long Linear key & ordinary scoped channel stay valid.
        assertEquals(
            NormalizedExternalTarget("linear:ENG-123456789", "ENG-123456789"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "linear:ENG-123456789"),
        )
        // R3-07: Linear scope named `linear` and prefixed Linear URLs normalize identically to TeamHub.
        assertEquals(
            NormalizedExternalTarget("linear:linear:ENG-123", "linear:ENG-123"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "linear:linear:ENG-123"),
        )
        assertEquals(
            NormalizedExternalTarget("linear:ENG-42", "ENG-42"),
            RoutineExternalTargetCodec.normalize(
                RoutineResultsToMode.LINEAR_ISSUE,
                "linear:https://linear.app/acme/issue/eng-42/fix-bug",
            ),
        )
        // R3-08: Webhook-name rules are decoupled from delivery identifiers so valid
        // `channel:team:bearer-updates` and `linear:BEARER-123456789` targets are accepted.
        assertEquals(
            NormalizedExternalTarget("channel:team:bearer-updates", "team:bearer-updates"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:team:bearer-updates"),
        )
        assertEquals(
            "team:bearer-updates",
            RoutineExternalTargetCodec.sanitizeDisplay("channel:team:bearer-updates", RoutineResultsToMode.EXTERNAL_CHANNEL),
        )
        assertEquals(
            NormalizedExternalTarget("linear:BEARER-123456789", "BEARER-123456789"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "linear:BEARER-123456789"),
        )
        assertEquals(
            "BEARER-123456789",
            RoutineExternalTargetCodec.sanitizeDisplay("linear:BEARER-123456789", RoutineResultsToMode.LINEAR_ISSUE),
        )
        assertEquals(
            NormalizedExternalTarget("channel:T1:C9", "T1:C9"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:T1:C9"),
        )
        // Optional scoped hash normalized: channel:team:#general -> channel:team:general.
        assertEquals(
            NormalizedExternalTarget("channel:team:general", "team:general"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:team:#general"),
        )
        assertEquals(
            NormalizedExternalTarget("channel:team:general", "team:general"),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "team:#general"),
        )
        // Per-segment secret prefix checks reject `bearer_` in scope or channel.
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:bearer_example:C123"))
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "linear:bearer_example:ENG-123"))
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:team:xapp-1-a0123456789-0123456789abc"))
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "channel:team:th_pat_abcdef1234567890"))
        // 250-char unprefixed scoped body expands to 258 chars with "channel:" -> must reject (>256).
        val unprefixedTooLong = "a".repeat(124) + ":" + "b".repeat(125)
        assertEquals(250, unprefixedTooLong.length)
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, unprefixedTooLong))
        // 248-char unprefixed scoped body expands to 256 chars -> must pass.
        val unprefixedExact = "a".repeat(123) + ":" + "b".repeat(124)
        assertEquals(256, "channel:$unprefixedExact".length)
        assertEquals(
            NormalizedExternalTarget("channel:$unprefixedExact", unprefixedExact),
            RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, unprefixedExact),
        )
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
