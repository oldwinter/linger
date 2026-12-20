import Foundation

// MARK: - LiveKit Voice Signaling & Live Data Channel DTOs

/// Matches `VoicePreparedSessionDTO` in `mobile/corebridge/bridge.go`.
public struct VoicePreparedSessionDTO: Codable, Sendable, Equatable {
    public let allowed: Bool
    public let policyReason: String?
    public let fallbackPurpose: String?
    public let sessionId: String?
    public let roomId: String
    public let purpose: String
    public let endpoint: String?
    public let token: String?
    public let generation: Int64
    public let expiresAt: String?
    public let replyTrackName: String
    public let dataTopic: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case allowed
        case policyReason = "policy_reason"
        case fallbackPurpose = "fallback_purpose"
        case sessionId = "session_id"
        case roomId = "room_id"
        case purpose
        case endpoint
        case token
        case generation
        case expiresAt = "expires_at"
        case replyTrackName = "reply_track_name"
        case dataTopic = "data_topic"
        case demo
    }

    public init(
        allowed: Bool = false,
        policyReason: String? = nil,
        fallbackPurpose: String? = nil,
        sessionId: String? = nil,
        roomId: String = "",
        purpose: String = "chat_live",
        endpoint: String? = nil,
        token: String? = nil,
        generation: Int64 = 0,
        expiresAt: String? = nil,
        replyTrackName: String = "linger-live-reply",
        dataTopic: String = "linger.voice.live",
        demo: Bool = false
    ) {
        self.allowed = allowed
        self.policyReason = policyReason
        self.fallbackPurpose = fallbackPurpose
        self.sessionId = sessionId
        self.roomId = roomId
        self.purpose = purpose
        self.endpoint = endpoint
        self.token = token
        self.generation = generation
        self.expiresAt = expiresAt
        self.replyTrackName = replyTrackName
        self.dataTopic = dataTopic
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.allowed = (try? c.decode(Bool.self, forKey: .allowed)) ?? false
        self.policyReason = try? c.decodeIfPresent(String.self, forKey: .policyReason)
        self.fallbackPurpose = try? c.decodeIfPresent(String.self, forKey: .fallbackPurpose)
        self.sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.purpose = (try? c.decode(String.self, forKey: .purpose)) ?? "chat_live"
        self.endpoint = try? c.decodeIfPresent(String.self, forKey: .endpoint)
        self.token = try? c.decodeIfPresent(String.self, forKey: .token)
        self.generation = (try? c.decode(Int64.self, forKey: .generation)) ?? 0
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.replyTrackName = (try? c.decode(String.self, forKey: .replyTrackName)) ?? "linger-live-reply"
        self.dataTopic = (try? c.decode(String.self, forKey: .dataTopic)) ?? "linger.voice.live"
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

/// Refreshed LiveKit grant returned by `voice.refreshToken` (`api.VoiceConnectionCredential`).
public struct VoiceConnectionCredentialDTO: Codable, Sendable, Equatable {
    public let endpoint: String
    public let credential: String
    public let expiresAt: String?
    public let generation: Int64

    enum CodingKeys: String, CodingKey {
        case endpoint
        case credential
        case expiresAt = "expires_at"
        case generation
    }

    public init(
        endpoint: String = "",
        credential: String = "",
        expiresAt: String? = nil,
        generation: Int64 = 0
    ) {
        self.endpoint = endpoint
        self.credential = credential
        self.expiresAt = expiresAt
        self.generation = generation
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.endpoint = (try? c.decode(String.self, forKey: .endpoint)) ?? ""
        self.credential = (try? c.decode(String.self, forKey: .credential)) ?? ""
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.generation = (try? c.decode(Int64.self, forKey: .generation)) ?? 0
    }
}

/// Wire format received from Voice Runtime over LiveKit topic `linger.voice.live`.
public struct VoiceLiveRuntimeEventDTO: Codable, Sendable, Equatable {
    public let type: String
    public let turnId: String
    public let speechId: String
    public let callId: String
    public let tool: String
    public let text: String
    public let interrupted: Bool
    public let code: String

    enum CodingKeys: String, CodingKey {
        case type
        case turnId = "turn_id"
        case speechId = "speech_id"
        case callId = "call_id"
        case tool
        case text
        case interrupted
        case code
    }

    public init(
        type: String = "",
        turnId: String = "",
        speechId: String = "",
        callId: String = "",
        tool: String = "",
        text: String = "",
        interrupted: Bool = false,
        code: String = ""
    ) {
        self.type = type
        self.turnId = turnId
        self.speechId = speechId
        self.callId = callId
        self.tool = tool
        self.text = text
        self.interrupted = interrupted
        self.code = code
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = (try? c.decode(String.self, forKey: .type)) ?? ""
        self.turnId = (try? c.decode(String.self, forKey: .turnId)) ?? ""
        self.speechId = (try? c.decode(String.self, forKey: .speechId)) ?? ""
        self.callId = (try? c.decode(String.self, forKey: .callId)) ?? ""
        self.tool = (try? c.decode(String.self, forKey: .tool)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.interrupted = (try? c.decode(Bool.self, forKey: .interrupted)) ?? false
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
    }
}

/// Wire format sent back to Voice Runtime over LiveKit topic `linger.voice.live`.
public struct VoiceLiveClientEventDTO: Codable, Sendable, Equatable {
    public let type: String
    public let callId: String?
    public let text: String?

    enum CodingKeys: String, CodingKey {
        case type
        case callId = "call_id"
        case text
    }

    public init(type: String, callId: String? = nil, text: String? = nil) {
        self.type = type
        self.callId = callId
        self.text = text
    }
}

// MARK: - Briefing DTOs (aligned with mobile/corebridge/companion_surfaces_actions.go)

public struct BriefingContextCountsDTO: Codable, Sendable, Equatable {
    public let awayRecap: Int
    public let calendarEvents: Int
    public let meetingFollowUps: Int
    public let pocketNotes: Int
    public let highlights: Int

    enum CodingKeys: String, CodingKey {
        case awayRecap = "away_recap"
        case calendarEvents = "calendar_events"
        case meetingFollowUps = "meeting_follow_ups"
        case pocketNotes = "pocket_notes"
        case highlights
    }

    public init(
        awayRecap: Int = 0,
        calendarEvents: Int = 0,
        meetingFollowUps: Int = 0,
        pocketNotes: Int = 0,
        highlights: Int = 0
    ) {
        self.awayRecap = awayRecap
        self.calendarEvents = calendarEvents
        self.meetingFollowUps = meetingFollowUps
        self.pocketNotes = pocketNotes
        self.highlights = highlights
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.awayRecap = (try? c.decode(Int.self, forKey: .awayRecap)) ?? 0
        self.calendarEvents = (try? c.decode(Int.self, forKey: .calendarEvents)) ?? 0
        self.meetingFollowUps = (try? c.decode(Int.self, forKey: .meetingFollowUps)) ?? 0
        self.pocketNotes = (try? c.decode(Int.self, forKey: .pocketNotes)) ?? 0
        self.highlights = (try? c.decode(Int.self, forKey: .highlights)) ?? 0
    }
}

public struct BriefingAwayRecapItemDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(roomName)::\(summary.prefix(24))" }
    public let roomName: String
    public let summary: String
    public let unreadCount: Int
    public let highlightedBy: String

    enum CodingKeys: String, CodingKey {
        case roomName = "room_name"
        case summary
        case unreadCount = "unread_count"
        case highlightedBy = "highlighted_by"
    }

    public init(
        roomName: String = "",
        summary: String = "",
        unreadCount: Int = 0,
        highlightedBy: String = ""
    ) {
        self.roomName = roomName
        self.summary = summary
        self.unreadCount = unreadCount
        self.highlightedBy = highlightedBy
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.unreadCount = (try? c.decode(Int.self, forKey: .unreadCount)) ?? 0
        self.highlightedBy = (try? c.decode(String.self, forKey: .highlightedBy)) ?? ""
    }
}

public struct BriefingCalendarEventDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(startTime)::\(title)" }
    public let title: String
    public let startTime: String
    public let endTime: String
    public let location: String
    public let attendees: [String]
    public let notes: String

    enum CodingKeys: String, CodingKey {
        case title
        case startTime = "start_time"
        case endTime = "end_time"
        case location
        case attendees
        case notes
    }

    public init(
        title: String = "",
        startTime: String = "",
        endTime: String = "",
        location: String = "",
        attendees: [String] = [],
        notes: String = ""
    ) {
        self.title = title
        self.startTime = startTime
        self.endTime = endTime
        self.location = location
        self.attendees = attendees
        self.notes = notes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.startTime = (try? c.decode(String.self, forKey: .startTime)) ?? ""
        self.endTime = (try? c.decode(String.self, forKey: .endTime)) ?? ""
        self.location = (try? c.decode(String.self, forKey: .location)) ?? ""
        self.attendees = (try? c.decode([String].self, forKey: .attendees)) ?? []
        self.notes = (try? c.decode(String.self, forKey: .notes)) ?? ""
    }
}

public struct BriefingMeetingFollowUpDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(meetingTitle)::\(action.prefix(24))" }
    public let meetingTitle: String
    public let action: String
    public let owner: String
    public let dueAt: String
    public let status: String

    enum CodingKeys: String, CodingKey {
        case meetingTitle = "meeting_title"
        case action
        case owner
        case dueAt = "due_at"
        case status
    }

    public init(
        meetingTitle: String = "",
        action: String = "",
        owner: String = "",
        dueAt: String = "",
        status: String = ""
    ) {
        self.meetingTitle = meetingTitle
        self.action = action
        self.owner = owner
        self.dueAt = dueAt
        self.status = status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.meetingTitle = (try? c.decode(String.self, forKey: .meetingTitle)) ?? ""
        self.action = (try? c.decode(String.self, forKey: .action)) ?? ""
        self.owner = (try? c.decode(String.self, forKey: .owner)) ?? ""
        self.dueAt = (try? c.decode(String.self, forKey: .dueAt)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
    }
}

public struct BriefingPocketNoteDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let content: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case content
        case createdAt = "created_at"
    }

    public init(id: String = "", title: String = "", content: String = "", createdAt: String = "") {
        self.id = id
        self.title = title
        self.content = content
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct BriefingHighlightDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(source)::\(summary.prefix(24))" }
    public let source: String
    public let summary: String
    public let importance: String

    public init(source: String = "", summary: String = "", importance: String = "") {
        self.source = source
        self.summary = summary
        self.importance = importance
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.importance = (try? c.decode(String.self, forKey: .importance)) ?? ""
    }
}

public struct BriefingContextDTO: Codable, Sendable, Equatable {
    public let dateLabel: String
    public let listenerName: String
    public let awayRecap: [BriefingAwayRecapItemDTO]
    public let calendarEvents: [BriefingCalendarEventDTO]
    public let meetingFollowUps: [BriefingMeetingFollowUpDTO]
    public let pocketNotes: [BriefingPocketNoteDTO]
    public let highlights: [BriefingHighlightDTO]
    public let counts: BriefingContextCountsDTO

    enum CodingKeys: String, CodingKey {
        case dateLabel = "date_label"
        case listenerName = "listener_name"
        case awayRecap = "away_recap"
        case calendarEvents = "calendar_events"
        case meetingFollowUps = "meeting_follow_ups"
        case pocketNotes = "pocket_notes"
        case highlights
        case counts
    }

    public init(
        dateLabel: String = "",
        listenerName: String = "",
        awayRecap: [BriefingAwayRecapItemDTO] = [],
        calendarEvents: [BriefingCalendarEventDTO] = [],
        meetingFollowUps: [BriefingMeetingFollowUpDTO] = [],
        pocketNotes: [BriefingPocketNoteDTO] = [],
        highlights: [BriefingHighlightDTO] = [],
        counts: BriefingContextCountsDTO = BriefingContextCountsDTO()
    ) {
        self.dateLabel = dateLabel
        self.listenerName = listenerName
        self.awayRecap = awayRecap
        self.calendarEvents = calendarEvents
        self.meetingFollowUps = meetingFollowUps
        self.pocketNotes = pocketNotes
        self.highlights = highlights
        self.counts = counts
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.dateLabel = (try? c.decode(String.self, forKey: .dateLabel)) ?? ""
        self.listenerName = (try? c.decode(String.self, forKey: .listenerName)) ?? ""
        self.awayRecap = (try? c.decode([BriefingAwayRecapItemDTO].self, forKey: .awayRecap)) ?? []
        self.calendarEvents = (try? c.decode([BriefingCalendarEventDTO].self, forKey: .calendarEvents)) ?? []
        self.meetingFollowUps = (try? c.decode([BriefingMeetingFollowUpDTO].self, forKey: .meetingFollowUps)) ?? []
        self.pocketNotes = (try? c.decode([BriefingPocketNoteDTO].self, forKey: .pocketNotes)) ?? []
        self.highlights = (try? c.decode([BriefingHighlightDTO].self, forKey: .highlights)) ?? []
        self.counts = (try? c.decode(BriefingContextCountsDTO.self, forKey: .counts)) ?? BriefingContextCountsDTO()
    }
}

public struct BriefingChapterDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { chapterId.isEmpty ? "ch_\(index)" : chapterId }
    public let chapterId: String
    public let index: Int
    public let title: String
    public let speaker: String
    public let speakerRole: String
    public let text: String
    public let startMs: Int64
    public let endMs: Int64
    public let durationMs: Int64
    public let contentType: String
    public let sampleRateHz: Int

    enum CodingKeys: String, CodingKey {
        case chapterId = "chapter_id"
        case index
        case title
        case speaker
        case speakerRole = "speaker_role"
        case text
        case startMs = "start_ms"
        case endMs = "end_ms"
        case durationMs = "duration_ms"
        case contentType = "content_type"
        case sampleRateHz = "sample_rate_hz"
    }

    public init(
        chapterId: String = "",
        index: Int = 0,
        title: String = "",
        speaker: String = "",
        speakerRole: String = "podcast_host",
        text: String = "",
        startMs: Int64 = 0,
        endMs: Int64 = 0,
        durationMs: Int64 = 0,
        contentType: String = "",
        sampleRateHz: Int = 0
    ) {
        self.chapterId = chapterId
        self.index = index
        self.title = title
        self.speaker = speaker
        self.speakerRole = speakerRole
        self.text = text
        self.startMs = startMs
        self.endMs = endMs
        self.durationMs = durationMs
        self.contentType = contentType
        self.sampleRateHz = sampleRateHz
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.chapterId = (try? c.decode(String.self, forKey: .chapterId)) ?? ""
        self.index = (try? c.decode(Int.self, forKey: .index)) ?? 0
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.speaker = (try? c.decode(String.self, forKey: .speaker)) ?? ""
        self.speakerRole = (try? c.decode(String.self, forKey: .speakerRole)) ?? "podcast_host"
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.startMs = (try? c.decode(Int64.self, forKey: .startMs)) ?? 0
        self.endMs = (try? c.decode(Int64.self, forKey: .endMs)) ?? 0
        self.durationMs = (try? c.decode(Int64.self, forKey: .durationMs)) ?? 0
        self.contentType = (try? c.decode(String.self, forKey: .contentType)) ?? ""
        self.sampleRateHz = (try? c.decode(Int.self, forKey: .sampleRateHz)) ?? 0
    }
}

public struct BriefingManifestDTO: Codable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let style: String
    public let generatedBy: String
    public let createdAt: String
    public let totalDurationMs: Int64
    public let targetDurationSec: Int
    public let audioFormat: String
    public let chapters: [BriefingChapterDTO]

    public var hasSynthesizedAudio: Bool {
        let trimmed = audioFormat.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.caseInsensitiveCompare("script_only") != .orderedSame
    }

    enum CodingKeys: String, CodingKey {
        case id
        case title
        case style
        case generatedBy = "generated_by"
        case createdAt = "created_at"
        case totalDurationMs = "total_duration_ms"
        case targetDurationSec = "target_duration_sec"
        case audioFormat = "audio_format"
        case chapters
    }

    public init(
        id: String = "",
        title: String = "",
        style: String = "duo",
        generatedBy: String = "",
        createdAt: String = "",
        totalDurationMs: Int64 = 0,
        targetDurationSec: Int = 0,
        audioFormat: String = "script_only",
        chapters: [BriefingChapterDTO] = []
    ) {
        self.id = id
        self.title = title
        self.style = style
        self.generatedBy = generatedBy
        self.createdAt = createdAt
        self.totalDurationMs = totalDurationMs
        self.targetDurationSec = targetDurationSec
        self.audioFormat = audioFormat
        self.chapters = chapters
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.style = (try? c.decode(String.self, forKey: .style)) ?? "duo"
        self.generatedBy = (try? c.decode(String.self, forKey: .generatedBy)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.totalDurationMs = (try? c.decode(Int64.self, forKey: .totalDurationMs)) ?? 0
        self.targetDurationSec = (try? c.decode(Int.self, forKey: .targetDurationSec)) ?? 0
        self.audioFormat = (try? c.decode(String.self, forKey: .audioFormat)) ?? "script_only"
        self.chapters = (try? c.decode([BriefingChapterDTO].self, forKey: .chapters)) ?? []
    }
}

public struct BriefingBargeInHandoffDTO: Codable, Sendable, Equatable {
    public let handoffId: String
    public let briefingId: String
    public let interruptedAtMs: Int64
    public let resumePositionMs: Int64
    public let chapterId: String
    public let chapterIndex: Int
    public let chapterTitle: String
    public let chapterSpeaker: String
    public let chapterExcerpt: String
    public let userUtterance: String
    public let createdAtMs: Int64

    enum CodingKeys: String, CodingKey {
        case handoffId = "handoff_id"
        case briefingId = "briefing_id"
        case interruptedAtMs = "interrupted_at_ms"
        case resumePositionMs = "resume_position_ms"
        case chapterId = "chapter_id"
        case chapterIndex = "chapter_index"
        case chapterTitle = "chapter_title"
        case chapterSpeaker = "chapter_speaker"
        case chapterExcerpt = "chapter_excerpt"
        case userUtterance = "user_utterance"
        case createdAtMs = "created_at_ms"
    }

    public init(
        handoffId: String = "",
        briefingId: String = "",
        interruptedAtMs: Int64 = 0,
        resumePositionMs: Int64 = 0,
        chapterId: String = "",
        chapterIndex: Int = 0,
        chapterTitle: String = "",
        chapterSpeaker: String = "",
        chapterExcerpt: String = "",
        userUtterance: String = "",
        createdAtMs: Int64 = 0
    ) {
        self.handoffId = handoffId
        self.briefingId = briefingId
        self.interruptedAtMs = interruptedAtMs
        self.resumePositionMs = resumePositionMs
        self.chapterId = chapterId
        self.chapterIndex = chapterIndex
        self.chapterTitle = chapterTitle
        self.chapterSpeaker = chapterSpeaker
        self.chapterExcerpt = chapterExcerpt
        self.userUtterance = userUtterance
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.handoffId = (try? c.decode(String.self, forKey: .handoffId)) ?? ""
        self.briefingId = (try? c.decode(String.self, forKey: .briefingId)) ?? ""
        self.interruptedAtMs = (try? c.decode(Int64.self, forKey: .interruptedAtMs)) ?? 0
        self.resumePositionMs = (try? c.decode(Int64.self, forKey: .resumePositionMs)) ?? 0
        self.chapterId = (try? c.decode(String.self, forKey: .chapterId)) ?? ""
        self.chapterIndex = (try? c.decode(Int.self, forKey: .chapterIndex)) ?? 0
        self.chapterTitle = (try? c.decode(String.self, forKey: .chapterTitle)) ?? ""
        self.chapterSpeaker = (try? c.decode(String.self, forKey: .chapterSpeaker)) ?? ""
        self.chapterExcerpt = (try? c.decode(String.self, forKey: .chapterExcerpt)) ?? ""
        self.userUtterance = (try? c.decode(String.self, forKey: .userUtterance)) ?? ""
        self.createdAtMs = (try? c.decode(Int64.self, forKey: .createdAtMs)) ?? 0
    }
}

public struct BriefingPlaybackDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let positionMs: Int64
    public let chapterIndex: Int
    public let playbackRate: Double
    public let reason: String
    public let startedAtMs: Int64
    public let handoff: BriefingBargeInHandoffDTO?

    enum CodingKeys: String, CodingKey {
        case kind
        case positionMs = "position_ms"
        case chapterIndex = "chapter_index"
        case playbackRate = "playback_rate"
        case reason
        case startedAtMs = "started_at_ms"
        case handoff
    }

    public init(
        kind: String = "idle",
        positionMs: Int64 = 0,
        chapterIndex: Int = 0,
        playbackRate: Double = 1.0,
        reason: String = "",
        startedAtMs: Int64 = 0,
        handoff: BriefingBargeInHandoffDTO? = nil
    ) {
        self.kind = kind
        self.positionMs = positionMs
        self.chapterIndex = chapterIndex
        self.playbackRate = playbackRate
        self.reason = reason
        self.startedAtMs = startedAtMs
        self.handoff = handoff
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "idle"
        self.positionMs = (try? c.decode(Int64.self, forKey: .positionMs)) ?? 0
        self.chapterIndex = (try? c.decode(Int.self, forKey: .chapterIndex)) ?? 0
        self.playbackRate = (try? c.decode(Double.self, forKey: .playbackRate)) ?? 1.0
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
        self.startedAtMs = (try? c.decode(Int64.self, forKey: .startedAtMs)) ?? 0
        self.handoff = try? c.decodeIfPresent(BriefingBargeInHandoffDTO.self, forKey: .handoff)
    }
}

public struct BriefingSessionDTO: Codable, Sendable, Equatable {
    public let manifest: BriefingManifestDTO
    public var playback: BriefingPlaybackDTO

    public init(
        manifest: BriefingManifestDTO = BriefingManifestDTO(),
        playback: BriefingPlaybackDTO = BriefingPlaybackDTO()
    ) {
        self.manifest = manifest
        self.playback = playback
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.manifest = (try? c.decode(BriefingManifestDTO.self, forKey: .manifest)) ?? BriefingManifestDTO()
        self.playback = (try? c.decode(BriefingPlaybackDTO.self, forKey: .playback)) ?? BriefingPlaybackDTO()
    }
}

public struct BriefingLatestResponseDTO: Codable, Sendable, Equatable {
    public let context: BriefingContextDTO?
    public let session: BriefingSessionDTO?
    public let hostOffline: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case context
        case session
        case hostOffline = "host_offline"
        case demo
    }

    public init(
        context: BriefingContextDTO? = nil,
        session: BriefingSessionDTO? = nil,
        hostOffline: Bool = false,
        demo: Bool = false
    ) {
        self.context = context
        self.session = session
        self.hostOffline = hostOffline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.context = try? c.decodeIfPresent(BriefingContextDTO.self, forKey: .context)
        self.session = try? c.decodeIfPresent(BriefingSessionDTO.self, forKey: .session)
        self.hostOffline = (try? c.decode(Bool.self, forKey: .hostOffline)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct BriefingGenerateResponseDTO: Codable, Sendable, Equatable {
    public let context: BriefingContextDTO?
    public let session: BriefingSessionDTO
    public let demo: Bool

    public init(
        context: BriefingContextDTO? = nil,
        session: BriefingSessionDTO = BriefingSessionDTO(),
        demo: Bool = false
    ) {
        self.context = context
        self.session = session
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.context = try? c.decodeIfPresent(BriefingContextDTO.self, forKey: .context)
        self.session = (try? c.decode(BriefingSessionDTO.self, forKey: .session)) ?? BriefingSessionDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct BriefingChapterAudioDTO: Codable, Sendable, Equatable {
    public let briefingId: String
    public let chapterIndex: Int
    public let path: String
    public let mime: String
    public let bytes: Int64
    public let cached: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case briefingId = "briefing_id"
        case chapterIndex = "chapter_index"
        case path
        case mime
        case bytes
        case cached
        case demo
    }

    public init(
        briefingId: String = "",
        chapterIndex: Int = 0,
        path: String = "",
        mime: String = "audio/wav",
        bytes: Int64 = 0,
        cached: Bool = false,
        demo: Bool = false
    ) {
        self.briefingId = briefingId
        self.chapterIndex = chapterIndex
        self.path = path
        self.mime = mime
        self.bytes = bytes
        self.cached = cached
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.briefingId = (try? c.decode(String.self, forKey: .briefingId)) ?? ""
        self.chapterIndex = (try? c.decode(Int.self, forKey: .chapterIndex)) ?? 0
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.mime = (try? c.decode(String.self, forKey: .mime)) ?? "audio/wav"
        self.bytes = (try? c.decode(Int64.self, forKey: .bytes)) ?? 0
        self.cached = (try? c.decode(Bool.self, forKey: .cached)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct BriefingControlResponseDTO: Codable, Sendable, Equatable {
    public let playback: BriefingPlaybackDTO
    public let handoff: BriefingBargeInHandoffDTO?
    public let demo: Bool

    public init(
        playback: BriefingPlaybackDTO = BriefingPlaybackDTO(),
        handoff: BriefingBargeInHandoffDTO? = nil,
        demo: Bool = false
    ) {
        self.playback = playback
        self.handoff = handoff
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.playback = (try? c.decode(BriefingPlaybackDTO.self, forKey: .playback)) ?? BriefingPlaybackDTO()
        self.handoff = try? c.decodeIfPresent(BriefingBargeInHandoffDTO.self, forKey: .handoff)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct BriefingBargeInResponseDTO: Codable, Sendable, Equatable {
    public let roomId: String
    public let messageId: String
    public let runId: String
    public let acknowledgementText: String
    public let utterance: String
    public let chapterTitle: String
    public let audioPath: String
    public let contentType: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case messageId = "message_id"
        case runId = "run_id"
        case acknowledgementText = "acknowledgement_text"
        case utterance
        case chapterTitle = "chapter_title"
        case audioPath = "audio_path"
        case contentType = "content_type"
        case demo
    }

    public init(
        roomId: String = "",
        messageId: String = "",
        runId: String = "",
        acknowledgementText: String = "",
        utterance: String = "",
        chapterTitle: String = "",
        audioPath: String = "",
        contentType: String = "",
        demo: Bool = false
    ) {
        self.roomId = roomId
        self.messageId = messageId
        self.runId = runId
        self.acknowledgementText = acknowledgementText
        self.utterance = utterance
        self.chapterTitle = chapterTitle
        self.audioPath = audioPath
        self.contentType = contentType
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.messageId = (try? c.decode(String.self, forKey: .messageId)) ?? ""
        self.runId = (try? c.decode(String.self, forKey: .runId)) ?? ""
        self.acknowledgementText = (try? c.decode(String.self, forKey: .acknowledgementText)) ?? ""
        self.utterance = (try? c.decode(String.self, forKey: .utterance)) ?? ""
        self.chapterTitle = (try? c.decode(String.self, forKey: .chapterTitle)) ?? ""
        self.audioPath = (try? c.decode(String.self, forKey: .audioPath)) ?? ""
        self.contentType = (try? c.decode(String.self, forKey: .contentType)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - QuickTalk DTOs

public struct QuickTalkTranscribeResponseDTO: Codable, Sendable, Equatable {
    public let transcript: String
    public let durationMs: Int64
    public let language: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case transcript
        case durationMs = "duration_ms"
        case language
        case demo
    }

    public init(transcript: String = "", durationMs: Int64 = 0, language: String = "", demo: Bool = false) {
        self.transcript = transcript
        self.durationMs = durationMs
        self.language = language
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.transcript = (try? c.decode(String.self, forKey: .transcript)) ?? ""
        self.durationMs = (try? c.decode(Int64.self, forKey: .durationMs)) ?? 0
        self.language = (try? c.decode(String.self, forKey: .language)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct QuickTalkSubmitResponseDTO: Codable, Sendable, Equatable {
    public let status: String
    public let roomId: String
    public let messageId: String
    public let runId: String
    public let replyText: String
    public let friendlyStatusMessage: String
    public let audioPath: String
    public let contentType: String
    public let offlineQueued: Bool
    public let pendingCount: Int
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case status
        case roomId = "room_id"
        case messageId = "message_id"
        case runId = "run_id"
        case replyText = "reply_text"
        case friendlyStatusMessage = "friendly_status_message"
        case audioPath = "audio_path"
        case contentType = "content_type"
        case offlineQueued = "offline_queued"
        case pendingCount = "pending_count"
        case demo
    }

    public init(
        status: String = "",
        roomId: String = "",
        messageId: String = "",
        runId: String = "",
        replyText: String = "",
        friendlyStatusMessage: String = "",
        audioPath: String = "",
        contentType: String = "",
        offlineQueued: Bool = false,
        pendingCount: Int = 0,
        demo: Bool = false
    ) {
        self.status = status
        self.roomId = roomId
        self.messageId = messageId
        self.runId = runId
        self.replyText = replyText
        self.friendlyStatusMessage = friendlyStatusMessage
        self.audioPath = audioPath
        self.contentType = contentType
        self.offlineQueued = offlineQueued
        self.pendingCount = pendingCount
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.messageId = (try? c.decode(String.self, forKey: .messageId)) ?? ""
        self.runId = (try? c.decode(String.self, forKey: .runId)) ?? ""
        self.replyText = (try? c.decode(String.self, forKey: .replyText)) ?? ""
        self.friendlyStatusMessage = (try? c.decode(String.self, forKey: .friendlyStatusMessage)) ?? ""
        self.audioPath = (try? c.decode(String.self, forKey: .audioPath)) ?? ""
        self.contentType = (try? c.decode(String.self, forKey: .contentType)) ?? ""
        self.offlineQueued = (try? c.decode(Bool.self, forKey: .offlineQueued)) ?? false
        self.pendingCount = (try? c.decode(Int.self, forKey: .pendingCount)) ?? 0
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct QuickTalkPendingItemDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { idempotencyKey.isEmpty ? "\(queuedAt)::\(utterance.prefix(20))" : idempotencyKey }
    public let idempotencyKey: String
    public let utterance: String
    public let source: String
    public let queuedAt: String

    enum CodingKeys: String, CodingKey {
        case idempotencyKey = "idempotency_key"
        case utterance
        case source
        case queuedAt = "queued_at"
    }

    public init(idempotencyKey: String = "", utterance: String = "", source: String = "mobile", queuedAt: String = "") {
        self.idempotencyKey = idempotencyKey
        self.utterance = utterance
        self.source = source
        self.queuedAt = queuedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.idempotencyKey = (try? c.decode(String.self, forKey: .idempotencyKey)) ?? ""
        self.utterance = (try? c.decode(String.self, forKey: .utterance)) ?? ""
        self.source = (try? c.decode(String.self, forKey: .source)) ?? "mobile"
        self.queuedAt = (try? c.decode(String.self, forKey: .queuedAt)) ?? ""
    }
}

public struct QuickTalkPendingResponseDTO: Codable, Sendable, Equatable {
    public let items: [QuickTalkPendingItemDTO]
    public let count: Int
    public let canFlush: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case items
        case count
        case canFlush = "can_flush"
        case demo
    }

    public init(items: [QuickTalkPendingItemDTO] = [], count: Int = 0, canFlush: Bool = false, demo: Bool = false) {
        self.items = items
        self.count = count
        self.canFlush = canFlush
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.items = (try? c.decode([QuickTalkPendingItemDTO].self, forKey: .items)) ?? []
        self.count = (try? c.decode(Int.self, forKey: .count)) ?? self.items.count
        self.canFlush = (try? c.decode(Bool.self, forKey: .canFlush)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct QuickTalkFlushResponseDTO: Codable, Sendable, Equatable {
    public let flushed: Int
    public let remaining: Int
    public let items: [QuickTalkPendingItemDTO]
    public let demo: Bool

    public init(flushed: Int = 0, remaining: Int = 0, items: [QuickTalkPendingItemDTO] = [], demo: Bool = false) {
        self.flushed = flushed
        self.remaining = remaining
        self.items = items
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.flushed = (try? c.decode(Int.self, forKey: .flushed)) ?? 0
        self.remaining = (try? c.decode(Int.self, forKey: .remaining)) ?? 0
        self.items = (try? c.decode([QuickTalkPendingItemDTO].self, forKey: .items)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Pinned Widget Cards & Commute DTOs (PR #543 parity)

public enum PinnedWidgetSizePreset: String, CaseIterable, Codable, Sendable, Identifiable {
    case compact
    case medium
    case wide

    public var id: String { rawValue }
    public var wire: String { rawValue }

    public static func fromWire(_ raw: String?) -> PinnedWidgetSizePreset {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "compact": return .compact
        case "wide": return .wide
        default: return .medium
        }
    }
}

public enum PinnedWidgetMetricTone: String, CaseIterable, Codable, Sendable, Identifiable {
    case neutral
    case positive
    case warning
    case danger

    public var id: String { rawValue }
    public var wire: String { rawValue }

    public static func fromWire(_ raw: String?) -> PinnedWidgetMetricTone {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "positive": return .positive
        case "warning": return .warning
        case "danger": return .danger
        default: return .neutral
        }
    }
}

public enum PinnedCardsFilter: String, CaseIterable, Sendable, Identifiable {
    case all
    case desktop

    public var id: String { rawValue }
}

public struct PinnedWidgetMetricDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(label)::\(value)::\(tone)" }
    public let label: String
    public let value: String
    public let tone: String

    public var resolvedTone: PinnedWidgetMetricTone {
        PinnedWidgetMetricTone.fromWire(tone)
    }

    public init(label: String = "", value: String = "", tone: String = "neutral") {
        self.label = label
        self.value = value
        self.tone = tone
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.label = (try? c.decode(String.self, forKey: .label)) ?? ""
        self.value = (try? c.decode(String.self, forKey: .value)) ?? ""
        self.tone = (try? c.decode(String.self, forKey: .tone)) ?? "neutral"
    }
}

public struct CommuteSettingsDTO: Codable, Sendable, Equatable {
    public var days: Int
    public var seconds: Int
    public var roomIds: [String]

    enum CodingKeys: String, CodingKey {
        case days
        case seconds
        case roomIds = "room_ids"
    }

    public init(days: Int = 7, seconds: Int = 180, roomIds: [String] = []) {
        self.days = days
        self.seconds = seconds
        self.roomIds = roomIds
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.days = (try? c.decode(Int.self, forKey: .days)) ?? 7
        self.seconds = (try? c.decode(Int.self, forKey: .seconds)) ?? 180
        self.roomIds = (try? c.decode([String].self, forKey: .roomIds)) ?? []
    }
}

public struct CommuteOutlineDTO: Codable, Sendable, Equatable {
    public let outline: [String]
    public let outlineId: String
    public let audioBase64: String?

    enum CodingKeys: String, CodingKey {
        case outline
        case outlineId = "outline_id"
        case audioBase64 = "audio_base64"
    }

    public init(outline: [String] = [], outlineId: String = "", audioBase64: String? = nil) {
        self.outline = outline
        self.outlineId = outlineId
        self.audioBase64 = audioBase64
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.outline = (try? c.decode([String].self, forKey: .outline)) ?? []
        self.outlineId = (try? c.decode(String.self, forKey: .outlineId)) ?? ""
        self.audioBase64 = try? c.decodeIfPresent(String.self, forKey: .audioBase64)
    }
}

public struct PinnedWidgetSummaryDTO: Codable, Sendable, Equatable {
    public let briefing: CommuteSettingsDTO?
    public let headline: String
    public let metrics: [PinnedWidgetMetricDTO]
    public let updatedLabel: String

    enum CodingKeys: String, CodingKey {
        case briefing
        case headline
        case metrics
        case updatedLabel = "updated_label"
    }

    public init(
        briefing: CommuteSettingsDTO? = nil,
        headline: String = "",
        metrics: [PinnedWidgetMetricDTO] = [],
        updatedLabel: String = ""
    ) {
        self.briefing = briefing
        self.headline = headline
        self.metrics = metrics
        self.updatedLabel = updatedLabel
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.briefing = try? c.decodeIfPresent(CommuteSettingsDTO.self, forKey: .briefing)
        self.headline = (try? c.decode(String.self, forKey: .headline)) ?? ""
        self.metrics = (try? c.decode([PinnedWidgetMetricDTO].self, forKey: .metrics)) ?? []
        self.updatedLabel = (try? c.decode(String.self, forKey: .updatedLabel)) ?? ""
    }
}

public struct PinnedWidgetDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let ownerActorId: String
    public let sourceRoomId: String
    public let sourceMessageId: String
    public let title: String
    public let plainFallback: String
    public let summary: PinnedWidgetSummaryDTO
    public let sizePreset: String
    public let desktopPinned: Bool
    public let createdAt: String
    public let updatedAt: String

    public var resolvedSizePreset: PinnedWidgetSizePreset {
        PinnedWidgetSizePreset.fromWire(sizePreset)
    }

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case ownerActorId = "owner_actor_id"
        case sourceRoomId = "source_room_id"
        case sourceMessageId = "source_message_id"
        case title
        case plainFallback = "plain_fallback"
        case summary = "summary_json"
        case sizePreset = "size_preset"
        case desktopPinned = "desktop_pinned"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        ownerActorId: String = "",
        sourceRoomId: String = "",
        sourceMessageId: String = "",
        title: String = "",
        plainFallback: String = "",
        summary: PinnedWidgetSummaryDTO = PinnedWidgetSummaryDTO(),
        sizePreset: String = "medium",
        desktopPinned: Bool = false,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.ownerActorId = ownerActorId
        self.sourceRoomId = sourceRoomId
        self.sourceMessageId = sourceMessageId
        self.title = title
        self.plainFallback = plainFallback
        self.summary = summary
        self.sizePreset = sizePreset
        self.desktopPinned = desktopPinned
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.ownerActorId = (try? c.decode(String.self, forKey: .ownerActorId)) ?? ""
        self.sourceRoomId = (try? c.decode(String.self, forKey: .sourceRoomId)) ?? ""
        self.sourceMessageId = (try? c.decode(String.self, forKey: .sourceMessageId)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.plainFallback = (try? c.decode(String.self, forKey: .plainFallback)) ?? ""
        self.summary = (try? c.decode(PinnedWidgetSummaryDTO.self, forKey: .summary)) ?? PinnedWidgetSummaryDTO()
        self.sizePreset = (try? c.decode(String.self, forKey: .sizePreset)) ?? "medium"
        self.desktopPinned = (try? c.decode(Bool.self, forKey: .desktopPinned)) ?? false
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct PinnedWidgetListResponseDTO: Codable, Sendable, Equatable {
    public let items: [PinnedWidgetDTO]
    public let maxWidgets: Int
    public let maxDesktopPinned: Int
    public let desktopPinnedCount: Int
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case items
        case maxWidgets = "max_widgets"
        case maxDesktopPinned = "max_desktop_pinned"
        case desktopPinnedCount = "desktop_pinned_count"
        case demo
    }

    public init(
        items: [PinnedWidgetDTO] = [],
        maxWidgets: Int = 20,
        maxDesktopPinned: Int = 3,
        desktopPinnedCount: Int = 0,
        demo: Bool = false
    ) {
        self.items = items
        self.maxWidgets = maxWidgets
        self.maxDesktopPinned = maxDesktopPinned
        self.desktopPinnedCount = desktopPinnedCount
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.items = (try? c.decode([PinnedWidgetDTO].self, forKey: .items)) ?? []
        self.maxWidgets = (try? c.decode(Int.self, forKey: .maxWidgets)) ?? 20
        self.maxDesktopPinned = (try? c.decode(Int.self, forKey: .maxDesktopPinned)) ?? 3
        self.desktopPinnedCount = (try? c.decode(Int.self, forKey: .desktopPinnedCount)) ?? self.items.filter(\.desktopPinned).count
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PinnedWidgetMutationResponseDTO: Codable, Sendable, Equatable {
    public let widget: PinnedWidgetDTO
    public let list: PinnedWidgetListResponseDTO
    public let demo: Bool

    public init(
        widget: PinnedWidgetDTO = PinnedWidgetDTO(),
        list: PinnedWidgetListResponseDTO = PinnedWidgetListResponseDTO(),
        demo: Bool = false
    ) {
        self.widget = widget
        self.list = list
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.widget = (try? c.decode(PinnedWidgetDTO.self, forKey: .widget)) ?? PinnedWidgetDTO()
        self.list = (try? c.decode(PinnedWidgetListResponseDTO.self, forKey: .list)) ?? PinnedWidgetListResponseDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PinnedWidgetDeleteResponseDTO: Codable, Sendable, Equatable {
    public let deletedId: String
    public let list: PinnedWidgetListResponseDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case deletedId = "deleted_id"
        case list
        case demo
    }

    public init(
        deletedId: String = "",
        list: PinnedWidgetListResponseDTO = PinnedWidgetListResponseDTO(),
        demo: Bool = false
    ) {
        self.deletedId = deletedId
        self.list = list
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.deletedId = (try? c.decode(String.self, forKey: .deletedId)) ?? ""
        self.list = (try? c.decode(PinnedWidgetListResponseDTO.self, forKey: .list)) ?? PinnedWidgetListResponseDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - World Radio DTOs (aligned with world_radio_catalog.gz & mobile/corebridge/world_radio_actions.go)

public struct WorldRadioStationDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { stationUuid.isEmpty ? url : stationUuid }
    public let stationUuid: String
    public let name: String
    public let city: String
    public let country: String
    public let countryCode: String
    public let lat: Double
    public let lon: Double
    public let language: String
    public let tags: [String]
    public let url: String
    public let bitrate: Int
    public let httpsReady: Bool
    public let isCustom: Bool

    public init(
        stationUuid: String = "",
        name: String = "",
        city: String = "",
        country: String = "",
        countryCode: String = "",
        lat: Double = 0,
        lon: Double = 0,
        language: String = "",
        tags: [String] = [],
        url: String = "",
        bitrate: Int = 128,
        httpsReady: Bool = false,
        isCustom: Bool = false
    ) {
        self.stationUuid = stationUuid
        self.name = name
        self.city = city
        self.country = country
        self.countryCode = countryCode
        self.lat = lat
        self.lon = lon
        self.language = language
        self.tags = tags
        self.url = url
        self.bitrate = bitrate
        self.httpsReady = httpsReady
        self.isCustom = isCustom
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.stationUuid = (try? c.decode(String.self, forKey: .stationUuid)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.city = (try? c.decode(String.self, forKey: .city)) ?? ""
        self.country = (try? c.decode(String.self, forKey: .country)) ?? ""
        self.countryCode = (try? c.decode(String.self, forKey: .countryCode)) ?? ""
        self.lat = (try? c.decode(Double.self, forKey: .lat)) ?? 0
        self.lon = (try? c.decode(Double.self, forKey: .lon)) ?? 0
        self.language = (try? c.decode(String.self, forKey: .language)) ?? ""
        self.tags = (try? c.decode([String].self, forKey: .tags)) ?? []
        self.url = (try? c.decode(String.self, forKey: .url)) ?? ""
        self.bitrate = (try? c.decode(Int.self, forKey: .bitrate)) ?? 128
        self.httpsReady = (try? c.decode(Bool.self, forKey: .httpsReady)) ?? false
        self.isCustom = (try? c.decode(Bool.self, forKey: .isCustom)) ?? false
    }
}

public struct WorldRadioTunerFacetDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let aliases: [String]
    public let tags: [String]
    public let languages: [String]
    public let countries: [String]
    public let nightPreferred: Bool

    public init(
        id: String = "",
        aliases: [String] = [],
        tags: [String] = [],
        languages: [String] = [],
        countries: [String] = [],
        nightPreferred: Bool = false
    ) {
        self.id = id
        self.aliases = aliases
        self.tags = tags
        self.languages = languages
        self.countries = countries
        self.nightPreferred = nightPreferred
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.aliases = (try? c.decode([String].self, forKey: .aliases)) ?? []
        self.tags = (try? c.decode([String].self, forKey: .tags)) ?? []
        self.languages = (try? c.decode([String].self, forKey: .languages)) ?? []
        self.countries = (try? c.decode([String].self, forKey: .countries)) ?? []
        self.nightPreferred = (try? c.decode(Bool.self, forKey: .nightPreferred)) ?? false
    }
}

public struct WorldRadioCatalogPayloadDTO: Codable, Sendable, Equatable {
    public let version: Int
    public let attribution: String
    public let generatedAt: String
    public let httpsOnly: Bool
    public let tunerFacets: [WorldRadioTunerFacetDTO]
    public let stations: [WorldRadioStationDTO]

    public init(
        version: Int = 1,
        attribution: String = "radio-browser.info (Public Domain / CC0)",
        generatedAt: String = "",
        httpsOnly: Bool = true,
        tunerFacets: [WorldRadioTunerFacetDTO] = [],
        stations: [WorldRadioStationDTO] = []
    ) {
        self.version = version
        self.attribution = attribution
        self.generatedAt = generatedAt
        self.httpsOnly = httpsOnly
        self.tunerFacets = tunerFacets
        self.stations = stations
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.version = (try? c.decode(Int.self, forKey: .version)) ?? 1
        self.attribution = (try? c.decode(String.self, forKey: .attribution)) ?? "radio-browser.info (Public Domain / CC0)"
        self.generatedAt = (try? c.decode(String.self, forKey: .generatedAt)) ?? ""
        self.httpsOnly = (try? c.decode(Bool.self, forKey: .httpsOnly)) ?? true
        self.tunerFacets = (try? c.decode([WorldRadioTunerFacetDTO].self, forKey: .tunerFacets)) ?? []
        self.stations = (try? c.decode([WorldRadioStationDTO].self, forKey: .stations)) ?? []
    }
}

public struct WorldRadioFavoriteDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { stationUuid.isEmpty ? streamUrl : stationUuid }
    public let stationUuid: String
    public let name: String
    public let countryCode: String
    public let city: String
    public let lat: Double
    public let lon: Double
    public let streamUrl: String
    public let httpsReady: Bool

    enum CodingKeys: String, CodingKey {
        case stationUuid = "station_uuid"
        case name
        case countryCode = "country_code"
        case city
        case lat
        case lon
        case streamUrl = "stream_url"
        case httpsReady = "https_ready"
    }

    public init(
        stationUuid: String = "",
        name: String = "",
        countryCode: String = "",
        city: String = "",
        lat: Double = 0,
        lon: Double = 0,
        streamUrl: String = "",
        httpsReady: Bool = false
    ) {
        self.stationUuid = stationUuid
        self.name = name
        self.countryCode = countryCode
        self.city = city
        self.lat = lat
        self.lon = lon
        self.streamUrl = streamUrl
        self.httpsReady = httpsReady
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.stationUuid = (try? c.decode(String.self, forKey: .stationUuid)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.countryCode = (try? c.decode(String.self, forKey: .countryCode)) ?? ""
        self.city = (try? c.decode(String.self, forKey: .city)) ?? ""
        self.lat = (try? c.decode(Double.self, forKey: .lat)) ?? 0
        self.lon = (try? c.decode(Double.self, forKey: .lon)) ?? 0
        self.streamUrl = (try? c.decode(String.self, forKey: .streamUrl)) ?? ""
        self.httpsReady = (try? c.decode(Bool.self, forKey: .httpsReady)) ?? false
    }
}

public struct WorldRadioPreferencesDTO: Codable, Sendable, Equatable {
    public var favorites: [WorldRadioFavoriteDTO]
    public var exploredCountries: [String]
    public var skipKnownLanguages: [String]
    public var languageFilterMode: String
    public var whitelistLanguages: [String]
    public var globeTheme: String
    public var autoRoamMinutes: Int
    public var totalListenMinutes: Int
    public var customStations: [WorldRadioFavoriteDTO]

    enum CodingKeys: String, CodingKey {
        case favorites
        case exploredCountries = "explored_countries"
        case skipKnownLanguages = "skip_known_languages"
        case languageFilterMode = "language_filter_mode"
        case whitelistLanguages = "whitelist_languages"
        case globeTheme = "globe_theme"
        case autoRoamMinutes = "auto_roam_minutes"
        case totalListenMinutes = "total_listen_minutes"
        case customStations = "custom_stations"
    }

    public init(
        favorites: [WorldRadioFavoriteDTO] = [],
        exploredCountries: [String] = [],
        skipKnownLanguages: [String] = ["zh", "en"],
        languageFilterMode: String = "skip_known",
        whitelistLanguages: [String] = [],
        globeTheme: String = "nocturne_brass",
        autoRoamMinutes: Int = 0,
        totalListenMinutes: Int = 0,
        customStations: [WorldRadioFavoriteDTO] = []
    ) {
        self.favorites = favorites
        self.exploredCountries = exploredCountries
        self.skipKnownLanguages = skipKnownLanguages
        self.languageFilterMode = languageFilterMode
        self.whitelistLanguages = whitelistLanguages
        self.globeTheme = globeTheme
        self.autoRoamMinutes = autoRoamMinutes
        self.totalListenMinutes = totalListenMinutes
        self.customStations = customStations
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.favorites = (try? c.decode([WorldRadioFavoriteDTO].self, forKey: .favorites)) ?? []
        self.exploredCountries = (try? c.decode([String].self, forKey: .exploredCountries)) ?? []
        self.skipKnownLanguages = (try? c.decode([String].self, forKey: .skipKnownLanguages)) ?? ["zh", "en"]
        self.languageFilterMode = (try? c.decode(String.self, forKey: .languageFilterMode)) ?? "skip_known"
        self.whitelistLanguages = (try? c.decode([String].self, forKey: .whitelistLanguages)) ?? []
        self.globeTheme = (try? c.decode(String.self, forKey: .globeTheme)) ?? "nocturne_brass"
        self.autoRoamMinutes = (try? c.decode(Int.self, forKey: .autoRoamMinutes)) ?? 0
        self.totalListenMinutes = (try? c.decode(Int.self, forKey: .totalListenMinutes)) ?? 0
        self.customStations = (try? c.decode([WorldRadioFavoriteDTO].self, forKey: .customStations)) ?? []
    }

    public func isFavorited(_ station: WorldRadioStationDTO?) -> Bool {
        guard let station else { return false }
        return favorites.contains { fav in
            (!station.stationUuid.isEmpty && fav.stationUuid.caseInsensitiveCompare(station.stationUuid) == .orderedSame)
                || (!station.url.isEmpty && fav.streamUrl.caseInsensitiveCompare(station.url) == .orderedSame)
        }
    }
}

public struct WorldRadioPrefsResponseDTO: Codable, Sendable, Equatable {
    public let prefs: WorldRadioPreferencesDTO
    public let favorited: Bool?
    public let imported: Bool?
    public let removed: Bool?

    public init(
        prefs: WorldRadioPreferencesDTO = WorldRadioPreferencesDTO(),
        favorited: Bool? = nil,
        imported: Bool? = nil,
        removed: Bool? = nil
    ) {
        self.prefs = prefs
        self.favorited = favorited
        self.imported = imported
        self.removed = removed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.prefs = (try? c.decode(WorldRadioPreferencesDTO.self, forKey: .prefs)) ?? WorldRadioPreferencesDTO()
        self.favorited = try? c.decodeIfPresent(Bool.self, forKey: .favorited)
        self.imported = try? c.decodeIfPresent(Bool.self, forKey: .imported)
        self.removed = try? c.decodeIfPresent(Bool.self, forKey: .removed)
    }
}

public struct WorldRadioExportResponseDTO: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let json: String

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case json
    }

    public init(schemaVersion: Int = 2, json: String = "") {
        self.schemaVersion = schemaVersion
        self.json = json
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.schemaVersion = (try? c.decode(Int.self, forKey: .schemaVersion)) ?? 2
        self.json = (try? c.decode(String.self, forKey: .json)) ?? ""
    }
}
