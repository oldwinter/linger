import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import SwiftUI
import XCTest

final class Wave4DecisionCards14Plus1Tests: XCTestCase {
    private let digest64 = "a" + String(repeating: "a", count: 63)

    private func decodeCard(_ rawJson: String) throws -> DecodedDecisionCard {
        let data = try XCTUnwrap(rawJson.data(using: .utf8))
        let dto = try CoreBridgeCodec.decoder.decode(DecisionCardDTO.self, from: data)
        return dto.decodeTyped()
    }

    func testDecodesAll14OfficialDecisionKindsPlusFailClosedUnknown() throws {
        XCTAssertEqual(DecisionKind.officialKinds.count, 14)

        // 1. runtime_permission
        let rtCard = try decodeCard("""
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
            "patch": "@@ -1 +1 @@\\n-old\\n+new",
            "page": {"url": "https://app.example/form", "target_name": "Submit"},
            "screenshot": {"url": "/v0/decisions/dec_rt/screenshot", "width": 1280, "height": 800},
            "script": {"path": "run.sh", "body": "#!/bin/sh\\necho hi", "sha256": "deadbeef1234567890"},
            "computer_app": {"bundle_id": "com.apple.Terminal", "app_name": "Terminal", "computer_id": "comp_1", "can_remember": true}
          }
        }
        """)
        XCTAssertEqual(rtCard.kind, .runtimePermission)
        XCTAssertTrue(rtCard.renderable)
        guard case .runtimePermission(let rt) = rtCard.payload else { return XCTFail("Expected runtimePermission") }
        XCTAssertEqual(rt.tool, "computer_use")
        XCTAssertEqual(rt.screenshot?.url, "/v0/decisions/dec_rt/screenshot")
        XCTAssertEqual(rt.computerApp?.appName, "Terminal")
        XCTAssertTrue(rt.hasExpandableDetails)

        // 2. connector_write
        let cwCard = try decodeCard("""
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
            "editable_body": true,
            "sources": ["Weekly Summary"],
            "fields": [{"label": "Priority", "value": "High"}],
            "message": {
              "format": "plain",
              "to": ["team@linger.dev"],
              "cc": ["ops@linger.dev"],
              "bcc": ["audit@linger.dev"],
              "subject": "Weekly update",
              "body": "All green.",
              "attachments": ["report.pdf"]
            }
          }
        }
        """)
        XCTAssertEqual(cwCard.kind, .connectorWrite)
        XCTAssertTrue(cwCard.renderable)
        guard case .connectorWrite(let cw) = cwCard.payload else { return XCTFail("Expected connectorWrite") }
        XCTAssertEqual(cw.app, "gmail")
        XCTAssertEqual(cw.message?.to, ["team@linger.dev"])
        XCTAssertEqual(cw.message?.cc, ["ops@linger.dev"])
        XCTAssertEqual(cw.message?.bcc, ["audit@linger.dev"])
        XCTAssertEqual(cw.sources, ["Weekly Summary"])
        XCTAssertTrue(cw.editableBody)

        // 3. question
        let qCard = try decodeCard("""
        {
          "decision_id": "dec_q",
          "kind": "question",
          "status": "pending",
          "title": "Choose targets",
          "question": {
            "questions": [
              {"id": "q_env", "prompt": "Which environment?", "input": "single_select", "options": [{"id": "staging", "label": "Staging"}]},
              {"id": "q_checks", "prompt": "Checks", "input": "multi_select", "options": [{"id": "lint", "label": "Lint"}, {"id": "race", "label": "Race"}]}
            ]
          }
        }
        """)
        XCTAssertEqual(qCard.kind, .question)
        guard case .question(let q) = qCard.payload else { return XCTFail("Expected question") }
        XCTAssertEqual(q.questions.count, 2)
        XCTAssertFalse(q.questions[0].isMultiSelect)
        XCTAssertTrue(q.questions[1].isMultiSelect)

        // 4. agent_change
        let acCard = try decodeCard("""
        {"decision_id":"dec_ac","kind":"agent_change","status":"pending","agent_change":{"action":"update","agent_name":"Scout","changes":[{"field":"model","before":"fast","after":"pro"}]}}
        """)
        XCTAssertEqual(acCard.kind, .agentChange)
        guard case .agentChange(let ac) = acCard.payload else { return XCTFail("Expected agentChange") }
        XCTAssertEqual(ac.agentName, "Scout")
        XCTAssertEqual(ac.changes.first?.after, "pro")

        // 5. room_creation
        let rcCard = try decodeCard("""
        {"decision_id":"dec_rc","kind":"room_creation","status":"pending","room_creation":{"name":"Incident 42","description":"Triage","member_ids":["a1","a2"],"origin_room_id":"r1"}}
        """)
        XCTAssertEqual(rcCard.kind, .roomCreation)
        guard case .roomCreation(let rc) = rcCard.payload else { return XCTFail("Expected roomCreation") }
        XCTAssertTrue(rc.requiresDenyReason)
        XCTAssertEqual(rc.memberIds.count, 2)
        // Mandatory deny reason enforcement
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: 1).sanitizedFor(decoded: rcCard, currentActorId: "hu_1"))
        XCTAssertNotNil(DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: 1, comment: "Duplicate room").sanitizedFor(decoded: rcCard, currentActorId: "hu_1"))

        // 6. connection_auth
        let caCard = try decodeCard("""
        {"decision_id":"dec_ca","kind":"connection_auth","status":"pending","connection_auth":{"app_key":"slack","account":"acme-hq","connection_id":"conn_9"}}
        """)
        XCTAssertEqual(caCard.kind, .connectionAuth)
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1).sanitizedFor(decoded: caCard, currentActorId: "hu_1"))
        XCTAssertNotNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1, connectionId: "conn_9").sanitizedFor(decoded: caCard, currentActorId: "hu_1"))

        // 7. provider_key
        let pkCard = try decodeCard("""
        {"decision_id":"dec_pk","kind":"provider_key","status":"pending","provider_key":{"app_key":"notion"}}
        """)
        XCTAssertEqual(pkCard.kind, .providerKey)
        guard case .providerKey(let pk) = pkCard.payload else { return XCTFail("Expected providerKey") }
        XCTAssertEqual(pk.appKey, "notion")

        // 8. search_key
        let skCard = try decodeCard("""
        {"decision_id":"dec_sk","kind":"search_key","status":"pending","search_key":{"backend":"tavily","origin":"web_search","reason":"missing_key"}}
        """)
        XCTAssertEqual(skCard.kind, .searchKey)

        // 9. browser_connection
        let bcCard = try decodeCard("""
        {"decision_id":"dec_bc","kind":"browser_connection","status":"pending","browser_connection":{"computer_id":"studio-mac"}}
        """)
        XCTAssertEqual(bcCard.kind, .browserConnection)

        // 10. computer_permission
        let cpCard = try decodeCard("""
        {"decision_id":"dec_cp","kind":"computer_permission","status":"pending","computer_permission":{"computer_id":"studio-mac","subject":"Desktop App","permissions":["screen_recording","accessibility"],"reason":"Verify"}}
        """)
        XCTAssertEqual(cpCard.kind, .computerPermission)

        // 11. profile_setup_apps
        let psaCard = try decodeCard("""
        {"decision_id":"dec_psa","kind":"profile_setup_apps","status":"pending","profile_setup":{"apps":["github","linear"]}}
        """)
        XCTAssertEqual(psaCard.kind, .profileSetupApps)

        // 12. profile_setup_sources
        let pssCard = try decodeCard("""
        {"decision_id":"dec_pss","kind":"profile_setup_sources","status":"pending","profile_setup":{}}
        """)
        XCTAssertEqual(pssCard.kind, .profileSetupSources)

        // 13. external_access_request (with Bidi spoofing sanitized)
        let earCard = try decodeCard("""
        {"decision_id":"dec_ear","kind":"external_access_request","status":"pending","external_access_request":{"provider":"slack","workspace_id":"T1","workspace_name":"Acme\\u202eCorp","external_user_id":"U1","external_display_name":"Jordan","external_url":"https://acme.slack.com/archives/C1/p1","message_preview":"Check\\u202e deploy"}}
        """)
        XCTAssertEqual(earCard.kind, .externalAccessRequest)
        guard case .externalAccessRequest(let ear) = earCard.payload else { return XCTFail("Expected externalAccessRequest") }
        XCTAssertFalse(ear.workspaceName.contains("\u{202E}"))
        XCTAssertFalse(ear.messagePreview.contains("\u{202E}"))
        XCTAssertEqual(ear.externalUrl, "https://acme.slack.com/archives/C1/p1")

        // 14. cli_action_confirmation
        let cliCard = try decodeCard("""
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
            "target_summary": "Session\\u202eVault",
            "command_preview": "linger privacy vault clear",
            "risk_flags": ["irreversible"],
            "frozen_diff": [{"field": "vault_entries", "before": "42", "after": "0"}],
            "agent_rationale": "**URGENT** \\u202e\\u061c\\u0007\(String(repeating: "Z", count: 300))",
            "action_digest": "\(digest64)",
            "can_remember": true
          }
        }
        """)
        XCTAssertEqual(cliCard.kind, .cliActionConfirmation)
        XCTAssertTrue(cliCard.renderable)
        guard case .cliActionConfirmation(let cli) = cliCard.payload else { return XCTFail("Expected cliActionConfirmation") }
        XCTAssertTrue(cli.parseValid)
        XCTAssertTrue(cli.critical)
        XCTAssertTrue(cli.requiresTwoStep)
        XCTAssertFalse(cli.canRemember)
        XCTAssertFalse(cli.targetSummary.contains("\u{202E}"))
        XCTAssertFalse(cli.agentRationale.contains("\u{202E}"))
        XCTAssertLessThanOrEqual(cli.agentRationale.unicodeScalars.count, 240)
        XCTAssertNil(cliCard.safeNonCliSummary(preferCommand: true))

        // 15 (+1). unknown future kind + malformed non-object fail-closed
        let unknownCard = try decodeCard("""
        {"decision_id":"d_unk","kind":"future_nuclear_launch","status":"pending"}
        """)
        XCTAssertEqual(unknownCard.kind, .unknown)
        XCTAssertFalse(unknownCard.renderable)
        XCTAssertFalse(unknownCard.canApprove(currentActorId: "hu_1"))
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1).sanitizedFor(decoded: unknownCard, currentActorId: "hu_1"))
        XCTAssertNotNil(DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: 1).sanitizedFor(decoded: unknownCard, currentActorId: "hu_1"))

        let malformedKnown = try decodeCard("""
        {"decision_id":"d_bad","kind":"runtime_permission","status":"pending","runtime_permission":"not-an-object"}
        """)
        XCTAssertFalse(malformedKnown.renderable)
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1).sanitizedFor(decoded: malformedKnown, currentActorId: "hu_1"))
    }

    func testTierCFailClosedCatalogAliasesOwnerLockAndExpiry() throws {
        XCTAssertEqual(CliActionCatalog.entries.count, 13)
        XCTAssertEqual(CliActionCatalog.normalizeCode("privacy.mode.downgrade"), "privacy.policy.downgrade")
        XCTAssertEqual(CliActionCatalog.normalizeCode("privacy.vault.purge"), "privacy.vault.clear")

        // Missing action_digest fails closed
        let badCli = try decodeCard("""
        {"decision_id":"d1","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":{"action_code":"models.download","domain":"models","risk_level":"high"}}
        """)
        XCTAssertFalse(badCli.renderable)
        XCTAssertFalse(badCli.canApprove(currentActorId: "hu_1"))
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1, remember: true, approvalScope: "always").sanitizedFor(decoded: badCli, currentActorId: "hu_1"))
        let denyRes = DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: 1, remember: true, approvalScope: "always").sanitizedFor(decoded: badCli, currentActorId: "hu_1")
        XCTAssertNotNil(denyRes)
        XCTAssertFalse(denyRes?.remember ?? true)
        XCTAssertNil(denyRes?.approvalScope)

        // Unknown future CLI code fails closed to critical two-step
        let futureCli = try decodeCard("""
        {"decision_id":"d2","kind":"cli_action_confirmation","status":"pending","decision_owner":{"id":"hu_1"},"cli_action_confirmation":{"action_code":"studio.export.purge","domain":"studio","risk_level":"high","action_digest":"\(digest64)"}}
        """)
        XCTAssertTrue(futureCli.renderable)
        XCTAssertTrue(futureCli.requiresTwoStepApprove)

        // Expiry countdown & malformed expires_at fail-closed
        let now = parseDecisionDate("2026-12-20T10:00:00Z")!
        let timed = try decodeCard("""
        {"decision_id":"d3","kind":"cli_action_confirmation","status":"pending","expires_at":"2026-12-20T10:01:30Z","decision_owner":{"id":"hu_owner"},"cli_action_confirmation":{"action_code":"models.download","domain":"models","risk_level":"high","action_digest":"\(digest64)"}}
        """)
        XCTAssertFalse(timed.canApprove(currentActorId: "hu_other", now: now))
        XCTAssertTrue(timed.canApprove(currentActorId: "hu_owner", now: now))
        let cd = try XCTUnwrap(timed.expiryCountdown(now: now))
        XCTAssertEqual(cd.minutesRemaining, 2)
        XCTAssertEqual(cd.urgency, .danger)

        let afterExpiry = parseDecisionDate("2026-12-20T10:02:00Z")!
        XCTAssertTrue(timed.isExpired(now: afterExpiry))
        XCTAssertFalse(timed.canApprove(currentActorId: "hu_owner", now: afterExpiry))
        XCTAssertFalse(timed.canDeny(currentActorId: "hu_owner", now: afterExpiry))

        let malformedExpiry = try decodeCard("""
        {"decision_id":"d4","kind":"cli_action_confirmation","status":"pending","expires_at":"not-a-timestamp","decision_owner":{"id":"hu_owner"},"cli_action_confirmation":{"action_code":"models.download","domain":"models","risk_level":"high","action_digest":"\(digest64)"}}
        """)
        XCTAssertTrue(malformedExpiry.hasMalformedExpiresAt)
        XCTAssertTrue(malformedExpiry.isExpired(now: now))
        XCTAssertEqual(cliExpiredNoticeKey(for: malformedExpiry), "decisions_cli_malformed_expires_notice")
        XCTAssertEqual(cliExpiredNoticeKey(for: timed), "decisions_cli_expired_notice")
    }

    func testDecisionSurfacesSandboxPolicyMailCanvasJuryAndAdaptiveButtons() throws {
        // HTML sandbox policy
        for allowed in ["", "about:blank", "ABOUT:BLANK", "  about:blank  "] {
            XCTAssertTrue(HtmlFragmentSandboxPolicy.allowNavigation(allowed))
        }
        for blocked in ["file:///etc/passwd", "javascript:alert(1)", "linger://pair?code=1", "https://evil.example", "data:text/html,<script>"] {
            XCTAssertFalse(HtmlFragmentSandboxPolicy.allowNavigation(blocked))
        }
        XCTAssertTrue(HtmlFragmentSandboxPolicy.allowSubresource("about:blank"))
        XCTAssertTrue(HtmlFragmentSandboxPolicy.allowSubresource("data:image/png;base64,AAAA"))
        XCTAssertFalse(HtmlFragmentSandboxPolicy.allowSubresource("https://cdn.example/pixel.png"))
        XCTAssertFalse(HtmlFragmentSandboxPolicy.allowSubresource("file:///tmp/secret"))

        // Mail Canvas detection
        let mailAtt = MessageAttachmentDTO(documentId: "doc_1", filename: "weekly.mail.md", mediaType: "text/markdown")
        let imgAtt = MessageAttachmentDTO(documentId: "doc_2", filename: "photo.png", mediaType: "image/png")
        XCTAssertTrue(MailCanvasDetector.isMailCanvasAttachment(mailAtt))
        XCTAssertFalse(MailCanvasDetector.isMailCanvasAttachment(imgAtt))

        // Jury verdict HTML extraction & /jury slash command
        let html = """
        <div>Verdict</div>
        \(JuryConstants.scriptMarker){
          "schema_version": 1,
          "debate_id": "deb_1",
          "topic": "Adopt WAL?",
          "verdict_label": "consensus",
          "tallies": {"support": 2, "caution": 0, "oppose": 0, "abstain": 0},
          "jurors": [
            {"persona_id": "arch", "name": "Architect", "provider": "local", "stance": "support", "light": "green"},
            {"persona_id": "sec", "name": "Security", "provider": "local", "stance": "support", "light": "green"}
          ],
          "rounds_completed": 2,
          "total_tokens": 900
        }</script>
        """
        let verdict = try XCTUnwrap(extractJuryVerdictCardFromHtml(html))
        XCTAssertEqual(verdict.debateId, "deb_1")
        XCTAssertEqual(verdict.jurors.count, 2)
        XCTAssertNil(extractJuryVerdictCardFromHtml("<div>plain widget</div>"))

        XCTAssertEqual(parseJurySlashTopic("/jury").matched, true)
        XCTAssertEqual(parseJurySlashTopic("  /JURY   Compare caches  ").topic, "Compare caches")
        XCTAssertEqual(parseJurySlashTopic("/jurybot hi").matched, false)

        // Adaptive narrow/large-font stacking & non-jargon error copy
        XCTAssertFalse(TownAdaptiveActionPolicy.shouldStack(availableWidth: 280, dynamicTypeSize: .large))
        XCTAssertTrue(TownAdaptiveActionPolicy.shouldStack(availableWidth: 210, dynamicTypeSize: .large))
        XCTAssertTrue(TownAdaptiveActionPolicy.shouldStack(availableWidth: 340, dynamicTypeSize: .xxLarge))
        XCTAssertTrue(TownAdaptiveActionPolicy.shouldStack(availableWidth: 340, fontScale: 1.35))

        for code in ["FORBIDDEN", "EXPIRED", "PAYLOAD_DIGEST_MISMATCH", "NOT_CONNECTED", "TIMEOUT"] {
            let en = CoreErrorSanitizer.friendlyDecisionMessage(code: code, rawMessage: "git worktree daemon failure", language: .en)
            let zh = CoreErrorSanitizer.friendlyDecisionMessage(code: code, rawMessage: "git worktree daemon failure", language: .zhHans)
            XCTAssertFalse(CoreErrorSanitizer.containsForbiddenUserJargon(en))
            XCTAssertFalse(CoreErrorSanitizer.containsForbiddenUserJargon(zh))
        }
    }
}
