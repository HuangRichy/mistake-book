import SwiftUI

struct ContentView: View {
    @EnvironmentObject private var core: SetupCoreService
    @Binding var selectedSection: SidebarSection?
    @State private var twoFactorCode: String = ""
    @State private var selectedCertSerials: Set<String> = []

    var body: some View {
        NavigationSplitView {
            List(SidebarSection.allCases, selection: $selectedSection) { section in
                Label(section.rawValue, systemImage: section.systemImage)
                    .tag(section)
            }
            .listStyle(.sidebar)
            .navigationSplitViewColumnWidth(min: 180, ideal: 210, max: 260)
        } detail: {
            Group {
                switch selectedSection ?? .install {
                case .install:
                    InstallView()
                case .devices:
                    DevicesView()
                case .backups:
                    BackupsView()
                case .settings:
                    SettingsView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                Text("v\(core.appVersion)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await core.refreshAll() }
                } label: {
                    Label("刷新", systemImage: "arrow.clockwise")
                }
                .help("刷新设备、签名状态与备份 (⌘R)")
                .disabled(core.isBusy)
            }
        }
        .sheet(item: $core.pendingTwoFactor) { event in
            VStack(alignment: .leading, spacing: 14) {
                Text("Apple ID 双重认证").font(.title3.bold())
                Text(event.hint).foregroundStyle(.secondary)
                if let err = event.last_error, !err.isEmpty {
                    Text(err).foregroundStyle(.red).font(.callout)
                }
                TextField("6 位验证码", text: $twoFactorCode)
                    .textFieldStyle(.roundedBorder)
                HStack {
                    Button("取消") {
                        let code = ""
                        twoFactorCode = code
                        Task { await core.submit2FA(nonce: event.nonce, action: "cancel") }
                    }
                    Spacer()
                    Button("重新发送") {
                        Task { await core.submit2FA(nonce: event.nonce, action: "resend") }
                    }
                    Button("验证") {
                        let submitted = twoFactorCode.trimmingCharacters(in: .whitespacesAndNewlines)
                        twoFactorCode = ""
                        Task { await core.submit2FA(nonce: event.nonce, action: "submit", code: submitted) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            .padding(20)
            .frame(width: 380)
        }
        .sheet(item: $core.pendingCertRevoke) { event in
            VStack(alignment: .leading, spacing: 14) {
                Text("确认撤销旧开发证书").font(.title3.bold())
                Text("该 Apple ID 开发证书已达上限（最多 2 个）。请勾选要撤销的旧证书：")
                    .foregroundStyle(.secondary)
                List(event.certs) { cert in
                    Toggle(isOn: Binding(
                        get: { selectedCertSerials.contains(cert.serial_number) },
                        set: { checked in
                            if checked {
                                selectedCertSerials.insert(cert.serial_number)
                            } else {
                                selectedCertSerials.remove(cert.serial_number)
                            }
                        }
                    )) {
                        VStack(alignment: .leading) {
                            Text(cert.name).fontWeight(.medium)
                            Text("\(cert.machine_name) · \(cert.expiration_date)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(height: 160)
                HStack {
                    Button("取消安装") {
                        selectedCertSerials.removeAll()
                        Task { await core.submitCertRevoke(nonce: event.nonce, serials: nil) }
                    }
                    Spacer()
                    Button("撤销所选并继续") {
                        let list = Array(selectedCertSerials)
                        selectedCertSerials.removeAll()
                        Task { await core.submitCertRevoke(nonce: event.nonce, serials: list.isEmpty ? nil : list) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            .padding(20)
            .frame(width: 440)
        }
    }
}
