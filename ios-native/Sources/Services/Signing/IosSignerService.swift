import CryptoKit
import Darwin
import Foundation
import Observation
import Security

#if canImport(MistakeBookSigner)
import MistakeBookSigner
#endif

// MARK: - Signer Models

struct SignerAccountStatus: Codable, Equatable, Sendable {
    let signedIn: Bool
    let appleId: String?
    let teamName: String?
    let paidTeam: Bool
}

struct TrustedPhoneNumber: Codable, Identifiable, Equatable, Sendable {
    let id: UInt32
    let numberWithDialCode: String
    let pushMode: String?
    let lastTwoDigits: String?

    enum CodingKeys: String, CodingKey {
        case id
        case numberWithDialCode
        case pushMode
        case lastTwoDigits
    }
}

struct TwoFactorChallenge: Codable, Identifiable, Equatable, Sendable {
    var id: UInt64 { nonce }
    let nonce: UInt64
    let sms: Bool
    let unknown: Bool
    let hint: String
    let lastError: String?
    let numbers: [TrustedPhoneNumber]
}

struct LoopbackProbeResult: Codable, Equatable, Sendable {
    let pairingPresent: Bool
    let pairingValid: Bool
    let loopbackIp: String
    let loopbackReachable: Bool
    let lockdownSessionOk: Bool
    let misagentReachable: Bool
    let installationProxyReachable: Bool
    let deviceUdid: String?
    let deviceName: String?
    let iosVersion: String?
    let message: String
}

struct PreparedSignedPackage: Codable, Equatable, Sendable {
    let version: String
    let bundleId: String
    let teamId: String
    let teamName: String
    let preparedAt: Int64
    let expiresAt: Int64?
    let sourceSha256: String
    let appDirName: String
    let bundleDigest: String
    let removedExtensions: Bool
}

struct LocalIpaInspection: Codable, Equatable, Sendable {
    let appName: String
    let bundleId: String
    let version: String
    let buildNumber: String
    let minOsVersion: String
    let extensions: [String]
    let fileSizeBytes: UInt64
    let isSelfUpdate: Bool
}

enum LocalIpaInstallResult: Equatable, Sendable {
    case selfPrepared(preparedInfo: PreparedSignedPackage, inspection: LocalIpaInspection)
    case thirdPartyInstalled(
        appName: String,
        originalBundleId: String,
        signedBundleId: String,
        version: String,
        buildNumber: String,
        teamId: String,
        teamName: String,
        removedExtensions: Bool,
        installedAt: Int64,
        expiresAt: Int64?
    )
}

enum UpdateChannel: String, CaseIterable, Identifiable, Sendable {
    case stable
    case snapshot

    var id: String { rawValue }
}

struct GitHubReleaseUpdate: Identifiable, Equatable, Sendable {
    var id: String { tagName }
    let tagName: String
    let name: String
    let publishedAt: String?
    let isPrerelease: Bool
    let releasePageURL: URL
    let ipaAssetName: String
    let ipaDownloadURL: URL
    let ipaSizeBytes: Int64?
    let checksumURL: URL?
    let notes: String

    var sha256Official: Bool { checksumURL != nil }
}

struct SignerProgressState: Equatable, Sendable {
    let stage: String
    let message: String
    let percent: Int
}

enum SignerServiceError: LocalizedError, Sendable {
    case runtimeUnavailable(String)
    case envelopeFailure(code: String, message: String)
    case invalidResponse(String)
    case invalidURL(String)
    case checksumMissing(String)
    case checksumMismatch(expected: String, actual: String)
    case pairingMissing
    case invalidLoopbackIP(String)
    case networkFailure(String)
    case fileOperationFailed(String)

    var errorDescription: String? {
        switch self {
        case .runtimeUnavailable(let msg): return msg
        case .envelopeFailure(_, let msg): return msg
        case .invalidResponse(let msg): return msg
        case .invalidURL(let msg): return msg
        case .checksumMissing(let msg): return msg
        case .checksumMismatch(let expected, let actual):
            return "安装包 SHA-256 校验失败（预期 \(expected.prefix(12))…，实际 \(actual.prefix(12))…），已删除未通过校验的文件。"
        case .pairingMissing:
            return "尚未导入 .mobiledevicepairing 配对文件。"
        case .invalidLoopbackIP(let ip):
            return "回环 IP 不合法（\(ip)），仅允许 10.7.0.0/24 或本机回环地址。"
        case .networkFailure(let msg): return msg
        case .fileOperationFailed(let msg): return msg
        }
    }
}

// MARK: - C Callback Trampolines (Zero Leaks / KeychainVault Bridge)

private final class ProgressCallbackBox {
    let handler: @Sendable (String, String, UInt32) -> Void

    init(handler: @escaping @Sendable (String, String, UInt32) -> Void) {
        self.handler = handler
    }
}

private final class TwoFactorCallbackBox {
    let handler: @Sendable (String) -> Void

    init(handler: @escaping @Sendable (String) -> Void) {
        self.handler = handler
    }
}

#if canImport(MistakeBookSigner)
private let signerKeychainSetTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?,
    UnsafePointer<CChar>?
) -> Bool = { _, keyPtr, valuePtr in
    guard let keyPtr, let valuePtr else { return false }
    let key = String(cString: keyPtr)
    let value = String(cString: valuePtr)
    return KeychainVault.shared.setRaw(value, for: key)
}

private let signerKeychainGetTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> UnsafeMutablePointer<CChar>? = { _, keyPtr in
    guard let keyPtr else { return nil }
    let key = String(cString: keyPtr)
    guard let value = KeychainVault.shared.getRaw(key) else { return nil }
    return strdup(value)
}

private let signerKeychainRemoveTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> Bool = { _, keyPtr in
    guard let keyPtr else { return false }
    let key = String(cString: keyPtr)
    return KeychainVault.shared.deleteRaw(key)
}

private let signerKeychainFreeTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafeMutablePointer<CChar>?
) -> Void = { _, ptr in
    guard let ptr else { return }
    let len = strlen(ptr)
    if len > 0 {
        _ = memset_s(ptr, len, 0, len)
    }
    free(ptr)
}

private let signerProgressTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?,
    UnsafePointer<CChar>?,
    UInt32
) -> Void = { ctx, stagePtr, msgPtr, percent in
    guard let ctx else { return }
    let box = Unmanaged<ProgressCallbackBox>.fromOpaque(ctx).takeUnretainedValue()
    let stage = stagePtr.map { String(cString: $0) } ?? "progress"
    let message = msgPtr.map { String(cString: $0) } ?? ""
    box.handler(stage, message, percent)
}

private let signerTwoFactorTrampoline: @convention(c) (
    UnsafeMutableRawPointer?,
    UnsafePointer<CChar>?
) -> Void = { ctx, jsonPtr in
    guard let ctx, let jsonPtr else { return }
    let box = Unmanaged<TwoFactorCallbackBox>.fromOpaque(ctx).takeUnretainedValue()
    box.handler(String(cString: jsonPtr))
}
#endif

// MARK: - Official GitHub Host Guard

private enum OfficialGitHubGuard {
    static let repository = "HuangRichy/mistake-book"
    static let defaultIpaAssetName = "MistakeBook-unsigned.ipa"
    static let checksumFileName = "SHA256SUMS.txt"

    static let allowedHosts: Set<String> = [
        "api.github.com",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com"
    ]

    static func validateOfficialURL(_ url: URL, requireReleaseDownloadPath: Bool = false) throws -> URL {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" else {
            throw SignerServiceError.invalidURL("仅允许 HTTPS 官方地址：\(url.absoluteString)")
        }
        guard url.port == nil else {
            throw SignerServiceError.invalidURL("拒绝带自定义端口的地址：\(url.absoluteString)")
        }
        guard url.user == nil && url.password == nil else {
            throw SignerServiceError.invalidURL("拒绝包含凭据的地址。")
        }
        guard let host = url.host?.lowercased(), allowedHosts.contains(host) else {
            throw SignerServiceError.invalidURL("仅允许连接 GitHub 官方域名，已拦截：\(url.host ?? "unknown")")
        }
        let lowerRaw = url.absoluteString.lowercased()
        if lowerRaw.contains("..") || lowerRaw.contains("%2e") || lowerRaw.contains("%5c") || lowerRaw.contains("\\") {
            throw SignerServiceError.invalidURL("下载地址包含非法路径段。")
        }
        if requireReleaseDownloadPath && host == "github.com" {
            let expectedPrefix = "/\(repository)/releases/"
            guard url.path.hasPrefix(expectedPrefix) else {
                throw SignerServiceError.invalidURL("仅允许 \(repository) 官方 Release 下载路径。")
            }
        }
        return url
    }

    static func parseChecksum(from contents: String, assetName: String) -> String? {
        let target = assetName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return nil }
        for rawLine in contents.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !line.isEmpty, !line.hasPrefix("#") else { continue }
            let parts = line.split(maxSplits: 1, omittingEmptySubsequences: true, whereSeparator: { $0.isWhitespace })
            guard parts.count == 2 else { continue }
            let hash = String(parts[0]).lowercased()
            var fileName = String(parts[1]).trimmingCharacters(in: .whitespaces)
            if fileName.hasPrefix("*") {
                fileName.removeFirst()
            }
            if fileName.hasPrefix("./") {
                fileName = String(fileName.dropFirst(2))
            }
            guard fileName == target else { continue }
            let isHex64 = hash.count == 64 && hash.utf8.allSatisfy { byte in
                (byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102)
            }
            if isHex64 {
                return hash
            }
        }
        return nil
    }
}

private final class OfficialGitHubRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let url = request.url else {
            completionHandler(nil)
            return
        }
        do {
            _ = try OfficialGitHubGuard.validateOfficialURL(url)
            completionHandler(request)
        } catch {
            completionHandler(nil)
        }
    }
}

// MARK: - Low-level Thread-safe FFI Runtime

private final class SignerFFIRuntime: @unchecked Sendable {
    static let shared = SignerFFIRuntime()

    private let initLock = NSLock()
    private var didInit = false
    private let queue = DispatchQueue(
        label: "com.local.mistakebook.native.signer.ffi",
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
            set: signerKeychainSetTrampoline,
            get: signerKeychainGetTrampoline,
            remove: signerKeychainRemoveTrampoline,
            free_host_string: signerKeychainFreeTrampoline
        )
        mb_signer_init(callbacks)
        #endif
    }

    func runAsync<T: Sendable>(_ operation: @escaping @Sendable () throws -> T) async throws -> T {
        ensureInitialized()
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    continuation.resume(returning: try operation())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func unwrapEnvelopeData(_ ptr: UnsafeMutablePointer<CChar>?) throws -> Data {
        #if canImport(MistakeBookSigner)
        guard let ptr else {
            throw SignerServiceError.invalidResponse("签名核心返回了空响应。")
        }
        defer { mb_signer_free_string(ptr) }
        let jsonString = String(cString: ptr)
        guard let rawData = jsonString.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            throw SignerServiceError.invalidResponse("无法解析签名核心 JSON 响应。")
        }
        let ok = (root["ok"] as? Bool) ?? false
        if ok {
            guard let dataObj = root["data"] else {
                return Data("{}".utf8)
            }
            if dataObj is NSNull {
                return Data("null".utf8)
            }
            return try JSONSerialization.data(withJSONObject: dataObj)
        }
        if let errDict = root["error"] as? [String: Any] {
            let code = (errDict["code"] as? String) ?? "signer_error"
            let message = (errDict["message"] as? String) ?? "签名核心操作失败。"
            throw SignerServiceError.envelopeFailure(code: code, message: message)
        }
        throw SignerServiceError.envelopeFailure(code: "signer_error", message: "签名核心操作失败。")
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }
}

// MARK: - Observable Signer Service

@MainActor
@Observable
final class IosSignerService {
    static let shared = IosSignerService()

    // Non-secret preferences stored in UserDefaults
    private enum PrefKey {
        static let autoRenewBefore3Days = "mb.signer.autoRenewBefore3Days"
        static let certExpiresAtUnix = "mb.signer.certExpiresAtUnix"
        static let loopbackIP = "mb.signer.loopbackIP"
        static let anisetteURL = "mb.signer.anisetteURL"
        static let removeExtensionsForLocal = "mb.signer.removeExtensionsForLocal"
        static let lastCheckAtUnix = "mb.signer.lastUpdateCheckUnix"
        static let updateChannel = "mb.signer.updateChannel"
        static let autoCheckOnLaunch = "mb.signer.autoCheckOnLaunch"
    }

    static let defaultLoopbackIP = "10.7.0.1"
    static let defaultCertValiditySeconds: TimeInterval = 7 * 24 * 3600

    private let defaults = UserDefaults.standard
    private let runtime = SignerFFIRuntime.shared
    private var hasRunSilentLaunchCheck = false

    var isSignerLinked: Bool { SignerFFIRuntime.isRustSignerLinked }

    var accountStatus: SignerAccountStatus?
    var activeTwoFactor: TwoFactorChallenge?
    var loopbackResult: LoopbackProbeResult?
    var preparedPackage: PreparedSignedPackage?
    var latestRelease: GitHubReleaseUpdate?
    var lastVerifiedSha256: String?
    var progress: SignerProgressState?

    var isBusy = false
    var isSigningIn = false
    var isSubmittingTwoFactor = false
    var isCheckingPairing = false
    var isCheckingUpdate = false
    var isDownloadingUpdate = false
    var isPreparingPackage = false
    var isInstallingPackage = false
    var lastError: String?
    var statusMessage: String?

    var updateChannel: UpdateChannel {
        didSet { defaults.set(updateChannel.rawValue, forKey: PrefKey.updateChannel) }
    }

    var autoCheckOnLaunch: Bool {
        didSet { defaults.set(autoCheckOnLaunch, forKey: PrefKey.autoCheckOnLaunch) }
    }

    var autoRenewBefore3Days: Bool {
        didSet { defaults.set(autoRenewBefore3Days, forKey: PrefKey.autoRenewBefore3Days) }
    }

    var certExpiresAtUnix: Int64? {
        didSet {
            if let value = certExpiresAtUnix {
                defaults.set(value, forKey: PrefKey.certExpiresAtUnix)
            } else {
                defaults.removeObject(forKey: PrefKey.certExpiresAtUnix)
            }
        }
    }

    var loopbackIP: String {
        didSet { defaults.set(loopbackIP, forKey: PrefKey.loopbackIP) }
    }

    var anisetteURL: String {
        didSet { defaults.set(anisetteURL, forKey: PrefKey.anisetteURL) }
    }

    var removeExtensionsForLocal: Bool {
        didSet { defaults.set(removeExtensionsForLocal, forKey: PrefKey.removeExtensionsForLocal) }
    }

    var lastUpdateCheckDate: Date? {
        let ts = defaults.double(forKey: PrefKey.lastCheckAtUnix)
        return ts > 0 ? Date(timeIntervalSince1970: ts) : nil
    }

    var hasPairingFile: Bool {
        FileManager.default.fileExists(atPath: Self.pairingFileURL.path)
    }

    var savedAppleIDHint: String? {
        if let id = accountStatus?.appleId, !id.isEmpty {
            return id
        }
        return KeychainVault.shared.get(.appleId)
    }

    var certExpirationDate: Date? {
        guard let unix = certExpiresAtUnix, unix > 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(unix))
    }

    var certRemainingInterval: TimeInterval? {
        guard let exp = certExpirationDate else { return nil }
        return exp.timeIntervalSinceNow
    }

    var certDaysRemaining: Int? {
        guard let remaining = certRemainingInterval else { return nil }
        return max(0, Int(floor(remaining / 86_400)))
    }

    var needsAutoRenew: Bool {
        guard autoRenewBefore3Days, let remaining = certRemainingInterval else { return false }
        return remaining <= 3 * 86_400
    }

    static var pairingDirectoryURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("MistakeBookSigner", isDirectory: true)
    }

    static var pairingFileURL: URL {
        pairingDirectoryURL.appendingPathComponent("device.mobiledevicepairing")
    }

    static var cacheDirectoryURL: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("MistakeBookSigner", isDirectory: true)
    }

    static var currentBundleIdentifier: String {
        Bundle.main.bundleIdentifier ?? "com.local.mistakebook.native"
    }

    static var currentAppVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.5.0"
    }

    private let urlSession: URLSession

    init() {
        if let rawChannel = defaults.string(forKey: PrefKey.updateChannel),
           let parsedChannel = UpdateChannel(rawValue: rawChannel) {
            self.updateChannel = parsedChannel
        } else {
            self.updateChannel = Self.isPrereleaseVersion(Self.currentAppVersion) ? .snapshot : .stable
        }
        if defaults.object(forKey: PrefKey.autoCheckOnLaunch) == nil {
            self.autoCheckOnLaunch = true
        } else {
            self.autoCheckOnLaunch = defaults.bool(forKey: PrefKey.autoCheckOnLaunch)
        }
        if defaults.object(forKey: PrefKey.autoRenewBefore3Days) == nil {
            self.autoRenewBefore3Days = true
        } else {
            self.autoRenewBefore3Days = defaults.bool(forKey: PrefKey.autoRenewBefore3Days)
        }
        let storedExpiry = defaults.object(forKey: PrefKey.certExpiresAtUnix) as? NSNumber
        self.certExpiresAtUnix = storedExpiry?.int64Value
        let savedIP = defaults.string(forKey: PrefKey.loopbackIP)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.loopbackIP = (savedIP?.isEmpty == false) ? savedIP! : Self.defaultLoopbackIP
        self.anisetteURL = defaults.string(forKey: PrefKey.anisetteURL) ?? ""
        if defaults.object(forKey: PrefKey.removeExtensionsForLocal) == nil {
            self.removeExtensionsForLocal = true
        } else {
            self.removeExtensionsForLocal = defaults.bool(forKey: PrefKey.removeExtensionsForLocal)
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 600
        config.httpCookieStorage = nil
        config.urlCache = nil
        self.urlSession = URLSession(configuration: config, delegate: OfficialGitHubRedirectDelegate(), delegateQueue: nil)

        ensureDirectoriesExist()
        runtime.ensureInitialized()
    }

    private func ensureDirectoriesExist() {
        let fm = FileManager.default
        for var dir in [Self.pairingDirectoryURL, Self.cacheDirectoryURL] {
            if !fm.fileExists(atPath: dir.path) {
                try? fm.createDirectory(
                    at: dir,
                    withIntermediateDirectories: true,
                    attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
                )
            }
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? dir.setResourceValues(values)
        }
    }

    private func validatedLoopbackIP() throws -> String {
        let candidate = loopbackIP.trimmingCharacters(in: .whitespacesAndNewlines)
        let ip = candidate.isEmpty ? Self.defaultLoopbackIP : candidate
        let octets = ip.split(separator: ".").compactMap { Int($0) }
        if ip == "::1" || (octets.count == 4 && octets.allSatisfy { (0...255).contains($0) } &&
            ((octets[0] == 10 && octets[1] == 7 && octets[2] == 0) || octets[0] == 127)) {
            return ip
        }
        throw SignerServiceError.invalidLoopbackIP(ip)
    }

    private func decodeJSON<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let decoder = JSONDecoder()
        return try decoder.decode(type, from: data)
    }

    // MARK: - Pairing File Import

    func importPairingFile(from sourceURL: URL) throws {
        ensureDirectoriesExist()
        let didAccess = sourceURL.startAccessingSecurityScopedResource()
        defer {
            if didAccess { sourceURL.stopAccessingSecurityScopedResource() }
        }
        let data = try Data(contentsOf: sourceURL, options: [.mappedIfSafe])
        guard !data.isEmpty, data.count <= 256 * 1024 else {
            throw SignerServiceError.fileOperationFailed("配对文件体积无效（需在 1 B ～ 256 KB 之间）。")
        }
        let dest = Self.pairingFileURL
        try data.write(to: dest, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDest = dest
        try? mutableDest.setResourceValues(values)
        statusMessage = "已导入配对文件：\(sourceURL.lastPathComponent)"
        lastError = nil
    }

    func removePairingFile() {
        try? FileManager.default.removeItem(at: Self.pairingFileURL)
        loopbackResult = nil
        statusMessage = "已移除本地配对文件。"
    }

    // MARK: - Account Status / Sign In / 2FA / Sign Out

    func refreshAccountStatus() async {
        do {
            #if canImport(MistakeBookSigner)
            let data = try await runtime.runAsync { () -> Data in
                let ptr = mb_signer_get_account_status()
                return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
            }
            let status = try decodeJSON(SignerAccountStatus.self, from: data)
            self.accountStatus = status
            if let appleId = status.appleId, !appleId.isEmpty {
                _ = KeychainVault.shared.set(appleId, for: .appleId)
            }
            #else
            self.accountStatus = SignerAccountStatus(
                signedIn: false,
                appleId: KeychainVault.shared.get(.appleId),
                teamName: nil,
                paidTeam: false
            )
            #endif
        } catch {
            self.lastError = error.localizedDescription
        }
    }

    func signIn(appleId: String, password: inout String) async throws {
        let trimmedId = appleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, !password.isEmpty else {
            throw SignerServiceError.invalidResponse("请输入 Apple ID 与密码。")
        }

        var passwordBytes = Array(password.utf8)
        passwordBytes.append(0)
        // Clear caller's String binding immediately before awaiting FFI.
        password = ""
        defer {
            passwordBytes.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress, raw.count > 0 else { return }
                _ = memset_s(base, raw.count, 0, raw.count)
            }
        }

        let anisette = anisetteURL.trimmingCharacters(in: .whitespacesAndNewlines)
        isSigningIn = true
        isBusy = true
        lastError = nil
        statusMessage = "正在通过 GSA SRP-6a 连接 Apple…"
        defer {
            isSigningIn = false
            isBusy = false
            activeTwoFactor = nil
        }

        #if canImport(MistakeBookSigner)
        let bytesCopy = passwordBytes
        let data = try await runtime.runAsync { () -> Data in
            var localBytes = bytesCopy
            defer {
                localBytes.withUnsafeMutableBytes { raw in
                    guard let base = raw.baseAddress, raw.count > 0 else { return }
                    _ = memset_s(base, raw.count, 0, raw.count)
                }
            }

            let box = TwoFactorCallbackBox { [weak self] jsonStr in
                guard let jsonData = jsonStr.data(using: .utf8),
                      let challenge = try? JSONDecoder().decode(TwoFactorChallenge.self, from: jsonData) else {
                    return
                }
                Task { @MainActor [weak self] in
                    self?.activeTwoFactor = challenge
                }
            }
            let ctx = Unmanaged.passRetained(box).toOpaque()
            defer {
                Unmanaged<TwoFactorCallbackBox>.fromOpaque(ctx).release()
            }

            let ptr: UnsafeMutablePointer<CChar>? = trimmedId.withCString { cId in
                localBytes.withUnsafeBufferPointer { passBuf -> UnsafeMutablePointer<CChar>? in
                    guard let base = passBuf.baseAddress else { return nil }
                    return base.withMemoryRebound(to: CChar.self, capacity: passBuf.count) { cPass in
                        if !anisette.isEmpty {
                            return anisette.withCString { cAni in
                                mb_signer_apple_sign_in(cId, cPass, cAni, signerTwoFactorTrampoline, ctx)
                            }
                        }
                        return mb_signer_apple_sign_in(cId, cPass, nil, signerTwoFactorTrampoline, ctx)
                    }
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }

        let status = try decodeJSON(SignerAccountStatus.self, from: data)
        accountStatus = status
        _ = KeychainVault.shared.set(status.appleId ?? trimmedId, for: .appleId)
        statusMessage = "已登录 Apple 账户：\(status.appleId ?? trimmedId)"
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库，无法执行 Apple 登录。")
        #endif
    }

    func submitTwoFactor(nonce: UInt64, action: String, code: String? = nil, numberId: UInt32 = 0) async throws {
        isSubmittingTwoFactor = true
        lastError = nil
        defer { isSubmittingTwoFactor = false }

        #if canImport(MistakeBookSigner)
        let trimmedCode = code?.trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try await runtime.runAsync { () -> Data in
            let ptr: UnsafeMutablePointer<CChar>? = action.withCString { cAction in
                if let trimmedCode, !trimmedCode.isEmpty {
                    return trimmedCode.withCString { cCode in
                        mb_signer_submit_2fa(nonce, cAction, cCode, numberId)
                    }
                }
                return mb_signer_submit_2fa(nonce, cAction, nil, numberId)
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }
        if action == "cancel" {
            activeTwoFactor = nil
        }
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    func signOut() async {
        isBusy = true
        lastError = nil
        defer { isBusy = false }

        #if canImport(MistakeBookSigner)
        do {
            _ = try await runtime.runAsync { () -> Data in
                let ptr = mb_signer_sign_out()
                return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
            }
        } catch {
            lastError = error.localizedDescription
        }
        #endif

        _ = KeychainVault.shared.delete(.appleId)
        _ = KeychainVault.shared.delete(.appleSession)
        accountStatus = SignerAccountStatus(signedIn: false, appleId: nil, teamName: nil, paidTeam: false)
        activeTwoFactor = nil
        statusMessage = "已退出 Apple 账户并清理钥匙串会话。"
    }

    // MARK: - Loopback & Pairing Probe

    func checkLoopbackAndPairing() async throws -> LoopbackProbeResult {
        guard hasPairingFile else {
            throw SignerServiceError.pairingMissing
        }
        let ip = try validatedLoopbackIP()
        let pairingPath = Self.pairingFileURL.path

        isCheckingPairing = true
        lastError = nil
        defer { isCheckingPairing = false }

        #if canImport(MistakeBookSigner)
        let data = try await runtime.runAsync { () -> Data in
            let ptr: UnsafeMutablePointer<CChar>? = pairingPath.withCString { cPairing in
                ip.withCString { cIP in
                    mb_signer_check_loopback_and_pairing(cPairing, cIP)
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }
        let result = try decodeJSON(LoopbackProbeResult.self, from: data)
        loopbackResult = result
        statusMessage = result.message
        return result
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    // MARK: - Prepared Package Management

    func refreshPreparedInfo() async {
        let cachePath = Self.cacheDirectoryURL.path
        #if canImport(MistakeBookSigner)
        do {
            let data = try await runtime.runAsync { () -> Data in
                let ptr = cachePath.withCString { cCache in
                    mb_signer_get_prepared_info(cCache)
                }
                return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
            }
            if String(data: data, encoding: .utf8) == "null" {
                preparedPackage = nil
            } else {
                let info = try decodeJSON(PreparedSignedPackage.self, from: data)
                preparedPackage = info
                if let exp = info.expiresAt {
                    certExpiresAtUnix = exp
                }
            }
        } catch {
            lastError = error.localizedDescription
        }
        #else
        preparedPackage = nil
        #endif
    }

    func clearPreparedPackage() async {
        let cachePath = Self.cacheDirectoryURL.path
        #if canImport(MistakeBookSigner)
        do {
            _ = try await runtime.runAsync { () -> Data in
                let ptr = cachePath.withCString { cCache in
                    mb_signer_clear_prepared(cCache)
                }
                return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
            }
            preparedPackage = nil
            statusMessage = "已清理暂存的签名包。"
        } catch {
            lastError = error.localizedDescription
        }
        #else
        let preparedURL = Self.cacheDirectoryURL.appendingPathComponent("prepared", isDirectory: true)
        try? FileManager.default.removeItem(at: preparedURL)
        preparedPackage = nil
        statusMessage = "已清理暂存的签名包。"
        #endif
    }

    // MARK: - Prepare & Install Signed IPA

    func prepareSignedIPA(
        ipaURL: URL,
        expectedSha256: String?,
        targetVersion: String,
        removeExtensions: Bool = false
    ) async throws -> PreparedSignedPackage {
        guard hasPairingFile else {
            throw SignerServiceError.pairingMissing
        }
        let ip = try validatedLoopbackIP()
        let ipaPath = ipaURL.path
        let cachePath = Self.cacheDirectoryURL.path
        let pairingPath = Self.pairingFileURL.path

        isPreparingPackage = true
        isBusy = true
        lastError = nil
        progress = SignerProgressState(stage: "prepare", message: "正在准备离线签名…", percent: 0)
        defer {
            isPreparingPackage = false
            isBusy = false
        }

        #if canImport(MistakeBookSigner)
        let data = try await runtime.runAsync { () -> Data in
            let box = ProgressCallbackBox { [weak self] stage, message, pct in
                Task { @MainActor [weak self] in
                    self?.progress = SignerProgressState(stage: stage, message: message, percent: Int(min(100, pct)))
                }
            }
            let ctx = Unmanaged.passRetained(box).toOpaque()
            defer {
                Unmanaged<ProgressCallbackBox>.fromOpaque(ctx).release()
            }

            let ptr: UnsafeMutablePointer<CChar>? = ipaPath.withCString { cIpa in
                targetVersion.withCString { cVer in
                    cachePath.withCString { cCache in
                        pairingPath.withCString { cPairing in
                            ip.withCString { cIP in
                                if let expectedSha256, !expectedSha256.isEmpty {
                                    return expectedSha256.withCString { cSha in
                                        mb_signer_prepare_signed_ipa(
                                            cIpa,
                                            cSha,
                                            cVer,
                                            removeExtensions,
                                            cCache,
                                            cPairing,
                                            cIP,
                                            signerProgressTrampoline,
                                            ctx
                                        )
                                    }
                                }
                                return mb_signer_prepare_signed_ipa(
                                    cIpa,
                                    nil,
                                    cVer,
                                    removeExtensions,
                                    cCache,
                                    cPairing,
                                    cIP,
                                    signerProgressTrampoline,
                                    ctx
                                )
                            }
                        }
                    }
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }
        let info = try decodeJSON(PreparedSignedPackage.self, from: data)
        preparedPackage = info
        if let exp = info.expiresAt {
            certExpiresAtUnix = exp
        }
        progress = SignerProgressState(stage: "ready", message: "签名包已就绪，确认后即可安装。", percent: 100)
        statusMessage = "已准备好 \(info.version) 签名包（有效期至 \(formattedExpiry(info.expiresAt))）。"
        return info
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    func installPreparedIPA() async throws -> PreparedSignedPackage {
        guard hasPairingFile else {
            throw SignerServiceError.pairingMissing
        }
        let ip = try validatedLoopbackIP()
        let cachePath = Self.cacheDirectoryURL.path
        let pairingPath = Self.pairingFileURL.path

        isInstallingPackage = true
        isBusy = true
        lastError = nil
        progress = SignerProgressState(stage: "install", message: "正在校验暂存包并推送安装…", percent: 0)
        defer {
            isInstallingPackage = false
            isBusy = false
        }

        #if canImport(MistakeBookSigner)
        let data = try await runtime.runAsync { () -> Data in
            let box = ProgressCallbackBox { [weak self] stage, message, pct in
                Task { @MainActor [weak self] in
                    self?.progress = SignerProgressState(stage: stage, message: message, percent: Int(min(100, pct)))
                }
            }
            let ctx = Unmanaged.passRetained(box).toOpaque()
            defer {
                Unmanaged<ProgressCallbackBox>.fromOpaque(ctx).release()
            }

            let ptr: UnsafeMutablePointer<CChar>? = cachePath.withCString { cCache in
                pairingPath.withCString { cPairing in
                    ip.withCString { cIP in
                        mb_signer_install_prepared_ipa(
                            cCache,
                            cPairing,
                            cIP,
                            signerProgressTrampoline,
                            ctx
                        )
                    }
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }
        let info = try decodeJSON(PreparedSignedPackage.self, from: data)
        if let exp = info.expiresAt {
            certExpiresAtUnix = exp
        } else {
            certExpiresAtUnix = Int64(Date().addingTimeInterval(Self.defaultCertValiditySeconds).timeIntervalSince1970)
        }
        progress = SignerProgressState(stage: "done", message: "安装完成。", percent: 100)
        statusMessage = "安装完成：\(info.version)。"
        return info
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    // MARK: - Local IPA Inspection & Dual-Mode Sign/Install

    func inspectLocalIPA(at fileURL: URL) async throws -> LocalIpaInspection {
        let ipaPath = fileURL.path
        let currentBundleId = Self.currentBundleIdentifier
        #if canImport(MistakeBookSigner)
        let data = try await runtime.runAsync { () -> Data in
            let ptr: UnsafeMutablePointer<CChar>? = ipaPath.withCString { cIpa in
                currentBundleId.withCString { cBid in
                    mb_signer_inspect_ipa(cIpa, cBid)
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }
        return try decodeJSON(LocalIpaInspection.self, from: data)
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    func signAndInstallLocalIPA(at fileURL: URL, removeExtensions: Bool) async throws -> LocalIpaInstallResult {
        guard hasPairingFile else {
            throw SignerServiceError.pairingMissing
        }
        let ip = try validatedLoopbackIP()
        let ipaPath = fileURL.path
        let currentBundleId = Self.currentBundleIdentifier
        let cachePath = Self.cacheDirectoryURL.path
        let pairingPath = Self.pairingFileURL.path

        isInstallingPackage = true
        isBusy = true
        lastError = nil
        progress = SignerProgressState(stage: "local", message: "正在处理本地 IPA…", percent: 0)
        defer {
            isInstallingPackage = false
            isBusy = false
        }

        #if canImport(MistakeBookSigner)
        let data = try await runtime.runAsync { () -> Data in
            let box = ProgressCallbackBox { [weak self] stage, message, pct in
                Task { @MainActor [weak self] in
                    self?.progress = SignerProgressState(stage: stage, message: message, percent: Int(min(100, pct)))
                }
            }
            let ctx = Unmanaged.passRetained(box).toOpaque()
            defer {
                Unmanaged<ProgressCallbackBox>.fromOpaque(ctx).release()
            }

            let ptr: UnsafeMutablePointer<CChar>? = ipaPath.withCString { cIpa in
                currentBundleId.withCString { cBid in
                    cachePath.withCString { cCache in
                        pairingPath.withCString { cPairing in
                            ip.withCString { cIP in
                                mb_signer_sign_and_install_local_ipa(
                                    cIpa,
                                    cBid,
                                    removeExtensions,
                                    cCache,
                                    cPairing,
                                    cIP,
                                    signerProgressTrampoline,
                                    ctx
                                )
                            }
                        }
                    }
                }
            }
            return try SignerFFIRuntime.shared.unwrapEnvelopeData(ptr)
        }

        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let mode = obj["mode"] as? String else {
            throw SignerServiceError.invalidResponse("本地 IPA 处理结果格式无效。")
        }

        if mode == "self_prepared" {
            let prepData = try JSONSerialization.data(withJSONObject: obj["preparedInfo"] ?? [:])
            let inspData = try JSONSerialization.data(withJSONObject: obj["inspection"] ?? [:])
            let prep = try decodeJSON(PreparedSignedPackage.self, from: prepData)
            let insp = try decodeJSON(LocalIpaInspection.self, from: inspData)
            preparedPackage = prep
            if let exp = prep.expiresAt {
                certExpiresAtUnix = exp
            }
            statusMessage = "检测到本应用更新，已离线重签并暂存（\(prep.version)）。"
            return .selfPrepared(preparedInfo: prep, inspection: insp)
        }

        if mode == "third_party_installed" {
            let appName = (obj["appName"] as? String) ?? ""
            let origId = (obj["originalBundleId"] as? String) ?? ""
            let signedId = (obj["signedBundleId"] as? String) ?? ""
            let version = (obj["version"] as? String) ?? ""
            let buildNumber = (obj["buildNumber"] as? String) ?? ""
            let teamId = (obj["teamId"] as? String) ?? ""
            let teamName = (obj["teamName"] as? String) ?? ""
            let removedExt = (obj["removedExtensions"] as? Bool) ?? false
            let installedAt = (obj["installedAt"] as? NSNumber)?.int64Value ?? 0
            let expiresAt = (obj["expiresAt"] as? NSNumber)?.int64Value
            statusMessage = "已签名并安装 \(appName)（\(version)）。"
            return .thirdPartyInstalled(
                appName: appName,
                originalBundleId: origId,
                signedBundleId: signedId,
                version: version,
                buildNumber: buildNumber,
                teamId: teamId,
                teamName: teamName,
                removedExtensions: removedExt,
                installedAt: installedAt,
                expiresAt: expiresAt
            )
        }

        throw SignerServiceError.invalidResponse("未知的本地安装结果模式：\(mode)")
        #else
        throw SignerServiceError.runtimeUnavailable("当前构建未链接 MistakeBookSigner 静态库。")
        #endif
    }

    // MARK: - Official GitHub Release Update Checker (Channel-Aware + Fail-Closed SHA-256)

    func runSilentLaunchUpdateCheckIfNeeded() async {
        guard autoCheckOnLaunch, !hasRunSilentLaunchCheck else { return }
        hasRunSilentLaunchCheck = true
        do {
            _ = try await checkForOfficialUpdate(channel: updateChannel, silent: true)
        } catch {
            // Silent launch checks never surface network error banners.
        }
    }

    func checkForOfficialUpdate(
        channel channelOverride: UpdateChannel? = nil,
        silent: Bool = false
    ) async throws -> GitHubReleaseUpdate? {
        let activeChannel = channelOverride ?? updateChannel
        if !silent {
            isCheckingUpdate = true
            lastError = nil
        }
        defer {
            if !silent {
                isCheckingUpdate = false
            }
        }

        guard let listRawURL = URL(string: "https://api.github.com/repos/\(OfficialGitHubGuard.repository)/releases?per_page=30") else {
            throw SignerServiceError.invalidURL("无效的官方更新接口地址。")
        }
        let listURL = try OfficialGitHubGuard.validateOfficialURL(listRawURL)

        var listRequest = URLRequest(url: listURL)
        listRequest.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        listRequest.setValue("MistakeBookNative/\(Self.currentAppVersion)", forHTTPHeaderField: "User-Agent")

        let (listData, listResponse) = try await urlSession.data(for: listRequest)
        guard let listHTTP = listResponse as? HTTPURLResponse, (200...299).contains(listHTTP.statusCode) else {
            let code = (listResponse as? HTTPURLResponse)?.statusCode ?? 0
            throw SignerServiceError.networkFailure("检查官方更新失败（HTTP \(code)）。")
        }

        var candidates: [[String: Any]] = []
        if let listArray = try JSONSerialization.jsonObject(with: listData) as? [[String: Any]] {
            candidates = listArray
        }

        var selectedJSON = Self.selectBestRelease(from: candidates, channel: activeChannel)

        // Fallback to `/releases/latest` when stable releases are pushed past the first 30 entries.
        if selectedJSON == nil && activeChannel == .stable {
            if let latestRawURL = URL(string: "https://api.github.com/repos/\(OfficialGitHubGuard.repository)/releases/latest"),
               let latestURL = try? OfficialGitHubGuard.validateOfficialURL(latestRawURL) {
                var latestReq = URLRequest(url: latestURL)
                latestReq.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
                latestReq.setValue("MistakeBookNative/\(Self.currentAppVersion)", forHTTPHeaderField: "User-Agent")
                if let (singleData, singleResp) = try? await urlSession.data(for: latestReq),
                   let singleHTTP = singleResp as? HTTPURLResponse,
                   (200...299).contains(singleHTTP.statusCode),
                   let singleObj = try? JSONSerialization.jsonObject(with: singleData) as? [String: Any] {
                    selectedJSON = Self.selectBestRelease(from: [singleObj], channel: .stable)
                }
            }
        }

        guard let json = selectedJSON,
              let tag = json["tag_name"] as? String,
              let assets = json["assets"] as? [[String: Any]] else {
            latestRelease = nil
            defaults.set(Date().timeIntervalSince1970, forKey: PrefKey.lastCheckAtUnix)
            if !silent {
                statusMessage = nil
            }
            return nil
        }

        let htmlUrlStr = (json["html_url"] as? String)
            ?? "https://github.com/\(OfficialGitHubGuard.repository)/releases/tag/\(tag)"
        guard let rawReleasePageURL = URL(string: htmlUrlStr) else {
            throw SignerServiceError.invalidURL("无效的官方 Release 页面地址。")
        }
        let releasePageURL = try OfficialGitHubGuard.validateOfficialURL(rawReleasePageURL)

        let ipaAsset = Self.selectIpaAsset(from: assets)
        guard let ipaAsset,
              let ipaName = ipaAsset["name"] as? String,
              let ipaUrlStr = ipaAsset["browser_download_url"] as? String,
              let rawIpaURL = URL(string: ipaUrlStr) else {
            latestRelease = nil
            defaults.set(Date().timeIntervalSince1970, forKey: PrefKey.lastCheckAtUnix)
            return nil
        }

        let ipaURL = try OfficialGitHubGuard.validateOfficialURL(rawIpaURL, requireReleaseDownloadPath: true)

        var checksumURL: URL? = nil
        if let sumsAsset = assets.first(where: { ($0["name"] as? String) == OfficialGitHubGuard.checksumFileName }),
           let sumsUrlStr = sumsAsset["browser_download_url"] as? String,
           let rawSumsURL = URL(string: sumsUrlStr),
           let validatedSums = try? OfficialGitHubGuard.validateOfficialURL(rawSumsURL, requireReleaseDownloadPath: true) {
            checksumURL = validatedSums
        }

        let isPre = ((json["prerelease"] as? Bool) ?? false) || Self.isPrereleaseVersion(tag)
        let update = GitHubReleaseUpdate(
            tagName: tag,
            name: (json["name"] as? String) ?? "MistakeBook \(tag)",
            publishedAt: json["published_at"] as? String,
            isPrerelease: isPre,
            releasePageURL: releasePageURL,
            ipaAssetName: ipaName,
            ipaDownloadURL: ipaURL,
            ipaSizeBytes: (ipaAsset["size"] as? NSNumber)?.int64Value,
            checksumURL: checksumURL,
            notes: (json["body"] as? String) ?? ""
        )
        latestRelease = update
        defaults.set(Date().timeIntervalSince1970, forKey: PrefKey.lastCheckAtUnix)
        if !silent {
            statusMessage = nil
        }
        return update
    }

    private static func selectIpaAsset(from assets: [[String: Any]]) -> [String: Any]? {
        if let exact = assets.first(where: { ($0["name"] as? String) == OfficialGitHubGuard.defaultIpaAssetName }) {
            return exact
        }
        if let unsigned = assets.first(where: {
            let n = ($0["name"] as? String)?.lowercased() ?? ""
            return n.hasSuffix(".ipa") && n.contains("unsigned")
        }) {
            return unsigned
        }
        return assets.first(where: { (($0["name"] as? String)?.lowercased().hasSuffix(".ipa")) == true })
    }

    private static func selectBestRelease(from releases: [[String: Any]], channel: UpdateChannel) -> [String: Any]? {
        var best: [String: Any]?
        var bestTag: String?

        for rel in releases {
            if (rel["draft"] as? Bool) == true { continue }
            guard let rawTag = (rel["tag_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawTag.isEmpty,
                  !rawTag.hasPrefix("setup-v") else { continue }
            let isPre = ((rel["prerelease"] as? Bool) ?? false) || isPrereleaseVersion(rawTag)
            if channel == .stable && isPre { continue }
            guard let assets = rel["assets"] as? [[String: Any]], selectIpaAsset(from: assets) != nil else { continue }
            if let currentBestTag = bestTag {
                if compareSemVer(rawTag, currentBestTag) > 0 {
                    best = rel
                    bestTag = rawTag
                }
            } else {
                best = rel
                bestTag = rawTag
            }
        }
        return best
    }

    func downloadVerifyAndPrepareUpdate(_ release: GitHubReleaseUpdate) async throws -> PreparedSignedPackage {
        // Strict Fail-Closed: refuse to download/prepare if official SHA256SUMS.txt is absent.
        guard let rawChecksumURL = release.checksumURL else {
            throw SignerServiceError.checksumMissing("Release \(release.tagName) 缺少 \(OfficialGitHubGuard.checksumFileName)，出于安全策略（Fail-Closed）已中止更新。")
        }

        isDownloadingUpdate = true
        isBusy = true
        lastError = nil
        lastVerifiedSha256 = nil
        progress = SignerProgressState(stage: "checksum", message: "正在获取官方 SHA256SUMS.txt…", percent: 5)
        defer {
            isDownloadingUpdate = false
            isBusy = false
        }

        // 1. Fetch & parse SHA256SUMS.txt (Fail-Closed)
        let validatedSumsURL = try OfficialGitHubGuard.validateOfficialURL(rawChecksumURL, requireReleaseDownloadPath: true)
        let (sumsData, sumsResp) = try await urlSession.data(from: validatedSumsURL)
        guard let httpSums = sumsResp as? HTTPURLResponse, (200...299).contains(httpSums.statusCode),
              let sumsText = String(data: sumsData, encoding: .utf8),
              let expectedSha256 = OfficialGitHubGuard.parseChecksum(from: sumsText, assetName: release.ipaAssetName) else {
            throw SignerServiceError.checksumMissing("无法从官方 SHA256SUMS.txt 中找到 \(release.ipaAssetName) 的有效 SHA-256 校验值，已拒绝下载。")
        }

        // 2. Download IPA to temporary path via official-host-guarded URLSession
        progress = SignerProgressState(stage: "download", message: "正在下载 \(release.ipaAssetName)…", percent: 20)
        let validatedIpaURL = try OfficialGitHubGuard.validateOfficialURL(release.ipaDownloadURL, requireReleaseDownloadPath: true)
        let (tempURL, ipaResp) = try await urlSession.download(from: validatedIpaURL)
        guard let httpIpa = ipaResp as? HTTPURLResponse, (200...299).contains(httpIpa.statusCode) else {
            try? FileManager.default.removeItem(at: tempURL)
            throw SignerServiceError.networkFailure("下载官方 IPA 失败。")
        }

        ensureDirectoriesExist()
        let destURL = Self.cacheDirectoryURL.appendingPathComponent("download-\(UUID().uuidString).ipa")
        try? FileManager.default.removeItem(at: destURL)
        try FileManager.default.moveItem(at: tempURL, to: destURL)
        defer {
            try? FileManager.default.removeItem(at: destURL)
        }

        // 3. Stream SHA-256 verification via CryptoKit
        progress = SignerProgressState(stage: "verify", message: "正在校验安装包 SHA-256…", percent: 60)
        let actualSha256 = try Self.computeStreamingSHA256(for: destURL)
        guard actualSha256.caseInsensitiveCompare(expectedSha256) == .orderedSame else {
            throw SignerServiceError.checksumMismatch(expected: expectedSha256, actual: actualSha256)
        }
        lastVerifiedSha256 = actualSha256

        // 4. Pass verified IPA + expectedSha256 to offline signer
        return try await prepareSignedIPA(
            ipaURL: destURL,
            expectedSha256: expectedSha256,
            targetVersion: release.tagName,
            removeExtensions: false
        )
    }

    private static func computeStreamingSHA256(for fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        let chunkSize = 1024 * 1024
        while true {
            let chunk = try handle.read(upToCount: chunkSize) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        let digest = hasher.finalize()
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - SemVer 2.0 Comparison (aligned with src/services/update/versionCompare.ts)

    private static let prereleaseStageRank: [String: Int] = [
        "snapshot": 0,
        "dev": 1,
        "nightly": 2,
        "canary": 3,
        "alpha": 4,
        "beta": 5,
        "rc": 6
    ]

    private struct ParsedSemVer {
        let major: Int
        let minor: Int
        let patch: Int
        let prerelease: [String]
    }

    private static func parseSemVer(_ raw: String) -> ParsedSemVer? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            trimmed.removeFirst()
        }
        guard !trimmed.isEmpty else { return nil }
        let withoutBuild = trimmed.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        let parts = withoutBuild.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let coreSegs = parts[0].split(separator: ".")
        guard !coreSegs.isEmpty, coreSegs.count <= 3 else { return nil }
        var nums = [0, 0, 0]
        for (idx, seg) in coreSegs.enumerated() {
            guard !seg.isEmpty, seg.allSatisfy({ $0.isASCII && $0.isNumber }), let val = Int(seg), val >= 0 else {
                return nil
            }
            nums[idx] = val
        }
        var prerelease: [String] = []
        if parts.count > 1 {
            let preStr = String(parts[1])
            guard !preStr.isEmpty else { return nil }
            prerelease = preStr.split(separator: ".").map(String.init)
            if prerelease.contains(where: { $0.isEmpty }) {
                return nil
            }
        }
        return ParsedSemVer(major: nums[0], minor: nums[1], patch: nums[2], prerelease: prerelease)
    }

    static func isPrereleaseVersion(_ raw: String) -> Bool {
        if let parsed = parseSemVer(raw) {
            return !parsed.prerelease.isEmpty
        }
        return raw.contains("-")
    }

    static func compareSemVer(_ lhs: String, _ rhs: String) -> Int {
        let pa = parseSemVer(lhs)
        let pb = parseSemVer(rhs)
        switch (pa, pb) {
        case (nil, nil): return 0
        case (.some, nil): return 1
        case (nil, .some): return -1
        case let (.some(a), .some(b)):
            if a.major != b.major { return a.major - b.major }
            if a.minor != b.minor { return a.minor - b.minor }
            if a.patch != b.patch { return a.patch - b.patch }
            if a.prerelease.isEmpty && b.prerelease.isEmpty { return 0 }
            if a.prerelease.isEmpty { return 1 }
            if b.prerelease.isEmpty { return -1 }

            let maxLen = max(a.prerelease.count, b.prerelease.count)
            for i in 0..<maxLen {
                if i >= a.prerelease.count { return -1 }
                if i >= b.prerelease.count { return 1 }
                let idA = a.prerelease[i]
                let idB = b.prerelease[i]
                if idA == idB { continue }

                let numA = Int(idA)
                let numB = Int(idB)
                if let na = numA, let nb = numB {
                    return na - nb
                }
                if numA != nil && numB == nil { return -1 }
                if numA == nil && numB != nil { return 1 }

                let rankA = prereleaseStageRank[idA.lowercased()]
                let rankB = prereleaseStageRank[idB.lowercased()]
                if let ra = rankA, let rb = rankB, ra != rb {
                    return ra - rb
                }
                return idA < idB ? -1 : 1
            }
            return 0
        }
    }

    static func isNewerVersion(installed: String, candidate: String) -> Bool {
        compareSemVer(candidate, installed) > 0
    }

    var hasOfficialUpdate: Bool {
        guard let rel = latestRelease else { return false }
        return Self.isNewerVersion(installed: Self.currentAppVersion, candidate: rel.tagName)
    }

    var isSnapshotWaitingForStable: Bool {
        Self.isPrereleaseVersion(Self.currentAppVersion)
            && updateChannel == .stable
            && !hasOfficialUpdate
            && latestRelease != nil
    }

    func prepareSelfRenewal() async throws -> PreparedSignedPackage {
        if let rel = latestRelease {
            return try await downloadVerifyAndPrepareUpdate(rel)
        }
        guard let rel = try await checkForOfficialUpdate() else {
            throw SignerServiceError.networkFailure("未获取到可用于续期的官方安装包，请先检查更新或从本地选择 IPA。")
        }
        return try await downloadVerifyAndPrepareUpdate(rel)
    }

    func formattedExpiry(_ unix: Int64?) -> String {
        guard let unix, unix > 0 else { return "—" }
        let date = Date(timeIntervalSince1970: TimeInterval(unix))
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.string(from: date)
    }
}
