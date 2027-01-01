import SwiftUI

/// Native SwiftUI AI Models settings subpage using `Form`, segmented `Picker`,
/// bordered system buttons, Keychain-only secrets, and collapsed `DisclosureGroup` for Gemma 4.
struct AiModelsSettingsView: View {
    @Environment(AppLocalization.self) private var l10n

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
    @State private var isGemma4Expanded = false
    @State private var gemma4Catalog: [Gemma4ModelSpec] = []

    private var activeKeyType: KeychainVault.SecretKey {
        useOpenAICompatible ? .openaiApiKey : .geminiApiKey
    }

    private var activeKeySaved: Bool {
        useOpenAICompatible ? hasSavedOpenAIKey : hasSavedGeminiKey
    }

    private var canSaveKey: Bool {
        !apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var selectedGemma4Summary: String {
        if let spec = gemma4Catalog.first(where: { $0.modelId == selectedGemma4Id }) {
            return "\(spec.displayName) · \(spec.contextWindowTokens / 1024)K"
        }
        return selectedGemma4Id
    }

    var body: some View {
        Form {
            Section(l10n.t("ai.protocol_header")) {
                Picker(l10n.t("ai.protocol_header"), selection: $useOpenAICompatible) {
                    Text(l10n.t("ai.protocol_gemini")).tag(false)
                    Text(l10n.t("ai.protocol_openai")).tag(true)
                }
                .pickerStyle(.segmented)
                .onChange(of: useOpenAICompatible) { _, _ in
                    apiKeyInput = ""
                    testStatus = nil
                }

                if useOpenAICompatible {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(l10n.t("ai.base_url_label"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField("https://api.openai.com/v1", text: $openaiBaseURL)
                            .font(.subheadline.monospaced())
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text(l10n.t("ai.model_name_label"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField("gpt-4o-mini", text: $openaiModelId)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(l10n.t("ai.gemini_model_label"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField(defaultGeminiModel(), text: $geminiModelId)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        HStack {
                            Text(l10n.format("ai.default_recommend", defaultGeminiModel()))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button(l10n.t("ai.restore_default")) {
                                geminiModelId = defaultGeminiModel()
                            }
                            .font(.caption.weight(.medium))
                        }
                    }
                }
            }

            Section {
                HStack {
                    Label {
                        Text(activeKeySaved ? l10n.t("ai.key_saved") : l10n.t("ai.key_missing"))
                    } icon: {
                        Image(systemName: activeKeySaved ? "lock.shield.fill" : "key")
                            .foregroundStyle(activeKeySaved ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
                    }
                    Spacer()
                    if activeKeySaved {
                        Button(l10n.t("ai.key_clear"), role: .destructive) {
                            _ = KeychainVault.shared.delete(activeKeyType)
                            refreshKeychainStatus()
                            testStatus = nil
                        }
                        .font(.footnote.weight(.medium))
                    }
                }

                SecureField(
                    activeKeySaved ? l10n.t("ai.key_placeholder_replace") : l10n.t("ai.key_placeholder_paste"),
                    text: $apiKeyInput
                )
                .font(.subheadline.monospaced())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()

                HStack(spacing: 10) {
                    Button {
                        saveAPIKey()
                    } label: {
                        Text(l10n.t("ai.save_key_btn"))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(!canSaveKey)

                    Button {
                        Task { await testConfiguration() }
                    } label: {
                        if isTesting {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text(l10n.t("ai.test_status_btn"))
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                    .disabled(isTesting)
                }

                if let testStatus {
                    Label {
                        Text(testStatus.message)
                            .font(.footnote)
                            .foregroundStyle(.primary)
                    } icon: {
                        Image(systemName: testStatus.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .foregroundStyle(testStatus.ok ? Color(uiColor: .systemGreen) : Color(uiColor: .systemOrange))
                    }
                }
            } header: {
                Text(l10n.t("ai.key_header"))
            } footer: {
                Text(l10n.t("ai.key_footer"))
            }

            Section {
                DisclosureGroup(isExpanded: $isGemma4Expanded) {
                    ForEach(gemma4Catalog, id: \.modelId) { spec in
                        Button {
                            selectedGemma4Id = spec.modelId
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(spec.displayName)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(.primary)
                                        if spec.supportsVision {
                                            Text(l10n.t("ai.gemma4_vision_badge"))
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(Color(uiColor: .systemBlue))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Capsule().fill(Color(uiColor: .systemBlue).opacity(0.12)))
                                        }
                                    }
                                    Text(
                                        l10n.format(
                                            "ai.gemma4_meta_format",
                                            localizedGemma4Params(for: spec),
                                            Int(spec.recommendedRamGb),
                                            Int(spec.contextWindowTokens / 1024)
                                        )
                                    )
                                    .font(.caption)
                                    .foregroundStyle(.secondary)

                                    Text(localizedGemma4Guidance(for: spec))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 8)
                                if selectedGemma4Id == spec.modelId {
                                    Image(systemName: "checkmark")
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(Color(uiColor: .systemBlue))
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                } label: {
                    LabeledContent(l10n.t("ai.gemma4_title")) {
                        Text(selectedGemma4Summary)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            } footer: {
                Text(l10n.t("ai.gemma4_footer"))
            }
        }
        .navigationTitle(l10n.t("settings.ai_models"))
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

    private func localizedGemma4Params(for spec: Gemma4ModelSpec) -> String {
        switch spec.modelId {
        case "gemma-4-e2b": return l10n.t("ai.gemma4_params_e2b")
        case "gemma-4-e4b": return l10n.t("ai.gemma4_params_e4b")
        case "gemma-4-12b": return l10n.t("ai.gemma4_params_12b")
        case "gemma-4-26b-a4b": return l10n.t("ai.gemma4_params_26b")
        case "gemma-4-31b": return l10n.t("ai.gemma4_params_31b")
        default: return spec.totalParams
        }
    }

    private func localizedGemma4Guidance(for spec: Gemma4ModelSpec) -> String {
        switch spec.modelId {
        case "gemma-4-e2b": return l10n.t("ai.gemma4_guide_e2b")
        case "gemma-4-e4b": return l10n.t("ai.gemma4_guide_e4b")
        case "gemma-4-12b": return l10n.t("ai.gemma4_guide_12b")
        case "gemma-4-26b-a4b": return l10n.t("ai.gemma4_guide_26b")
        case "gemma-4-31b": return l10n.t("ai.gemma4_guide_31b")
        default: return spec.guidance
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
            ? (true, l10n.t("ai.notice_saved"))
            : (false, l10n.t("ai.notice_save_failed"))
    }

    private func testConfiguration() async {
        isTesting = true
        defer { isTesting = false }

        guard activeKeySaved else {
            testStatus = (false, l10n.t("ai.notice_save_first"))
            return
        }

        if useOpenAICompatible {
            let trimmedURL = openaiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let url = URL(string: trimmedURL),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "https" else {
                testStatus = (false, l10n.t("ai.notice_https_only"))
                return
            }
        }

        guard let key = KeychainVault.shared.get(activeKeyType), !key.isEmpty else {
            testStatus = (false, l10n.t("ai.notice_read_failed"))
            return
        }
        let targetModel = useOpenAICompatible ? openaiModelId : (geminiModelId.isEmpty ? defaultGeminiModel() : geminiModelId)
        testStatus = (true, l10n.format("ai.notice_ready", targetModel, key.count))
    }
}
