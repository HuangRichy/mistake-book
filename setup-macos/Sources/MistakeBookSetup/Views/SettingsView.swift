import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var core: SetupCoreService
    @State private var settings = AppSettingsDTO(
        github_mirror: "",
        anisette_url: "https://ani.sidestore.io",
        update_channel: "snapshot",
        auto_check_updates: true,
        ignored_setup_version: nil,
        auto_backup_enabled: true,
        expiry_reminders_enabled: true,
        backdrop_mode: nil
    )
    @State private var savedBanner: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("设置").font(.largeTitle.bold())

                if let banner = savedBanner {
                    StatusBannerView(text: banner, isError: false) { savedBanner = nil }
                }

                GroupBox("网络与更新通道") {
                    VStack(alignment: .leading, spacing: 12) {
                        TextField("GitHub HTTPS 加速镜像（留空直连官方）", text: $settings.github_mirror)
                            .textFieldStyle(.roundedBorder)
                        TextField("Anisette v3 服务器地址", text: $settings.anisette_url)
                            .textFieldStyle(.roundedBorder)
                        Picker("更新通道", selection: $settings.update_channel) {
                            Text("正式稳定版 (stable)").tag("stable")
                            Text("预览测试版 (snapshot / beta)").tag("snapshot")
                        }
                        Toggle("启动时自动检查更新", isOn: $settings.auto_check_updates)
                    }
                    .padding(6)
                }

                GroupBox("自动备份与提醒") {
                    VStack(alignment: .leading, spacing: 12) {
                        Toggle("连接设备时静默拉取自动备份（每设备滚动保留 10 份）", isOn: $settings.auto_backup_enabled)
                        Toggle("证书到期前 24 小时发送系统通知提醒", isOn: $settings.expiry_reminders_enabled)
                    }
                    .padding(6)
                }

                Button("保存设置") {
                    Task {
                        do {
                            try await core.saveSettings(settings)
                            savedBanner = "设置已保存并刷新版本缓存。"
                        } catch {
                            core.lastErrorMessage = error.localizedDescription
                        }
                    }
                }
                .buttonStyle(.borderedProminent)

                GroupBox("桌面端版本与自动更新") {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 12) {
                            Text("当前版本：v\(core.appVersion)")
                                .font(.headline)
                            Button("检查桌面端更新") {
                                Task {
                                    await core.checkDesktopSelfUpdate(channel: settings.update_channel)
                                }
                            }
                            .disabled(core.desktopUpdateChecking || core.desktopUpdateDownloading)

                            if core.desktopUpdateChecking {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }

                        if !core.desktopUpdateStatus.isEmpty {
                            Text(core.desktopUpdateStatus)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }

                        if let update = core.desktopUpdate, update.has_update {
                            Divider()

                            Text(
                                update.size_bytes > 0
                                    ? "\(update.asset_name)（约 \(String(format: "%.1f", Double(update.size_bytes) / (1024.0 * 1024.0))) MB）"
                                    : update.asset_name
                            )
                            .font(.subheadline.weight(.semibold))

                            if !update.release_notes.isEmpty {
                                Text(update.release_notes)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(8)
                                    .textSelection(.enabled)
                            }

                            if update.sha256_official, let sha = update.sha256, !sha.isEmpty {
                                Text("官方 SHA-256：\(sha)")
                                    .font(.system(.caption2, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            } else {
                                Text("警告：暂未从官方 GitHub 获取到 SHA-256 校验值，已禁用一键更新。")
                                    .font(.caption)
                                    .foregroundStyle(.orange)
                            }

                            if core.desktopUpdateDownloading {
                                ProgressView(value: core.desktopUpdateProgress, total: 100)
                                Text("\(Int(core.desktopUpdateProgress))% · \(core.desktopUpdateStatus)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            HStack(spacing: 10) {
                                Button("下载并安装更新") {
                                    Task {
                                        await core.downloadAndInstallDesktopUpdate()
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled(
                                    core.desktopUpdateDownloading ||
                                    !update.sha256_official ||
                                    (update.sha256 ?? "").isEmpty
                                )

                                if core.desktopUpdateDownloading {
                                    Button("取消下载") {
                                        Task {
                                            await core.cancelDesktopSelfUpdate()
                                        }
                                    }
                                }
                            }
                        }
                    }
                    .padding(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(24)
            .frame(maxWidth: 720, alignment: .leading)
        }
        .task {
            settings = await core.loadSettings()
        }
    }
}
