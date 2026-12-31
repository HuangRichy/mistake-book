import SwiftUI

/// Top-level Quiet Glass Settings hub.
/// Uses pure-white (or OLED dark) grouped cards with low-saturation tinted outline icons
/// and honors `AppRouter.pendingSettingsDestination` for deep-linking.
struct SettingsView: View {
    @Environment(AppRouter.self) private var router
    @State private var navigationPath: [AppRouter.SettingsDestination] = []
    @State private var core = MistakeCoreService.shared
    @State private var signer = IosSignerService.shared
    @State private var layoutModels = LayoutModelManager.shared

    @AppStorage(SettingsPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue
    @AppStorage(SettingsPreferenceKeys.appLocale)
    private var appLocaleRaw: String = AppLocaleOption.zhHans.rawValue
    @AppStorage(SettingsPreferenceKeys.printFilenameTemplate)
    private var printFilenameTemplate: String = PrintFilenameTemplateHelper.defaultTemplate
    @AppStorage(SettingsPreferenceKeys.useOpenAICompatible)
    private var useOpenAICompatible: Bool = false

    init() {}

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ScrollView {
                VStack(spacing: 16) {
                    // Group 1: Preferences
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "circle.lefthalf.filled",
                            tint: Color(red: 0.25, green: 0.45, blue: 0.72),
                            title: "外观与语言",
                            subtitle: appearanceAndLocaleSummary
                        ) {
                            navigationPath.append(.appearance)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "printer",
                            tint: Color(red: 0.36, green: 0.44, blue: 0.56),
                            title: "打印命名模板",
                            subtitle: PrintFilenameTemplateHelper.humanReadableSummary(for: printFilenameTemplate)
                        ) {
                            navigationPath.append(.appearance)
                        }
                    }

                    // Group 2: AI & Sync
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "sparkles",
                            tint: Color(red: 0.08, green: 0.44, blue: 0.78),
                            title: "AI 模型与识别",
                            subtitle: aiSummary
                        ) {
                            navigationPath.append(.aiModels)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "icloud",
                            tint: Color(red: 0.19, green: 0.53, blue: 0.47),
                            title: "云同步",
                            subtitle: syncSummary
                        ) {
                            navigationPath.append(.sync)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "archivebox",
                            tint: Color(red: 0.55, green: 0.44, blue: 0.30),
                            title: "数据与备份",
                            subtitle: "\(core.questions.count) 道错题 · \(core.folders.count) 个文件夹"
                        ) {
                            navigationPath.append(.backup)
                        }
                    }

                    // Group 3: Signing & Diagnostics
                    SettingsGroupCard {
                        SettingsRowButton(
                            icon: "signature",
                            tint: Color(red: 0.43, green: 0.38, blue: 0.68),
                            title: "自签名与更新",
                            subtitle: signingSummary,
                            badgeText: signer.needsAutoRenew ? "即将过期" : nil,
                            badgeColor: QuietGlassColors.amberBannerText,
                            badgeBackground: QuietGlassColors.amberBannerBg
                        ) {
                            navigationPath.append(.signing)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "cpu",
                            tint: Color(red: 0.32, green: 0.48, blue: 0.54),
                            title: "诊断与离线模型",
                            subtitle: diagnosticsSummary
                        ) {
                            navigationPath.append(.diagnostics)
                        }
                    }

                    // Subtle version footer
                    Text("错题本 Native v\(IosSignerService.currentAppVersion) · Core \(coreVersion())")
                        .font(.footnote)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.top, 4)
                        .padding(.bottom, 24)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.large)
            .navigationDestination(for: AppRouter.SettingsDestination.self) { destination in
                switch destination {
                case .appearance:
                    AppearanceLanguageSettingsView()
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
        let locale = AppLocaleOption(rawValue: appLocaleRaw) ?? .zhHans
        return "\(mode.displayName) · \(locale.shortLabel)"
    }

    private var aiSummary: String {
        let hasGemini = KeychainVault.shared.has(.geminiApiKey)
        let hasOpenAI = KeychainVault.shared.has(.openaiApiKey)
        if useOpenAICompatible {
            return hasOpenAI ? "OpenAI 兼容 · 密钥已配置" : "OpenAI 兼容 · 未配置密钥"
        }
        return hasGemini ? "Gemini (\(defaultGeminiModel())) · 密钥已配置" : "尚未配置 API Key"
    }

    private var syncSummary: String {
        let settings = core.getSyncSettings()
        switch settings.activeProvider {
        case .none:
            return "未启用"
        case .webDav:
            return "WebDAV"
        case .supabase:
            return "Supabase"
        }
    }

    private var signingSummary: String {
        if let days = signer.certDaysRemaining {
            return "证书剩余约 \(days) 天"
        }
        if let id = signer.savedAppleIDHint, !id.isEmpty {
            return id
        }
        return "7 天免费签名与官方更新"
    }

    private var diagnosticsSummary: String {
        let activeTier = layoutModels.selectedTier
        let state = layoutModels.isDownloaded(activeTier) ? "已下载" : "未下载"
        return "版面模型 \(activeTier.shortName) · \(state)"
    }
}

// MARK: - Shared Non-Secret Preference Keys & Helpers

enum SettingsPreferenceKeys {
    static let appearanceMode = "mb.settings.appearanceMode"
    static let appLocale = "mb.settings.appLocale"
    static let printFilenameTemplate = "mb.settings.printFilenameTemplate"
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

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(tint.opacity(0.11))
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
