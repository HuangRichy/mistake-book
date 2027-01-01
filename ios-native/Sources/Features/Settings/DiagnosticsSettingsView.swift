import SwiftUI
import UIKit

/// Diagnostics info, 4-tier ONNX layout model manager, and zero-secret log summary.
/// Fully localized across 4 locales with high-contrast disabled button states and TopScrollEdgeOverlay.
struct DiagnosticsSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @State private var layoutModels = LayoutModelManager.shared
    @State private var core = MistakeCoreService.shared
    @State private var signer = IosSignerService.shared
    @State private var actionMessage: String?
    @State private var didCopySummary = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                // Runtime Info
                SettingsGroupCard(title: l10n.t("diag.runtime_header")) {
                    VStack(spacing: 10) {
                        infoRow(label: l10n.t("diag.app_version"), value: "v\(IosSignerService.currentAppVersion)")
                        infoRow(label: l10n.t("diag.core_version"), value: coreVersion())
                        infoRow(label: l10n.t("diag.os_version"), value: "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)")
                        infoRow(label: l10n.t("diag.device_model"), value: UIDevice.current.model)
                        infoRow(label: l10n.t("diag.signer_link"), value: signer.isSignerLinked ? l10n.t("diag.linked") : l10n.t("diag.unlinked"))
                        infoRow(label: l10n.t("diag.local_counts"), value: "\(core.questions.count) / \(core.folders.count)")
                    }
                    .padding(14)
                }

                // 4-Tier ONNX Layout Model Manager
                SettingsGroupCard(title: l10n.t("diag.layout_header")) {
                    VStack(spacing: 0) {
                        ForEach(Array(LayoutModelManager.ModelTier.allCases.enumerated()), id: \.element.id) { index, tier in
                            if index > 0 {
                                SettingsRowDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)
                            }
                            modelRow(for: tier)
                        }
                    }
                }
                SettingsSectionFooter(text: l10n.t("diag.layout_footer"))

                if let errorText = layoutModels.lastError ?? actionMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(QuietGlassColors.accentText)
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.accentBlueSoft)
                    )
                }

                // Zero-secret diagnostic summary
                SettingsGroupCard(title: l10n.t("diag.summary_header")) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(diagnosticSummaryText)
                            .font(.caption.monospaced())
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(QuietGlassColors.noteSurface)
                            )

                        Button {
                            UIPasteboard.general.string = diagnosticSummaryText
                            didCopySummary = true
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: didCopySummary ? "checkmark" : "doc.on.doc")
                                Text(didCopySummary ? l10n.t("diag.copied_summary") : l10n.t("diag.copy_summary"))
                                    .font(.subheadline.weight(.medium))
                            }
                        }
                        .buttonStyle(QuietGlassActionButtonStyle(.accentSoft, height: 42, cornerShape: .rounded(12)))
                    }
                    .padding(14)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .topScrollEdgeOverlay(style: .subpage)
        .navigationTitle(l10n.t("settings.diagnostics"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }

    private func modelRow(for tier: LayoutModelManager.ModelTier) -> some View {
        let downloaded = layoutModels.isDownloaded(tier)
        let downloading = layoutModels.isDownloading[tier] ?? false
        let progress = layoutModels.downloadProgress[tier] ?? 0
        let isSelected = layoutModels.selectedTier == tier
        let diskBytes = layoutModels.fileSizeBytes(for: tier)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(tier.displayName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        if isSelected {
                            Text(l10n.t("diag.in_use"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.accentText)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                        }
                    }

                    HStack(spacing: 8) {
                        Text(l10n.format("diag.input_size", tier.inputSize, tier.inputSize))
                            .font(.caption)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Text("·")
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Text(formatBytes(diskBytes ?? tier.expectedBytes))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }

                    if downloaded {
                        HStack(spacing: 4) {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.caption2)
                                .foregroundStyle(QuietGlassColors.success)
                            Text(l10n.format("diag.sha_verified", String(tier.sha256.prefix(12))))
                                .font(.caption2.monospaced())
                                .foregroundStyle(QuietGlassColors.success)
                        }
                    }
                }
                Spacer()
            }

            if downloading {
                VStack(alignment: .leading, spacing: 4) {
                    ProgressView(value: min(max(progress, 0), 1))
                        .tint(QuietGlassColors.accentBlue)
                    Text(l10n.format("diag.downloading_pct", Int((progress * 100).rounded())))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }

            HStack(spacing: 8) {
                if !isSelected {
                    Button {
                        layoutModels.selectedTier = tier
                        actionMessage = l10n.format("diag.set_active_done", tier.shortName)
                    } label: {
                        Text(l10n.t("diag.set_active"))
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 12)
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 32, cornerShape: .rounded(10), expandsHorizontally: false))
                }

                if downloaded {
                    Button(role: .destructive) {
                        do {
                            try layoutModels.delete(tier: tier)
                            actionMessage = l10n.format("diag.deleted_done", tier.shortName)
                        } catch {
                            actionMessage = error.localizedDescription
                        }
                    } label: {
                        Text(l10n.t("common.delete"))
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 12)
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.dangerSoft, height: 32, cornerShape: .rounded(10), expandsHorizontally: false))
                } else {
                    Button {
                        Task {
                            do {
                                try await layoutModels.download(tier: tier)
                                actionMessage = l10n.format("diag.download_done", tier.shortName)
                            } catch {
                                actionMessage = error.localizedDescription
                            }
                        }
                    } label: {
                        Text(downloading ? l10n.t("diag.downloading") : l10n.t("diag.download_model"))
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 12)
                    }
                    .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 32, cornerShape: .rounded(10), expandsHorizontally: false))
                    .disabled(downloading)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func infoRow(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
            Spacer()
            Text(value)
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(QuietGlassColors.inkPrimary)
        }
    }

    private var diagnosticSummaryText: String {
        let modelLines = LayoutModelManager.ModelTier.allCases.map { tier in
            let state = layoutModels.isDownloaded(tier) ? "downloaded" : "missing"
            let active = layoutModels.selectedTier == tier ? " [active]" : ""
            return "  - \(tier.rawValue): \(state)\(active)"
        }.joined(separator: "\n")

        let syncProvider: String
        switch core.getSyncSettings().activeProvider {
        case .none: syncProvider = "none"
        case .webDav: syncProvider = "webdav"
        case .supabase: syncProvider = "supabase"
        }

        return """
        appVersion: \(IosSignerService.currentAppVersion)
        bundleId: \(IosSignerService.currentBundleIdentifier)
        coreVersion: \(coreVersion())
        os: \(UIDevice.current.systemName) \(UIDevice.current.systemVersion)
        device: \(UIDevice.current.model)
        questions: \(core.questions.count), folders: \(core.folders.count)
        syncProvider: \(syncProvider)
        signerLinked: \(signer.isSignerLinked)
        pairingPresent: \(signer.hasPairingFile)
        layoutModels:
        \(modelLines)
        """
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}
