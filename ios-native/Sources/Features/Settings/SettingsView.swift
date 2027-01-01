import SwiftUI

/// Top-level Quiet Glass Settings hub.
/// Uses pure-white (or OLED dark) grouped cards with low-saturation tinted outline icons
/// and honors `AppRouter.pendingSettingsDestination` for deep-linking.
struct SettingsView: View {
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.colorScheme) private var colorScheme
    @State private var navigationPath: [AppRouter.SettingsDestination] = []
    @State private var core = MistakeCoreService.shared
    @State private var signer = IosSignerService.shared
    @State private var layoutModels = LayoutModelManager.shared

    @AppStorage(AppPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue
    @AppStorage(AppPreferenceKeys.printFilenameTemplate)
    private var printFilenameTemplate: String = PrintFilenameTemplateHelper.defaultTemplate
    @AppStorage(SettingsPreferenceKeys.useOpenAICompatible)
    private var useOpenAICompatible: Bool = false

    init() {}

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ScrollView {
                VStack(spacing: 16) {
                    // Group 1: Appearance & Language, Print & PDF Export
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "circle.lefthalf.filled",
                            tint: colorScheme == .dark
                                ? Color(red: 0.231, green: 0.510, blue: 0.965) // #3B82F6
                                : Color(red: 0.102, green: 0.427, blue: 1.000), // #1A6DFF
                            title: l10n.t("settings.appearance_language"),
                            subtitle: appearanceAndLocaleSummary
                        ) {
                            navigationPath.append(.appearance)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "printer",
                            tint: colorScheme == .dark
                                ? Color(red: 0.984, green: 0.573, blue: 0.235) // #FB923C
                                : Color(red: 0.976, green: 0.451, blue: 0.086), // #F97316
                            title: l10n.t("settings.print_export"),
                            subtitle: PrintFilenameTemplateHelper.humanReadableSummary(for: printFilenameTemplate)
                        ) {
                            navigationPath.append(.printExport)
                        }
                    }

                    // Group 2: AI Models, Cloud Sync
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "sparkles",
                            tint: colorScheme == .dark
                                ? Color(red: 0.655, green: 0.545, blue: 0.980) // #A78BFA
                                : Color(red: 0.545, green: 0.361, blue: 0.965), // #8B5CF6
                            title: l10n.t("settings.ai_models"),
                            subtitle: aiSummary
                        ) {
                            navigationPath.append(.aiModels)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "icloud",
                            tint: colorScheme == .dark
                                ? Color(red: 0.133, green: 0.827, blue: 0.933) // #22D3EE
                                : Color(red: 0.024, green: 0.714, blue: 0.831), // #06B6D4
                            title: l10n.t("settings.cloud_sync"),
                            subtitle: syncSummary
                        ) {
                            navigationPath.append(.sync)
                        }
                    }

                    // Group 3: Data & Offline Backup, Advanced & Diagnostics, Signing & Updates
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "archivebox",
                            tint: colorScheme == .dark
                                ? Color(red: 0.204, green: 0.827, blue: 0.600) // #34D399
                                : Color(red: 0.063, green: 0.725, blue: 0.506), // #10B981
                            title: l10n.t("settings.data_backup"),
                            subtitle: l10n.format("settings.data_backup_summary", core.questions.count, core.folders.count)
                        ) {
                            navigationPath.append(.backup)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "cpu",
                            tint: colorScheme == .dark
                                ? Color(red: 0.580, green: 0.639, blue: 0.722) // #94A3B8
                                : Color(red: 0.392, green: 0.455, blue: 0.545), // #64748B
                            title: l10n.t("settings.diagnostics"),
                            subtitle: diagnosticsSummary
                        ) {
                            navigationPath.append(.diagnostics)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "signature",
                            tint: colorScheme == .dark
                                ? Color(red: 0.506, green: 0.549, blue: 0.973) // #818CF8
                                : Color(red: 0.310, green: 0.275, blue: 0.898), // #4F46E5
                            title: l10n.t("settings.signing_update"),
                            subtitle: signingSummary,
                            badgeText: signer.needsAutoRenew ? l10n.t("settings.signing_expiring_badge") : nil,
                            badgeColor: QuietGlassColors.amberBannerText,
                            badgeBackground: QuietGlassColors.amberBannerBg
                        ) {
                            navigationPath.append(.signing)
                        }
                    }

                    // Subtle version footer
                    Text("\(l10n.t("app.name")) Native v\(IosSignerService.currentAppVersion) · Core \(coreVersion())")
                        .font(.footnote)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.top, 4)
                        .padding(.bottom, 24)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle(l10n.t("settings.title"))
            .navigationBarTitleDisplayMode(.large)
            .navigationDestination(for: AppRouter.SettingsDestination.self) { destination in
                switch destination {
                case .appearance:
                    AppearanceLanguageSettingsView()
                case .printExport:
                    PrintExportSettingsView()
                case .aiModels:
                    AiModelsSettingsView()
                case .sync:
                    CloudSyncSettingsView()
                case .backup:
                    DataBackupSettingsView()
                case .signing:
                    SigningUpdateView()
                case .diagnostics:
                    DiagnosticsSettingsView()
                }
            }
            .onAppear {
                consumePendingDestination()
            }
            .onChange(of: router.pendingSettingsDestination) { _, _ in
                consumePendingDestination()
            }
        }
    }

    private func consumePendingDestination() {
        guard let target = router.pendingSettingsDestination else { return }
        router.pendingSettingsDestination = nil
        if navigationPath.last != target {
            navigationPath = [target]
        }
    }

    private var appearanceAndLocaleSummary: String {
        let mode = AppearanceMode(rawValue: appearanceModeRaw) ?? .system
        let locale = AppLocaleOption(rawValue: l10n.languageCode) ?? .zhHans
        return "\(mode.displayName) · \(locale.shortLabel)"
    }

    private var aiSummary: String {
        let hasGemini = KeychainVault.shared.has(.geminiApiKey)
        let hasOpenAI = KeychainVault.shared.has(.openaiApiKey)
        if useOpenAICompatible {
            return hasOpenAI ? l10n.t("settings.ai_openai_ok") : l10n.t("settings.ai_openai_missing")
        }
        return hasGemini ? l10n.format("settings.ai_gemini_ok", defaultGeminiModel()) : l10n.t("settings.ai_key_missing")
    }

    private var syncSummary: String {
        let settings = core.getSyncSettings()
        switch settings.activeProvider {
        case .none:
            return l10n.t("settings.sync_none")
        case .webDav:
            return "WebDAV"
        case .supabase:
            return "Supabase"
        }
    }

    private var signingSummary: String {
        if let days = signer.certDaysRemaining {
            return l10n.format("settings.signing_days_remaining", days)
        }
        if let id = signer.savedAppleIDHint, !id.isEmpty {
            return id
        }
        return l10n.t("settings.signing_summary_default")
    }

    private var diagnosticsSummary: String {
        let activeTier = layoutModels.selectedTier
        let state = layoutModels.isDownloaded(activeTier) ? l10n.t("settings.model_downloaded") : l10n.t("settings.model_not_downloaded")
        return l10n.format("settings.diagnostics_summary", activeTier.shortName, state)
    }
}

// MARK: - Shared Non-Secret Preference Keys & Helpers

enum SettingsPreferenceKeys {
    static let appearanceMode = AppPreferenceKeys.appearanceMode
    static let appLocale = AppPreferenceKeys.appLocale
    static let printFilenameTemplate = AppPreferenceKeys.printFilenameTemplate
    static let useOpenAICompatible = "mb.settings.useOpenAICompatible"
    static let geminiModelId = "mb.settings.geminiModelId"
    static let gemma4ModelId = "mb.settings.gemma4ModelId"
    static let openaiBaseURL = "mb.settings.openaiBaseURL"
    static let openaiModelId = "mb.settings.openaiModelId"
}

enum AppearanceMode: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .system: return "跟随系统"
        case .light: return "浅色"
        case .dark: return "深色 OLED"
        }
    }

    var preferredColorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

enum AppLocaleOption: String, CaseIterable, Identifiable {
    case zhHans = "zh-Hans"
    case zhHK = "zh-HK"
    case zhHant = "zh-Hant"
    case en = "en"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .zhHans: return "简体中文"
        case .zhHK: return "繁體中文（香港）"
        case .zhHant: return "繁體中文（台灣）"
        case .en: return "English"
        }
    }

    var shortLabel: String {
        switch self {
        case .zhHans: return "简体中文"
        case .zhHK: return "繁體(香港)"
        case .zhHant: return "繁體(台灣)"
        case .en: return "English"
        }
    }
}

enum PrintFilenameTemplateHelper {
    static let defaultTemplate = "{folder}-{title}-{date}"

    struct TokenDef: Identifiable {
        let token: String
        let label: String
        var id: String { token }
    }

    struct PresetDef: Identifiable {
        let id: String
        let template: String
        let sampleLabel: String
    }

    static let tokens: [TokenDef] = [
        TokenDef(token: "{folder}", label: "文件夹"),
        TokenDef(token: "{title}", label: "标题"),
        TokenDef(token: "{subject}", label: "学科"),
        TokenDef(token: "{date}", label: "日期"),
        TokenDef(token: "{dateCompact}", label: "紧凑日期"),
        TokenDef(token: "{count}", label: "题数")
    ]

    static let presets: [PresetDef] = [
        PresetDef(id: "default", template: "{folder}-{title}-{date}", sampleLabel: "文件夹-标题-日期"),
        PresetDef(id: "subjectDate", template: "{title}-{subject}-{date}", sampleLabel: "标题-学科-日期"),
        PresetDef(id: "compactCount", template: "{dateCompact}-{folder}-{title}-{count}", sampleLabel: "紧凑日期-文件夹-标题-题数"),
        PresetDef(id: "underscoreFull", template: "{folder}_{subject}_{count}_{date}", sampleLabel: "文件夹_学科_题数_日期")
    ]

    static func humanReadableSummary(for rawTemplate: String) -> String {
        let trimmed = rawTemplate.trimmingCharacters(in: .whitespacesAndNewlines)
        var text = trimmed.isEmpty ? defaultTemplate : trimmed
        for def in tokens {
            text = text.replacingOccurrences(of: def.token, with: def.label)
        }
        return text
    }

    static func previewFilename(for rawTemplate: String) -> String {
        let trimmed = rawTemplate.trimmingCharacters(in: .whitespacesAndNewlines)
        var text = trimmed.isEmpty ? defaultTemplate : trimmed
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        let isoDate = formatter.string(from: Date())
        formatter.dateFormat = "yyyyMMdd"
        let compactDate = formatter.string(from: Date())

        let replacements: [(String, String)] = [
            ("{folder}", "数学期末复习"),
            ("{title}", "错题练习卷"),
            ("{subject}", "数学"),
            ("{date}", isoDate),
            ("{dateCompact}", compactDate),
            ("{count}", "12题")
        ]
        for (token, sample) in replacements {
            text = text.replacingOccurrences(of: token, with: sample)
        }
        return "\(text).pdf"
    }
}

// MARK: - Quiet Glass Reusable Settings Components

struct SettingsGroupCard<Content: View>: View {
    let title: String?
    @ViewBuilder let content: Content

    init(title: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title, !title.isEmpty {
                Text(title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .padding(.horizontal, 6)
            }

            VStack(spacing: 0) {
                content
            }
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(QuietGlassColors.cardBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
            )
        }
    }
}

struct SettingsRowDivider: View {
    var leadingInset: CGFloat = 56

    var body: some View {
        Rectangle()
            .fill(QuietGlassColors.hairline)
            .frame(height: 0.75)
            .padding(.leading, leadingInset)
    }
}

struct SettingsTintedIcon: View {
    let systemName: String
    let tint: Color
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(tint.opacity(colorScheme == .dark ? 0.18 : 0.12))
                .frame(width: 32, height: 32)
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .medium))
                .symbolVariant(.none)
                .foregroundStyle(tint)
        }
    }
}

struct SettingsRowButton: View {
    let icon: String
    let tint: Color
    let title: String
    let subtitle: String?
    var badgeText: String? = nil
    var badgeColor: Color = QuietGlassColors.accentBlue
    var badgeBackground: Color = QuietGlassColors.accentBlueSoft
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                SettingsTintedIcon(systemName: icon, tint: tint)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if let badgeText, !badgeText.isEmpty {
                    Text(badgeText)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(badgeColor)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(badgeBackground))
                }

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(QuietGlassColors.inkSecondary.opacity(0.7))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

struct SettingsSectionFooter: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(QuietGlassColors.inkSecondary)
            .padding(.horizontal, 6)
            .padding(.top, -8)
    }
}
