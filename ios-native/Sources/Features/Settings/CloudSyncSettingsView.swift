import SwiftUI

/// Cloud sync settings supporting None / WebDAV / Supabase with Keychain-only secrets.
struct CloudSyncSettingsView: View {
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
            VStack(alignment: .leading, spacing: 18) {
                // Provider Picker
                SettingsGroupCard(title: "同步方式") {
                    VStack(alignment: .leading, spacing: 12) {
                        Picker("同步服务", selection: $providerKind) {
                            Text("关闭").tag(SyncProviderKind.none)
                            Text("WebDAV").tag(SyncProviderKind.webDav)
                            Text("Supabase").tag(SyncProviderKind.supabase)
                        }
                        .pickerStyle(.segmented)

                        HStack {
                            Text("上次同步")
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
                            Text("保存同步配置")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                                .background(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(QuietGlassColors.accentBlue)
                                )
                        }
                        .buttonStyle(.plain)

                        if providerKind != .none {
                            HStack(spacing: 10) {
                                Button {
                                    Task { await runConnectionTest() }
                                } label: {
                                    HStack(spacing: 6) {
                                        if isTesting {
                                            ProgressView().controlSize(.small)
                                        }
                                        Text(isTesting ? "测试中…" : "测试连接")
                                            .font(.subheadline.weight(.medium))
                                    }
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 11)
                                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                                }
                                .buttonStyle(.plain)
                                .disabled(isTesting || core.isSyncing)

                                Button {
                                    Task { await runSyncNow() }
                                } label: {
                                    HStack(spacing: 6) {
                                        if core.isSyncing {
                                            ProgressView().controlSize(.small)
                                        }
                                        Text(core.isSyncing ? "同步中…" : "立即同步")
                                            .font(.subheadline.weight(.medium))
                                    }
                                    .foregroundStyle(QuietGlassColors.accentBlue)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 11)
                                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.accentBlueSoft))
                                }
                                .buttonStyle(.plain)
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
        .navigationTitle("云端同步")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            loadFromStore()
        }
    }

    private var webdavSection: some View {
        SettingsGroupCard(title: "WebDAV 配置") {
            VStack(alignment: .leading, spacing: 12) {
                labeledField(title: "服务器地址", placeholder: "https://dav.example.com/dav", text: $webdavURL, isURL: true)
                labeledField(title: "用户名", placeholder: "username", text: $webdavUsername)
                labeledField(title: "远程目录", placeholder: "/mistake-book", text: $webdavRemoteDir)

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("密码（系统钥匙串）")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Spacer()
                        if hasSavedWebdavPassword {
                            Text("已保存")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.success)
                            Button("清除", role: .destructive) {
                                _ = KeychainVault.shared.delete(.webdavPassword)
                                hasSavedWebdavPassword = false
                            }
                            .font(.caption)
                        }
                    }
                    SecureField(hasSavedWebdavPassword ? "留空保持原密码" : "输入 WebDAV 密码", text: $webdavPasswordInput)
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
        SettingsGroupCard(title: "Supabase 配置") {
            VStack(alignment: .leading, spacing: 12) {
                labeledField(title: "项目 URL", placeholder: "https://xxx.supabase.co", text: $supabaseURL, isURL: true)
                labeledField(title: "存储桶 (Bucket)", placeholder: "mistake-book", text: $supabaseBucket)

                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Anon Key（系统钥匙串）")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Spacer()
                        if hasSavedSupabaseKey {
                            Text("已保存")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.success)
                            Button("清除", role: .destructive) {
                                _ = KeychainVault.shared.delete(.supabaseAnonKey)
                                hasSavedSupabaseKey = false
                            }
                            .font(.caption)
                        }
                    }
                    SecureField(hasSavedSupabaseKey ? "留空保持原密钥" : "输入 Supabase Anon Key", text: $supabaseAnonKeyInput)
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
            statusBanner = (true, "同步配置已保存（凭据已存入系统钥匙串）。")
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
                "同步完成：拉取 +\(report.addedFromRemote)/~\(report.updatedFromRemote)，推送 \(report.pushedToRemote)。"
            )
        } catch {
            statusBanner = (false, error.localizedDescription)
        }
    }

    private func formattedLastSync(_ epochMs: Int64?) -> String {
        guard let epochMs, epochMs > 0 else { return "从未同步" }
        let date = Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000.0)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return formatter.string(from: date)
    }
}
