import Foundation
import os
import Security

public protocol SecretStore: Sendable {
    func get(key: String) throws -> Data?
    func set(key: String, value: Data) throws
    func delete(key: String) throws
}

public enum SecretStoreError: Error, Equatable, Sendable {
    case osStatus(Int32)
}

/// Hardware-backed iOS Keychain secret store (zero iCloud sync, device-only).
public final class KeychainSecretStore: SecretStore, Sendable {
    private let service: String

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
        if updateStatus != errSecItemNotFound {
            throw SecretStoreError.osStatus(updateStatus)
        }
        var addQuery = baseQuery
        addQuery[kSecValueData] = value
        addQuery[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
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
        throw SecretStoreError.osStatus(status)
    }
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
}
