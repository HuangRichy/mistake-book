import SwiftUI

/// Top-level Quiet Glass Settings hub aligned 1:1 with `SettingsPage.tsx`.
/// Uses 3 native grouped section headers with single-line left/right rows and low-saturation tinted icons.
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
    @AppStorage(SettingsPreferenceKeys.geminiModelId)
    private var geminiModelId: String = ""
    @AppStorage(SettingsPreferenceKeys.openaiModelId)
    private var openaiModelId: String = ""

    init() {}

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ScrollView {
                VStack(spacing: 22) {
                    // Group 1: 外观与语言
                    SettingsGroupCard(title: l10n.t("settings.group.app_appearance")) {
                        SettingsRowButton(
                            icon: "paintpalette",
                            tint: colorScheme == .dark
                                ? Color(red: 0.290, green: 0.639, blue: 1.000) // #4AA3FF
                                : Color(red: 0.000, green: 0.443, blue: 0.890), // #0071E3
                            title: l10n.t("settings.appearance_language"),
                            value: appearanceAndLocaleSummary
                        ) {
                            navigationPath.append(.appearance)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "printer",
                            tint: colorScheme == .dark
                                ? Color(red: 1.000, green: 0.624, blue: 0.039) // #FF9F0A
                                : Color(red: 0.761, green: 0.306, blue: 0.000), // #C24E00
                            title: l10n.t("settings.print_export"),
                            value: PrintFilenameTemplateHelper.humanReadableSummary(for: printFilenameTemplate, l10n: l10n)
                        ) {
                            navigationPath.append(.printExport)
                        }
                    }

                    // Group 2: 模型与同步
                    SettingsGroupCard(title: l10n.t("settings.group.ai_sync")) {
                        SettingsRowButton(
                            icon: "sparkles",
                            tint: colorScheme == .dark
                                ? Color(red: 0.816, green: 0.549, blue: 1.000) // #D08CFF
                                : Color(red: 0.522, green: 0.251, blue: 0.690), // #8540B0
                            title: l10n.t("settings.ai_models"),
                            value: aiSummary
                        ) {
                            navigationPath.append(.aiModels)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "cloud",
                            tint: colorScheme == .dark
                                ? Color(red: 0.251, green: 0.784, blue: 0.878) // #40C8E0
                                : Color(red: 0.000, green: 0.447, blue: 0.498), // #00727F
                            title: l10n.t("settings.cloud_sync"),
                            value: syncSummary
                        ) {
                            navigationPath.append(.sync)
                        }
                    }

                    // Group 3: 数据与系统
                    SettingsGroupCard(title: l10n.t("settings.group.data_system")) {
                        SettingsRowButton(
                            icon: "archivebox",
                            tint: colorScheme == .dark
                                ? Color(red: 0.188, green: 0.820, blue: 0.345) // #30D158
                                : Color(red: 0.122, green: 0.478, blue: 0.208), // #1F7A35
                            title: l10n.t("settings.data_backup"),
                            value: backupSummary
                        ) {
                            navigationPath.append(.backup)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "wrench",
                            tint: colorScheme == .dark
                                ? Color(red: 0.682, green: 0.682, blue: 0.698) // #AEAEB2
                                : Color(red: 0.388, green: 0.388, blue: 0.400), // #636366
                            title: l10n.t("settings.diagnostics"),
                            value: diagnosticsSummary
                        ) {
                            navigationPath.append(.diagnostics)
                        }

                        SettingsRowDivider()

                        SettingsRowButton(
                            icon: "checkmark.shield",
                            tint: colorScheme == .dark
                                ? Color(red: 0.557, green: 0.541, blue: 1.000) // #8E8AFF
                                : Color(red: 0.294, green: 0.267, blue: 0.784), // #4B44C8
                            title: l10n.t("settings.signing_update"),
                            value: signingSummary
                        ) {
                            navigationPath.append(.signing)
                        }
                    }

                    // Quiet version footer
                    Text("\(l10n.t("app.name")) · v\(IosSignerService.currentAppVersion)")
                        .font(.footnote)
                        .foregroundStyle(QuietGlassColors.inkSecondary.opacity(0.8))
                        .padding(.top, 2)
                        .padding(.bottom, 24)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .topScrollEdgeOverlay(style: .rootTab)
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

    var shortLabel: String {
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

// MARK: - Quiet Glass Reusable Settings Components

struct SettingsGroupCard<Content: View>: View {
    let title: String?
    @ViewBuilder let content: Content

    init(title: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title, !title.isEmpty {
                Text(title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 2)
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
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(tint.opacity(colorScheme == .dark ? 0.18 : 0.12))
                .frame(width: 30, height: 30)
            Image(systemName: systemName)
                .font(.system(size: 15.5, weight: .medium))
                .symbolVariant(.none)
                .foregroundStyle(tint)
        }
    }
}

/// Standard iOS single-line left/right index row aligned with `SettingsPage.tsx`.
struct SettingsRowButton: View {
    let icon: String
    let tint: Color
    let title: String
    let value: String?
    let action: () -> Void

    init(
        icon: String,
        tint: Color,
        title: String,
        value: String? = nil,
        action: @escaping () -> Void
    ) {
        self.icon = icon
        self.tint = tint
        self.title = title
        self.value = value
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                SettingsTintedIcon(systemName: icon, tint: tint)

                Text(title)
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .lineLimit(1)

                Spacer(minLength: 8)

                if let value, !value.isEmpty {
                    Text(value)
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .monospacedDigit()
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(QuietGlassColors.inkSecondary.opacity(0.55))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(minHeight: 52)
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
            .padding(.horizontal, 14)
            .padding(.top, -10)
    }
}
