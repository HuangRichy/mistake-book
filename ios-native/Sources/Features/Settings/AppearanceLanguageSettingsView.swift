import SwiftUI

/// Native SwiftUI Appearance & Language subpage using `Form`, native segmented `Picker`,
/// and Follow-System + 4-locale picker (zero raw locale codes exposed).
struct AppearanceLanguageSettingsView: View {
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @AppStorage(AppPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue
    @AppStorage(AppPreferenceKeys.glassStyle)
    private var glassStyleRaw: String = "clear"

    var body: some View {
        Form {
            Section(l10n.t("appearance.theme_header")) {
                Picker(l10n.t("appearance.theme_header"), selection: $appearanceModeRaw) {
                    ForEach(AppearanceMode.allCases) { mode in
                        Text(mode.localizedName(l10n)).tag(mode.rawValue)
                    }
                }
                .pickerStyle(.segmented)
            }

            Section {
                Button {
                    l10n.setPreference(AppLocalization.autoPreference)
                } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(l10n.t("appearance.language_auto"))
                                .foregroundStyle(.primary)
                            Text(l10n.format("appearance.language_auto_desc", l10n.shortLabel(for: resolvedSystemDisplayCode)))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if l10n.preference == AppLocalization.autoPreference {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(Color(uiColor: .systemBlue))
                        }
                    }
                }

                ForEach(AppLocaleOption.allCases) { locale in
                    Button {
                        l10n.setPreference(locale.rawValue)
                    } label: {
                        HStack {
                            Text(locale.displayName)
                                .foregroundStyle(.primary)
                            Spacer()
                            if l10n.preference == locale.rawValue {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Color(uiColor: .systemBlue))
                            }
                        }
                    }
                }
            } header: {
                Text(l10n.t("appearance.language_header"))
            } footer: {
                Text(l10n.t("appearance.language_footer"))
            }

            Section {
                Picker(l10n.t("appearance.glass_header"), selection: $glassStyleRaw) {
                    Text(l10n.t("appearance.glass_clear")).tag("clear")
                    Text(l10n.t("appearance.glass_standard")).tag("regular")
                }
                .pickerStyle(.segmented)
                .disabled(reduceTransparency)
            } header: {
                HStack {
                    Text(l10n.t("appearance.glass_header"))
                    Spacer()
                    Text(glassStateLabel)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .textCase(nil)
                }
            } footer: {
                Text(
                    reduceTransparency
                        ? l10n.t("appearance.glass_footer_reduced")
                        : l10n.t("appearance.glass_footer")
                )
            }
        }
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
