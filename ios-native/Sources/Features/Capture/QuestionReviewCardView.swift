import SwiftUI
import UIKit

/// Review sheet for recognized draft questions before committing them to `MistakeCoreService`.
/// Reuses `FormulaWebViewIsland` for offline KaTeX math preview and supports cross-page merging.
struct QuestionReviewSheet: View {
    @Bindable var coordinator: CapturePipelineCoordinator

    @Environment(AppRouter.self) private var router
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var editingItemId: String?
    @State private var saveError: String?
    @State private var savedBannerText: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(spacing: 14) {
                    if let error = saveError {
                        Text(error)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(QuietGlassColors.danger)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.dangerSoft)
                            )
                    }

                    if let banner = savedBannerText {
                        Text(banner)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(QuietGlassColors.success)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(QuietGlassColors.success.opacity(0.12))
                            )
                    }

                    if coordinator.reviewItems.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "doc.text.magnifyingglass")
                                .font(.system(size: 36))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                            Text("暂无待审校题目")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                        .padding(.vertical, 60)
                    } else {
                        ForEach($coordinator.reviewItems) { $item in
                            QuestionReviewCardView(
                                item: $item,
                                colorScheme: colorScheme,
                                onEditMarkdown: { editingItemId = item.id },
                                onMergeWithNext: item.mergeCandidateNextId != nil ? {
                                    coordinator.mergeWithNext(itemId: item.id)
                                } : nil,
                                onSaveSingle: {
                                    do {
                                        try coordinator.saveQuestion(itemId: item.id, router: router)
                                        saveError = nil
                                    } catch {
                                        saveError = error.localizedDescription
                                    }
                                }
                            )
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle("审校入库（\(coordinator.reviewItems.count)）")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("返回") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("全部保存") {
                        do {
                            let count = try coordinator.saveAll(router: router)
                            saveError = nil
                            savedBannerText = "已保存 \(count) 道错题到题库"
                            if count > 0 {
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                                    dismiss()
                                }
                            }
                        } catch {
                            saveError = error.localizedDescription
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(coordinator.reviewItems.allSatisfy(\.saveSucceeded))
                }
            }
            .sheet(isPresented: Binding(
                get: { editingItemId != nil },
                set: { if !$0 { editingItemId = nil } }
            )) {
                if let id = editingItemId,
                   let idx = coordinator.reviewItems.firstIndex(where: { $0.id == id }) {
                    MarkdownDraftEditorSheet(
                        markdown: $coordinator.reviewItems[idx].draft.markdownContent
                    )
                }
            }
        }
    }
}

/// Individual question review card displaying cropped preview, offline KaTeX math preview,
/// subject/render-mode controls, and cross-page continuation merge trigger.
struct QuestionReviewCardView: View {
    @Binding var item: ReviewableQuestionItem
    let colorScheme: ColorScheme
    let onEditMarkdown: () -> Void
    let onMergeWithNext: (() -> Void)?
    let onSaveSingle: () -> Void

    private static let subjects = ["数学", "物理", "化学", "生物", "语文", "英语", "历史", "地理", "政治"]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Header row
            HStack(spacing: 8) {
                if let label = item.draft.label, !label.isEmpty {
                    Text("题 \(label)")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(QuietGlassColors.accentBlue)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                }

                Menu {
                    ForEach(Self.subjects, id: \.self) { subject in
                        Button(subject) { item.draft.subject = subject }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(item.draft.subject)
                            .font(.system(size: 13, weight: .medium))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(QuietGlassColors.noteSurface))
                }

                if item.isCrossPageMerged {
                    Text("已合并跨页")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.success)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(QuietGlassColors.success.opacity(0.14)))
                }

                Spacer()

                if item.saveSucceeded {
                    Label("已入库", systemImage: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.success)
                } else {
                    Button("保存", action: onSaveSingle)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.accentBlue)
                }
            }

            // Cropped question image preview
            if let data = item.croppedPreviewData, let uiImage = UIImage(data: data) {
                Image(uiImage: uiImage)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxHeight: 160)
                    .frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
                    )
            }

            // Offline KaTeX formula preview island
            if !item.draft.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                FormulaWebViewIsland(
                    markdown: item.draft.markdownContent,
                    colorScheme: colorScheme
                )
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(QuietGlassColors.noteSurface.opacity(0.55))
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            // Compact controls row
            HStack(spacing: 12) {
                Picker("模式", selection: $item.draft.renderMode) {
                    Text("混合排版").tag("hybrid")
                    Text("原图裁剪").tag("crop_only")
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 180)

                Spacer()

                Button(action: onEditMarkdown) {
                    Label("编辑文本", systemImage: "square.and.pencil")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 10) {
                Text("作答留白 \(Int(item.draft.answerSpaceMm)) mm")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .frame(width: 96, alignment: .leading)
                Slider(value: $item.draft.answerSpaceMm, in: 0...120, step: 5)
                    .tint(QuietGlassColors.accentBlue)
            }

            // Cross-page continuation merge prompt
            if let onMerge = onMergeWithNext {
                Button(action: onMerge) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.triangle.merge")
                            .font(.system(size: 13, weight: .semibold))
                        Text("检测到下一题可能为跨页续题 · 点击合并")
                            .font(.system(size: 13, weight: .semibold))
                        Spacer()
                    }
                    .foregroundStyle(QuietGlassColors.accentBlue)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(QuietGlassColors.accentBlueSoft)
                    )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(16)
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

private struct MarkdownDraftEditorSheet: View {
    @Binding var markdown: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TextEditor(text: $markdown)
                .font(.system(size: 15, design: .monospaced))
                .padding(12)
                .background(QuietGlassColors.pageBackground)
                .navigationTitle("编辑题干 Markdown")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { dismiss() }
                            .fontWeight(.semibold)
                    }
                }
        }
    }
}
