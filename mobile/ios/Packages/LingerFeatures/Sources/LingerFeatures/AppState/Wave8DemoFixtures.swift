import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

public struct Wave8CompanionDemoSeed: Sendable {
    public let briefingContext: BriefingContextDTO
    public let briefingSession: BriefingSessionDTO
    public let pinnedCards: [PinnedWidgetDTO]

    public init(
        briefingContext: BriefingContextDTO,
        briefingSession: BriefingSessionDTO,
        pinnedCards: [PinnedWidgetDTO]
    ) {
        self.briefingContext = briefingContext
        self.briefingSession = briefingSession
        self.pinnedCards = pinnedCards
    }

    /// Applies localized titles/headlines/metrics to Go corebridge demo pinned cards while
    /// preserving any user-created or user-edited cards untouched.
    public func localizeDemoPinnedCards(_ items: [PinnedWidgetDTO]) -> [PinnedWidgetDTO] {
        guard !items.isEmpty else { return pinnedCards }
        let byId = Dictionary(uniqueKeysWithValues: pinnedCards.map { ($0.id, $0) })
        return items.enumerated().map { idx, item in
            if let exact = byId[item.id] {
                return PinnedWidgetDTO(
                    id: item.id,
                    sourceRoomId: item.sourceRoomId.isEmpty ? exact.sourceRoomId : item.sourceRoomId,
                    sourceMessageId: item.sourceMessageId.isEmpty ? exact.sourceMessageId : item.sourceMessageId,
                    title: exact.title,
                    summary: PinnedWidgetSummaryDTO(
                        briefing: item.summary.briefing ?? exact.summary.briefing,
                        headline: exact.summary.headline,
                        metrics: exact.summary.metrics,
                        updatedLabel: item.summary.updatedLabel.isEmpty ? exact.summary.updatedLabel : item.summary.updatedLabel
                    ),
                    sizePreset: item.sizePreset,
                    desktopPinned: item.desktopPinned,
                    updatedAt: item.updatedAt
                )
            }
            // Match Go corebridge demo IDs (`pw_demo_1`, `demo_pinned_1`, etc.) by position.
            if (item.id.hasPrefix("demo_") || item.id.hasPrefix("pw_demo_") || item.id.contains("demo")),
               idx < pinnedCards.count
            {
                let template = pinnedCards[idx]
                return PinnedWidgetDTO(
                    id: item.id,
                    sourceRoomId: item.sourceRoomId.isEmpty ? template.sourceRoomId : item.sourceRoomId,
                    sourceMessageId: item.sourceMessageId,
                    title: template.title,
                    summary: PinnedWidgetSummaryDTO(
                        briefing: item.summary.briefing ?? template.summary.briefing,
                        headline: template.summary.headline,
                        metrics: template.summary.metrics,
                        updatedLabel: item.summary.updatedLabel
                    ),
                    sizePreset: item.sizePreset,
                    desktopPinned: item.desktopPinned,
                    updatedAt: item.updatedAt
                )
            }
            return item
        }
    }
}

/// Bilingual EN / zh-Hans synthetic demonstration fixtures for Wave 8:
/// Live Voice transcripts, QuickTalk dictation, Morning Briefing, World Radio ICY,
/// and Graphite Pinned Cards + Commute Briefing tear-off.
public enum Wave8DemoFixtures {
    public static let demoBriefingId = "demo_briefing_w8"
    public static let demoPinnedReleaseId = "demo_pinned_release"
    public static let demoPinnedComputeId = "demo_pinned_compute"
    public static let demoPinnedCommuteId = "demo_pinned_commute"

    public static func demoVoiceTurns(language: AppLanguagePreference) -> [(user: String, agent: String)] {
        [
            (
                TownL10n.string("ios_demo_w8_voice_u1", language: language),
                TownL10n.string("ios_demo_w8_voice_a1", language: language)
            ),
            (
                TownL10n.string("ios_demo_w8_voice_u2", language: language),
                TownL10n.string("ios_demo_w8_voice_a2", language: language)
            ),
            (
                TownL10n.string("ios_demo_w8_voice_u3", language: language),
                TownL10n.string("ios_demo_w8_voice_a3", language: language)
            ),
        ]
    }

    public static func demoRadioIcyTitle(language: AppLanguagePreference) -> String {
        TownL10n.string("ios_demo_w8_radio_icy_demo", language: language)
    }

    public static func companionSeed(language: AppLanguagePreference) -> Wave8CompanionDemoSeed {
        let context = BriefingContextDTO(
            dateLabel: "2026-12-20",
            listenerName: "Studio Mac",
            awayRecap: [
                BriefingAwayRecapItemDTO(
                    roomName: TownL10n.string("ios_demo_w8_briefing_ctx_1_title", language: language),
                    summary: TownL10n.string("ios_demo_w8_briefing_ctx_1_detail", language: language),
                    unreadCount: 3,
                    highlightedBy: "Scout"
                ),
            ],
            highlights: [
                BriefingHighlightDTO(
                    source: TownL10n.string("ios_demo_w8_briefing_ctx_2_title", language: language),
                    summary: TownL10n.string("ios_demo_w8_briefing_ctx_2_detail", language: language),
                    importance: "high"
                ),
            ],
            counts: BriefingContextCountsDTO(
                awayRecap: 3,
                calendarEvents: 2,
                meetingFollowUps: 1,
                pocketNotes: 2,
                highlights: 4
            )
        )

        let chapters: [BriefingChapterDTO] = [
            BriefingChapterDTO(
                chapterId: "ch_release",
                index: 0,
                title: TownL10n.string("ios_demo_w8_briefing_ch1_title", language: language),
                speaker: "Host",
                speakerRole: "podcast_host",
                text: TownL10n.string("ios_demo_w8_briefing_ch1_text", language: language),
                startMs: 0,
                endMs: 2_600,
                durationMs: 2_600
            ),
            BriefingChapterDTO(
                chapterId: "ch_overnight",
                index: 1,
                title: TownL10n.string("ios_demo_w8_briefing_ch2_title", language: language),
                speaker: "Co-host",
                speakerRole: "co_host",
                text: TownL10n.string("ios_demo_w8_briefing_ch2_text", language: language),
                startMs: 2_600,
                endMs: 5_000,
                durationMs: 2_400
            ),
            BriefingChapterDTO(
                chapterId: "ch_focus",
                index: 2,
                title: TownL10n.string("ios_demo_w8_briefing_ch3_title", language: language),
                speaker: "Another Me",
                speakerRole: "another_me",
                text: TownL10n.string("ios_demo_w8_briefing_ch3_text", language: language),
                startMs: 5_000,
                endMs: 7_200,
                durationMs: 2_200
            ),
        ]

        let manifest = BriefingManifestDTO(
            id: demoBriefingId,
            title: TownL10n.string("ios_demo_w8_briefing_title", language: language),
            style: "duo",
            generatedBy: "demo-voice-companion",
            createdAt: "2026-12-20T08:30:00Z",
            totalDurationMs: 7_200,
            targetDurationSec: 240,
            audioFormat: "audio/wav",
            chapters: chapters
        )

        let session = BriefingSessionDTO(
            manifest: manifest,
            playback: BriefingPlaybackDTO(
                kind: "idle",
                positionMs: 0,
                chapterIndex: 0,
                playbackRate: 1.0
            )
        )

        let pinnedCards: [PinnedWidgetDTO] = [
            PinnedWidgetDTO(
                id: demoPinnedReleaseId,
                sourceRoomId: Wave3DemoFixtures.weeklyRoomId,
                sourceMessageId: Wave3DemoFixtures.weeklySummaryMessageId,
                title: TownL10n.string("ios_demo_w8_pinned_1_title", language: language),
                summary: PinnedWidgetSummaryDTO(
                    headline: TownL10n.string("ios_demo_w8_pinned_1_headline", language: language),
                    metrics: [
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_1_m1_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_1_m1_val", language: language),
                            tone: "positive"
                        ),
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_1_m2_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_1_m2_val", language: language),
                            tone: "warning"
                        ),
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_1_m3_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_1_m3_val", language: language),
                            tone: "neutral"
                        ),
                    ],
                    updatedLabel: "09:15"
                ),
                sizePreset: "wide",
                desktopPinned: true,
                updatedAt: "2026-12-20T09:15:00Z"
            ),
            PinnedWidgetDTO(
                id: demoPinnedComputeId,
                sourceRoomId: "room_scout",
                sourceMessageId: "",
                title: TownL10n.string("ios_demo_w8_pinned_2_title", language: language),
                summary: PinnedWidgetSummaryDTO(
                    headline: TownL10n.string("ios_demo_w8_pinned_2_headline", language: language),
                    metrics: [
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_2_m1_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_2_m1_val", language: language),
                            tone: "positive"
                        ),
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_2_m2_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_2_m2_val", language: language),
                            tone: "neutral"
                        ),
                    ],
                    updatedLabel: "09:10"
                ),
                sizePreset: "medium",
                desktopPinned: true,
                updatedAt: "2026-12-20T09:10:00Z"
            ),
            PinnedWidgetDTO(
                id: demoPinnedCommuteId,
                sourceRoomId: Wave3DemoFixtures.weeklyRoomId,
                sourceMessageId: "",
                title: TownL10n.string("ios_demo_w8_pinned_3_title", language: language),
                summary: PinnedWidgetSummaryDTO(
                    briefing: CommuteSettingsDTO(
                        days: 3,
                        seconds: 120,
                        roomIds: [Wave3DemoFixtures.weeklyRoomId, "room_scout"]
                    ),
                    headline: TownL10n.string("ios_demo_w8_pinned_3_headline", language: language),
                    metrics: [
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_3_m1_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_3_m1_val", language: language),
                            tone: "neutral"
                        ),
                        PinnedWidgetMetricDTO(
                            label: TownL10n.string("ios_demo_w8_pinned_3_m2_label", language: language),
                            value: TownL10n.string("ios_demo_w8_pinned_3_m2_val", language: language),
                            tone: "positive"
                        ),
                    ],
                    updatedLabel: "08:45"
                ),
                sizePreset: "wide",
                desktopPinned: false,
                updatedAt: "2026-12-20T08:45:00Z"
            ),
        ]

        return Wave8CompanionDemoSeed(
            briefingContext: context,
            briefingSession: session,
            pinnedCards: pinnedCards
        )
    }
}
