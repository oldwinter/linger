import Foundation
import os

/// Thread-safe native iOS HostBridge handler invoked synchronously from Go worker goroutines.
public final class HostBridgeRouter: Sendable {
    public typealias OpenURLHandler = @Sendable (String) -> Bool

    private let secretStore: any SecretStore
    private let appVersion: String
    private let versionCode: Int64
    private let cacheDir: String
    private let openURLHandler: OpenURLHandler
    private let prefsLock = OSAllocatedUnfairLock(initialState: [String: JSONValue]())
    private let callCounter = OSAllocatedUnfairLock(initialState: Int64(0))

    public init(
        secretStore: any SecretStore = KeychainSecretStore(),
        appVersion: String = "0.1.0",
        versionCode: Int64 = 1,
        cacheDir: String = NSTemporaryDirectory(),
        openURLHandler: @escaping OpenURLHandler = { _ in false }
    ) {
        self.secretStore = secretStore
        self.appVersion = appVersion
        self.versionCode = versionCode
        self.cacheDir = cacheDir
        self.openURLHandler = openURLHandler
    }

    public var totalCallsHandled: Int64 {
        callCounter.withLock { $0 }
    }

    public func handleRawRequest(_ data: Data) -> Data {
        callCounter.withLock { $0 += 1 }
        let response: HostCallResponseDTO
        do {
            let req = try CoreBridgeCodec.decoder.decode(HostCallRequestDTO.self, from: data)
            response = handle(req)
        } catch {
            response = HostCallResponseDTO(
                ok: false,
                code: "BAD_REQUEST",
                message: error.localizedDescription
            )
        }
        return (try? CoreBridgeCodec.encoder.encode(response))
            ?? Data(#"{"v":1,"ok":false,"code":"ENCODE_ERROR"}"#.utf8)
    }

    public func handle(_ req: HostCallRequestDTO) -> HostCallResponseDTO {
        let args = req.args ?? [:]
        let key = args["key"]?.stringValue ?? ""

        switch req.op {
        case "secrets.get":
            guard !key.isEmpty else {
                return HostCallResponseDTO(ok: false, code: "INVALID_ARGS", message: "key required")
            }
            do {
                guard let value = try secretStore.get(key: key) else {
                    return HostCallResponseDTO(ok: false, code: "NotFound", message: "secret not found")
                }
                return HostCallResponseDTO(
                    ok: true,
                    data: .object(["value_base64": .string(value.base64EncodedString())])
                )
            } catch {
                return HostCallResponseDTO(ok: false, code: "HOST_ERROR", message: error.localizedDescription)
            }

        case "secrets.set":
            guard !key.isEmpty,
                  let b64 = args["value_base64"]?.stringValue,
                  let decoded = Data(base64Encoded: b64)
            else {
                return HostCallResponseDTO(ok: false, code: "INVALID_ARGS", message: "key and value_base64 required")
            }
            do {
                try secretStore.set(key: key, value: decoded)
                return HostCallResponseDTO(ok: true)
            } catch {
                return HostCallResponseDTO(ok: false, code: "HOST_ERROR", message: error.localizedDescription)
            }

        case "secrets.delete":
            guard !key.isEmpty else {
                return HostCallResponseDTO(ok: false, code: "INVALID_ARGS", message: "key required")
            }
            do {
                try secretStore.delete(key: key)
                return HostCallResponseDTO(ok: true)
            } catch {
                return HostCallResponseDTO(ok: false, code: "HOST_ERROR", message: error.localizedDescription)
            }

        case "prefs.get":
            let stored = prefsLock.withLock { $0[key] }
            if let stored {
                return HostCallResponseDTO(
                    ok: true,
                    data: .object(["found": .bool(true), "value": stored])
                )
            }
            return HostCallResponseDTO(ok: true, data: .object(["found": .bool(false)]))

        case "prefs.set":
            guard !key.isEmpty, let value = args["value"] else {
                return HostCallResponseDTO(ok: false, code: "INVALID_ARGS", message: "key and value required")
            }
            prefsLock.withLock { $0[key] = value }
            return HostCallResponseDTO(ok: true)

        case "prefs.delete":
            prefsLock.withLock { _ = $0.removeValue(forKey: key) }
            return HostCallResponseDTO(ok: true)

        case "updater.appInfo":
            return HostCallResponseDTO(
                ok: true,
                data: .object([
                    "version_name": .string(appVersion),
                    "version_code": .integer(versionCode),
                    "primary_abi": .string("ios-arm64"),
                    "supported_abis": .array([.string("ios-arm64")]),
                    "can_install_packages": .bool(false),
                    "can_self_install": .bool(false),
                    "cache_dir": .string(cacheDir),
                    "voice_native_libs_bundled": .bool(true),
                    "build_profile": .string("offline-full"),
                ])
            )

        case "updater.canInstall":
            return HostCallResponseDTO(ok: true, data: .object(["can_install_packages": .bool(false)]))

        case "updater.openUnknownSources", "updater.installApk", "notify.androidProgress":
            return HostCallResponseDTO(ok: false, code: "Unsupported", message: "Not applicable on iOS")

        case "shell.openUrl":
            let url = args["url"]?.stringValue ?? ""
            if url.hasPrefix("https://"), openURLHandler(url) {
                return HostCallResponseDTO(ok: true)
            }
            return HostCallResponseDTO(ok: false, code: "Unsupported", message: "URL launch declined")

        case "push.configure", "push.register":
            return HostCallResponseDTO(ok: false, code: "Unsupported", message: "APNs wiring scheduled in Wave 9")

        default:
            return HostCallResponseDTO(ok: false, code: "Unsupported", message: "Unhandled host op: \(req.op)")
        }
    }
}
