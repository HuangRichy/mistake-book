import Foundation
import Security

/// Hardware-backed Keychain storage for sensitive credentials and signing session tokens.
/// Never logs or persists plaintext secrets to disk or UserDefaults.
public final class KeychainVault: @unchecked Sendable {
    public static let shared = KeychainVault()

    public enum SecretKey: String, CaseIterable, Sendable {
        case geminiApiKey
        case openaiApiKey
        case webdavPassword
        case supabaseAnonKey
        case appleId
        case appleSession
    }

    private let primaryService = "com.local.mistakebook.native.vault"
    private let rawService = "com.local.mistakebook.native.signer"
    private let lock = NSLock()

    private init() {}

    public func get(_ key: SecretKey) -> String? {
        read(service: primaryService, account: key.rawValue)
    }

    @discardableResult
    public func set(_ value: String, for key: SecretKey) -> Bool {
        write(value, service: primaryService, account: key.rawValue)
    }

    @discardableResult
    public func delete(_ key: SecretKey) -> Bool {
        remove(service: primaryService, account: key.rawValue)
    }

    /// Raw Keychain accessors used by `MbKeychainCallbacks` inside `ios-signer`.
    public func getRaw(_ key: String) -> String? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return read(service: rawService, account: trimmed)
    }

    @discardableResult
    public func setRaw(_ value: String, for key: String) -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return write(value, service: rawService, account: trimmed)
    }

    @discardableResult
    public func deleteRaw(_ key: String) -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return remove(service: rawService, account: trimmed)
    }

    public func has(_ key: SecretKey) -> Bool {
        guard let value = get(key) else { return false }
        return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // MARK: - Private Security Framework Helpers

    private func read(service: String, account: String) -> String? {
        lock.lock()
        defer { lock.unlock() }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let value = String(data: data, encoding: .utf8) else {
            return nil
        }
        return value
    }

    private func write(_ value: String, service: String, account: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        guard let data = value.data(using: .utf8) else { return false }

        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]

        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]

        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = baseQuery
            for (k, v) in attributes {
                addQuery[k] = v
            }
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            return addStatus == errSecSuccess
        }
        return false
    }

    private func remove(service: String, account: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]

        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
