import SwiftUI
import UniformTypeIdentifiers

/// Self-signing, Apple ID login/2FA (>= 44pt targets), pairing & loopback probe,
/// 7-day certificate countdown, official GitHub Release update with Fail-Closed SHA-256,
/// and dual-mode local `.ipa` signing/installation.
struct SigningUpdateView: View {
    @State private var signer = IosSignerService.shared

    @State private var appleIdDraft: String = ""
    @State private var passwordDraft: String = ""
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

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if !signer.isSignerLinked {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(QuietGlassColors.amberBannerText)
                        Text("当前构建未链接 MistakeBookSigner.xcframework，签名与回环安装功能将在链接后启用。")
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.amberBannerText)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.amberBannerBg)
                    )
                }

                // 1. 7-day Cert Countdown & Auto-Renew
                certStatusCard

                // 2. Apple ID Account Card
                appleAccountCard

                // 3. Pairing & Loopback Card
                pairingAndLoopbackCard

                // 4. Official GitHub Release Update Card
                officialUpdateCard

                // 5. Local IPA Sign & Install Card
                localIpaCard

                // Progress / Feedback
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
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                            }
                            ProgressView(value: Double(progress.percent), total: 100.0)
                                .tint(QuietGlassColors.accentBlue)
                        }
                        .padding(14)
                    }
                }

                if let error = signer.lastError {
                    bannerView(ok: false, text: error)
                } else if let status = signer.statusMessage {
                    bannerView(ok: true, text: status)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle("安装签名与更新")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .task {
            await signer.refreshAccountStatus()
            await signer.refreshPreparedInfo()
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
            Button("取消", role: .cancel) {}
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

    // MARK: - Cards

    private var certStatusCard: some View {
        SettingsGroupCard(title: "7 天签名证书状态") {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        if let days = signer.certDaysRemaining {
                            Text("剩余约 \(days) 天")
                                .font(.title3.weight(.bold).monospacedDigit())
                                .foregroundStyle(signer.needsAutoRenew ? QuietGlassColors.amberBannerText : QuietGlassColors.inkPrimary)
                            Text("到期时间：\(signer.formattedExpiry(signer.certExpiresAtUnix))")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        } else {
                            Text("尚未记录签名到期时间")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text("完成一次准备续签或安装后会自动更新倒计时。")
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                    }
                    Spacer()
                    Image(systemName: signer.needsAutoRenew ? "clock.badge.exclamationmark" : "checkmark.seal")
                        .font(.title2)
                        .foregroundStyle(signer.needsAutoRenew ? QuietGlassColors.amberBannerText : QuietGlassColors.accentBlue)
                }

                Toggle("到期前 3 天提醒自动续签", isOn: $signer.autoRenewBefore3Days)
                    .font(.subheadline)
                    .tint(QuietGlassColors.accentBlue)
            }
            .padding(14)
        }
    }

    private var appleAccountCard: some View {
        SettingsGroupCard(title: "Apple 账户") {
            VStack(alignment: .leading, spacing: 12) {
                if let status = signer.accountStatus, status.signedIn {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(status.appleId ?? "已登录")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text(status.teamName ?? (status.paidTeam ? "开发者团队" : "个人免费团队"))
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                        Spacer()
                        Button("退出登录", role: .destructive) {
                            Task { await signer.signOut() }
                        }
                        .font(.subheadline.weight(.medium))
                        .disabled(signer.isBusy)
                    }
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

                    TextField("自定义 Anisette v3 地址（留空使用内置多节点）", text: $signer.anisetteURL)
                        .font(.caption.monospaced())
                        .keyboardType(.URL)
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
                            Text(signer.isSigningIn ? "登录中…" : "登录 Apple 账户")
                                .font(.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(QuietGlassColors.accentBlue)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(signer.isBusy || appleIdDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || passwordDraft.isEmpty)
                }
            }
            .padding(14)
        }
    }

    private var pairingAndLoopbackCard: some View {
        SettingsGroupCard(title: "配对文件与本地回环（10.7.0.1）") {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Image(systemName: signer.hasPairingFile ? "doc.badge.gearshape.fill" : "doc.badge.plus")
                        .foregroundStyle(signer.hasPairingFile ? QuietGlassColors.success : QuietGlassColors.inkSecondary)
                    Text(signer.hasPairingFile ? "已导入配对文件" : "尚未导入 .mobiledevicepairing")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    Spacer()
                    if signer.hasPairingFile {
                        Button("移除", role: .destructive) {
                            signer.removePairingFile()
                        }
                        .font(.caption)
                    }
                }

                TextField("10.7.0.1", text: $signer.loopbackIP)
                    .font(.subheadline.monospaced())
                    .keyboardType(.numbersAndPunctuation)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                HStack(spacing: 10) {
                    Button {
                        isPairingImporterShown = true
                    } label: {
                        Text("导入配对文件")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                    }
                    .buttonStyle(.plain)

                    Button {
                        Task {
                            do {
                                _ = try await signer.checkLoopbackAndPairing()
                            } catch {
                                signer.lastError = error.localizedDescription
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if signer.isCheckingPairing {
                                ProgressView().controlSize(.small)
                            }
                            Text(signer.isCheckingPairing ? "探测中…" : "探测回环")
                                .font(.subheadline.weight(.medium))
                        }
                        .foregroundStyle(QuietGlassColors.accentBlue)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.accentBlueSoft))
                    }
                    .buttonStyle(.plain)
                    .disabled(signer.isCheckingPairing || !signer.hasPairingFile)
                }

                if let probe = signer.loopbackResult {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(probe.message)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(probe.installationProxyReachable ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                        Text("lockdownd: \(probe.lockdownSessionOk ? "OK" : "—") · misagent: \(probe.misagentReachable ? "OK" : "—") · installProxy: \(probe.installationProxyReachable ? "OK" : "—")")
                            .font(.caption2.monospaced())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                }
            }
            .padding(14)
        }
    }

    private var officialUpdateCard: some View {
        SettingsGroupCard(title: "官方 GitHub 更新（Fail-Closed SHA-256）") {
            VStack(alignment: .leading, spacing: 12) {
                Button {
                    Task {
                        do {
                            _ = try await signer.checkForOfficialUpdate()
                        } catch {
                            signer.lastError = error.localizedDescription
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if signer.isCheckingUpdate {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                        }
                        Text(signer.isCheckingUpdate ? "检查中…" : "检查官方更新")
                            .font(.subheadline.weight(.medium))
                    }
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
                .buttonStyle(.plain)
                .disabled(signer.isBusy || signer.isCheckingUpdate)

                if let rel = signer.latestRelease {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("\(rel.name) (\(rel.tagName))")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text("资源：\(rel.ipaAssetName)")
                            .font(.caption.monospaced())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        if let sha = signer.lastVerifiedSha256 {
                            Text("SHA-256 已校验：\(sha.prefix(16))…")
                                .font(.caption2.monospaced())
                                .foregroundStyle(QuietGlassColors.success)
                        }
                        Button {
                            Task {
                                do {
                                    _ = try await signer.downloadVerifyAndPrepareUpdate(rel)
                                } catch {
                                    signer.lastError = error.localizedDescription
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                if signer.isDownloadingUpdate || signer.isPreparingPackage {
                                    ProgressView().controlSize(.small).tint(.white)
                                }
                                Text("下载校验并准备签名包")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.accentBlue))
                        }
                        .buttonStyle(.plain)
                        .disabled(signer.isBusy || !signer.hasPairingFile)
                    }
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }

                if let prepared = signer.preparedPackage {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("已暂存签名包：\(prepared.version)")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text("Team: \(prepared.teamName) · 到期：\(signer.formattedExpiry(prepared.expiresAt))")
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        HStack(spacing: 10) {
                            Button("安装暂存包") {
                                isInstallConfirmShown = true
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.accentBlue))
                            .disabled(signer.isBusy || !signer.hasPairingFile)

                            Button("清理") {
                                Task { await signer.clearPreparedPackage() }
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(QuietGlassColors.danger)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 44)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.dangerSoft))
                            .disabled(signer.isBusy)
                        }
                    }
                }
            }
            .padding(14)
        }
    }

    private var localIpaCard: some View {
        SettingsGroupCard(title: "本地 IPA 签名安装") {
            VStack(alignment: .leading, spacing: 12) {
                Toggle("第三方应用签名时移除 PlugIns 扩展（省 App ID）", isOn: $signer.removeExtensionsForLocal)
                    .font(.footnote)
                    .tint(QuietGlassColors.accentBlue)

                Button {
                    isLocalIpaImporterShown = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.zipper")
                        Text("选择本地 .ipa 文件")
                            .font(.subheadline.weight(.medium))
                    }
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
                .buttonStyle(.plain)
                .disabled(signer.isBusy)

                if let insp = localInspection, let localURL = selectedLocalIpaURL {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("\(insp.appName) \(insp.version) (\(insp.buildNumber))")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text("Bundle ID: \(insp.bundleId) · \(insp.isSelfUpdate ? "本应用更新" : "其他应用")")
                            .font(.caption.monospaced())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Text("体积：\(ByteCountFormatter.string(fromByteCount: Int64(insp.fileSizeBytes), countStyle: .file)) · 扩展数：\(insp.extensions.count)")
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)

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
                            Text(insp.isSelfUpdate ? "离线重签并暂存更新包" : "签名并通过回环安装")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 44)
                                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.accentBlue))
                        }
                        .buttonStyle(.plain)
                        .disabled(signer.isBusy || !signer.hasPairingFile)
                    }
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
            }
            .padding(14)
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
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .fill(code.trimmingCharacters(in: .whitespacesAndNewlines).count < 6
                                      ? QuietGlassColors.accentBlue.opacity(0.45)
                                      : QuietGlassColors.accentBlue)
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
                                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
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
                                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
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
                                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.dangerSoft))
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
