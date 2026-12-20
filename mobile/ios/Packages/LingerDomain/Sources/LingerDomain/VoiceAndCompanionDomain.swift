import CryptoKit
import Foundation
import LingerCoreBridge

// MARK: - LiveKit Voice Constants & State Machine

public enum VoiceLiveConstants {
    public static let dataTopic = "linger.voice.live"
    public static let replyTrackName = "linger-live-reply"
    public static let publisherIdentityPrefix = "publisher-"
    public static let attrReadyGen = "linger.voice_ready_generation"
    public static let attrProviderReady = "linger.voice_provider_ready"
    public static let attrDictationFailure = "linger.voice_dictation_failure"
    public static let attrDictationFailCode = "linger.voice_dictation_failure_code"
    public static let attrDictationFailGen = "linger.voice_dictation_failure_generation"
    public static let companionLiveKitPathMarker = "/companion/v1/livekit-rtc"
}

public enum VoiceSessionPhase: String, Equatable, Sendable {
    case idle
    case preparing
    case permissionRequired
    case permissionDenied
    case policyBlocked
    case connecting
    case connected
    case reconnecting
    case error
}

public struct VoiceCaptionEntry: Equatable, Identifiable, Sendable {
    public let id: String
    public let role: String
    public let text: String
    public let interrupted: Bool

    public init(id: String, role: String, text: String, interrupted: Bool = false) {
        self.id = id
        self.role = role
        self.text = text
        self.interrupted = interrupted
    }
}

public struct VoiceLiveState: Equatable, Sendable {
    public static let demoCaptionCount = 3

    public var connected: Bool
    public var muted: Bool
    public var speakerOn: Bool
    public var bluetoothConnected: Bool
    public var audioRouteLabel: String
    public var captionsVisible: Bool
    public var agentSpeaking: Bool
    public var previousUserUtterance: String
    public var activeAgentCaption: String
    public var elapsedSeconds: Int
    public var isDemo: Bool
    public var demoCaptionStep: Int
    public var sessionId: String?
    public var phase: VoiceSessionPhase
    public var localSpeaking: Bool
    public var audioLevel: Float
    public var runtimeReady: Bool
    public var policyReason: String?
    public var fallbackPurpose: String?
    public var errorCode: String?
    public var errorMessage: String?
    public var captionHistory: [VoiceCaptionEntry]
    public var partialUserTranscript: String
    public var activeReplySubtitle: String
    public var agentReplyInterrupted: Bool
    public var micPermanentlyDenied: Bool
    public var interruptedBySystemCall: Bool

    public init(
        connected: Bool = false,
        muted: Bool = false,
        speakerOn: Bool = true,
        bluetoothConnected: Bool = false,
        audioRouteLabel: String = "",
        captionsVisible: Bool = true,
        agentSpeaking: Bool = false,
        previousUserUtterance: String = "",
        activeAgentCaption: String = "",
        elapsedSeconds: Int = 0,
        isDemo: Bool = false,
        demoCaptionStep: Int = 0,
        sessionId: String? = nil,
        phase: VoiceSessionPhase = .idle,
        localSpeaking: Bool = false,
        audioLevel: Float = 0,
        runtimeReady: Bool = false,
        policyReason: String? = nil,
        fallbackPurpose: String? = nil,
        errorCode: String? = nil,
        errorMessage: String? = nil,
        captionHistory: [VoiceCaptionEntry] = [],
        partialUserTranscript: String = "",
        activeReplySubtitle: String = "",
        agentReplyInterrupted: Bool = false,
        micPermanentlyDenied: Bool = false,
        interruptedBySystemCall: Bool = false
    ) {
        self.connected = connected
        self.muted = muted
        self.speakerOn = speakerOn
        self.bluetoothConnected = bluetoothConnected
        self.audioRouteLabel = audioRouteLabel
        self.captionsVisible = captionsVisible
        self.agentSpeaking = agentSpeaking
        self.previousUserUtterance = previousUserUtterance
        self.activeAgentCaption = activeAgentCaption
        self.elapsedSeconds = elapsedSeconds
        self.isDemo = isDemo
        self.demoCaptionStep = demoCaptionStep
        self.sessionId = sessionId
        self.phase = phase
        self.localSpeaking = localSpeaking
        self.audioLevel = audioLevel
        self.runtimeReady = runtimeReady
        self.policyReason = policyReason
        self.fallbackPurpose = fallbackPurpose
        self.errorCode = errorCode
        self.errorMessage = errorMessage
        self.captionHistory = captionHistory
        self.partialUserTranscript = partialUserTranscript
        self.activeReplySubtitle = activeReplySubtitle
        self.agentReplyInterrupted = agentReplyInterrupted
        self.micPermanentlyDenied = micPermanentlyDenied
        self.interruptedBySystemCall = interruptedBySystemCall
    }

    public var formattedTimer: String {
        let safe = max(0, elapsedSeconds)
        return String(format: "%02d:%02d", safe / 60, safe % 60)
    }

    public var isActiveSession: Bool {
        connected || phase == .preparing || phase == .connecting || phase == .reconnecting
    }
}

public struct VoiceToolReply: Equatable, Sendable {
    public let payload: Data
    public let endCall: Bool

    public init(payload: Data, endCall: Bool) {
        self.payload = payload
        self.endCall = endCall
    }
}

// MARK: - LiveKit Data Packet Codec (aligned with Android VoiceDataPacketCodec)

public enum VoiceDataPacketCodec {
    public static func parseRuntimeEvent(
        topic: String?,
        expectedTopic: String = VoiceLiveConstants.dataTopic,
        senderIdentity: String? = nil,
        payload: Data
    ) -> VoiceLiveRuntimeEventDTO? {
        guard !payload.isEmpty else { return nil }
        let targetTopic = expectedTopic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? VoiceLiveConstants.dataTopic
            : expectedTopic
        guard topic == targetTopic else { return nil }
        if let sender = senderIdentity, !sender.isEmpty, sender.hasPrefix(VoiceLiveConstants.publisherIdentityPrefix) {
            return nil
        }
        guard let decoded = try? CoreBridgeCodec.decoder.decode(VoiceLiveRuntimeEventDTO.self, from: payload) else {
            return nil
        }
        return decoded.type.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : decoded
    }

    public static func encodeToolResult(callId: String, tool: String) -> VoiceToolReply {
        let endCall = tool == "end_voice_mode"
        let body = endCall
            ? #"{"status":"done"}"#
            : #"{"status":"no_effect","detail":"Mobile companion does not support desktop page tools."}"#
        let event = VoiceLiveClientEventDTO(type: "tool_result", callId: callId, text: body)
        let data = (try? CoreBridgeCodec.encoder.encode(event)) ?? Data()
        return VoiceToolReply(payload: data, endCall: endCall)
    }

    public static func encodeInterruptEvent() -> Data {
        let event = VoiceLiveClientEventDTO(type: "interrupt")
        return (try? CoreBridgeCodec.encoder.encode(event)) ?? Data()
    }
}

// MARK: - Voice Session Router

public enum VoiceSessionRoute: Equatable, Sendable {
    case demoPreview
    case policyBlocked(reason: String?, fallbackPurpose: String?)
    case error(code: String)
    case realLiveKit(
        endpoint: String,
        token: String,
        dataTopic: String,
        replyTrackName: String,
        subscribeRemoteAudio: Bool
    )
}

public enum VoiceSessionRouter {
    public static func route(_ session: VoicePreparedSessionDTO) -> VoiceSessionRoute {
        if !session.allowed {
            return .policyBlocked(reason: session.policyReason, fallbackPurpose: session.fallbackPurpose)
        }
        if session.demo {
            return .demoPreview
        }
        let endpoint = (session.endpoint ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let token = (session.token ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if endpoint.isEmpty || token.isEmpty {
            return .error(code: "MISSING_CREDENTIALS")
        }
        if !isValidLiveKitEndpoint(endpoint) {
            return .error(code: "INVALID_LIVEKIT_ENDPOINT")
        }
        let subscribeRemoteAudio = session.purpose != "chat_dictation" && session.purpose != "hardware_control"
        let topic = session.dataTopic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? VoiceLiveConstants.dataTopic
            : session.dataTopic
        let replyTrack = session.replyTrackName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? VoiceLiveConstants.replyTrackName
            : session.replyTrackName
        return .realLiveKit(
            endpoint: endpoint,
            token: token,
            dataTopic: topic,
            replyTrackName: replyTrack,
            subscribeRemoteAudio: subscribeRemoteAudio
        )
    }

    public static func isValidLiveKitEndpoint(_ endpoint: String) -> Bool {
        let trimmed = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        for scalar in trimmed.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F {
                return false
            }
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "ws" || scheme == "wss",
              let host = components.host,
              !host.isEmpty,
              components.user == nil,
              components.password == nil
        else {
            return false
        }
        return true
    }
}

// MARK: - Audio Level Smoother

public enum AudioLevelSmoother {
    public static let defaultAttack: Float = 0.55
    public static let defaultRelease: Float = 0.22
    public static let defaultNoiseFloor: Float = 0.01

    public static func smooth(
        current: Float,
        target: Float,
        attack: Float = defaultAttack,
        release: Float = defaultRelease,
        noiseFloor: Float = defaultNoiseFloor
    ) -> Float {
        let safeCurrent = current.isFinite ? min(max(current, 0), 1) : 0
        let safeTarget = target.isFinite ? min(max(target, 0), 1) : 0
        let coeff = min(max(safeTarget > safeCurrent ? attack : release, 0), 1)
        let next = safeCurrent + (safeTarget - safeCurrent) * coeff
        return next < noiseFloor ? 0 : min(max(next, 0), 1)
    }
}

// MARK: - Voice Caption Buffer & Reducer (PR #889 continuity + memory cap)

public struct VoiceCaptionBuffer: Equatable, Sendable {
    public static let maxCaptionEntries = 120
    public static let maxReplySubtitleChars = 32 * 1024
    public static let maxSeenTurnIds = 1024

    public var entries: [VoiceCaptionEntry]
    public var seenTurnIds: Set<String>
    public var partialUserTranscript: String
    public var activeReplySubtitle: String
    public var previousUserUtterance: String
    public var activeAgentCaption: String
    public var agentReplyInterrupted: Bool

    public init(
        entries: [VoiceCaptionEntry] = [],
        seenTurnIds: Set<String> = [],
        partialUserTranscript: String = "",
        activeReplySubtitle: String = "",
        previousUserUtterance: String = "",
        activeAgentCaption: String = "",
        agentReplyInterrupted: Bool = false
    ) {
        self.entries = entries
        self.seenTurnIds = seenTurnIds
        self.partialUserTranscript = partialUserTranscript
        self.activeReplySubtitle = activeReplySubtitle
        self.previousUserUtterance = previousUserUtterance
        self.activeAgentCaption = activeAgentCaption
        self.agentReplyInterrupted = agentReplyInterrupted
    }
}

public struct VoiceCaptionReduction: Equatable, Sendable {
    public let buffer: VoiceCaptionBuffer
    public let agentSpeakingOverride: Bool?
    public let failureCode: String?
    public let toolReply: VoiceToolReply?

    public init(
        buffer: VoiceCaptionBuffer,
        agentSpeakingOverride: Bool? = nil,
        failureCode: String? = nil,
        toolReply: VoiceToolReply? = nil
    ) {
        self.buffer = buffer
        self.agentSpeakingOverride = agentSpeakingOverride
        self.failureCode = failureCode
        self.toolReply = toolReply
    }
}

public enum VoiceCaptionReducer {
    public static func reduce(
        current: VoiceCaptionBuffer,
        event: VoiceLiveRuntimeEventDTO,
        maxEntries: Int = VoiceCaptionBuffer.maxCaptionEntries,
        maxReplyChars: Int = VoiceCaptionBuffer.maxReplySubtitleChars
    ) -> VoiceCaptionReduction {
        let safeMaxEntries = max(1, maxEntries)
        let safeMaxReply = max(1, maxReplyChars)
        var next = current

        switch event.type {
        case "user_partial":
            next.partialUserTranscript = event.text
            let trimmed = event.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                next.previousUserUtterance = trimmed
            }
            return VoiceCaptionReduction(buffer: next)

        case "user_turn":
            let trimmed = event.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let alreadySeen = !event.turnId.isEmpty && current.seenTurnIds.contains(event.turnId)
            next.partialUserTranscript = ""
            if trimmed.isEmpty || alreadySeen {
                return VoiceCaptionReduction(buffer: next)
            }
            if !event.turnId.isEmpty {
                if next.seenTurnIds.count >= VoiceCaptionBuffer.maxSeenTurnIds {
                    next.seenTurnIds = [event.turnId]
                } else {
                    next.seenTurnIds.insert(event.turnId)
                }
            }
            let entryId = event.turnId.isEmpty ? "user:\(next.entries.count + 1)" : event.turnId
            next.entries = appendCapped(
                next.entries,
                item: VoiceCaptionEntry(id: entryId, role: "user", text: trimmed),
                maxEntries: safeMaxEntries
            )
            next.previousUserUtterance = trimmed
            return VoiceCaptionReduction(buffer: next)

        case "speech_started":
            next.activeReplySubtitle = ""
            next.agentReplyInterrupted = false
            return VoiceCaptionReduction(buffer: next, agentSpeakingOverride: true)

        case "reply_delta":
            let remaining = max(0, safeMaxReply - next.activeReplySubtitle.count)
            if remaining > 0, !event.text.isEmpty {
                next.activeReplySubtitle.append(contentsOf: event.text.prefix(remaining))
            }
            if !next.activeReplySubtitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                next.activeAgentCaption = next.activeReplySubtitle
            }
            next.agentReplyInterrupted = false
            return VoiceCaptionReduction(buffer: next, agentSpeakingOverride: true)

        case "reply_done":
            let activeTrimmed = next.activeReplySubtitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let eventTrimmed = event.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let reply = activeTrimmed.isEmpty ? eventTrimmed : activeTrimmed
            if !reply.isEmpty {
                next.entries = appendCapped(
                    next.entries,
                    item: VoiceCaptionEntry(
                        id: "\(event.turnId):reply",
                        role: "assistant",
                        text: reply,
                        interrupted: event.interrupted
                    ),
                    maxEntries: safeMaxEntries
                )
                next.activeAgentCaption = reply
            }
            next.activeReplySubtitle = ""
            next.agentReplyInterrupted = event.interrupted
            return VoiceCaptionReduction(buffer: next, agentSpeakingOverride: false)

        case "reply_interrupted":
            let reply = next.activeReplySubtitle.trimmingCharacters(in: .whitespacesAndNewlines)
            if !reply.isEmpty {
                next.entries = appendCapped(
                    next.entries,
                    item: VoiceCaptionEntry(
                        id: "\(event.turnId):interrupted",
                        role: "assistant",
                        text: reply,
                        interrupted: true
                    ),
                    maxEntries: safeMaxEntries
                )
                next.activeAgentCaption = reply
            }
            next.activeReplySubtitle = ""
            next.agentReplyInterrupted = !reply.isEmpty
            return VoiceCaptionReduction(buffer: next, agentSpeakingOverride: false)

        case "playout_done":
            return VoiceCaptionReduction(buffer: next, agentSpeakingOverride: false)

        case "session_failure":
            let code = event.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return VoiceCaptionReduction(
                buffer: next,
                agentSpeakingOverride: false,
                failureCode: code.isEmpty ? "LIVE_SESSION_FAILED" : code
            )

        case "tool_request":
            let reply = event.callId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? nil
                : VoiceDataPacketCodec.encodeToolResult(callId: event.callId, tool: event.tool)
            return VoiceCaptionReduction(buffer: next, toolReply: reply)

        default:
            return VoiceCaptionReduction(buffer: next)
        }
    }

    private static func appendCapped(
        _ entries: [VoiceCaptionEntry],
        item: VoiceCaptionEntry,
        maxEntries: Int
    ) -> [VoiceCaptionEntry] {
        var combined = entries
        combined.append(item)
        if combined.count > maxEntries {
            return Array(combined.suffix(maxEntries))
        }
        return combined
    }
}

/// Computes proactive LiveKit credential refresh delay before `expiresAtISO`.
public func computeTokenRefreshDelayMs(
    expiresAtISO: String?,
    nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
    leadMs: Int64 = 90_000
) -> Int64? {
    guard let raw = expiresAtISO?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    let fracFormatter = ISO8601DateFormatter()
    fracFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plainFormatter = ISO8601DateFormatter()
    plainFormatter.formatOptions = [.withInternetDateTime]

    guard let parsed = fracFormatter.date(from: raw) ?? plainFormatter.date(from: raw) else {
        return nil
    }
    let expiresMs = Int64(parsed.timeIntervalSince1970 * 1000)
    return max(1_000, expiresMs - nowEpochMs - leadMs)
}

// MARK: - Companion LiveKit SPKI TLS Pinning (exact port of CompanionLiveKitTls.kt)

public enum CompanionLiveKitTLS {
    public static let companionLiveKitPathMarker = VoiceLiveConstants.companionLiveKitPathMarker

    public static func shouldUseCompanionPin(endpoint: String, tlsFingerprint: String?) -> Bool {
        guard let pin = tlsFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines), !pin.isEmpty else {
            return false
        }
        guard let components = URLComponents(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "wss"
        else {
            return false
        }
        let path = components.path
        return path == companionLiveKitPathMarker || path.hasPrefix("\(companionLiveKitPathMarker)/")
    }

    public static func decodeSpkiPin(_ pin: String) -> Data? {
        var cleaned = pin.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("sha256:") {
            cleaned = String(cleaned.dropFirst("sha256:".count))
        }
        guard !cleaned.isEmpty else { return nil }

        let standard = cleaned
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = standard.count % 4
        let padded = remainder == 0 ? standard : standard + String(repeating: "=", count: 4 - remainder)

        if let data = Data(base64Encoded: padded), data.count == 32 {
            return data
        }
        if let data = Data(base64Encoded: cleaned), data.count == 32 {
            return data
        }
        return nil
    }

    /// Constant-time SHA-256 comparison of a leaf public-key SPKI DER blob against an expected 32-byte pin.
    public static func matchesSpkiPin(spkiDER: Data, expectedPin: Data) -> Bool {
        guard expectedPin.count == 32, !spkiDER.isEmpty else { return false }
        let digest = Data(SHA256.hash(data: spkiDER))
        guard digest.count == expectedPin.count else { return false }
        var diff: UInt8 = 0
        for (a, b) in zip(digest, expectedPin) {
            diff |= (a ^ b)
        }
        return diff == 0
    }
}

// MARK: - QuickTalk WAV Header & PCM RMS Codec (exact port of QuickTalkAudioRecorder.kt)

public enum QuickTalkBeat: String, Equatable, Sendable {
    case listening
    case transcribing
    case submitting
    case answered
    case queued
}

public enum WAVHeaderCodec {
    public static let sampleRate: Int = 16_000
    public static let channels: Int = 1
    public static let bitsPerSample: Int = 16
    public static let maxDurationMs: Int64 = 60_000
    public static let headerSizeBytes: Int = 44

    /// Builds a canonical 44-byte RIFF/WAVE header for signed little-endian PCM samples.
    public static func buildWavHeaderBytes(
        pcmDataBytes: Int,
        sampleRate: Int = WAVHeaderCodec.sampleRate,
        channels: Int = WAVHeaderCodec.channels,
        bitsPerSample: Int = WAVHeaderCodec.bitsPerSample
    ) -> Data {
        let safeDataBytes = max(0, pcmDataBytes)
        let safeRate = max(8_000, sampleRate)
        let safeChannels = min(max(1, channels), 2)
        let safeBits = (bitsPerSample == 8 || bitsPerSample == 16) ? bitsPerSample : 16
        let byteRate = safeRate * safeChannels * (safeBits / 8)
        let blockAlign = safeChannels * (safeBits / 8)
        let chunkSize = 36 + safeDataBytes

        var data = Data(capacity: headerSizeBytes)
        data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
        appendLE32(&data, UInt32(truncatingIfNeeded: chunkSize))
        data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE
        data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // fmt
        appendLE32(&data, 16) // PCM subchunk size
        appendLE16(&data, 1) // AudioFormat = PCM
        appendLE16(&data, UInt16(safeChannels))
        appendLE32(&data, UInt32(safeRate))
        appendLE32(&data, UInt32(byteRate))
        appendLE16(&data, UInt16(blockAlign))
        appendLE16(&data, UInt16(safeBits))
        data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
        appendLE32(&data, UInt32(truncatingIfNeeded: safeDataBytes))
        return data
    }

    public static func isValidRIFFWAV(_ data: Data) -> Bool {
        guard data.count >= headerSizeBytes else { return false }
        let riff = data.prefix(4)
        let wave = data.dropFirst(8).prefix(4)
        return riff == Data([0x52, 0x49, 0x46, 0x46]) && wave == Data([0x57, 0x41, 0x56, 0x45])
    }

    public static func computePcm16RmsLevel(_ pcmBytes: Data, length: Int? = nil) -> Float {
        let safeLen = min(length ?? pcmBytes.count, pcmBytes.count)
        let sampleCount = safeLen / 2
        guard sampleCount > 0 else { return 0 }
        var sumSquares = 0.0
        pcmBytes.withUnsafeBytes { raw in
            guard let ptr = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            var i = 0
            while i + 1 < safeLen {
                let lo = Int16(ptr[i])
                let hi = Int16(Int8(bitPattern: ptr[i + 1]))
                let sample = Int(hi << 8 | (lo & 0xFF))
                let norm = Double(sample) / 32768.0
                sumSquares += norm * norm
                i += 2
            }
        }
        let rms = sqrt(sumSquares / Double(sampleCount))
        return Float(min(max(rms * 3.2, 0.0), 1.0))
    }

    private static func appendLE16(_ data: inout Data, _ value: UInt16) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendLE32(_ data: inout Data, _ value: UInt32) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - Briefing Playback Helpers (exact port of BriefingPlaybackHelpers)

public enum BriefingPlaybackHelpers {
    public static let playbackRates: [Float] = [1.0, 1.25, 1.5, 2.0, 0.75]
    public static let previousRestartThresholdMs: Int64 = 3_000

    public static func clampPlaybackRate(_ rate: Float) -> Float {
        guard rate.isFinite, rate > 0 else { return 1.0 }
        return min(max(rate, 0.75), 2.0)
    }

    public static func nextPlaybackRate(_ current: Float) -> Float {
        let safe = clampPlaybackRate(current)
        if let idx = playbackRates.firstIndex(where: { abs($0 - safe) < 0.05 }) {
            return playbackRates[(idx + 1) % playbackRates.count]
        }
        return 1.25
    }

    public static func formatPlaybackRate(_ rate: Float) -> String {
        let safe = clampPlaybackRate(rate)
        let rounded = Float(safe.rounded())
        if abs(safe - rounded) < 0.01 {
            return String(format: "%.1fx", safe)
        }
        var formatted = String(format: "%.2f", safe)
        while formatted.hasSuffix("0") { formatted.removeLast() }
        if formatted.hasSuffix(".") { formatted.removeLast() }
        return "\(formatted)x"
    }

    public static func formatDurationClock(_ ms: Int64) -> String {
        let clamped = max(0, ms)
        let totalSec = clamped / 1000
        let mins = totalSec / 60
        let secs = totalSec % 60
        return String(format: "%02lld:%02lld", mins, secs)
    }

    public static func resolvePreviousChapterIndex(
        currentIndex: Int,
        chapterPositionMs: Int64,
        totalChapters: Int
    ) -> Int {
        guard totalChapters > 0 else { return 0 }
        let clamped = min(max(currentIndex, 0), totalChapters - 1)
        if chapterPositionMs > previousRestartThresholdMs || clamped == 0 {
            return clamped
        }
        return clamped - 1
    }

    public static func resolveNextChapterIndex(currentIndex: Int, totalChapters: Int) -> Int? {
        guard totalChapters > 0 else { return nil }
        let next = currentIndex + 1
        return (0 ..< totalChapters).contains(next) ? next : nil
    }

    public static func buildChapterSummaryMarkdown(
        manifest: BriefingManifestDTO,
        activeChapterIndex: Int
    ) -> String {
        let chapter: BriefingChapterDTO?
        if manifest.chapters.indices.contains(activeChapterIndex) {
            chapter = manifest.chapters[activeChapterIndex]
        } else {
            chapter = manifest.chapters.first
        }
        if let chapter {
            let trimmed = chapter.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        guard !manifest.chapters.isEmpty else { return "" }
        return manifest.chapters.map { ch in
            let titlePrefix = ch.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? ""
                : "**\(ch.title)**\n"
            return titlePrefix + ch.text.trimmingCharacters(in: .whitespacesAndNewlines)
        }.joined(separator: "\n\n")
    }
}

// MARK: - Pinned Cards & Commute Helpers (exact port of PinnedCardsHelpers + CommuteSheet.kt)

public enum PinnedCardsHelpers {
    public static func filterWidgets(
        _ items: [PinnedWidgetDTO],
        filter: PinnedCardsFilter,
        query: String = ""
    ) -> [PinnedWidgetDTO] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return items.filter { card in
            switch filter {
            case .all: break
            case .desktop:
                if !card.desktopPinned { return false }
            }
            if trimmed.isEmpty { return true }
            if card.title.lowercased().contains(trimmed)
                || card.summary.headline.lowercased().contains(trimmed)
                || card.plainFallback.lowercased().contains(trimmed)
            {
                return true
            }
            return card.summary.metrics.contains { m in
                m.label.lowercased().contains(trimmed) || m.value.lowercased().contains(trimmed)
            }
        }
    }

    public static func canEnableDesktopPin(
        editingCard: PinnedWidgetDTO?,
        currentDesktopCount: Int,
        maxDesktop: Int
    ) -> Bool {
        let ceiling = maxDesktop > 0 ? maxDesktop : 3
        if let editingCard, editingCard.desktopPinned { return true }
        return currentDesktopCount < ceiling
    }

    public static func metricColumnsForPreset(_ preset: PinnedWidgetSizePreset, metricCount: Int) -> Int {
        if metricCount <= 1 { return 1 }
        if preset == .wide && metricCount >= 3 { return 3 }
        return 2
    }

    /// Parses explicit day & duration quantities from a message when tearing off a Commute Briefing card.
    public static func readCommuteSettings(text: String, room: String) -> CommuteSettingsDTO? {
        let normalized = text.precomposedStringWithCompatibilityMapping.lowercased()
        guard let regex = try? NSRegularExpression(pattern: #"(?<![\d.\-])(\d+)\s*[-‐‑]?\s*([a-z]+|[\p{Han}]+)"#) else {
            return nil
        }
        let dayUnits: Set<String> = ["d", "day", "days", "\u{5929}", "\u{65E5}"]
        let minUnits: Set<String> = ["m", "min", "mins", "minute", "minutes", "\u{5206}", "\u{5206}\u{949F}"]
        let secUnits: Set<String> = ["s", "sec", "secs", "second", "seconds", "\u{79D2}", "\u{79D2}\u{949F}"]

        var days: Int?
        var seconds: Int?
        let range = NSRange(normalized.startIndex ..< normalized.endIndex, in: normalized)
        for match in regex.matches(in: normalized, range: range) {
            guard let r1 = Range(match.range(at: 1), in: normalized),
                  let r2 = Range(match.range(at: 2), in: normalized),
                  let n = Int(normalized[r1]),
                  (1 ... 300).contains(n)
            else { continue }
            let label = String(normalized[r2])
            if dayUnits.contains(label) || dayUnits.contains(where: { label.hasPrefix($0) && label.unicodeScalars.first.map { $0.value > 127 } == true }) {
                if days != nil || n > 31 { return nil }
                days = n
            } else if minUnits.contains(label) || minUnits.contains(where: { label.hasPrefix($0) && label.unicodeScalars.first.map { $0.value > 127 } == true }) {
                if seconds != nil { return nil }
                seconds = n * 60
            } else if secUnits.contains(label) || secUnits.contains(where: { label.hasPrefix($0) && label.unicodeScalars.first.map { $0.value > 127 } == true }) {
                if seconds != nil { return nil }
                seconds = n
            }
        }
        guard let finalDays = days, let finalSeconds = seconds, (15 ... 300).contains(finalSeconds) else {
            return nil
        }
        return CommuteSettingsDTO(days: finalDays, seconds: finalSeconds, roomIds: [room])
    }
}
