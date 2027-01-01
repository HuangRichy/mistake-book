import SwiftUI

/// AI model configuration with Gemini (`defaultGeminiModel()`), OpenAI-compatible protocol toggle,
/// Keychain-only API key management, full 4-locale copy, WCAG-AA disabled button states,
/// and a collapsed-by-default Gemma 4 reference catalog.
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
        ScrollView {
            VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                // Protocol Switch
                SettingsGroupCard(title: l10n.t("ai.protocol_header")) {
                    VStack(alignment: .leading, spacing: 12) {
                        QuietGlassSegmentedControl(
                            options: [
                                QuietGlassSegmentOption(
                                    value: false,
                                    title: l10n.t("ai.protocol_gemini"),
                                    systemImage: "sparkles"
                                ),
                                QuietGlassSegmentOption(
                                    value: true,
                                    title: l10n.t("ai.protocol_openai"),
                                    systemImage: "network"
                                )
                            ],
                            selection: $useOpenAICompatible
                        )
                        .onChange(of: useOpenAICompatible) { _, _ in
                            apiKeyInput = ""
                            testStatus = nil
                        }

                        if useOpenAICompatible {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(l10n.t("ai.base_url_label"))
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
                                Text(l10n.t("ai.model_name_label"))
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
                                Text(l10n.t("ai.gemini_model_label"))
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
                                    Text(l10n.format("ai.default_recommend", defaultGeminiModel()))
                                        .font(.caption)
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                    Spacer()
                                    Button(l10n.t("ai.restore_default")) {
                                        geminiModelId = defaultGeminiModel()
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(QuietGlassColors.accentText)
                                }
                            }
                        }
                    }
                    .padding(14)
                }

                // Keychain API Key Card
                SettingsGroupCard(title: l10n.t("ai.key_header")) {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Image(systemName: activeKeySaved ? "lock.shield.fill" : "key")
                                .foregroundStyle(activeKeySaved ? QuietGlassColors.success : QuietGlassColors.amberBannerText)
                            Text(activeKeySaved ? l10n.t("ai.key_saved") : l10n.t("ai.key_missing"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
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
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))

                        HStack(spacing: 10) {
                            Button {
                                saveAPIKey()
                            } label: {
                                Text(l10n.t("ai.save_key_btn"))
                                    .font(.subheadline.weight(.semibold))
                            }
                            .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 44, cornerShape: .rounded(12)))
                            .disabled(!canSaveKey)

                            Button {
                                Task { await testConfiguration() }
                            } label: {
                                HStack(spacing: 6) {
                                    if isTesting {
                                        ProgressView()
                                            .controlSize(.small)
                                    }
                                    Text(isTesting ? l10n.t("ai.testing_btn") : l10n.t("ai.test_status_btn"))
                                        .font(.subheadline.weight(.medium))
                                }
                                .padding(.horizontal, 16)
                            }
                            .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 44, cornerShape: .rounded(12), expandsHorizontally: false))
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
                SettingsSectionFooter(text: l10n.t("ai.key_footer"))

                // Collapsible Gemma 4 On-Device Reference Catalog (100% localized)
                SettingsGroupCard {
                    DisclosureGroup(isExpanded: $isGemma4Expanded) {
                        VStack(spacing: 0) {
                            ForEach(Array(gemma4Catalog.enumerated()), id: \.element.modelId) { index, spec in
                                if index > 0 {
                                    SettingsRowDivider(leadingInset: 0)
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
                                                    Text(l10n.t("ai.gemma4_vision_badge"))
                                                        .font(.caption2.weight(.medium))
                                                        .foregroundStyle(QuietGlassColors.accentText)
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 2)
                                                        .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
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
                                            .foregroundStyle(QuietGlassColors.inkSecondary)

                                            Text(localizedGemma4Guidance(for: spec))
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
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.top, 8)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(l10n.t("ai.gemma4_title"))
                                    .font(.system(size: 15.5, weight: .medium))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Text(selectedGemma4Summary)
                                    .font(.caption)
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                        }
                    }
                    .tint(QuietGlassColors.inkSecondary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                }
                SettingsSectionFooter(text: l10n.t("ai.gemma4_footer"))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .topScrollEdgeOverlay(style: .subpage)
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
