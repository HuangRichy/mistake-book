import SwiftUI
import UniformTypeIdentifiers

/// Native SwiftUI Data & Offline Backup settings subpage using `Form`, `LabeledContent`,
/// and native bordered system buttons.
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
        Form {
            Section(l10n.t("data_backup.local_storage_header")) {
                LabeledContent(l10n.t("data_backup.local_questions")) {
                    Text(localQuestionsValue)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }

                LabeledContent(l10n.t("data_backup.image_cache")) {
                    Text(
                        l10n.format(
                            "data_backup.image_cache_val",
                            SettingsByteFormatter.compact(core.storageStats.totalBlobBytes),
                            core.storageStats.blobCount
                        )
                    )
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                }
            }

            Section {
                if core.isSyncing {
                    Label {
                        Text(l10n.t("data_backup.syncing_warning"))
                            .font(.footnote)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(Color(uiColor: .systemOrange))
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        Task { await prepareExportZip() }
                    } label: {
                        HStack(spacing: 6) {
                            if isWorking {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.down.circle")
                            }
                            Text(isWorking ? l10n.t("data_backup.packing") : l10n.t("data_backup.export_short"))
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(actionDisabled)

                    Button {
                        isImportPresenterShown = true
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.up.circle")
                            Text(l10n.t("data_backup.import_short"))
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                    .disabled(actionDisabled)
                }
                .padding(.vertical, 4)

                Button {
                    Task { await runOrphanGC() }
                } label: {
                    Label(
                        isWorking ? l10n.t("data_backup.cleaning") : l10n.t("data_backup.clean_redundant"),
                        systemImage: "trash"
                    )
                }
                .disabled(actionDisabled)

                if FileManager.default.fileExists(atPath: core.latestAutoBackupURL.path) {
                    Button {
                        isRestoreConfirmShown = true
                    } label: {
                        Label(l10n.t("data_backup.restore_auto"), systemImage: "clock.arrow.circlepath")
                    }
                    .disabled(actionDisabled)
                }
            } header: {
                Text(l10n.t("data_backup.offline_header"))
            } footer: {
                Text(l10n.t("data_backup.hint_ios"))
            }

            if let statusBanner {
                Section {
                    Label {
                        Text(statusBanner.message)
                            .font(.footnote)
                            .foregroundStyle(.primary)
                    } icon: {
                        Image(systemName: statusBanner.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .foregroundStyle(statusBanner.ok ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
                    }
                }
            }
        }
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
                statusBanner = (true, l10n.format("data_backup.export_done_path", url.lastPathComponent))
            case .failure(let error):
                statusBanner = (false, l10n.format("data_backup.export_failed", error.localizedDescription))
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
                statusBanner = (false, l10n.format("data_backup.pick_failed", error.localizedDescription))
            }
        }
        .alert(l10n.t("data_backup.restore_confirm_title"), isPresented: $isRestoreConfirmShown) {
            Button(l10n.t("common.cancel"), role: .cancel) {}
            Button(l10n.t("common.confirm")) {
                Task { await restoreAutoBackup() }
            }
        } message: {
            Text(l10n.t("data_backup.restore_confirm_msg"))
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
                l10n.format(
                    "data_backup.pack_done",
                    Int(report.activeQuestions),
                    Int(report.blobCount),
                    SettingsByteFormatter.compact(report.sizeBytes)
                )
            )
        } catch {
            statusBanner = (false, l10n.format("data_backup.export_failed", error.localizedDescription))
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
                l10n.format(
                    "data_backup.import_done",
                    Int(report.addedQuestions),
                    Int(report.updatedQuestions),
                    Int(report.importedBlobs)
                )
            )
        } catch {
            statusBanner = (false, l10n.format("data_backup.import_failed", error.localizedDescription))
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
                l10n.format(
                    "data_backup.restore_done",
                    Int(report.addedQuestions),
                    Int(report.updatedQuestions)
                )
            )
        } catch {
            statusBanner = (false, l10n.format("data_backup.restore_failed", error.localizedDescription))
        }
    }

    private func runOrphanGC() async {
        isWorking = true
        defer { isWorking = false }
        do {
            let report = try await core.gcOrphanBlobs()
            statusBanner = (
                true,
                l10n.format(
                    "data_backup.gc_done",
                    Int(report.deletedCount),
                    SettingsByteFormatter.compact(report.freedBytes)
                )
            )
        } catch {
            statusBanner = (false, l10n.format("data_backup.gc_failed", error.localizedDescription))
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
