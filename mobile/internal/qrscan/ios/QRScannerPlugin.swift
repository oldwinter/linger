import AVFoundation
import Foundation
import UIKit

private final class QRScannerPreviewView: UIView, AVCaptureMetadataOutputObjectsDelegate {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

    let id: Int
    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "dev.oldwinter.lingerx.qrscanner.session")
    private let metadataQueue = DispatchQueue(label: "dev.oldwinter.lingerx.qrscanner.metadata")
    private let stateLock = NSLock()

    private var device: AVCaptureDevice?
    private var disposed = false
    private var paused = false
    private var lastDecodedText = ""
    private var lastDecodedAt: TimeInterval = 0

    init(id: Int) {
        self.id = id
        super.init(frame: .zero)
        backgroundColor = .black
        if let previewLayer = layer as? AVCaptureVideoPreviewLayer {
            previewLayer.session = session
            previewLayer.videoGravity = .resizeAspectFill
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        updateVideoOrientation()
    }

    private func updateVideoOrientation() {
        guard let previewLayer = layer as? AVCaptureVideoPreviewLayer,
              let connection = previewLayer.connection,
              connection.isVideoOrientationSupported else { return }
        let orientation = window?.windowScene?.interfaceOrientation ?? .portrait
        switch orientation {
        case .landscapeLeft:
            connection.videoOrientation = .landscapeLeft
        case .landscapeRight:
            connection.videoOrientation = .landscapeRight
        case .portraitUpsideDown:
            connection.videoOrientation = .portraitUpsideDown
        default:
            connection.videoOrientation = .portrait
        }
    }

    func start(front: Bool) {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureAndRun(front: front)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard let self else { return }
                if self.isDisposed() { return }
                if !granted {
                    PluginHost.emit("linger_qr_scanner", "permission_denied", [
                        "id": self.id,
                        "message": "Camera permission denied"
                    ])
                    return
                }
                self.configureAndRun(front: front)
            }
        default:
            PluginHost.emit("linger_qr_scanner", "permission_denied", [
                "id": id,
                "message": "Camera permission denied"
            ])
        }
    }

    private func configureAndRun(front: Bool) {
        sessionQueue.async { [weak self] in
            guard let self, !self.isDisposed() else { return }
            let preferredPos: AVCaptureDevice.Position = front ? .front : .back
            let fallbackPos: AVCaptureDevice.Position = front ? .back : .front
            let selected = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: preferredPos)
                ?? AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: fallbackPos)
                ?? AVCaptureDevice.default(for: .video)

            guard let captureDevice = selected else {
                PluginHost.emit("linger_qr_scanner", "error", [
                    "id": self.id,
                    "code": "NoCamera",
                    "message": "No camera device available"
                ])
                return
            }

            do {
                let input = try AVCaptureDeviceInput(device: captureDevice)
                self.session.beginConfiguration()
                if self.session.canSetSessionPreset(.high) {
                    self.session.sessionPreset = .high
                }
                if self.session.canAddInput(input) {
                    self.session.addInput(input)
                } else {
                    self.session.commitConfiguration()
                    PluginHost.emit("linger_qr_scanner", "error", [
                        "id": self.id,
                        "code": "InputFailed",
                        "message": "Unable to attach camera input"
                    ])
                    return
                }

                let metadataOutput = AVCaptureMetadataOutput()
                if self.session.canAddOutput(metadataOutput) {
                    self.session.addOutput(metadataOutput)
                    metadataOutput.setMetadataObjectsDelegate(self, queue: self.metadataQueue)
                    if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
                        metadataOutput.metadataObjectTypes = [.qr]
                    }
                } else {
                    self.session.commitConfiguration()
                    PluginHost.emit("linger_qr_scanner", "error", [
                        "id": self.id,
                        "code": "OutputFailed",
                        "message": "Unable to attach QR metadata output"
                    ])
                    return
                }
                self.session.commitConfiguration()

                if captureDevice.isFocusModeSupported(.continuousAutoFocus) {
                    try? captureDevice.lockForConfiguration()
                    captureDevice.focusMode = .continuousAutoFocus
                    captureDevice.unlockForConfiguration()
                }

                self.stateLock.lock()
                let alreadyDisposed = self.disposed
                if !alreadyDisposed {
                    self.device = captureDevice
                }
                self.stateLock.unlock()

                if alreadyDisposed {
                    return
                }

                self.session.startRunning()
                DispatchQueue.main.async { [weak self] in
                    self?.updateVideoOrientation()
                }
                PluginHost.emit("linger_qr_scanner", "ready", [
                    "id": self.id,
                    "hasTorch": captureDevice.hasTorch
                ])
            } catch {
                PluginHost.emit("linger_qr_scanner", "error", [
                    "id": self.id,
                    "code": "ConfigureFailed",
                    "message": error.localizedDescription
                ])
            }
        }
    }

    func setTorch(_ on: Bool, reply: @escaping PluginReply) {
        sessionQueue.async { [weak self] in
            guard let self, !self.isDisposed() else {
                reply(.failure(PluginFailure("NoView", "Scanner session is closed")))
                return
            }
            self.stateLock.lock()
            let dev = self.device
            self.stateLock.unlock()
            guard let captureDevice = dev, captureDevice.hasTorch else {
                reply(.failure(PluginFailure("Unsupported", "Camera torch is not available")))
                return
            }
            do {
                try captureDevice.lockForConfiguration()
                captureDevice.torchMode = on ? .on : .off
                captureDevice.unlockForConfiguration()
                reply(.success(["on": on]))
            } catch {
                reply(.failure(PluginFailure("Failed", error.localizedDescription)))
            }
        }
    }

    func setPaused(_ value: Bool) {
        stateLock.lock()
        paused = value
        stateLock.unlock()
    }

    func stop() {
        stateLock.lock()
        disposed = true
        paused = true
        let dev = device
        device = nil
        stateLock.unlock()

        sessionQueue.async { [weak self] in
            if let captureDevice = dev, captureDevice.hasTorch {
                try? captureDevice.lockForConfiguration()
                if captureDevice.torchMode != .off {
                    captureDevice.torchMode = .off
                }
                captureDevice.unlockForConfiguration()
            }
            guard let self else { return }
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    private func isDisposed() -> Bool {
        stateLock.lock()
        let v = disposed
        stateLock.unlock()
        return v
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        stateLock.lock()
        let skip = disposed || paused
        stateLock.unlock()
        if skip { return }

        for obj in metadataObjects {
            guard let readable = obj as? AVMetadataMachineReadableCodeObject,
                  readable.type == .qr,
                  let text = readable.stringValue,
                  !text.isEmpty else { continue }

            let now = CACurrentMediaTime()
            stateLock.lock()
            let duplicate = (text == lastDecodedText) && (now - lastDecodedAt < 1.0)
            if !duplicate {
                lastDecodedText = text
                lastDecodedAt = now
            }
            stateLock.unlock()
            if duplicate { return }

            PluginHost.emit("linger_qr_scanner", "qr", [
                "id": id,
                "text": text
            ])
            return
        }
    }
}

/// Native iOS AVFoundation live preview + hardware QR metadata scanner plugin for LingerX Mobile.
final class QRScannerPlugin: MyGoPlugin {
    private let viewsLock = NSLock()
    private var views: [Int: QRScannerPreviewView] = [:]

    init() {
        PluginHost.registerView("linger_qr_scanner") { [weak self] id, args in
            let view = QRScannerPreviewView(id: id)
            if let self {
                self.viewsLock.lock()
                self.views[id] = view
                self.viewsLock.unlock()
            }
            view.start(front: args["front"] as? Bool ?? false)
            return view
        }
    }

    func call(_ method: String, _ args: [String: Any], _ reply: @escaping PluginReply) {
        guard let id = args["id"] as? Int else {
            return reply(.failure(PluginFailure("InvalidArgs", "Missing scanner view id")))
        }
        viewsLock.lock()
        let view = views[id]
        if method == "dispose" {
            views[id] = nil
        }
        viewsLock.unlock()
        guard let view else {
            if method == "dispose" {
                return reply(.success(nil))
            }
            return reply(.failure(PluginFailure("NoView", "No active QR scanner view for id \(id)")))
        }
        switch method {
        case "setTorch":
            let on = args["on"] as? Bool ?? false
            view.setTorch(on, reply: reply)
        case "setPaused":
            let paused = args["paused"] as? Bool ?? false
            view.setPaused(paused)
            reply(.success(nil))
        case "dispose":
            view.stop()
            reply(.success(nil))
        default:
            reply(.failure(PluginFailure("NoMethod", method)))
        }
    }
}
