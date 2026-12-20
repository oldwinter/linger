import Foundation
import LingerDomain
import LiveKit

public struct VoiceAudioMeterSample: Equatable, Sendable {
    public let localLevel: Float
    public let remoteLevel: Float
    public let localSpeaking: Bool
    public let remoteSpeaking: Bool

    public init(
        localLevel: Float = 0,
        remoteLevel: Float = 0,
        localSpeaking: Bool = false,
        remoteSpeaking: Bool = false
    ) {
        self.localLevel = localLevel
        self.remoteLevel = remoteLevel
        self.localSpeaking = localSpeaking
        self.remoteSpeaking = remoteSpeaking
    }
}

public enum VoiceTransportEvent: Equatable, Sendable {
    case connected
    case reconnecting
    case reconnected
    case disconnected(recoverable: Bool, message: String?)
    case failedToConnect(message: String?)
    case activeSpeakersChanged(localSpeaking: Bool, remoteSpeaking: Bool, peakLevel: Float)
    case dataReceived(topic: String, senderIdentity: String?, payload: Data)
    case agentAttributesUpdated(identity: String, attributes: [String: String])
    case participantDisconnected(identity: String)
    case remoteAudioSubscribed
    case remoteAudioUnsubscribed
}

/// Protocol boundary separating the official LiveKit Swift SDK transport from
/// unit-testable / synthetic transports so state machine, reconnection, and
/// caption continuity are 100% verifiable without a live LiveKit server.
@MainActor
public protocol VoiceRoomTransport: AnyObject {
    var events: AsyncStream<VoiceTransportEvent> { get }
    func connect(
        url: String,
        token: String,
        replyTrackName: String,
        subscribeRemoteAudio: Bool
    ) async throws
    func setMicrophoneEnabled(_ enabled: Bool) async
    func publishData(_ data: Data, topic: String, reliable: Bool) async throws
    func sampleAudioLevels(muted: Bool) -> VoiceAudioMeterSample
    func disconnect() async
}

/// Production LiveKit Swift SDK (`client-sdk-swift >= 2.5.0`) WebRTC room transport.
@MainActor
public final class LiveKitSDKVoiceTransport: VoiceRoomTransport {
    public let events: AsyncStream<VoiceTransportEvent>
    private let continuation: AsyncStream<VoiceTransportEvent>.Continuation
    private var room: Room?
    private var delegateAdapter: RoomDelegateAdapter?

    public init() {
        var cont: AsyncStream<VoiceTransportEvent>.Continuation?
        self.events = AsyncStream { continuation in
            cont = continuation
        }
        self.continuation = cont!
    }

    public func connect(
        url: String,
        token: String,
        replyTrackName: String,
        subscribeRemoteAudio: Bool
    ) async throws {
        await disconnect()

        let captureOptions = AudioCaptureOptions(
            echoCancellation: true,
            autoGainControl: true,
            noiseSuppression: true
        )
        let roomOptions = RoomOptions(
            defaultAudioCaptureOptions: captureOptions,
            adaptiveStream: false,
            dynacast: false
        )
        let connectOptions = ConnectOptions(autoSubscribe: false)

        let adapter = RoomDelegateAdapter(
            replyTrackName: replyTrackName,
            subscribeRemoteAudio: subscribeRemoteAudio,
            continuation: continuation
        )
        let newRoom = Room(delegate: adapter, connectOptions: connectOptions, roomOptions: roomOptions)
        self.delegateAdapter = adapter
        self.room = newRoom

        try await newRoom.connect(url: url, token: token, connectOptions: connectOptions, roomOptions: roomOptions)

        // Inspect existing remote participants for agent readiness & pre-published reply audio.
        for (_, remote) in newRoom.remoteParticipants {
            if remote.kind == .agent, let identity = remote.identity?.stringValue {
                continuation.yield(.agentAttributesUpdated(identity: identity, attributes: remote.attributes))
            }
            if subscribeRemoteAudio {
                await adapter.maybeSubscribeRemoteTracks(for: remote)
            }
        }
        continuation.yield(.connected)
    }

    public func setMicrophoneEnabled(_ enabled: Bool) async {
        guard let room else { return }
        _ = try? await room.localParticipant.setMicrophone(enabled: enabled)
    }

    public func publishData(_ data: Data, topic: String, reliable: Bool) async throws {
        guard let room else { return }
        let options = DataPublishOptions(topic: topic, reliable: reliable)
        try await room.localParticipant.publish(data: data, options: options)
    }

    public func sampleAudioLevels(muted: Bool) -> VoiceAudioMeterSample {
        guard let room else { return VoiceAudioMeterSample() }
        let localLevel: Float = muted ? 0 : room.localParticipant.audioLevel
        var remotePeak: Float = 0
        var remoteSpeaking = false
        for (_, rp) in room.remoteParticipants {
            remotePeak = max(remotePeak, rp.audioLevel)
            if rp.isSpeaking { remoteSpeaking = true }
        }
        let localSpeaking = !muted && (room.localParticipant.isSpeaking || localLevel >= 0.08)
        return VoiceAudioMeterSample(
            localLevel: localLevel,
            remoteLevel: remotePeak,
            localSpeaking: localSpeaking,
            remoteSpeaking: remoteSpeaking || remotePeak >= 0.06
        )
    }

    public func disconnect() async {
        let existing = room
        room = nil
        delegateAdapter = nil
        if let existing {
            await existing.disconnect()
        }
    }
}

private final class RoomDelegateAdapter: NSObject, RoomDelegate, @unchecked Sendable {
    private let replyTrackName: String
    private let subscribeRemoteAudio: Bool
    private let continuation: AsyncStream<VoiceTransportEvent>.Continuation

    init(
        replyTrackName: String,
        subscribeRemoteAudio: Bool,
        continuation: AsyncStream<VoiceTransportEvent>.Continuation
    ) {
        self.replyTrackName = replyTrackName
        self.subscribeRemoteAudio = subscribeRemoteAudio
        self.continuation = continuation
    }

    func maybeSubscribeRemoteTracks(for participant: RemoteParticipant) async {
        let identity = participant.identity?.stringValue ?? ""
        if identity.hasPrefix(VoiceLiveConstants.publisherIdentityPrefix) { return }
        for (_, pub) in participant.trackPublications {
            guard let remotePub = pub as? RemoteTrackPublication else { continue }
            await subscribeIfReplyAudio(remotePub, participant: participant)
        }
    }

    private func subscribeIfReplyAudio(_ publication: RemoteTrackPublication, participant: RemoteParticipant) async {
        guard subscribeRemoteAudio else { return }
        let identity = participant.identity?.stringValue ?? ""
        if identity.hasPrefix(VoiceLiveConstants.publisherIdentityPrefix) { return }
        guard publication.kind == .audio else { return }
        if !replyTrackName.isEmpty, !publication.name.isEmpty, publication.name != replyTrackName {
            return
        }
        try? await publication.set(subscribed: true)
    }

    func room(_ room: Room, didUpdateConnectionState connectionState: ConnectionState, from oldConnectionState: ConnectionState) {
        switch connectionState {
        case .connected:
            continuation.yield(oldConnectionState == .reconnecting ? .reconnected : .connected)
        case .reconnecting:
            continuation.yield(.reconnecting)
        case .disconnected:
            break
        default:
            break
        }
    }

    func room(_ room: Room, didFailToConnectWithError error: LiveKitError?) {
        continuation.yield(.failedToConnect(message: error?.localizedDescription))
    }

    func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        let recoverable: Bool
        if let error {
            switch error.type {
            case .cancelled, .participantRemoved, .roomDeleted, .duplicateIdentity, .insufficientPermissions:
                recoverable = false
            default:
                recoverable = true
            }
        } else {
            recoverable = false
        }
        continuation.yield(.disconnected(recoverable: recoverable, message: error?.localizedDescription))
    }

    func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        Task {
            await self.subscribeIfReplyAudio(publication, participant: participant)
        }
    }

    func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        if publication.kind == .audio {
            continuation.yield(.remoteAudioSubscribed)
        }
    }

    func room(_ room: Room, participant: RemoteParticipant, didUnsubscribeTrack publication: RemoteTrackPublication) {
        if publication.kind == .audio {
            continuation.yield(.remoteAudioUnsubscribed)
        }
    }

    func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        let localId = room.localParticipant.identity?.stringValue
        var localSpk = false
        var remoteSpk = false
        var peak: Float = 0
        for p in participants {
            let isLocal = (localId != nil && p.identity?.stringValue == localId)
            if isLocal {
                localSpk = true
            } else {
                remoteSpk = true
            }
            peak = max(peak, p.audioLevel)
        }
        continuation.yield(.activeSpeakersChanged(localSpeaking: localSpk, remoteSpeaking: remoteSpk, peakLevel: peak))
    }

    func room(_ room: Room, participant: RemoteParticipant?, didReceiveData data: Data, forTopic topic: String, encryptionType: EncryptionType) {
        continuation.yield(.dataReceived(topic: topic, senderIdentity: participant?.identity?.stringValue, payload: data))
    }

    func room(_ room: Room, participant: Participant, didUpdateAttributes attributes: [String: String]) {
        guard participant.kind == .agent, let identity = participant.identity?.stringValue else { return }
        continuation.yield(.agentAttributesUpdated(identity: identity, attributes: attributes))
    }

    func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        if let identity = participant.identity?.stringValue {
            continuation.yield(.participantDisconnected(identity: identity))
        }
    }
}
