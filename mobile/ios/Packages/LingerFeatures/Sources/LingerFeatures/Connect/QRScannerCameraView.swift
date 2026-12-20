@preconcurrency import AVFoundation
import CoreImage
import LingerDomain
import SwiftUI
import UIKit
import Vision

public enum CameraPermissionState: Equatable, Sendable {
    case notDetermined
    case authorized
    case denied
    case unavailableOnDevice

    public static func current() -> CameraPermissionState {
        #if targetEnvironment(simulator)
        return .unavailableOnDevice
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            return .unavailableOnDevice
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return .authorized
        case .notDetermined:
            return .notDetermined
        case .denied, .restricted:
            return .denied
        @unknown default:
            return .denied
        }
        #endif
    }

    public static func requestAccess() async -> CameraPermissionState {
        #if targetEnvironment(simulator)
        return .unavailableOnDevice
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            return .unavailableOnDevice
        }
        let granted = await AVCaptureDevice.requestAccess(for: .video)
        return granted ? .authorized : .denied
        #endif
    }
}

/// Decodes a QR code string from an imported image using Apple Vision (`VNDetectBarcodesRequest`)
/// with a CoreImage (`CIDetectorTypeQRCode`) fallback for images without quiet zones or on Simulator.
public enum VisionQRImageDecoder {
    public static func decodeQRString(from imageData: Data) -> String? {
        guard let image = UIImage(data: imageData) else {
            return nil
        }

        if let cgImage = image.cgImage {
            let request = VNDetectBarcodesRequest()
            request.symbologies = [.qr]
            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            if let _ = try? handler.perform([request]),
               let found = request.results?
                   .compactMap(\.payloadStringValue)
                   .map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) })
                   .first(where: { !$0.isEmpty })
            {
                return found
            }
        }

        if let ciImage = CIImage(data: imageData),
           let detector = CIDetector(
               ofType: CIDetectorTypeQRCode,
               context: nil,
               options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
           )
        {
            for feature in detector.features(in: ciImage) {
                if let qr = feature as? CIQRCodeFeature,
                   let msg = qr.messageString?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !msg.isEmpty
                {
                    return msg
                }
            }
        }
        return nil
    }
}

/// Live `AVFoundation` QR scanner preview with torch support and cooldown-based anti-duplicate detection.
/// Automatically pauses when sheets are presented or the view is inactive, and degrades safely on simulators.
public struct QRScannerCameraView: UIViewRepresentable {
    public let isActive: Bool
    public let scanningEnabled: Bool
    public let torchEnabled: Bool
    public let onDetectedPayload: @MainActor (String) -> Void

    public init(
        isActive: Bool,
        scanningEnabled: Bool,
        torchEnabled: Bool,
        onDetectedPayload: @escaping @MainActor (String) -> Void
    ) {
        self.isActive = isActive
        self.scanningEnabled = scanningEnabled
        self.torchEnabled = torchEnabled
        self.onDetectedPayload = onDetectedPayload
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onDetectedPayload: onDetectedPayload)
    }

    public func makeUIView(context: Context) -> CameraPreviewContainerView {
        let view = CameraPreviewContainerView()
        context.coordinator.configureSessionIfNeeded(for: view)
        return view
    }

    public func updateUIView(_ uiView: CameraPreviewContainerView, context: Context) {
        context.coordinator.onDetectedPayload = onDetectedPayload
        context.coordinator.updateState(
            isActive: isActive,
            scanningEnabled: scanningEnabled,
            torchEnabled: torchEnabled
        )
    }

    public static func dismantleUIView(_ uiView: CameraPreviewContainerView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    public final class CameraPreviewContainerView: UIView {
        override public class var layerClass: AnyClass {
            AVCaptureVideoPreviewLayer.self
        }

        public var previewLayer: AVCaptureVideoPreviewLayer {
            layer as! AVCaptureVideoPreviewLayer
        }
    }

    public final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
        var onDetectedPayload: @MainActor (String) -> Void
        private let session = AVCaptureSession()
        private let sessionQueue = DispatchQueue(label: "dev.oldwinter.lingerx.qr.session", qos: .userInitiated)
        private let cooldown = QrScanCooldown()
        private var configured = false
        private var scanningEnabled = true
        private var activeDevice: AVCaptureDevice?

        init(onDetectedPayload: @escaping @MainActor (String) -> Void) {
            self.onDetectedPayload = onDetectedPayload
        }

        @MainActor
        func configureSessionIfNeeded(for previewView: CameraPreviewContainerView) {
            guard !configured else { return }
            configured = true
            previewView.previewLayer.session = session
            previewView.previewLayer.videoGravity = .resizeAspectFill

            let captureSession = session
            sessionQueue.async { [weak self] in
                guard let self else { return }
                guard let device = AVCaptureDevice.default(for: .video),
                      let input = try? AVCaptureDeviceInput(device: device)
                else { return }
                captureSession.beginConfiguration()
                if captureSession.canAddInput(input) {
                    captureSession.addInput(input)
                }
                let output = AVCaptureMetadataOutput()
                if captureSession.canAddOutput(output) {
                    captureSession.addOutput(output)
                    output.setMetadataObjectsDelegate(self, queue: self.sessionQueue)
                    if output.availableMetadataObjectTypes.contains(.qr) {
                        output.metadataObjectTypes = [.qr]
                    }
                }
                captureSession.commitConfiguration()
                self.activeDevice = device
            }
        }

        func updateState(isActive: Bool, scanningEnabled: Bool, torchEnabled: Bool) {
            let captureSession = session
            sessionQueue.async { [weak self] in
                guard let self else { return }
                self.scanningEnabled = scanningEnabled
                if isActive {
                    if !captureSession.isRunning {
                        captureSession.startRunning()
                    }
                    self.setTorch(enabled: torchEnabled)
                } else {
                    self.setTorch(enabled: false)
                    if captureSession.isRunning {
                        captureSession.stopRunning()
                    }
                }
            }
        }

        func teardown() {
            let captureSession = session
            sessionQueue.async { [weak self] in
                self?.scanningEnabled = false
                self?.setTorch(enabled: false)
                if captureSession.isRunning {
                    captureSession.stopRunning()
                }
            }
        }

        private func setTorch(enabled: Bool) {
            guard let device = activeDevice, device.hasTorch else { return }
            do {
                try device.lockForConfiguration()
                device.torchMode = enabled ? .on : .off
                device.unlockForConfiguration()
            } catch {
                // Best-effort torch control; ignore hardware lock errors.
            }
        }

        public func metadataOutput(
            _ output: AVCaptureMetadataOutput,
            didOutput metadataObjects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            guard scanningEnabled else { return }
            guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
                  readable.type == .qr,
                  let raw = readable.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else { return }

            let nowMs = Int64(CFAbsoluteTimeGetCurrent() * 1000.0)
            guard cooldown.shouldEmitPayload(raw, nowMs: nowMs) else { return }
            let callback = onDetectedPayload
            Task { @MainActor in
                callback(raw)
            }
        }
    }
}
