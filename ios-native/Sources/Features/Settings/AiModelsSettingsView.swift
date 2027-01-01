import SwiftUI

/// AI model configuration with Gemini (`defaultGeminiModel()`), Gemma 4 catalog (`listGemma4Models()`),
/// OpenAI-compatible protocol toggle, and Keychain-only API key management.
struct AiModelsSettingsView: View {
    @AppStorage(SettingsPreferenceKeys.useOpenAICompatible)
    private var useOpenAICompatible: Bool = false
    @AppStorage(SettingsPreferenceKeys.geminiModelId)
    private var geminiModelId: String = ""
    @AppStorage(SettingsPreferenceKeys.gemma4ModelId)
    private var selectedGemma4Id: String = "gemma-4-e4b"
    @AppStorage(SettingsPreferenceKeys.openaiBaseURL)
    private var openaiBaseURL: String = "https://api.openai.com/v1"
    @AppStorage(SettingsPreferenceKeys.openaiModelId)
    private var openaiModelId: String = "gpt-4o-mini"

    @State private var apiKeyInput: String = ""
    @State private var hasSavedGeminiKey: Bool = false
    @State private var hasSavedOpenAIKey: Bool = false
    @State private var testStatus: (ok: Bool, message: String)?
    @State private var isTesting = false
    @State private var gemma4Catalog: [Gemma4ModelSpec] = []

    private var activeKeyType: KeychainVault.SecretKey {
        useOpenAICompatible ? .openaiApiKey : .geminiApiKey
    }

    private var activeKeySaved: Bool {
        useOpenAICompatible ? hasSavedOpenAIKey : hasSavedGeminiKey
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Protocol Switch
                SettingsGroupCard(title: "识别协议") {
                    VStack(alignment: .leading, spacing: 12) {
                        Picker("接口协议", selection: $useOpenAICompatible) {
                            Text("Google Gemini").tag(false)
                            Text("OpenAI 兼容").tag(true)
                        }
                        .pickerStyle(.segmented)
                        .onChange(of: useOpenAICompatible) { _, _ in
                            apiKeyInput = ""
                            testStatus = nil
                        }

                        if useOpenAICompatible {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("自定义 Base URL")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                TextField("https://api.openai.com/v1", text: $openaiBaseURL)
                                    .font(.subheadline.monospaced())
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 10)
                                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                            }

                            VStack(alignment: .leading, spacing: 6) {
                                Text("模型名称")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                TextField("gpt-4o-mini", text: $openaiModelId)
                                    .font(.subheadline.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 10)
                                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Gemini 模型")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                TextField(defaultGeminiModel(), text: $geminiModelId)
                                    .font(.subheadline.monospaced())
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 10)
                                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                                HStack {
                                    Text("默认推荐：\(defaultGeminiModel())")
                                        .font(.caption)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                    Spacer()
                                    Button("恢复默认") {
                                        geminiModelId = defaultGeminiModel()
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.accentBlue)
                                }
                            }
                        }
                    }
                    .padding(14)
                }

                // Keychain API Key Card
                SettingsGroupCard(title: "API Key（仅保存在系统钥匙串）") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Image(systemName: activeKeySaved ? "lock.shield.fill" : "key")
                                .foregroundStyle(activeKeySaved ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                            Text(activeKeySaved ? "已安全保存（隐藏显示）" : "尚未保存 API Key")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Spacer()
                            if activeKeySaved {
                                Button("清除", role: .destructive) {
                                    _ = KeychainVault.shared.delete(activeKeyType)
                                    refreshKeychainStatus()
                                    testStatus = nil
                                }
                                .font(.footnote.weight(.medium))
                            }
                        }

                        SecureField(
                            activeKeySaved ? "输入新密钥以覆盖已保存内容" : "粘贴 API Key",
                            text: $apiKeyInput
                        )
                        .font(.subheadline.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                        HStack(spacing: 10) {
                            Button {
                                saveAPIKey()
                            } label: {
                                Text("保存到钥匙串")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 11)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                                  ? QuietGlassColors.accentBlue.opacity(0.45)
                                                  : QuietGlassColors.accentBlue)
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                            Button {
                                Task { await testConfiguration() }
                            } label: {
                                HStack(spacing: 6) {
                                    if isTesting {
                                        ProgressView()
                                            .controlSize(.small)
                                    }
                                    Text(isTesting ? "校验中…" : "测试状态")
                                        .font(.subheadline.weight(.medium))
                                }
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 11)
                                .background(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(QuietGlassColors.noteSurface)
                                )
                            }
                            .buttonStyle(.plain)
                            .disabled(isTesting)
                        }

                        if let testStatus {
                            HStack(spacing: 8) {
                                Image(systemName: testStatus.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                    .foregroundStyle(testStatus.ok ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                                Text(testStatus.message)
                                    .font(.footnote)
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(testStatus.ok ? QuietGlassColors.success.opacity(0.10) : QuietGlassColors.amberBannerBg)
                            )
                        }
                    }
                    .padding(14)
                }
                SettingsSectionFooter(text: "API Key 永不写入 UserDefaults、SQLite 或日志，也不会在保存后以明文回显。")

                // Gemma 4 Catalog
                SettingsGroupCard(title: "Gemma 4 端侧模型目录") {
                    ForEach(Array(gemma4Catalog.enumerated()), id: \.element.modelId) { index, spec in
                        if index > 0 {
                            SettingsRowDivider(leadingInset: 14)
                        }
                        Button {
                            selectedGemma4Id = spec.modelId
                        } label: {
                            HStack(alignment: .top, spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(spec.displayName)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(QuietGlassColors.inkPrimary)
                                        if spec.supportsVision {
                                            Text("视觉")
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(QuietGlassColors.accentBlue)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                                        }
                                    }
                                    Text("\(spec.totalParams) · 推荐 \(spec.recommendedRamGb) GB RAM · \(spec.contextWindowTokens / 1024)K 上下文")
                                        .font(.caption)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                    Text(spec.guidance)
                                        .font(.caption2)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                }
                                Spacer(minLength: 8)
                                if selectedGemma4Id == spec.modelId {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(QuietGlassColors.accentBlue)
                                } else {
                                    Image(systemName: "circle")
                                        .foregroundStyle(QuietGlassColors.inkSecondary.opacity(0.45))
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle("AI 模型")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            if geminiModelId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                geminiModelId = defaultGeminiModel()
            }
            gemma4Catalog = listGemma4Models()
            refreshKeychainStatus()
        }
    }

    private func refreshKeychainStatus() {
        hasSavedGeminiKey = KeychainVault.shared.has(.geminiApiKey)
        hasSavedOpenAIKey = KeychainVault.shared.has(.openaiApiKey)
    }

    private func saveAPIKey() {
        let trimmed = apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let ok = KeychainVault.shared.set(trimmed, for: activeKeyType)
        apiKeyInput = ""
        refreshKeychainStatus()
        testStatus = ok
            ? (true, "密钥已存入系统钥匙串。")
            : (false, "写入钥匙串失败，请确认设备已解锁。")
    }

    private func testConfiguration() async {
        isTesting = true
        defer { isTesting = false }

        guard activeKeySaved else {
            testStatus = (false, "请先保存 API Key 再进行测试。")
            return
        }

        if useOpenAICompatible {
            let trimmedURL = openaiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let url = URL(string: trimmedURL),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "https" else {
                testStatus = (false, "Base URL 必须是有效的 HTTPS 地址。")
                return
            }
        }

        // Verify vault secret readability without exposing plaintext to UI.
        guard let key = KeychainVault.shared.get(activeKeyType), !key.isEmpty else {
            testStatus = (false, "无法从钥匙串读取密钥，请重新保存。")
            return
        }
        let targetModel = useOpenAICompatible ? openaiModelId : (geminiModelId.isEmpty ? defaultGeminiModel() : geminiModelId)
        testStatus = (true, "配置就绪：\(targetModel) · 钥匙串密钥可读（长度 \(key.count)）。")
    }
}
