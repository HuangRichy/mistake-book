import SwiftUI

@main
struct MistakeBookSetupApp: App {
    @StateObject private var core = SetupCoreService.shared
    @State private var selectedSection: SidebarSection? = .install

    init() {
        ExpiryNotificationService.requestPermission()
    }

    var body: some Scene {
        WindowGroup("错题本安装助手 · MistakeBook Setup") {
            ContentView(selectedSection: $selectedSection)
                .environmentObject(core)
                .frame(minWidth: 860, minHeight: 600)
                .task {
                    await core.refreshAll()
                    await core.cleanupDesktopUpdateCache()
                    let settings = await core.loadSettings()
                    if settings.auto_check_updates {
                        await core.checkDesktopSelfUpdate(channel: settings.update_channel)
                    }
                    await core.pollAutoBackup()
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                    core.shutdown()
                }
        }
        .windowStyle(.titleBar)
        .windowToolbarStyle(.unified)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("设置…") {
                    selectedSection = .settings
                }
                .keyboardShortcut(",", modifiers: .command)
            }
            CommandGroup(after: .toolbar) {
                Button("刷新设备与备份") {
                    Task { await core.refreshAll() }
                }
                .keyboardShortcut("r", modifiers: .command)
            }
        }

        MenuBarExtra("错题本助手", systemImage: "book.closed.fill") {
            VStack(alignment: .leading, spacing: 6) {
                Text("错题本安装助手 v\(core.appVersion)")
                    .font(.headline)
                if let update = core.desktopUpdate, update.has_update {
                    Divider()
                    Text("发现桌面端新版本 \(update.tag)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.blue)
                    Button("前往更新") {
                        selectedSection = .settings
                        NSApp.activate(ignoringOtherApps: true)
                    }
                }
                Divider()
                Text("续签倒计时：\(core.earliestReminderText)")
                    .font(.subheadline)
                Text("最近备份：\(core.latestBackupText)")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Divider()
                Button("一键 Wi-Fi 无线续签") {
                    Task {
                        let targetUdid = core.phones.first?.udid ?? core.records.first?.udid
                        await core.install(udid: targetUdid, localIpa: nil, preferWireless: true)
                    }
                }
                .disabled(core.isBusy || !core.account.signed_in)

                Button("立即检查自动备份") {
                    Task { await core.pollAutoBackup() }
                }
                .disabled(core.isBusy)

                Button("刷新状态") {
                    Task { await core.refreshAll() }
                }
                Divider()
                Button("打开主窗口") {
                    NSApp.activate(ignoringOtherApps: true)
                }
                Button("退出") {
                    core.shutdown()
                    NSApp.terminate(nil)
                }
                .keyboardShortcut("q", modifiers: .command)
            }
            .padding(8)
        }
    }
}
