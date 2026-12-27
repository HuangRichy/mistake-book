import SwiftUI

struct BackupsView: View {
    @EnvironmentObject private var core: SetupCoreService
    @State private var targetUdid: String = ""
    @State private var pendingRestore: LocalBackupDTO?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("自动备份").font(.largeTitle.bold())
                    Spacer()
                    Button("立即静默拉取") { Task { await core.pollAutoBackup() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(core.isBusy)
                }

                Text("自动读取 /Documents/AutoBackup/backup-meta.json（缺失容器或 LiveContainer 环境完全静默跳过）。校验 SHA-256 后归档至 Documents/MistakeBook Backups/<设备名>/，每台设备滚动保留最近 10 份。")
                    .foregroundStyle(.secondary)

                if !core.phones.isEmpty {
                    Picker("推送恢复目标设备", selection: $targetUdid) {
                        ForEach(core.phones) { phone in
                            Text("\(phone.name) (\(phone.connection))").tag(phone.udid)
                        }
                    }
                    .frame(maxWidth: 400)
                }

                if core.backups.isEmpty {
                    GroupBox {
                        Label("暂无本地自动备份记录", systemImage: "tray")
                            .foregroundStyle(.secondary)
                            .padding(8)
                    }
                } else {
                    ForEach(core.backups) { entry in
                        GroupBox("\(entry.device_name) · \(formatDate(entry.created_at))") {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("\(entry.file_name) · \(String(format: "%.2f", Double(entry.size) / 1_048_576.0)) MB · SHA-256: \(entry.sha256.prefix(12))…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                if let count = entry.question_count {
                                    Text("错题数量：\(count) 条 · App 版本：\(entry.app_version ?? "未知")")
                                        .font(.callout)
                                }
                                Button("推送恢复到手机 (pending-restore.zip)") {
                                    pendingRestore = entry
                                }
                                .disabled(core.phones.isEmpty || core.isBusy)
                            }
                            .padding(6)
                        }
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 780, alignment: .leading)
        }
        .onAppear {
            if targetUdid.isEmpty, let first = core.phones.first {
                targetUdid = first.udid
            }
        }
        .confirmationDialog(
            "确认推送恢复包",
            isPresented: Binding(get: { pendingRestore != nil }, set: { if !$0 { pendingRestore = nil } }),
            titleVisibility: .visible
        ) {
            Button("确认推送") {
                if let entry = pendingRestore {
                    let udid = targetUdid.isEmpty ? (core.phones.first?.udid ?? "") : targetUdid
                    pendingRestore = nil
                    guard !udid.isEmpty else { return }
                    Task { await core.pushBackup(udid: udid, backupPath: entry.path) }
                }
            }
            Button("取消", role: .cancel) { pendingRestore = nil }
        } message: {
            Text("将原子写入目标设备的 /Documents/AutoBackup/pending-restore.zip，打开手机端「错题本」即可恢复。")
        }
    }

    private func formatDate(_ ts: Int64) -> String {
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyy-MM-dd HH:mm:ss"
        return fmt.string(from: Date(timeIntervalSince1970: TimeInterval(ts)))
    }
}
