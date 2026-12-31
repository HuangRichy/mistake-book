import SwiftUI

/// Appearance (System / Light / Dark OLED), 4-locale picker, and print filename template editor.
struct AppearanceLanguageSettingsView: View {
    @AppStorage(SettingsPreferenceKeys.appearanceMode)
    private var appearanceModeRaw: String = AppearanceMode.system.rawValue
    @AppStorage(SettingsPreferenceKeys.appLocale)
    private var appLocaleRaw: String = AppLocaleOption.zhHans.rawValue
    @AppStorage(SettingsPreferenceKeys.printFilenameTemplate)
    private var printFilenameTemplate: String = PrintFilenameTemplateHelper.defaultTemplate

    @State private var templateDraft: String = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Appearance
                SettingsGroupCard(title: "外观") {
                    VStack(alignment: .leading, spacing: 12) {
                        Picker("外观模式", selection: $appearanceModeRaw) {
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
                                 ? "深色模式采用纯黑 OLED 画布，配合 #15171C 卡片层次。"
                                 : "浅色模式采用 Quiet Glass 柔和灰白底与纯白浮层卡片。")
                                .font(.footnote)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                    }
                    .padding(14)
                }

                // Language
                SettingsGroupCard(title: "语言") {
                    ForEach(Array(AppLocaleOption.allCases.enumerated()), id: \.element.id) { index, locale in
                        if index > 0 {
                            SettingsRowDivider()
                        }
                        Button {
                            appLocaleRaw = locale.rawValue
                        } label: {
                            HStack(spacing: 12) {
                                Text(locale.displayName)
                                    .font(.body)
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                Spacer()
                                Text(locale.rawValue)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                                if appLocaleRaw == locale.rawValue {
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
                SettingsSectionFooter(text: "切换界面语言后，部分系统文案将在下次重启应用时完全生效。")

                // Print Filename Template
                SettingsGroupCard(title: "打印 PDF 命名模板") {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("当前格式：\(PrintFilenameTemplateHelper.humanReadableSummary(for: templateDraft))")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text("预览：\(PrintFilenameTemplateHelper.previewFilename(for: templateDraft))")
                                .font(.caption.monospaced())
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }

                        TextField("{folder}-{title}-{date}", text: $templateDraft)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.noteSurface)
                            )
                            .onChange(of: templateDraft) { _, newValue in
                                let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                                printFilenameTemplate = trimmed.isEmpty
                                    ? PrintFilenameTemplateHelper.defaultTemplate
                                    : trimmed
                            }

                        // Token chips
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 84), spacing: 8)], spacing: 8) {
                            ForEach(PrintFilenameTemplateHelper.tokens) { token in
                                Button {
                                    if templateDraft.isEmpty || templateDraft.hasSuffix("-") || templateDraft.hasSuffix("_") {
                                        templateDraft += token.token
                                    } else {
                                        templateDraft += "-\(token.token)"
                                    }
                                } label: {
                                    Text("+ \(token.label)")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(QuietGlassColors.accentBlue)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 7)
                                        .background(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .fill(QuietGlassColors.accentBlueSoft)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }

                        SettingsRowDivider(leadingInset: 0)

                        VStack(alignment: .leading, spacing: 6) {
                            Text("常用预设")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            ForEach(PrintFilenameTemplateHelper.presets) { preset in
                                Button {
                                    templateDraft = preset.template
                                } label: {
                                    HStack {
                                        Text(preset.sampleLabel)
                                            .font(.subheadline)
                                            .foregroundStyle(QuietGlassColors.inkPrimary)
                                        Spacer()
                                        if templateDraft == preset.template {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundStyle(QuietGlassColors.accentBlue)
                                        }
                                    }
                                    .padding(.vertical, 6)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(14)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        .navigationTitle("外观与语言")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            templateDraft = printFilenameTemplate
        }
    }
}
