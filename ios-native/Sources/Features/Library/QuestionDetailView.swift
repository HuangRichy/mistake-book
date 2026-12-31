import SwiftUI
import UIKit

struct QuestionDetailView: View {
    let questionId: String

    @Environment(MistakeCoreService.self) private var core
    @Environment(AppRouter.self) private var router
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
                            Text(NSLocalizedString("library.rendered_content", comment: ""))
                                .tag(DetailPane.rendered)
                            Text(NSLocalizedString("library.original_image", comment: ""))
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
                                title: NSLocalizedString("library.user_note", comment: ""),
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
                                title: NSLocalizedString("library.ai_analysis", comment: ""),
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
                .task(id: question.id) {
                    await loadOriginalImage(for: question)
                }
                .sheet(isPresented: $isEditSheetPresented) {
                    QuestionEditSheet(question: question)
                }
                .confirmationDialog(
                    NSLocalizedString("library.delete_confirm_title", comment: ""),
                    isPresented: $showDeleteConfirm,
                    titleVisibility: .visible
                ) {
                    Button(NSLocalizedString("common.delete", comment: ""), role: .destructive) {
                        try? core.deleteQuestions(ids: [question.id])
                        dismiss()
                    }
                    Button(NSLocalizedString("common.cancel", comment: ""), role: .cancel) {}
                }
            } else {
                ContentUnavailableView(
                    NSLocalizedString("library.empty_title", comment: ""),
                    systemImage: "doc.questionmark"
                )
            }
        }
        .navigationTitle(NSLocalizedString("library.detail_title", comment: ""))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(NSLocalizedString("common.edit", comment: "")) {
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
                Text(NSLocalizedString("common.loading", comment: ""))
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
                Label(NSLocalizedString("library.print_this", comment: ""), systemImage: "printer")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 48)
                    .background(QuietGlassColors.accentBlue)
                    .foregroundStyle(.white)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            }

            Button(role: .destructive) {
                showDeleteConfirm = true
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 48, height: 48)
                    .background(QuietGlassColors.dangerSoft)
                    .foregroundStyle(QuietGlassColors.danger)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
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
            Form {
                Section(NSLocalizedString("library.subject", comment: "")) {
                    TextField(NSLocalizedString("library.subject", comment: ""), text: $subject)
                    Picker(NSLocalizedString("library.move_to_folder", comment: ""), selection: $selectedFolderId) {
                        Text(NSLocalizedString("library.unfiled", comment: ""))
                            .tag(Optional<String>.none)
                        ForEach(core.folders, id: \.id) { folder in
                            Text(folder.name).tag(Optional(folder.id))
                        }
                    }
                    TextField(NSLocalizedString("library.tags_placeholder", comment: ""), text: $tagsText)
                }

                Section(NSLocalizedString("library.user_note", comment: "")) {
                    TextField(
                        NSLocalizedString("library.add_note_placeholder", comment: ""),
                        text: $userNote,
                        axis: .vertical
                    )
                    .lineLimit(3...6)
                }

                Section(NSLocalizedString("library.answer_space", comment: "")) {
                    HStack {
                        Slider(value: $answerSpaceMm, in: 0...120, step: 5)
                        Text("\(Int(answerSpaceMm.rounded())) mm")
                            .monospacedDigit()
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .frame(width: 60, alignment: .trailing)
                    }
                }

                Section(NSLocalizedString("library.rendered_content", comment: "")) {
                    TextEditor(text: $markdownContent)
                        .font(.system(.footnote, design: .monospaced))
                        .frame(minHeight: 160)
                }
            }
            .navigationTitle(NSLocalizedString("common.edit", comment: ""))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("common.cancel", comment: "")) {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(NSLocalizedString("common.save", comment: "")) {
                        saveChanges()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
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
