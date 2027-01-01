import SwiftUI

/// Dedicated Print & PDF Export settings subpage (filename template editor & default layout prefs).
struct PrintExportSettingsView: View {
    @Environment(AppLocalization.self) private var l10n

    @AppStorage(AppPreferenceKeys.printFilenameTemplate)
    private var printFilenameTemplate: String = PrintFilenameTemplateHelper.defaultTemplate
    @AppStorage(AppPreferenceKeys.defaultPrintPaper)
    private var defaultPrintPaper: String = "a4"
    @AppStorage(AppPreferenceKeys.defaultPrintColumns)
    private var defaultPrintColumns: Int = 2
    @AppStorage(AppPreferenceKeys.defaultPrintAnswerSpace)
    private var defaultPrintAnswerSpace: String = "normal"

    @State private var templateDraft: String = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                // Default print layout preferences
                SettingsGroupCard(title: l10n.t("settings.print_defaults_title")) {
                    VStack(alignment: .leading, spacing: 14) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(l10n.t("settings.print_paper_label"))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            Picker(l10n.t("settings.print_paper_label"), selection: $defaultPrintPaper) {
                                Text(l10n.t("print.paper_a4")).tag("a4")
                                Text(l10n.t("print.paper_16k")).tag("16k")
                            }
                            .pickerStyle(.segmented)
                        }

                        SettingsRowDivider(leadingInset: 0)

                        VStack(alignment: .leading, spacing: 6) {
                            Text(l10n.t("settings.print_columns_label"))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            Picker(l10n.t("settings.print_columns_label"), selection: $defaultPrintColumns) {
                                Text(l10n.t("print.columns_single")).tag(1)
                                Text(l10n.t("print.columns_double")).tag(2)
                            }
                            .pickerStyle(.segmented)
                        }

                        SettingsRowDivider(leadingInset: 0)

                        VStack(alignment: .leading, spacing: 6) {
                            Text(l10n.t("settings.print_space_label"))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            Picker(l10n.t("settings.print_space_label"), selection: $defaultPrintAnswerSpace) {
                                Text(l10n.t("settings.print_space_none")).tag("none")
                                Text(l10n.t("settings.print_space_compact")).tag("compact")
                                Text(l10n.t("settings.print_space_normal")).tag("normal")
                                Text(l10n.t("settings.print_space_spacious")).tag("spacious")
                            }
                            .pickerStyle(.segmented)
                        }
                    }
                    .padding(14)
                }

                // Print Filename Template
                SettingsGroupCard(title: l10n.t("settings.print_template_title")) {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(l10n.format("settings.print_template_current", PrintFilenameTemplateHelper.humanReadableSummary(for: templateDraft, l10n: l10n)))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                            Text(l10n.format("settings.print_template_preview", PrintFilenameTemplateHelper.previewFilename(for: templateDraft, l10n: l10n)))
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
                                    Text("+ \(l10n.t(token.labelKey))")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(QuietGlassColors.accentText)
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
                            Text(l10n.t("settings.print_template_presets"))
                                .font(.caption.weight(.medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            ForEach(PrintFilenameTemplateHelper.presets) { preset in
                                Button {
                                    templateDraft = preset.template
                                } label: {
                                    HStack {
                                        Text(PrintFilenameTemplateHelper.humanReadableSummary(for: preset.template, l10n: l10n))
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
        .topScrollEdgeOverlay(style: .subpage)
        .navigationTitle(l10n.t("settings.print_export"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            templateDraft = printFilenameTemplate
        }
    }
}
