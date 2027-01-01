import SwiftUI

/// Cloud sync settings supporting None / WebDAV / Supabase with Keychain-only secrets,
/// full 4-locale strings, crisp disabled button states, and TopScrollEdgeOverlay.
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
        ScrollView {
            VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                // Provider Picker
                SettingsGroupCard(title: l10n.t("sync.provider_header")) {
                    VStack(alignment: .leading, spacing: 12) {
                        QuietGlassSegmentedControl(
                            options: [
                                QuietGlassSegmentOption(value: SyncProviderKind.none, title: l10n.t("sync.provider_off")),
                                QuietGlassSegmentOption(value: SyncProviderKind.webDav, title: "WebDAV"),
                                QuietGlassSegmentOption(value: SyncProviderKind.supabase, title: "Supabase")
                            ],
                            selection: $providerKind
                        )

                        HStack {
                            Text(l10n.t("sync.last_sync"))
                                .font(.footnote)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            Spacer()
                            Text(formattedLastSync(core.lastSyncAt))
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                        }
                    }
                    .padding(14)
                }

                if providerKind == .webDav {
                    webdavSection
                } else if providerKind == .supabase {
                    supabaseSection
                }

                // Actions
                SettingsGroupCard {
                    VStack(spacing: 10) {
                        Button {
                            saveSettings()
                        } label: {
                            Text(l10n.t("sync.save_btn"))
                                .font(.subheadline.weight(.semibold))
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 44, cornerShape: .rounded(12)))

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
                                            .font(.subheadline.weight(.medium))
                                    }
                                }
                                .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 42, cornerShape: .rounded(12)))
                                .disabled(isTesting || core.isSyncing)

                                Button {
                                    Task { await runSyncNow() }
                                } label: {
                                    HStack(spacing: 6) {
                                        if core.isSyncing {
                                            ProgressView().controlSize(.small)
                                        }
                                        Text(core.isSyncing ? l10n.t("sync.syncing_btn") : l10n.t("sync.sync_now_btn"))
                                            .font(.subheadline.weight(.medium))
                                    }
                                }
                                .buttonStyle(QuietGlassActionButtonStyle(.accentSoft, height: 42, cornerShape: .rounded(12)))
                                .disabled(isTesting || core.isSyncing)
                            }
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
        .topScrollEdgeOverlay(style: .subpage)
        .navigationTitle(l10n.t("settings.cloud_sync"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            loadFromStore()
        }
    }

    private var webdavSection: some View {
        SettingsGroupCard(title: l10n.t("sync.webdav_header")) {
            VStack(alignment: .leading, spacing: 12) {
                labeledField(title: l10n.t("sync.webdav_url"), placeholder: "https://dav.example.com/dav", text: $webdavURL, isURL: true)
                labeledField(title: l10n.t("sync.webdav_user"), placeholder: "username", text: $webdavUsername)
                labeledField(title: l10n.t("sync.webdav_dir"), placeholder: "/mistake-book", text: $webdavRemoteDir)

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(l10n.t("sync.webdav_pass_label"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Spacer()
                        if hasSavedWebdavPassword {
                            Text(l10n.t("sync.saved_badge"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.success)
                            Button(l10n.t("ai.key_clear"), role: .destructive) {
                                _ = KeychainVault.shared.delete(.webdavPassword)
                                hasSavedWebdavPassword = false
                            }
                            .font(.caption)
                        }
                    }
                    SecureField(hasSavedWebdavPassword ? l10n.t("sync.webdav_pass_keep") : l10n.t("sync.webdav_pass_placeholder"), text: $webdavPasswordInput)
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
            }
            .padding(14)
        }
    }

    private var supabaseSection: some View {
        SettingsGroupCard(title: l10n.t("sync.supabase_header")) {
            VStack(alignment: .leading, spacing: 12) {
                labeledField(title: l10n.t("sync.supabase_url"), placeholder: "https://xxx.supabase.co", text: $supabaseURL, isURL: true)
                labeledField(title: l10n.t("sync.supabase_bucket"), placeholder: "mistake-book", text: $supabaseBucket)

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(l10n.t("sync.supabase_key_label"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Spacer()
                        if hasSavedSupabaseKey {
                            Text(l10n.t("sync.saved_badge"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.success)
                            Button(l10n.t("ai.key_clear"), role: .destructive) {
                                _ = KeychainVault.shared.delete(.supabaseAnonKey)
                                hasSavedSupabaseKey = false
                            }
                            .font(.caption)
                        }
                    }
                    SecureField(hasSavedSupabaseKey ? l10n.t("sync.supabase_key_keep") : l10n.t("sync.supabase_key_placeholder"), text: $supabaseAnonKeyInput)
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
            }
            .padding(14)
        }
    }

    private func labeledField(title: String, placeholder: String, text: Binding<String>, isURL: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(QuietGlassColors.inkSecondary)
            TextField(placeholder, text: text)
                .font(.subheadline.monospaced())
                .keyboardType(isURL ? .URL : .default)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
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
