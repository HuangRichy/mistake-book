import SwiftUI
import UniformTypeIdentifiers

/// Native SwiftUI Self-signing & Update subpage using `Form`, `LabeledContent`,
/// native segmented `Picker`, native `Toggle`, `.buttonStyle(.borderedProminent)` / `.bordered`,
/// and collapsed-by-default `DisclosureGroup` for advanced pairing/loopback/Anisette controls.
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
        Form {
            if !signer.isSignerLinked || signer.lastError != nil || signer.statusMessage != nil {
                Section {
                    if !signer.isSignerLinked {
                        bannerLabel(ok: false, text: l10n.t("signing.unlinked_banner"))
                    }
                    if let error = signer.lastError {
                        bannerLabel(ok: false, text: error)
                    } else if let status = signer.statusMessage {
                        bannerLabel(ok: true, text: status)
                    }
                }
            }

            statusSection
            actionsSection
            accountAndAdvancedSection

            if let progress = signer.progress, signer.isBusy || progress.percent > 0 {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(progress.message)
                                .font(.footnote.weight(.medium))
                            Spacer()
                            Text("\(progress.percent)%")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        ProgressView(value: Double(progress.percent), total: 100.0)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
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
        Section(l10n.t("signing.section_status")) {
            LabeledContent {
                VStack(alignment: .trailing, spacing: 2) {
                    Text("v\(IosSignerService.currentAppVersion)")
                        .font(.subheadline.monospaced())
                    if let team = signer.accountStatus?.teamName, !team.isEmpty {
                        Text(team)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(l10n.t("signing.row_version"))
                    if isInstalledPrerelease {
                        statusBadge(
                            l10n.t("signing.snapshot_badge"),
                            color: Color(uiColor: .systemOrange)
                        )
                    }
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                Text(l10n.t("signing.channel_label"))
                    .font(.subheadline.weight(.medium))
                Picker(l10n.t("signing.channel_label"), selection: updateChannelBinding) {
                    Text(l10n.t("signing.channel_stable")).tag(UpdateChannel.stable)
                    Text(l10n.t("signing.channel_snapshot")).tag(UpdateChannel.snapshot)
                }
                .pickerStyle(.segmented)
                .disabled(signer.isCheckingUpdate)

                Text(l10n.t("signing.channel_desc"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)

            LabeledContent {
                if signer.isCheckingUpdate {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(l10n.t("signing.checking"))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } else if let rel = signer.latestRelease {
                    VStack(alignment: .trailing, spacing: 4) {
                        Text(rel.tagName)
                            .font(.subheadline.weight(.medium).monospaced())
                        Label(
                            rel.sha256Official ? l10n.t("signing.sha_official_ready") : l10n.t("signing.sha_missing"),
                            systemImage: rel.sha256Official ? "checkmark.shield.fill" : "exclamationmark.shield"
                        )
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(rel.sha256Official ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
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
                    .font(.subheadline.weight(.medium))
                }
            } label: {
                HStack(spacing: 6) {
                    Text(l10n.t("signing.row_latest"))
                    if signer.hasOfficialUpdate {
                        statusBadge(l10n.t("signing.tag_new"), color: Color(uiColor: .systemBlue))
                    }
                    if signer.latestRelease?.isPrerelease == true {
                        statusBadge(l10n.t("signing.snapshot_badge"), color: Color(uiColor: .systemOrange))
                    }
                }
            }

            if signer.isSnapshotWaitingForStable {
                Text(l10n.format("signing.snapshot_waiting_stable", IosSignerService.currentAppVersion))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Toggle(l10n.t("signing.auto_check_launch"), isOn: $signer.autoCheckOnLaunch)

            LabeledContent(l10n.t("signing.row_expiry")) {
                if let exp = signer.certExpiresAtUnix, exp > 0, let days = signer.certDaysRemaining {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(signer.formattedExpiry(exp))
                            .font(.subheadline.monospaced())
                            .foregroundStyle(signer.needsAutoRenew ? Color(uiColor: .systemRed) : .primary)
                        Text(l10n.format("settings.signing_remaining_days", days))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(signer.needsAutoRenew ? Color(uiColor: .systemRed) : .secondary)
                    }
                } else {
                    Text(l10n.t("signing.not_provisioned"))
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: - Section 2: 更新与续签

    private var actionsSection: some View {
        Section {
            Button {
                Task { await handlePrimaryUpdateButton() }
            } label: {
                HStack(spacing: 6) {
                    if signer.isDownloadingUpdate || signer.isPreparingPackage {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.down.circle")
                    }
                    Text(primaryUpdateButtonLabel)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(!signer.hasOfficialUpdate || signer.isBusy || signer.isCheckingUpdate || signer.latestRelease?.sha256Official != true)

            if let prepared = signer.preparedPackage {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 2) {
                            Label(
                                l10n.format("signing.prepared_ready", prepared.version),
                                systemImage: "checkmark.circle.fill"
                            )
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color(uiColor: .systemGreen))
                            if let exp = prepared.expiresAt {
                                Text(l10n.format("signing.new_expiry", signer.formattedExpiry(exp)))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Button(role: .destructive) {
                            Task { await signer.clearPreparedPackage() }
                        } label: {
                            Image(systemName: "trash")
                        }
                        .disabled(signer.isBusy)
                    }

                    HStack(spacing: 8) {
                        Button {
                            isInstallConfirmShown = true
                        } label: {
                            Label(l10n.t("signing.install_prepared_renew"), systemImage: "checkmark.shield")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color(uiColor: .systemGreen))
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
                            Label(l10n.t("signing.reprepare"), systemImage: "arrow.clockwise")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .disabled(signer.isBusy || !signer.hasPairingFile)
                    }
                }
                .padding(.vertical, 4)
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
                    Label(l10n.t("signing.prepare_renew_now"), systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .disabled(signer.isBusy)
            }

            Button {
                isLocalIpaImporterShown = true
            } label: {
                HStack(spacing: 12) {
                    SettingsTintedIcon(systemName: "folder", tint: QuietGlassColors.iconBlue)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(l10n.t("signing.pick_local_title"))
                            .foregroundStyle(.primary)
                        Text(l10n.t("signing.pick_local_desc"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .disabled(signer.isBusy)

            if let insp = localInspection, let localURL = selectedLocalIpaURL {
                VStack(alignment: .leading, spacing: 8) {
                    Text("\(insp.appName) \(insp.version) (\(insp.buildNumber))")
                        .font(.subheadline.weight(.semibold))
                    Text("\(insp.bundleId) · \(insp.isSelfUpdate ? l10n.t("signing.local_self_update") : l10n.t("signing.local_other_app"))")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                    Text(l10n.format("signing.local_meta", SettingsByteFormatter.compact(insp.fileSizeBytes), insp.extensions.count))
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    HStack(spacing: 8) {
                        Button(l10n.t("common.cancel")) {
                            localInspection = nil
                            selectedLocalIpaURL = nil
                        }
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity)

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
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(signer.isBusy || !signer.hasPairingFile)
                    }
                }
                .padding(.vertical, 4)
            }
        } header: {
            Text(l10n.t("signing.section_actions"))
        } footer: {
            Text(l10n.t("signing.actions_footer"))
        }
    }

    // MARK: - Section 3: 账号与高级

    private var accountAndAdvancedSection: some View {
        Section(l10n.t("signing.section_account")) {
            HStack {
                Label(l10n.t("signing.apple_account"), systemImage: "key")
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
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(status.appleId ?? l10n.t("signing.signed_in_fallback"))
                            .font(.subheadline.weight(.medium))
                        Text(status.teamName ?? (status.paidTeam ? l10n.t("signing.dev_team") : l10n.t("signing.keychain_saved_note")))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color(uiColor: .systemGreen))
                }
            } else {
                TextField(l10n.t("signing.apple_id_placeholder"), text: $appleIdDraft)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                SecureField(l10n.t("signing.apple_pass_placeholder"), text: $passwordDraft)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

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
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .disabled(signer.isBusy || appleIdDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || passwordDraft.isEmpty)

                Text(l10n.t("signing.gsa_privacy_note"))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            // 高级参数披露区（默认折叠）
            DisclosureGroup(isExpanded: $isAdvancedExpanded) {
                Toggle(l10n.t("signing.adv_auto_renew"), isOn: $signer.autoRenewBefore3Days)
                Toggle(l10n.t("signing.adv_remove_ext"), isOn: $signer.removeExtensionsForLocal)

                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(l10n.t("signing.adv_pairing_title"))
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        statusBadge(
                            signer.hasPairingFile ? l10n.t("signing.adv_pairing_ready") : l10n.t("signing.adv_pairing_missing"),
                            color: signer.hasPairingFile ? Color(uiColor: .systemGreen) : Color(uiColor: .systemRed)
                        )
                    }

                    HStack(spacing: 8) {
                        Button(l10n.t("signing.adv_import_pairing")) {
                            isPairingImporterShown = true
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)

                        if signer.hasPairingFile {
                            Button(l10n.t("signing.adv_remove"), role: .destructive) {
                                signer.removePairingFile()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
                .padding(.vertical, 4)

                VStack(alignment: .leading, spacing: 8) {
                    Text(l10n.format("signing.adv_loopback_title", signer.loopbackIP))
                        .font(.subheadline.weight(.medium))

                    HStack(spacing: 8) {
                        TextField("10.7.0.1", text: $signer.loopbackIP)
                            .font(.subheadline.monospaced())
                            .keyboardType(.numbersAndPunctuation)
                            .autocorrectionDisabled()

                        Button {
                            Task {
                                do {
                                    _ = try await signer.checkLoopbackAndPairing()
                                } catch {
                                    signer.lastError = error.localizedDescription
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                if signer.isCheckingPairing {
                                    ProgressView().controlSize(.small)
                                }
                                Text(signer.isCheckingPairing ? l10n.t("signing.adv_probing_btn") : l10n.t("signing.adv_probe_btn"))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(signer.isCheckingPairing || !signer.hasPairingFile)
                    }

                    if let probe = signer.loopbackResult {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(probe.message)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(probe.installationProxyReachable ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
                            Text("lockdownd: \(probe.lockdownSessionOk ? "OK" : "—") · misagent: \(probe.misagentReachable ? "OK" : "—") · installProxy: \(probe.installationProxyReachable ? "OK" : "—")")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .padding(.vertical, 4)

                VStack(alignment: .leading, spacing: 4) {
                    Text(l10n.t("signing.adv_anisette_title"))
                        .font(.subheadline.weight(.medium))
                    TextField(l10n.t("signing.adv_anisette_placeholder"), text: $signer.anisetteURL)
                        .font(.caption.monospaced())
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                .padding(.vertical, 4)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(l10n.t("signing.advanced_title"))
                    Text(l10n.format("signing.advanced_summary", signer.loopbackIP))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
    }

    // MARK: - Helpers

    private func statusBadge(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(color.opacity(0.14)))
    }

    private func bannerLabel(ok: Bool, text: String) -> some View {
        Label {
            Text(text)
                .font(.footnote)
                .foregroundStyle(.primary)
        } icon: {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(ok ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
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
            Form {
                Section {
                    Text(challenge.hint.isEmpty ? l10n.t("signing.2fa_hint_default") : challenge.hint)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)

                    if let lastError = challenge.lastError, !lastError.isEmpty {
                        Text(lastError)
                            .font(.footnote)
                            .foregroundStyle(Color(uiColor: .systemRed))
                    }

                    TextField(l10n.t("signing.2fa_code_placeholder"), text: $code)
                        .font(.title2.monospacedDigit().weight(.semibold))
                        .multilineTextAlignment(.center)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .frame(minHeight: 44)
                }

                if !challenge.numbers.isEmpty {
                    Section(l10n.t("signing.2fa_trusted_numbers")) {
                        ForEach(challenge.numbers) { num in
                            Button {
                                selectedNumberId = num.id
                            } label: {
                                HStack {
                                    Text(num.numberWithDialCode)
                                        .font(.subheadline.monospaced())
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if selectedNumberId == num.id {
                                        Image(systemName: "checkmark")
                                            .font(.body.weight(.semibold))
                                            .foregroundStyle(Color(uiColor: .systemBlue))
                                    }
                                }
                                .frame(minHeight: 44)
                            }
                            .disabled(signer.isSubmittingTwoFactor)
                        }
                    }
                }

                Section {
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
                        }
                        .frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(signer.isSubmittingTwoFactor || code.trimmingCharacters(in: .whitespacesAndNewlines).count < 6)

                    HStack(spacing: 10) {
                        Button(l10n.t("signing.2fa_resend_btn")) {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "resend") }
                        }
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(signer.isSubmittingTwoFactor)

                        Button(l10n.t("signing.2fa_sms_btn")) {
                            let targetId = selectedNumberId != 0 ? selectedNumberId : (challenge.numbers.first?.id ?? 1)
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "sms", numberId: targetId) }
                        }
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(signer.isSubmittingTwoFactor)

                        Button(l10n.t("common.cancel"), role: .destructive) {
                            Task { try? await signer.submitTwoFactor(nonce: challenge.nonce, action: "cancel") }
                        }
                        .buttonStyle(.bordered)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(signer.isSubmittingTwoFactor)
                    }
                }
            }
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
