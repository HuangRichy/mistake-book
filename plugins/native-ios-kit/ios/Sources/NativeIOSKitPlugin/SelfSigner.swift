import Foundation
import UIKit
import Security
import CryptoKit
import UserNotifications
import UniformTypeIdentifiers
import Capacitor

#if canImport(MistakeBookSigner)
import MistakeBookSigner
#endif

// MARK: - Keychain Persistence (Zero Plaintext Disk / Zero Logging)

private enum SelfSignerKeychain {
    private static let signerService = "com.local.mistakebook.selfsigner.store"
    private static let credentialService = "com.local.mistakebook.selfsigner.account"
    private static let appleIdAccountKey = "apple_id"
    private static let passwordAccountKey = "apple_password"

    static func setValue(_ value: String, forKey key: String, service: String = signerService) -> Bool {
        guard let data = value.data(using: .utf8) else { return false }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        SecItemDelete(query as CFDictionary)

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        return status == errSecSuccess
    }

    static func getValue(forKey key: String, service: String = signerService) -> String? {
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
    static func deleteValue(forKey key: String, service: String = signerService) -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    static func saveAccountCredentials(appleId: String, password: String?) {
        _ = setValue(appleId, forKey: appleIdAccountKey, service: credentialService)
        if let password, !password.isEmpty {
            _ = setValue(password, forKey: passwordAccountKey, service: credentialService)
        }
    }

    static func loadSavedAppleId() -> String? {
        getValue(forKey: appleIdAccountKey, service: credentialService)
    }

    static func loadSavedCredentials() -> (appleId: String, password: String)? {
        guard let appleId = getValue(forKey: appleIdAccountKey, service: credentialService),
              !appleId.isEmpty,
              let password = getValue(forKey: passwordAccountKey, service: credentialService),
              !password.isEmpty else {
            return nil
        }
        return (appleId, password)
    }

    static func clearAllAccountCredentials() {
        _ = deleteValue(forKey: appleIdAccountKey, service: credentialService)
        _ = deleteValue(forKey: passwordAccountKey, service: credentialService)
        let purgeSignerQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: signerService
        ]
        SecItemDelete(purgeSignerQuery as CFDictionary)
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
    static let defaultRelativeDisplayPath = "Documents/Pairing/pairingFile.plist"

    static var documentsDirectory: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    static var canonicalPairingURL: URL {
        documentsDirectory
            .appendingPathComponent("Pairing", isDirectory: true)
            .appendingPathComponent("pairingFile.plist", isDirectory: false)
    }

    static var cacheDirectory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("MistakeBookSelfSigner", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Locates an existing pairing file injected by desktop setup or imported manually.
    static func resolveExistingPairingURL() -> URL? {
        let candidates = [
            canonicalPairingURL,
            documentsDirectory.appendingPathComponent("pairingFile.plist", isDirectory: false),
            documentsDirectory.appendingPathComponent("ALTPairingFile.mobiledevicepairing", isDirectory: false)
        ]
        for url in candidates {
            if FileManager.default.fileExists(atPath: url.path) {
                return url
            }
        }
        return nil
    }

    static func validateAndSavePairingData(_ rawData: Data) throws -> (path: String, udid: String?) {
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

        let targetURL = canonicalPairingURL
        try FileManager.default.createDirectory(
            at: targetURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try rawData.write(to: targetURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])

        let udid = dict["UDID"] as? String
        return (defaultRelativeDisplayPath, udid)
    }

    static func decodePairingSchemeURL(_ rawURL: String) throws -> Data {
        guard let components = URLComponents(string: rawURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "mistakebook",
              components.host?.lowercased() == "pairing" else {
            throw SelfSignerError.invalidInput("无法识别的配对导入链接，需以 mistakebook://pairing?data=... 开头。")
        }
        guard let encoded = components.queryItems?.first(where: { $0.name == "data" })?.value,
              !encoded.isEmpty else {
            throw SelfSignerError.invalidInput("配对导入链接缺少 data 参数。")
        }
        return try decodeBase64Flexible(encoded)
    }

    static func decodeBase64Flexible(_ raw: String) throws -> Data {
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

// MARK: - Error Type

private enum SelfSignerError: LocalizedError, Sendable {
    case invalidInput(String)
    case runtimeUnavailable(String)
    case bridgeFailure(String)

    var errorDescription: String? {
        switch self {
        case .invalidInput(let msg),
             .runtimeUnavailable(let msg),
             .bridgeFailure(let msg):
            return msg
        }
    }
}

// MARK: - Streaming IPA Downloader with Mandatory Official SHA-256 Verification

private final class StreamingIpaDownloader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private static let maxIpaBytes: Int64 = 512 * 1024 * 1024

    private let destinationURL: URL
    private let onProgress: @Sendable (UInt32) -> Void
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL, Error>?

    init(destinationURL: URL, onProgress: @escaping @Sendable (UInt32) -> Void) {
        self.destinationURL = destinationURL
        self.onProgress = onProgress
    }

    static func downloadAndVerify(
        urlString: String,
        mirrorUrl: String?,
        expectedSha256: String?,
        destinationDir: URL,
        onProgress: @escaping @Sendable (String, String, UInt32) -> Void
    ) async throws -> URL {
        let normalizedExpectedSha = normalizeSha256(expectedSha256)
        let validMirror = validateHttpsMirror(mirrorUrl)
        let officialUrl = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsedOfficial = URL(string: officialUrl), parsedOfficial.scheme?.lowercased() == "https" else {
            throw SelfSignerError.invalidInput("安装包下载地址无效，仅支持 HTTPS 链接。")
        }

        // 若启用镜像但未获取官方 SHA-256，绝不走第三方镜像，强制直连 GitHub 官方源防止篡改
        var attempts: [(URL, Bool)] = []
        if let mirror = validMirror, normalizedExpectedSha != nil {
            let prefix = mirror.hasSuffix("/") ? mirror : "\(mirror)/"
            if let mirrored = URL(string: "\(prefix)\(officialUrl)") {
                attempts.append((mirrored, true))
            }
        }
        attempts.append((parsedOfficial, false))

        var lastError: Error = SelfSignerError.bridgeFailure("下载安装包失败。")
        for (idx, (attemptURL, isMirror)) in attempts.enumerated() {
            do {
                onProgress("download", isMirror ? "正在通过镜像下载安装包…" : "正在从 GitHub 下载安装包…", 5)
                let targetFile = destinationDir.appendingPathComponent("download-\(UUID().uuidString).ipa")
                let downloadedFile = try await performSingleDownload(from: attemptURL, to: targetFile) { dlPct in
                    let mapped = 5 + (dlPct * 28 / 100)
                    onProgress("download", "正在下载官方安装包… (\(mapped)%)", mapped)
                }

                onProgress("verify", "正在校验 ZIP 文件头与官方 SHA-256…", 34)
                do {
                    try verifyIpaIntegrity(at: downloadedFile, expectedSha256: normalizedExpectedSha)
                    return downloadedFile
                } catch {
                    try? FileManager.default.removeItem(at: downloadedFile)
                    throw error
                }
            } catch {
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
        onPercent: @escaping @Sendable (UInt32) -> Void
    ) async throws -> URL {
        let downloader = StreamingIpaDownloader(destinationURL: destination, onProgress: onPercent)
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
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(with: result)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        if totalBytesWritten > Self.maxIpaBytes {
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
        }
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
              url.user == nil,
              url.password == nil,
              url.query == nil,
              url.fragment == nil else {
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
    }

    /// Decodes a Rust FFI JSON envelope and returns the serialized JSON `Data` of `envelope.data`.
    private func decodeEnvelopeData(_ ptr: UnsafeMutablePointer<CChar>?) throws -> Data {
        #if canImport(MistakeBookSigner)
        guard let ptr else {
            throw SelfSignerError.bridgeFailure("签名核心返回了空响应。")
        }
        defer { mb_signer_free_string(ptr) }
        let jsonStr = String(cString: ptr)
        guard let rawData = jsonStr.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            throw SelfSignerError.bridgeFailure("解析签名核心 JSON 响应失败。")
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
            throw SelfSignerError.bridgeFailure(message)
        }
        throw SelfSignerError.bridgeFailure("签名核心操作失败。")
        #else
        throw SelfSignerError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库，请使用 CI 编译的完整 iOS IPA。")
        #endif
    }

    private func runOnWorker<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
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
        SelfSignerKeychain.saveAccountCredentials(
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
        #if canImport(MistakeBookSigner)
        _ = try await runOnWorker { () -> Bool in
            let ptr = mb_signer_sign_out()
            _ = try self.decodeEnvelopeData(ptr)
            return true
        }
        #endif
        SelfSignerKeychain.clearAllAccountCredentials()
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
            let copiedApp = try copyCurrentBundleForRenewal(into: cacheDir)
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

    private func copyCurrentBundleForRenewal(into cacheDir: URL) throws -> URL {
        let srcBundle = Bundle.main.bundleURL
        let workRoot = cacheDir.appendingPathComponent("renew-copy-\(UUID().uuidString)", isDirectory: true)
        let appName = srcBundle.lastPathComponent.isEmpty ? "App.app" : srcBundle.lastPathComponent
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
        return dstBundle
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

private enum ExpiryReminderScheduler {
    private static let id48h = "com.local.mistakebook.signing.expiry.48h"
    private static let id12h = "com.local.mistakebook.signing.expiry.12h"

    static func schedule(expiresAtUnix overrideUnix: Int64?) async -> ScheduleReminderSummary {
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

        let now = Int64(Date().timeIntervalSince1970)
        let specs: [(id: String, leadSeconds: Int64, title: String, body: String)] = [
            (
                id48h,
                48 * 3600,
                "错题本签名将于 2 天后到期",
                "请打开错题本检查续签准备状态并点按「安装」，防止签名过期后无法打开。"
            ),
            (
                id12h,
                12 * 3600,
                "错题本签名即将于 12 小时内到期",
                "请尽快打开错题本进入「安装签名与更新」点按「安装」完成续期。"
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

// MARK: - Native Document Picker for Pairing File Import (@MainActor)

@MainActor
private final class PairingDocumentPickerCoordinator: NSObject, UIDocumentPickerDelegate {
    private var continuation: CheckedContinuation<URL?, Never>?
    private var retainedSelf: PairingDocumentPickerCoordinator?

    func present(from viewController: UIViewController) async -> URL? {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            self.retainedSelf = self

            var types: [UTType] = [.propertyList, .xml, .data]
            if let itemType = UTType(filenameExtension: "mobiledevicepairing") {
                types.append(itemType)
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
            picker.allowsMultipleSelection = false
            picker.delegate = self
            viewController.present(picker, animated: true)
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
}

// MARK: - Capacitor Plugin Methods Extension

extension NativeIOSKitPlugin {
    private static func decodeDict(_ data: Data) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    @MainActor
    func handleIncomingPairingDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "mistakebook",
              url.host?.lowercased() == "pairing" else {
            return
        }
        do {
            let data = try PairingFileStore.decodePairingSchemeURL(url.absoluteString)
            let saved = try PairingFileStore.validateAndSavePairingData(data)
            notifyListeners("selfSigningPairingImported", data: [
                "imported": true,
                "source": "url_scheme",
                "path": saved.path,
                "udid": saved.udid ?? NSNull()
            ])
        } catch {
            notifyListeners("selfSigningPairingImported", data: [
                "imported": false,
                "source": "url_scheme",
                "error": error.localizedDescription
            ])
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
                call.reject(error.localizedDescription)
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
                let data = try await SelfSignerRuntime.shared.appleSignInJsonData(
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
                call.resolve(Self.decodeDict(data))
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func submit2FA(_ call: CAPPluginCall) {
        guard let nonceInt = call.getInt("nonce"), nonceInt > 0 else {
            call.reject("缺少有效的双重认证 nonce。")
            return
        }
        let action = call.getString("action") ?? "submit"
        let code = call.getString("code")
        let numberId = UInt32(max(0, call.getInt("numberId") ?? 0))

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
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func appleSignOut(_ call: CAPPluginCall) {
        Task {
            do {
                try await SelfSignerRuntime.shared.appleSignOut()
                call.resolve(["signedOut": true])
            } catch {
                call.reject(error.localizedDescription)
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
        let silent = call.getBool("silent") ?? false

        Task { [weak self] in
            do {
                let data = try await SelfSignerRuntime.shared.prepareRenewalOrUpdateJsonData(
                    ipaUrl: ipaUrl,
                    expectedSha256: expectedSha256,
                    targetVersion: targetVersion,
                    mirrorUrl: mirrorUrl,
                    anisetteUrl: anisetteUrl,
                    loopbackIp: loopbackIp,
                    silent: silent,
                    onTwoFactorJson: { [weak self] twoFaJson in
                        Task { @MainActor [weak self] in
                            if let raw = twoFaJson.data(using: .utf8) {
                                self?.notifyListeners("selfSigningTwoFactorRequired", data: Self.decodeDict(raw))
                            }
                        }
                    },
                    onProgress: { [weak self] stage, message, percent in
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
                )
                call.resolve(Self.decodeDict(data))
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func installPreparedPackage(_ call: CAPPluginCall) {
        let loopbackIp = call.getString("loopbackIp")
        Task { [weak self] in
            do {
                let data = try await SelfSignerRuntime.shared.installPreparedPackageJsonData(
                    loopbackIp: loopbackIp
                ) { [weak self] stage, message, percent in
                    Task { @MainActor [weak self] in
                        self?.notifyListeners("selfSigningProgress", data: [
                            "phase": "install",
                            "stage": stage,
                            "message": message,
                            "percent": Int(percent)
                        ])
                    }
                }
                call.resolve(Self.decodeDict(data))
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func clearPreparedPackage(_ call: CAPPluginCall) {
        Task {
            do {
                try await SelfSignerRuntime.shared.clearPreparedPackage()
                call.resolve(["cleared": true])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func importPairingFile(_ call: CAPPluginCall) {
        let schemeUrl = call.getString("url")
        let contentBase64 = call.getString("contentBase64")
        let contentUtf8 = call.getString("contentUtf8")

        Task { @MainActor [weak self] in
            do {
                let rawData: Data
                if let schemeUrl, !schemeUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    rawData = try PairingFileStore.decodePairingSchemeURL(schemeUrl)
                } else if let contentBase64, !contentBase64.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    rawData = try PairingFileStore.decodeBase64Flexible(contentBase64)
                } else if let contentUtf8, !contentUtf8.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    guard let utf8Data = contentUtf8.data(using: .utf8) else {
                        throw SelfSignerError.invalidInput("配对文件文本编码无效。")
                    }
                    rawData = utf8Data
                } else {
                    guard let presenter = self?.bridge?.viewController else {
                        throw SelfSignerError.bridgeFailure("无法打开系统文件选择器。")
                    }
                    let coordinator = PairingDocumentPickerCoordinator()
                    guard let pickedURL = await coordinator.present(from: presenter) else {
                        call.resolve(["imported": false, "cancelled": true])
                        return
                    }
                    rawData = try Data(contentsOf: pickedURL)
                }

                let saved = try PairingFileStore.validateAndSavePairingData(rawData)
                call.resolve([
                    "imported": true,
                    "cancelled": false,
                    "path": saved.path,
                    "udid": saved.udid ?? NSNull()
                ])
            } catch {
                call.reject(error.localizedDescription)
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
}
