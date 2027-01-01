import SwiftUI

/// Appearance (System / Light / Dark), Follow-System + 4-locale picker (no raw locale codes),
/// and Liquid Glass surface style toggle aligned 1:1 with `AppearanceSubpage.tsx` and `IMG_2674.heic`.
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
                // 1. 主题外观
                SettingsGroupCard(title: l10n.t("appearance.theme_header")) {
                    Picker(l10n.t("appearance.theme_header"), selection: $appearanceModeRaw) {
                        ForEach(AppearanceMode.allCases) { mode in
                            Label(mode.localizedName(l10n), systemImage: mode.systemIcon)
                                .tag(mode.rawValue)
                        }
                    }
                    .pickerStyle(.segmented)
                    .padding(14)
                }

                // 2. 语言 · Language (with Follow System, zero technical codes exposed)
                SettingsGroupCard(title: l10n.t("appearance.language_header")) {
                    Button {
                        l10n.setPreference(AppLocalization.autoPreference)
                    } label: {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(l10n.t("appearance.language_auto"))
                                    .font(.system(size: 16))
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Text(l10n.format("appearance.language_auto_desc", l10n.shortLabel(for: AppLocalization.resolveSystemLanguage())))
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

                // 3. 液态玻璃质感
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
                        Picker(l10n.t("appearance.glass_header"), selection: $glassStyleRaw) {
                            Label(l10n.t("appearance.glass_clear"), systemImage: "drop")
                                .tag("clear")
                            Label(l10n.t("appearance.glass_standard"), systemImage: "square.3.layers.3d")
                                .tag("regular")
                        }
                        .pickerStyle(.segmented)
                        .disabled(reduceTransparency)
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
        .navigationTitle(l10n.t("settings.appearance_language"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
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
