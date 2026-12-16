package dev.oldwinter.lingerx.core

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
    fun `event_listener lossless round-trip preserves unknown fields masks secrets and omits untouched or redacted cadence on update`() {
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

        // Renaming without modifying rules omits cadence cleanly.
        val renamed = draft.copy(name = "Multi-source triage v2")
        val renamePatch = RoutineCadenceCodec.buildUpdatePayload(renamed)
        assertNotNull(renamePatch)
        assertFalse("Untouched event_listener cadence should be omitted on PATCH", renamePatch!!.containsKey("cadence"))
        assertFalse(renamePatch.containsKey("precheck_command"))
        assertEquals("channel:T_ACME:C_OPS", renamePatch["results_to_target"]?.jsonPrimitive?.content)

        // Editing rule filters sends updated cadence while preserving unknown CLI field and original contains.
        val editedRules = draft.eventRules.mapIndexed { idx, r ->
            if (idx == 0) r.copy(inText = "ops-alerts, incidents") else r
        }
        val editedPatch = RoutineCadenceCodec.buildUpdatePayload(draft.copy(eventRules = editedRules))
        assertNotNull(editedPatch)
        val sentRules = editedPatch!!["cadence"]!!.jsonObject["event_rules"]!!.jsonArray
        val rule0 = sentRules[0].jsonObject
        assertEquals("keep-verbatim", rule0["future_cli_flag"]?.jsonPrimitive?.content)
        assertEquals("secret-phrase-do-not-render", rule0["contains"]?.jsonPrimitive?.content)
        assertEquals("mine", rule0["on"]?.jsonPrimitive?.content)

        // Redacted server rules lock editing of rules while still allowing metadata-only rename without sending [redacted].
        val redactedRecord = rt.copy(
            cadence = CoreBridgeJson.parseToJsonElement(
                """{"kind":"event_listener","timezone":"UTC","event_rules":[{"source":"webhook","event":"call","webhook_id":"[redacted]"}]}""",
            ),
        )
        val redactedDraft = RoutineCadenceCodec.fromRoutine(redactedRecord)
        assertTrue(redactedDraft.eventRulesRedactedLocked)
        val redactedPatch = RoutineCadenceCodec.buildUpdatePayload(redactedDraft.copy(name = "Safe rename"))
        assertNotNull(redactedPatch)
        assertFalse(redactedPatch!!.containsKey("cadence"))
        assertFalse(redactedPatch.toString().contains("[redacted]"))
    }

    @Test
    fun `RRULE visual codec presets yearly mapping 10-minute guard and complex CLI lossless preservation`() {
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

        // Minimum 10-minute spacing enforcement.
        assertEquals(RoutineRRuleError.TOO_FREQUENT, RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,5"))
        assertEquals(RoutineRRuleError.TOO_FREQUENT, RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=55,2"))
        assertNull(RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,15,30,45"))
        assertEquals(RoutineRRuleError.INVALID, RoutineRRuleCodec.validate("FREQ=DAILY;COUNT=2;UNTIL=20270101"))

        // Complex CLI RRULE is marked non-visualizable and omitted untouched on metadata-only rename.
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
                """{"kind":"rrule","timezone":"Asia/Shanghai","rrule":"$complexExpr","rrule_dtstart":"2026-12-01T09:00:00Z"}""",
            ),
        )
        val rruleDraft = RoutineCadenceCodec.fromRoutine(rruleRecord)
        assertEquals(RoutineCadenceKind.RRULE, rruleDraft.kind)
        assertEquals("2026-12-01T09:00:00Z", rruleDraft.rruleDtstart)
        val untouchedPatch = RoutineCadenceCodec.buildUpdatePayload(rruleDraft.copy(name = "CLI RRULE v2"))
        assertNotNull(untouchedPatch)
        assertFalse("Untouched RRULE cadence should be omitted on PATCH", untouchedPatch!!.containsKey("cadence"))
    }

    @Test
    fun `cross-channel results_to target normalization validation clear-null and secret rejection`() {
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
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.EXTERNAL_CHANNEL, "wh_secret_12345"))
        assertNull(RoutineExternalTargetCodec.normalize(RoutineResultsToMode.LINEAR_ISSUE, "not-an-issue"))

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
    fun `RoutineRunDto decodes folded_event_count external_delivery_status and sanitizes delivery detail`() {
        val runJson = """
            {
              "id": "rr_p2_1",
              "tenant_id": "ten_1",
              "room_id": "room_1",
              "routine_id": "rt_evt_p2",
              "trigger_kind": "event_listener",
              "status": "succeeded",
              "started_at": "2026-12-16T08:00:00Z",
              "finished_at": "2026-12-16T08:01:00Z",
              "folded_event_count": 4,
              "external_delivery_status": "blocked_airgap",
              "external_delivery_detail": "Paused (token wh_0123456789abcdef /ingest/secret-hook)",
              "created_at": "2026-12-16T08:00:00Z",
              "updated_at": "2026-12-16T08:01:00Z"
            }
        """.trimIndent()
        val run = CoreBridgeJson.decodeFromJsonElement<RoutineRunDto>(CoreBridgeJson.parseToJsonElement(runJson))
        assertEquals(RoutineRunTriggerKind.EVENT_LISTENER, run.parsedTriggerKind)
        assertEquals(4, run.foldedEventCount)
        assertEquals(RoutineExternalDeliveryStatus.BLOCKED_AIRGAP, run.parsedExternalDeliveryStatus)
        val sanitized = RoutineExternalTargetCodec.sanitizeDeliveryDetail(run.externalDeliveryDetail)
        assertFalse(sanitized.contains("wh_0123456789abcdef"))
        assertFalse(sanitized.contains("/ingest/secret-hook"))
        assertTrue(sanitized.contains("[redacted]"))
    }
}
