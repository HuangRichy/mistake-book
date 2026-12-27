import SwiftUI

struct DevicesView: View {
    @EnvironmentObject private var core: SetupCoreService

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("我的设备").font(.largeTitle.bold())
                Text("查看已签名设备的 7 天过期倒计时，支持 USB 与 Wi-Fi 无线一键续签及配对凭证注入。")
                    .foregroundStyle(.secondary)

                if core.records.isEmpty {
                    GroupBox {
                        Label("暂无已登记设备，请在「一键安装」完成首次安装。", systemImage: "iphone.slash")
                            .foregroundStyle(.secondary)
                            .padding(8)
                    }
                }

                ForEach(core.records) { rec in
                    let rem = core.reminders.first(where: { $0.udid == rec.udid })
                    let live = core.phones.first(where: { $0.udid == rec.udid })
                    GroupBox("\(rec.phone_name) · iOS \(rec.ios)") {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("版本：\(rec.release_tag) · 连接：\(live?.connection ?? rec.last_connection ?? "离线") · \(rec.pairing_injected ? "已注入续签凭证" : "未注入凭证")")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                            Text(expiryLabel(rem))
                                .foregroundStyle(rem?.due_soon == true ? .orange : .primary)
                            if let ts = rec.last_backup_at {
                                Text("最近自动备份：\(formatDate(ts))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            HStack(spacing: 10) {
                                Button("Wi-Fi 无线续签") {
                                    Task { await core.install(udid: rec.udid, localIpa: nil, preferWireless: true) }
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled(!core.account.signed_in || core.isBusy)

                                Button("注入配对凭证") {
                                    Task { await core.injectPairing(udid: rec.udid) }
                                }
                                .disabled(core.isBusy)

                                Button("复制导入链接") {
                                    Task { await core.copyPairingUrl(udid: rec.udid) }
                                }

                                Button("移除记录", role: .destructive) {
                                    Task { await core.forgetPhone(udid: rec.udid) }
                                }
                            }
                        }
                        .padding(6)
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 780, alignment: .leading)
        }
    }

    private func expiryLabel(_ rem: ExpiryReminderDTO?) -> String {
        guard let rem else { return "有效期未知" }
        if rem.expired { return "签名已过期，请立即续签" }
        if rem.paid_team { return "付费开发者证书（长期有效）" }
        if rem.due_soon { return "即将过期：约剩 \(rem.hours_remaining) 小时" }
        return "剩余有效期：约 \(rem.hours_remaining / 24) 天 \(rem.hours_remaining % 24) 小时"
    }

    private func formatDate(_ ts: Int64) -> String {
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyy-MM-dd HH:mm"
        return fmt.string(from: Date(timeIntervalSince1970: TimeInterval(ts)))
    }
}
