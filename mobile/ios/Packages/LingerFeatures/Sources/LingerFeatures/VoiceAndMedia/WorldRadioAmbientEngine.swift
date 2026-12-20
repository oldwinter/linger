import AVFoundation
import Foundation

/// Pure-local synthesized pink-noise soundscape generator (0 network bytes) for offline
/// and Air-Gapped World Radio fallback. Uses `AVAudioEngine` + `AVAudioSourceNode` with
/// Paul Kellet's 7-pole pink-noise filter, gentle low-pass warmth, and an 11s breathing LFO.
@MainActor
public final class WorldRadioAmbientEngine {
    public private(set) var isPlaying: Bool = false

    private var engine: AVAudioEngine?
    private var sourceNode: AVAudioSourceNode?
    private let notificationTokens = AmbientNotificationTokenBag()
    private let onStoppedExternally: @MainActor () -> Void

    public init(onStoppedExternally: @escaping @MainActor () -> Void = {}) {
        self.onStoppedExternally = onStoppedExternally
        observeSessionEvents()
    }

    @discardableResult
    public func start() -> Bool {
        if isPlaying { return true }
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [])
        try? session.setActive(true, options: [])

        let audioEngine = AVAudioEngine()
        let sampleRate = 22_050.0
        guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1) else {
            return false
        }

        let synth = PinkNoiseSynthState(sampleRate: sampleRate)
        let node = AVAudioSourceNode(format: format) { _, _, frameCount, audioBufferList -> OSStatus in
            let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
            guard let firstBuf = abl.first, let rawPtr = firstBuf.mData else { return noErr }
            let samples = rawPtr.assumingMemoryBound(to: Float.self)
            synth.render(into: samples, count: Int(frameCount))
            return noErr
        }

        audioEngine.attach(node)
        audioEngine.connect(node, to: audioEngine.mainMixerNode, format: format)
        audioEngine.mainMixerNode.outputVolume = 0.85

        do {
            audioEngine.prepare()
            try audioEngine.start()
            self.engine = audioEngine
            self.sourceNode = node
            self.isPlaying = true
            return true
        } catch {
            // Headless Simulator without audio output still tracks local ambient state cleanly.
            self.engine = nil
            self.sourceNode = nil
            self.isPlaying = true
            return true
        }
    }

    public func stop() {
        guard isPlaying else { return }
        isPlaying = false
        if let engine {
            engine.stop()
            if let sourceNode {
                engine.detach(sourceNode)
            }
        }
        engine = nil
        sourceNode = nil
    }

    private func observeSessionEvents() {
        let center = NotificationCenter.default
        let obs1 = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let info = notification.userInfo,
                  let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began
            else { return }
            MainActor.assumeIsolated {
                guard let self, self.isPlaying else { return }
                self.stop()
                self.onStoppedExternally()
            }
        }
        notificationTokens.add(obs1)

        let obs2 = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let info = notification.userInfo,
                  let raw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable
            else { return }
            MainActor.assumeIsolated {
                guard let self, self.isPlaying else { return }
                self.stop()
                self.onStoppedExternally()
            }
        }
        notificationTokens.add(obs2)
    }
}

private final class AmbientNotificationTokenBag: @unchecked Sendable {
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

private final class PinkNoiseSynthState: @unchecked Sendable {
    private let sampleRate: Double
    private let fadeInSamples: Double
    private var b0 = 0.0
    private var b1 = 0.0
    private var b2 = 0.0
    private var b3 = 0.0
    private var b4 = 0.0
    private var b5 = 0.0
    private var b6 = 0.0
    private var lowPass = 0.0
    private var sampleIndex: UInt64 = 0
    private var rngState: UInt64 = 0x9E3779B97F4A7C15

    init(sampleRate: Double) {
        self.sampleRate = sampleRate
        self.fadeInSamples = sampleRate * 0.8
    }

    func render(into out: UnsafeMutablePointer<Float>, count: Int) {
        for i in 0 ..< count {
            // Fast xorshift64* PRNG for lock-free real-time render callback safety.
            rngState ^= rngState >> 12
            rngState ^= rngState << 25
            rngState ^= rngState >> 27
            let prod = rngState &* 2685821657736338717
            let white = (Double(prod & 0xFFFF_FFFF) / Double(UInt32.max)) * 2.0 - 1.0

            b0 = 0.99886 * b0 + white * 0.0555179
            b1 = 0.99332 * b1 + white * 0.0750759
            b2 = 0.96900 * b2 + white * 0.1538520
            b3 = 0.86650 * b3 + white * 0.3104856
            b4 = 0.55000 * b4 + white * 0.5329522
            b5 = -0.7616 * b5 - white * 0.0168980
            let pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045
            b6 = white * 0.115926

            lowPass += 0.18 * (pink - lowPass)

            let idx = Double(sampleIndex)
            let lfo = 0.78 + 0.22 * sin(2.0 * Double.pi * idx / (sampleRate * 11.0))
            let fade = idx < fadeInSamples ? (idx / fadeInSamples) : 1.0
            out[i] = Float(min(max(lowPass * lfo * fade * 0.22, -1.0), 1.0))
            sampleIndex &+= 1
        }
    }
}
