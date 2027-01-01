import SwiftUI

/// Appearance (System / Light / Dark OLED) and reactive 4-locale picker.
struct AppearanceLanguageSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @AppStorage(AppPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Appearance
                SettingsGroupCard(title: l10n.t("settings.appearance_section")) {
                    VStack(alignment: .leading, spacing: 12) {
                        Picker(l10n.t("settings.appearance_mode"), selection: $appearanceModeRaw) {
                            ForEach(AppearanceMode.allCases) { mode in
                                Text(mode.displayName).tag(mode.rawValue)
                            }
                        }
                        .pickerStyle(.segmented)

                        HStack(spacing: 10) {
                            Circle()
                                .fill(appearanceModeRaw == AppearanceMode.dark.rawValue ? Color.black : Color(red: 0.96, green: 0.965, blue: 0.973))
                                .frame(width: 22, height: 22)
                                .overlay(Circle().strokeBorder(QuietGlassColors.hairline, lineWidth: 1))
                            Text(appearanceModeRaw == AppearanceMode.dark.rawValue
                                 ? l10n.t("settings.appearance_dark_desc")
                                 : l10n.t("settings.appearance_light_desc"))
                                .font(.footnote)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                    }
                    .padding(14)
                }

                // Language
                SettingsGroupCard(title: l10n.t("settings.language_section")) {
                    ForEach(Array(AppLocaleOption.allCases.enumerated()), id: \.element.id) { index, locale in
                        if index > 0 {
                            SettingsRowDivider()
                        }
                        Button {
                            l10n.setLanguage(locale.rawValue)
                        } label: {
                            HStack(spacing: 12) {
                                Text(locale.displayName)
                                    .font(.body)
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Spacer()
                                Text(locale.rawValue)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                if l10n.languageCode == locale.rawValue {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(QuietGlassColors.accentBlue)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                SettingsSectionFooter(text: l10n.t("settings.language_footer"))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle(l10n.t("settings.appearance_language"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
    }
}
