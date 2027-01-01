import SwiftUI
import UniformTypeIdentifiers

/// Self-signing & Update subpage aligned 1:1 with `SigningUpdateSubpage.tsx`.
/// Includes update channel toggle (Stable / Snapshot), silent launch update check toggle,
/// official SHA-256 verification status badge, high-contrast disabled button states,
/// full 4-locale strings, and collapsed-by-default Advanced disclosure section.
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

    private var isInstalledPrerelease: Bool {
        IosSignerService.isPrereleaseVersion(IosSignerService.currentAppVersion)
    }

    private var updateChannelBinding: Binding<UpdateChannel> {
        Binding(
            get: { signer.updateChannel },
            set: { nextChannel in
                guard nextChannel != signer.updateChannel else { return }
                signer.updateChannel = nextChannel
                signer.latestRelease = nil
                signer.lastError = nil
                Task {
                    do {
                        _ = try await signer.checkForOfficialUpdate(channel: nextChannel)
                    } catch {
                        signer.lastError = error.localizedDescription
                    }
                }
            }
        )
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                if !signer.isSignerLinked {
                    bannerView(ok: false, text: l10n.t("signing.unlinked_banner"))
                }

                if let error = signer.lastError {
                    bannerView(ok: false, text: error)
                } else if let status = signer.statusMessage {
                    bannerView(ok: true, text: status)
                }

                // 组 1：版本与签名状态（含更新通道、官方 SHA-256 校验状态与启动静默检查开关）
                statusSection

                // 组 2：更新与续签
                actionsSection

                // 组 3：账号与高级（Anisette / 配对 / 回环探测默认折叠）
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
        .topScrollEdgeOverlay(style: .subpage)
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
                .environment(l10n)
                .presentationDetents([.medium, .large])
                .interactiveDismissDisabled(signer.isSubmittingTwoFactor)
        }
        .alert(l10n.t("signing.install_confirm_title"), isPresented: $isInstallConfirmShown) {
            Button(l10n.t("common.cancel"), role: .cancel) {}
            Button(l10n.t("signing.install_now_btn")) {
                Task {
                    do {
                        _ = try await signer.installPreparedIPA()
                    } catch {
                        signer.lastError = error.localizedDescription
                    }
                }
            }
        } message: {
            Text(l10n.format("signing.install_confirm_msg", signer.loopbackIP))
        }
    }

    // MARK: - Section 1: 版本与签名状态

    private var statusSection: some View {
        SettingsGroupCard(title: l10n.t("signing.section_status")) {
            // 当前版本
            HStack {
                HStack(spacing: 6) {
                    Text(l10n.t("signing.row_version"))
                        .font(.system(size: 16))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    if isInstalledPrerelease {
                        Text(l10n.t("signing.snapshot_badge"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.amberBannerText)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(QuietGlassColors.amberBannerBg))
                    }
                }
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

            SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

            // 更新通道：正式版 / 快照版
            VStack(alignment: .leading, spacing: 8) {
                Text(l10n.t("signing.channel_label"))
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(QuietGlassColors.inkPrimary)

                QuietGlassSegmentedControl(
                    options: [
                        QuietGlassSegmentOption(
                            value: UpdateChannel.stable,
                            title: l10n.t("signing.channel_stable"),
                            systemImage: "checkmark.seal"
                        ),
                        QuietGlassSegmentOption(
                            value: UpdateChannel.snapshot,
                            title: l10n.t("signing.channel_snapshot"),
                            systemImage: "flask"
                        )
                    ],
                    selection: updateChannelBinding,
                    isDisabled: signer.isCheckingUpdate
                )

                Text(l10n.t("signing.channel_desc"))
                    .font(.caption)
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)

            SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

            // 最新版本 + 官方 SHA-256 校验状态标签
            HStack(alignment: .center) {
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
                    if signer.latestRelease?.isPrerelease == true {
                        Text(l10n.t("signing.snapshot_badge"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.amberBannerText)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(QuietGlassColors.amberBannerBg))
                    }
                }
                Spacer(minLength: 8)
                if signer.isCheckingUpdate {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(l10n.t("signing.checking"))
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                } else if let rel = signer.latestRelease {
                    VStack(alignment: .trailing, spacing: 4) {
                        Text(rel.tagName)
                            .font(.system(size: 15, weight: .medium).monospaced())
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        HStack(spacing: 4) {
                            Image(systemName: rel.sha256Official ? "checkmark.shield.fill" : "exclamationmark.shield")
                                .font(.system(size: 11, weight: .semibold))
                            Text(rel.sha256Official ? l10n.t("signing.sha_official_ready") : l10n.t("signing.sha_missing"))
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(rel.sha256Official ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            Capsule().fill(
                                rel.sha256Official
                                    ? QuietGlassColors.success.opacity(0.12)
                                    : QuietGlassColors.amberBannerBg
                            )
                        )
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
            .frame(minHeight: 54)

            if signer.isSnapshotWaitingForStable {
                SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)
                Text(l10n.format("signing.snapshot_waiting_stable", IosSignerService.currentAppVersion))
                    .font(.caption)
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
            }

            SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

            // 启动时自动静默检查更新开关
            Toggle(l10n.t("signing.auto_check_launch"), isOn: $signer.autoCheckOnLaunch)
                .font(.system(size: 16))
                .foregroundStyle(QuietGlassColors.inkPrimary)
                .tint(QuietGlassColors.accentBlue)
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .frame(minHeight: 50)

            SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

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
                    // 主按钮：下载并准备更新 / 当前已是最新版本（高对比度禁用态）
                    Button {
                        Task { await handlePrimaryUpdateButton() }
                    } label: {
                        HStack(spacing: 6) {
                            if signer.isDownloadingUpdate || signer.isPreparingPackage {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "arrow.down.circle")
                                    .font(.system(size: 15, weight: .semibold))
                            }
                            Text(primaryUpdateButtonLabel)
                                .font(.system(size: 15, weight: .semibold))
                                .lineLimit(1)
                        }
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 44))
                    .disabled(!signer.hasOfficialUpdate || signer.isBusy || signer.isCheckingUpdate || signer.latestRelease?.sha256Official != true)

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
                                        Text(l10n.format("signing.new_expiry", signer.formattedExpiry(exp)))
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
                                }
                                .buttonStyle(QuietGlassActionButtonStyle(.success, height: 40))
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
                                }
                                .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 40))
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
                                Text(l10n.t("signing.prepare_renew_now"))
                                    .font(.system(size: 15, weight: .semibold))
                            }
                            .foregroundStyle(signer.isBusy ? QuietGlassColors.disabledButtonForeground : QuietGlassColors.accentText)
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 44))
                        .disabled(signer.isBusy)
                    }
                }
                .padding(14)

                SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetWithIcon)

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
                        Text("\(insp.bundleId) · \(insp.isSelfUpdate ? l10n.t("signing.local_self_update") : l10n.t("signing.local_other_app"))")
                            .font(.caption.monospaced())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Text(l10n.format("signing.local_meta", SettingsByteFormatter.compact(insp.fileSizeBytes), insp.extensions.count))
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)

                        HStack(spacing: 8) {
                            Button(l10n.t("common.cancel")) {
                                localInspection = nil
                                selectedLocalIpaURL = nil
                            }
                            .font(.subheadline.weight(.medium))
                            .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 40))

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
                                Text(insp.isSelfUpdate ? l10n.t("signing.resign_stage_btn") : l10n.t("signing.sign_install_btn"))
                                    .font(.subheadline.weight(.semibold))
                            }
                            .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 40))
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

    // MARK: - Section 3: 账号与高级

    private var accountAndAdvancedSection: some View {
        SettingsGroupCard(title: l10n.t("signing.section_account")) {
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
                            Text(status.appleId ?? l10n.t("signing.signed_in_fallback"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text(status.teamName ?? (status.paidTeam ? l10n.t("signing.dev_team") : l10n.t("signing.keychain_saved_note")))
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
                    TextField(l10n.t("signing.apple_id_placeholder"), text: $appleIdDraft)
                        .font(.subheadline)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                    SecureField(l10n.t("signing.apple_pass_placeholder"), text: $passwordDraft)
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
                                ProgressView().controlSize(.small)
                            }
                            Text(signer.isSigningIn ? l10n.t("signing.signing_in_btn") : l10n.t("signing.sign_in_btn"))
                                .font(.system(size: 15, weight: .semibold))
                        }
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 44))
                    .disabled(signer.isBusy || appleIdDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || passwordDraft.isEmpty)

                    Text(l10n.t("signing.gsa_privacy_note"))
                        .font(.caption)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }
            .padding(14)

            SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

            // 高级参数披露区（默认折叠）
            DisclosureGroup(isExpanded: $isAdvancedExpanded) {
                VStack(alignment: .leading, spacing: 14) {
                    Toggle(l10n.t("signing.adv_auto_renew"), isOn: $signer.autoRenewBefore3Days)
                        .font(.subheadline)
                        .tint(QuietGlassColors.accentBlue)

                    Toggle(l10n.t("signing.adv_remove_ext"), isOn: $signer.removeExtensionsForLocal)
                        .font(.subheadline)
                        .tint(QuietGlassColors.accentBlue)

                    SettingsRowDivider(leadingInset: 0)

                    // 配对文件
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(l10n.t("signing.adv_pairing_title"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Spacer()
                            Text(signer.hasPairingFile ? l10n.t("signing.adv_pairing_ready") : l10n.t("signing.adv_pairing_missing"))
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
                                Text(l10n.t("signing.adv_import_pairing"))
                                    .font(.footnote.weight(.medium))
                            }
                            .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 40))

                            if signer.hasPairingFile {
                                Button(role: .destructive) {
                                    signer.removePairingFile()
                                } label: {
                                    Text(l10n.t("signing.adv_remove"))
                                        .font(.footnote.weight(.medium))
                                        .padding(.horizontal, 14)
                                }
                                .buttonStyle(QuietGlassActionButtonStyle(.dangerSoft, height: 40, expandsHorizontally: false))
                            }
                        }
                    }

                    SettingsRowDivider(leadingInset: 0)

                    // 10.7.0.1 本地回环与探测
                    VStack(alignment: .leading, spacing: 8) {
                        Text(l10n.format("signing.adv_loopback_title", signer.loopbackIP))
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
                                    Text(signer.isCheckingPairing ? l10n.t("signing.adv_probing_btn") : l10n.t("signing.adv_probe_btn"))
                                        .font(.footnote.weight(.semibold))
                                }
                                .padding(.horizontal, 14)
                            }
                            .buttonStyle(QuietGlassActionButtonStyle(.accentSoft, height: 38, expandsHorizontally: false))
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
                        Text(l10n.t("signing.adv_anisette_title"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        TextField(l10n.t("signing.adv_anisette_placeholder"), text: $signer.anisetteURL)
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
            // Keep UI quiet if offline; user can tap check explicitly.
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
    @Environment(AppLocalization.self) private var l10n
    let challenge: TwoFactorChallenge
    @Bindable var signer: IosSignerService

    @State private var code: String = ""
    @State private var selectedNumberId: UInt32 = 0

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(challenge.hint.isEmpty ? l10n.t("signing.2fa_hint_default") : challenge.hint)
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

                    TextField(l10n.t("signing.2fa_code_placeholder"), text: $code)
                        .font(.title2.monospacedDigit().weight(.semibold))
                        .multilineTextAlignment(.center)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .frame(minHeight: 50)
                        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(QuietGlassColors.noteSurface))

                    if !challenge.numbers.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(l10n.t("signing.2fa_trusted_numbers"))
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
                                ProgressView().controlSize(.small)
                            }
                            Text(l10n.t("signing.2fa_submit_btn"))
                                .font(.body.weight(.semibold))
                        }
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 48))
                    .disabled(signer.isSubmittingTwoFactor || code.trimmingCharacters(in: .whitespacesAndNewlines).count < 6)

                    HStack(spacing: 10) {
                        Button {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "resend") }
                        } label: {
                            Text(l10n.t("signing.2fa_resend_btn"))
                                .font(.footnote.weight(.medium))
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 44))
                        .disabled(signer.isSubmittingTwoFactor)

                        Button {
                            let targetId = selectedNumberId != 0 ? selectedNumberId : (challenge.numbers.first?.id ?? 1)
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "sms", numberId: targetId) }
                        } label: {
                            Text(l10n.t("signing.2fa_sms_btn"))
                                .font(.footnote.weight(.medium))
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 44))
                        .disabled(signer.isSubmittingTwoFactor)

                        Button(role: .destructive) {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "cancel") }
                        } label: {
                            Text(l10n.t("common.cancel"))
                                .font(.footnote.weight(.medium))
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.dangerSoft, height: 44))
                        .disabled(signer.isSubmittingTwoFactor)
                    }
                }
                .padding(16)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle(l10n.t("signing.two_factor_title"))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if selectedNumberId == 0, let first = challenge.numbers.first {
                    selectedNumberId = first.id
                }
            }
        }
    }
}
