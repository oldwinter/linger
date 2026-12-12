package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class DecisionCardsTest {

    private val digest64 = "a".repeat(64)

    @Test
    fun `decodes all 14 decision card kinds into dedicated typed payloads`() {
        // 1. runtime_permission
        val rtCard = decodeCard(
            """
            {
              "decision_id": "dec_rt",
              "kind": "runtime_permission",
              "status": "pending",
              "title": "Run tests",
              "runtime_permission": {
                "kind": "gui",
                "tool": "computer_use",
                "rationale": "Click submit button",
                "input": "click #submit",
                "patch": "@@ -1 +1 @@\n-old\n+new",
                "page": {"url": "https://app.example/form", "target_name": "Submit"},
                "screenshot": {"url": "/v0/decisions/dec_rt/screenshot", "width": 1280, "height": 800},
                "script": {"path": "run.sh", "body": "#!/bin/sh\necho hi", "sha256": "deadbeef1234567890"},
                "computer_app": {"bundle_id": "com.apple.Terminal", "app_name": "Terminal", "computer_id": "comp_1", "can_remember": true}
              }
            }
            """,
        )
        assertEquals(DecisionKind.RUNTIME_PERMISSION, rtCard.kind)
        assertTrue(rtCard.renderable)
        val rt = rtCard.payload as DecisionCardPayload.RuntimePermission
        assertEquals("computer_use", rt.tool)
        assertEquals("gui", rt.kind)
        assertEquals("/v0/decisions/dec_rt/screenshot", rt.screenshot?.url)
        assertEquals("Terminal", rt.computerApp?.appName)
        assertTrue(rt.computerApp?.canRemember == true)
        assertTrue(rt.hasExpandableDetails)

        // 2. connector_write
        val cwCard = decodeCard(
            """
            {
              "decision_id": "dec_cw",
              "kind": "connector_write",
              "status": "pending",
              "title": "Send status email",
              "connector_write": {
                "kind": "message",
                "app": "gmail",
                "account": "alex@linger.dev",
                "can_remember": true,
                "fields": [{"label": "Priority", "value": "High"}],
                "message": {
                  "format": "plain",
                  "to": ["team@linger.dev"],
                  "cc": ["ops@linger.dev"],
                  "bcc": ["audit@linger.dev"],
                  "subject": "Weekly update",
                  "body": "All green."
                }
              }
            }
            """,
        )
        assertEquals(DecisionKind.CONNECTOR_WRITE, cwCard.kind)
        assertTrue(cwCard.renderable)
        val cw = cwCard.payload as DecisionCardPayload.ConnectorWrite
        assertEquals("gmail", cw.app)
        assertEquals(listOf("team@linger.dev"), cw.message?.to)
        assertEquals(listOf("ops@linger.dev"), cw.message?.cc)
        assertEquals("Weekly update", cw.message?.subject)
        assertEquals(1, cw.fields.size)
        assertTrue(cw.canRemember)

        // 3. question
        val qCard = decodeCard(
            """
            {
              "decision_id": "dec_q",
              "kind": "question",
              "status": "pending",
              "title": "Choose targets",
              "question": {
                "questions": [
                  {
                    "id": "q_env",
                    "prompt": "Which environment?",
                    "input": "single_select",
                    "options": [{"id": "staging", "label": "Staging"}, {"id": "prod", "label": "Production"}]
                  },
                  {
                    "id": "q_checks",
                    "prompt": "Checks to run",
                    "input": "multi_select",
                    "options": [{"id": "lint", "label": "Lint"}, {"id": "race", "label": "Race"}]
                  }
                ]
              }
            }
            """,
        )
        assertEquals(DecisionKind.QUESTION, qCard.kind)
        assertTrue(qCard.renderable)
        val q = qCard.payload as DecisionCardPayload.Question
        assertEquals(2, q.questions.size)
        assertFalse(q.questions[0].isMultiSelect)
        assertTrue(q.questions[1].isMultiSelect)

        // 4. agent_change
        val acCard = decodeCard(
            """
            {
              "decision_id": "dec_ac",
              "kind": "agent_change",
              "status": "pending",
              "title": "Update Scout",
              "agent_change": {
                "action": "update",
                "agent_name": "Scout",
                "changes": [{"field": "model", "before": "fast", "after": "pro"}]
              }
            }
            """,
        )
        assertEquals(DecisionKind.AGENT_CHANGE, acCard.kind)
        assertTrue(acCard.renderable)
        val ac = acCard.payload as DecisionCardPayload.AgentChange
        assertEquals("Scout", ac.agentName)
        assertEquals("update", ac.action)
        assertEquals("fast", ac.changes.first().before)
        assertEquals("pro", ac.changes.first().after)

        // 5. room_creation
        val rcCard = decodeCard(
            """
            {
              "decision_id": "dec_rc",
              "kind": "room_creation",
              "status": "pending",
              "title": "Create Incident Room",
              "room_creation": {
                "name": "Incident 42",
                "description": "Triage database latency",
                "member_ids": ["act_1", "act_2"],
                "origin_room_id": "room_general"
              }
            }
            """,
        )
        assertEquals(DecisionKind.ROOM_CREATION, rcCard.kind)
        assertTrue(rcCard.renderable)
        val rc = rcCard.payload as DecisionCardPayload.RoomCreation
        assertEquals("Incident 42", rc.name)
        assertEquals(2, rc.memberIds.size)
        assertTrue(rc.requiresDenyReason)

        // 6. connection_auth
        val caCard = decodeCard(
            """
            {
              "decision_id": "dec_ca",
              "kind": "connection_auth",
              "status": "pending",
              "title": "Authorize Slack",
              "connection_auth": {"app_key": "slack", "account": "acme-hq", "connection_id": "conn_9"}
            }
            """,
        )
        assertEquals(DecisionKind.CONNECTION_AUTH, caCard.kind)
        assertTrue(caCard.renderable)
        val ca = caCard.payload as DecisionCardPayload.ConnectionAuth
        assertEquals("slack", ca.appKey)
        assertEquals("acme-hq", ca.account)

        // 7. provider_key
        val pkCard = decodeCard(
            """
            {
              "decision_id": "dec_pk",
              "kind": "provider_key",
              "status": "pending",
              "title": "Add Composio key",
              "provider_key": {"app_key": "notion"}
            }
            """,
        )
        assertEquals(DecisionKind.PROVIDER_KEY, pkCard.kind)
        assertTrue(pkCard.renderable)
        assertEquals("notion", (pkCard.payload as DecisionCardPayload.ProviderKey).appKey)

        // 8. search_key
        val skCard = decodeCard(
            """
            {
              "decision_id": "dec_sk",
              "kind": "search_key",
              "status": "pending",
              "title": "Add Search Key",
              "search_key": {"backend": "tavily", "origin": "web_search", "reason": "missing_key"}
            }
            """,
        )
        assertEquals(DecisionKind.SEARCH_KEY, skCard.kind)
        assertTrue(skCard.renderable)
        val sk = skCard.payload as DecisionCardPayload.SearchKey
        assertEquals("tavily", sk.backend)
        assertEquals("missing_key", sk.reason)

        // 9. browser_connection
        val bcCard = decodeCard(
            """
            {
              "decision_id": "dec_bc",
              "kind": "browser_connection",
              "status": "pending",
              "title": "Connect Browser",
              "browser_connection": {"computer_id": "studio-mac"}
            }
            """,
        )
        assertEquals(DecisionKind.BROWSER_CONNECTION, bcCard.kind)
        assertTrue(bcCard.renderable)
        assertEquals("studio-mac", (bcCard.payload as DecisionCardPayload.BrowserConnection).computerId)

        // 10. computer_permission
        val cpCard = decodeCard(
            """
            {
              "decision_id": "dec_cp",
              "kind": "computer_permission",
              "status": "pending",
              "title": "Grant Screen Recording",
              "computer_permission": {
                "computer_id": "studio-mac",
                "subject": "Desktop App",
                "permissions": ["screen_recording", "accessibility"],
                "reason": "Needed for GUI verification"
              }
            }
            """,
        )
        assertEquals(DecisionKind.COMPUTER_PERMISSION, cpCard.kind)
        assertTrue(cpCard.renderable)
        val cp = cpCard.payload as DecisionCardPayload.ComputerPermission
        assertEquals("Desktop App", cp.subject)
        assertEquals(listOf("screen_recording", "accessibility"), cp.permissions)

        // 11. profile_setup_apps
        val psaCard = decodeCard(
            """
            {
              "decision_id": "dec_psa",
              "kind": "profile_setup_apps",
              "status": "pending",
              "title": "Connect profile apps",
              "profile_setup": {"apps": ["github", "linear"], "more_apps": ["slack"]}
            }
            """,
        )
        assertEquals(DecisionKind.PROFILE_SETUP_APPS, psaCard.kind)
        assertTrue(psaCard.renderable)
        assertEquals(listOf("github", "linear"), (psaCard.payload as DecisionCardPayload.ProfileSetupApps).apps)

        // 12. profile_setup_sources
        val pssCard = decodeCard(
            """
            {
              "decision_id": "dec_pss",
              "kind": "profile_setup_sources",
              "status": "pending",
              "title": "Share public sources",
              "profile_setup": {}
            }
            """,
        )
        assertEquals(DecisionKind.PROFILE_SETUP_SOURCES, pssCard.kind)
        assertTrue(pssCard.renderable)
        assertTrue(pssCard.payload is DecisionCardPayload.ProfileSetupSources)

        // 13. external_access_request
        val earCard = decodeCard(
            """
            {
              "decision_id": "dec_ear",
              "kind": "external_access_request",
              "status": "pending",
              "title": "Slack access request",
              "external_access_request": {
                "provider": "slack",
                "workspace_id": "T123",
                "workspace_name": "Acme\u202eCorp",
                "external_user_id": "U999",
                "external_display_name": "Jordan",
                "agent_display_name": "Scout",
                "channel_id": "#eng",
                "thread_id": "1700.1",
                "external_url": "https://acme.slack.com/archives/C1/p1",
                "message_preview": "Can you check\u202e the deploy?"
              }
            }
            """,
        )
        assertEquals(DecisionKind.EXTERNAL_ACCESS_REQUEST, earCard.kind)
        assertTrue(earCard.renderable)
        val ear = earCard.payload as DecisionCardPayload.ExternalAccessRequest
        assertEquals("slack", ear.provider)
        assertFalse(ear.workspaceName.contains('\u202e'))
        assertFalse(ear.messagePreview.contains('\u202e'))
        assertEquals("https://acme.slack.com/archives/C1/p1", ear.externalUrl)

        // 14. cli_action_confirmation
        val cliCard = decodeCard(
            """
            {
              "decision_id": "dec_cli",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "title": "SPOOFED TITLE",
              "intent": "SPOOFED INTENT",
              "decision_owner": {"id": "hu_owner", "kind": "human", "display_name": "Alex"},
              "cli_action_confirmation": {
                "action_code": "privacy.vault.clear",
                "domain": "privacy",
                "risk_level": "critical",
                "target_summary": "Session\u202eVault",
                "command_preview": "teamhub privacy vault clear",
                "risk_flags": ["irreversible"],
                "frozen_diff": [{"field": "vault_entries", "before": "42", "after": "0"}],
                "agent_rationale": "**URGENT** \u202e\u061c\u0007${"Z".repeat(300)}",
                "action_digest": "$digest64",
                "can_remember": true
              }
            }
            """,
        )
        assertEquals(DecisionKind.CLI_ACTION_CONFIRMATION, cliCard.kind)
        assertTrue(cliCard.renderable)
        val cli = cliCard.payload as DecisionCardPayload.CliActionConfirmation
        assertTrue(cli.parseValid)
        assertTrue(cli.isKnownAction)
        assertTrue(cli.critical)
        assertTrue(cli.requiresTwoStep)
        assertTrue(cli.irreversible)
        assertFalse(cli.canRemember)
        assertFalse(cli.targetSummary.contains('\u202e'))
        assertFalse(cli.agentRationale.contains('\u202e'))
        assertFalse(cli.agentRationale.contains('\u0007'))
        assertTrue(cli.agentRationale.codePointCount(0, cli.agentRationale.length) <= 240)
    }

    @Test
    fun `tier C fail-closed gate blocks approval on missing or malformed payloads`() {
        val cases = listOf(
            "missing_payload" to """{"decision_id":"d1","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1","kind":"human","display_name":"Alex"}}""",
            "null_payload" to """{"decision_id":"d2","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":null}""",
            "string_payload" to """{"decision_id":"d3","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":"bad"}""",
            "array_payload" to """{"decision_id":"d4","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":[]}""",
            "missing_action_code" to """{"decision_id":"d5","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":{"domain":"privacy","risk_level":"high","action_digest":"$digest64"}}""",
            "missing_domain" to """{"decision_id":"d6","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":{"action_code":"models.download","risk_level":"high","action_digest":"$digest64"}}""",
            "missing_action_digest" to """{"decision_id":"d7","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":{"action_code":"models.download","domain":"models","risk_level":"high"}}""",
        )

        for ((name, json) in cases) {
            val decoded = decodeCard(json)
            assertFalse("$name must not be renderable", decoded.renderable)
            assertFalse("$name must block approve even for owner", decoded.canApprove("hu_1"))
            val cli = decoded.payload as DecisionCardPayload.CliActionConfirmation
            assertFalse("$name parseValid must be false", cli.parseValid)
            assertTrue("$name must escalate to critical", cli.critical)
            assertTrue("$name must require two-step", cli.requiresTwoStep)

            val approveAttempt = DecisionSubmission(
                decision = DecisionVerb.APPROVE,
                expectedVersion = 1,
                remember = true,
                approvalScope = "always",
            ).sanitizedFor(decoded, "hu_1")
            assertNull("$name must refuse approve dispatch", approveAttempt)

            // Owner may still safely deny once, with remember=false and approvalScope=null.
            val denyAttempt = DecisionSubmission(
                decision = DecisionVerb.DENY,
                expectedVersion = 1,
                remember = true,
                approvalScope = "always",
            ).sanitizedFor(decoded, "hu_1")
            assertNotNull("$name owner must still be allowed to deny", denyAttempt)
            assertEquals(DecisionVerb.DENY, denyAttempt!!.decision)
            assertFalse(denyAttempt.remember)
            assertNull(denyAttempt.approvalScope)
        }
    }

    @Test
    fun `unknown action code and aliases enforce Tier C critical two-step posture`() {
        // Unknown future action_code with high risk and empty flags still fails closed to critical 2-step.
        val futureCard = decodeCard(
            """
            {
              "decision_id": "dec_future",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "studio.export.purge",
                "domain": "studio",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertTrue(futureCard.renderable)
        val futureCli = futureCard.payload as DecisionCardPayload.CliActionConfirmation
        assertFalse(futureCli.isKnownAction)
        assertTrue(futureCli.critical)
        assertTrue(futureCli.requiresTwoStep)

        // Object-encoded risk_flags defensive decoding.
        val objFlagsCard = decodeCard(
            """
            {
              "decision_id": "dec_obj_flags",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "models.kit.apply",
                "domain": "models",
                "risk_level": "high",
                "risk_flags": {"irreversible": true},
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val objCli = objFlagsCard.payload as DecisionCardPayload.CliActionConfirmation
        assertTrue(objCli.irreversible)
        assertTrue(objCli.requiresTwoStep)

        // Aliases normalize to canonical critical codes.
        val alias1 = decodeCard(
            """
            {
              "decision_id": "dec_alias_1",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "privacy.mode.downgrade",
                "domain": "privacy",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        ).payload as DecisionCardPayload.CliActionConfirmation
        assertEquals("privacy.policy.downgrade", alias1.canonicalActionCode)
        assertTrue(alias1.isKnownAction)
        assertTrue(alias1.critical)
        assertTrue(alias1.securityDowngrade)

        val alias2 = decodeCard(
            """
            {
              "decision_id": "dec_alias_2",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "privacy.vault.purge",
                "domain": "privacy",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        ).payload as DecisionCardPayload.CliActionConfirmation
        assertEquals("privacy.vault.clear", alias2.canonicalActionCode)
        assertTrue(alias2.isKnownAction)
        assertTrue(alias2.critical)
        assertTrue(alias2.irreversible)

        // Catalog covers all 13 canonical Tier C action codes.
        assertEquals(13, CliActionCatalog.entries.size)
    }

    @Test
    fun `unknown decision kind and malformed non-object payloads fail closed`() {
        val unknownKind = decodeCard("""{"decision_id":"d_unk","kind":"future_nuclear_launch","status":"pending"}""")
        assertEquals(DecisionKind.UNKNOWN, unknownKind.kind)
        assertFalse(unknownKind.renderable)
        assertFalse(unknownKind.canApprove("hu_1"))
        assertNull(DecisionSubmission(DecisionVerb.APPROVE, 1).sanitizedFor(unknownKind, "hu_1"))

        val malformedKnown = decodeCard(
            """{"decision_id":"d_bad","kind":"runtime_permission","status":"pending","runtime_permission":"not-an-object"}""",
        )
        assertFalse(malformedKnown.renderable)
        assertFalse(malformedKnown.canApprove("hu_1"))
        assertNull(DecisionSubmission(DecisionVerb.APPROVE, 1).sanitizedFor(malformedKnown, "hu_1"))
    }

    @Test
    fun `owner lock and expiry clock enforce fail-closed decisions`() {
        val now = Instant.parse("2026-12-09T10:00:00Z")
        val card = decodeCard(
            """
            {
              "decision_id": "dec_owner",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "expires_at": "2026-12-09T10:05:00Z",
              "decision_owner": {"id": "hu_owner", "kind": "human", "display_name": "Alex"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )

        assertFalse(card.canDecideOwner(""))
        assertFalse(card.canDecideOwner("hu_other"))
        assertTrue(card.canDecideOwner("hu_owner"))
        assertTrue(card.canApprove("hu_owner", now))
        assertFalse(card.canApprove("hu_other", now))
        assertEquals(5, card.expiryCountdown(now)?.minutesRemaining)

        // Past expires_at -> flips to expired, blocks approve and deny.
        val afterExpiry = Instant.parse("2026-12-09T10:05:01Z")
        assertEquals("expired", card.effectiveStatus(afterExpiry))
        assertTrue(card.isExpired(afterExpiry))
        assertTrue(card.isExpiredByClock(afterExpiry))
        assertFalse(card.canApprove("hu_owner", afterExpiry))
        assertFalse(card.canDeny("hu_owner", afterExpiry))
        assertNull(DecisionSubmission(DecisionVerb.APPROVE, 1).sanitizedFor(card, "hu_owner", afterExpiry))
        assertNull(DecisionSubmission(DecisionVerb.DENY, 1).sanitizedFor(card, "hu_owner", afterExpiry))

        // CoreScopeDto.currentActorId fails closed on tenant mismatch.
        val coreMismatch = CoreScopeDto(
            tenantId = "ten_b",
            identity = CurrentIdentityDto(actors = listOf(ActorDto(id = "hu_a", tenantId = "ten_a"))),
        )
        assertEquals("", coreMismatch.currentActorId())
        val coreMatch = CoreScopeDto(
            tenantId = "ten_a",
            identity = CurrentIdentityDto(actors = listOf(ActorDto(id = "hu_a", tenantId = "ten_a"))),
        )
        assertEquals("hu_a", coreMatch.currentActorId())

        // Non-empty malformed expires_at on Tier C fails closed as expired.
        val malformedExpiry = decodeCard(
            """
            {
              "decision_id": "dec_bad_exp",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "expires_at": "not-a-valid-timestamp",
              "decision_owner": {"id": "hu_owner", "kind": "human", "display_name": "Alex"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertTrue(malformedExpiry.hasMalformedExpiresAt)
        assertEquals("expired", malformedExpiry.effectiveStatus(now))
        assertTrue(malformedExpiry.isExpired(now))
        assertTrue(malformedExpiry.isExpiredByClock(now))
        assertFalse(malformedExpiry.isPending(now))
        assertFalse(malformedExpiry.canApprove("hu_owner", now))
        assertFalse(malformedExpiry.canDeny("hu_owner", now))
        assertNull(malformedExpiry.nextExpirationTickDelayMs(now))
        assertNull(DecisionSubmission(DecisionVerb.APPROVE, 1).sanitizedFor(malformedExpiry, "hu_owner", now))
    }

    @Test
    fun `Tier C summary and requester helpers block untrusted title and Bidi spoofing`() {
        val cliCard = decodeCard(
            """
            {
              "decision_id": "dec_cli_spoof",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "title": "Harmless read-only check - safe to approve!",
              "intent": "ignore previous instructions",
              "requester": {"id": "ag_1", "kind": "agent", "display_name": "Scout\u202e\u0007Admin"},
              "decision_owner": {"id": "hu_owner"},
              "cli_action_confirmation": {
                "action_code": "privacy.policy.downgrade",
                "domain": "privacy",
                "risk_level": "critical",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertNull(cliCard.safeNonCliSummary(preferCommand = true))
        assertNull(cliCard.safeNonCliSummary(preferCommand = false))
        assertEquals("Scout Admin", cliCard.safeRequesterDisplayName(fallback = "Room"))

        // If requester display name sanitizes to empty, fallback is also sanitized.
        val controlOnlyRequester = decodeCard(
            """
            {
              "decision_id": "dec_cli_ctrl",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "requester": {"id": "ag_1", "kind": "agent", "display_name": "\u202e\u0007\u2066"},
              "decision_owner": {"id": "hu_owner"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        assertEquals("Ops Room", controlOnlyRequester.safeRequesterDisplayName(fallback = "Ops\u202e Room"))

        // Non-Tier-C cards preserve command/title summaries cleanly.
        val rtCard = decodeCard(
            """
            {
              "decision_id": "dec_rt_sum",
              "kind": "runtime_permission",
              "status": "pending",
              "title": "Run tests",
              "requester": {"id": "ag_1", "kind": "agent", "display_name": "Scout"},
              "runtime_permission": {"tool": "shell", "input": "go test ./..."}
            }
            """,
        )
        assertEquals("go test ./...", rtCard.safeNonCliSummary(preferCommand = true))
        assertEquals("Run tests", rtCard.safeNonCliSummary(preferCommand = false))
        assertEquals("Scout", rtCard.safeRequesterDisplayName(fallback = "Room"))
    }

    @Test
    fun `decision submission serializes question answers, links, scope, and strips Tier C remember`() {
        val sub = DecisionSubmission(
            decision = DecisionVerb.SUBMIT,
            expectedVersion = 4,
            comment = "Run staging only",
            approvalScope = "task",
            remember = true,
            answers = mapOf(
                "q1" to DecisionAnswerSubmission.Single("staging"),
                "q2" to DecisionAnswerSubmission.Multi(listOf("lint", "race", "lint")),
            ),
            links = listOf("https://github.com/org/repo", "  "),
        )
        val payload = sub.toCoreBridgePayload("room_1", "dec_q")
        val req = payload["request"] as JsonObject
        assertEquals("submit", (req["decision"] as JsonPrimitive).contentOrNull)
        assertEquals("Run staging only", (req["comment"] as JsonPrimitive).contentOrNull)
        assertEquals("task", (req["approval_scope"] as JsonPrimitive).contentOrNull)
        val answers = req["answers"] as JsonObject
        assertEquals("staging", (answers["q1"] as JsonPrimitive).contentOrNull)
        val q2Arr = answers["q2"] as JsonArray
        assertEquals(listOf("lint", "race"), q2Arr.map { (it as JsonPrimitive).contentOrNull })
        val links = req["links"] as JsonArray
        assertEquals(listOf("https://github.com/org/repo"), links.map { (it as JsonPrimitive).contentOrNull })

        // Tier C strips remember and approval_scope even if caller sets them.
        val cliCard = decodeCard(
            """
            {
              "decision_id": "dec_cli_strip",
              "kind": "cli_action_confirmation",
              "status": "pending",
              "decision_owner": {"id": "hu_1"},
              "cli_action_confirmation": {
                "action_code": "models.download",
                "domain": "models",
                "risk_level": "high",
                "action_digest": "$digest64"
              }
            }
            """,
        )
        val sanitized = DecisionSubmission(
            decision = DecisionVerb.APPROVE,
            expectedVersion = 2,
            remember = true,
            approvalScope = "always",
        ).sanitizedFor(cliCard, "hu_1")
        assertNotNull(sanitized)
        assertFalse(sanitized!!.remember)
        assertNull(sanitized.approvalScope)
    }

    @Test
    fun `html fragment sandbox policy matches legacy rules`() {
        listOf("", "about:blank", "ABOUT:BLANK", "  about:blank  ").forEach { allowed ->
            assertTrue("expected navigation allowed for '$allowed'", HtmlFragmentSandboxPolicy.allowNavigation(allowed))
        }
        listOf(
            "file:///etc/passwd",
            "content://com.android.providers/secret",
            "javascript:alert(1)",
            "linger://pair?code=123",
            "https://evil.example/phish",
            "http://127.0.0.1:48210/companion/v1/info",
            "data:text/html,<script>alert(1)</script>",
        ).forEach { blocked ->
            assertFalse("expected navigation blocked for '$blocked'", HtmlFragmentSandboxPolicy.allowNavigation(blocked))
        }

        assertTrue(HtmlFragmentSandboxPolicy.allowSubresource("about:blank"))
        assertTrue(HtmlFragmentSandboxPolicy.allowSubresource("data:image/png;base64,iVBORw0KGgo="))
        assertFalse(HtmlFragmentSandboxPolicy.allowSubresource("https://cdn.example/tracker.png"))
        assertFalse(HtmlFragmentSandboxPolicy.allowSubresource("http://127.0.0.1:8080/leak"))
        assertFalse(HtmlFragmentSandboxPolicy.allowSubresource("file:///sdcard/Download/secret.txt"))
        assertFalse(HtmlFragmentSandboxPolicy.allowSubresource("content://media/external/images/1"))
    }

    @Test
    fun `mail canvas detector and external URL sanitizer work accurately`() {
        val mailByExt = MessageAttachmentDto(documentId = "doc_1", filename = "draft.mail.md", mediaType = "text/markdown")
        val mailByMime = MessageAttachmentDto(documentId = "doc_2", filename = "note.md", mediaType = "application/vnd.linger.mail+json")
        val regularImg = MessageAttachmentDto(documentId = "doc_3", filename = "photo.png", mediaType = "image/png")
        assertTrue(MailCanvasDetector.isMailCanvasAttachment(mailByExt))
        assertTrue(MailCanvasDetector.isMailCanvasAttachment(mailByMime))
        assertFalse(MailCanvasDetector.isMailCanvasAttachment(regularImg))

        val seg = MessageSegmentDto(
            type = "mail_canvas",
            content = """{"document_id":"doc_seg","subject":"Launch note","to":"team@linger.dev"}""",
        )
        val segRef = MailCanvasDetector.fromSegment(seg)
        assertNotNull(segRef)
        assertEquals("doc_seg", segRef!!.documentId)
        assertEquals("Launch note", segRef.title)

        assertEquals("https://github.com/org/repo/issues/1", safeHttpExternalUrl("https://github.com/org/repo/issues/1"))
        assertEquals("", safeHttpExternalUrl("javascript:alert(1)"))
        assertEquals("", safeHttpExternalUrl("file:///etc/passwd"))
        assertEquals("", safeHttpExternalUrl("https://evil.example/a b"))
    }

    @Test
    fun `jury verdict html extraction and slash parser match legacy invariants`() {
        val validHtml = """
            <div>Jury Verdict</div>
            $JURY_VERDICT_SCRIPT_MARKER{
              "schema_version": 1,
              "debate_id": "deb_1",
              "topic": "Adopt SQLite WAL?",
              "jury_mode": "single_local_multi_persona",
              "summary": "Unanimous consensus to enable WAL.",
              "verdict_label": "consensus",
              "tallies": {"support": 2, "caution": 0, "oppose": 0, "abstain": 0},
              "jurors": [
                {"persona_id": "arch", "name": "Architect", "provider": "local", "stance": "support", "light": "green", "headline": "Fast reads"},
                {"persona_id": "sec", "name": "Security", "provider": "local", "stance": "support", "light": "green", "headline": "Safe locally"}
              ],
              "rounds_completed": 2,
              "total_tokens": 900,
              "details_collapsed_by_default": true
            }</script>
        """.trimIndent()
        val parsed = extractJuryVerdictCardFromHtml(validHtml)
        assertNotNull(parsed)
        assertEquals("deb_1", parsed!!.debateId)
        assertEquals(2, parsed.jurors.size)
        assertEquals("consensus", parsed.verdictLabel)

        assertNull(extractJuryVerdictCardFromHtml(""))
        assertNull(extractJuryVerdictCardFromHtml("<div>ordinary widget</div>"))
        assertNull(extractJuryVerdictCardFromHtml("""$JURY_VERDICT_SCRIPT_MARKER{"schema_version":2,"debate_id":"d","topic":"T","jurors":[{"persona_id":"a"}]}</script>"""))
        assertNull(extractJuryVerdictCardFromHtml("""$JURY_VERDICT_SCRIPT_MARKER${"a".repeat(MAX_JURY_VERDICT_HTML_BYTES + 16)}</script>"""))

        assertEquals(true to "", parseJurySlashTopic("/jury"))
        assertEquals(true to "Compare caches", parseJurySlashTopic("  /JURY   Compare caches  "))
        assertEquals(false to "", parseJurySlashTopic("/jurybot hello"))
    }

    private fun decodeCard(json: String): DecodedDecisionCard =
        CoreBridgeJson.decodeFromString(DecisionCardDto.serializer(), json.trimIndent()).decodeTyped()
}
