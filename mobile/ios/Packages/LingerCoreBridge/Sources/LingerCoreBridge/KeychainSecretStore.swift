import Foundation
import os
import Security

public protocol SecretStore: Sendable {
    func get(key: String) throws -> Data?
    func set(key: String, value: Data) throws
    func delete(key: String) throws
    func deleteByPrefix(_ prefix: String) throws
    func clearAll() throws
}

public extension SecretStore {
    func deleteByPrefix(_ prefix: String) throws {}
    func clearAll() throws {}
}

public enum SecretStoreError: Error, Equatable, Sendable {
    case osStatus(Int32)
}

/// Hardware-backed iOS Keychain secret store (zero iCloud sync, device-only).
/// Never stores credentials, tokens, or private drafts in `UserDefaults`.
///
/// On unsigned iOS Simulator builds (`CODE_SIGNING_ALLOWED=NO`), Apple's Keychain returns
/// `errSecMissingEntitlement` (`-34018`). In that Simulator-only case, falls back to a
/// `0600` app-private, backup-excluded Data Protection file store under Application Support.
public final class KeychainSecretStore: SecretStore, Sendable {
    public let service: String
    #if targetEnvironment(simulator)
    private let simFallbackLock = OSAllocatedUnfairLock(initialState: ())
    #endif

    public init(service: String = "dev.oldwinter.lingerx.ios.secrets") {
        self.service = service
    }

    public func get(key: String) throws -> Data? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: key,
            kSecReturnData: true,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            return try simFallbackRead()[key]
        }
        #endif
        guard status == errSecSuccess else {
            throw SecretStoreError.osStatus(status)
        }
        return result as? Data
    }

    public func set(key: String, value: Data) throws {
        let baseQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: key,
        ]
        let updateAttributes: [CFString: Any] = [
            kSecValueData: value,
            kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, updateAttributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        #if targetEnvironment(simulator)
        if updateStatus == errSecMissingEntitlement {
            try simFallbackMutate { $0[key] = value }
            return
        }
        #endif
        if updateStatus != errSecItemNotFound {
            throw SecretStoreError.osStatus(updateStatus)
        }
        var addQuery = baseQuery
        addQuery[kSecValueData] = value
        addQuery[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        #if targetEnvironment(simulator)
        if addStatus == errSecMissingEntitlement {
            try simFallbackMutate { $0[key] = value }
            return
        }
        #endif
        guard addStatus == errSecSuccess else {
            throw SecretStoreError.osStatus(addStatus)
        }
    }

    public func delete(key: String) throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecAttrAccount: key,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            try simFallbackMutate { _ = $0.removeValue(forKey: key) }
            return
        }
        #endif
        throw SecretStoreError.osStatus(status)
    }

    public func deleteByPrefix(_ prefix: String) throws {
        guard !prefix.isEmpty else { return }
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
            kSecReturnAttributes: true,
            kSecMatchLimit: kSecMatchLimitAll,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            try simFallbackMutate { dict in
                dict = dict.filter { !$0.key.hasPrefix(prefix) }
            }
            return
        }
        #endif
        guard status == errSecSuccess else {
            throw SecretStoreError.osStatus(status)
        }
        guard let items = result as? [[CFString: Any]] else {
            return
        }
        for item in items {
            if let account = item[kSecAttrAccount] as? String, account.hasPrefix(prefix) {
                try delete(key: account)
            }
        }
    }

    public func clearAll() throws {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            try simFallbackMutate { $0.removeAll() }
            return
        }
        #endif
        throw SecretStoreError.osStatus(status)
    }

    #if targetEnvironment(simulator)
    private func simFallbackURL() -> URL {
        let fm = FileManager.default
        let base = (try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? fm.temporaryDirectory
        var dir = base.appendingPathComponent("linger-keychain-sim", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dir.setResourceValues(values)
        let safeFile = service.replacingOccurrences(of: "/", with: "_")
        return dir.appendingPathComponent("\(safeFile).json")
    }

    private func simFallbackRead() throws -> [String: Data] {
        simFallbackLock.withLock { _ in
            let url = simFallbackURL()
            guard let raw = try? Data(contentsOf: url),
                  let decoded = try? JSONDecoder().decode([String: Data].self, from: raw)
            else {
                return [:]
            }
            return decoded
        }
    }

    private func simFallbackMutate(_ transform: @Sendable (inout [String: Data]) -> Void) throws {
        try simFallbackLock.withLock { _ in
            let url = simFallbackURL()
            var dict: [String: Data]
            if let raw = try? Data(contentsOf: url),
               let decoded = try? JSONDecoder().decode([String: Data].self, from: raw)
            {
                dict = decoded
            } else {
                dict = [:]
            }
            transform(&dict)
            if dict.isEmpty {
                try? FileManager.default.removeItem(at: url)
                return
            }
            let encoded = try JSONEncoder().encode(dict)
            try encoded.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        }
    }
    #endif
}

/// Thread-safe in-memory secret store for deterministic unit tests and previews.
public final class InMemorySecretStore: SecretStore, Sendable {
    private let storage = OSAllocatedUnfairLock(initialState: [String: Data]())

    public init() {}

    public func get(key: String) throws -> Data? {
        storage.withLock { $0[key] }
    }

    public func set(key: String, value: Data) throws {
        storage.withLock { $0[key] = value }
    }

    public func delete(key: String) throws {
        storage.withLock { _ = $0.removeValue(forKey: key) }
    }

    public func deleteByPrefix(_ prefix: String) throws {
        guard !prefix.isEmpty else { return }
        storage.withLock { dict in
            dict = dict.filter { !$0.key.hasPrefix(prefix) }
        }
    }

    public func clearAll() throws {
        storage.withLock { $0.removeAll() }
    }

    public func allKeys() -> Set<String> {
        storage.withLock { Set($0.keys) }
    }
}
