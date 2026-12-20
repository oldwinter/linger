import AVFAudio
import Foundation
import LingerDomain

public enum MicrophonePermissionStatus: Equatable, Sendable {
    case undetermined
    case granted
    case denied
}

public struct VoiceAudioRouteSnapshot: Equatable, Sendable {
    public let speakerOn: Bool
    public let bluetoothConnected: Bool
    public let wiredHeadsetConnected: Bool
    public let routeLabel: String

    public init(
        speakerOn: Bool = true,
        bluetoothConnected: Bool = false,
        wiredHeadsetConnected: Bool = false,
        routeLabel: String = ""
    ) {
        self.speakerOn = speakerOn
        self.bluetoothConnected = bluetoothConnected
        self.wiredHeadsetConnected = wiredHeadsetConnected
        self.routeLabel = routeLabel
    }
}

public enum VoiceAudioSessionEvent: Equatable, Sendable {
    case interruptionBegan
    case interruptionEnded(shouldResume: Bool)
    case routeChanged(VoiceAudioRouteSnapshot)
    case mediaServicesReset
}

@MainActor
public protocol VoiceAudioSessionManaging: AnyObject {
    var onEvent: ((VoiceAudioSessionEvent) -> Void)? { get set }
    func microphonePermissionStatus() -> MicrophonePermissionStatus
    func requestMicrophonePermission() async -> Bool
    func configureForVoiceCall(speakerOn: Bool) -> VoiceAudioRouteSnapshot
    func setSpeakerOverride(_ enabled: Bool) -> VoiceAudioRouteSnapshot
    func configureForQuickTalkRecording() -> Bool
    func configureForMediaPlayback()
    func deactivateSession()
    func currentRouteSnapshot(preferredSpeaker: Bool) -> VoiceAudioRouteSnapshot
}

/// Native `AVAudioSession` manager handling voice-chat routing (Speaker / Bluetooth / Earpiece),
/// system phone-call interruptions, headphone route changes, and iOS 17+ `AVAudioApplication`
/// microphone permissions.
@MainActor
public final class SystemVoiceAudioSessionManager: VoiceAudioSessionManaging {
    public var onEvent: ((VoiceAudioSessionEvent) -> Void)?

    private let notificationTokens = AudioNotificationTokenBag()
    private let sessionQueue = DispatchQueue(label: "dev.oldwinter.lingerx.audiosession", qos: .userInitiated)
    private var preferredSpeaker: Bool = true
    private var hasActivatedSession: Bool = false

    public init() {
        startObservingNotifications()
    }

    public func microphonePermissionStatus() -> MicrophonePermissionStatus {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return .granted
        case .denied:
            return .denied
        case .undetermined:
            return .undetermined
        @unknown default:
            return .undetermined
        }
    }

    public func requestMicrophonePermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    public func configureForVoiceCall(speakerOn: Bool) -> VoiceAudioRouteSnapshot {
        preferredSpeaker = speakerOn
        let session = AVAudioSession.sharedInstance()
        var options: AVAudioSession.CategoryOptions = [.allowBluetoothHFP, .allowBluetoothA2DP]
        if speakerOn {
            options.insert(.defaultToSpeaker)
        }
        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
            try session.setActive(true, options: [])
            hasActivatedSession = true
            if speakerOn {
                try session.overrideOutputAudioPort(.speaker)
            } else {
                try session.overrideOutputAudioPort(.none)
            }
        } catch {
            // Simulator or headless audio environments may throw on port override; stay non-fatal.
        }
        return currentRouteSnapshot(preferredSpeaker: speakerOn)
    }

    public func setSpeakerOverride(_ enabled: Bool) -> VoiceAudioRouteSnapshot {
        preferredSpeaker = enabled
        let session = AVAudioSession.sharedInstance()
        do {
            try session.overrideOutputAudioPort(enabled ? .speaker : .none)
        } catch {
            // Keep UI state consistent even on simulator where built-in receiver does not exist.
        }
        return currentRouteSnapshot(preferredSpeaker: enabled)
    }

    public func configureForQuickTalkRecording() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .measurement,
                options: [.allowBluetoothHFP, .defaultToSpeaker]
            )
            try session.setActive(true, options: [])
            hasActivatedSession = true
            return true
        } catch {
            return false
        }
    }

    public func configureForMediaPlayback() {
        hasActivatedSession = true
        sessionQueue.async {
            let session = AVAudioSession.sharedInstance()
            try? session.setCategory(.playback, mode: .default, options: [])
            try? session.setActive(true, options: [])
        }
    }

    public func deactivateSession() {
        guard hasActivatedSession else { return }
        hasActivatedSession = false
        sessionQueue.async {
            let session = AVAudioSession.sharedInstance()
            try? session.overrideOutputAudioPort(.none)
            try? session.setActive(false, options: [.notifyOthersOnDeactivation])
        }
    }

    public func currentRouteSnapshot(preferredSpeaker: Bool) -> VoiceAudioRouteSnapshot {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let btTypes: Set<AVAudioSession.Port> = [.bluetoothHFP, .bluetoothA2DP, .bluetoothLE]
        let wiredTypes: Set<AVAudioSession.Port> = [.headphones, .headsetMic, .usbAudio]
        let btPort = outputs.first { btTypes.contains($0.portType) }
        let wiredPort = outputs.first { wiredTypes.contains($0.portType) }
        let speakerActive = outputs.contains { $0.portType == .builtInSpeaker }
            || (preferredSpeaker && btPort == nil && wiredPort == nil)

        let label: String
        if let bt = btPort {
            label = bt.portName
        } else if let wired = wiredPort {
            label = wired.portName
        } else if speakerActive {
            label = "Speaker"
        } else {
            label = "Receiver"
        }
        return VoiceAudioRouteSnapshot(
            speakerOn: speakerActive,
            bluetoothConnected: btPort != nil,
            wiredHeadsetConnected: wiredPort != nil,
            routeLabel: label
        )
    }

    private func startObservingNotifications() {
        let center = NotificationCenter.default
        let obs1 = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let userInfo = notification.userInfo,
                  let typeRaw = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeRaw)
            else { return }
            let optionsRaw = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume)
            MainActor.assumeIsolated {
                guard let self else { return }
                switch type {
                case .began:
                    self.onEvent?(.interruptionBegan)
                case .ended:
                    self.onEvent?(.interruptionEnded(shouldResume: shouldResume))
                @unknown default:
                    break
                }
            }
        }
        notificationTokens.add(obs1)

        let obs2 = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                let snap = self.currentRouteSnapshot(preferredSpeaker: self.preferredSpeaker)
                self.onEvent?(.routeChanged(snap))
            }
        }
        notificationTokens.add(obs2)

        let obs3 = center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.onEvent?(.mediaServicesReset)
            }
        }
        notificationTokens.add(obs3)
    }
}

private final class AudioNotificationTokenBag: @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: [any NSObjectProtocol] = []

    func add(_ token: any NSObjectProtocol) {
        lock.lock()
        tokens.append(token)
        lock.unlock()
    }

    deinit {
        lock.lock()
        let copy = tokens
        tokens.removeAll()
        lock.unlock()
        for token in copy {
            NotificationCenter.default.removeObserver(token)
        }
    }
}
