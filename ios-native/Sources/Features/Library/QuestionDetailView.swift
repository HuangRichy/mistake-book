import SwiftUI
import UIKit

struct QuestionDetailView: View {
    let questionId: String

    @Environment(MistakeCoreService.self) private var core
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    private enum DetailPane: String, CaseIterable {
        case rendered
        case original
    }

    @State private var activePane: DetailPane = .rendered
    @State private var islandHeight: CGFloat = 120
    @State private var originalImage: UIImage?
    @State private var zoomScale: CGFloat = 1.0
    @State private var lastZoomScale: CGFloat = 1.0
    @State private var isEditSheetPresented = false
    @State private var showDeleteConfirm = false

    private var question: MistakeQuestion? {
        core.questions.first(where: { $0.id == questionId })
    }

    var body: some View {
        Group {
            if let question {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        metaHeader(question)

                        Picker("", selection: $activePane) {
                            Text(l10n.t("library.rendered_content"))
                                .tag(DetailPane.rendered)
                            Text(l10n.t("library.original_image"))
                                .tag(DetailPane.original)
                        }
                        .pickerStyle(.segmented)

                        if activePane == .rendered {
                            renderedCard(question)
                        } else {
                            originalImageCard(question)
                        }

                        if let note = question.userNote?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !note.isEmpty {
                            infoCard(
                                title: l10n.t("library.user_note"),
                                icon: "note.text",
                                surface: QuietGlassColors.noteSurface
                            ) {
                                Text(note)
                                    .font(.body)
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }

                        if let analysis = question.aiAnalysis?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !analysis.isEmpty {
                            infoCard(
                                title: l10n.t("library.ai_analysis"),
                                icon: "sparkles",
                                surface: QuietGlassColors.cardBackground
                            ) {
                                Text(analysis)
                                    .font(.body)
                                    .foregroundStyle(QuietGlassColors.inkPrimary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }

                        actionRow(question)
                    }
                    .padding(16)
                    .padding(.bottom, 28)
                }
                .background(QuietGlassColors.pageBackground.ignoresSafeArea())
                .topScrollEdgeOverlay(style: .subpage)
                .task(id: question.id) {
                    await loadOriginalImage(for: question)
                }
                .sheet(isPresented: $isEditSheetPresented) {
                    QuestionEditSheet(question: question)
                        .environment(core)
                        .environment(l10n)
                }
                .confirmationDialog(
                    l10n.t("library.delete_confirm_title"),
                    isPresented: $showDeleteConfirm,
                    titleVisibility: .visible
                ) {
                    Button(l10n.t("common.delete"), role: .destructive) {
                        try? core.deleteQuestions(ids: [question.id])
                        dismiss()
                    }
                    Button(l10n.t("common.cancel"), role: .cancel) {}
                }
            } else {
                ContentUnavailableView(
                    l10n.t("library.empty_title"),
                    systemImage: "doc.questionmark"
                )
            }
        }
        .navigationTitle(l10n.t("library.detail_title"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(l10n.t("common.edit")) {
                    isEditSheetPresented = true
                }
                .disabled(question == nil)
            }
        }
    }

    private func metaHeader(_ question: MistakeQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(question.subject)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(QuietGlassColors.activePillForeground)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(QuietGlassColors.activePillBackground, in: Capsule())

                if let folderId = question.folderId,
                   let folder = core.folders.first(where: { $0.id == folderId }) {
                    Label(folder.name, systemImage: "folder")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(QuietGlassColors.cardBackground, in: Capsule())
                        .overlay(Capsule().strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75))
                }

                Spacer()

                Text("\(Int(question.answerSpaceMm.rounded())) mm")
                    .font(.caption)
                    .foregroundStyle(QuietGlassColors.inkSecondary)
            }

            if !question.tags.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(question.tags, id: \.self) { tag in
                            Text("#\(tag)")
                                .font(.caption)
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(QuietGlassColors.noteSurface, in: Capsule())
                        }
                    }
                }
            }
        }
    }

    private func renderedCard(_ question: MistakeQuestion) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if !question.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                FormulaWebViewIsland(
                    markdown: question.markdownContent,
                    colorScheme: colorScheme,
                    onHeightChange: { height in
                        let clamped = max(height, 48)
                        if abs(clamped - islandHeight) > 1 {
                            islandHeight = clamped
                        }
                    }
                )
                .frame(height: islandHeight)
            } else if let originalImage {
                Image(uiImage: originalImage)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else {
                Text(l10n.t("common.loading"))
                    .font(.subheadline)
                    .foregroundStyle(QuietGlassColors.inkSecondary)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            QuietGlassColors.cardBackground,
            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
    }

    private func originalImageCard(_ question: MistakeQuestion) -> some View {
        Group {
            if let originalImage {
                Image(uiImage: originalImage)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(zoomScale)
                    .gesture(
                        MagnificationGesture()
                            .onChanged { value in
                                zoomScale = min(max(lastZoomScale * value, 1.0), 4.0)
                            }
                            .onEnded { _ in
                                lastZoomScale = zoomScale
                            }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.snappy(duration: 0.22)) {
                            zoomScale = zoomScale > 1.2 ? 1.0 : 2.2
                            lastZoomScale = zoomScale
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "photo")
                        .font(.title2)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                    Text(question.sourceBlobKey)
                        .font(.caption)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
                .frame(maxWidth: .infinity, minHeight: 180)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity)
        .background(
            QuietGlassColors.cardBackground,
            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
    }

    private func infoCard<Content: View>(
        title: String,
        icon: String,
        surface: Color,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(QuietGlassColors.inkSecondary)
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            surface,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
    }

    private func actionRow(_ question: MistakeQuestion) -> some View {
        HStack(spacing: 12) {
            Button {
                router.openPrintPreview(questionIds: [question.id])
            } label: {
                Label(l10n.t("library.print_this"), systemImage: "printer")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(QuietGlassColors.accentBlue)
                    .foregroundStyle(.white)
                    .clipShape(Capsule())
            }

            Button(role: .destructive) {
                showDeleteConfirm = true
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 48, height: 48)
                    .background(QuietGlassColors.dangerSoft)
                    .foregroundStyle(QuietGlassColors.danger)
                    .clipShape(Circle())
            }
        }
    }

    private func loadOriginalImage(for question: MistakeQuestion) async {
        let key = question.croppedQuestionBlobKey ?? question.sourceBlobKey
        let fallbackKey = question.sourceBlobKey
        let data = core.readBlob(key: key) ?? core.readBlob(key: fallbackKey)
        guard let data else {
            originalImage = nil
            return
        }
        originalImage = await Task.detached(priority: .userInitiated) {
            UIImage(data: data)
        }.value
    }
}

private struct QuestionEditSheet: View {
    let question: MistakeQuestion

    @Environment(MistakeCoreService.self) private var core
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.dismiss) private var dismiss

    @State private var subject: String
    @State private var selectedFolderId: String?
    @State private var tagsText: String
    @State private var userNote: String
    @State private var markdownContent: String
    @State private var answerSpaceMm: Double

    init(question: MistakeQuestion) {
        self.question = question
        _subject = State(initialValue: question.subject)
        _selectedFolderId = State(initialValue: question.folderId)
        _tagsText = State(initialValue: question.tags.joined(separator: ", "))
        _userNote = State(initialValue: question.userNote ?? "")
        _markdownContent = State(initialValue: question.markdownContent)
        _answerSpaceMm = State(initialValue: question.answerSpaceMm)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                    VStack(alignment: .leading, spacing: 0) {
                        QuietGlassSectionHeader(title: l10n.t("library.subject"), style: .subpage)
                        QuietGlassCard {
                            TextField(l10n.t("library.subject"), text: $subject)
                                .font(.system(size: QuietGlassTokens.Typography.rowTitle))
                                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                                .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                                .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)

                            QuietGlassDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

                            Menu {
                                Button {
                                    selectedFolderId = nil
                                } label: {
                                    if selectedFolderId == nil {
                                        Label(l10n.t("library.unfiled"), systemImage: "checkmark")
                                    } else {
                                        Text(l10n.t("library.unfiled"))
                                    }
                                }
                                ForEach(core.folders, id: \.id) { folder in
                                    Button {
                                        selectedFolderId = folder.id
                                    } label: {
                                        if selectedFolderId == folder.id {
                                            Label(folder.name, systemImage: "checkmark")
                                        } else {
                                            Text(folder.name)
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: QuietGlassTokens.Spacing.rowGap) {
                                    Text(l10n.t("library.move_to_folder"))
                                        .font(.system(size: QuietGlassTokens.Typography.rowTitle))
                                        .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                                    Spacer(minLength: 8)
                                    Text(selectedFolderLabel)
                                        .font(.system(size: QuietGlassTokens.Typography.rowValue))
                                        .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                                        .lineLimit(1)
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(QuietGlassTokens.Colors.textTertiary)
                                }
                                .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                                .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            QuietGlassDivider(leadingInset: QuietGlassTokens.Spacing.dividerInsetPlain)

                            TextField(l10n.t("library.tags_placeholder"), text: $tagsText)
                                .font(.system(size: QuietGlassTokens.Typography.rowTitle))
                                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                                .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                                .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)
                        }
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        QuietGlassSectionHeader(title: l10n.t("library.user_note"), style: .subpage)
                        QuietGlassCard {
                            TextField(
                                l10n.t("library.add_note_placeholder"),
                                text: $userNote,
                                axis: .vertical
                            )
                            .font(.system(size: QuietGlassTokens.Typography.rowValue))
                            .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                            .lineLimit(3...6)
                            .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                            .padding(.vertical, 12)
                        }
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        QuietGlassSectionHeader(title: l10n.t("library.answer_space"), style: .subpage)
                        QuietGlassCard {
                            HStack(spacing: 12) {
                                Slider(value: $answerSpaceMm, in: 0...120, step: 5)
                                    .tint(QuietGlassTokens.Colors.accentFill)
                                Text("\(Int(answerSpaceMm.rounded())) mm")
                                    .font(.system(size: QuietGlassTokens.Typography.rowValue).monospacedDigit())
                                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                                    .frame(width: 60, alignment: .trailing)
                            }
                            .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                            .padding(.vertical, 12)
                            .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)
                        }
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        QuietGlassSectionHeader(title: l10n.t("library.rendered_content"), style: .subpage)
                        QuietGlassCard {
                            TextEditor(text: $markdownContent)
                                .font(.system(.footnote, design: .monospaced))
                                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                                .scrollContentBackground(.hidden)
                                .frame(minHeight: 160)
                                .padding(12)
                        }
                    }
                }
                .padding(.horizontal, QuietGlassTokens.Spacing.pageHorizontal)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(QuietGlassTokens.Colors.pageBackground.ignoresSafeArea())
            .topScrollEdgeOverlay(style: .subpage)
            .navigationTitle(l10n.t("common.edit"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(l10n.t("common.cancel")) {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(l10n.t("common.save")) {
                        saveChanges()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }

    private var selectedFolderLabel: String {
        if let selectedFolderId,
           let folder = core.folders.first(where: { $0.id == selectedFolderId }) {
            return folder.name
        }
        return l10n.t("library.unfiled")
    }

    private func saveChanges() {
        var updated = question
        updated.subject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.folderId = selectedFolderId
        updated.tags = tagsText
            .split(whereSeparator: { $0 == "," || $0 == "，" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let trimmedNote = userNote.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.userNote = trimmedNote.isEmpty ? nil : trimmedNote
        updated.markdownContent = markdownContent
        updated.answerSpaceMm = answerSpaceMm
        updated.updatedAt = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())

        try? core.saveQuestion(updated)
        dismiss()
    }
}
