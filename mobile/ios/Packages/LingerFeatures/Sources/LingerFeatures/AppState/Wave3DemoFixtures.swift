import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import UIKit

/// Deterministic offline synthetic fixtures extending Go `corebridge/demo.go` for Wave 3:
/// adds a rich bilingual (zh-Hans / EN) Weekly Report room with Markdown headings, GFM table,
/// Swift code block, blockquote, task checklist, reply/quote reference, inline image thumbnail
/// + full-res preview asset, PDF file attachment, emoji reactions, thread count, and skills.
public enum Wave3DemoFixtures {
    public static let weeklyRoomId = "room_weekly_report"
    public static let weeklySummaryMessageId = "msg_weekly_2"
    public static let weeklyReplyMessageId = "msg_weekly_3"
    public static let weeklyPinnedMessageId = "msg_weekly_5"
    public static let weeklyEarlierMessageId = "msg_weekly_0"

    /// Generates and caches a crisp Graphite Workbench preview PNG inside the app's caches directory
    /// so inline image thumbnails and full-screen pinch-to-zoom lightbox work offline with zero network.
    @MainActor
    public static func ensureDemoPreviewImageURL(isDark: Bool) -> URL? {
        let fm = FileManager.default
        let cacheRoot = fm.urls(for: .cachesDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        let dir = cacheRoot.appendingPathComponent("wave3-demo-media", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let filename = isDark ? "graphite-preview-dark.png" : "graphite-preview-light.png"
        let fileURL = dir.appendingPathComponent(filename)
        if fm.fileExists(atPath: fileURL.path) {
            return fileURL
        }

        let size = CGSize(width: 960, height: 580)
        let renderer = UIGraphicsImageRenderer(size: size)
        let image = renderer.image { ctx in
            let cg = ctx.cgContext
            let bgColor = isDark
                ? UIColor(red: 0.09, green: 0.10, blue: 0.12, alpha: 1)
                : UIColor(red: 0.96, green: 0.96, blue: 0.94, alpha: 1)
            let cardColor = isDark
                ? UIColor(red: 0.14, green: 0.16, blue: 0.19, alpha: 1)
                : UIColor.white
            let borderColor = isDark
                ? UIColor(red: 0.24, green: 0.26, blue: 0.30, alpha: 1)
                : UIColor(red: 0.88, green: 0.88, blue: 0.85, alpha: 1)
            let inkColor = isDark
                ? UIColor(red: 0.96, green: 0.96, blue: 0.97, alpha: 1)
                : UIColor(red: 0.10, green: 0.10, blue: 0.09, alpha: 1)
            let mutedColor = isDark
                ? UIColor(red: 0.65, green: 0.67, blue: 0.71, alpha: 1)
                : UIColor(red: 0.42, green: 0.42, blue: 0.38, alpha: 1)
            let coral = UIColor(red: 1.0, green: 0.447, blue: 0.384, alpha: 1)
            let green = UIColor(red: 0.369, green: 0.851, blue: 0.675, alpha: 1)
            let blue = UIColor(red: 0.34, green: 0.54, blue: 0.82, alpha: 1)

            bgColor.setFill()
            cg.fill(CGRect(origin: .zero, size: size))

            // Main workbench frame card
            let cardRect = CGRect(x: 44, y: 44, width: size.width - 88, height: size.height - 88)
            let cardPath = UIBezierPath(roundedRect: cardRect, cornerRadius: 24)
            cardColor.setFill()
            cardPath.fill()
            borderColor.setStroke()
            cardPath.lineWidth = 2
            cardPath.stroke()

            // Header title
            let titleAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 34, weight: .semibold),
                .foregroundColor: inkColor,
            ]
            NSString(string: "LingerX Graphite · W51 Metrics").draw(at: CGPoint(x: 84, y: 84), withAttributes: titleAttrs)

            let subAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 20, weight: .regular),
                .foregroundColor: mutedColor,
            ]
            NSString(string: "Rooms Home · Streaming Markdown · Scoped Drafts · Zero Cross-Host Leak")
                .draw(at: CGPoint(x: 84, y: 132), withAttributes: subAttrs)

            // Three telemetry metric bars
            let metrics: [(String, CGFloat, UIColor, String)] = [
                ("Render Latency", 0.88, green, "4 ms"),
                ("Avatar & i18n Parity", 1.0, blue, "100%"),
                ("Voice Ready Budget", 0.74, coral, "12 ms"),
            ]
            for (idx, item) in metrics.enumerated() {
                let y = CGFloat(210 + idx * 102)
                let labelAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 22, weight: .medium),
                    .foregroundColor: inkColor,
                ]
                NSString(string: item.0).draw(at: CGPoint(x: 84, y: y), withAttributes: labelAttrs)

                let valAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.monospacedDigitSystemFont(ofSize: 22, weight: .semibold),
                    .foregroundColor: item.2,
                ]
                NSString(string: item.3).draw(at: CGPoint(x: 780, y: y), withAttributes: valAttrs)

                let trackRect = CGRect(x: 84, y: y + 38, width: 792, height: 22)
                let trackPath = UIBezierPath(roundedRect: trackRect, cornerRadius: 11)
                borderColor.withAlphaComponent(0.55).setFill()
                trackPath.fill()

                let fillRect = CGRect(x: 84, y: y + 38, width: 792 * item.1, height: 22)
                let fillPath = UIBezierPath(roundedRect: fillRect, cornerRadius: 11)
                item.2.setFill()
                fillPath.fill()
            }
        }
        if let png = image.pngData() {
            try? png.write(to: fileURL, options: .atomic)
            return fileURL
        }
        return nil
    }

    @MainActor
    public static func makeWeeklyRoomItem(language: AppLanguagePreference, now: Date = Date()) -> RoomListItemDTO {
        let iso = ISO8601DateFormatter()
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let design = ActorRefDTO(id: "act_axolotl", tenantId: "ten_demo", kind: "agent", displayName: "Design Critic")
        let analyst = ActorRefDTO(id: "act_analyst", tenantId: "ten_demo", kind: "agent", displayName: "Research Analyst")
        let human = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let updated = iso.string(from: now.addingTimeInterval(-90))
        return RoomListItemDTO(
            id: weeklyRoomId,
            tenantId: "ten_demo",
            kind: "group",
            name: TownL10n.string("ios_demo_weekly_room_name", language: language),
            description: TownL10n.string("ios_demo_weekly_room_desc", language: language),
            createdBy: human,
            directPeer: nil,
            memberPreview: [scout, design, analyst],
            latestMessage: LatestMessageSummaryDTO(
                id: weeklyPinnedMessageId,
                roomSeq: 5,
                rawMessage: TownL10n.string("ios_demo_weekly_m5", language: language),
                messageKind: "conversation",
                author: scout,
                createdAt: updated
            ),
            latestRoomSeq: 5,
            readThroughRoomSeq: 4,
            unreadMessageCount: 1,
            pinnedAt: iso.string(from: now.addingTimeInterval(-3600)),
            createdAt: iso.string(from: now.addingTimeInterval(-86400)),
            updatedAt: updated
        )
    }

    @MainActor
    public static func makeWeeklyRoomDetail(
        language: AppLanguagePreference,
        isDark: Bool,
        actorAvatars: [String: ResolvedAvatarDTO],
        includeEarlier: Bool = false,
        now: Date = Date()
    ) -> RoomDetailScopeDTO {
        let iso = ISO8601DateFormatter()
        let human = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let design = ActorRefDTO(id: "act_axolotl", tenantId: "ten_demo", kind: "agent", displayName: "Design Critic")
        let previewPath = ensureDemoPreviewImageURL(isDark: isDark)?.path

        var messages: [MessageDTO] = []
        if includeEarlier {
            messages.append(
                MessageDTO(
                    id: weeklyEarlierMessageId,
                    tenantId: "ten_demo",
                    roomId: weeklyRoomId,
                    roomSeq: 0,
                    author: scout,
                    rawMessage: TownL10n.string("ios_demo_earlier_m0", language: language),
                    createdAt: iso.string(from: now.addingTimeInterval(-3600))
                )
            )
        }

        let m1 = MessageDTO(
            id: "msg_weekly_1",
            tenantId: "ten_demo",
            roomId: weeklyRoomId,
            roomSeq: 1,
            author: human,
            rawMessage: TownL10n.string("ios_demo_weekly_m1", language: language),
            segments: [
                MessageSegmentDTO(type: "mention", content: "@Scout", actor: scout),
                MessageSegmentDTO(type: "text", content: " "),
            ],
            createdAt: iso.string(from: now.addingTimeInterval(-14 * 60))
        )

        let m2 = MessageDTO(
            id: weeklySummaryMessageId,
            tenantId: "ten_demo",
            roomId: weeklyRoomId,
            roomSeq: 2,
            author: scout,
            rawMessage: TownL10n.string("ios_demo_weekly_m2", language: language),
            reactions: [
                MessageReactionDTO(reactionId: "+1", actorIds: ["act_alex", "act_axolotl"]),
                MessageReactionDTO(reactionId: "tada", actorIds: ["act_analyst"]),
            ],
            thread: MessageThreadSummaryDTO(
                threadRoomId: "thread_msg_weekly_2",
                replyCount: 2,
                latestReplyAt: iso.string(from: now.addingTimeInterval(-5 * 60))
            ),
            createdAt: iso.string(from: now.addingTimeInterval(-12 * 60)),
            thinkingSummary: TownL10n.string("ios_demo_weekly_m2_thinking", language: language)
        )

        let m3 = MessageDTO(
            id: weeklyReplyMessageId,
            tenantId: "ten_demo",
            roomId: weeklyRoomId,
            roomSeq: 3,
            author: design,
            rawMessage: TownL10n.string("ios_demo_weekly_m3", language: language),
            attachments: [
                MessageAttachmentDTO(
                    documentId: "doc_demo_preview_img",
                    documentVersionId: "dv_demo_1",
                    filename: TownL10n.string("ios_demo_weekly_att_img", language: language),
                    mediaType: "image/png",
                    sizeBytes: 186_420,
                    localPreviewPath: previewPath
                ),
                MessageAttachmentDTO(
                    documentId: "doc_demo_report_pdf",
                    documentVersionId: "dv_demo_2",
                    filename: TownL10n.string("ios_demo_weekly_att_pdf", language: language),
                    mediaType: "application/pdf",
                    sizeBytes: 428_910
                ),
            ],
            replyToMessageId: weeklySummaryMessageId,
            createdAt: iso.string(from: now.addingTimeInterval(-8 * 60))
        )

        let m4 = MessageDTO(
            id: "msg_weekly_4",
            tenantId: "ten_demo",
            roomId: weeklyRoomId,
            roomSeq: 4,
            author: human,
            rawMessage: TownL10n.string("ios_demo_weekly_m4", language: language),
            createdAt: iso.string(from: now.addingTimeInterval(-4 * 60))
        )

        let m5 = MessageDTO(
            id: weeklyPinnedMessageId,
            tenantId: "ten_demo",
            roomId: weeklyRoomId,
            roomSeq: 5,
            author: scout,
            rawMessage: TownL10n.string("ios_demo_weekly_m5", language: language),
            createdAt: iso.string(from: now.addingTimeInterval(-90))
        )

        messages.append(contentsOf: [m1, m2, m3, m4, m5])

        let room = makeWeeklyRoomItem(language: language, now: now)
        return RoomDetailScopeDTO(
            roomId: weeklyRoomId,
            room: room,
            messages: messages,
            hasMore: !includeEarlier,
            draft: "",
            runStatuses: [],
            runningTasks: [],
            actorAvatars: actorAvatars
        )
    }

    public static func defaultSkills(language: AppLanguagePreference) -> [SkillManifestDTO] {
        [
            SkillManifestDTO(
                skillId: "sk_weekly_report",
                tenantId: "ten_demo",
                name: "weekly-report",
                packageName: "workspace",
                description: TownL10n.string("ios_demo_skill_weekly_desc", language: language),
                accessScope: "room"
            ),
            SkillManifestDTO(
                skillId: "sk_quality_check",
                tenantId: "ten_demo",
                name: "quality-check",
                packageName: "workspace",
                description: TownL10n.string("ios_demo_skill_audit_desc", language: language),
                accessScope: "room"
            ),
            SkillManifestDTO(
                skillId: "sk_unread_digest",
                tenantId: "ten_demo",
                name: "unread-digest",
                packageName: "workspace",
                description: TownL10n.string("ios_demo_skill_digest_desc", language: language),
                accessScope: "tenant"
            ),
        ]
    }
}
