import Foundation
import CSetupCore

@MainActor
final class SetupCoreService: ObservableObject {
    static let shared = SetupCoreService()

    @Published var appVersion: String = "0.4.2-beta.2"
    @Published var phones: [PhoneDTO] = []
    @Published var records: [DeviceRecordDTO] = []
    @Published var reminders: [ExpiryReminderDTO] = []
    @Published var backups: [LocalBackupDTO] = []
    @Published var account: AccountDTO = AccountDTO(signed_in: false, apple_id: nil)
    @Published var progressMessage: String = ""
    @Published var progressPercent: Double = 0
    @Published var isBusy: Bool = false
    @Published var lastErrorMessage: String?
    @Published var lastStatusMessage: String?
    @Published var pendingTwoFactor: TwoFactorEventDTO?
    @Published var pendingCertRevoke: CertRevokeEventDTO?
    @Published var desktopUpdate: DesktopSelfUpdateInfoDTO?
    @Published var desktopUpdateChecking: Bool = false
    @Published var desktopUpdateDownloading: Bool = false
    @Published var desktopUpdateProgress: Double = 0
    @Published var desktopUpdateStatus: String = ""

    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()
    private var initialized = false

    private init() {}

    func initialize() {
        guard !initialized else { return }
        let ok = setup_core_init({ _, eventNamePtr, payloadPtr in
            guard let eventNamePtr, let payloadPtr else { return }
            let eventName = String(cString: eventNamePtr)
            let payload = String(cString: payloadPtr)
            Task { @MainActor in
                SetupCoreService.shared.handleEvent(name: eventName, json: payload)
            }
        }, nil)
        initialized = ok
    }

    func shutdown() {
        guard initialized else { return }
        setup_core_shutdown()
        initialized = false
    }

    private func handleEvent(name: String, json: String) {
        guard let data = json.data(using: .utf8) else { return }
        switch name {
        case "progress":
            if let ev = try? decoder.decode(ProgressEventDTO.self, from: data) {
                progressMessage = ev.text
                progressPercent = Double(ev.pct)
            }
        case "desktop-update-progress":
            if let ev = try? decoder.decode(DesktopUpdateProgressEventDTO.self, from: data) {
                desktopUpdateProgress = Double(min(ev.percent, 100))
                desktopUpdateStatus = ev.message
                if ev.stage == "cancelled" || ev.stage == "error" {
                    desktopUpdateDownloading = false
                }
            }
        case "twofa-required":
            if let ev = try? decoder.decode(TwoFactorEventDTO.self, from: data) {
                pendingTwoFactor = ev
            }
        case "cert-revoke-required":
            if let ev = try? decoder.decode(CertRevokeEventDTO.self, from: data) {
                pendingCertRevoke = ev
            }
        case "auto-backup-updated":
            Task { await refreshBackups() }
        default:
            break
        }
    }

    private nonisolated func invokeRaw(method: String, argsJson: String) -> String {
        let ptr = method.withCString { mPtr in
            argsJson.withCString { aPtr in
                setup_core_invoke(mPtr, aPtr)
            }
        }
        guard let ptr else {
            return #"{"ok":false,"error":{"kind":"message","message":"setup_core returned null"}}"#
        }
        defer { setup_core_free_string(ptr) }
        return String(cString: ptr)
    }

    func invoke<T: Decodable>(_ method: String, args: [String: Any] = [:]) async throws -> T {
        initialize()
        let jsonData = try JSONSerialization.data(withJSONObject: args)
        let argsString = String(data: jsonData, encoding: .utf8) ?? "{}"
        let raw = await Task.detached(priority: .userInitiated) {
            self.invokeRaw(method: method, argsJson: argsString)
        }.value
        guard let data = raw.data(using: .utf8) else {
            throw NSError(domain: "MistakeBookSetup", code: -1, userInfo: [NSLocalizedDescriptionKey: "无效的 UTF-8 响应"])
        }
        let env = try decoder.decode(CoreEnvelope<T>.self, from: data)
        if !env.ok {
            throw env.error ?? CoreErrorPayload(kind: "message", message: "操作失败：\(method)")
        }
        guard let result = env.data else {
            throw NSError(domain: "MistakeBookSetup", code: -2, userInfo: [NSLocalizedDescriptionKey: "响应缺少 data 字段"])
        }
        return result
    }

    func invokeVoid(_ method: String, args: [String: Any] = [:]) async throws {
        initialize()
        let jsonData = try JSONSerialization.data(withJSONObject: args)
        let argsString = String(data: jsonData, encoding: .utf8) ?? "{}"
        let raw = await Task.detached(priority: .userInitiated) {
            self.invokeRaw(method: method, argsJson: argsString)
        }.value
        guard let data = raw.data(using: .utf8) else {
            throw NSError(domain: "MistakeBookSetup", code: -1, userInfo: [NSLocalizedDescriptionKey: "无效的 UTF-8 响应"])
        }
        let env = try decoder.decode(CoreEnvelope<EmptyData?>.self, from: data)
        if !env.ok {
            throw env.error ?? CoreErrorPayload(kind: "message", message: "操作失败：\(method)")
        }
    }

    func refreshAll() async {
        initialize()
        if let info: AppInfoDTO = try? await invoke("app_info") {
            appVersion = info.version
        }
        await refreshAccount()
        await refreshPhones()
        await refreshRecordsAndReminders()
        await refreshBackups()
    }

    func refreshAccount() async {
        if let acc: AccountDTO = try? await invoke("account") {
            account = acc
        }
    }

    func refreshPhones() async {
        do {
            phones = try await invoke("phones")
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func refreshRecordsAndReminders() async {
        if let recs: [DeviceRecordDTO] = try? await invoke("records") {
            records = recs
        }
        if let rems: [ExpiryReminderDTO] = try? await invoke("expiry_reminders") {
            reminders = rems
            ExpiryNotificationService.notifyDueDevices(rems)
        }
    }

    func refreshBackups() async {
        if let list: [LocalBackupDTO] = try? await invoke("list_local_backups") {
            backups = list
        }
    }

    func loadSettings() async -> AppSettingsDTO {
        if let s: AppSettingsDTO = try? await invoke("get_settings") {
            return s
        }
        return AppSettingsDTO(
            github_mirror: "",
            anisette_url: "https://ani.sidestore.io",
            update_channel: "snapshot",
            auto_check_updates: true,
            ignored_setup_version: nil,
            auto_backup_enabled: true,
            expiry_reminders_enabled: true,
            backdrop_mode: nil
        )
    }

    func saveSettings(_ settings: AppSettingsDTO) async throws {
        let data = try encoder.encode(settings)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        try await invokeVoid("update_settings", args: ["settings": obj])
    }

    func pairPhone(udid: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await invokeVoid("pair_phone", args: ["udid": udid])
            lastStatusMessage = "配对并信任成功！"
            await refreshPhones()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func signIn(appleId: String, password: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            account = try await invoke("sign_in", args: ["apple_id": appleId, "password": password])
            lastStatusMessage = "已登录 Apple 账户：\(account.apple_id ?? appleId)"
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func signOut() async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await invokeVoid("sign_out")
            account = AccountDTO(signed_in: false, apple_id: nil)
            lastStatusMessage = "已退出登录并清理临时密钥。"
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func submit2FA(nonce: UInt64, action: String, code: String? = nil) async {
        pendingTwoFactor = nil
        var args: [String: Any] = ["nonce": nonce, "action": action]
        if let code { args["code"] = code }
        try? await invokeVoid("submit_2fa", args: args)
    }

    func submitCertRevoke(nonce: UInt64, serials: [String]?) async {
        pendingCertRevoke = nil
        var args: [String: Any] = ["nonce": nonce]
        if let serials { args["serials"] = serials }
        try? await invokeVoid("submit_cert_revoke", args: args)
    }

    func install(udid: String?, localIpa: String?, preferWireless: Bool) async {
        isBusy = true
        progressPercent = 5
        progressMessage = preferWireless ? "正在通过 Wi-Fi 无线连接设备…" : "正在准备安装…"
        defer { isBusy = false }

        do {
            var args: [String: Any] = ["prefer_wireless": preferWireless]
            if let udid { args["udid"] = udid }
            if let localIpa { args["local_ipa"] = localIpa }
            let method = preferWireless ? "wireless_renew" : "install"
            let rec: DeviceRecordDTO = try await invoke(method, args: args)
            lastStatusMessage = "\(preferWireless ? "无线续签" : "安装")成功：\(rec.phone_name) (\(rec.release_tag))"
            await refreshRecordsAndReminders()
            await refreshPhones()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func injectPairing(udid: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            try await invokeVoid("inject_pairing_file", args: ["udid": udid])
            lastStatusMessage = "已注入本机续签凭证到沙盒。"
            await refreshRecordsAndReminders()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func copyPairingUrl(udid: String) async {
        do {
            try await invokeVoid("copy_pairing_scheme_url", args: ["udid": udid])
            lastStatusMessage = "已复制导入链接（60 秒后自动清空剪贴板）。"
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func forgetPhone(udid: String) async {
        try? await invokeVoid("forget_phone", args: ["udid": udid])
        await refreshRecordsAndReminders()
    }

    func pollAutoBackup() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let results: [AutoBackupPullResultDTO] = try await invoke("poll_auto_backup")
            let pulled = results.filter { $0.status == "pulled" }.count
            let upToDate = results.filter { $0.status == "up_to_date" }.count
            lastStatusMessage = "自动备份检查完成：新拉取 \(pulled) 份，已是最新 \(upToDate) 台。"
            await refreshBackups()
            await refreshRecordsAndReminders()
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func pushBackup(udid: String, backupPath: String) async {
        isBusy = true
        defer { isBusy = false }
        do {
            let res: PushRestoreResultDTO = try await invoke(
                "push_backup_to_device",
                args: ["udid": udid, "backup_path": backupPath]
            )
            lastStatusMessage = "已推送恢复包到 \(res.sandbox_path)。"
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    func checkDesktopSelfUpdate(channel: String? = nil) async {
        guard !desktopUpdateChecking && !desktopUpdateDownloading else { return }
        desktopUpdateChecking = true
        desktopUpdateStatus = "正在查询官方 GitHub Releases…"
        defer { desktopUpdateChecking = false }

        do {
            var args: [String: Any] = ["current_version": appVersion]
            if let channel { args["channel"] = channel }
            let info: DesktopSelfUpdateInfoDTO = try await invoke("check_desktop_self_update", args: args)
            desktopUpdate = info
            if info.has_update {
                desktopUpdateStatus = info.sha256_official
                    ? "发现新版本 \(info.tag)（通道：\(info.channel)）"
                    : "发现新版本 \(info.tag)，暂未获取到官方 SHA-256，请前往发布页查看。"
            } else if info.tag.isEmpty {
                desktopUpdateStatus = "当前通道（\(info.channel)）暂未发布可用的 macOS 安装包。"
            } else {
                desktopUpdateStatus = "已是最新版本（v\(info.current_version)，通道：\(info.channel)）。"
            }
        } catch {
            desktopUpdateStatus = "检查更新失败：\(error.localizedDescription)"
        }
    }

    func downloadAndInstallDesktopUpdate() async {
        guard !desktopUpdateDownloading, let info = desktopUpdate, info.has_update else { return }
        guard info.sha256_official, let sha256 = info.sha256, !sha256.isEmpty else {
            lastErrorMessage = "缺少官方 SHA-256 校验值，已拒绝下载。"
            desktopUpdateStatus = "缺少官方 SHA-256 校验值，已拒绝下载。"
            return
        }

        desktopUpdateDownloading = true
        desktopUpdateProgress = 0
        desktopUpdateStatus = "正在准备下载更新包…"

        do {
            let settings = await loadSettings()
            var args: [String: Any] = [
                "url": info.download_url,
                "expected_sha256": sha256,
                "dest_path": info.asset_name,
            ]
            if !settings.github_mirror.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                args["mirror"] = settings.github_mirror
            }
            let downloaded: DesktopUpdateDownloadResultDTO = try await invoke(
                "download_and_verify_desktop_update",
                args: args
            )
            desktopUpdateProgress = 100
            desktopUpdateStatus = "校验通过，正在挂载镜像并准备升级…"

            let dmgURL = URL(fileURLWithPath: downloaded.file_path)
            let outcome = try await Task.detached(priority: .userInitiated) {
                try DesktopUpdaterHelper.installFromVerifiedDmg(dmgURL: dmgURL)
            }.value

            switch outcome {
            case .replacedAndRelaunching:
                desktopUpdateStatus = "升级完成，正在重启应用…"
            case .openedDmgManually(let message):
                desktopUpdateStatus = message
                lastStatusMessage = message
            }
        } catch {
            desktopUpdateStatus = error.localizedDescription
            lastErrorMessage = error.localizedDescription
        }
        desktopUpdateDownloading = false
    }

    func cancelDesktopSelfUpdate() async {
        try? await invokeVoid("cancel_desktop_self_update")
        desktopUpdateDownloading = false
        desktopUpdateStatus = "已取消下载桌面端更新。"
    }

    func cleanupDesktopUpdateCache() async {
        let _: Int? = try? await invoke("cleanup_desktop_update_cache")
    }

    var earliestReminderText: String {
        guard let soonest = reminders.first else {
            return "暂无已签名设备"
        }
        if soonest.expired {
            return "\(soonest.phone_name) · 已过期"
        }
        if soonest.paid_team {
            return "\(soonest.phone_name) · 付费长期有效"
        }
        let days = soonest.hours_remaining / 24
        let remHours = soonest.hours_remaining % 24
        return "\(soonest.phone_name) · 剩 \(days) 天 \(remHours) 小时"
    }

    var latestBackupText: String {
        guard let latest = backups.first else {
            return "暂无自动备份"
        }
        let dt = Date(timeIntervalSince1970: TimeInterval(latest.created_at))
        let fmt = DateFormatter()
        fmt.dateFormat = "MM-dd HH:mm"
        return "\(latest.device_name) · \(fmt.string(from: dt))"
    }
}
