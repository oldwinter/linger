import AVFoundation
import Foundation
import LingerDomain

public struct RecordedQuickTalkClip: Equatable, Sendable {
    public let url: URL
    public let durationMs: Int64
    public let pcmBytes: Int

    public init(url: URL, durationMs: Int64, pcmBytes: Int) {
        self.url = url
        self.durationMs = durationMs
        self.pcmBytes = pcmBytes
    }
}

/// Captures 16 kHz mono 16-bit PCM via `AVAudioEngine` and writes a canonical RIFF/WAVE file
/// strictly inside `<cacheDir>/linger-core/quicktalk/` (matching Go `corebridge`'s confined
/// `cache_dir` upload roots), capped at 60 seconds with RMS metering and safe idempotent teardown.
@MainActor
public final class QuickTalkAudioRecorder {
    public private(set) var isRecording: Bool = false

    private let cacheDirProvider: () -> String
    private var engine: AVAudioEngine?
    private var fileHandle: FileHandle?
    private var outputURL: URL?
    private var startedAt: Date?
    private var pcmByteCount: Int = 0
    private var simulatedTask: Task<Void, Never>?
    private var isSimulatedDemoCapture = false
    private var onAutoStoppedHandler: ((RecordedQuickTalkClip?) -> Void)?

    public init(cacheDirProvider: @escaping () -> String) {
        self.cacheDirProvider = cacheDirProvider
    }

    /// Starts real microphone capture (or deterministic synthetic WAV capture in demo/headless Simulator).
    public func start(
        useDemoSynthesis: Bool,
        onProgress: @escaping @MainActor (Int64, Float) -> Void,
        onAutoStopped: @escaping @MainActor (RecordedQuickTalkClip?) -> Void,
        onError: @escaping @MainActor (String) -> Void
    ) -> Bool {
        guard !isRecording else { return false }
        let stagingDir = stagingDirectoryURL()
        do {
            try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        } catch {
            onError(error.localizedDescription)
            return false
        }
        pruneOldStagingFiles(in: stagingDir, keepCount: 4)

        let dstURL = stagingDir.appendingPathComponent("qt_\(Int64(Date().timeIntervalSince1970 * 1000)).wav")
        self.onAutoStoppedHandler = onAutoStopped

        if useDemoSynthesis {
            return startDemoSynthesisCapture(dstURL: dstURL, onProgress: onProgress, onAutoStopped: onAutoStopped, onError: onError)
        }

        let audioEngine = AVAudioEngine()
        let inputNode = audioEngine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            return startDemoSynthesisCapture(dstURL: dstURL, onProgress: onProgress, onAutoStopped: onAutoStopped, onError: onError)
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: Double(WAVHeaderCodec.sampleRate),
            channels: AVAudioChannelCount(WAVHeaderCodec.channels),
            interleaved: true
        ), let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            onError("Unable to configure 16 kHz mono audio converter")
            return false
        }

        do {
            let emptyHeader = WAVHeaderCodec.buildWavHeaderBytes(pcmDataBytes: 0)
            try emptyHeader.write(to: dstURL, options: .atomic)
            let handle = try FileHandle(forWritingTo: dstURL)
            try handle.seekToEnd()
            self.fileHandle = handle
            self.outputURL = dstURL
            self.pcmByteCount = 0
            self.startedAt = Date()
            self.isSimulatedDemoCapture = false
        } catch {
            try? FileManager.default.removeItem(at: dstURL)
            onError(error.localizedDescription)
            return false
        }

        let maxPcmBytes = Int(WAVHeaderCodec.maxDurationMs / 1000) * WAVHeaderCodec.sampleRate * 2
        let captureState = AudioCaptureWriterBox(
            handle: fileHandle!,
            converter: converter,
            targetFormat: targetFormat,
            maxPcmBytes: maxPcmBytes,
            startedAt: Date()
        )

        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            let step = captureState.append(buffer: buffer)
            guard let step else { return }
            Task { @MainActor [weak self] in
                guard let self, self.isRecording else { return }
                self.pcmByteCount = step.totalBytes
                onProgress(step.elapsedMs, step.rmsLevel)
                if step.hitLimit {
                    let clip = self.stop()
                    onAutoStopped(clip)
                }
            }
        }

        do {
            audioEngine.prepare()
            try audioEngine.start()
            self.engine = audioEngine
            self.isRecording = true
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            try? fileHandle?.close()
            fileHandle = nil
            try? FileManager.default.removeItem(at: dstURL)
            outputURL = nil
            onError(error.localizedDescription)
            return false
        }
    }

    public func stop() -> RecordedQuickTalkClip? {
        guard isRecording else { return nil }
        isRecording = false
        simulatedTask?.cancel()
        simulatedTask = nil

        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            self.engine = nil
        }

        let handle = fileHandle
        fileHandle = nil
        try? handle?.synchronize()
        try? handle?.close()

        guard let dstURL = outputURL else { return nil }
        outputURL = nil

        if isSimulatedDemoCapture {
            isSimulatedDemoCapture = false
            let elapsedMs = max(900, Int64((Date().timeIntervalSince(startedAt ?? Date())) * 1000))
            let cappedMs = min(elapsedMs, 4_000)
            let sampleCount = Int(cappedMs) * WAVHeaderCodec.sampleRate / 1000
            let pcmBytes = sampleCount * 2
            var data = WAVHeaderCodec.buildWavHeaderBytes(pcmDataBytes: pcmBytes)
            var pcm = Data(capacity: pcmBytes)
            for i in 0 ..< sampleCount {
                let t = Double(i) / Double(WAVHeaderCodec.sampleRate)
                let env = sin(Double.pi * Double(i) / Double(max(1, sampleCount)))
                let s = Int16((sin(2 * Double.pi * 440.0 * t) * 4200.0 * env).rounded())
                var le = s.littleEndian
                withUnsafeBytes(of: &le) { pcm.append(contentsOf: $0) }
            }
            data.append(pcm)
            do {
                try data.write(to: dstURL, options: .atomic)
                return RecordedQuickTalkClip(url: dstURL, durationMs: cappedMs, pcmBytes: pcmBytes)
            } catch {
                try? FileManager.default.removeItem(at: dstURL)
                return nil
            }
        }

        return finalizeWavFile(url: dstURL, pcmBytes: pcmByteCount)
    }

    public func cancel() {
        isRecording = false
        simulatedTask?.cancel()
        simulatedTask = nil
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            self.engine = nil
        }
        try? fileHandle?.close()
        fileHandle = nil
        if let url = outputURL {
            try? FileManager.default.removeItem(at: url)
        }
        outputURL = nil
        pcmByteCount = 0
        isSimulatedDemoCapture = false
    }

    private func startDemoSynthesisCapture(
        dstURL: URL,
        onProgress: @escaping @MainActor (Int64, Float) -> Void,
        onAutoStopped: @escaping @MainActor (RecordedQuickTalkClip?) -> Void,
        onError: @escaping @MainActor (String) -> Void
    ) -> Bool {
        isRecording = true
        isSimulatedDemoCapture = true
        outputURL = dstURL
        startedAt = Date()
        pcmByteCount = 0

        simulatedTask = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(90))
                guard !Task.isCancelled, let self, self.isRecording else { break }
                tick += 1
                let elapsedMs = Int64(Date().timeIntervalSince(self.startedAt ?? Date()) * 1000)
                let wave = Float(0.28 + 0.52 * abs(sin(Double(tick) * 0.48)))
                onProgress(elapsedMs, wave)
                if elapsedMs >= WAVHeaderCodec.maxDurationMs {
                    let clip = self.stop()
                    onAutoStopped(clip)
                    break
                }
            }
        }
        return true
    }

    private func finalizeWavFile(url: URL, pcmBytes: Int) -> RecordedQuickTalkClip? {
        guard pcmBytes > 0, FileManager.default.fileExists(atPath: url.path) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        do {
            let fh = try FileHandle(forUpdating: url)
            defer { try? fh.close() }
            try fh.seek(toOffset: 0)
            try fh.write(contentsOf: WAVHeaderCodec.buildWavHeaderBytes(pcmDataBytes: pcmBytes))
            let durationMs = max(1, Int64(pcmBytes) * 1000 / Int64(WAVHeaderCodec.sampleRate * 2))
            return RecordedQuickTalkClip(url: url, durationMs: durationMs, pcmBytes: pcmBytes)
        } catch {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
    }

    private func stagingDirectoryURL() -> URL {
        let base = cacheDirProvider().trimmingCharacters(in: .whitespacesAndNewlines)
        let rootURL: URL
        if !base.isEmpty {
            rootURL = URL(fileURLWithPath: base, isDirectory: true)
        } else {
            rootURL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
        }
        return rootURL.appendingPathComponent("quicktalk", isDirectory: true)
    }

    private func pruneOldStagingFiles(in dir: URL, keepCount: Int) {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: .skipsHiddenFiles
        ) else { return }
        let wavs = urls
            .filter { $0.lastPathComponent.hasPrefix("qt_") && $0.pathExtension == "wav" }
            .sorted { lhs, rhs in
                let lDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                let rDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return lDate > rDate
            }
        for stale in wavs.dropFirst(keepCount) {
            try? FileManager.default.removeItem(at: stale)
        }
    }
}

private struct AudioTapStepResult: Sendable {
    let totalBytes: Int
    let elapsedMs: Int64
    let rmsLevel: Float
    let hitLimit: Bool
}

private final class AudioCaptureWriterBox: @unchecked Sendable {
    private let lock = NSLock()
    private let handle: FileHandle
    private let converter: AVAudioConverter
    private let targetFormat: AVAudioFormat
    private let maxPcmBytes: Int
    private let startedAt: Date
    private var bytesWritten: Int = 0
    private var lastProgressTime: TimeInterval = 0

    init(
        handle: FileHandle,
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat,
        maxPcmBytes: Int,
        startedAt: Date
    ) {
        self.handle = handle
        self.converter = converter
        self.targetFormat = targetFormat
        self.maxPcmBytes = maxPcmBytes
        self.startedAt = startedAt
    }

    func append(buffer: AVAudioPCMBuffer) -> AudioTapStepResult? {
        lock.lock()
        defer { lock.unlock() }

        let ratio = targetFormat.sampleRate / max(1.0, buffer.format.sampleRate)
        let outFrames = AVAudioFrameCount(max(64, Int(Double(buffer.frameLength) * ratio) + 32))
        guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outFrames) else {
            return nil
        }

        final class InputProviderState: @unchecked Sendable {
            var consumed = false
        }
        let providerState = InputProviderState()
        var convErr: NSError?
        converter.convert(to: converted, error: &convErr) { _, outStatus in
            if providerState.consumed {
                outStatus.pointee = .noDataNow
                return nil
            }
            providerState.consumed = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard convErr == nil, converted.frameLength > 0, let int16Ptr = converted.int16ChannelData else {
            return nil
        }

        let rawCount = Int(converted.frameLength) * 2
        let allowed = min(rawCount, maxPcmBytes - bytesWritten)
        guard allowed > 0 else { return nil }

        let chunk = Data(bytes: int16Ptr[0], count: allowed)
        try? handle.write(contentsOf: chunk)
        bytesWritten += allowed

        let now = Date().timeIntervalSinceReferenceDate
        let elapsedMs = max(0, Int64(Date().timeIntervalSince(startedAt) * 1000))
        let hitLimit = bytesWritten >= maxPcmBytes || elapsedMs >= WAVHeaderCodec.maxDurationMs
        if !hitLimit && (now - lastProgressTime) < 0.08 {
            return nil
        }
        lastProgressTime = now
        let rms = WAVHeaderCodec.computePcm16RmsLevel(chunk)
        return AudioTapStepResult(totalBytes: bytesWritten, elapsedMs: elapsedMs, rmsLevel: rms, hitLimit: hitLimit)
    }
}
