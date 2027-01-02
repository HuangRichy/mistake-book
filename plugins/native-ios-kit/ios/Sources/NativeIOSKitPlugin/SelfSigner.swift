import Foundation
import Darwin
import UIKit
import Security
import CryptoKit
import Compression
import UserNotifications
import UniformTypeIdentifiers
import Capacitor

#if canImport(MistakeBookSigner)
import MistakeBookSigner
#else
#if REQUIRE_RUST_SIGNER
#error("MistakeBookSigner.xcframework 未被正确导入，请检查 SwiftPM/CocoaPods 链接配置")
#endif
#endif

// MARK: - Keychain Persistence (Zero Plaintext Disk / Zero Logging)

private struct SelfSignerKeychainError: LocalizedError, Sendable {
    let status: OSStatus
    let operation: String

    var isLocked: Bool {
        status == errSecInteractionNotAllowed
    }

    var errorCode: String {
        isLocked ? "KEYCHAIN_LOCKED" : "keychain_error"
    }

    var errorDescription: String? {
        if isLocked {
            return "KEYCHAIN_LOCKED: 设备钥匙串当前处于锁定状态（操作：\(operation)，状态码：\(status)），请解锁设备后重试。"
        }
        if let secMsg = SecCopyErrorMessageString(status, nil) as String?, !secMsg.isEmpty {
            return "钥匙串操作失败（操作：\(operation)，状态码：\(status)：\(secMsg)）。"
        }
        return "钥匙串操作失败（操作：\(operation)，状态码：\(status)）。"
    }
}

private enum SelfSignerKeychain {
    private static let lock = NSLock()
    private static let signerService = "com.local.mistakebook.selfsigner.store"
    private static let credentialService = "com.local.mistakebook.selfsigner.account"
    private static let appleIdAccountKey = "apple_id"
    private static let passwordAccountKey = "apple_password"

    private static func accessibility(forService service: String, key: String) -> CFString {
        if service == credentialService && key == passwordAccountKey {
            return kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        return kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    }

    private static func setValueUnlocked(_ value: String, forKey key: String, service: String) -> OSStatus {
        guard let data = value.data(using: .utf8) else { return errSecParam }
        let accessible = accessibility(forService: service, key: key)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: accessible
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return errSecSuccess
        }
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = accessible
            return SecItemAdd(addQuery as CFDictionary, nil)
        }
        return updateStatus
    }

    private static func getValueUnlocked(forKey key: String, service: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    private static func deleteValueUnlocked(forKey key: String, service: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecItemNotFound ? errSecSuccess : status
    }

    static func setValue(_ value: String, forKey key: String, service: String = signerService) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return setValueUnlocked(value, forKey: key, service: service) == errSecSuccess
    }

    static func getValue(forKey key: String, service: String = signerService) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return getValueUnlocked(forKey: key, service: service)
    }

    @discardableResult
    static func deleteValue(forKey key: String, service: String = signerService) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return deleteValueUnlocked(forKey: key, service: service) == errSecSuccess
    }

    static func saveAccountCredentials(appleId: String, password: String?) throws {
        lock.lock()
        defer { lock.unlock() }
        let previousAppleId = getValueUnlocked(forKey: appleIdAccountKey, service: credentialService)
        let idStatus = setValueUnlocked(appleId, forKey: appleIdAccountKey, service: credentialService)
        if idStatus != errSecSuccess {
            throw SelfSignerKeychainError(status: idStatus, operation: "save_apple_id")
        }

        let rollbackAppleId = {
            if let previousAppleId {
                _ = setValueUnlocked(previousAppleId, forKey: appleIdAccountKey, service: credentialService)
            } else {
                _ = deleteValueUnlocked(forKey: appleIdAccountKey, service: credentialService)
            }
        }

        if let password, !password.isEmpty {
            let pwStatus = setValueUnlocked(password, forKey: passwordAccountKey, service: credentialService)
            if pwStatus != errSecSuccess {
                rollbackAppleId()
                throw SelfSignerKeychainError(status: pwStatus, operation: "save_apple_password")
            }
        } else {
            // 未勾选保存密码时显式清除旧密码，防止账号与旧密码错配
            let delStatus = deleteValueUnlocked(forKey: passwordAccountKey, service: credentialService)
            if delStatus != errSecSuccess {
                rollbackAppleId()
                throw SelfSignerKeychainError(status: delStatus, operation: "delete_apple_password")
            }
        }
    }

    static func loadSavedAppleId() -> String? {
        getValue(forKey: appleIdAccountKey, service: credentialService)
    }

    static func loadSavedCredentials() -> (appleId: String, password: String)? {
        lock.lock()
        defer { lock.unlock() }
        guard let appleId = getValueUnlocked(forKey: appleIdAccountKey, service: credentialService),
              !appleId.isEmpty,
              let password = getValueUnlocked(forKey: passwordAccountKey, service: credentialService),
              !password.isEmpty else {
            return nil
        }
        return (appleId, password)
    }

    static func clearAllAccountCredentials() throws {
        lock.lock()
        defer { lock.unlock() }
        var firstFailure: SelfSignerKeychainError?
        let recordFailure: (OSStatus, String) -> Void = { status, operation in
            guard status != errSecSuccess else { return }
            let err = SelfSignerKeychainError(status: status, operation: operation)
            if firstFailure == nil || (err.isLocked && !(firstFailure?.isLocked ?? false)) {
                firstFailure = err
            }
        }

        recordFailure(deleteValueUnlocked(forKey: appleIdAccountKey, service: credentialService), "delete_apple_id")
        recordFailure(deleteValueUnlocked(forKey: passwordAccountKey, service: credentialService), "delete_apple_password")
        let purgeSignerQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: signerService
        ]
        let purgeStatusRaw = SecItemDelete(purgeSignerQuery as CFDictionary)
        let purgeStatus: OSStatus = purgeStatusRaw == errSecItemNotFound ? errSecSuccess : purgeStatusRaw
        recordFailure(purgeStatus, "purge_signer_store")

        if let firstFailure {
            throw firstFailure
        }
    }
}

// MARK: - Embedded Provisioning Profile Parser

private struct EmbeddedProvisioningSummary: Sendable {
    let isProvisioned: Bool
    let teamName: String?
    let teamId: String?
    let profileName: String?
    let expiresAtIso: String?
    let expiresAtUnix: Int64?
    let remainingSeconds: Int64?

    static func parseCurrentBundle() -> EmbeddedProvisioningSummary {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let rawData = try? Data(contentsOf: url) else {
            return EmbeddedProvisioningSummary(
                isProvisioned: false,
                teamName: nil,
                teamId: nil,
                profileName: nil,
                expiresAtIso: nil,
                expiresAtUnix: nil,
                remainingSeconds: nil
            )
        }
        return parse(data: rawData)
    }

    static func parse(data: Data) -> EmbeddedProvisioningSummary {
        guard let startMarker = "<?xml".data(using: .utf8),
              let endMarker = "</plist>".data(using: .utf8),
              let startRange = data.range(of: startMarker),
              let endRange = data.range(of: endMarker, options: [], in: startRange.lowerBound..<data.endIndex) else {
            return EmbeddedProvisioningSummary(
                isProvisioned: false,
                teamName: nil,
                teamId: nil,
                profileName: nil,
                expiresAtIso: nil,
                expiresAtUnix: nil,
                remainingSeconds: nil
            )
        }

        let xmlData = data.subdata(in: startRange.lowerBound..<endRange.upperBound)
        guard let plistObj = try? PropertyListSerialization.propertyList(from: xmlData, options: [], format: nil),
              let dict = plistObj as? [String: Any] else {
            return EmbeddedProvisioningSummary(
                isProvisioned: false,
                teamName: nil,
                teamId: nil,
                profileName: nil,
                expiresAtIso: nil,
                expiresAtUnix: nil,
                remainingSeconds: nil
            )
        }

        let teamName = dict["TeamName"] as? String
        let teamIds = dict["TeamIdentifier"] as? [String]
        let teamId = teamIds?.first
        let profileName = dict["Name"] as? String

        var expiresAtIso: String?
        var expiresAtUnix: Int64?
        var remainingSeconds: Int64?
        if let expDate = dict["ExpirationDate"] as? Date {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime]
            expiresAtIso = formatter.string(from: expDate)
            let unix = Int64(expDate.timeIntervalSince1970)
            expiresAtUnix = unix
            let now = Int64(Date().timeIntervalSince1970)
            remainingSeconds = max(0, unix - now)
        }

        return EmbeddedProvisioningSummary(
            isProvisioned: true,
            teamName: teamName,
            teamId: teamId,
            profileName: profileName,
            expiresAtIso: expiresAtIso,
            expiresAtUnix: expiresAtUnix,
            remainingSeconds: remainingSeconds
        )
    }
}

// MARK: - Pairing File Storage & Validation

private enum PairingFileStore {
    static let defaultRelativeDisplayPath = "Application Support/Pairing/pairingFile.plist"
    private static let maxDropboxPairingBytes = 256 * 1024
    private static let lock = NSLock()

    static var documentsDirectory: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static var applicationSupportDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    }

    static var canonicalPairingDir: URL {
        applicationSupportDirectory.appendingPathComponent("Pairing", isDirectory: true)
    }

    static var canonicalPairingURL: URL {
        canonicalPairingDir.appendingPathComponent("pairingFile.plist", isDirectory: false)
    }

    static var cacheDirectory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("MistakeBookSelfSigner", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private static func isRegularNonSymlinkFile(at url: URL) -> (ok: Bool, size: Int) {
        let fm = FileManager.default
        guard fm.fileExists(atPath: url.path),
              let attrs = try? fm.attributesOfItem(atPath: url.path),
              (attrs[.type] as? FileAttributeType) == .typeRegular,
              let sizeNum = attrs[.size] as? NSNumber else {
            return (false, 0)
        }
        return (true, sizeNum.intValue)
    }

    private static func ensureNonSymlinkDirectory(at dirURL: URL) throws {
        let fm = FileManager.default
        if fm.fileExists(atPath: dirURL.path) {
            let attrs = try fm.attributesOfItem(atPath: dirURL.path)
            if (attrs[.type] as? FileAttributeType) == .typeSymbolicLink {
                throw SelfSignerError.invalidInput("配对文件目录异常（检测到符号链接），已拒绝访问。")
            }
            guard (attrs[.type] as? FileAttributeType) == .typeDirectory else {
                throw SelfSignerError.invalidInput("配对文件目录异常，已拒绝访问。")
            }
        } else {
            try fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
        }
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        var mutableDir = dirURL
        try? mutableDir.setResourceValues(resourceValues)
    }

    private static func readBoundedFile(at url: URL, maxBytes: Int) throws -> Data {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: maxBytes + 1) ?? Data()
        guard data.count <= maxBytes else {
            throw SelfSignerError.invalidInput("配对文件体积异常，已拒绝导入。")
        }
        return data
    }

    private static func writeCanonicalPairingDataLocked(_ rawData: Data) throws -> (path: String, udid: String?) {
        let udid = try validatePairingData(rawData)
        let dirURL = canonicalPairingDir
        try ensureNonSymlinkDirectory(at: dirURL)
        let targetURL = canonicalPairingURL
        if let attrs = try? FileManager.default.attributesOfItem(atPath: targetURL.path),
           (attrs[.type] as? FileAttributeType) == .typeSymbolicLink {
            throw SelfSignerError.invalidInput("配对文件路径异常（检测到符号链接），已拒绝写入。")
        }
        try rawData.write(to: targetURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        var mutableTarget = targetURL
        try? mutableTarget.setResourceValues(resourceValues)
        return (defaultRelativeDisplayPath, udid)
    }

    /// Locates the canonical pairing file in Application Support, migrating any one-time AFC dropbox file from Documents first.
    static func resolveExistingPairingURL() -> URL? {
        lock.lock()
        defer { lock.unlock() }

        let fm = FileManager.default
        let dropboxCandidates = [
            documentsDirectory
                .appendingPathComponent("Pairing", isDirectory: true)
                .appendingPathComponent("pairingFile.plist", isDirectory: false),
            documentsDirectory.appendingPathComponent("pairingFile.plist", isDirectory: false),
            documentsDirectory.appendingPathComponent("ALTPairingFile.mobiledevicepairing", isDirectory: false)
        ]

        // 优先检测桌面端 AFC 注入到 Documents/ 的一次性投递文件：校验 <=256KB 后原子迁移到 Application Support 并删除源投递文件
        for candidate in dropboxCandidates {
            let parentAttrs = try? fm.attributesOfItem(atPath: candidate.deletingLastPathComponent().path)
            if (parentAttrs?[.type] as? FileAttributeType) == .typeSymbolicLink {
                continue
            }
            let info = isRegularNonSymlinkFile(at: candidate)
            guard info.ok, info.size > 0, info.size <= maxDropboxPairingBytes else {
                continue
            }
            guard var rawData = try? readBoundedFile(at: candidate, maxBytes: maxDropboxPairingBytes) else {
                continue
            }
            defer {
                if !rawData.isEmpty {
                    rawData.resetBytes(in: 0..<rawData.count)
                }
            }
            if (try? writeCanonicalPairingDataLocked(rawData)) != nil {
                try? fm.removeItem(at: candidate)
                break
            }
        }

        let canonical = canonicalPairingURL
        let parentAttrs = try? fm.attributesOfItem(atPath: canonicalPairingDir.path)
        if (parentAttrs?[.type] as? FileAttributeType) == .typeSymbolicLink {
            return nil
        }
        let info = isRegularNonSymlinkFile(at: canonical)
        guard info.ok, info.size > 0 else {
            return nil
        }
        return canonical
    }

    static func validatePairingData(_ rawData: Data) throws -> String? {
        guard !rawData.isEmpty else {
            throw SelfSignerError.invalidInput("配对文件内容为空，请重新选择或导入。")
        }
        guard rawData.count <= 2 * 1024 * 1024 else {
            throw SelfSignerError.invalidInput("配对文件体积异常（超过 2 MB），已拒绝导入。")
        }
        guard let plistObj = try? PropertyListSerialization.propertyList(from: rawData, options: [], format: nil),
              let dict = plistObj as? [String: Any] else {
            throw SelfSignerError.invalidInput("配对文件不是有效的 Apple Plist 格式，请确认文件未损坏。")
        }

        let requiredKeys = ["DeviceCertificate", "HostPrivateKey", "HostCertificate", "RootCertificate", "HostID"]
        for key in requiredKeys where dict[key] == nil {
            throw SelfSignerError.invalidInput("配对文件缺少必要字段（\(key)），请使用桌面安装助手重新导出。")
        }

        let udid = dict["UDID"] as? String
        return udid
    }

    static func validateAndSavePairingData(_ rawData: Data) throws -> (path: String, udid: String?) {
        lock.lock()
        defer { lock.unlock() }
        return try writeCanonicalPairingDataLocked(rawData)
    }

    private static let staleTempMaxAge: TimeInterval = 30 * 60

    private static func isItemStale(_ url: URL, now: Date) -> Bool {
        if let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .creationDateKey]),
           let timestamp = values.contentModificationDate ?? values.creationDate {
            return now.timeIntervalSince(timestamp) >= staleTempMaxAge
        }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let timestamp = (attrs[.modificationDate] as? Date) ?? (attrs[.creationDate] as? Date) {
            return now.timeIntervalSince(timestamp) >= staleTempMaxAge
        }
        return false
    }

    static func cleanupStaleTempFiles() {
        let fm = FileManager.default
        let now = Date()
        let stagingDir = LocalIpaStore.stagingDirectory
        if let items = try? fm.contentsOfDirectory(
            at: stagingDir,
            includingPropertiesForKeys: [.contentModificationDateKey, .creationDateKey]
        ) {
            for item in items where isItemStale(item, now: now) {
                try? fm.removeItem(at: item)
            }
        }
        let cacheDir = cacheDirectory
        if let items = try? fm.contentsOfDirectory(
            at: cacheDir,
            includingPropertiesForKeys: [.contentModificationDateKey, .creationDateKey]
        ) {
            for item in items {
                let name = item.lastPathComponent
                if (name.hasPrefix("download-") || name.hasPrefix("renew-copy-")) && isItemStale(item, now: now) {
                    try? fm.removeItem(at: item)
                }
            }
        }
    }

    static let maxEncodedSchemeBytes = 2_800_000
    static let maxDecodedPairingBytes = 256 * 1024

    static func decodePairingSchemeURL(_ rawURL: String) throws -> Data {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.utf8.count <= maxEncodedSchemeBytes else {
            throw SelfSignerError.invalidInput("配对导入链接过长（超过 2.8 MB 安全上限），已拒绝解析。")
        }
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "mistakebook",
              components.host?.lowercased() == "pairing" else {
            throw SelfSignerError.invalidInput("无法识别的配对导入链接，需以 mistakebook://pairing?data=... 开头。")
        }
        guard let encoded = components.queryItems?.first(where: { $0.name == "data" })?.value,
              !encoded.isEmpty else {
            throw SelfSignerError.invalidInput("配对导入链接缺少 data 参数。")
        }
        guard encoded.utf8.count <= maxEncodedSchemeBytes else {
            throw SelfSignerError.invalidInput("配对数据编码长度超过安全上限，已拒绝解析。")
        }
        let decoded = try decodeBase64Flexible(encoded)
        let enc = components.queryItems?.first(where: { $0.name == "enc" })?.value?.lowercased()
        if enc == "deflate" {
            return try decompressRawDeflate(decoded, maxBytes: maxDecodedPairingBytes)
        }
        guard decoded.count <= maxDecodedPairingBytes else {
            throw SelfSignerError.invalidInput("配对文件体积超过 256 KB 安全上限，已拒绝解析。")
        }
        return decoded
    }

    private static func decompressRawDeflate(_ compressed: Data, maxBytes: Int) throws -> Data {
        guard !compressed.isEmpty else {
            throw SelfSignerError.invalidInput("配对数据的压缩载荷为空。")
        }
        let capacity = maxBytes + 1
        var out = Data(count: capacity)
        let decodedSize = compressed.withUnsafeBytes { srcBuf -> Int in
            guard let srcBase = srcBuf.bindMemory(to: UInt8.self).baseAddress else { return 0 }
            return out.withUnsafeMutableBytes { dstBuf -> Int in
                guard let dstBase = dstBuf.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return compression_decode_buffer(
                    dstBase,
                    capacity,
                    srcBase,
                    compressed.count,
                    nil,
                    COMPRESSION_ZLIB
                )
            }
        }
        guard decodedSize > 0 else {
            throw SelfSignerError.invalidInput("无法解压配对数据（deflate 载荷损坏或无效）。")
        }
        guard decodedSize <= maxBytes else {
            throw SelfSignerError.invalidInput("解压后的配对文件体积超过 256 KB 安全上限，已拒绝导入。")
        }
        out.count = decodedSize
        return out
    }

    static func decodeBase64Flexible(_ raw: String) throws -> Data {
        guard raw.utf8.count <= maxEncodedSchemeBytes else {
            throw SelfSignerError.invalidInput("配对数据的 Base64 长度超过安全上限。")
        }
        var cleaned = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = cleaned.count % 4
        if remainder > 0 {
            cleaned += String(repeating: "=", count: 4 - remainder)
        }
        guard let data = Data(base64Encoded: cleaned, options: [.ignoreUnknownCharacters]) else {
            throw SelfSignerError.invalidInput("配对数据的 Base64 编码无效。")
        }
        return data
    }
}

/// 原生侧暂存 DeepLink 待确认配对载荷（以 UUID 临时 token 引用，避免将设备私钥通过事件队列传回 JS）。
private enum PendingPairingTokenStore {
    private struct Entry {
        let data: Data
        let createdAt: Date
    }

    private static let lock = NSLock()
    private static let ttlSeconds: TimeInterval = 300
    private static let maxEntries = 4
    private static var entries: [String: Entry] = [:]

    private static func purgeExpiredUnlocked(now: Date) {
        entries = entries.filter { now.timeIntervalSince($0.value.createdAt) <= ttlSeconds }
    }

    static func store(_ data: Data) -> String {
        let now = Date()
        let token = UUID().uuidString
        lock.lock()
        defer { lock.unlock() }
        purgeExpiredUnlocked(now: now)
        while entries.count >= maxEntries,
              let oldestKey = entries.min(by: { $0.value.createdAt < $1.value.createdAt })?.key {
            entries.removeValue(forKey: oldestKey)
        }
        entries[token] = Entry(data: data, createdAt: now)
        return token
    }

    static func consume(_ token: String) -> Data? {
        let now = Date()
        let key = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        purgeExpiredUnlocked(now: now)
        return entries.removeValue(forKey: key)?.data
    }

    static func discard(_ token: String) {
        let key = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        entries.removeValue(forKey: key)
    }
}

// MARK: - Local IPA Staging & Sideload Cache Store (Streaming, Jetsam-Safe)

private enum LocalIpaStore {
    static let maxLocalIpaBytes: Int64 = 1536 * 1024 * 1024 // 1.5 GB
    private static let streamChunkSize = 1024 * 1024 // 1 MB chunks

    static var stagingDirectory: URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("ipa-staging", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static var sideloadCacheDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("SideloadCache", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        var mutableDir = dir
        try? mutableDir.setResourceValues(resourceValues)
        return dir
    }

    static func validatedFileURL(_ rawPath: String, inside allowedDir: URL) -> URL? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let root = allowedDir.standardizedFileURL.resolvingSymlinksInPath()
        let candidate = URL(fileURLWithPath: trimmed).standardizedFileURL.resolvingSymlinksInPath()
        let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
        guard candidate.path.hasPrefix(rootPrefix) else { return nil }
        return candidate
    }

    static func sanitizeBundleIdForFilename(_ bundleId: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let cleaned = bundleId.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let joined = String(cleaned).trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let collapsed = joined.replacingOccurrences(of: "..", with: "_")
        return collapsed.isEmpty ? "app-\(UUID().uuidString)" : String(collapsed.prefix(120))
    }

    /// Streams a security-scoped `.ipa` into `<tmp>/ipa-staging/<uuid>.ipa` without loading into RAM.
    static func copySecurityScopedIpaToStaging(_ sourceURL: URL) throws -> URL {
        let didAccess = sourceURL.startAccessingSecurityScopedResource()
        defer {
            if didAccess {
                sourceURL.stopAccessingSecurityScopedResource()
            }
        }

        let stagingDir = stagingDirectory
        let destURL = stagingDir.appendingPathComponent("\(UUID().uuidString).ipa", isDirectory: false)

        var coordinationError: NSError?
        var copyError: Error?
        var didInvokeAccessor = false
        let coordinator = NSFileCoordinator(filePresenter: nil)
        coordinator.coordinate(readingItemAt: sourceURL, options: [], error: &coordinationError) { coordinatedURL in
            didInvokeAccessor = true
            do {
                try streamCopyFile(from: coordinatedURL, to: destURL, maxBytes: maxLocalIpaBytes)
            } catch {
                copyError = error
            }
        }
        if let copyError {
            throw copyError
        }
        if let coordinationError {
            throw SelfSignerError.bridgeFailure("读取所选 IPA 文件失败：\(coordinationError.localizedDescription)")
        }
        if !didInvokeAccessor {
            try streamCopyFile(from: sourceURL, to: destURL, maxBytes: maxLocalIpaBytes)
        }
        return destURL
    }

    static func streamCopyFile(from srcURL: URL, to dstURL: URL, maxBytes: Int64) throws {
        try FileManager.default.createDirectory(
            at: dstURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try? FileManager.default.removeItem(at: dstURL)
        guard FileManager.default.createFile(atPath: dstURL.path, contents: nil) else {
            throw SelfSignerError.bridgeFailure("无法创建临时 IPA 暂存文件。")
        }

        do {
            let reader = try FileHandle(forReadingFrom: srcURL)
            let writer = try FileHandle(forWritingTo: dstURL)
            defer {
                try? reader.close()
                try? writer.close()
            }

            var totalBytes: Int64 = 0
            while true {
                let chunk: Data? = try autoreleasepool {
                    try reader.read(upToCount: streamChunkSize)
                }
                guard let data = chunk, !data.isEmpty else {
                    break
                }
                totalBytes += Int64(data.count)
                if totalBytes > maxBytes {
                    throw SelfSignerError.invalidInput("所选 IPA 体积超过 1.5 GB 安全上限，已中止导入。")
                }
                try writer.write(contentsOf: data)
            }
            guard totalBytes >= 4 else {
                throw SelfSignerError.invalidInput("所选 IPA 文件为空或已损坏。")
            }
        } catch {
            try? FileManager.default.removeItem(at: dstURL)
            throw error
        }
    }

    static func discardStagedFile(at rawPath: String) {
        guard let url = validatedFileURL(rawPath, inside: stagingDirectory) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Atomically moves or stream-copies the unsigned IPA into `<ApplicationSupport>/SideloadCache/<safeBundleId>.ipa`.
    static func cacheThirdPartyIpa(from stagedURL: URL, originalBundleId: String) throws -> (path: String, sizeBytes: Int64) {
        let cacheDir = sideloadCacheDirectory
        let safeName = "\(sanitizeBundleIdForFilename(originalBundleId)).ipa"
        let targetURL = cacheDir.appendingPathComponent(safeName, isDirectory: false)
        let tempInCache = cacheDir.appendingPathComponent(".\(safeName).\(UUID().uuidString).tmp", isDirectory: false)

        do {
            try? FileManager.default.removeItem(at: tempInCache)
            do {
                try FileManager.default.moveItem(at: stagedURL, to: tempInCache)
            } catch {
                // 跨挂载卷时退回流式复制再删除源暂存文件
                try streamCopyFile(from: stagedURL, to: tempInCache, maxBytes: maxLocalIpaBytes)
                try? FileManager.default.removeItem(at: stagedURL)
            }

            if FileManager.default.fileExists(atPath: targetURL.path) {
                _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tempInCache)
            } else {
                try FileManager.default.moveItem(at: tempInCache, to: targetURL)
            }

            var resourceValues = URLResourceValues()
            resourceValues.isExcludedFromBackup = true
            var mutableTarget = targetURL
            try? mutableTarget.setResourceValues(resourceValues)

            let size = fileSizeBytes(at: targetURL)
            return (targetURL.path, size)
        } catch {
            try? FileManager.default.removeItem(at: tempInCache)
            throw SelfSignerError.bridgeFailure("缓存 IPA 文件失败：\(error.localizedDescription)")
        }
    }

    static func deleteCachedIpa(at rawPath: String) throws {
        guard let url = validatedFileURL(rawPath, inside: sideloadCacheDirectory) else {
            throw SelfSignerError.invalidInput("无效的第三方应用缓存路径。")
        }
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    static func fileSizeBytes(at url: URL) -> Int64 {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
    }
}

// MARK: - Error Type

private enum SelfSignerError: LocalizedError, Sendable {
    case invalidInput(String)
    case runtimeUnavailable(String)
    case bridgeFailure(String)
    case codedBridgeFailure(code: String, message: String)

    var errorCode: String {
        switch self {
        case .invalidInput:
            return "invalid_input"
        case .runtimeUnavailable:
            return "runtime_unavailable"
        case .bridgeFailure:
            return "bridge_error"
        case .codedBridgeFailure(let code, _):
            return code
        }
    }

    var errorDescription: String? {
        switch self {
        case .invalidInput(let msg),
             .runtimeUnavailable(let msg),
             .bridgeFailure(let msg),
             .codedBridgeFailure(_, let msg):
            return msg
        }
    }
}

// MARK: - iOS Background Task Keep-Alive & Progress Throttler (Swift 6 Sendable)

private final class BackgroundTaskHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var taskId: UIBackgroundTaskIdentifier = .invalid

    func set(_ id: UIBackgroundTaskIdentifier) {
        lock.lock()
        taskId = id
        lock.unlock()
    }

    func endIfNeeded() {
        lock.lock()
        let id = taskId
        taskId = .invalid
        lock.unlock()
        guard id != .invalid else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                UIApplication.shared.endBackgroundTask(id)
            }
        } else {
            Task { @MainActor in
                UIApplication.shared.endBackgroundTask(id)
            }
        }
    }
}

private enum BackgroundTaskManager {
    static func withBackgroundTask<T: Sendable>(
        name: String,
        operation: () async throws -> T
    ) async throws -> T {
        let handle = BackgroundTaskHandle()
        await MainActor.run {
            let id = UIApplication.shared.beginBackgroundTask(withName: name) {
                handle.endIfNeeded()
            }
            handle.set(id)
        }
        defer { handle.endIfNeeded() }
        return try await operation()
    }
}

private final class ProgressThrottler: @unchecked Sendable {
    private let lock = NSLock()
    private let minIntervalSec: Double
    private let handler: @Sendable (String, String, UInt32) -> Void
    private var lastStage: String = ""
    private var lastEmitTime: Double = 0

    init(minIntervalSec: Double = 0.10, handler: @escaping @Sendable (String, String, UInt32) -> Void) {
        self.minIntervalSec = minIntervalSec
        self.handler = handler
    }

    func emit(stage: String, message: String, percent: UInt32) {
        let now = CFAbsoluteTimeGetCurrent()
        lock.lock()
        let shouldSend = (stage != lastStage)
            || percent >= 100
            || percent == 0
            || (now - lastEmitTime) >= minIntervalSec
        if shouldSend {
            lastStage = stage
            lastEmitTime = now
        }
        lock.unlock()
        if shouldSend {
            handler(stage, message, percent)
        }
    }
}

// MARK: - Streaming IPA Downloader with Mandatory Official SHA-256 Verification

private final class StreamingIpaDownloader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private static let maxIpaBytes: Int64 = 512 * 1024 * 1024
    private static let maxRedirects = 5

    private let destinationURL: URL
    private let isMirror: Bool
    private let onProgress: @Sendable (UInt32) -> Void
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL, Error>?
    private var isFinished = false
    private var redirectCount = 0

    init(destinationURL: URL, isMirror: Bool, onProgress: @escaping @Sendable (UInt32) -> Void) {
        self.destinationURL = destinationURL
        self.isMirror = isMirror
        self.onProgress = onProgress
    }

    static func downloadAndVerify(
        urlString: String,
        mirrorUrl: String?,
        expectedSha256: String?,
        destinationDir: URL,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> URL {
        let trimmedExpectedSha = expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalizedExpectedSha: String?
        if trimmedExpectedSha.isEmpty {
            normalizedExpectedSha = nil
        } else {
            guard let parsedSha = normalizeSha256(trimmedExpectedSha) else {
                throw SelfSignerError.invalidInput("官方 SHA-256 校验值格式无效，已中止下载。")
            }
            normalizedExpectedSha = parsedSha
        }
        let officialUrl = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsedOfficial = validateOfficialGitHubReleaseUrl(officialUrl) else {
            throw SelfSignerError.invalidInput("安装包下载地址无效，仅支持官方 GitHub Releases HTTPS 链接。")
        }
        let validMirror = validateHttpsMirror(mirrorUrl)

        // 若启用镜像但未获取官方 SHA-256，绝不走第三方镜像，强制直连 GitHub 官方源防止篡改
        var attempts: [(URL, Bool)] = []
        if let mirror = validMirror, normalizedExpectedSha != nil {
            let prefix = mirror.hasSuffix("/") ? mirror : "\(mirror)/"
            if let mirrored = URL(string: "\(prefix)\(officialUrl)"),
               isPublicHttpsUrl(mirrored) {
                attempts.append((mirrored, true))
            }
        }
        attempts.append((parsedOfficial, false))

        var lastError: Error = SelfSignerError.bridgeFailure("下载安装包失败。")
        for (idx, (attemptURL, isMirror)) in attempts.enumerated() {
            let targetFile = destinationDir.appendingPathComponent("download-\(UUID().uuidString).ipa")
            do {
                onProgress("download", isMirror ? "正在通过镜像下载安装包…" : "正在从 GitHub 下载安装包…", 5)
                let downloadedFile = try await performSingleDownload(from: attemptURL, to: targetFile, isMirror: isMirror) { dlPct in
                    let mapped = 5 + (dlPct * 28 / 100)
                    onProgress("download", "正在下载官方安装包… (\(mapped)%)", mapped)
                }

                onProgress("verify", "正在校验 ZIP 文件头与官方 SHA-256…", 34)
                try verifyIpaIntegrity(at: downloadedFile, expectedSha256: normalizedExpectedSha)
                return downloadedFile
            } catch {
                try? FileManager.default.removeItem(at: targetFile)
                lastError = error
                if isMirror && idx + 1 < attempts.count {
                    onProgress("download", "镜像下载或校验失败，正在自动回退 GitHub 官方直连…", 6)
                }
            }
        }

        throw lastError
    }

    private static func performSingleDownload(
        from url: URL,
        to destination: URL,
        isMirror: Bool,
        onPercent: @escaping @Sendable (UInt32) -> Void
    ) async throws -> URL {
        let downloader = StreamingIpaDownloader(destinationURL: destination, isMirror: isMirror, onProgress: onPercent)
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 300
        let session = URLSession(configuration: config, delegate: downloader, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        return try await withCheckedThrowingContinuation { continuation in
            downloader.lock.lock()
            downloader.continuation = continuation
            downloader.lock.unlock()

            var request = URLRequest(url: url)
            request.setValue("MistakeBook-iOS-SelfSigner/1.0", forHTTPHeaderField: "User-Agent")
            let task = session.downloadTask(with: request)
            task.resume()
        }
    }

    private func finish(with result: Result<URL, Error>) {
        lock.lock()
        isFinished = true
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(with: result)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        lock.lock()
        redirectCount += 1
        let hops = redirectCount
        lock.unlock()

        guard hops <= Self.maxRedirects else {
            completionHandler(nil)
            task.cancel()
            finish(with: .failure(SelfSignerError.invalidInput("安装包下载重定向次数超过安全上限，已中止下载。")))
            return
        }
        guard let nextURL = request.url,
              nextURL.scheme?.lowercased() == "https",
              nextURL.user == nil,
              nextURL.password == nil,
              (nextURL.port == nil || nextURL.port == 443) else {
            completionHandler(nil)
            task.cancel()
            finish(with: .failure(SelfSignerError.invalidInput("检测到不安全的安装包下载重定向地址，已中止下载。")))
            return
        }
        if !isMirror && !Self.isAllowedOfficialRedirectHost(nextURL.host) {
            completionHandler(nil)
            task.cancel()
            finish(with: .failure(SelfSignerError.invalidInput("官方源下载重定向至非 GitHub 域名，已中止下载。")))
            return
        }
        guard Self.isPublicHttpsUrl(nextURL) else {
            completionHandler(nil)
            task.cancel()
            finish(with: .failure(SelfSignerError.invalidInput("检测到安装包下载重定向指向内网或保留地址，已中止下载。")))
            return
        }
        completionHandler(request)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        if totalBytesExpectedToWrite > Self.maxIpaBytes || totalBytesWritten > Self.maxIpaBytes {
            downloadTask.cancel()
            finish(with: .failure(SelfSignerError.invalidInput("远端安装包体积超过 512 MB 安全上限，已中止下载。")))
            return
        }
        if totalBytesExpectedToWrite > 0 {
            let pct = UInt32(min(100, max(0, (totalBytesWritten * 100) / totalBytesExpectedToWrite)))
            onProgress(pct)
        }
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        if let http = downloadTask.response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            finish(with: .failure(SelfSignerError.bridgeFailure("下载安装包失败（HTTP \(http.statusCode)）。")))
            return
        }
        do {
            try? FileManager.default.removeItem(at: destinationURL)
            try FileManager.default.moveItem(at: location, to: destinationURL)
            finish(with: .success(destinationURL))
        } catch {
            finish(with: .failure(SelfSignerError.bridgeFailure("保存下载安装包失败：\(error.localizedDescription)")))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error {
            finish(with: .failure(SelfSignerError.bridgeFailure("下载中断：\(error.localizedDescription)")))
            return
        }
        lock.lock()
        let alreadyFinished = isFinished
        lock.unlock()
        if !alreadyFinished {
            finish(with: .failure(SelfSignerError.bridgeFailure("下载未返回完整文件，请稍后重试。")))
        }
    }

    private static func isSafePathSegment(_ segment: String) -> Bool {
        guard !segment.isEmpty, segment != ".", segment != ".." else { return false }
        if segment.contains("/") || segment.contains("\\") || segment.contains("\0") { return false }
        if let decoded = segment.removingPercentEncoding {
            if decoded.isEmpty || decoded == "." || decoded == ".." || decoded.contains("/") || decoded.contains("\\") || decoded.contains("\0") {
                return false
            }
        } else {
            return false
        }
        return true
    }

    private static func validateOfficialGitHubReleaseUrl(_ raw: String) -> URL? {
        guard let url = URL(string: raw),
              url.scheme?.lowercased() == "https",
              url.host?.lowercased() == "github.com",
              url.port == nil,
              url.user == nil,
              url.password == nil,
              url.query == nil,
              url.fragment == nil else {
            return nil
        }
        let parts = url.path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 7,
              parts[0].isEmpty,
              parts[1] == "HuangRichy",
              parts[2] == "mistake-book",
              parts[3] == "releases",
              parts[4] == "download",
              isSafePathSegment(parts[5]),
              isSafePathSegment(parts[6]) else {
            return nil
        }
        return url
    }

    private static func isAllowedOfficialRedirectHost(_ rawHost: String?) -> Bool {
        guard let host = rawHost?.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased(), !host.isEmpty else {
            return false
        }
        return host == "github.com" || host.hasSuffix(".githubusercontent.com")
    }

    private static func isDisallowedIPv4(_ hostOrderAddr: UInt32) -> Bool {
        if (hostOrderAddr & 0xFF00_0000) == 0x0000_0000 { return true } // 0.0.0.0/8
        if (hostOrderAddr & 0xFF00_0000) == 0x0A00_0000 { return true } // 10.0.0.0/8
        if (hostOrderAddr & 0xFFC0_0000) == 0x6440_0000 { return true } // 100.64.0.0/10 CGNAT
        if (hostOrderAddr & 0xFF00_0000) == 0x7F00_0000 { return true } // 127.0.0.0/8 loopback
        if (hostOrderAddr & 0xFFFF_0000) == 0xA9FE_0000 { return true } // 169.254.0.0/16 link-local
        if (hostOrderAddr & 0xFFF0_0000) == 0xAC10_0000 { return true } // 172.16.0.0/12
        if (hostOrderAddr & 0xFFFF_FF00) == 0xC000_0000 { return true } // 192.0.0.0/24
        if (hostOrderAddr & 0xFFFF_0000) == 0xC0A8_0000 { return true } // 192.168.0.0/16
        if hostOrderAddr >= 0xE000_0000 { return true }                 // multicast & reserved
        return false
    }

    private static func isDisallowedIPv6(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return true }
        if bytes.allSatisfy({ $0 == 0 }) { return true } // ::
        if bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1 { return true } // ::1
        if (bytes[0] & 0xFE) == 0xFC { return true } // fc00::/7 ULA
        if bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80 { return true } // fe80::/10 link-local
        if bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0xC0 { return true } // fec0::/10 site-local
        if bytes[0] == 0xFF { return true } // ff00::/8 multicast
        // 64:ff9b::/96 NAT64
        if bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B && bytes[4..<12].allSatisfy({ $0 == 0 }) {
            return true
        }
        // ::ffff:0:0/96 IPv4-mapped IPv6
        if bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xFF && bytes[11] == 0xFF {
            let v4 = (UInt32(bytes[12]) << 24) | (UInt32(bytes[13]) << 16) | (UInt32(bytes[14]) << 8) | UInt32(bytes[15])
            return isDisallowedIPv4(v4)
        }
        return false
    }

    private static func isPublicHttpsUrl(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              (url.port == nil || url.port == 443),
              let rawHost = url.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawHost.isEmpty else {
            return false
        }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !host.isEmpty, host.lowercased() != "localhost", !host.lowercased().hasSuffix(".localhost") else {
            return false
        }
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var resultPtr: UnsafeMutablePointer<addrinfo>?
        let status = getaddrinfo(host, nil, &hints, &resultPtr)
        guard status == 0, let first = resultPtr else {
            return false
        }
        defer { freeaddrinfo(first) }
        var resolvedAny = false
        var cursor: UnsafeMutablePointer<addrinfo>? = first
        while let info = cursor {
            if let sa = info.pointee.ai_addr {
                if info.pointee.ai_family == AF_INET {
                    let v4 = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { ptr in
                        UInt32(bigEndian: ptr.pointee.sin_addr.s_addr)
                    }
                    if isDisallowedIPv4(v4) { return false }
                    resolvedAny = true
                } else if info.pointee.ai_family == AF_INET6 {
                    let v6Bytes: [UInt8] = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { ptr in
                        withUnsafeBytes(of: ptr.pointee.sin6_addr) { Array($0) }
                    }
                    if isDisallowedIPv6(v6Bytes) { return false }
                    resolvedAny = true
                }
            }
            cursor = info.pointee.ai_next
        }
        return resolvedAny
    }

    private static func normalizeSha256(_ raw: String?) -> String? {
        guard var trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.lowercased().hasPrefix("sha256:") {
            trimmed = String(trimmed.dropFirst(7)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard trimmed.count == 64, trimmed.allSatisfy({ $0.isHexDigit }) else {
            return nil
        }
        return trimmed.lowercased()
    }

    private static func validateHttpsMirror(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard let url = URL(string: trimmed),
              url.scheme?.lowercased() == "https",
              url.host != nil,
              url.port == nil,
              url.user == nil,
              url.password == nil,
              url.query == nil,
              url.fragment == nil,
              isPublicHttpsUrl(url) else {
            return nil
        }
        return trimmed
    }

    private static func verifyIpaIntegrity(at fileURL: URL, expectedSha256: String?) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 4 && size <= maxIpaBytes else {
            throw SelfSignerError.invalidInput("下载的安装包大小异常，已自动删除。")
        }

        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }

        guard let header = try handle.read(upToCount: 4),
              header.count == 4,
              header == Data([0x50, 0x4B, 0x03, 0x04]) else {
            throw SelfSignerError.invalidInput("下载文件不是有效的 IPA/ZIP 压缩包（文件头校验失败），可能镜像返回了异常页面。")
        }

        if let expected = expectedSha256 {
            var hasher = SHA256()
            hasher.update(data: header)
            while true {
                guard let chunk = try handle.read(upToCount: 64 * 1024), !chunk.isEmpty else {
                    break
                }
                hasher.update(data: chunk)
            }
            let digest = hasher.finalize()
            let actual = digest.map { String(format: "%02x", $0) }.joined()
            if actual != expected {
                throw SelfSignerError.invalidInput("安装包 SHA-256 完整性校验不匹配，已立即删除以防篡改。")
            }
        }
    }
}

// MARK: - Rust FFI Callback Boxes (Swift 6 Strictly Sendable)

private final class ProgressCallbackBox: @unchecked Sendable {
    let handler: @Sendable (String, String, UInt32) -> Void
    init(_ handler: @escaping @Sendable (String, String, UInt32) -> Void) {
        self.handler = handler
    }
}

private final class TwoFactorCallbackBox: @unchecked Sendable {
    let handler: @Sendable (String) -> Void
    init(_ handler: @escaping @Sendable (String) -> Void) {
        self.handler = handler
    }
}

#if canImport(MistakeBookSigner)
private let mbKeychainSetTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?,
    UnsafePointer<CChar>?
) -> Bool = { _, keyPtr, valPtr in
    guard let keyPtr, let valPtr else { return false }
    let key = String(cString: keyPtr)
    let val = String(cString: valPtr)
    return SelfSignerKeychain.setValue(val, forKey: key)
}

private let mbKeychainGetTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? = { _, keyPtr in
    guard let keyPtr else { return nil }
    let key = String(cString: keyPtr)
    guard let val = SelfSignerKeychain.getValue(forKey: key) else { return nil }
    return strdup(val)
}

private let mbKeychainRemoveTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> Bool = { _, keyPtr in
    guard let keyPtr else { return false }
    let key = String(cString: keyPtr)
    return SelfSignerKeychain.deleteValue(forKey: key)
}

private let mbKeychainFreeTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafeMutablePointer<CChar>?
) -> Void = { _, ptr in
    if let ptr {
        let len = strlen(ptr)
        if len > 0 {
            _ = memset_s(ptr, len, 0, len)
        }
        free(ptr)
    }
}

private let mbProgressTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?,
    UnsafePointer<CChar>?,
    UInt32
) -> Void = { ctx, stagePtr, msgPtr, pct in
    guard let ctx else { return }
    let box = Unmanaged<ProgressCallbackBox>.fromOpaque(ctx).takeUnretainedValue()
    let stage = stagePtr.map { String(cString: $0) } ?? "progress"
    let msg = msgPtr.map { String(cString: $0) } ?? ""
    box.handler(stage, msg, pct)
}

private let mbTwoFactorTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> Void = { ctx, jsonPtr in
    guard let ctx, let jsonPtr else { return }
    let box = Unmanaged<TwoFactorCallbackBox>.fromOpaque(ctx).takeUnretainedValue()
    box.handler(String(cString: jsonPtr))
}
#endif

// MARK: - SelfSigner Runtime Engine (All Cross-Task Payloads Are Sendable Data/Structs)

final class SelfSignerRuntime: @unchecked Sendable {
    static let shared = SelfSignerRuntime()

    private let initLock = NSLock()
    private var didInit = false
    private let workerQueue = DispatchQueue(
        label: "com.local.mistakebook.selfsigner.ffi",
        qos: .userInitiated,
        attributes: .concurrent
    )

    static var isRustSignerLinked: Bool {
        #if canImport(MistakeBookSigner)
        return true
        #else
        return false
        #endif
    }

    func ensureInitialized() {
        initLock.lock()
        defer { initLock.unlock() }
        guard !didInit else { return }
        didInit = true
        #if canImport(MistakeBookSigner)
        let callbacks = MbKeychainCallbacks(
            ctx: nil,
            set: mbKeychainSetTrampoline,
            get: mbKeychainGetTrampoline,
            remove: mbKeychainRemoveTrampoline,
            free_host_string: mbKeychainFreeTrampoline
        )
        mb_signer_init(callbacks)
        #endif
        PairingFileStore.cleanupStaleTempFiles()
    }

    /// Decodes a Rust FFI JSON envelope and returns the serialized JSON `Data` of `envelope.data`.
    private func decodeEnvelopeData(_ ptr: UnsafeMutablePointer<CChar>?) throws -> Data {
        #if canImport(MistakeBookSigner)
        guard let ptr else {
            throw SelfSignerError.codedBridgeFailure(code: "empty_response", message: "签名核心返回了空响应。")
        }
        defer { mb_signer_free_string(ptr) }
        let jsonStr = String(cString: ptr)
        guard let rawData = jsonStr.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            throw SelfSignerError.codedBridgeFailure(code: "invalid_json", message: "解析签名核心 JSON 响应失败。")
        }
        let ok = (dict["ok"] as? Bool) ?? false
        if ok {
            if let payload = dict["data"] {
                if payload is NSNull {
                    return Data("null".utf8)
                }
                return try JSONSerialization.data(withJSONObject: payload)
            }
            return Data("{}".utf8)
        }
        if let errDict = dict["error"] as? [String: Any],
           let message = errDict["message"] as? String {
            let code = (errDict["code"] as? String)?.nilIfEmpty ?? "bridge_error"
            throw SelfSignerError.codedBridgeFailure(code: code, message: message)
        }
        throw SelfSignerError.codedBridgeFailure(code: "bridge_error", message: "签名核心操作失败。")
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库，请使用 CI 编译的完整 iOS IPA。")
        #endif
    }

    func runOnWorker<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            workerQueue.async {
                do {
                    continuation.resume(returning: try work())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func getSigningStatusJsonData() async -> Data {
        ensureInitialized()
        let prov = EmbeddedProvisioningSummary.parseCurrentBundle()
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
        let buildNumber = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "0"
        let bundleId = Bundle.main.bundleIdentifier ?? "com.local.mistakebook"
        let existingPairing = PairingFileStore.resolveExistingPairingURL()
        let savedAppleId = SelfSignerKeychain.loadSavedAppleId()
        let hasSavedCreds = SelfSignerKeychain.loadSavedCredentials() != nil

        var activeAppleId = savedAppleId
        var signedIn = hasSavedCreds
        var activeTeamName = prov.teamName
        var paidTeam = false
        var preparedPackage: Any = NSNull()

        #if canImport(MistakeBookSigner)
        if let accData = try? await getAccountStatusJsonData(),
           let accDict = try? JSONSerialization.jsonObject(with: accData) as? [String: Any] {
            let memSignedIn = (accDict["signedIn"] as? Bool) ?? false
            if memSignedIn {
                signedIn = true
                if let aid = accDict["appleId"] as? String, !aid.isEmpty {
                    activeAppleId = aid
                }
                if let tn = accDict["teamName"] as? String, !tn.isEmpty {
                    activeTeamName = tn
                }
                paidTeam = (accDict["paidTeam"] as? Bool) ?? false
            }
        }
        if let prepData = try? await getPreparedInfoJsonData(),
           let prepObj = try? JSONSerialization.jsonObject(with: prepData, options: [.fragmentsAllowed]),
           !(prepObj is NSNull) {
            preparedPackage = prepObj
        }
        #endif

        let payload: [String: Any] = [
            "appVersion": appVersion,
            "buildNumber": buildNumber,
            "bundleId": bundleId,
            "isProvisioned": prov.isProvisioned,
            "teamName": activeTeamName ?? NSNull(),
            "teamId": prov.teamId ?? NSNull(),
            "expiresAtIso": prov.expiresAtIso ?? NSNull(),
            "expiresAtUnix": prov.expiresAtUnix ?? NSNull(),
            "remainingSeconds": prov.remainingSeconds ?? NSNull(),
            "hasPairingFile": existingPairing != nil,
            "pairingFilePath": existingPairing != nil ? PairingFileStore.defaultRelativeDisplayPath : NSNull(),
            "signedIn": signedIn,
            "appleId": activeAppleId ?? NSNull(),
            "hasSavedCredentials": hasSavedCreds,
            "paidTeam": paidTeam,
            "hasPreparedPackage": !(preparedPackage is NSNull),
            "preparedPackage": preparedPackage,
            "rustSignerLinked": Self.isRustSignerLinked
        ]
        return (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    }

    private func getAccountStatusJsonData() async throws -> Data {
        #if canImport(MistakeBookSigner)
        return try await runOnWorker {
            let ptr = mb_signer_get_account_status()
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        return Data("{}".utf8)
        #endif
    }

    private func getPreparedInfoJsonData() async throws -> Data {
        #if canImport(MistakeBookSigner)
        let cachePath = PairingFileStore.cacheDirectory.path
        return try await runOnWorker {
            let ptr = cachePath.withCString { cCache in
                mb_signer_get_prepared_info(cCache)
            }
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        return Data("null".utf8)
        #endif
    }

    func checkLoopbackAndPairingJsonData(loopbackIp: String?) async throws -> Data {
        ensureInitialized()
        let pairingPath = PairingFileStore.resolveExistingPairingURL()?.path ?? PairingFileStore.canonicalPairingURL.path
        let targetIp = loopbackIp?.trimmingCharacters(in: .whitespacesAndNewlines)
        #if canImport(MistakeBookSigner)
        return try await runOnWorker {
            let ptr: UnsafeMutablePointer<CChar>? = pairingPath.withCString { cPairing in
                if let ip = targetIp, !ip.isEmpty {
                    return ip.withCString { cIp in
                        mb_signer_check_loopback_and_pairing(cPairing, cIp)
                    }
                }
                return mb_signer_check_loopback_and_pairing(cPairing, nil)
            }
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法探测 10.7.0.1 回环通道。")
        #endif
    }

    func appleSignInJsonData(
        appleId: String,
        password: String,
        anisetteUrl: String?,
        saveCredentials: Bool,
        onTwoFactorJson: @escaping @Sendable (String) -> Void
    ) async throws -> Data {
        ensureInitialized()
        let cleanEmail = appleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanEmail.isEmpty && !password.isEmpty else {
            throw SelfSignerError.invalidInput("请输入完整的 Apple ID 邮箱与密码。")
        }
        let cleanAnisette = anisetteUrl?.trimmingCharacters(in: .whitespacesAndNewlines)

        #if canImport(MistakeBookSigner)
        let data = try await runOnWorker { () -> Data in
            let box = TwoFactorCallbackBox(onTwoFactorJson)
            let opaque = Unmanaged.passRetained(box).toOpaque()
            defer { Unmanaged<TwoFactorCallbackBox>.fromOpaque(opaque).release() }

            let ptr: UnsafeMutablePointer<CChar>? = cleanEmail.withCString { cEmail in
                password.withCString { cPass in
                    if let ani = cleanAnisette, !ani.isEmpty {
                        return ani.withCString { cAni in
                            mb_signer_apple_sign_in(cEmail, cPass, cAni, mbTwoFactorTrampoline, opaque)
                        }
                    }
                    return mb_signer_apple_sign_in(cEmail, cPass, nil, mbTwoFactorTrampoline, opaque)
                }
            }
            return try self.decodeEnvelopeData(ptr)
        }
        try SelfSignerKeychain.saveAccountCredentials(
            appleId: cleanEmail,
            password: saveCredentials ? password : nil
        )
        return data
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法执行端内 Apple 登录。")
        #endif
    }

    func submit2FA(nonce: UInt64, action: String, code: String?, numberId: UInt32) async throws {
        ensureInitialized()
        #if canImport(MistakeBookSigner)
        _ = try await runOnWorker { () -> Bool in
            let ptr: UnsafeMutablePointer<CChar>? = action.withCString { cAction in
                if let code, !code.isEmpty {
                    return code.withCString { cCode in
                        mb_signer_submit_2fa(nonce, cAction, cCode, numberId)
                    }
                }
                return mb_signer_submit_2fa(nonce, cAction, nil, numberId)
            }
            _ = try self.decodeEnvelopeData(ptr)
            return true
        }
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库。")
        #endif
    }

    func appleSignOut() async throws {
        ensureInitialized()
        var rustError: Error?
        #if canImport(MistakeBookSigner)
        do {
            _ = try await runOnWorker { () -> Bool in
                let ptr = mb_signer_sign_out()
                _ = try self.decodeEnvelopeData(ptr)
                return true
            }
        } catch {
            rustError = error
        }
        #endif
        var keychainError: Error?
        do {
            try SelfSignerKeychain.clearAllAccountCredentials()
        } catch {
            keychainError = error
        }
        if let keychainError {
            throw keychainError
        }
        if let rustError {
            throw rustError
        }
    }

    func resetAnisetteCache() async throws -> Int {
        ensureInitialized()
        var removedCount = 0
        #if canImport(MistakeBookSigner)
        let data = try await runOnWorker { () -> Data in
            let ptr = mb_signer_reset_anisette_cache()
            return try self.decodeEnvelopeData(ptr)
        }
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let count = json["removedCount"] as? Int {
            removedCount += count
        }
        #endif
        let cacheDir = PairingFileStore.cacheDirectory
        let fileNames = ["adi.pb", "anisette_state", "ani_state", "ani_state_2", "ani_state_3"]
        for dir in [cacheDir, cacheDir.appendingPathComponent("anisette", isDirectory: true)] {
            for name in fileNames {
                let candidate = dir.appendingPathComponent(name)
                if let vals = try? candidate.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                   vals.isSymbolicLink != true, vals.isRegularFile == true {
                    if (try? FileManager.default.removeItem(at: candidate)) != nil {
                        removedCount += 1
                    }
                }
            }
        }
        return removedCount
    }

    func clearPreparedPackage() async throws {
        ensureInitialized()
        let cachePath = PairingFileStore.cacheDirectory.path
        #if canImport(MistakeBookSigner)
        _ = try await runOnWorker { () -> Bool in
            let ptr = cachePath.withCString { cCache in
                mb_signer_clear_prepared(cCache)
            }
            _ = try self.decodeEnvelopeData(ptr)
            return true
        }
        #else
        let prepared = PairingFileStore.cacheDirectory.appendingPathComponent("prepared", isDirectory: true)
        try? FileManager.default.removeItem(at: prepared)
        #endif
    }

    func prepareRenewalOrUpdateJsonData(
        ipaUrl: String?,
        expectedSha256: String?,
        targetVersion: String?,
        mirrorUrl: String?,
        anisetteUrl: String?,
        loopbackIp: String?,
        removeExtensions: Bool,
        silent: Bool,
        onTwoFactorJson: @escaping @Sendable (String) -> Void,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> Data {
        ensureInitialized()
        guard let pairingURL = PairingFileStore.resolveExistingPairingURL() else {
            throw SelfSignerError.invalidInput("尚未导入设备配对文件（Pairing File）。请先通过桌面端安装助手安装，或在高级设置中导入配对文件。")
        }

        // 若冷启动后内存会话尚未建立，尝试使用 Keychain 中保存的凭据自动恢复会话
        let accData = try await getAccountStatusJsonData()
        let accDict = (try? JSONSerialization.jsonObject(with: accData) as? [String: Any]) ?? [:]
        let memSignedIn = (accDict["signedIn"] as? Bool) ?? false
        if !memSignedIn {
            guard let creds = SelfSignerKeychain.loadSavedCredentials() else {
                throw SelfSignerError.invalidInput("请先登录你的 Apple 账号，再准备续签或更新。")
            }
            onProgress("auth", "正在恢复 Apple 开发者会话…", 2)
            _ = try await appleSignInJsonData(
                appleId: creds.appleId,
                password: creds.password,
                anisetteUrl: anisetteUrl,
                saveCredentials: true
            ) { twoFaJson in
                if silent {
                    if let d = twoFaJson.data(using: .utf8),
                       let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                       let nonceNum = obj["nonce"] as? NSNumber {
                        let nonce = nonceNum.uint64Value
                        Task {
                            try? await SelfSignerRuntime.shared.submit2FA(
                                nonce: nonce,
                                action: "cancel",
                                code: nil,
                                numberId: 0
                            )
                        }
                    }
                } else {
                    onTwoFactorJson(twoFaJson)
                }
            }
        }

        let cacheDir = PairingFileStore.cacheDirectory
        let resolvedVersion = targetVersion?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "local")

        let inputPathToSign: URL
        let cleanupURL: URL?

        if let rawUrl = ipaUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty {
            let downloaded = try await StreamingIpaDownloader.downloadAndVerify(
                urlString: rawUrl,
                mirrorUrl: mirrorUrl,
                expectedSha256: expectedSha256,
                destinationDir: cacheDir,
                onProgress: onProgress
            )
            inputPathToSign = downloaded
            cleanupURL = downloaded
        } else {
            onProgress("bundle", "正在打包当前已安装版本用于离线续签…", 20)
            let copiedApp = try await runOnWorker {
                try self.copyCurrentBundleForRenewal(into: cacheDir)
            }
            inputPathToSign = copiedApp
            cleanupURL = copiedApp.deletingLastPathComponent()
        }

        defer {
            if let cleanupURL {
                try? FileManager.default.removeItem(at: cleanupURL)
            }
        }

        #if canImport(MistakeBookSigner)
        let ipaPathStr = inputPathToSign.path
        let expectedShaStr = ipaUrl != nil ? expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        let cachePathStr = cacheDir.path
        let pairingPathStr = pairingURL.path
        let loopbackStr = loopbackIp?.trimmingCharacters(in: .whitespacesAndNewlines)

        return try await runOnWorker { () -> Data in
            let box = ProgressCallbackBox { stage, msg, rustPct in
                // 将 Rust 签名进度 0..100 映射至整体 36..100
                let mapped = 36 + (min(rustPct, 100) * 64 / 100)
                onProgress(stage, msg, mapped)
            }
            let opaque = Unmanaged.passRetained(box).toOpaque()
            defer { Unmanaged<ProgressCallbackBox>.fromOpaque(opaque).release() }

            let ptr: UnsafeMutablePointer<CChar>? = ipaPathStr.withCString { cIpa in
                resolvedVersion.withCString { cVer in
                    cachePathStr.withCString { cCache in
                        pairingPathStr.withCString { cPairing in
                            Self.withOptionalCString(expectedShaStr) { cSha in
                                Self.withOptionalCString(loopbackStr) { cIp in
                                    mb_signer_prepare_signed_ipa(
                                        cIpa,
                                        cSha,
                                        cVer,
                                        removeExtensions,
                                        cCache,
                                        cPairing,
                                        cIp,
                                        mbProgressTrampoline,
                                        opaque
                                    )
                                }
                            }
                        }
                    }
                }
            }
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法执行离线重签名。")
        #endif
    }

    func installPreparedPackageJsonData(
        loopbackIp: String?,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> Data {
        ensureInitialized()
        guard let pairingURL = PairingFileStore.resolveExistingPairingURL() else {
            throw SelfSignerError.invalidInput("尚未导入设备配对文件（Pairing File）。")
        }
        let cachePathStr = PairingFileStore.cacheDirectory.path
        let pairingPathStr = pairingURL.path
        let loopbackStr = loopbackIp?.trimmingCharacters(in: .whitespacesAndNewlines)

        #if canImport(MistakeBookSigner)
        return try await runOnWorker { () -> Data in
            let box = ProgressCallbackBox(onProgress)
            let opaque = Unmanaged.passRetained(box).toOpaque()
            defer { Unmanaged<ProgressCallbackBox>.fromOpaque(opaque).release() }

            let ptr: UnsafeMutablePointer<CChar>? = cachePathStr.withCString { cCache in
                pairingPathStr.withCString { cPairing in
                    Self.withOptionalCString(loopbackStr) { cIp in
                        mb_signer_install_prepared_ipa(
                            cCache,
                            cPairing,
                            cIp,
                            mbProgressTrampoline,
                            opaque
                        )
                    }
                }
            }
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法执行本机覆盖安装。")
        #endif
    }

    private func ensureAppleSessionActive(
        anisetteUrl: String?,
        silent: Bool,
        onTwoFactorJson: @escaping @Sendable (String) -> Void,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws {
        let accData = try await getAccountStatusJsonData()
        let accDict = (try? JSONSerialization.jsonObject(with: accData) as? [String: Any]) ?? [:]
        let memSignedIn = (accDict["signedIn"] as? Bool) ?? false
        guard !memSignedIn else { return }

        guard let creds = SelfSignerKeychain.loadSavedCredentials() else {
            throw SelfSignerError.invalidInput("请先登录你的 Apple 账号，再进行签名或安装。")
        }
        onProgress("auth", "正在恢复 Apple 开发者会话…", 2)
        _ = try await appleSignInJsonData(
            appleId: creds.appleId,
            password: creds.password,
            anisetteUrl: anisetteUrl,
            saveCredentials: true
        ) { twoFaJson in
            if silent {
                if let d = twoFaJson.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                   let nonceNum = obj["nonce"] as? NSNumber {
                    let nonce = nonceNum.uint64Value
                    Task {
                        try? await SelfSignerRuntime.shared.submit2FA(
                            nonce: nonce,
                            action: "cancel",
                            code: nil,
                            numberId: 0
                        )
                    }
                }
            } else {
                onTwoFactorJson(twoFaJson)
            }
        }
    }

    func inspectLocalIpaJsonData(stagedURL: URL) async throws -> Data {
        ensureInitialized()
        let stagedPath = stagedURL.path
        let currentBundleId = Bundle.main.bundleIdentifier ?? "com.local.mistakebook"

        #if canImport(MistakeBookSigner)
        let rawData = try await runOnWorker { () -> Data in
            let ptr: UnsafeMutablePointer<CChar>? = stagedPath.withCString { cPath in
                currentBundleId.withCString { cBid in
                    mb_signer_inspect_ipa(cPath, cBid)
                }
            }
            return try self.decodeEnvelopeData(ptr)
        }
        var dict = (try? JSONSerialization.jsonObject(with: rawData) as? [String: Any]) ?? [:]
        dict["cancelled"] = false
        dict["stagedPath"] = stagedPath
        return try JSONSerialization.data(withJSONObject: dict)
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法解析本地 IPA。")
        #endif
    }

    func stageAndInspectPickedIpaJsonData(pickedURL: URL) async throws -> Data {
        ensureInitialized()
        let stagedURL = try await runOnWorker { () -> URL in
            try LocalIpaStore.copySecurityScopedIpaToStaging(pickedURL)
        }
        do {
            return try await inspectLocalIpaJsonData(stagedURL: stagedURL)
        } catch {
            try? FileManager.default.removeItem(at: stagedURL)
            throw error
        }
    }

    func installLocalIpaJsonData(
        stagedPath: String,
        removeExtensions: Bool,
        cacheForRenewal: Bool,
        anisetteUrl: String?,
        loopbackIp: String?,
        onTwoFactorJson: @escaping @Sendable (String) -> Void,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> Data {
        ensureInitialized()
        guard let pairingURL = PairingFileStore.resolveExistingPairingURL() else {
            throw SelfSignerError.invalidInput("尚未导入设备配对文件（Pairing File）。请先通过桌面端安装助手安装，或在高级设置中导入配对文件。")
        }
        guard let stagedURL = LocalIpaStore.validatedFileURL(stagedPath, inside: LocalIpaStore.stagingDirectory),
              FileManager.default.fileExists(atPath: stagedURL.path) else {
            throw SelfSignerError.invalidInput("暂存的本地 IPA 文件已不存在，请重新从「文件」选择。")
        }

        try await ensureAppleSessionActive(
            anisetteUrl: anisetteUrl,
            silent: false,
            onTwoFactorJson: onTwoFactorJson,
            onProgress: onProgress
        )

        let rawOutcomeData = try await runLocalIpaSignAndInstall(
            ipaURL: stagedURL,
            removeExtensions: removeExtensions,
            pairingURL: pairingURL,
            loopbackIp: loopbackIp,
            onProgress: onProgress
        )

        var dict = (try? JSONSerialization.jsonObject(with: rawOutcomeData) as? [String: Any]) ?? [:]
        let mode = dict["mode"] as? String ?? ""

        if mode == "self_prepared" {
            // 本应用更新包已离线重签暂存至 Caches/MistakeBookSelfSigner/prepared/，立刻清理原暂存 IPA
            try? FileManager.default.removeItem(at: stagedURL)
            return try JSONSerialization.data(withJSONObject: dict)
        }

        if mode == "third_party_installed" {
            if cacheForRenewal {
                let origBid = (dict["originalBundleId"] as? String) ?? "unknown.app"
                let cached = try await runOnWorker { () -> (path: String, sizeBytes: Int64) in
                    try LocalIpaStore.cacheThirdPartyIpa(from: stagedURL, originalBundleId: origBid)
                }
                dict["cachedIpaPath"] = cached.path
                dict["cachedSizeBytes"] = cached.sizeBytes
            } else {
                try? FileManager.default.removeItem(at: stagedURL)
                dict["cachedIpaPath"] = NSNull()
                dict["cachedSizeBytes"] = 0
            }
            return try JSONSerialization.data(withJSONObject: dict)
        }

        return rawOutcomeData
    }

    func renewCachedThirdPartyAppJsonData(
        cachedIpaPath: String,
        removeExtensions: Bool,
        anisetteUrl: String?,
        loopbackIp: String?,
        onTwoFactorJson: @escaping @Sendable (String) -> Void,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> Data {
        ensureInitialized()
        guard let pairingURL = PairingFileStore.resolveExistingPairingURL() else {
            throw SelfSignerError.invalidInput("尚未导入设备配对文件（Pairing File）。")
        }
        guard let cachedURL = LocalIpaStore.validatedFileURL(cachedIpaPath, inside: LocalIpaStore.sideloadCacheDirectory),
              FileManager.default.fileExists(atPath: cachedURL.path) else {
            throw SelfSignerError.invalidInput("未找到该应用的本地缓存 IPA 文件，请重新从「文件」选择原 IPA 安装。")
        }

        try await ensureAppleSessionActive(
            anisetteUrl: anisetteUrl,
            silent: false,
            onTwoFactorJson: onTwoFactorJson,
            onProgress: onProgress
        )

        let rawOutcomeData = try await runLocalIpaSignAndInstall(
            ipaURL: cachedURL,
            removeExtensions: removeExtensions,
            pairingURL: pairingURL,
            loopbackIp: loopbackIp,
            onProgress: onProgress
        )

        var dict = (try? JSONSerialization.jsonObject(with: rawOutcomeData) as? [String: Any]) ?? [:]
        dict["cachedIpaPath"] = cachedURL.path
        dict["cachedSizeBytes"] = LocalIpaStore.fileSizeBytes(at: cachedURL)
        return try JSONSerialization.data(withJSONObject: dict)
    }

    private func runLocalIpaSignAndInstall(
        ipaURL: URL,
        removeExtensions: Bool,
        pairingURL: URL,
        loopbackIp: String?,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> Data {
        #if canImport(MistakeBookSigner)
        let ipaPathStr = ipaURL.path
        let currentBundleId = Bundle.main.bundleIdentifier ?? "com.local.mistakebook"
        let cachePathStr = PairingFileStore.cacheDirectory.path
        let pairingPathStr = pairingURL.path
        let loopbackStr = loopbackIp?.trimmingCharacters(in: .whitespacesAndNewlines)

        return try await runOnWorker { () -> Data in
            let box = ProgressCallbackBox(onProgress)
            let opaque = Unmanaged.passRetained(box).toOpaque()
            defer { Unmanaged<ProgressCallbackBox>.fromOpaque(opaque).release() }

            let ptr: UnsafeMutablePointer<CChar>? = ipaPathStr.withCString { cIpa in
                currentBundleId.withCString { cCurBid in
                    cachePathStr.withCString { cCache in
                        pairingPathStr.withCString { cPairing in
                            Self.withOptionalCString(loopbackStr) { cIp in
                                mb_signer_sign_and_install_local_ipa(
                                    cIpa,
                                    cCurBid,
                                    removeExtensions,
                                    cCache,
                                    cPairing,
                                    cIp,
                                    mbProgressTrampoline,
                                    opaque
                                )
                            }
                        }
                    }
                }
            }
            return try self.decodeEnvelopeData(ptr)
        }
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 Rust 签名静态库，无法签名或安装本地 IPA。")
        #endif
    }

    static func resolveAppBundle(in dir: URL) -> URL? {
        let fm = FileManager.default
        let isValidAppBundle: (URL) -> Bool = { url in
            guard url.pathExtension.lowercased() == "app" else { return false }
            let infoPlist = url.appendingPathComponent("Info.plist", isDirectory: false)
            return fm.fileExists(atPath: infoPlist.path)
        }

        if isValidAppBundle(dir) {
            return dir
        }

        let payloadDir = dir.appendingPathComponent("Payload", isDirectory: true)
        if let payloadChildren = try? fm.contentsOfDirectory(at: payloadDir, includingPropertiesForKeys: nil) {
            if let match = payloadChildren
                .sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                .first(where: isValidAppBundle) {
                return match
            }
        }

        if let directChildren = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
            if let match = directChildren
                .sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                .first(where: isValidAppBundle) {
                return match
            }
        }

        return nil
    }

    private func copyCurrentBundleForRenewal(into cacheDir: URL) throws -> URL {
        guard let srcBundle = Self.resolveAppBundle(in: Bundle.main.bundleURL) else {
            throw SelfSignerError.bridgeFailure("未能在当前安装包中定位有效的 .app 目录（缺少 Info.plist）。")
        }
        let workRoot = cacheDir.appendingPathComponent("renew-copy-\(UUID().uuidString)", isDirectory: true)
        let appName: String
        if srcBundle.pathExtension.lowercased() == "app", !srcBundle.lastPathComponent.isEmpty {
            appName = srcBundle.lastPathComponent
        } else if let execName = (Bundle.main.infoDictionary?["CFBundleExecutable"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
            appName = execName.hasSuffix(".app") ? execName : "\(execName).app"
        } else if let bundleName = (Bundle.main.infoDictionary?["CFBundleName"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
            appName = bundleName.hasSuffix(".app") ? bundleName : "\(bundleName).app"
        } else {
            throw SelfSignerError.bridgeFailure("无法确定当前应用 .app 包名。")
        }
        let dstBundle = workRoot.appendingPathComponent(appName, isDirectory: true)

        try FileManager.default.createDirectory(at: dstBundle, withIntermediateDirectories: true)
        let items = try FileManager.default.contentsOfDirectory(at: srcBundle, includingPropertiesForKeys: nil)
        let skipNames: Set<String> = ["_CodeSignature", "SC_Info", "embedded.mobileprovision"]
        for item in items {
            if skipNames.contains(item.lastPathComponent) {
                continue
            }
            let dstItem = dstBundle.appendingPathComponent(item.lastPathComponent)
            try FileManager.default.copyItem(at: item, to: dstItem)
        }
        guard let resolvedDst = Self.resolveAppBundle(in: workRoot) else {
            try? FileManager.default.removeItem(at: workRoot)
            throw SelfSignerError.bridgeFailure("复制后的续签应用包缺少有效 Info.plist。")
        }
        // 同步清理嵌入式扩展（如 PlugIns/MistakeBookLiveActivity.appex）中的旧签名文件，避免残留旧描述文件干扰重签
        Self.stripNestedSignatureArtifacts(in: resolvedDst, skipNames: skipNames)
        return resolvedDst
    }

    private static func stripNestedSignatureArtifacts(in appBundle: URL, skipNames: Set<String>) {
        let fm = FileManager.default
        for subdir in ["PlugIns", "Extensions", "Watch"] {
            let dir = appBundle.appendingPathComponent(subdir, isDirectory: true)
            guard let children = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
                continue
            }
            for child in children {
                let ext = child.pathExtension.lowercased()
                guard ext == "appex" || ext == "app" else { continue }
                for name in skipNames {
                    let target = child.appendingPathComponent(name)
                    if fm.fileExists(atPath: target.path) {
                        try? fm.removeItem(at: target)
                    }
                }
                if ext == "app" {
                    stripNestedSignatureArtifacts(in: child, skipNames: skipNames)
                }
            }
        }
    }

    private static func withOptionalCString<R>(_ value: String?, _ body: (UnsafePointer<CChar>?) -> R) -> R {
        if let value, !value.isEmpty {
            return value.withCString { body($0) }
        }
        return body(nil)
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}

// MARK: - Expiry Reminder Local Notifications (48h & 12h Deduplicated)

private struct ScheduledReminderItem: Sendable {
    let id: String
    let fireAtUnix: Int64
}

private struct ScheduleReminderSummary: Sendable {
    let authorized: Bool
    let scheduledCount: Int
    let reminders: [ScheduledReminderItem]
}

enum ExpiryReminderScheduler {
    private static let id48h = "com.local.mistakebook.signing.expiry.48h"
    private static let id12h = "com.local.mistakebook.signing.expiry.12h"

    @MainActor
    static var reminder48hTitle: String = "错题本签名将于 2 天后到期"
    @MainActor
    static var reminder48hBody: String = "请打开错题本检查续签准备状态并点按「安装」，防止签名过期后无法打开。"
    @MainActor
    static var reminder12hTitle: String = "错题本签名即将于 12 小时内到期"
    @MainActor
    static var reminder12hBody: String = "请尽快打开错题本进入「安装签名与更新」点按「安装」完成续期。"

    @MainActor
    static func applyLocaleStrings(
        title48h: String?,
        body48h: String?,
        title12h: String?,
        body12h: String?
    ) {
        if let v = title48h?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            reminder48hTitle = v
        }
        if let v = body48h?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            reminder48hBody = v
        }
        if let v = title12h?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            reminder12hTitle = v
        }
        if let v = body12h?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            reminder12hBody = v
        }
        let updatedTitle48h = reminder48hTitle
        let updatedBody48h = reminder48hBody
        let updatedTitle12h = reminder12hTitle
        let updatedBody12h = reminder12hBody
        Task {
            await reschedulePendingReminders(
                title48h: updatedTitle48h,
                body48h: updatedBody48h,
                title12h: updatedTitle12h,
                body12h: updatedBody12h
            )
        }
    }

    private static func reschedulePendingReminders(
        title48h: String,
        body48h: String,
        title12h: String,
        body12h: String
    ) async {
        let center = UNUserNotificationCenter.current()
        let pending = await center.pendingNotificationRequests()
        for request in pending {
            let localized: (title: String, body: String)?
            switch request.identifier {
            case id48h:
                localized = (title48h, body48h)
            case id12h:
                localized = (title12h, body12h)
            default:
                localized = nil
            }
            guard let localized else { continue }

            let nextTrigger: UNNotificationTrigger?
            if let intervalTrigger = request.trigger as? UNTimeIntervalNotificationTrigger,
               let fireDate = intervalTrigger.nextTriggerDate() {
                let remaining = fireDate.timeIntervalSinceNow
                guard remaining > 1 else { continue }
                nextTrigger = UNTimeIntervalNotificationTrigger(timeInterval: remaining, repeats: false)
            } else {
                nextTrigger = request.trigger
            }
            guard let nextTrigger else { continue }

            let content = UNMutableNotificationContent()
            content.title = localized.title
            content.body = localized.body
            content.sound = request.content.sound ?? .default
            content.userInfo = request.content.userInfo

            let updatedRequest = UNNotificationRequest(
                identifier: request.identifier,
                content: content,
                trigger: nextTrigger
            )
            try? await center.add(updatedRequest)
        }
    }

    fileprivate static func schedule(expiresAtUnix overrideUnix: Int64?) async -> ScheduleReminderSummary {
        let resolvedExpiry: Int64?
        if let overrideUnix, overrideUnix > 0 {
            resolvedExpiry = overrideUnix
        } else {
            resolvedExpiry = EmbeddedProvisioningSummary.parseCurrentBundle().expiresAtUnix
        }

        let center = UNUserNotificationCenter.current()
        let authorized = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        center.removePendingNotificationRequests(withIdentifiers: [id48h, id12h])

        guard authorized, let expiry = resolvedExpiry else {
            return ScheduleReminderSummary(authorized: authorized, scheduledCount: 0, reminders: [])
        }

        let localizedCopy = await MainActor.run {
            (reminder48hTitle, reminder48hBody, reminder12hTitle, reminder12hBody)
        }
        let now = Int64(Date().timeIntervalSince1970)
        let specs: [(id: String, leadSeconds: Int64, title: String, body: String)] = [
            (
                id48h,
                48 * 3600,
                localizedCopy.0,
                localizedCopy.1
            ),
            (
                id12h,
                12 * 3600,
                localizedCopy.2,
                localizedCopy.3
            )
        ]

        var scheduled: [ScheduledReminderItem] = []
        for spec in specs {
            let fireAt = expiry - spec.leadSeconds
            let interval = TimeInterval(fireAt - now)
            guard interval > 60 else { continue }

            let content = UNMutableNotificationContent()
            content.title = spec.title
            content.body = spec.body
            content.sound = .default

            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: interval, repeats: false)
            let req = UNNotificationRequest(identifier: spec.id, content: content, trigger: trigger)
            do {
                try await center.add(req)
                scheduled.append(ScheduledReminderItem(id: spec.id, fireAtUnix: fireAt))
            } catch {
                // 忽略单条排程失败，继续处理剩余提醒
            }
        }

        return ScheduleReminderSummary(
            authorized: authorized,
            scheduledCount: scheduled.count,
            reminders: scheduled
        )
    }
}

// MARK: - Native Document Pickers (@MainActor)

@MainActor
private final class PairingDocumentPickerCoordinator: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private var continuation: CheckedContinuation<URL?, Never>?
    private var retainedSelf: PairingDocumentPickerCoordinator?

    func present(from viewController: UIViewController) async -> URL? {
        guard continuation == nil,
              viewController.presentedViewController == nil,
              !viewController.isBeingDismissed else {
            return nil
        }
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            self.retainedSelf = self

            var types: [UTType] = [.propertyList, .xml, .data]
            if let itemType = UTType(filenameExtension: "mobiledevicepairing") {
                types.append(itemType)
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            picker.presentationController?.delegate = self
            viewController.present(picker, animated: true) { [weak self, weak viewController, weak picker] in
                guard let self, let picker else { return }
                if picker.presentingViewController == nil && viewController?.presentedViewController !== picker {
                    self.finish(nil)
                }
            }
        }
    }

    private func finish(_ url: URL?) {
        guard let cont = continuation else { return }
        continuation = nil
        retainedSelf = nil
        cont.resume(returning: url)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finish(urls.first)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finish(nil)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(nil)
    }
}

@MainActor
private final class IpaDocumentPickerCoordinator: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private var continuation: CheckedContinuation<URL?, Never>?
    private var retainedSelf: IpaDocumentPickerCoordinator?

    func present(from viewController: UIViewController) async -> URL? {
        guard continuation == nil,
              viewController.presentedViewController == nil,
              !viewController.isBeingDismissed else {
            return nil
        }
        return await withCheckedContinuation { continuation in
            self.continuation = continuation
            self.retainedSelf = self

            var types: [UTType] = []
            if let ipaType = UTType(filenameExtension: "ipa") {
                types.append(ipaType)
            }
            types.append(contentsOf: [.archive, .zip, .data])
            // 使用 asCopy: false 避免系统额外全量拷贝，随后手动 security-scoped 流式拷贝至 <tmp>/ipa-staging/
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            picker.presentationController?.delegate = self
            viewController.present(picker, animated: true) { [weak self, weak viewController, weak picker] in
                guard let self, let picker else { return }
                if picker.presentingViewController == nil && viewController?.presentedViewController !== picker {
                    self.finish(nil)
                }
            }
        }
    }

    private func finish(_ url: URL?) {
        guard let cont = continuation else { return }
        continuation = nil
        retainedSelf = nil
        cont.resume(returning: url)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finish(urls.first)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finish(nil)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finish(nil)
    }
}

// MARK: - Capacitor Plugin Methods Extension

extension NativeIOSKitPlugin {
    private static func decodeDict(_ data: Data) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private static func rejectCall(_ call: CAPPluginCall, error: Error) {
        if let signerError = error as? SelfSignerError {
            call.reject(signerError.localizedDescription, signerError.errorCode, signerError)
        } else if let keychainError = error as? SelfSignerKeychainError {
            call.reject(keychainError.localizedDescription, keychainError.errorCode, keychainError)
        } else {
            call.reject(error.localizedDescription, "unknown_error", error)
        }
    }

    @MainActor
    func handleIncomingPairingDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "mistakebook",
              url.host?.lowercased() == "pairing" else {
            return
        }
        let rawString = url.absoluteString
        guard rawString.utf8.count <= PairingFileStore.maxEncodedSchemeBytes else {
            notifyListeners(
                "selfSigningPairingImported",
                data: [
                    "imported": false,
                    "requiresConfirmation": false,
                    "source": "url_scheme",
                    "error": "配对导入链接过长（超过 2.8 MB 安全上限），已拒绝解析。"
                ],
                retainUntilConsumed: true
            )
            return
        }

        Task { [weak self] in
            do {
                let (token, validatedUdid, hasExisting) = try await SelfSignerRuntime.shared.runOnWorker { () -> (String, String?, Bool) in
                    let data = try PairingFileStore.decodePairingSchemeURL(rawString)
                    let udid = try PairingFileStore.validatePairingData(data)
                    let existing = PairingFileStore.resolveExistingPairingURL() != nil
                    let pendingToken = PendingPairingTokenStore.store(data)
                    return (pendingToken, udid, existing)
                }

                // 无论本机是否已有配对文件，DeepLink 一律强制二次确认；载荷留在原生侧以 UUID 临时 token 引用
                await MainActor.run { [weak self] in
                    self?.notifyListeners(
                        "selfSigningPairingImported",
                        data: [
                            "imported": false,
                            "requiresConfirmation": true,
                            "hasExistingPairing": hasExisting,
                            "source": "url_scheme",
                            "udid": validatedUdid ?? NSNull(),
                            "pendingToken": token
                        ],
                        retainUntilConsumed: true
                    )
                }
            } catch {
                await MainActor.run { [weak self] in
                    self?.notifyListeners(
                        "selfSigningPairingImported",
                        data: [
                            "imported": false,
                            "requiresConfirmation": false,
                            "source": "url_scheme",
                            "error": error.localizedDescription
                        ],
                        retainUntilConsumed: true
                    )
                }
            }
        }
    }

    @objc public func getSigningStatus(_ call: CAPPluginCall) {
        Task {
            let data = await SelfSignerRuntime.shared.getSigningStatusJsonData()
            call.resolve(Self.decodeDict(data))
        }
    }

    @objc public func checkLoopbackAndPairing(_ call: CAPPluginCall) {
        let loopbackIp = call.getString("loopbackIp")
        Task {
            do {
                let data = try await SelfSignerRuntime.shared.checkLoopbackAndPairingJsonData(loopbackIp: loopbackIp)
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func appleSignIn(_ call: CAPPluginCall) {
        let appleId = call.getString("appleId") ?? ""
        let password = call.getString("password") ?? ""
        let anisetteUrl = call.getString("anisetteUrl")
        let saveCredentials = call.getBool("saveCredentials") ?? true

        Task { [weak self] in
            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookAppleSignIn") {
                    try await SelfSignerRuntime.shared.appleSignInJsonData(
                        appleId: appleId,
                        password: password,
                        anisetteUrl: anisetteUrl,
                        saveCredentials: saveCredentials
                    ) { [weak self] twoFaJson in
                        Task { @MainActor [weak self] in
                            if let raw = twoFaJson.data(using: .utf8) {
                                self?.notifyListeners("selfSigningTwoFactorRequired", data: Self.decodeDict(raw))
                            }
                        }
                    }
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func submit2FA(_ call: CAPPluginCall) {
        guard let nonceInt = call.getInt("nonce"), nonceInt > 0 else {
            call.reject("缺少有效的双重认证 nonce。", "invalid_input")
            return
        }
        let action = call.getString("action") ?? "submit"
        let code = call.getString("code")
        let rawNumberId = call.getInt("numberId") ?? 0
        guard rawNumberId >= 0, rawNumberId <= Int(UInt32.max) else {
            call.reject("双重认证号码编号超出有效范围。", "invalid_input")
            return
        }
        let numberId = UInt32(rawNumberId)

        Task {
            do {
                try await SelfSignerRuntime.shared.submit2FA(
                    nonce: UInt64(nonceInt),
                    action: action,
                    code: code,
                    numberId: numberId
                )
                call.resolve(["submitted": true])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func appleSignOut(_ call: CAPPluginCall) {
        Task {
            do {
                try await SelfSignerRuntime.shared.appleSignOut()
                call.resolve(["signedOut": true])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func resetAnisetteCache(_ call: CAPPluginCall) {
        Task {
            do {
                let removed = try await SelfSignerRuntime.shared.resetAnisetteCache()
                call.resolve(["cleared": true, "removedCount": removed])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func prepareRenewalOrUpdate(_ call: CAPPluginCall) {
        let ipaUrl = call.getString("ipaUrl")
        let expectedSha256 = call.getString("expectedSha256")
        let targetVersion = call.getString("targetVersion")
        let mirrorUrl = call.getString("mirrorUrl")
        let anisetteUrl = call.getString("anisetteUrl")
        let loopbackIp = call.getString("loopbackIp")
        let removeExtensions = call.getBool("removeExtensions") ?? false
        let silent = call.getBool("silent") ?? false

        let throttler = ProgressThrottler { [weak self] stage, message, percent in
            guard !silent else { return }
            Task { @MainActor [weak self] in
                self?.notifyListeners("selfSigningProgress", data: [
                    "phase": "prepare",
                    "stage": stage,
                    "message": message,
                    "percent": Int(percent),
                    "targetVersion": targetVersion ?? NSNull()
                ])
            }
        }

        Task { [weak self] in
            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookPrepareSignedIpa") {
                    try await SelfSignerRuntime.shared.prepareRenewalOrUpdateJsonData(
                        ipaUrl: ipaUrl,
                        expectedSha256: expectedSha256,
                        targetVersion: targetVersion,
                        mirrorUrl: mirrorUrl,
                        anisetteUrl: anisetteUrl,
                        loopbackIp: loopbackIp,
                        removeExtensions: removeExtensions,
                        silent: silent,
                        onTwoFactorJson: { [weak self] twoFaJson in
                            Task { @MainActor [weak self] in
                                if let raw = twoFaJson.data(using: .utf8) {
                                    self?.notifyListeners("selfSigningTwoFactorRequired", data: Self.decodeDict(raw))
                                }
                            }
                        },
                        onProgress: { stage, message, percent in
                            throttler.emit(stage: stage, message: message, percent: percent)
                        }
                    )
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func installPreparedPackage(_ call: CAPPluginCall) {
        let loopbackIp = call.getString("loopbackIp")
        let throttler = ProgressThrottler { [weak self] stage, message, percent in
            Task { @MainActor [weak self] in
                self?.notifyListeners("selfSigningProgress", data: [
                    "phase": "install",
                    "stage": stage,
                    "message": message,
                    "percent": Int(percent)
                ])
            }
        }

        Task {
            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookInstallPrepared") {
                    try await SelfSignerRuntime.shared.installPreparedPackageJsonData(
                        loopbackIp: loopbackIp
                    ) { stage, message, percent in
                        throttler.emit(stage: stage, message: message, percent: percent)
                    }
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func clearPreparedPackage(_ call: CAPPluginCall) {
        Task {
            do {
                try await SelfSignerRuntime.shared.clearPreparedPackage()
                call.resolve(["cleared": true])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func importPairingFile(_ call: CAPPluginCall) {
        let pendingToken = call.getString("pendingToken")
        let discardPending = call.getBool("discard") ?? false
        let schemeUrl = call.getString("url")
        let contentBase64 = call.getString("contentBase64")
        let contentUtf8 = call.getString("contentUtf8")

        Task { @MainActor [weak self] in
            do {
                if let pendingToken, !pendingToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if discardPending {
                        PendingPairingTokenStore.discard(pendingToken)
                        call.resolve(["imported": false, "cancelled": true])
                        return
                    }
                    guard let stagedData = PendingPairingTokenStore.consume(pendingToken) else {
                        throw SelfSignerError.invalidInput("配对确认凭证已过期或已被使用，请重新打开导入链接。")
                    }
                    let saved = try await SelfSignerRuntime.shared.runOnWorker {
                        try PairingFileStore.validateAndSavePairingData(stagedData)
                    }
                    call.resolve([
                        "imported": true,
                        "cancelled": false,
                        "path": saved.path,
                        "udid": saved.udid ?? NSNull()
                    ])
                    return
                }

                let rawData: Data
                if let schemeUrl, !schemeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    rawData = try await SelfSignerRuntime.shared.runOnWorker {
                        try PairingFileStore.decodePairingSchemeURL(schemeUrl)
                    }
                } else if let contentBase64, !contentBase64.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    rawData = try await SelfSignerRuntime.shared.runOnWorker {
                        try PairingFileStore.decodeBase64Flexible(contentBase64)
                    }
                } else if let contentUtf8, !contentUtf8.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    guard let utf8Data = contentUtf8.data(using: .utf8) else {
                        throw SelfSignerError.invalidInput("配对文件文本编码无效。")
                    }
                    rawData = utf8Data
                } else {
                    guard let presenter = self?.bridge?.viewController,
                          presenter.viewIfLoaded?.window != nil,
                          !presenter.isBeingDismissed else {
                        throw SelfSignerError.bridgeFailure("当前页面尚未就绪，暂时无法打开系统文件选择器。")
                    }
                    guard presenter.presentedViewController == nil else {
                        throw SelfSignerError.invalidInput("当前已有弹窗正在展示，请先关闭后再选择配对文件。")
                    }
                    let coordinator = PairingDocumentPickerCoordinator()
                    guard let pickedURL = await coordinator.present(from: presenter) else {
                        call.resolve(["imported": false, "cancelled": true])
                        return
                    }
                    // 在后台工作线程校验体积（<= 2 MB）并受限读盘，读完立即清理 asCopy 临时副本
                    rawData = try await SelfSignerRuntime.shared.runOnWorker { () -> Data in
                        defer { try? FileManager.default.removeItem(at: pickedURL) }
                        let maxPairingBytes = 2 * 1024 * 1024
                        let values = try? pickedURL.resourceValues(forKeys: [.fileSizeKey])
                        if let fileSize = values?.fileSize, fileSize > maxPairingBytes {
                            throw SelfSignerError.invalidInput("配对文件体积异常（超过 2 MB），已拒绝导入。")
                        }
                        let handle = try FileHandle(forReadingFrom: pickedURL)
                        defer { try? handle.close() }
                        let data = try handle.read(upToCount: maxPairingBytes + 1) ?? Data()
                        guard data.count <= maxPairingBytes else {
                            throw SelfSignerError.invalidInput("配对文件体积异常（超过 2 MB），已拒绝导入。")
                        }
                        return data
                    }
                }

                let saved = try await SelfSignerRuntime.shared.runOnWorker {
                    try PairingFileStore.validateAndSavePairingData(rawData)
                }
                call.resolve([
                    "imported": true,
                    "cancelled": false,
                    "path": saved.path,
                    "udid": saved.udid ?? NSNull()
                ])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func scheduleExpiryReminder(_ call: CAPPluginCall) {
        let overrideUnix = call.getInt("expiresAtUnix").map { Int64($0) }
        Task {
            let summary = await ExpiryReminderScheduler.schedule(expiresAtUnix: overrideUnix)
            let reminderDicts: [[String: Any]] = summary.reminders.map { item in
                [
                    "id": item.id,
                    "fireAtUnix": item.fireAtUnix
                ]
            }
            call.resolve([
                "authorized": summary.authorized,
                "scheduledCount": summary.scheduledCount,
                "reminders": reminderDicts
            ])
        }
    }

    @objc public func pickLocalIpa(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let presenter = self?.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil,
                  !presenter.isBeingDismissed else {
                call.reject("当前页面尚未就绪，暂时无法打开系统文件选择器。", "bridge_error")
                return
            }
            guard presenter.presentedViewController == nil else {
                call.reject("当前已有弹窗正在展示，请先关闭后再选择本地 IPA。", "invalid_input")
                return
            }
            let coordinator = IpaDocumentPickerCoordinator()
            guard let pickedURL = await coordinator.present(from: presenter) else {
                call.resolve(["cancelled": true])
                return
            }

            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookStageLocalIpa") {
                    try await SelfSignerRuntime.shared.stageAndInspectPickedIpaJsonData(pickedURL: pickedURL)
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func discardStagedIpa(_ call: CAPPluginCall) {
        let stagedPath = call.getString("stagedPath") ?? ""
        Task {
            LocalIpaStore.discardStagedFile(at: stagedPath)
            call.resolve(["discarded": true])
        }
    }

    @objc public func installLocalIpa(_ call: CAPPluginCall) {
        let stagedPath = call.getString("stagedPath") ?? ""
        let removeExtensions = call.getBool("removeExtensions") ?? true
        let cacheForRenewal = call.getBool("cacheForRenewal") ?? true
        let anisetteUrl = call.getString("anisetteUrl")
        let loopbackIp = call.getString("loopbackIp")

        let throttler = ProgressThrottler { [weak self] stage, message, percent in
            Task { @MainActor [weak self] in
                self?.notifyListeners("selfSigningProgress", data: [
                    "phase": "local_install",
                    "stage": stage,
                    "message": message,
                    "percent": Int(percent)
                ])
            }
        }

        Task { [weak self] in
            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookInstallLocalIpa") {
                    try await SelfSignerRuntime.shared.installLocalIpaJsonData(
                        stagedPath: stagedPath,
                        removeExtensions: removeExtensions,
                        cacheForRenewal: cacheForRenewal,
                        anisetteUrl: anisetteUrl,
                        loopbackIp: loopbackIp,
                        onTwoFactorJson: { [weak self] twoFaJson in
                            Task { @MainActor [weak self] in
                                if let raw = twoFaJson.data(using: .utf8) {
                                    self?.notifyListeners("selfSigningTwoFactorRequired", data: Self.decodeDict(raw))
                                }
                            }
                        },
                        onProgress: { stage, message, percent in
                            throttler.emit(stage: stage, message: message, percent: percent)
                        }
                    )
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func renewCachedThirdPartyApp(_ call: CAPPluginCall) {
        let cachedIpaPath = call.getString("cachedIpaPath") ?? ""
        let removeExtensions = call.getBool("removeExtensions") ?? true
        let anisetteUrl = call.getString("anisetteUrl")
        let loopbackIp = call.getString("loopbackIp")

        let throttler = ProgressThrottler { [weak self] stage, message, percent in
            Task { @MainActor [weak self] in
                self?.notifyListeners("selfSigningProgress", data: [
                    "phase": "local_renew",
                    "stage": stage,
                    "message": message,
                    "percent": Int(percent)
                ])
            }
        }

        Task { [weak self] in
            do {
                let data = try await BackgroundTaskManager.withBackgroundTask(name: "MistakeBookRenewThirdPartyIpa") {
                    try await SelfSignerRuntime.shared.renewCachedThirdPartyAppJsonData(
                        cachedIpaPath: cachedIpaPath,
                        removeExtensions: removeExtensions,
                        anisetteUrl: anisetteUrl,
                        loopbackIp: loopbackIp,
                        onTwoFactorJson: { [weak self] twoFaJson in
                            Task { @MainActor [weak self] in
                                if let raw = twoFaJson.data(using: .utf8) {
                                    self?.notifyListeners("selfSigningTwoFactorRequired", data: Self.decodeDict(raw))
                                }
                            }
                        },
                        onProgress: { stage, message, percent in
                            throttler.emit(stage: stage, message: message, percent: percent)
                        }
                    )
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }

    @objc public func deleteCachedThirdPartyIpa(_ call: CAPPluginCall) {
        let cachedIpaPath = call.getString("cachedIpaPath") ?? ""
        Task {
            do {
                try LocalIpaStore.deleteCachedIpa(at: cachedIpaPath)
                call.resolve(["deleted": true])
            } catch {
                Self.rejectCall(call, error: error)
            }
        }
    }
}
