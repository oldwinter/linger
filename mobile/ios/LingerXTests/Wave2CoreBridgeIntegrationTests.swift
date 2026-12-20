import CoreImage
import Foundation
import LingerCoreBridge
import LingerDomain
import LingerFeatures
import UIKit
import XCTest

final class Wave2CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave2-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    private func generateQRCodePNG(text: String) -> Data? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let context = CIContext()
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        let qrSize = CGSize(width: cgImage.width, height: cgImage.height)
        let pad: CGFloat = 32
        let canvasSize = CGSize(width: qrSize.width + pad * 2, height: qrSize.height + pad * 2)
        let renderer = UIGraphicsImageRenderer(size: canvasSize)
        let paddedImage = renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: canvasSize))
            ctx.cgContext.interpolationQuality = .none
            UIImage(cgImage: cgImage).draw(in: CGRect(origin: CGPoint(x: pad, y: pad), size: qrSize))
        }
        return paddedImage.pngData()
    }

    func testRealGoCoreBiometricLifecycleDeepLinksDiagnosticsAndQRImageDecode() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let secrets = InMemorySecretStore()
        let router = HostBridgeRouter(
            secretStore: secrets,
            appVersion: "0.1.0-wave2",
            versionCode: 2,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)

        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave2",
            versionCode: 2,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: false
        ))
        defer {
            Task { _ = await runtime.stop() }
        }

        // 1. Unpaired cold start must be disconnected with zero hosts (Android #620 parity).
        let bootSnap = await runtime.snapshot(scopes: ["core", "hosts", "settings", "diagnostics"])
        XCTAssertTrue(bootSnap.ok)
        let bootCore = try XCTUnwrap(bootSnap.decodeScope(CoreScopeDTO.self, forKey: "core"))
        XCTAssertFalse(bootCore.demoMode)
        XCTAssertEqual(bootCore.phase, "disconnected")
        let bootHosts = try XCTUnwrap(bootSnap.decodeScope([HostProfileDTO].self, forKey: "hosts"))
        XCTAssertTrue(bootHosts.isEmpty)
        let bootDiag = try XCTUnwrap(bootSnap.decodeScope(DiagnosticsScopeDTO.self, forKey: "diagnostics"))
        XCTAssertFalse(bootDiag.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        // 2. Real Go biometric preference + suspend auto-lock + unlock transition.
        let enableBio = await runtime.dispatch(type: "prefs.setBiometric", payload: .object(["enabled": .bool(true)]))
        XCTAssertTrue(enableBio.ok)
        let suspendResp = await runtime.dispatch(type: "lifecycle.setSuspended", payload: .object(["suspended": .bool(true)]))
        XCTAssertTrue(suspendResp.ok)
        let lockedSnap = await runtime.snapshot(scopes: ["core"])
        let lockedCore = try XCTUnwrap(lockedSnap.decodeScope(CoreScopeDTO.self, forKey: "core"))
        XCTAssertTrue(lockedCore.prefs.biometricLock)
        XCTAssertTrue(lockedCore.biometricLocked)

        let unlockResp = await runtime.dispatch(type: "lifecycle.setBiometricLocked", payload: .object(["locked": .bool(false)]))
        XCTAssertTrue(unlockResp.ok)
        let unlockedSnap = await runtime.snapshot(scopes: ["core"])
        let unlockedCore = try XCTUnwrap(unlockedSnap.decodeScope(CoreScopeDTO.self, forKey: "core"))
        XCTAssertFalse(unlockedCore.biometricLocked)

        // 3. Real Go lifecycle.openUrl + consumePendingPairUri AND real PNG QR decode via BOTH Vision and Go qr.decodeImage!
        let sampleKey = PairUriPreviewParser.base64UrlEncode(Data((0 ..< 32).map { UInt8(0xC0 + $0) }))
        let relayJson = #"{"v":1,"name":"Wave2 Studio Mac","host_key":"\#(sampleKey)","invite":"inv_wave2_999","relays":[{"id":"r1","url":"wss://relay.lingerx.cloud/ws"}]}"#
        let relayUri = "lingerx://pair?d=\(PairUriPreviewParser.base64UrlEncode(Data(relayJson.utf8)))"

        let openResp = await runtime.dispatch(type: "lifecycle.openUrl", payload: .object(["url": .string(relayUri)]))
        XCTAssertTrue(openResp.ok, "Expected Go lifecycle.openUrl ok, got: \(openResp.message ?? "nil")")
        let consumedResp = await runtime.dispatch(type: "lifecycle.consumePendingPairUri")
        XCTAssertTrue(consumedResp.ok)
        XCTAssertEqual(consumedResp.data?.objectValue?["uri"]?.stringValue, relayUri)

        // Generate a real QR PNG image and verify BOTH VisionQRImageDecoder and Go qr.decodeImage parse it cleanly.
        let pngData = try XCTUnwrap(generateQRCodePNG(text: relayUri))
        XCTAssertEqual(VisionQRImageDecoder.decodeQRString(from: pngData), relayUri)

        let goQrResp = await runtime.dispatch(
            type: "qr.decodeImage",
            payload: .object(["image_base64": .string(pngData.base64EncodedString())])
        )
        XCTAssertTrue(goQrResp.ok, "Expected Go qr.decodeImage ok, got: \(goQrResp.message ?? "nil")")
        let qrDto = try XCTUnwrap(try goQrResp.data?.decode(QrDecodeResultDTO.self))
        XCTAssertTrue(qrDto.found)
        XCTAssertTrue(qrDto.isPairingUri)
        XCTAssertTrue(qrDto.isRelayPairing)
        XCTAssertEqual(qrDto.text, relayUri)
        XCTAssertEqual(qrDto.hostName, "Wave2 Studio Mac")

        // 4. Malformed pairing URI rejected cleanly by Go core with zero leaked buffers.
        let badPairResp = await runtime.dispatch(
            type: "pair.withUri",
            payload: .object(["uri": .string("lingerx://pair?v=1&host=bad"), "allow_plain_http": .bool(false)])
        )
        XCTAssertFalse(badPairResp.ok)

        let diag = await runtime.diagnostics()
        XCTAssertEqual(diag.freedBufferCount, diag.dispatchCount + diag.snapshotCount)

        let rc = await runtime.stop()
        XCTAssertEqual(rc, 0)
    }
}
