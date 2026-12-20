import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Deterministic offline synthetic fixtures for Wave 4 (zero backend required):
/// 1. Extends the Weekly Product Report room (`room_weekly_report`) with:
///    - Chinese/English Outbound Draft Review (Sources + To/CC/BCC + editable body + SHA-256 lock)
///    - Settled Outbound Draft in "Outcome Unknown" state (no auto-resend redline)
///    - Self-submitted multi-select Answer Receipt bubble (right-aligned, >3 selections)
///    - Peer-submitted multi-select Answer Receipt bubble (left-aligned, attributed to Maya Lin)
///    - Expandable Action Receipt card linking back to the Week 51 summary message
/// 2. Adds a complete 14+1 Decision Cards Gallery room (`room_decisions_gallery`) showcasing
///    all 14 official TeamHub decision card kinds (including CC-only & BCC-only outbound drafts)
///    plus 1 fail-closed `unknown` future card.
public enum Wave4DemoFixtures {
    public static let galleryRoomId = "room_decisions_gallery"
    public static let weeklyDraftMessageId = "msg_w4_weekly_draft"
    public static let weeklyDraftDecisionId = "dec_w4_weekly_draft"
    public static let unknownOutcomeMessageId = "msg_w4_unknown_outcome"
    public static let unknownOutcomeDecisionId = "dec_w4_unknown_outcome"
    public static let selfReceiptMessageId = "msg_w4_q_self"
    public static let otherReceiptMessageId = "msg_w4_q_other"
    public static let actionReceiptMessageId = "msg_w4_action_receipt"

    public static let sampleDigest = "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
    public static let ccOnlyDigest = "sha256:4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a"
    public static let bccOnlyDigest = "sha256:ef2d127de37b942baad06145e54b0c619a1f22327b2ebbcfbec78f5564afe39d"
    public static let cliDigest = "sha256:e7f6c011776e8db7cd330b54174fd76f7d0216b612387a5ffcfb81e6f0919683"

    @MainActor
    public static func makeWeeklyDraftCard(language: AppLanguagePreference) -> DecisionCardDTO {
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let source1 = TownL10n.string("ios_demo_w4_weekly_draft_source_1", language: language)
        let source2 = TownL10n.string("ios_demo_w4_weekly_draft_source_2", language: language)
        let subject = TownL10n.string("ios_demo_w4_weekly_draft_subject", language: language)
        let body = TownL10n.string("ios_demo_w4_weekly_draft_body", language: language)

        return DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: weeklyDraftDecisionId,
            kind: "connector_write",
            status: "pending",
            title: TownL10n.string("ios_demo_w4_weekly_draft_title", language: language),
            intent: "connector_write",
            version: 1,
            payloadDigest: sampleDigest,
            requester: scout,
            decisionOwner: alex,
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "tool": .string("GMAIL_SEND_EMAIL"),
                "title": .string(TownL10n.string("ios_demo_w4_weekly_draft_title", language: language)),
                "editable_body": .bool(true),
                "can_remember": .bool(false),
                "sources": .array([.string(source1), .string(source2)]),
                "message": .object([
                    "format": .string("text"),
                    "to": .array([.string("exec-team@linger.dev")]),
                    "cc": .array([.string("product-ops@linger.dev")]),
                    "bcc": .array([.string("weekly-archive@linger.dev")]),
                    "subject": .string(subject),
                    "body": .string(body),
                    "attachments": .array([.string("Weekly-Report-W51.pdf")]),
                ]),
            ])
        )
    }

    @MainActor
    public static func makeWeeklyPendingDecision(language: AppLanguagePreference) -> PendingDecisionDTO {
        PendingDecisionDTO(
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomName: TownL10n.string("ios_demo_weekly_room_name", language: language),
            roomKind: "group",
            messageId: weeklyDraftMessageId,
            card: makeWeeklyDraftCard(language: language),
            snoozed: false
        )
    }

    @MainActor
    public static func makeWeeklyExtraMessages(
        language: AppLanguagePreference,
        now: Date = Date()
    ) -> [MessageDTO] {
        let iso = ISO8601DateFormatter()
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let maya = ActorRefDTO(id: "act_maya", tenantId: "ten_demo", kind: "human", displayName: "Maya Lin")
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let analyst = ActorRefDTO(id: "act_analyst", tenantId: "ten_demo", kind: "agent", displayName: "Research Analyst")

        // 1. Self-submitted multi-select Answer Receipt (right-aligned, 4 selected out of 5 options -> "+1 more")
        let selfOptions: [(String, String)] = [
            ("opt_recipients", TownL10n.string("ios_demo_w4_self_opt_recipients", language: language)),
            ("opt_reconfirm", TownL10n.string("ios_demo_w4_self_opt_reconfirm", language: language)),
            ("opt_no_resend", TownL10n.string("ios_demo_w4_self_opt_no_resend", language: language)),
            ("opt_isolation", TownL10n.string("ios_demo_w4_self_opt_isolation", language: language)),
            ("opt_export", TownL10n.string("ios_demo_w4_self_opt_export", language: language)),
        ]
        let selfQuestionCard = DecisionCardDTO(
            decisionId: "dec_w4_q_self",
            kind: "question",
            status: "answered",
            title: TownL10n.string("ios_demo_w4_question_self_title", language: language),
            version: 1,
            outcome: "answered",
            requester: scout,
            decisionOwner: alex,
            decidedBy: alex,
            decidedAt: iso.string(from: now.addingTimeInterval(-300)),
            answer: .object([
                "decision": .string("submit"),
                "answers": .object([
                    "q_gates": .array([
                        .string("opt_recipients"),
                        .string("opt_reconfirm"),
                        .string("opt_no_resend"),
                        .string("opt_isolation"),
                    ]),
                ]),
                "comment": .string(TownL10n.string("ios_demo_w4_question_self_note", language: language)),
            ]),
            question: .object([
                "questions": .array([
                    .object([
                        "id": .string("q_gates"),
                        "prompt": .string(TownL10n.string("ios_demo_w4_question_self_prompt", language: language)),
                        "input": .string("multi_select"),
                        "options": .array(selfOptions.map { .object(["id": .string($0.0), "label": .string($0.1)]) }),
                    ]),
                ]),
            ])
        )
        let msgSelfReceipt = MessageDTO(
            id: selfReceiptMessageId,
            tenantId: "ten_demo",
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomSeq: 6,
            author: scout,
            card: selfQuestionCard,
            createdAt: iso.string(from: now.addingTimeInterval(-260))
        )

        // 2. Other responder multi-select Answer Receipt (left-aligned, attributed to Maya Lin)
        let otherOptions: [(String, String)] = [
            ("opt_graphite", TownL10n.string("ios_demo_w4_other_opt_graphite", language: language)),
            ("opt_cards", TownL10n.string("ios_demo_w4_other_opt_cards", language: language)),
            ("opt_receipts", TownL10n.string("ios_demo_w4_other_opt_receipts", language: language)),
            ("opt_a11y", TownL10n.string("ios_demo_w4_other_opt_a11y", language: language)),
        ]
        let otherQuestionCard = DecisionCardDTO(
            decisionId: "dec_w4_q_other",
            kind: "question",
            status: "answered",
            title: TownL10n.string("ios_demo_w4_question_other_title", language: language),
            version: 1,
            outcome: "answered",
            requester: analyst,
            decisionOwner: alex,
            decidedBy: maya,
            decidedAt: iso.string(from: now.addingTimeInterval(-200)),
            answer: .object([
                "decision": .string("submit"),
                "answers": .object([
                    "q_topics": .array([
                        .string("opt_graphite"),
                        .string("opt_cards"),
                        .string("opt_receipts"),
                    ]),
                ]),
                "comment": .string(TownL10n.string("ios_demo_w4_question_other_note", language: language)),
            ]),
            question: .object([
                "questions": .array([
                    .object([
                        "id": .string("q_topics"),
                        "prompt": .string(TownL10n.string("ios_demo_w4_question_other_prompt", language: language)),
                        "input": .string("multi_select"),
                        "options": .array(otherOptions.map { .object(["id": .string($0.0), "label": .string($0.1)]) }),
                    ]),
                ]),
            ])
        )
        let msgOtherReceipt = MessageDTO(
            id: otherReceiptMessageId,
            tenantId: "ten_demo",
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomSeq: 7,
            author: analyst,
            card: otherQuestionCard,
            createdAt: iso.string(from: now.addingTimeInterval(-190))
        )

        // 3. Action Receipt message (links back to Week 51 summary message)
        let msgActionReceipt = MessageDTO(
            id: actionReceiptMessageId,
            tenantId: "ten_demo",
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomSeq: 8,
            author: scout,
            messageKind: "action_receipt",
            rawMessage: TownL10n.string("ios_demo_w4_action_receipt_summary", language: language),
            createdAt: iso.string(from: now.addingTimeInterval(-150))
        )

        // 4. Settled Outbound Draft in Outcome Unknown state (no auto-resend redline)
        let unknownCard = DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: unknownOutcomeDecisionId,
            kind: "connector_write",
            status: "unknown",
            title: TownL10n.string("ios_demo_w4_unknown_title", language: language),
            intent: "connector_write",
            version: 1,
            payloadDigest: bccOnlyDigest,
            outcome: "unknown",
            requester: scout,
            decisionOwner: alex,
            decidedBy: alex,
            decidedAt: iso.string(from: now.addingTimeInterval(-120)),
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "title": .string(TownL10n.string("ios_demo_w4_unknown_title", language: language)),
                "editable_body": .bool(false),
                "message": .object([
                    "format": .string("text"),
                    "to": .array([.string("customers@linger.dev")]),
                    "cc": .array([.string("release-ops@linger.dev")]),
                    "subject": .string(TownL10n.string("ios_demo_w4_unknown_subject", language: language)),
                    "body": .string(TownL10n.string("ios_demo_w4_unknown_body", language: language)),
                ]),
            ])
        )
        let msgUnknownOutcome = MessageDTO(
            id: unknownOutcomeMessageId,
            tenantId: "ten_demo",
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomSeq: 9,
            author: scout,
            card: unknownCard,
            createdAt: iso.string(from: now.addingTimeInterval(-110))
        )

        // 5. Pending Chinese/English Weekly Report Outbound Draft Review
        let msgWeeklyDraft = MessageDTO(
            id: weeklyDraftMessageId,
            tenantId: "ten_demo",
            roomId: Wave3DemoFixtures.weeklyRoomId,
            roomSeq: 10,
            author: scout,
            card: makeWeeklyDraftCard(language: language),
            createdAt: iso.string(from: now.addingTimeInterval(-45))
        )

        return [msgSelfReceipt, msgOtherReceipt, msgActionReceipt, msgUnknownOutcome, msgWeeklyDraft]
    }

    @MainActor
    public static func makeWeeklyActionReceipt(language: AppLanguagePreference) -> ActionReceiptSummary {
        let readSummary = TownL10n.string("ios_demo_w4_receipt_read_1", language: language)
        return ActionReceiptSummary(
            id: actionReceiptMessageId,
            deliveryOutcome: .delivered,
            headline: TownL10n.string("ios_demo_w4_action_receipt_summary", language: language),
            readItems: [readSummary, "Weekly-Report-W51.pdf", readSummary],
            wroteItems: [TownL10n.string("ios_demo_w4_receipt_wrote_1", language: language)],
            untouchedItems: [
                TownL10n.string("ios_demo_w4_receipt_untouched_1", language: language),
                TownL10n.string("ios_demo_w4_receipt_untouched_2", language: language),
            ],
            sources: [
                ActionReceiptSourceRef(
                    label: TownL10n.string("ios_demo_w4_weekly_draft_source_1", language: language),
                    roomId: Wave3DemoFixtures.weeklyRoomId,
                    messageId: Wave3DemoFixtures.weeklySummaryMessageId
                ),
                ActionReceiptSourceRef(
                    label: TownL10n.string("ios_demo_w4_weekly_draft_source_2", language: language),
                    roomId: Wave3DemoFixtures.weeklyRoomId,
                    messageId: Wave3DemoFixtures.weeklyReplyMessageId
                ),
            ],
            hasOffDeviceEgress: true
        )
    }

    // MARK: - Complete 14+1 Decision Cards Gallery Room

    @MainActor
    public static func makeGalleryRoomItem(language: AppLanguagePreference, now: Date = Date()) -> RoomListItemDTO {
        let iso = ISO8601DateFormatter()
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let updated = iso.string(from: now.addingTimeInterval(-180))
        return RoomListItemDTO(
            id: galleryRoomId,
            tenantId: "ten_demo",
            kind: "group",
            name: TownL10n.string("ios_decisions_gallery_room_name", language: language),
            description: TownL10n.string("ios_decisions_gallery_room_desc", language: language),
            createdBy: alex,
            memberPreview: [scout, alex],
            latestMessage: LatestMessageSummaryDTO(
                id: "msg_gal_15",
                roomSeq: 16,
                rawMessage: TownL10n.string("ios_decisions_gallery_room_desc", language: language),
                author: scout,
                createdAt: updated
            ),
            latestRoomSeq: 16,
            readThroughRoomSeq: 16,
            unreadMessageCount: 0,
            createdAt: iso.string(from: now.addingTimeInterval(-3600)),
            updatedAt: updated
        )
    }

    @MainActor
    public static func makeGalleryRoomDetail(
        language: AppLanguagePreference,
        actorAvatars: [String: ResolvedAvatarDTO],
        now: Date = Date()
    ) -> RoomDetailScopeDTO {
        let iso = ISO8601DateFormatter()
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let expiresIn8Min = iso.string(from: now.addingTimeInterval(8 * 60))

        let cards: [DecisionCardDTO] = [
            // 1. runtime_permission
            DecisionCardDTO(
                decisionId: "dec_gal_rt",
                kind: "runtime_permission",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_rt_title", language: language),
                intent: "runtime_permission",
                version: 1,
                requester: scout,
                decisionOwner: alex,
                runtimePermission: .object([
                    "kind": .string("shell"),
                    "tool": .string("computer_use"),
                    "rationale": .string(TownL10n.string("ios_demo_w4_gal_rt_rationale", language: language)),
                    "input": .string("bash mobile/scripts/check-ios.sh --require-xcframework"),
                    "cwd": .string("mobile/ios"),
                    "patch": .string("@@ -12,2 +12,3 @@\n-verify: quick\n+verify: full\n+strict_concurrency: complete"),
                    "script": .object([
                        "path": .string("scripts/verify.sh"),
                        "body": .string("#!/bin/sh\nset -e\necho 'Verification OK'"),
                        "sha256": .string("deadbeef1234567890abcdef"),
                    ]),
                    "computer_app": .object([
                        "bundle_id": .string("com.apple.Terminal"),
                        "app_name": .string("Terminal"),
                        "computer_id": .string("studio-mac"),
                        "can_remember": .bool(true),
                    ]),
                ])
            ),
            // 2a. connector_write (CC-only)
            DecisionCardDTO(
                decisionId: "dec_gal_cw_cc",
                kind: "connector_write",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_cc_only_title", language: language),
                intent: "connector_write",
                version: 1,
                payloadDigest: ccOnlyDigest,
                requester: scout,
                decisionOwner: alex,
                connectorWrite: .object([
                    "kind": .string("message"),
                    "app": .string("gmail"),
                    "account": .string("alex@linger.dev"),
                    "editable_body": .bool(true),
                    "sources": .array([.string("Compliance-Log-W51.md")]),
                    "message": .object([
                        "format": .string("text"),
                        "to": .array([]),
                        "cc": .array([.string("compliance@linger.dev")]),
                        "bcc": .array([]),
                        "subject": .string(TownL10n.string("ios_demo_w4_gal_cc_subject", language: language)),
                        "body": .string(TownL10n.string("ios_demo_w4_gal_cc_body", language: language)),
                    ]),
                ])
            ),
            // 2b. connector_write (BCC-only)
            DecisionCardDTO(
                decisionId: "dec_gal_cw_bcc",
                kind: "connector_write",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_bcc_only_title", language: language),
                intent: "connector_write",
                version: 1,
                payloadDigest: bccOnlyDigest,
                requester: scout,
                decisionOwner: alex,
                connectorWrite: .object([
                    "kind": .string("message"),
                    "app": .string("gmail"),
                    "account": .string("alex@linger.dev"),
                    "editable_body": .bool(true),
                    "message": .object([
                        "format": .string("text"),
                        "to": .array([]),
                        "cc": .array([]),
                        "bcc": .array([.string("stakeholders@linger.dev")]),
                        "subject": .string(TownL10n.string("ios_demo_w4_gal_bcc_subject", language: language)),
                        "body": .string(TownL10n.string("ios_demo_w4_gal_bcc_body", language: language)),
                    ]),
                ])
            ),
            // 3. question (pending single + multi)
            DecisionCardDTO(
                decisionId: "dec_gal_q",
                kind: "question",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_q_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                question: .object([
                    "questions": .array([
                        .object([
                            "id": .string("q_env"),
                            "prompt": .string(TownL10n.string("ios_demo_w4_gal_q_env_prompt", language: language)),
                            "input": .string("single_select"),
                            "options": .array([
                                .object(["id": .string("beta"), "label": .string("TestFlight Beta")]),
                                .object(["id": .string("prod"), "label": .string("Production")]),
                            ]),
                        ]),
                        .object([
                            "id": .string("q_checks"),
                            "prompt": .string(TownL10n.string("ios_demo_w4_gal_q_checks_prompt", language: language)),
                            "input": .string("multi_select"),
                            "options": .array([
                                .object(["id": .string("a11y"), "label": .string(TownL10n.string("ios_demo_w4_gal_q_opt_a11y", language: language))]),
                                .object(["id": .string("offline"), "label": .string(TownL10n.string("ios_demo_w4_gal_q_opt_offline", language: language))]),
                            ]),
                        ]),
                    ]),
                ])
            ),
            // 4. agent_change
            DecisionCardDTO(
                decisionId: "dec_gal_ac",
                kind: "agent_change",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_ac_title", language: language),
                intent: "agent_change",
                version: 1,
                requester: scout,
                decisionOwner: alex,
                agentChange: .object([
                    "action": .string("update"),
                    "agent_name": .string("Scout"),
                    "changes": .array([
                        .object(["field": .string("model"), "before": .string("fast"), "after": .string("pro")]),
                        .object(["field": .string("approval_mode"), "before": .string("auto"), "after": .string("draft_first")]),
                    ]),
                ])
            ),
            // 5. room_creation
            DecisionCardDTO(
                decisionId: "dec_gal_rc",
                kind: "room_creation",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_rc_title", language: language),
                intent: "room_creation",
                version: 1,
                requester: scout,
                decisionOwner: alex,
                roomCreation: .object([
                    "name": .string(TownL10n.string("ios_demo_w4_gal_rc_name", language: language)),
                    "description": .string(TownL10n.string("ios_demo_w4_gal_rc_desc", language: language)),
                    "member_ids": .array([.string("act_alex"), .string("act_scout"), .string("act_analyst")]),
                ])
            ),
            // 6. connection_auth
            DecisionCardDTO(
                decisionId: "dec_gal_ca",
                kind: "connection_auth",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_ca_title", language: language),
                intent: "connection_auth",
                version: 1,
                requester: scout,
                decisionOwner: alex,
                connectionAuth: .object([
                    "app_key": .string("gmail"),
                    "account": .string("alex@linger.dev"),
                ])
            ),
            // 7. provider_key
            DecisionCardDTO(
                decisionId: "dec_gal_pk",
                kind: "provider_key",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_pk_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                providerKey: .object(["app_key": .string("notion")])
            ),
            // 8. search_key
            DecisionCardDTO(
                decisionId: "dec_gal_sk",
                kind: "search_key",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_sk_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                searchKey: .object([
                    "backend": .string("Tavily"),
                    "origin": .string("web_search"),
                    "reason": .string("missing_key"),
                ])
            ),
            // 9. browser_connection
            DecisionCardDTO(
                decisionId: "dec_gal_bc",
                kind: "browser_connection",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_bc_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                browserConnection: .object(["computer_id": .string("Studio Mac")])
            ),
            // 10. computer_permission
            DecisionCardDTO(
                decisionId: "dec_gal_cp",
                kind: "computer_permission",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_cp_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                computerPermission: .object([
                    "computer_id": .string("Studio Mac"),
                    "subject": .string("LingerX Desktop"),
                    "permissions": .array([.string("screen_recording"), .string("accessibility")]),
                    "reason": .string(TownL10n.string("ios_demo_w4_gal_cp_reason", language: language)),
                ])
            ),
            // 11. profile_setup_apps
            DecisionCardDTO(
                decisionId: "dec_gal_psa",
                kind: "profile_setup_apps",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_psa_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                profileSetup: .object([
                    "apps": .array([.string("github"), .string("linear"), .string("slack")]),
                ])
            ),
            // 12. profile_setup_sources
            DecisionCardDTO(
                decisionId: "dec_gal_pss",
                kind: "profile_setup_sources",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_pss_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                profileSetup: .object([:])
            ),
            // 13. external_access_request
            DecisionCardDTO(
                decisionId: "dec_gal_ear",
                kind: "external_access_request",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_ear_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex,
                externalAccessRequest: .object([
                    "provider": .string("slack"),
                    "workspace_id": .string("T8821"),
                    "workspace_name": .string("Acme Design"),
                    "external_user_id": .string("U409"),
                    "external_display_name": .string("Jordan"),
                    "agent_display_name": .string("Scout"),
                    "channel_id": .string("#product-sync"),
                    "thread_id": .string("1700.42"),
                    "external_url": .string("https://acme.slack.com/archives/C1/p170042"),
                    "message_preview": .string(TownL10n.string("ios_demo_w4_gal_ear_preview", language: language)),
                ])
            ),
            // 14. cli_action_confirmation (Tier C critical 2-step + expiry countdown)
            DecisionCardDTO(
                decisionId: "dec_gal_cli",
                kind: "cli_action_confirmation",
                status: "pending",
                title: "UNTRUSTED SPOOFED TITLE",
                intent: "UNTRUSTED INTENT",
                version: 1,
                requester: scout,
                decisionOwner: alex,
                expiresAt: expiresIn8Min,
                cliActionConfirmation: .object([
                    "action_code": .string("privacy.vault.clear"),
                    "domain": .string("privacy"),
                    "risk_level": .string("critical"),
                    "risk_flags": .array([.string("irreversible")]),
                    "target_summary": .string("Studio Mac · Session Privacy Vault"),
                    "command_preview": .string("linger privacy vault clear --scope session"),
                    "frozen_diff": .array([
                        .object(["field": .string("vault_entries"), "before": .string("42"), "after": .string("0")]),
                        .object(["field": .string("privacy_mode"), "before": .string("strict"), "after": .string("strict")]),
                    ]),
                    "agent_rationale": .string(TownL10n.string("ios_demo_w4_gal_cli_rationale", language: language)),
                    "action_digest": .string(cliDigest),
                    "can_remember": .bool(true),
                ])
            ),
            // 15 (+1). unknown fail-closed future decision card
            DecisionCardDTO(
                decisionId: "dec_gal_unknown",
                kind: "future_satellite_uplink",
                status: "pending",
                title: TownL10n.string("ios_demo_w4_gal_unknown_title", language: language),
                version: 1,
                requester: scout,
                decisionOwner: alex
            ),
        ]

        let messages = cards.enumerated().map { idx, card in
            MessageDTO(
                id: "msg_gal_\(idx)",
                tenantId: "ten_demo",
                roomId: galleryRoomId,
                roomSeq: Int64(idx + 1),
                author: scout,
                card: card,
                createdAt: iso.string(from: now.addingTimeInterval(Double(-900 + idx * 45)))
            )
        }

        return RoomDetailScopeDTO(
            roomId: galleryRoomId,
            room: makeGalleryRoomItem(language: language, now: now),
            messages: messages,
            hasMore: false,
            draft: "",
            runStatuses: [],
            runningTasks: [],
            actorAvatars: actorAvatars
        )
    }
}
