import SwiftUI
import UIKit

/// Native SwiftUI Diagnostics & 4-tier ONNX layout model manager using `Form`,
/// `LabeledContent`, and native bordered system buttons.
/// Includes `preferredLanguages` and `resolvedLocale` in the zero-secret summary for device debugging.
struct DiagnosticsSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @State private var layoutModels = LayoutModelManager.shared
    @State private var core = MistakeCoreService.shared
    @State private var signer = IosSignerService.shared
    @State private var actionMessage: String?
    @State private var didCopySummary = false

    var body: some View {
        Form {
            Section(l10n.t("diag.runtime_header")) {
                LabeledContent(l10n.t("diag.app_version")) {
                    Text("v\(IosSignerService.currentAppVersion)")
                        .monospacedDigit()
                }
                LabeledContent(l10n.t("diag.core_version")) {
                    Text(coreVersion())
                        .monospacedDigit()
                }
                LabeledContent(l10n.t("diag.os_version")) {
                    Text("\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)")
                        .monospacedDigit()
                }
                LabeledContent(l10n.t("diag.device_model")) {
                    Text(UIDevice.current.model)
                }
                LabeledContent(l10n.t("diag.signer_link")) {
                    Text(signer.isSignerLinked ? l10n.t("diag.linked") : l10n.t("diag.unlinked"))
                }
                LabeledContent(l10n.t("diag.local_counts")) {
                    Text("\(core.questions.count) / \(core.folders.count)")
                        .monospacedDigit()
                }
            }

            Section {
                ForEach(LayoutModelManager.ModelTier.allCases) { tier in
                    modelRow(for: tier)
                }
            } header: {
                Text(l10n.t("diag.layout_header"))
            } footer: {
                Text(l10n.t("diag.layout_footer"))
            }

            if let errorText = layoutModels.lastError ?? actionMessage {
                Section {
                    Label(errorText, systemImage: "info.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(.primary)
                }
            }

            Section(l10n.t("diag.summary_header")) {
                Text(diagnosticSummaryText)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    UIPasteboard.general.string = diagnosticSummaryText
                    didCopySummary = true
                } label: {
                    Label(
                        didCopySummary ? l10n.t("diag.copied_summary") : l10n.t("diag.copy_summary"),
                        systemImage: didCopySummary ? "checkmark" : "doc.on.doc"
                    )
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
        }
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

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(tier.displayName)
                    .font(.subheadline.weight(.semibold))
                if isSelected {
                    Text(l10n.t("diag.in_use"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color(uiColor: .systemBlue))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color(uiColor: .systemBlue).opacity(0.12)))
                }
                Spacer()
            }

            HStack(spacing: 6) {
                Text(l10n.format("diag.input_size", tier.inputSize, tier.inputSize))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("·")
                    .foregroundStyle(.secondary)
                Text(formatBytes(diskBytes ?? tier.expectedBytes))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            if downloaded {
                Label(
                    l10n.format("diag.sha_verified", String(tier.sha256.prefix(12))),
                    systemImage: "checkmark.seal.fill"
                )
                .font(.caption2.monospaced())
                .foregroundStyle(Color(uiColor: .systemGreen))
            }

            if downloading {
                VStack(alignment: .leading, spacing: 4) {
                    ProgressView(value: min(max(progress, 0), 1))
                    Text(l10n.format("diag.downloading_pct", Int((progress * 100).rounded())))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 8) {
                if !isSelected {
                    Button(l10n.t("diag.set_active")) {
                        layoutModels.selectedTier = tier
                        actionMessage = l10n.format("diag.set_active_done", tier.shortName)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                if downloaded {
                    Button(l10n.t("common.delete"), role: .destructive) {
                        do {
                            try layoutModels.delete(tier: tier)
                            actionMessage = l10n.format("diag.deleted_done", tier.shortName)
                        } catch {
                            actionMessage = error.localizedDescription
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                } else {
                    Button(downloading ? l10n.t("diag.downloading") : l10n.t("diag.download_model")) {
                        Task {
                            do {
                                try await layoutModels.download(tier: tier)
                                actionMessage = l10n.format("diag.download_done", tier.shortName)
                            } catch {
                                actionMessage = error.localizedDescription
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(downloading)
                }
            }
        }
        .padding(.vertical, 4)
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
        localePref: \(l10n.preference)
        resolvedLocale: \(l10n.languageCode)
        preferredLanguages: \(Locale.preferredLanguages.joined(separator: ", "))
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
