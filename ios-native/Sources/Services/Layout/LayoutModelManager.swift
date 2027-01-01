import CryptoKit
import Foundation
import Observation

/// Manages the 4-tier Apache-2.0 PP-DocLayout ONNX models with HTTPS-only downloads,
/// Hugging Face / HF-Mirror fallback, streaming progress, and SHA-256 verification.
@MainActor
@Observable
final class LayoutModelManager {
    static let shared = LayoutModelManager()

    private static let selectedTierDefaultsKey = "capture.layout.selectedTier"

    enum ModelTier: String, CaseIterable, Identifiable, Sendable, Codable {
        case ppDocLayoutS = "pp_doclayout_s"
        case ppDocLayoutM = "pp_doclayout_m"
        case ppDocLayoutLInt8 = "pp_doclayout_l_int8"
        case ppDocLayoutPlusL = "pp_doclayout_plus_l"

        var id: String { rawValue }

        var displayName: String {
            switch self {
            case .ppDocLayoutS:
                return "PP-DocLayout-S (Lite · 4.7 MB)"
            case .ppDocLayoutM:
                return "PP-DocLayout-M (Balanced · 22.4 MB)"
            case .ppDocLayoutLInt8:
                return "PP-DocLayout-L INT8 (Advanced · 32.0 MB)"
            case .ppDocLayoutPlusL:
                return "PP-DocLayout_plus-L (Flagship · 123.7 MB)"
            }
        }

        var shortName: String {
            switch self {
            case .ppDocLayoutS: return "Lite"
            case .ppDocLayoutM: return "Balanced"
            case .ppDocLayoutLInt8: return "Advanced"
            case .ppDocLayoutPlusL: return "Flagship"
            }
        }

        var inputSize: Int {
            switch self {
            case .ppDocLayoutS: return 480
            case .ppDocLayoutM: return 640
            case .ppDocLayoutLInt8: return 640
            case .ppDocLayoutPlusL: return 800
            }
        }

        var expectedBytes: Int64 {
            switch self {
            case .ppDocLayoutS: return 4_917_852
            case .ppDocLayoutM: return 23_484_258
            case .ppDocLayoutLInt8: return 33_581_278
            case .ppDocLayoutPlusL: return 129_736_329
            }
        }

        var minValidBytes: Int64 {
            switch self {
            case .ppDocLayoutS: return 1_000_000
            case .ppDocLayoutM: return 5_000_000
            case .ppDocLayoutLInt8: return 10_000_000
            case .ppDocLayoutPlusL: return 40_000_000
            }
        }

        var sha256: String {
            switch self {
            case .ppDocLayoutS:
                return "33688dbee1c23e34b81777e97cb428eb40f24b242c02b5f623484959e830aec8"
            case .ppDocLayoutM:
                return "7a1b6fe535dbda80c8545b6ce404c5f51cb56a0e9f852f9b3b25311a15224a6b"
            case .ppDocLayoutLInt8:
                return "9ce1ea78167419015fc8880e0e7baca9016131b1f456f6f0210ad517474dfbeb"
            case .ppDocLayoutPlusL:
                return "77afb2caa74dd13240d087d2eced91d7fcd2caebd16006a0a66162fc8707ff0e"
            }
        }

        var mean: [Float] {
            switch self {
            case .ppDocLayoutS, .ppDocLayoutM:
                return [0.485, 0.456, 0.406]
            case .ppDocLayoutLInt8, .ppDocLayoutPlusL:
                return [0.0, 0.0, 0.0]
            }
        }

        var std: [Float] {
            switch self {
            case .ppDocLayoutS, .ppDocLayoutM:
                return [0.229, 0.224, 0.225]
            case .ppDocLayoutLInt8, .ppDocLayoutPlusL:
                return [1.0, 1.0, 1.0]
            }
        }

        var labels: [String] {
            switch self {
            case .ppDocLayoutS, .ppDocLayoutM, .ppDocLayoutLInt8:
                return Self.ppDocLayoutLabels
            case .ppDocLayoutPlusL:
                return Self.ppDocLayoutPlusLLabels
            }
        }

        var huggingFaceURL: URL {
            switch self {
            case .ppDocLayoutS:
                return URL(string: "https://huggingface.co/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx")!
            case .ppDocLayoutM:
                return URL(string: "https://huggingface.co/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx")!
            case .ppDocLayoutLInt8:
                return URL(string: "https://huggingface.co/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx")!
            case .ppDocLayoutPlusL:
                return URL(string: "https://huggingface.co/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx")!
            }
        }

        var hfMirrorURL: URL {
            switch self {
            case .ppDocLayoutS:
                return URL(string: "https://hf-mirror.com/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx")!
            case .ppDocLayoutM:
                return URL(string: "https://hf-mirror.com/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx")!
            case .ppDocLayoutLInt8:
                return URL(string: "https://hf-mirror.com/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx")!
            case .ppDocLayoutPlusL:
                return URL(string: "https://hf-mirror.com/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx")!
            }
        }

        private static let ppDocLayoutLabels: [String] = [
            "paragraph_title", "image", "text", "number", "abstract", "content",
            "figure_title", "formula", "table", "table_title", "reference", "doc_title",
            "footnote", "header", "algorithm", "footer", "seal", "chart_title",
            "chart", "formula_number", "header_image", "footer_image", "aside_text",
        ]

        private static let ppDocLayoutPlusLLabels: [String] = [
            "paragraph_title", "image", "text", "number", "abstract", "content",
            "figure_title", "formula", "table", "reference", "doc_title", "footnote",
            "header", "algorithm", "footer", "seal", "chart", "formula_number",
            "aside_text", "reference_content",
        ]
    }

    enum ModelError: LocalizedError {
        case insecureURL
        case insecureRedirect
        case httpStatus(Int)
        case fileTooSmall(Int64)
        case sha256Mismatch(expected: String, actual: String)
        case alreadyDownloading
        case allSourcesFailed(String)

        var errorDescription: String? {
            switch self {
            case .insecureURL:
                return "模型下载仅支持 HTTPS 连接"
            case .insecureRedirect:
                return "已阻止不安全的非 HTTPS 重定向"
            case .httpStatus(let code):
                return "下载失败（HTTP \(code)）"
            case .fileTooSmall(let size):
                return "模型文件过小（\(size) 字节），下载可能不完整"
            case .sha256Mismatch:
                return "模型 SHA-256 校验失败，已自动丢弃"
            case .alreadyDownloading:
                return "该模型正在下载中"
            case .allSourcesFailed(let detail):
                return "模型下载失败：\(detail)"
            }
        }
    }

    var selectedTier: ModelTier {
        didSet {
            UserDefaults.standard.set(selectedTier.rawValue, forKey: Self.selectedTierDefaultsKey)
        }
    }

    var downloadProgress: [ModelTier: Double] = [:]
    var isDownloading: [ModelTier: Bool] = [:]
    var lastError: String?

    private let modelsDirectory: URL

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.modelsDirectory = appSupport.appendingPathComponent("ONNXLayoutModels", isDirectory: true)

        if let savedRaw = UserDefaults.standard.string(forKey: Self.selectedTierDefaultsKey),
           let savedTier = ModelTier(rawValue: savedRaw) {
            self.selectedTier = savedTier
        } else {
            self.selectedTier = .ppDocLayoutS
        }

        ensureDirectoryExists()
    }

    func modelFileURL(for tier: ModelTier) -> URL {
        modelsDirectory.appendingPathComponent("\(tier.rawValue).onnx", isDirectory: false)
    }

    func isDownloaded(_ tier: ModelTier) -> Bool {
        guard let size = fileSizeBytes(for: tier) else { return false }
        return size >= tier.minValidBytes
    }

    func fileSizeBytes(for tier: ModelTier) -> Int64? {
        let url = modelFileURL(for: tier)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? NSNumber)?.int64Value
    }

    func download(tier: ModelTier) async throws {
        if isDownloading[tier] == true {
            throw ModelError.alreadyDownloading
        }

        ensureDirectoryExists()
        isDownloading[tier] = true
        downloadProgress[tier] = 0
        lastError = nil

        defer {
            isDownloading[tier] = false
        }

        let sources = [tier.huggingFaceURL, tier.hfMirrorURL]
        var errors: [String] = []

        for sourceURL in sources {
            do {
                try Task.checkCancellation()
                try await downloadAndVerify(tier: tier, from: sourceURL)
                downloadProgress[tier] = 1.0
                return
            } catch is CancellationError {
                downloadProgress[tier] = 0
                throw CancellationError()
            } catch {
                errors.append("\(sourceURL.host ?? "unknown"): \(error.localizedDescription)")
                downloadProgress[tier] = 0
            }
        }

        let summary = errors.joined(separator: "；")
        let finalError = ModelError.allSourcesFailed(summary)
        lastError = finalError.localizedDescription
        throw finalError
    }

    func delete(tier: ModelTier) throws {
        awaitOrScheduleEviction(for: tier)
        let target = modelFileURL(for: tier)
        let part = partialFileURL(for: tier)
        let fm = FileManager.default
        if fm.fileExists(atPath: part.path) {
            try? fm.removeItem(at: part)
        }
        if fm.fileExists(atPath: target.path) {
            try fm.removeItem(at: target)
        }
        downloadProgress[tier] = 0
    }

    private func awaitOrScheduleEviction(for tier: ModelTier) {
        Task {
            await ONNXLayoutEngine.shared.evictSession(for: tier)
        }
    }

    private func partialFileURL(for tier: ModelTier) -> URL {
        modelsDirectory.appendingPathComponent("\(tier.rawValue).onnx.part", isDirectory: false)
    }

    private func ensureDirectoryExists() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: modelsDirectory.path) {
            try? fm.createDirectory(at: modelsDirectory, withIntermediateDirectories: true)
        }
    }

    private func downloadAndVerify(tier: ModelTier, from url: URL) async throws {
        guard url.scheme?.lowercased() == "https" else {
            throw ModelError.insecureURL
        }

        let partURL = partialFileURL(for: tier)
        let targetURL = modelFileURL(for: tier)
        let fm = FileManager.default
        try? fm.removeItem(at: partURL)

        let tempLocation = try await HTTPSFileDownloader.download(
            from: url,
            expectedBytes: tier.expectedBytes
        ) { [weak self] progress in
            Task { @MainActor in
                self?.downloadProgress[tier] = min(max(progress, 0.0), 0.99)
            }
        }

        defer {
            try? fm.removeItem(at: tempLocation)
            try? fm.removeItem(at: partURL)
        }

        try fm.moveItem(at: tempLocation, to: partURL)

        let verificationResult = try await Task.detached(priority: .utility) { () -> (Int64, String) in
            let attrs = try FileManager.default.attributesOfItem(atPath: partURL.path)
            let byteCount = (attrs[.size] as? NSNumber)?.int64Value ?? 0
            let digest = try Self.computeSHA256(fileURL: partURL)
            return (byteCount, digest)
        }.value

        if verificationResult.0 < tier.minValidBytes {
            throw ModelError.fileTooSmall(verificationResult.0)
        }

        let expectedHash = tier.sha256.lowercased()
        let actualHash = verificationResult.1.lowercased()
        guard actualHash == expectedHash else {
            throw ModelError.sha256Mismatch(expected: expectedHash, actual: actualHash)
        }

        // Atomic replace on same volume so readers never observe a partial model file.
        if fm.fileExists(atPath: targetURL.path) {
            _ = try fm.replaceItemAt(targetURL, withItemAt: partURL)
        } else {
            try fm.moveItem(at: partURL, to: targetURL)
        }

        await ONNXLayoutEngine.shared.evictSession(for: tier)
    }

    private nonisolated static func computeSHA256(fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }

        var hasher = SHA256()
        let chunkSize = 256 * 1024
        while true {
            try Task.checkCancellation()
            let chunk = try handle.read(upToCount: chunkSize) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

/// HTTPS-only download delegate enforcing no downgrade redirects and reporting byte progress.
private final class HTTPSFileDownloader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let expectedBytes: Int64
    private let onProgress: @Sendable (Double) -> Void
    private var continuation: CheckedContinuation<URL, Error>?
    private var didFinish = false
    private let lock = NSLock()
    private var redirectCount = 0
    private let maxRedirects = 5
    private var session: URLSession?
    private var task: URLSessionDownloadTask?

    private init(expectedBytes: Int64, onProgress: @escaping @Sendable (Double) -> Void) {
        self.expectedBytes = expectedBytes
        self.onProgress = onProgress
    }

    static func download(
        from url: URL,
        expectedBytes: Int64,
        onProgress: @escaping @Sendable (Double) -> Void
    ) async throws -> URL {
        let downloader = HTTPSFileDownloader(expectedBytes: expectedBytes, onProgress: onProgress)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                downloader.start(url: url, continuation: continuation)
            }
        } onCancel: {
            downloader.cancel()
        }
    }

    private func start(url: URL, continuation: CheckedContinuation<URL, Error>) {
        self.continuation = continuation
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 300
        let urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        self.session = urlSession

        var request = URLRequest(url: url)
        request.setValue("MistakeBook-iOS-Native/0.5.0", forHTTPHeaderField: "User-Agent")
        let downloadTask = urlSession.downloadTask(with: request)
        self.task = downloadTask
        downloadTask.resume()
    }

    private func cancel() {
        task?.cancel()
        finish(with: .failure(CancellationError()))
    }

    private func finish(with result: Result<URL, Error>) {
        lock.lock()
        guard !didFinish else {
            lock.unlock()
            return
        }
        didFinish = true
        let cont = continuation
        continuation = nil
        let activeSession = session
        session = nil
        task = nil
        lock.unlock()

        activeSession?.finishTasksAndInvalidate()
        switch result {
        case .success(let url):
            cont?.resume(returning: url)
        case .failure(let error):
            cont?.resume(throwing: error)
        }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        redirectCount += 1
        guard redirectCount <= maxRedirects,
              let scheme = request.url?.scheme?.lowercased(),
              scheme == "https" else {
            completionHandler(nil)
            finish(with: .failure(LayoutModelManager.ModelError.insecureRedirect))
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
        let total = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : expectedBytes
        guard total > 0 else { return }
        onProgress(Double(totalBytesWritten) / Double(total))
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        if let http = downloadTask.response as? HTTPURLResponse,
           !(200...299).contains(http.statusCode) {
            finish(with: .failure(LayoutModelManager.ModelError.httpStatus(http.statusCode)))
            return
        }

        // Move out of URLSession's ephemeral location before delegate returns.
        let staged = FileManager.default.temporaryDirectory
            .appendingPathComponent("mb-onnx-\(UUID().uuidString).tmp")
        do {
            try? FileManager.default.removeItem(at: staged)
            try FileManager.default.moveItem(at: location, to: staged)
            finish(with: .success(staged))
        } catch {
            finish(with: .failure(error))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error {
            finish(with: .failure(error))
        }
    }
}
