import SwiftUI
import UniformTypeIdentifiers

/// Clean Data & Offline Backup subpage aligned 1:1 with `DataBackupSubpage.tsx`.
struct DataBackupSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @State private var core = MistakeCoreService.shared

    @State private var exportDocument: ZipBackupFileDocument?
    @State private var isExportPresenterShown = false
    @State private var isImportPresenterShown = false
    @State private var isRestoreConfirmShown = false

    @State private var isWorking = false
    @State private var statusBanner: (ok: Bool, message: String)?

    private var actionDisabled: Bool {
        core.isSyncing || isWorking
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                // Section 1: 本机存储 (single-line key/value rows)
                SettingsGroupCard(title: l10n.t("data_backup.local_storage_header")) {
                    HStack {
                        Text(l10n.t("data_backup.local_questions"))
                            .font(.system(size: 16))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Spacer()
                        Text(localQuestionsValue)
                            .font(.system(size: 15))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .monospacedDigit()
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 50)

                    SettingsRowDivider(leadingInset: 14)

                    HStack {
                        Text(l10n.t("data_backup.image_cache"))
                            .font(.system(size: 16))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Spacer()
                        Text(
                            l10n.format(
                                "data_backup.image_cache_val",
                                SettingsByteFormatter.compact(core.storageStats.totalBlobBytes),
                                core.storageStats.blobCount
                            )
                        )
                        .font(.system(size: 15))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .monospacedDigit()
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 50)
                }

                // Section 2: 离线备份 (side-by-side Export / Import + clean button)
                SettingsGroupCard(title: l10n.t("data_backup.offline_header")) {
                    if core.isSyncing {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(QuietGlassColors.amberBannerText)
                            Text(l10n.t("data_backup.syncing_warning"))
                                .font(.footnote)
                                .foregroundStyle(QuietGlassColors.amberBannerText)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(QuietGlassColors.amberBannerBg)
                        )
                        .padding(.horizontal, 14)
                        .padding(.top, 12)
                    }

                    HStack(spacing: 10) {
                        Button {
                            Task { await prepareExportZip() }
                        } label: {
                            HStack(spacing: 6) {
                                if isWorking {
                                    ProgressView().controlSize(.small).tint(.white)
                                } else {
                                    Image(systemName: "arrow.down.circle")
                                        .font(.system(size: 15, weight: .semibold))
                                }
                                Text(isWorking ? l10n.t("data_backup.packing") : l10n.t("data_backup.export_short"))
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(Capsule().fill(QuietGlassColors.accentBlue))
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(actionDisabled)

                        Button {
                            isImportPresenterShown = true
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.up.circle")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(QuietGlassColors.accentText)
                                Text(l10n.t("data_backup.import_short"))
                                    .font(.system(size: 14.5, weight: .medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(Capsule().fill(QuietGlassColors.secondaryButtonFill))
                            .overlay(
                                Capsule().strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
                            )
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(actionDisabled)
                    }
                    .padding(14)

                    SettingsRowDivider(leadingInset: 0)

                    Button {
                        Task { await runOrphanGC() }
                    } label: {
                        HStack(spacing: 6) {
                            if isWorking {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "trash")
                                    .font(.system(size: 15, weight: .medium))
                            }
                            Text(isWorking ? l10n.t("data_backup.cleaning") : l10n.t("data_backup.clean_redundant"))
                                .font(.system(size: 15, weight: .medium))
                        }
                        .foregroundStyle(QuietGlassColors.accentText)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 48)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(actionDisabled)

                    if FileManager.default.fileExists(atPath: core.latestAutoBackupURL.path) {
                        SettingsRowDivider(leadingInset: 0)
                        Button {
                            isRestoreConfirmShown = true
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "clock.arrow.circlepath")
                                    .font(.system(size: 14, weight: .medium))
                                Text(l10n.t("data_backup.restore_auto"))
                                    .font(.system(size: 14.5, weight: .medium))
                            }
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 46)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(actionDisabled)
                    }
                }
                SettingsSectionFooter(text: l10n.t("data_backup.hint_ios"))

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
        .navigationTitle(l10n.t("settings.data_backup"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    core.refreshStorageStats()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel(l10n.t("common.retry"))
            }
        }
        .onAppear {
            core.refreshStorageStats()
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
            Button(l10n.t("common.cancel"), role: .cancel) {}
            Button(l10n.t("common.confirm")) {
                Task { await restoreAutoBackup() }
            }
        } message: {
            Text("将使用 Documents/AutoBackup/latest-backup.zip 原子校验并合并恢复题目与图片。")
        }
    }

    private var localQuestionsValue: String {
        let stats = core.storageStats
        var text = l10n.format("data_backup.local_questions_count", stats.activeQuestionCount)
        if stats.deletedQuestionCount > 0 {
            text += l10n.format("data_backup.deleted_suffix", stats.deletedQuestionCount)
        }
        return text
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
                "已打包 \(report.activeQuestions) 道错题、\(report.blobCount) 个图片（\(SettingsByteFormatter.compact(report.sizeBytes))）。"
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
            statusBanner = (
                true,
                "已清理 \(report.deletedCount) 个冗余图片，释放 \(SettingsByteFormatter.compact(report.freedBytes))。"
            )
        } catch {
            statusBanner = (false, "清理失败：\(error.localizedDescription)")
        }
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
