import SwiftUI

/// Native SwiftUI Cloud Sync settings subpage supporting None / WebDAV / Supabase
/// with Keychain-only secrets, segmented `Picker`, and bordered system buttons.
struct CloudSyncSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @State private var core = MistakeCoreService.shared

    @State private var providerKind: SyncProviderKind = .none
    @State private var webdavURL: String = ""
    @State private var webdavUsername: String = ""
    @State private var webdavRemoteDir: String = "/mistake-book"
    @State private var webdavPasswordInput: String = ""
    @State private var hasSavedWebdavPassword: Bool = false

    @State private var supabaseURL: String = ""
    @State private var supabaseBucket: String = "mistake-book"
    @State private var supabaseAnonKeyInput: String = ""
    @State private var hasSavedSupabaseKey: Bool = false

    @State private var isTesting = false
    @State private var statusBanner: (ok: Bool, message: String)?

    var body: some View {
        Form {
            Section(l10n.t("sync.provider_header")) {
                Picker(l10n.t("sync.provider_header"), selection: $providerKind) {
                    Text(l10n.t("sync.provider_off")).tag(SyncProviderKind.none)
                    Text("WebDAV").tag(SyncProviderKind.webDav)
                    Text("Supabase").tag(SyncProviderKind.supabase)
                }
                .pickerStyle(.segmented)

                LabeledContent(l10n.t("sync.last_sync")) {
                    Text(formattedLastSync(core.lastSyncAt))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
            }

            if providerKind == .webDav {
                Section(l10n.t("sync.webdav_header")) {
                    labeledField(title: l10n.t("sync.webdav_url"), placeholder: "https://dav.example.com/dav", text: $webdavURL, isURL: true)
                    labeledField(title: l10n.t("sync.webdav_user"), placeholder: "username", text: $webdavUsername)
                    labeledField(title: l10n.t("sync.webdav_dir"), placeholder: "/mistake-book", text: $webdavRemoteDir)

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(l10n.t("sync.webdav_pass_label"))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            if hasSavedWebdavPassword {
                                Text(l10n.t("sync.saved_badge"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Color(uiColor: .systemGreen))
                                Button(l10n.t("ai.key_clear"), role: .destructive) {
                                    _ = KeychainVault.shared.delete(.webdavPassword)
                                    hasSavedWebdavPassword = false
                                }
                                .font(.caption)
                            }
                        }
                        SecureField(
                            hasSavedWebdavPassword ? l10n.t("sync.webdav_pass_keep") : l10n.t("sync.webdav_pass_placeholder"),
                            text: $webdavPasswordInput
                        )
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    }
                }
            } else if providerKind == .supabase {
                Section(l10n.t("sync.supabase_header")) {
                    labeledField(title: l10n.t("sync.supabase_url"), placeholder: "https://xxx.supabase.co", text: $supabaseURL, isURL: true)
                    labeledField(title: l10n.t("sync.supabase_bucket"), placeholder: "mistake-book", text: $supabaseBucket)

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(l10n.t("sync.supabase_key_label"))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            if hasSavedSupabaseKey {
                                Text(l10n.t("sync.saved_badge"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Color(uiColor: .systemGreen))
                                Button(l10n.t("ai.key_clear"), role: .destructive) {
                                    _ = KeychainVault.shared.delete(.supabaseAnonKey)
                                    hasSavedSupabaseKey = false
                                }
                                .font(.caption)
                            }
                        }
                        SecureField(
                            hasSavedSupabaseKey ? l10n.t("sync.supabase_key_keep") : l10n.t("sync.supabase_key_placeholder"),
                            text: $supabaseAnonKeyInput
                        )
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    }
                }
            }

            Section {
                Button {
                    saveSettings()
                } label: {
                    Text(l10n.t("sync.save_btn"))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)

                if providerKind != .none {
                    HStack(spacing: 10) {
                        Button {
                            Task { await runConnectionTest() }
                        } label: {
                            HStack(spacing: 6) {
                                if isTesting {
                                    ProgressView().controlSize(.small)
                                }
                                Text(isTesting ? l10n.t("sync.testing_btn") : l10n.t("sync.test_btn"))
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.regular)
                        .disabled(isTesting || core.isSyncing)

                        Button {
                            Task { await runSyncNow() }
                        } label: {
                            HStack(spacing: 6) {
                                if core.isSyncing {
                                    ProgressView().controlSize(.small)
                                }
                                Text(core.isSyncing ? l10n.t("sync.syncing_btn") : l10n.t("sync.sync_now_btn"))
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.regular)
                        .disabled(isTesting || core.isSyncing)
                    }
                }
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
        .navigationTitle(l10n.t("settings.cloud_sync"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            loadFromStore()
        }
    }

    private func labeledField(title: String, placeholder: String, text: Binding<String>, isURL: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField(placeholder, text: text)
                .font(.subheadline.monospaced())
                .keyboardType(isURL ? .URL : .default)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
    }

    private func loadFromStore() {
        let current = core.getSyncSettings()
        providerKind = current.activeProvider
        if let wd = current.webdav {
            webdavURL = wd.url
            webdavUsername = wd.username
            webdavRemoteDir = wd.remoteDir
        }
        if let sb = current.supabase {
            supabaseURL = sb.url
            supabaseBucket = sb.bucket
        }
        hasSavedWebdavPassword = KeychainVault.shared.has(.webdavPassword)
        hasSavedSupabaseKey = KeychainVault.shared.has(.supabaseAnonKey)
    }

    private func buildSanitizedSettings(includeDraftSecret: Bool) -> SyncSettings {
        let wd = WebDavSyncSettings(
            url: webdavURL.trimmingCharacters(in: .whitespacesAndNewlines),
            username: webdavUsername.trimmingCharacters(in: .whitespacesAndNewlines),
            password: includeDraftSecret ? webdavPasswordInput : "",
            remoteDir: webdavRemoteDir.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        let sb = SupabaseSyncSettings(
            url: supabaseURL.trimmingCharacters(in: .whitespacesAndNewlines),
            anonKey: includeDraftSecret ? supabaseAnonKeyInput : "",
            bucket: supabaseBucket.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        return SyncSettings(
            activeProvider: providerKind,
            webdav: wd,
            supabase: sb,
            lastSyncAt: core.lastSyncAt
        )
    }

    private func persistSecretsIfTyped() {
        let wdPass = webdavPasswordInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !wdPass.isEmpty {
            _ = KeychainVault.shared.set(wdPass, for: .webdavPassword)
            webdavPasswordInput = ""
            hasSavedWebdavPassword = true
        }
        let sbKey = supabaseAnonKeyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sbKey.isEmpty {
            _ = KeychainVault.shared.set(sbKey, for: .supabaseAnonKey)
            supabaseAnonKeyInput = ""
            hasSavedSupabaseKey = true
        }
    }

    private func saveSettings() {
        persistSecretsIfTyped()
        do {
            try core.saveSyncSettings(buildSanitizedSettings(includeDraftSecret: false))
            statusBanner = (true, l10n.t("sync.notice_saved"))
        } catch {
            statusBanner = (false, error.localizedDescription)
        }
    }

    private func runConnectionTest() async {
        isTesting = true
        defer { isTesting = false }
        do {
            let result = try await core.testSyncConnection(settings: buildSanitizedSettings(includeDraftSecret: true))
            statusBanner = (result.ok, result.message)
        } catch {
            statusBanner = (false, error.localizedDescription)
        }
    }

    private func runSyncNow() async {
        saveSettings()
        do {
            let report = try await core.syncNow()
            statusBanner = (
                true,
                l10n.format(
                    "sync.notice_done",
                    Int(report.addedFromRemote),
                    Int(report.updatedFromRemote),
                    Int(report.pushedToRemote)
                )
            )
        } catch {
            statusBanner = (false, error.localizedDescription)
        }
    }

    private func formattedLastSync(_ epochMs: Int64?) -> String {
        guard let epochMs, epochMs > 0 else { return l10n.t("sync.never_synced") }
        let date = Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000.0)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter.string(from: date)
    }
}
