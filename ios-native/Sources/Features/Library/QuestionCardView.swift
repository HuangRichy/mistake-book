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
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)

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
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            shape
                .fill(QuietGlassColors.cardBackground)
                .overlay {
                    if isSelected {
                        shape.fill(QuietGlassColors.accentBlueSoft)
                    }
                }
        }
        .overlay(
            shape.strokeBorder(
                isSelected ? QuietGlassColors.accentBlue : QuietGlassColors.hairline,
                lineWidth: isSelected ? 1.5 : 0.75
            )
        )
        .shadow(
            color: Color.black.opacity(colorScheme == .dark ? 0.0 : 0.035),
            radius: 10,
            x: 0,
            y: 3
        )
        .task(id: imageBlobKey) {
            await loadThumbnailIfNeeded()
        }
    }

    // MARK: - Subviews

    private var headerRow: some View {
        HStack(spacing: 8) {
            if isSelecting {
                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(isSelected ? QuietGlassColors.accentBlue : QuietGlassColors.inkSecondary)
            }

            Text(question.subject.isEmpty ? l10n.t("library.unfiled") : question.subject)
                .font(.caption.weight(.semibold))
                .foregroundStyle(QuietGlassColors.accentText)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(QuietGlassColors.accentBlueSoft, in: Capsule())

            if let folderName, !folderName.isEmpty {
                HStack(spacing: 3) {
                    Image(systemName: "folder")
                        .font(.system(size: 10))
                    Text(folderName)
                        .font(.caption)
                        .lineLimit(1)
                }
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(QuietGlassColors.noteSurface, in: Capsule())
            }

            Spacer(minLength: 4)

            Text(formattedDate)
                .font(.caption2)
                .foregroundStyle(QuietGlassColors.inkSecondary)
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
                    LinearGradient(
                        colors: [
                            QuietGlassColors.cardBackground.opacity(0),
                            QuietGlassColors.cardBackground
                        ],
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
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .background(
                    QuietGlassColors.noteSurface,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
        } else {
            Text(question.markdownContent.isEmpty ? "…" : question.markdownContent)
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkPrimary)
                .lineLimit(3)
        }
    }

    private var tagsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(question.tags, id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(QuietGlassColors.noteSurface, in: Capsule())
                }
            }
        }
    }

    /// Rounded gray note chip with NO vertical accent bar.
    private func noteChip(_ note: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "note.text")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .padding(.top, 2)
            Text(note)
                .font(.footnote)
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            QuietGlassColors.noteSurface,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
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
