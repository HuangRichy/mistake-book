import SwiftUI
import UIKit

/// Diagnostics info, 4-tier ONNX layout model manager, and zero-secret log summary.
struct DiagnosticsSettingsView: View {
    @State private var layoutModels = LayoutModelManager.shared
    @State private var core = MistakeCoreService.shared
    @State private var signer = IosSignerService.shared
    @State private var actionMessage: String?
    @State private var didCopySummary = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Runtime Info
                SettingsGroupCard(title: "运行环境") {
                    VStack(spacing: 10) {
                        infoRow(label: "应用版本", value: "v\(IosSignerService.currentAppVersion)")
                        infoRow(label: "Rust 核心版本", value: coreVersion())
                        infoRow(label: "iOS 系统版本", value: "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)")
                        infoRow(label: "设备型号", value: UIDevice.current.model)
                        infoRow(label: "签名核心链接", value: signer.isSignerLinked ? "已链接" : "未链接")
                        infoRow(label: "本地题目 / 文件夹", value: "\(core.questions.count) / \(core.folders.count)")
                    }
                    .padding(14)
                }

                // 4-Tier ONNX Layout Model Manager
                SettingsGroupCard(title: "离线版面分析模型（PP-DocLayout ONNX）") {
                    VStack(spacing: 0) {
                        ForEach(Array(LayoutModelManager.ModelTier.allCases.enumerated()), id: \.element.id) { index, tier in
                            if index > 0 {
                                SettingsRowDivider(leadingInset: 14)
                            }
                            modelRow(for: tier)
                        }
                    }
                }
                SettingsSectionFooter(text: "模型下载自 Hugging Face（含 HF-Mirror 备选），落盘前强制执行 HTTPS 与 SHA-256 校验。未下载时自动使用 Apple Vision 降级分题。")

                if let errorText = layoutModels.lastError ?? actionMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(QuietGlassColors.accentBlue)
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
                SettingsGroupCard(title: "诊断摘要（不含任何密钥或凭证）") {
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
                                Text(didCopySummary ? "已复制诊断摘要" : "复制摘要")
                                    .font(.subheadline.weight(.medium))
                            }
                            .foregroundStyle(QuietGlassColors.accentBlue)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.accentBlueSoft)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(14)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle("高级与诊断")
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
                            Text("当前使用")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(QuietGlassColors.accentBlue)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                        }
                    }

                    HStack(spacing: 8) {
                        Text("输入 \(tier.inputSize)×\(tier.inputSize)")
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
                            Text("SHA-256 已校验 · \(String(tier.sha256.prefix(12)))…")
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
                    Text("下载中 \(Int((progress * 100).rounded()))%")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }

            HStack(spacing: 8) {
                if !isSelected {
                    Button {
                        layoutModels.selectedTier = tier
                        actionMessage = "已将 \(tier.shortName) 设为当前版面模型。"
                    } label: {
                        Text("设为主力")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(QuietGlassColors.noteSurface))
                    }
                    .buttonStyle(.plain)
                }

                if downloaded {
                    Button(role: .destructive) {
                        do {
                            try layoutModels.delete(tier: tier)
                            actionMessage = "已删除 \(tier.shortName) 模型文件。"
                        } catch {
                            actionMessage = error.localizedDescription
                        }
                    } label: {
                        Text("删除")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(QuietGlassColors.danger)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(QuietGlassColors.dangerSoft))
                    }
                    .buttonStyle(.plain)
                } else {
                    Button {
                        Task {
                            do {
                                try await layoutModels.download(tier: tier)
                                actionMessage = "\(tier.shortName) 下载并校验完成。"
                            } catch {
                                actionMessage = error.localizedDescription
                            }
                        }
                    } label: {
                        Text(downloading ? "下载中…" : "下载模型")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(downloading ? QuietGlassColors.accentBlue.opacity(0.5) : QuietGlassColors.accentBlue)
                            )
                    }
                    .buttonStyle(.plain)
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
