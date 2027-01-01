import SwiftUI
import UIKit

struct QuestionCardView: View {
    let question: MistakeQuestion
    let folderName: String?
    let isSelecting: Bool
    let isSelected: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(AppLocalization.self) private var l10n
    @State private var previewImage: UIImage?
    @State private var islandHeight: CGFloat = 56

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.card, style: .continuous)

        VStack(alignment: .leading, spacing: 10) {
            headerRow

            contentPreview

            if !question.tags.isEmpty {
                tagsRow
            }

            if let note = trimmedNote {
                noteChip(note)
            }
        }
        .padding(QuietGlassTokens.Spacing.questionCardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            shape.fill(
                isSelected
                    ? QuietGlassTokens.Colors.cardSelectedBackground
                    : QuietGlassTokens.Colors.surface
            )
        )
        .overlay(
            shape.strokeBorder(
                isSelected
                    ? QuietGlassTokens.Colors.cardSelectedBorder
                    : QuietGlassTokens.Colors.cardBorder,
                lineWidth: isSelected
                    ? (colorScheme == .dark ? 1.5 : 2.0)
                    : QuietGlassTokens.Spacing.dividerWidth
            )
        )
        .shadow(
            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
            radius: QuietGlassTokens.Shadow.cardRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.cardY
        )
        .task(id: imageBlobKey) {
            await loadThumbnailIfNeeded()
        }
    }

    // MARK: - Subviews

    private var headerRow: some View {
        HStack(spacing: QuietGlassTokens.Spacing.questionCardMetaGap) {
            if isSelecting {
                ZStack {
                    if isSelected {
                        Circle()
                            .fill(QuietGlassTokens.Colors.accentFill)
                        Image(systemName: "checkmark")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(.white)
                    } else {
                        Circle()
                            .strokeBorder(
                                QuietGlassTokens.Colors.uncheckedCircleBorder,
                                lineWidth: 1.5
                            )
                    }
                }
                .frame(
                    width: QuietGlassTokens.Spacing.questionCardCheckSize,
                    height: QuietGlassTokens.Spacing.questionCardCheckSize
                )
            }

            Text(question.subject.isEmpty ? l10n.t("library.unfiled") : question.subject)
                .font(.system(size: QuietGlassTokens.Typography.tag, weight: .semibold))
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                .padding(.horizontal, QuietGlassTokens.Spacing.questionCardTagHorizontal)
                .frame(height: QuietGlassTokens.Spacing.questionCardTagHeight)
                .background(
                    QuietGlassTokens.Colors.surfaceSecondary,
                    in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.tag, style: .continuous)
                )

            if let folderName, !folderName.isEmpty {
                HStack(spacing: 3) {
                    Image(systemName: "folder")
                        .font(.system(size: 10, weight: .medium))
                    Text(folderName)
                        .font(.system(size: QuietGlassTokens.Typography.tag, weight: .medium))
                        .lineLimit(1)
                }
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                .padding(.horizontal, QuietGlassTokens.Spacing.questionCardTagHorizontal)
                .frame(height: QuietGlassTokens.Spacing.questionCardTagHeight)
                .background(
                    QuietGlassTokens.Colors.surfaceSecondary,
                    in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.tag, style: .continuous)
                )
            }

            Spacer(minLength: 4)

            Text(formattedDate)
                .font(.system(size: 12, weight: .regular).monospacedDigit())
                .foregroundStyle(QuietGlassTokens.Colors.textTertiary)
        }
    }

    @ViewBuilder
    private var contentPreview: some View {
        if question.renderMode == .hybrid && !question.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            FormulaWebViewIsland(
                markdown: previewMarkdownSnippet,
                colorScheme: colorScheme,
                onHeightChange: { newHeight in
                    let clamped = min(max(newHeight, 28), 180)
                    if abs(clamped - islandHeight) > 1 {
                        islandHeight = clamped
                    }
                }
            )
            .frame(height: islandHeight)
            .clipped()
            .allowsHitTesting(false)
            .overlay(alignment: .bottom) {
                if islandHeight >= 176 {
                    let fadeColor = isSelected
                        ? QuietGlassTokens.Colors.cardSelectedBackground
                        : QuietGlassTokens.Colors.surface
                    LinearGradient(
                        colors: [fadeColor.opacity(0), fadeColor],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 28)
                    .allowsHitTesting(false)
                }
            }
        } else if let previewImage {
            Image(uiImage: previewImage)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity, maxHeight: 168)
                .clipShape(RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.control, style: .continuous))
                .background(
                    QuietGlassTokens.Colors.surfaceSecondary,
                    in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.control, style: .continuous)
                )
        } else {
            Text(question.markdownContent.isEmpty ? "…" : question.markdownContent)
                .font(.subheadline)
                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                .lineLimit(3)
        }
    }

    private var tagsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(question.tags, id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.system(size: QuietGlassTokens.Typography.tag, weight: .medium))
                        .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                        .padding(.horizontal, 8)
                        .frame(height: 20)
                        .background(
                            QuietGlassTokens.Colors.surfaceSecondary,
                            in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.tag, style: .continuous)
                        )
                }
            }
        }
    }

    /// Rounded gray note box with NO vertical accent bar (1:1 match to `QuestionCard.tsx`).
    private func noteChip(_ note: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "note.text")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                .padding(.top, 2)
            Text(note)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
        }
        .padding(.horizontal, QuietGlassTokens.Spacing.questionCardNotePadH)
        .padding(.vertical, QuietGlassTokens.Spacing.questionCardNotePadV)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            QuietGlassTokens.Colors.surfaceSecondary,
            in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.noteBox, style: .continuous)
        )
    }

    // MARK: - Helpers

    private var trimmedNote: String? {
        guard let raw = question.userNote?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var previewMarkdownSnippet: String {
        let trimmed = question.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= 420 {
            return trimmed
        }
        let endIndex = trimmed.index(trimmed.startIndex, offsetBy: 420)
        return String(trimmed[..<endIndex]) + "…"
    }

    private var imageBlobKey: String? {
        if let cropKey = question.croppedQuestionBlobKey, !cropKey.isEmpty {
            return cropKey
        }
        return question.sourceBlobKey.isEmpty ? nil : question.sourceBlobKey
    }

    private var formattedDate: String {
        let date = Date(timeIntervalSince1970: TimeInterval(question.createdAt) / 1000.0)
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd"
        return formatter.string(from: date)
    }

    private func loadThumbnailIfNeeded() async {
        guard let key = imageBlobKey else {
            previewImage = nil
            return
        }
        if question.renderMode == .hybrid && !question.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return
        }
        let data = MistakeCoreService.shared.readBlob(key: key)
        guard let data else {
            previewImage = nil
            return
        }
        let decoded = await Task.detached(priority: .utility) {
            UIImage(data: data)
        }.value
        previewImage = decoded
    }
}
