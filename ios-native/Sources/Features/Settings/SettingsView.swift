import SwiftUI

/// Native Apple SwiftUI Settings hub using `List(.insetGrouped)`, `NavigationLink`,
/// `LabeledContent`, and `28×28pt` low-saturation tinted SF Symbol icon tiles.
struct SettingsView: View {
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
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
    @AppStorage(SettingsPreferenceKeys.geminiModelId)
    private var geminiModelId: String = ""
    @AppStorage(SettingsPreferenceKeys.openaiModelId)
    private var openaiModelId: String = ""

    init() {}

    var body: some View {
        NavigationStack(path: $navigationPath) {
            List {
                // Group 1: 外观与语言
                Section(l10n.t("settings.group.app_appearance")) {
                    NavigationLink(value: AppRouter.SettingsDestination.appearance) {
                        settingsRowLabel(
                            icon: "paintpalette",
                            tint: QuietGlassColors.iconBlue,
                            title: l10n.t("settings.appearance_language"),
                            value: appearanceAndLocaleSummary
                        )
                    }

                    NavigationLink(value: AppRouter.SettingsDestination.printExport) {
                        settingsRowLabel(
                            icon: "printer",
                            tint: QuietGlassColors.iconOrange,
                            title: l10n.t("settings.print_export"),
                            value: PrintFilenameTemplateHelper.humanReadableSummary(for: printFilenameTemplate, l10n: l10n)
                        )
                    }
                }

                // Group 2: 模型与同步
                Section(l10n.t("settings.group.ai_sync")) {
                    NavigationLink(value: AppRouter.SettingsDestination.aiModels) {
                        settingsRowLabel(
                            icon: "sparkles",
                            tint: QuietGlassColors.iconPurple,
                            title: l10n.t("settings.ai_models"),
                            value: aiSummary
                        )
                    }

                    NavigationLink(value: AppRouter.SettingsDestination.sync) {
                        settingsRowLabel(
                            icon: "cloud",
                            tint: QuietGlassColors.iconTeal,
                            title: l10n.t("settings.cloud_sync"),
                            value: syncSummary
                        )
                    }
                }

                // Group 3: 数据与系统
                Section {
                    NavigationLink(value: AppRouter.SettingsDestination.backup) {
                        settingsRowLabel(
                            icon: "archivebox",
                            tint: QuietGlassColors.iconGreen,
                            title: l10n.t("settings.data_backup"),
                            value: backupSummary
                        )
                    }

                    NavigationLink(value: AppRouter.SettingsDestination.diagnostics) {
                        settingsRowLabel(
                            icon: "wrench",
                            tint: QuietGlassColors.iconGray,
                            title: l10n.t("settings.diagnostics"),
                            value: diagnosticsSummary
                        )
                    }

                    NavigationLink(value: AppRouter.SettingsDestination.signing) {
                        settingsRowLabel(
                            icon: "checkmark.shield",
                            tint: QuietGlassColors.iconIndigo,
                            title: l10n.t("settings.signing_update"),
                            value: signingSummary
                        )
                    }
                } header: {
                    Text(l10n.t("settings.group.data_system"))
                } footer: {
                    Text("\(l10n.t("app.name")) · v\(IosSignerService.currentAppVersion)")
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.top, 12)
                }
            }
            .listStyle(.insetGrouped)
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
                core.refreshStorageStats()
                consumePendingDestination()
            }
            .onChange(of: router.pendingSettingsDestination) { _, _ in
                consumePendingDestination()
            }
        }
    }

    private func settingsRowLabel(icon: String, tint: Color, title: String, value: String) -> some View {
        LabeledContent {
            Text(value)
                .foregroundStyle(.secondary)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.tail)
        } label: {
            HStack(spacing: 12) {
                SettingsTintedIcon(systemName: icon, tint: tint)
                Text(title)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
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
        let resolvedLocaleLabel = l10n.shortLabel(for: l10n.languageCode)
        return "\(mode.localizedName(l10n)) · \(resolvedLocaleLabel)"
    }

    private var aiSummary: String {
        if useOpenAICompatible {
            guard KeychainVault.shared.has(.openaiApiKey) else {
                return l10n.t("settings.ai_unconfigured")
            }
            let model = openaiModelId.trimmingCharacters(in: .whitespacesAndNewlines)
            return model.isEmpty ? "OpenAI" : model
        }
        guard KeychainVault.shared.has(.geminiApiKey) else {
            return l10n.t("settings.ai_unconfigured")
        }
        let model = geminiModelId.trimmingCharacters(in: .whitespacesAndNewlines)
        return model.isEmpty ? defaultGeminiModel() : model
    }

    private var syncSummary: String {
        if core.isSyncing {
            return l10n.t("settings.sync_syncing")
        }
        let settings = core.getSyncSettings()
        switch settings.activeProvider {
        case .none:
            return l10n.t("settings.sync_local")
        case .webDav:
            return "WebDAV"
        case .supabase:
            return "Supabase"
        }
    }

    private var backupSummary: String {
        let stats = core.storageStats
        return l10n.format(
            "settings.backup_summary",
            stats.activeQuestionCount,
            SettingsByteFormatter.compact(stats.totalBlobBytes)
        )
    }

    private var diagnosticsSummary: String {
        let activeTier = layoutModels.selectedTier
        return layoutModels.isDownloaded(activeTier) ? activeTier.shortName : "Vision"
    }

    private var signingSummary: String {
        if signer.preparedPackage != nil {
            return l10n.t("settings.signing_ready")
        }
        if let remaining = signer.certRemainingInterval {
            if remaining <= 0 {
                return l10n.t("settings.signing_expired")
            }
            if remaining < 86_400 {
                let hours = max(1, Int(ceil(remaining / 3600)))
                return l10n.format("settings.signing_remaining_hours", hours)
            }
            let days = Int(ceil(remaining / 86_400))
            return l10n.format("settings.signing_remaining_days", days)
        }
        if signer.accountStatus?.signedIn == true {
            return l10n.t("settings.signing_signed")
        }
        return l10n.t("settings.signing_unsigned")
    }
}

// MARK: - Shared Non-Secret Preference Keys & Helpers

enum SettingsByteFormatter {
    static func compact(_ bytes: UInt64) -> String {
        if bytes == 0 { return "0 B" }
        let kb = Double(bytes) / 1024.0
        if kb < 1024.0 {
            if bytes < 1024 { return "\(bytes) B" }
            return kb < 10.0 ? String(format: "%.1f KB", kb) : "\(Int(kb.rounded())) KB"
        }
        let mb = kb / 1024.0
        if mb < 1024.0 {
            return mb < 10.0 ? String(format: "%.1f MB", mb) : "\(Int(mb.rounded())) MB"
        }
        let gb = mb / 1024.0
        return String(format: "%.2f GB", gb)
    }
}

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

    @MainActor
    func localizedName(_ l10n: AppLocalization) -> String {
        switch self {
        case .system: return l10n.t("appearance.theme_system")
        case .light: return l10n.t("appearance.theme_light")
        case .dark: return l10n.t("appearance.theme_dark")
        }
    }

    var systemIcon: String {
        switch self {
        case .system: return "laptopcomputer"
        case .light: return "sun.max"
        case .dark: return "moon"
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
}

enum PrintFilenameTemplateHelper {
    static let defaultTemplate = "{folder}-{title}-{date}"

    struct TokenDef: Identifiable {
        let token: String
        let labelKey: String
        var id: String { token }
    }

    struct PresetDef: Identifiable {
        let id: String
        let template: String
    }

    static let tokens: [TokenDef] = [
        TokenDef(token: "{folder}", labelKey: "print_tpl.folder"),
        TokenDef(token: "{title}", labelKey: "print_tpl.title"),
        TokenDef(token: "{subject}", labelKey: "print_tpl.subject"),
        TokenDef(token: "{date}", labelKey: "print_tpl.date"),
        TokenDef(token: "{dateCompact}", labelKey: "print_tpl.date_compact"),
        TokenDef(token: "{count}", labelKey: "print_tpl.count")
    ]

    static let presets: [PresetDef] = [
        PresetDef(id: "default", template: "{folder}-{title}-{date}"),
        PresetDef(id: "subjectDate", template: "{title}-{subject}-{date}"),
        PresetDef(id: "compactCount", template: "{dateCompact}-{folder}-{title}-{count}"),
        PresetDef(id: "underscoreFull", template: "{folder}_{subject}_{count}_{date}")
    ]

    @MainActor
    static func humanReadableSummary(for rawTemplate: String, l10n: AppLocalization) -> String {
        let trimmed = rawTemplate.trimmingCharacters(in: .whitespacesAndNewlines)
        var text = trimmed.isEmpty ? defaultTemplate : trimmed
        for def in tokens {
            text = text.replacingOccurrences(of: def.token, with: l10n.t(def.labelKey))
        }
        return text
    }

    @MainActor
    static func previewFilename(for rawTemplate: String, l10n: AppLocalization) -> String {
        let trimmed = rawTemplate.trimmingCharacters(in: .whitespacesAndNewlines)
        var text = trimmed.isEmpty ? defaultTemplate : trimmed
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        let isoDate = formatter.string(from: Date())
        formatter.dateFormat = "yyyyMMdd"
        let compactDate = formatter.string(from: Date())

        let replacements: [(String, String)] = [
            ("{folder}", l10n.t("print_tpl.sample_folder")),
            ("{title}", l10n.t("print_tpl.sample_title")),
            ("{subject}", l10n.t("print_tpl.sample_subject")),
            ("{date}", isoDate),
            ("{dateCompact}", compactDate),
            ("{count}", l10n.t("print_tpl.sample_count"))
        ]
        for (token, sample) in replacements {
            text = text.replacingOccurrences(of: token, with: sample)
        }
        return "\(text).pdf"
    }
}

struct SettingsTintedIcon: View {
    let systemName: String
    let tint: Color

    var body: some View {
        QuietGlassIconTile(systemName: systemName, tint: tint)
    }
}
