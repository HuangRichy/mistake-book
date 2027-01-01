import SwiftUI

/// Native SwiftUI Print & PDF Export settings subpage using `Form` and native segmented `Picker`s.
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
        Form {
            Section(l10n.t("settings.print_defaults_title")) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(l10n.t("settings.print_paper_label"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Picker(l10n.t("settings.print_paper_label"), selection: $defaultPrintPaper) {
                        Text(l10n.t("print.paper_a4")).tag("a4")
                        Text(l10n.t("print.paper_16k")).tag("16k")
                    }
                    .pickerStyle(.segmented)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(l10n.t("settings.print_columns_label"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Picker(l10n.t("settings.print_columns_label"), selection: $defaultPrintColumns) {
                        Text(l10n.t("print.columns_single")).tag(1)
                        Text(l10n.t("print.columns_double")).tag(2)
                    }
                    .pickerStyle(.segmented)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(l10n.t("settings.print_space_label"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Picker(l10n.t("settings.print_space_label"), selection: $defaultPrintAnswerSpace) {
                        Text(l10n.t("settings.print_space_none")).tag("none")
                        Text(l10n.t("settings.print_space_compact")).tag("compact")
                        Text(l10n.t("settings.print_space_normal")).tag("normal")
                        Text(l10n.t("settings.print_space_spacious")).tag("spacious")
                    }
                    .pickerStyle(.segmented)
                }
            }

            Section(l10n.t("settings.print_template_title")) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(l10n.format("settings.print_template_current", PrintFilenameTemplateHelper.humanReadableSummary(for: templateDraft, l10n: l10n)))
                        .font(.subheadline.weight(.medium))
                    Text(l10n.format("settings.print_template_preview", PrintFilenameTemplateHelper.previewFilename(for: templateDraft, l10n: l10n)))
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }

                TextField("{folder}-{title}-{date}", text: $templateDraft)
                    .font(.subheadline.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onChange(of: templateDraft) { _, newValue in
                        let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                        printFilenameTemplate = trimmed.isEmpty
                            ? PrintFilenameTemplateHelper.defaultTemplate
                            : trimmed
                    }

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 88), spacing: 8)], spacing: 8) {
                    ForEach(PrintFilenameTemplateHelper.tokens) { token in
                        Button("+ \(l10n.t(token.labelKey))") {
                            if templateDraft.isEmpty || templateDraft.hasSuffix("-") || templateDraft.hasSuffix("_") {
                                templateDraft += token.token
                            } else {
                                templateDraft += "-\(token.token)"
                            }
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(.vertical, 2)
            }

            Section(l10n.t("settings.print_template_presets")) {
                ForEach(PrintFilenameTemplateHelper.presets) { preset in
                    Button {
                        templateDraft = preset.template
                    } label: {
                        HStack {
                            Text(PrintFilenameTemplateHelper.humanReadableSummary(for: preset.template, l10n: l10n))
                                .foregroundStyle(.primary)
                            Spacer()
                            if templateDraft == preset.template {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Color(uiColor: .systemBlue))
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle(l10n.t("settings.print_export"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            templateDraft = printFilenameTemplate
        }
    }
}
