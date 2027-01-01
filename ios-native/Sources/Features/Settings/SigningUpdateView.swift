import SwiftUI
import UniformTypeIdentifiers

/// Self-signing & Update subpage aligned 1:1 with `SigningUpdateSubpage.tsx`.
/// Technical fields (Anisette v3 URL, pairing file, `10.7.0.1` loopback IP, loopback probe)
/// are tucked inside a collapsed-by-default `高级` `DisclosureGroup`.
struct SigningUpdateView: View {
    @Environment(AppLocalization.self) private var l10n
    @State private var signer = IosSignerService.shared

    @State private var appleIdDraft: String = ""
    @State private var passwordDraft: String = ""
    @State private var isAdvancedExpanded = false
    @State private var isPairingImporterShown = false
    @State private var isLocalIpaImporterShown = false
    @State private var localInspection: LocalIpaInspection?
    @State private var selectedLocalIpaURL: URL?
    @State private var isInstallConfirmShown = false

    private var pairingContentTypes: [UTType] {
        var types: [UTType] = [.propertyList, .data]
        if let custom = UTType(filenameExtension: "mobiledevicepairing") {
            types.insert(custom, at: 0)
        }
        return types
    }

    private var ipaContentTypes: [UTType] {
        var types: [UTType] = [.data]
        if let ipa = UTType(filenameExtension: "ipa") {
            types.insert(ipa, at: 0)
        }
        return types
    }

    private var preparedMatchesUpdate: Bool {
        guard let prepared = signer.preparedPackage, let rel = signer.latestRelease else { return false }
        let p = prepared.version.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
        let r = rel.tagName.trimmingCharacters(in: CharacterSet(charactersIn: "vV "))
        return p.caseInsensitiveCompare(r) == .orderedSame
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if !signer.isSignerLinked {
                    bannerView(ok: false, text: "当前构建未链接 MistakeBookSigner.xcframework，签名与回环安装功能将在链接后启用。")
                }

                if let error = signer.lastError {
                    bannerView(ok: false, text: error)
                } else if let status = signer.statusMessage {
                    bannerView(ok: true, text: status)
                }

                // 组 1：版本与签名状态
                statusSection

                // 组 2：更新与续签
                actionsSection

                // 组 3：账号与高级（高级参数默认折叠）
                accountAndAdvancedSection

                // 实时进度条
                if let progress = signer.progress, signer.isBusy || progress.percent > 0 {
                    SettingsGroupCard {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(progress.message)
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Spacer()
                                Text("\(progress.percent)%")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(QuietGlassColors.accentText)
                            }
                            ProgressView(value: Double(progress.percent), total: 100.0)
                                .tint(QuietGlassColors.accentBlue)
                        }
                        .padding(14)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle(l10n.t("settings.signing_update"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await refreshAll() }
                } label: {
                    if signer.isCheckingUpdate {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(signer.isCheckingUpdate)
            }
        }
        .task {
            await refreshAll()
            if appleIdDraft.isEmpty, let hint = signer.savedAppleIDHint {
                appleIdDraft = hint
            }
        }
        .fileImporter(
            isPresented: $isPairingImporterShown,
            allowedContentTypes: pairingContentTypes,
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                do {
                    try signer.importPairingFile(from: url)
                } catch {
                    signer.lastError = error.localizedDescription
                }
            case .failure(let error):
                signer.lastError = error.localizedDescription
            }
        }
        .fileImporter(
            isPresented: $isLocalIpaImporterShown,
            allowedContentTypes: ipaContentTypes,
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                Task { await handlePickedLocalIpa(url) }
            case .failure(let error):
                signer.lastError = error.localizedDescription
            }
        }
        .sheet(item: Binding(
            get: { signer.activeTwoFactor },
            set: { newValue in
                if newValue == nil, let current = signer.activeTwoFactor {
                    Task { try? await signer.submitTwoFactor(nonce: current.nonce, action: "cancel") }
                }
            }
        )) { challenge in
            TwoFactorChallengeSheet(challenge: challenge, signer: signer)
                .presentationDetents([.medium, .large])
                .interactiveDismissDisabled(signer.isSubmittingTwoFactor)
        }
        .alert("确认覆盖安装暂存签名包？", isPresented: $isInstallConfirmShown) {
            Button(l10n.t("common.cancel"), role: .cancel) {}
            Button("立即安装") {
                Task {
                    do {
                        _ = try await signer.installPreparedIPA()
                    } catch {
                        signer.lastError = error.localizedDescription
                    }
                }
            }
        } message: {
            Text("安装过程中应用将短暂关闭并自动更新，数据保存在沙盒内不会丢失。请确认本地回环通道（\(signer.loopbackIP)）已连接。")
        }
    }

    // MARK: - Section 1: 版本与签名状态

    private var statusSection: some View {
        SettingsGroupCard(title: l10n.t("signing.section_status")) {
            // 当前版本
            HStack {
                Text(l10n.t("signing.row_version"))
                    .font(.system(size: 16))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("v\(IosSignerService.currentAppVersion)")
                        .font(.system(size: 15).monospaced())
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    if let team = signer.accountStatus?.teamName, !team.isEmpty {
                        Text(team)
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 50)

            SettingsRowDivider(leadingInset: 14)

            // 最新版本
            HStack {
                HStack(spacing: 6) {
                    Text(l10n.t("signing.row_latest"))
                        .font(.system(size: 16))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    if signer.hasOfficialUpdate {
                        Text(l10n.t("signing.tag_new"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.accentText)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                    }
                }
                Spacer()
                if signer.isCheckingUpdate {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(l10n.t("signing.checking"))
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                } else if let rel = signer.latestRelease {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(rel.tagName)
                            .font(.system(size: 15).monospaced())
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text(l10n.t("signing.sha_ready"))
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                } else {
                    Button(l10n.t("signing.check_now")) {
                        Task {
                            do {
                                _ = try await signer.checkForOfficialUpdate()
                            } catch {
                                signer.lastError = error.localizedDescription
                            }
                        }
                    }
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(QuietGlassColors.accentText)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 50)

            SettingsRowDivider(leadingInset: 14)

            // 安装签名有效期至
            HStack {
                Text(l10n.t("signing.row_expiry"))
                    .font(.system(size: 16))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                Spacer()
                if let exp = signer.certExpiresAtUnix, exp > 0, let days = signer.certDaysRemaining {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(signer.formattedExpiry(exp))
                            .font(.system(size: 14).monospaced())
                            .foregroundStyle(signer.needsAutoRenew ? QuietGlassColors.danger : QuietGlassColors.inkPrimary)
                        Text(l10n.format("settings.signing_remaining_days", days))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(signer.needsAutoRenew ? QuietGlassColors.danger : QuietGlassColors.inkSecondary)
                    }
                } else {
                    Text(l10n.t("signing.not_provisioned"))
                        .font(.system(size: 15))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 50)
        }
    }

    // MARK: - Section 2: 更新与续签

    private var actionsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingsGroupCard(title: l10n.t("signing.section_actions")) {
                VStack(spacing: 10) {
                    // 主按钮：下载并准备更新 / 当前已是最新版本
                    Button {
                        Task { await handlePrimaryUpdateButton() }
                    } label: {
                        HStack(spacing: 6) {
                            if signer.isDownloadingUpdate || signer.isPreparingPackage {
                                ProgressView().controlSize(.small).tint(.white)
                            } else {
                                Image(systemName: "arrow.down.circle")
                                    .font(.system(size: 15, weight: .semibold))
                            }
                            Text(primaryUpdateButtonLabel)
                                .font(.system(size: 15, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(
                            Capsule().fill(
                                signer.hasOfficialUpdate
                                    ? QuietGlassColors.accentBlue
                                    : QuietGlassColors.accentBlue.opacity(0.40)
                            )
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!signer.hasOfficialUpdate || signer.isBusy || signer.isCheckingUpdate)

                    // 已有就绪包时展示绿色就绪卡；否则展示「立即准备续期」次按钮
                    if let prepared = signer.preparedPackage {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(QuietGlassColors.success)
                                        Text(l10n.format("signing.prepared_ready", prepared.version))
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(QuietGlassColors.success)
                                    }
                                    if let exp = prepared.expiresAt {
                                        Text("新有效期至 \(signer.formattedExpiry(exp))")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(QuietGlassColors.inkSecondary)
                                    }
                                }
                                Spacer()
                                Button {
                                    Task { await signer.clearPreparedPackage() }
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.system(size: 14))
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                        .frame(width: 32, height: 32)
                                }
                                .buttonStyle(.plain)
                                .disabled(signer.isBusy)
                            }

                            HStack(spacing: 8) {
                                Button {
                                    isInstallConfirmShown = true
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "checkmark.shield")
                                        Text(l10n.t("signing.install_prepared_renew"))
                                            .lineLimit(1)
                                    }
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 40)
                                    .background(Capsule().fill(QuietGlassColors.success))
                                }
                                .buttonStyle(.plain)
                                .disabled(signer.isBusy || !signer.hasPairingFile)

                                Button {
                                    Task {
                                        do {
                                            _ = try await signer.prepareSelfRenewal()
                                        } catch {
                                            signer.lastError = error.localizedDescription
                                        }
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "arrow.clockwise")
                                        Text(l10n.t("signing.reprepare"))
                                            .lineLimit(1)
                                    }
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 40)
                                    .background(Capsule().fill(QuietGlassColors.secondaryButtonFill))
                                }
                                .buttonStyle(.plain)
                                .disabled(signer.isBusy || !signer.hasPairingFile)
                            }
                        }
                        .padding(12)
                        .background(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .fill(QuietGlassColors.success.opacity(0.10))
                        )
                    } else {
                        Button {
                            Task {
                                do {
                                    _ = try await signer.prepareSelfRenewal()
                                } catch {
                                    signer.lastError = error.localizedDescription
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(QuietGlassColors.accentText)
                                Text(l10n.t("signing.prepare_renew_now"))
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(QuietGlassColors.accentText)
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
                        .disabled(signer.isBusy)
                    }
                }
                .padding(14)

                SettingsRowDivider(leadingInset: 56)

                // 从文件选择 IPA 更新 / 安装
                Button {
                    isLocalIpaImporterShown = true
                } label: {
                    HStack(spacing: 12) {
                        SettingsTintedIcon(systemName: "folder", tint: QuietGlassColors.accentBlue)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(l10n.t("signing.pick_local_title"))
                                .font(.system(size: 15.5, weight: .medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .lineLimit(1)
                            Text(l10n.t("signing.pick_local_desc"))
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(QuietGlassColors.inkSecondary.opacity(0.55))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(minHeight: 54)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(signer.isBusy)

                // 选定本地 IPA 后展开预览
                if let insp = localInspection, let localURL = selectedLocalIpaURL {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("\(insp.appName) \(insp.version) (\(insp.buildNumber))")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text("\(insp.bundleId) · \(insp.isSelfUpdate ? "本应用更新" : "其他应用")")
                            .font(.caption.monospaced())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Text("体积：\(SettingsByteFormatter.compact(insp.fileSizeBytes)) · 扩展数：\(insp.extensions.count)")
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)

                        HStack(spacing: 8) {
                            Button(l10n.t("common.cancel")) {
                                localInspection = nil
                                selectedLocalIpaURL = nil
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(Capsule().fill(QuietGlassColors.secondaryButtonFill))

                            Button {
                                Task {
                                    do {
                                        _ = try await signer.signAndInstallLocalIPA(
                                            at: localURL,
                                            removeExtensions: signer.removeExtensionsForLocal
                                        )
                                    } catch {
                                        signer.lastError = error.localizedDescription
                                    }
                                }
                            } label: {
                                Text(insp.isSelfUpdate ? "重签并暂存" : "签名并安装")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 40)
                                    .background(Capsule().fill(QuietGlassColors.accentBlue))
                            }
                            .buttonStyle(.plain)
                            .disabled(signer.isBusy || !signer.hasPairingFile)
                        }
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.noteSurface)
                    )
                    .padding(.horizontal, 14)
                    .padding(.bottom, 14)
                }
            }
            SettingsSectionFooter(text: l10n.t("signing.actions_footer"))
                .padding(.top, 10)
        }
    }

    // MARK: - Section 3: 账号与高级（Anisette / 配对 / 回环探测全部收进 DisclosureGroup）

    private var accountAndAdvancedSection: some View {
        SettingsGroupCard(title: l10n.t("signing.section_account")) {
            // Apple 账号登录卡
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    HStack(spacing: 6) {
                        Image(systemName: "key")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(QuietGlassColors.accentText)
                        Text(l10n.t("signing.apple_account"))
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                    }
                    Spacer()
                    if let status = signer.accountStatus, status.signedIn {
                        Button(l10n.t("signing.sign_out"), role: .destructive) {
                            Task { await signer.signOut() }
                        }
                        .font(.subheadline.weight(.medium))
                        .disabled(signer.isBusy)
                    }
                }

                if let status = signer.accountStatus, status.signedIn {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(QuietGlassColors.success)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(status.appleId ?? "已登录")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text(status.teamName ?? (status.paidTeam ? "开发者团队" : "凭据仅安全保存在系统钥匙串中"))
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(QuietGlassColors.success.opacity(0.10))
                    )
                } else {
                    TextField("Apple ID 邮箱", text: $appleIdDraft)
                        .font(.subheadline)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                    SecureField("Apple ID 密码（用后立即内存清零）", text: $passwordDraft)
                        .font(.subheadline)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                    Button {
                        Task {
                            var localPassword = passwordDraft
                            passwordDraft = ""
                            do {
                                try await signer.signIn(appleId: appleIdDraft, password: &localPassword)
                            } catch {
                                signer.lastError = error.localizedDescription
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if signer.isSigningIn {
                                ProgressView().controlSize(.small).tint(.white)
                            }
                            Text(signer.isSigningIn ? "登录中…" : "登录 Apple 账号")
                                .font(.system(size: 15, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(Capsule().fill(QuietGlassColors.accentBlue))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(signer.isBusy || appleIdDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || passwordDraft.isEmpty)

                    Text("仅通过本机 GSA SRP-6a 加密协议直连 Apple，密码用后立即清零，不会上传至任何第三方服务器。")
                        .font(.caption)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }
            .padding(14)

            SettingsRowDivider(leadingInset: 14)

            // 高级参数披露区（默认折叠）
            DisclosureGroup(isExpanded: $isAdvancedExpanded) {
                VStack(alignment: .leading, spacing: 14) {
                    Toggle("到期前 3 天提醒自动续签", isOn: $signer.autoRenewBefore3Days)
                        .font(.subheadline)
                        .tint(QuietGlassColors.accentBlue)

                    Toggle("第三方应用签名时移除 PlugIns 扩展", isOn: $signer.removeExtensionsForLocal)
                        .font(.subheadline)
                        .tint(QuietGlassColors.accentBlue)

                    SettingsRowDivider(leadingInset: 0)

                    // 配对文件
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("配对文件")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Spacer()
                            Text(signer.hasPairingFile ? "已就绪" : "未导入")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(signer.hasPairingFile ? QuietGlassColors.success : QuietGlassColors.danger)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule().fill(
                                        signer.hasPairingFile
                                            ? QuietGlassColors.success.opacity(0.12)
                                            : QuietGlassColors.dangerSoft
                                    )
                                )
                        }

                        HStack(spacing: 8) {
                            Button {
                                isPairingImporterShown = true
                            } label: {
                                Text("导入配对文件")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .frame(maxWidth: .infinity)
                                    .frame(minHeight: 40)
                                    .background(Capsule().fill(QuietGlassColors.secondaryButtonFill))
                            }
                            .buttonStyle(.plain)

                            if signer.hasPairingFile {
                                Button("移除", role: .destructive) {
                                    signer.removePairingFile()
                                }
                                .font(.footnote.weight(.medium))
                                .padding(.horizontal, 14)
                                .frame(minHeight: 40)
                                .background(Capsule().fill(QuietGlassColors.dangerSoft))
                            }
                        }
                    }

                    SettingsRowDivider(leadingInset: 0)

                    // 10.7.0.1 本地回环与探测
                    VStack(alignment: .leading, spacing: 8) {
                        Text("\(signer.loopbackIP) 本地回环")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)

                        HStack(spacing: 8) {
                            TextField("10.7.0.1", text: $signer.loopbackIP)
                                .font(.subheadline.monospaced())
                                .keyboardType(.numbersAndPunctuation)
                                .autocorrectionDisabled()
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(QuietGlassColors.noteSurface))

                            Button {
                                Task {
                                    do {
                                        _ = try await signer.checkLoopbackAndPairing()
                                    } catch {
                                        signer.lastError = error.localizedDescription
                                    }
                                }
                            } label: {
                                HStack(spacing: 5) {
                                    if signer.isCheckingPairing {
                                        ProgressView().controlSize(.small)
                                    }
                                    Text(signer.isCheckingPairing ? "探测中…" : "探测回环")
                                        .font(.footnote.weight(.semibold))
                                }
                                .foregroundStyle(QuietGlassColors.accentText)
                                .padding(.horizontal, 14)
                                .frame(minHeight: 38)
                                .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                            }
                            .buttonStyle(.plain)
                            .disabled(signer.isCheckingPairing || !signer.hasPairingFile)
                        }

                        if let probe = signer.loopbackResult {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(probe.message)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(probe.installationProxyReachable ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                                Text("lockdownd: \(probe.lockdownSessionOk ? "OK" : "—") · misagent: \(probe.misagentReachable ? "OK" : "—") · installProxy: \(probe.installationProxyReachable ? "OK" : "—")")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                            }
                        }
                    }

                    SettingsRowDivider(leadingInset: 0)

                    // Anisette v3 地址
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Anisette v3 地址")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        TextField("留空使用内置多节点", text: $signer.anisetteURL)
                            .font(.caption.monospaced())
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(QuietGlassColors.noteSurface))
                    }
                }
                .padding(.top, 12)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(l10n.t("signing.advanced_title"))
                        .font(.system(size: 16, weight: .regular))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    Text(l10n.format("signing.advanced_summary", signer.loopbackIP))
                        .font(.caption)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .lineLimit(1)
                }
            }
            .tint(QuietGlassColors.inkSecondary)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
        }
    }

    private var primaryUpdateButtonLabel: String {
        guard signer.hasOfficialUpdate, let rel = signer.latestRelease else {
            return l10n.t("signing.already_latest")
        }
        if preparedMatchesUpdate {
            return l10n.format("signing.install_prepared_update", rel.tagName)
        }
        return l10n.format("signing.download_prepare", rel.tagName)
    }

    private func refreshAll() async {
        await signer.refreshAccountStatus()
        await signer.refreshPreparedInfo()
        do {
            _ = try await signer.checkForOfficialUpdate()
        } catch {
            // Keep UI quiet if offline; user can tap "立即检查" explicitly.
        }
    }

    private func handlePrimaryUpdateButton() async {
        guard signer.hasOfficialUpdate, let rel = signer.latestRelease else { return }
        if preparedMatchesUpdate {
            isInstallConfirmShown = true
            return
        }
        do {
            _ = try await signer.downloadVerifyAndPrepareUpdate(rel)
        } catch {
            signer.lastError = error.localizedDescription
        }
    }

    private func handlePickedLocalIpa(_ sourceURL: URL) async {
        let didAccess = sourceURL.startAccessingSecurityScopedResource()
        defer {
            if didAccess { sourceURL.stopAccessingSecurityScopedResource() }
        }
        let destURL = IosSignerService.cacheDirectoryURL.appendingPathComponent("local-\(sourceURL.lastPathComponent)")
        do {
            try? FileManager.default.removeItem(at: destURL)
            try FileManager.default.copyItem(at: sourceURL, to: destURL)
            selectedLocalIpaURL = destURL
            localInspection = try await signer.inspectLocalIPA(at: destURL)
        } catch {
            signer.lastError = error.localizedDescription
        }
    }

    private func bannerView(ok: Bool, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(ok ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
            Text(text)
                .font(.footnote)
                .foregroundStyle(QuietGlassColors.inkPrimary)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(ok ? QuietGlassColors.success.opacity(0.10) : QuietGlassColors.amberBannerBg)
        )
    }
}

// MARK: - 2FA Challenge Sheet (All interactive touch targets >= 44pt)

private struct TwoFactorChallengeSheet: View {
    let challenge: TwoFactorChallenge
    @Bindable var signer: IosSignerService

    @State private var code: String = ""
    @State private var selectedNumberId: UInt32 = 0

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(challenge.hint.isEmpty ? "请输入 Apple 双重认证 6 位验证码。" : challenge.hint)
                        .font(.subheadline)
                        .foregroundStyle(QuietGlassColors.inkSecondary)

                    if let lastError = challenge.lastError, !lastError.isEmpty {
                        Text(lastError)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.danger)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(QuietGlassColors.dangerSoft))
                    }

                    TextField("6 位验证码", text: $code)
                        .font(.title2.monospacedDigit().weight(.semibold))
                        .multilineTextAlignment(.center)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .frame(minHeight: 50)
                        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(QuietGlassColors.noteSurface))

                    if !challenge.numbers.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("受信任号码")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            ForEach(challenge.numbers) { num in
                                Button {
                                    selectedNumberId = num.id
                                } label: {
                                    HStack {
                                        Text(num.numberWithDialCode)
                                            .font(.subheadline.monospaced())
                                            .foregroundStyle(QuietGlassColors.inkPrimary)
                                        Spacer()
                                        if selectedNumberId == num.id {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(QuietGlassColors.accentBlue)
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(selectedNumberId == num.id ? QuietGlassColors.accentBlueSoft : QuietGlassColors.noteSurface)
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(signer.isSubmittingTwoFactor)
                            }
                        }
                    }

                    Button {
                        Task {
                            try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "submit", code: code)
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if signer.isSubmittingTwoFactor {
                                ProgressView().controlSize(.small).tint(.white)
                            }
                            Text("提交验证码")
                                .font(.body.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(
                            Capsule().fill(
                                code.trimmingCharacters(in: .whitespacesAndNewlines).count < 6
                                    ? QuietGlassColors.accentBlue.opacity(0.45)
                                    : QuietGlassColors.accentBlue
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(signer.isSubmittingTwoFactor || code.trimmingCharacters(in: .whitespacesAndNewlines).count < 6)

                    HStack(spacing: 10) {
                        Button {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "resend") }
                        } label: {
                            Text("重发验证码")
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(Capsule().fill(QuietGlassColors.noteSurface))
                        }
                        .buttonStyle(.plain)
                        .disabled(signer.isSubmittingTwoFactor)

                        Button {
                            let targetId = selectedNumberId != 0 ? selectedNumberId : (challenge.numbers.first?.id ?? 1)
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "sms", numberId: targetId) }
                        } label: {
                            Text("短信验证")
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(Capsule().fill(QuietGlassColors.noteSurface))
                        }
                        .buttonStyle(.plain)
                        .disabled(signer.isSubmittingTwoFactor)

                        Button(role: .destructive) {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "cancel") }
                        } label: {
                            Text("取消")
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(QuietGlassColors.danger)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(Capsule().fill(QuietGlassColors.dangerSoft))
                        }
                        .buttonStyle(.plain)
                        .disabled(signer.isSubmittingTwoFactor)
                    }
                }
                .padding(16)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle("双重认证")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if selectedNumberId == 0, let first = challenge.numbers.first {
                    selectedNumberId = first.id
                }
            }
        }
    }
}
