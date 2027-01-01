import SwiftUI
import UniformTypeIdentifiers

/// Backup export/import ZIP, `Documents/AutoBackup` status & restore, and orphan blob GC.
struct DataBackupSettingsView: View {
    @State private var core = MistakeCoreService.shared

    @State private var exportDocument: ZipBackupFileDocument?
    @State private var isExportPresenterShown = false
    @State private var isImportPresenterShown = false
    @State private var isRestoreConfirmShown = false

    @State private var isWorking = false
    @State private var autoBackupInfo: AutoBackupSnapshot?
    @State private var statusBanner: (ok: Bool, message: String)?
    @State private var lastGcReport: GcReport?

    private struct AutoBackupSnapshot: Decodable {
        let updatedAt: Int64
        let questionCount: Int
        let folderCount: Int
        let sizeBytes: UInt64
        let fileName: String
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Summary Card
                SettingsGroupCard(title: "本地数据概览") {
                    VStack(spacing: 12) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("错题总数")
                                    .font(.caption)
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                Text("\(core.questions.count)")
                                    .font(.title2.weight(.bold).monospacedDigit())
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 2) {
                                Text("文件夹")
                                    .font(.caption)
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                Text("\(core.folders.count)")
                                    .font(.title2.weight(.bold).monospacedDigit())
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                            }
                        }
                    }
                    .padding(14)
                }

                // Manual Export / Import
                SettingsGroupCard(title: "ZIP 完整备份") {
                    VStack(spacing: 10) {
                        Button {
                            Task { await prepareExportZip() }
                        } label: {
                            HStack(spacing: 8) {
                                if isWorking {
                                    ProgressView().controlSize(.small).tint(.white)
                                } else {
                                    Image(systemName: "square.and.arrow.up")
                                }
                                Text("导出备份 ZIP")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.accentBlue)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isWorking)

                        Button {
                            isImportPresenterShown = true
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "square.and.arrow.down")
                                Text("从 ZIP 导入恢复")
                                    .font(.subheadline.weight(.medium))
                            }
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.noteSurface)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isWorking)
                    }
                    .padding(14)
                }

                // AutoBackup Status
                SettingsGroupCard(title: "自动备份（Documents/AutoBackup）") {
                    VStack(alignment: .leading, spacing: 12) {
                        let exists = FileManager.default.fileExists(atPath: core.latestAutoBackupURL.path)
                        HStack(spacing: 10) {
                            Image(systemName: exists ? "checkmark.shield.fill" : "clock.arrow.circlepath")
                                .foregroundStyle(exists ? QuietGlassColors.success : QuietGlassColors.inkSecondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(exists ? "自动备份已就绪" : "暂无自动备份文件")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                if let info = autoBackupInfo {
                                    Text("\(info.questionCount) 题 · \(info.folderCount) 文件夹 · \(formatBytes(info.sizeBytes))")
                                        .font(.caption)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                    Text("更新于 \(formatEpochMs(info.updatedAt))")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                } else {
                                    Text("每次数据变更后约 5 秒自动原子写入最新快照。")
                                        .font(.caption)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                }
                            }
                            Spacer()
                        }

                        if exists {
                            Button {
                                isRestoreConfirmShown = true
                            } label: {
                                Text("从最新自动备份恢复")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.accentBlue)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(QuietGlassColors.accentBlueSoft)
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(isWorking)
                        }
                    }
                    .padding(14)
                }

                // Orphan Blob GC
                SettingsGroupCard(title: "存储维护") {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("清理已删除题目遗留且超过宽限期的孤立图片文件（不影响当前引用与同步安全）。")
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)

                        Button {
                            Task { await runOrphanGC() }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "trash.slash")
                                Text("清理孤立缓存文件")
                                    .font(.subheadline.weight(.medium))
                            }
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.noteSurface)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isWorking)

                        if let report = lastGcReport {
                            Text("上次清理：删除 \(report.deletedCount) 个，释放 \(formatBytes(report.freedBytes))，保留引用 \(report.keptReferencedCount) / 宽限期 \(report.keptGraceCount)。")
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                    }
                    .padding(14)
                }

                if let statusBanner {
                    HStack(spacing: 8) {
                        Image(systemName: statusBanner.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .foregroundStyle(statusBanner.ok ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                        Text(statusBanner.message)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(statusBanner.ok ? QuietGlassColors.success.opacity(0.10) : QuietGlassColors.amberBannerBg)
                    )
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle("数据与离线备份")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            loadAutoBackupMeta()
        }
        .fileExporter(
            isPresented: $isExportPresenterShown,
            document: exportDocument,
            contentType: .zip,
            defaultFilename: defaultExportFilename()
        ) { result in
            switch result {
            case .success(let url):
                statusBanner = (true, "备份已导出至 \(url.lastPathComponent)。")
            case .failure(let error):
                statusBanner = (false, "导出失败：\(error.localizedDescription)")
            }
            exportDocument = nil
        }
        .fileImporter(
            isPresented: $isImportPresenterShown,
            allowedContentTypes: [.zip],
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                Task { await importZip(from: url) }
            case .failure(let error):
                statusBanner = (false, "选择备份文件失败：\(error.localizedDescription)")
            }
        }
        .alert("确认恢复自动备份？", isPresented: $isRestoreConfirmShown) {
            Button("取消", role: .cancel) {}
            Button("确认恢复") {
                Task { await restoreAutoBackup() }
            }
        } message: {
            Text("将使用 Documents/AutoBackup/latest-backup.zip 原子校验并合并恢复题目与图片。")
        }
    }

    private func loadAutoBackupMeta() {
        let metaURL = core.latestAutoBackupMetaURL
        guard let data = try? Data(contentsOf: metaURL),
              let decoded = try? JSONDecoder().decode(AutoBackupSnapshot.self, from: data) else {
            autoBackupInfo = nil
            return
        }
        autoBackupInfo = decoded
    }

    private func defaultExportFilename() -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return "mistake-book-backup-\(formatter.string(from: Date())).zip"
    }

    private func prepareExportZip() async {
        isWorking = true
        defer { isWorking = false }

        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("mb-export-\(UUID().uuidString).zip")
        defer {
            try? FileManager.default.removeItem(at: tempURL)
        }

        do {
            let report = try await core.exportBackupZip(to: tempURL)
            let data = try Data(contentsOf: tempURL)
            exportDocument = ZipBackupFileDocument(data: data)
            isExportPresenterShown = true
            statusBanner = (
                true,
                "已打包 \(report.activeQuestions) 道错题、\(report.blobCount) 个图片（\(formatBytes(report.sizeBytes))）。"
            )
        } catch {
            statusBanner = (false, "导出失败：\(error.localizedDescription)")
        }
    }

    private func importZip(from sourceURL: URL) async {
        isWorking = true
        defer { isWorking = false }

        let didAccess = sourceURL.startAccessingSecurityScopedResource()
        defer {
            if didAccess { sourceURL.stopAccessingSecurityScopedResource() }
        }

        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("mb-import-\(UUID().uuidString).zip")
        defer {
            try? FileManager.default.removeItem(at: tempURL)
        }

        do {
            try FileManager.default.copyItem(at: sourceURL, to: tempURL)
            let report = try await core.importBackupZip(from: tempURL, allowPartialMissingBlobs: false)
            loadAutoBackupMeta()
            statusBanner = (
                true,
                "导入完成：新增 \(report.addedQuestions) 题，更新 \(report.updatedQuestions) 题，导入图片 \(report.importedBlobs) 张。"
            )
        } catch {
            statusBanner = (false, "导入失败：\(error.localizedDescription)")
        }
    }

    private func restoreAutoBackup() async {
        isWorking = true
        defer { isWorking = false }
        do {
            let report = try await core.importBackupZip(
                from: core.latestAutoBackupURL,
                allowPartialMissingBlobs: false
            )
            loadAutoBackupMeta()
            statusBanner = (
                true,
                "自动备份恢复完成：新增 \(report.addedQuestions) 题，更新 \(report.updatedQuestions) 题。"
            )
        } catch {
            statusBanner = (false, "恢复失败：\(error.localizedDescription)")
        }
    }

    private func runOrphanGC() async {
        isWorking = true
        defer { isWorking = false }
        do {
            let report = try await core.gcOrphanBlobs()
            lastGcReport = report
            statusBanner = (
                true,
                "已清理 \(report.deletedCount) 个孤立文件，释放 \(formatBytes(report.freedBytes))。"
            )
        } catch {
            statusBanner = (false, "清理失败：\(error.localizedDescription)")
        }
    }

    private func formatBytes(_ bytes: UInt64) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    private func formatEpochMs(_ ms: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter.string(from: date)
    }
}

private struct ZipBackupFileDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.zip] }
    var data: Data

    init(data: Data) {
        self.data = data
    }

    init(configuration: ReadConfiguration) throws {
        self.data = configuration.file.regularFileContents ?? Data()
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}
