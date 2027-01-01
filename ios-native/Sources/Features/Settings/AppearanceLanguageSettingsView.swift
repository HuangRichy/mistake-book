import SwiftUI

/// Appearance (System / Light / Dark with SF Symbols icons), Follow-System + 4-locale picker
/// (zero raw locale codes exposed), and Liquid Glass surface style toggle aligned 1:1 with `AppearanceSubpage.tsx`.
struct AppearanceLanguageSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @AppStorage(AppPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue
    @AppStorage(AppPreferenceKeys.glassStyle)
    private var glassStyleRaw: String = "clear"

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                // 1. 主题外观（带 SF Symbols 图标的分段控制器）
                SettingsGroupCard(title: l10n.t("appearance.theme_header")) {
                    QuietGlassSegmentedControl(
                        options: AppearanceMode.allCases.map { mode in
                            QuietGlassSegmentOption(
                                value: mode.rawValue,
                                title: mode.localizedName(l10n),
                                systemImage: mode.systemIcon
                            )
                        },
                        selection: $appearanceModeRaw
                    )
                    .padding(14)
                }

                // 2. 语言 · Language（跟随系统 + 四语，不暴露技术语言代码）
                SettingsGroupCard(title: l10n.t("appearance.language_header")) {
                    Button {
                        l10n.setPreference(AppLocalization.autoPreference)
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(l10n.t("appearance.language_auto"))
                                    .font(.system(size: 16))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Text(l10n.format("appearance.language_auto_desc", l10n.shortLabel(for: resolvedSystemDisplayCode)))
                                    .font(.footnote)
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                            }
                            Spacer()
                            if l10n.preference == AppLocalization.autoPreference {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(QuietGlassColors.accentBlue)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .frame(minHeight: 50)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    ForEach(AppLocaleOption.allCases) { locale in
                        SettingsRowDivider(leadingInset: 14)
                        Button {
                            l10n.setPreference(locale.rawValue)
                        } label: {
                            HStack(spacing: 12) {
                                Text(locale.displayName)
                                    .font(.system(size: 16))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Spacer()
                                if l10n.preference == locale.rawValue {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(QuietGlassColors.accentBlue)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .frame(minHeight: 50)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                SettingsSectionFooter(text: l10n.t("appearance.language_footer"))

                // 3. 液态玻璃质感（带 drop / square.3.layers.3d 图标）
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(l10n.t("appearance.glass_header"))
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                        Spacer()
                        Text(glassStateLabel)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 2)

                    SettingsGroupCard {
                        QuietGlassSegmentedControl(
                            options: [
                                QuietGlassSegmentOption(
                                    value: "clear",
                                    title: l10n.t("appearance.glass_clear"),
                                    systemImage: "drop"
                                ),
                                QuietGlassSegmentOption(
                                    value: "regular",
                                    title: l10n.t("appearance.glass_standard"),
                                    systemImage: "square.3.layers.3d"
                                )
                            ],
                            selection: $glassStyleRaw,
                            isDisabled: reduceTransparency
                        )
                        .padding(14)
                    }
                }
                SettingsSectionFooter(
                    text: reduceTransparency
                        ? l10n.t("appearance.glass_footer_reduced")
                        : l10n.t("appearance.glass_footer")
                )
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .topScrollEdgeOverlay(style: .subpage)
        .navigationTitle(l10n.t("settings.appearance_language"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }

    private var resolvedSystemDisplayCode: String {
        l10n.preference == AppLocalization.autoPreference
            ? l10n.languageCode
            : AppLocalization.resolveSystemLanguage()
    }

    private var glassStateLabel: String {
        if reduceTransparency {
            return l10n.t("appearance.glass_a11y_override")
        }
        return glassStyleRaw == "clear"
            ? l10n.t("appearance.glass_clear")
            : l10n.t("appearance.glass_standard")
    }
}
