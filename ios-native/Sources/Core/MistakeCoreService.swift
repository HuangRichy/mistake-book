import Foundation
import Observation

/// Main-actor facade over the UniFFI `MistakeCoreStore` Rust core.
///
/// Security invariants:
/// - Plaintext secrets (API keys, WebDAV passwords, Supabase anon keys) are NEVER persisted
///   in SQLite or held in observable UI properties.
/// - Secrets are injected on demand from `KeychainVault.shared` inside sync, connection-test,
///   and VLM calls only.
public enum MistakeCoreServiceError: LocalizedError {
    case storeUnavailable(String)
    case syncAlreadyInProgress

    public var errorDescription: String? {
        switch self {
        case .storeUnavailable(let detail):
            return detail
        case .syncAlreadyInProgress:
            return NSLocalizedString("error.sync_failed", comment: "")
                .replacingOccurrences(of: "%@", with: "Sync already in progress")
        }
    }
}

public struct LocalStorageStats: Equatable, Sendable {
    public let activeQuestionCount: Int
    public let deletedQuestionCount: Int
    public let blobCount: Int
    public let totalBlobBytes: UInt64

    public static let empty = LocalStorageStats(
        activeQuestionCount: 0,
        deletedQuestionCount: 0,
        blobCount: 0,
        totalBlobBytes: 0
    )
}

@MainActor
@Observable
public final class MistakeCoreService {
    public static let shared = MistakeCoreService()

    public var questions: [MistakeQuestion] = []
    public var folders: [FolderItem] = []
    public var storageStats: LocalStorageStats = .empty
    public var isSyncing: Bool = false
    public var lastSyncAt: Int64? = nil
    public var lastError: String? = nil
    public var hasPendingLegacyRestore: Bool = false

    private let store: MistakeCoreStore?
    private let blobDir: URL
    private let autoBackupDir: URL
    private let pendingRestorePath: URL
    private var autoBackupTask: Task<Void, Never>?

    private struct AutoBackupMeta: Codable {
        let updatedAt: Int64
        let questionCount: Int
        let folderCount: Int
        let sizeBytes: UInt64
        let fileName: String
    }

    private init() {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let dataDir = appSupport.appendingPathComponent("MistakeBookCore", isDirectory: true)
        let blobDir = dataDir.appendingPathComponent("blobs", isDirectory: true)
        let dbURL = dataDir.appendingPathComponent("mistake-book.sqlite")

        let documents = fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? appSupport
        let backupDir = documents.appendingPathComponent("AutoBackup", isDirectory: true)
        self.blobDir = blobDir
        self.autoBackupDir = backupDir
        self.pendingRestorePath = backupDir.appendingPathComponent("pending-restore.zip")

        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: blobDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: backupDir, withIntermediateDirectories: true)

        var openedStore: MistakeCoreStore?
        do {
            openedStore = try openCoreStore(dbPath: dbURL.path, blobDir: blobDir.path)
        } catch {
            self.lastError = error.localizedDescription
        }
        self.store = openedStore
        self.hasPendingLegacyRestore = fm.fileExists(atPath: pendingRestorePath.path)

        reloadAll()
    }

    public var pendingLegacyRestoreURL: URL? {
        FileManager.default.fileExists(atPath: pendingRestorePath.path) ? pendingRestorePath : nil
    }

    public var latestAutoBackupURL: URL {
        autoBackupDir.appendingPathComponent("latest-backup.zip")
    }

    public var latestAutoBackupMetaURL: URL {
        autoBackupDir.appendingPathComponent("backup-meta.json")
    }

    public func reloadAll() {
        guard let store else { return }
        do {
            questions = try store.listQuestions(includeDeleted: false)
            folders = try store.listFolders(includeDeleted: false)
            if let syncSettings = try? store.getSyncSettings() {
                lastSyncAt = syncSettings.lastSyncAt
            }
            hasPendingLegacyRestore = FileManager.default.fileExists(atPath: pendingRestorePath.path)
            lastError = nil
            refreshStorageStats()
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func refreshStorageStats() {
        let activeCount = questions.count
        let deletedCount = (try? store?.listQuestions(includeDeleted: true).filter(\.deleted).count) ?? 0
        var count = 0
        var totalBytes: UInt64 = 0
        let fm = FileManager.default
        if let enumerator = fm.enumerator(
            at: blobDir,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants]
        ) {
            for case let fileURL as URL in enumerator {
                let name = fileURL.lastPathComponent
                if name.hasPrefix(".") { continue }
                guard let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                      values.isRegularFile == true else {
                    continue
                }
                count += 1
                totalBytes += UInt64(max(0, values.fileSize ?? 0))
            }
        }
        storageStats = LocalStorageStats(
            activeQuestionCount: activeCount,
            deletedQuestionCount: deletedCount,
            blobCount: count,
            totalBlobBytes: totalBytes
        )
    }

    public func saveQuestion(_ question: MistakeQuestion) throws {
        let store = try requireStore()
        try store.upsertQuestion(question: question)
        reloadAll()
        triggerAutoBackupDebounced()
    }

    public func deleteQuestions(ids: [String]) throws {
        let store = try requireStore()
        let now = Self.nowEpochMs()
        for id in ids {
            _ = try store.softDeleteQuestion(id: id, updatedAt: now)
        }
        reloadAll()
        triggerAutoBackupDebounced()
    }

    public func moveQuestions(ids: [String], folderId: String?) throws {
        let store = try requireStore()
        let targetIds = Set(ids)
        let now = Self.nowEpochMs()
        for q in questions where targetIds.contains(q.id) {
            var updated = q
            updated.folderId = folderId
            updated.updatedAt = now
            try store.upsertQuestion(question: updated)
        }
        reloadAll()
        triggerAutoBackupDebounced()
    }

    public func saveFolder(_ folder: FolderItem) throws {
        let store = try requireStore()
        try store.upsertFolder(folder: folder)
        reloadAll()
        triggerAutoBackupDebounced()
    }

    public func deleteFolder(id: String) throws {
        let store = try requireStore()
        let now = Self.nowEpochMs()
        _ = try store.softDeleteFolder(id: id, updatedAt: now)
        // Detach questions that referenced the deleted folder
        for q in questions where q.folderId == id {
            var updated = q
            updated.folderId = nil
            updated.updatedAt = now
            try store.upsertQuestion(question: updated)
        }
        reloadAll()
        triggerAutoBackupDebounced()
    }

    public func saveBlob(key: String, bytes: Data, mimeType: String) throws {
        let store = try requireStore()
        _ = try store.saveBlob(key: key, bytes: bytes, declaredMime: mimeType)
    }

    public func readBlob(key: String) -> Data? {
        guard let store else { return nil }
        return try? store.readBlob(key: key)
    }

    public func getMeta(key: String) -> String? {
        guard let store else { return nil }
        return try? store.getMeta(key: key)
    }

    public func setMeta(key: String, value: String) {
        guard let store else { return }
        do {
            try store.setMeta(key: key, value: value)
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func getSyncSettings() -> SyncSettings {
        guard let store, let settings = try? store.getSyncSettings() else {
            return SyncSettings(
                activeProvider: .none,
                webdav: nil,
                supabase: nil,
                lastSyncAt: lastSyncAt
            )
        }
        return settings
    }

    public func saveSyncSettings(_ settings: SyncSettings) throws {
        let store = try requireStore()
        var sanitized = settings
        if var wd = sanitized.webdav {
            wd.password = ""
            sanitized.webdav = wd
        }
        if var sb = sanitized.supabase {
            sb.anonKey = ""
            sanitized.supabase = sb
        }
        try store.saveSyncSettings(settings: sanitized)
        lastSyncAt = sanitized.lastSyncAt ?? lastSyncAt
    }

    public func testSyncConnection(settings: SyncSettings) async throws -> ConnectionTestResult {
        let store = try requireStore()
        let resolved = injectSyncSecrets(into: settings)
        return try await Task.detached(priority: .userInitiated) {
            try store.testSyncConnection(settings: resolved)
        }.value
    }

    public func syncNow() async throws -> SyncReport {
        let store = try requireStore()
        guard !isSyncing else {
            throw MistakeCoreServiceError.syncAlreadyInProgress
        }
        isSyncing = true
        defer { isSyncing = false }

        let baseSettings = getSyncSettings()
        let resolved = injectSyncSecrets(into: baseSettings)

        do {
            let report = try await Task.detached(priority: .userInitiated) {
                try store.runCloudSync(settings: resolved)
            }.value
            lastSyncAt = report.syncedAt
            reloadAll()
            triggerAutoBackupDebounced()
            return report
        } catch {
            lastError = error.localizedDescription
            throw error
        }
    }

    public func exportBackupZip(to url: URL) async throws -> ExportBackupReport {
        let store = try requireStore()
        let targetPath = url.path
        return try await Task.detached(priority: .userInitiated) {
            try store.exportBackupZip(outputPath: targetPath)
        }.value
    }

    public func importBackupZip(
        from url: URL,
        allowPartialMissingBlobs: Bool = false
    ) async throws -> ImportBackupReport {
        let store = try requireStore()
        let sourcePath = url.path
        let report = try await Task.detached(priority: .userInitiated) {
            try store.importBackupZip(
                inputPath: sourcePath,
                allowPartialMissingBlobs: allowPartialMissingBlobs
            )
        }.value
        if url.standardizedFileURL == pendingRestorePath.standardizedFileURL {
            try? FileManager.default.removeItem(at: pendingRestorePath)
        }
        reloadAll()
        triggerAutoBackupDebounced()
        return report
    }

    public func dismissPendingLegacyRestore() {
        hasPendingLegacyRestore = false
    }

    public func triggerAutoBackupDebounced() {
        autoBackupTask?.cancel()
        guard let store else { return }

        let backupDir = self.autoBackupDir
        let destinationURL = self.latestAutoBackupURL
        let metaURL = self.latestAutoBackupMetaURL
        let qCount = self.questions.count
        let fCount = self.folders.count

        autoBackupTask = Task {
            do {
                try await Task.sleep(nanoseconds: 5_000_000_000)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }

            await Task.detached(priority: .utility) {
                let fm = FileManager.default
                try? fm.createDirectory(at: backupDir, withIntermediateDirectories: true)
                let tmpZipURL = backupDir.appendingPathComponent(".latest-backup.tmp.zip")
                let tmpMetaURL = backupDir.appendingPathComponent(".backup-meta.tmp.json")
                defer {
                    try? fm.removeItem(at: tmpZipURL)
                    try? fm.removeItem(at: tmpMetaURL)
                }

                guard let report = try? store.exportBackupZip(outputPath: tmpZipURL.path) else {
                    return
                }

                do {
                    if fm.fileExists(atPath: destinationURL.path) {
                        _ = try fm.replaceItemAt(destinationURL, withItemAt: tmpZipURL)
                    } else {
                        try fm.moveItem(at: tmpZipURL, to: destinationURL)
                    }

                    let meta = AutoBackupMeta(
                        updatedAt: Self.nowEpochMs(),
                        questionCount: qCount,
                        folderCount: fCount,
                        sizeBytes: report.sizeBytes,
                        fileName: destinationURL.lastPathComponent
                    )
                    let encoded = try JSONEncoder().encode(meta)
                    try encoded.write(to: tmpMetaURL, options: .atomic)
                    if fm.fileExists(atPath: metaURL.path) {
                        _ = try fm.replaceItemAt(metaURL, withItemAt: tmpMetaURL)
                    } else {
                        try fm.moveItem(at: tmpMetaURL, to: metaURL)
                    }
                } catch {
                    // Best-effort background backup; errors are intentionally ignored to keep UI quiet.
                }
            }.value
        }
    }

    public func runVlmPipeline(
        config: VlmRequestConfig,
        requests: [VlmBatchImageRequest]
    ) async throws -> [VlmBatchItemResult] {
        var resolvedConfig = config
        if resolvedConfig.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let key: KeychainVault.SecretKey = (resolvedConfig.`protocol` == .gemini)
                ? .geminiApiKey
                : .openaiApiKey
            resolvedConfig.apiKey = KeychainVault.shared.get(key) ?? ""
        }
        let finalConfig = resolvedConfig
        return try await Task.detached(priority: .userInitiated) {
            try runVlmBatch(config: finalConfig, requests: requests)
        }.value
    }

    public func inkAwareCrop(
        rgba: Data,
        width: UInt32,
        height: UInt32,
        initialRect: PixelRect,
        options: InkCropOptions
    ) -> InkCropResult {
        computeInkAwareCrop(
            rgba: rgba,
            width: width,
            height: height,
            initialRect: initialRect,
            options: options
        )
    }

    public func mergeQuestions(
        _ questions: [DraftQuestion],
        selectedTempIds: [String]
    ) -> DraftQuestion? {
        mergeSelectedQuestions(questions: questions, selectedTempIds: selectedTempIds)
    }

    public func gcOrphanBlobs() async throws -> GcReport {
        let store = try requireStore()
        let report = try await Task.detached(priority: .utility) {
            try store.gcOrphanBlobs(gracePeriodMs: nil, newBlobGraceMs: nil)
        }.value
        refreshStorageStats()
        return report
    }

    // MARK: - Private Helpers

    private func requireStore() throws -> MistakeCoreStore {
        guard let store else {
            throw MistakeCoreServiceError.storeUnavailable(
                lastError ?? NSLocalizedString("error.store_unavailable", comment: "")
            )
        }
        return store
    }

    private func injectSyncSecrets(into settings: SyncSettings) -> SyncSettings {
        var resolved = settings
        if var wd = resolved.webdav,
           wd.password.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            wd.password = KeychainVault.shared.get(.webdavPassword) ?? ""
            resolved.webdav = wd
        }
        if var sb = resolved.supabase,
           sb.anonKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            sb.anonKey = KeychainVault.shared.get(.supabaseAnonKey) ?? ""
            resolved.supabase = sb
        }
        return resolved
    }

    private nonisolated static func nowEpochMs() -> Int64 {
        Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    }
}
