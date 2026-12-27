import SwiftUI
import AppKit

struct InstallView: View {
    @EnvironmentObject private var core: SetupCoreService
    @State private var selectedUdid: String = ""
    @State private var appleId: String = ""
    @State private var password: String = ""
    @State private var localIpaPath: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("一键安装「错题本」").font(.largeTitle.bold())
                Text("通过个人免费 Apple ID 自签名并安装到 iPhone，自动注入配对凭证并支持 Wi-Fi 无线续签。")
                    .foregroundStyle(.secondary)

                if let err = core.lastErrorMessage {
                    StatusBannerView(text: err, isError: true) { core.lastErrorMessage = nil }
                } else if let ok = core.lastStatusMessage {
                    StatusBannerView(text: ok, isError: false) { core.lastStatusMessage = nil }
                }

                GroupBox("第 1 步 · 选择 iPhone（支持 USB 与 Wi-Fi）") {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Picker("目标设备", selection: $selectedUdid) {
                                ForEach(core.phones) { phone in
                                    let status = phone.locked ? "锁屏" : (phone.paired ? "已配对" : "未信任")
                                    Text("\(phone.name) · iOS \(phone.ios) · \(phone.connection) (\(status))")
                                        .tag(phone.udid)
                                }
                            }
                            .labelsHidden()
                            Button("刷新") { Task { await core.refreshPhones() } }
                            Button("配对并信任") {
                                guard !selectedUdid.isEmpty else { return }
                                Task { await core.pairPhone(udid: selectedUdid) }
                            }
                            .disabled(selectedUdid.isEmpty || core.isBusy)
                        }
                        if core.phones.isEmpty {
                            Text("暂未检测到 iPhone。请通过 USB 连接，或确保已配对设备位于同一 Wi-Fi。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(6)
                }

                GroupBox("第 2 步 · 登录个人 Apple 账户") {
                    VStack(alignment: .leading, spacing: 10) {
                        if core.account.signed_in {
                            HStack {
                                Label("已登录：\(core.account.apple_id ?? "")", systemImage: "checkmark.seal.fill")
                                    .foregroundStyle(.green)
                                Spacer()
                                Button("退出登录") { Task { await core.signOut() } }
                            }
                        } else {
                            TextField("Apple ID 邮箱", text: $appleId)
                                .textFieldStyle(.roundedBorder)
                            SecureField("密码（仅直连苹果官方服务器）", text: $password)
                                .textFieldStyle(.roundedBorder)
                            Button("登录 Apple 账户") {
                                let pw = password
                                password = ""
                                Task { await core.signIn(appleId: appleId, password: pw) }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(appleId.isEmpty || password.isEmpty || core.isBusy)
                        }
                    }
                    .padding(6)
                }

                GroupBox("第 3 步 · 下载并自签名安装") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Button("选择本地 .ipa（可选）") { chooseLocalIpa() }
                            Text(localIpaPath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "默认：从 GitHub 官方源拉取最新版并校验 SHA-256")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        HStack(spacing: 12) {
                            Button("一键安装到 iPhone") {
                                Task {
                                    await core.install(
                                        udid: selectedUdid.isEmpty ? nil : selectedUdid,
                                        localIpa: localIpaPath,
                                        preferWireless: false
                                    )
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(!core.account.signed_in || core.isBusy)

                            Button("Wi-Fi 无线续签") {
                                Task {
                                    await core.install(
                                        udid: selectedUdid.isEmpty ? nil : selectedUdid,
                                        localIpa: nil,
                                        preferWireless: true
                                    )
                                }
                            }
                            .disabled(!core.account.signed_in || core.isBusy)

                            if core.isBusy {
                                ProgressView().controlSize(.small)
                            }
                        }
                        if core.progressPercent > 0 {
                            ProgressView(value: core.progressPercent, total: 100)
                            Text(core.progressMessage)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(6)
                }
            }
            .padding(24)
            .frame(maxWidth: 760, alignment: .leading)
        }
        .onChange(of: core.phones) { phones in
            if selectedUdid.isEmpty, let first = phones.first {
                selectedUdid = first.udid
            }
        }
        .onAppear {
            if selectedUdid.isEmpty, let first = core.phones.first {
                selectedUdid = first.udid
            }
        }
    }

    private func chooseLocalIpa() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = []
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        if panel.runModal() == .OK, let url = panel.url, url.pathExtension.lowercased() == "ipa" {
            localIpaPath = url.path
        }
    }
}

struct StatusBannerView: View {
    let text: String
    let isError: Bool
    let onDismiss: () -> Void

    var body: some View {
        HStack {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(isError ? .red : .green)
            Text(text).font(.callout)
            Spacer()
            Button { onDismiss() } label: { Image(systemName: "xmark") }
                .buttonStyle(.borderless)
        }
        .padding(10)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 8))
    }
}
