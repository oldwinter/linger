import Foundation

/// Active audio surface owning the device's audio session.
public enum AudioFocusOwner: String, Equatable, Sendable {
    case none
    case worldRadio
    case briefing
    case quickTalkRecording
    case liveVoice
}

/// Strategy when LiveKit voice or QuickTalk finishes after pausing World Radio.
public enum VoiceAudioResumePolicy: String, Equatable, Sendable {
    /// Keep radio paused after a call so unexpected audio never blasts, while exposing
    /// `radioPausedForVoice` for a one-tap resume pill.
    case keepPaused
    /// Automatically resume World Radio if it was actively playing before voice began.
    case autoResumeRadio
}

/// Deterministic audio focus mutual-exclusion coordinator ensuring LiveKit Voice,
/// QuickTalk recording, Briefing playback, and World Radio / Soundscape never collide.
@MainActor
@Observable
public final class AudioFocusCoordinator {
    public private(set) var activeOwner: AudioFocusOwner = .none
    public private(set) var radioPausedForVoice: Bool = false
    public private(set) var briefingPausedForVoice: Bool = false
    public var resumePolicy: VoiceAudioResumePolicy

    private var pauseWorldRadioHandler: (() -> Bool)?
    private var resumeWorldRadioHandler: (() -> Void)?
    private var pauseBriefingHandler: (() -> Bool)?

    public init(resumePolicy: VoiceAudioResumePolicy = .keepPaused) {
        self.resumePolicy = resumePolicy
    }

    public func registerHandlers(
        pauseWorldRadio: @escaping () -> Bool,
        resumeWorldRadio: @escaping () -> Void,
        pauseBriefing: @escaping () -> Bool
    ) {
        self.pauseWorldRadioHandler = pauseWorldRadio
        self.resumeWorldRadioHandler = resumeWorldRadio
        self.pauseBriefingHandler = pauseBriefing
    }

    /// Acquires audio focus for `owner`, pausing any conflicting audio surfaces immediately.
    public func acquire(_ owner: AudioFocusOwner) {
        switch owner {
        case .liveVoice, .quickTalkRecording:
            if pauseWorldRadioHandler?() == true {
                radioPausedForVoice = true
            }
            if pauseBriefingHandler?() == true {
                briefingPausedForVoice = true
            }
            activeOwner = owner

        case .briefing:
            // Briefing yields if an active voice call or QuickTalk recording holds focus.
            guard activeOwner != .liveVoice && activeOwner != .quickTalkRecording else { return }
            _ = pauseWorldRadioHandler?()
            radioPausedForVoice = false
            activeOwner = .briefing

        case .worldRadio:
            // World Radio yields if an active voice call or QuickTalk recording holds focus.
            guard activeOwner != .liveVoice && activeOwner != .quickTalkRecording else { return }
            _ = pauseBriefingHandler?()
            radioPausedForVoice = false
            activeOwner = .worldRadio

        case .none:
            activeOwner = .none
        }
    }

    /// Releases focus when `owner` stops, honoring `resumePolicy` for paused World Radio.
    public func release(_ owner: AudioFocusOwner) {
        guard activeOwner == owner else { return }
        activeOwner = .none

        if owner == .liveVoice || owner == .quickTalkRecording {
            let shouldAutoResume = radioPausedForVoice && resumePolicy == .autoResumeRadio
            briefingPausedForVoice = false
            if shouldAutoResume {
                radioPausedForVoice = false
                activeOwner = .worldRadio
                resumeWorldRadioHandler?()
            }
        }
    }

    /// Explicitly resumes World Radio if it was paused for a voice session.
    public func resumePausedRadioIfNeeded() {
        guard radioPausedForVoice, activeOwner != .liveVoice, activeOwner != .quickTalkRecording else { return }
        radioPausedForVoice = false
        activeOwner = .worldRadio
        resumeWorldRadioHandler?()
    }

    public func dismissPausedRadioHint() {
        radioPausedForVoice = false
    }

    public func reset() {
        _ = pauseWorldRadioHandler?()
        _ = pauseBriefingHandler?()
        activeOwner = .none
        radioPausedForVoice = false
        briefingPausedForVoice = false
    }
}
