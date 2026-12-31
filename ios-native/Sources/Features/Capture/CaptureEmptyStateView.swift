import PhotosUI
import SwiftUI

/// Quiet Glass focal empty state for the Capture tab:
/// optional amber API-key banner, single large white hero card with native vector viewfinder illustration,
/// primary scan & secondary photo picker actions, and conditional resume-draft bar.
struct CaptureEmptyStateView: View {
    let missingApiKey: Bool
    let draftCount: Int
    let isImporting: Bool
    let importProgressText: String?
    @Binding var selectedPhotoItems: [PhotosPickerItem]
    let onTapConfigureApiKey: () -> Void
    let onTapCamera: () -> Void
    let onTapResumeDrafts: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                if missingApiKey {
                    Button(action: onTapConfigureApiKey) {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 14, weight: .semibold))
                            Text("尚未配置模型 API Key")
                                .font(.system(size: 14, weight: .medium))
                            Spacer(minLength: 4)
                            Text("去设置")
                                .font(.system(size: 14, weight: .semibold))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(QuietGlassColors.amberBannerText)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .fill(QuietGlassColors.amberBannerBg)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(QuietGlassColors.amberBannerText.opacity(0.18), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("尚未配置模型 API Key，前往设置")
                }

                heroCard

                if draftCount > 0 {
                    Button(action: onTapResumeDrafts) {
                        HStack(spacing: 10) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(QuietGlassColors.accentBlue)
                            Text("继续上次未完成的 \(draftCount) 页草稿")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(QuietGlassColors.inkSecondary)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 14)
                        .frame(maxWidth: .infinity)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(QuietGlassColors.cardBackground)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 32)
        }
        .background(QuietGlassColors.pageBackground.ignoresSafeArea())
    }

    private var heroCard: some View {
        VStack(spacing: 24) {
            ExamSheetVectorIllustration(colorScheme: colorScheme)
                .frame(height: 196)
                .frame(maxWidth: .infinity)
                .padding(.top, 8)

            VStack(spacing: 8) {
                Text("拍下整页试卷")
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                Text("自动识别题干、公式与配图，支持多页连拍与手动框选")
                    .font(.system(size: 14, weight: .regular))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(3)
                    .padding(.horizontal, 12)
            }

            VStack(spacing: 12) {
                Button(action: onTapCamera) {
                    HStack(spacing: 8) {
                        Image(systemName: "camera.viewfinder")
                            .font(.system(size: 17, weight: .semibold))
                        Text("拍照")
                            .font(.system(size: 16, weight: .semibold))
                    }
                    .foregroundStyle(Color.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(QuietGlassColors.accentBlue)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isImporting)

                PhotosPicker(
                    selection: $selectedPhotoItems,
                    maxSelectionCount: 20,
                    matching: .images
                ) {
                    HStack(spacing: 8) {
                        if isImporting {
                            ProgressView()
                                .controlSize(.small)
                            Text(importProgressText ?? "正在导入…")
                                .font(.system(size: 16, weight: .medium))
                        } else {
                            Image(systemName: "photo.on.rectangle.angled")
                                .font(.system(size: 16, weight: .medium))
                            Text("从相册选取")
                                .font(.system(size: 16, weight: .medium))
                        }
                    }
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(QuietGlassColors.noteSurface)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isImporting)
            }
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 26)
        .frame(maxWidth: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 28, style: .continuous)
                .fill(QuietGlassColors.cardBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 28, style: .continuous)
                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
        .shadow(
            color: Color.black.opacity(colorScheme == .dark ? 0.45 : 0.045),
            radius: 20,
            x: 0,
            y: 8
        )
    }
}

/// Native SwiftUI vector illustration: blue viewfinder brackets, tilted exam sheet line art,
/// hand-drawn blue circle around Q2, and top-right white scan badge.
private struct ExamSheetVectorIllustration: View {
    let colorScheme: ColorScheme

    var body: some View {
        ZStack {
            // Soft ambient halo
            Circle()
                .fill(
                    RadialGradient(
                        colors: [
                            QuietGlassColors.accentBlue.opacity(colorScheme == .dark ? 0.22 : 0.12),
                            Color.clear
                        ],
                        center: .center,
                        startRadius: 8,
                        endRadius: 96
                    )
                )
                .frame(width: 210, height: 210)

            Canvas { context, size in
                let accent = colorScheme == .dark
                    ? Color(red: 0.231, green: 0.510, blue: 0.965) // #3B82F6
                    : Color(red: 0.0, green: 0.400, blue: 0.800)   // #0066CC
                let sheetFill = colorScheme == .dark
                    ? Color(red: 0.125, green: 0.141, blue: 0.176)
                    : Color.white
                let lineStroke = colorScheme == .dark
                    ? Color.white.opacity(0.24)
                    : Color(red: 0.078, green: 0.090, blue: 0.122).opacity(0.16)
                let sheetBorder = colorScheme == .dark
                    ? Color.white.opacity(0.16)
                    : Color.black.opacity(0.08)

                let cx = size.width * 0.5
                let cy = size.height * 0.52

                // Viewfinder corner brackets
                let frameW: CGFloat = 178
                let frameH: CGFloat = 162
                let left = cx - frameW / 2
                let right = cx + frameW / 2
                let top = cy - frameH / 2
                let bottom = cy + frameH / 2
                let arm: CGFloat = 24
                let r: CGFloat = 10

                var brackets = Path()
                // Top-left
                brackets.move(to: CGPoint(x: left, y: top + arm))
                brackets.addLine(to: CGPoint(x: left, y: top + r))
                brackets.addQuadCurve(to: CGPoint(x: left + r, y: top), control: CGPoint(x: left, y: top))
                brackets.addLine(to: CGPoint(x: left + arm, y: top))
                // Top-right
                brackets.move(to: CGPoint(x: right - arm, y: top))
                brackets.addLine(to: CGPoint(x: right - r, y: top))
                brackets.addQuadCurve(to: CGPoint(x: right, y: top + r), control: CGPoint(x: right, y: top))
                brackets.addLine(to: CGPoint(x: right, y: top + arm))
                // Bottom-left
                brackets.move(to: CGPoint(x: left, y: bottom - arm))
                brackets.addLine(to: CGPoint(x: left, y: bottom - r))
                brackets.addQuadCurve(to: CGPoint(x: left + r, y: bottom), control: CGPoint(x: left, y: bottom))
                brackets.addLine(to: CGPoint(x: left + arm, y: bottom))
                // Bottom-right
                brackets.move(to: CGPoint(x: right - arm, y: bottom))
                brackets.addLine(to: CGPoint(x: right - r, y: bottom))
                brackets.addQuadCurve(to: CGPoint(x: right, y: bottom - r), control: CGPoint(x: right, y: bottom))
                brackets.addLine(to: CGPoint(x: right, y: bottom - arm))

                context.stroke(
                    brackets,
                    with: .color(accent),
                    style: StrokeStyle(lineWidth: 3.0, lineCap: .round, lineJoin: .round)
                )

                // Tilted exam sheet inside viewfinder
                context.drawLayer { layer in
                    layer.translateBy(x: cx, y: cy)
                    layer.rotate(by: .degrees(-5))

                    let sheetRect = CGRect(x: -54, y: -68, width: 108, height: 136)
                    let sheetPath = Path(roundedRect: sheetRect, cornerRadius: 12, style: .continuous)

                    layer.addFilter(.shadow(color: .black.opacity(colorScheme == .dark ? 0.45 : 0.10), radius: 10, x: 0, y: 5))
                    layer.fill(sheetPath, with: .color(sheetFill))
                    layer.stroke(sheetPath, with: .color(sheetBorder), lineWidth: 1.0)

                    // Header line
                    var header = Path()
                    header.addRoundedRect(in: CGRect(x: -36, y: -50, width: 52, height: 6), cornerSize: CGSize(width: 3, height: 3))
                    layer.fill(header, with: .color(accent.opacity(0.28)))

                    // Q1 lines
                    let rowSpecs: [(CGFloat, CGFloat, CGFloat)] = [
                        (-31, -36, 70),
                        (-20, -24, 54),
                        // Q2 area (highlighted with blue hand-drawn circle)
                        (1, -36, 68),
                        (12, -24, 56),
                        (23, -24, 42),
                        // Q3 lines
                        (44, -36, 64),
                        (55, -24, 48),
                    ]
                    for (y, x, w) in rowSpecs {
                        var row = Path()
                        row.addRoundedRect(in: CGRect(x: x, y: y, width: w, height: 4.5), cornerSize: CGSize(width: 2.25, height: 2.25))
                        layer.fill(row, with: .color(lineStroke))
                    }

                    // Hand-drawn blue circle around Q2
                    var circlePath = Path()
                    let ovalRect = CGRect(x: -44, y: -9, width: 88, height: 42)
                    circlePath.move(to: CGPoint(x: ovalRect.minX + 6, y: ovalRect.midY - 6))
                    circlePath.addCurve(
                        to: CGPoint(x: ovalRect.maxX - 4, y: ovalRect.midY - 4),
                        control1: CGPoint(x: ovalRect.minX - 6, y: ovalRect.minY - 10),
                        control2: CGPoint(x: ovalRect.maxX + 4, y: ovalRect.minY - 8)
                    )
                    circlePath.addCurve(
                        to: CGPoint(x: ovalRect.minX + 2, y: ovalRect.midY + 2),
                        control1: CGPoint(x: ovalRect.maxX + 6, y: ovalRect.maxY + 8),
                        control2: CGPoint(x: ovalRect.minX - 4, y: ovalRect.maxY + 10)
                    )
                    circlePath.addCurve(
                        to: CGPoint(x: ovalRect.minX + 12, y: ovalRect.minY + 4),
                        control1: CGPoint(x: ovalRect.minX + 4, y: ovalRect.midY - 8),
                        control2: CGPoint(x: ovalRect.minX + 8, y: ovalRect.minY + 2)
                    )
                    layer.fill(
                        Path(ellipseIn: ovalRect),
                        with: .color(accent.opacity(colorScheme == .dark ? 0.16 : 0.08))
                    )
                    layer.stroke(
                        circlePath,
                        with: .color(accent),
                        style: StrokeStyle(lineWidth: 2.2, lineCap: .round, lineJoin: .round)
                    )
                }
            }
            .frame(width: 220, height: 190)

            // Top-right white scan badge
            ZStack {
                Circle()
                    .fill(colorScheme == .dark ? Color(red: 0.14, green: 0.16, blue: 0.21) : Color.white)
                    .frame(width: 40, height: 40)
                    .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.45 : 0.12), radius: 8, x: 0, y: 3)
                    .overlay(
                        Circle()
                            .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
                    )
                Image(systemName: "doc.viewfinder")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(QuietGlassColors.accentBlue)
            }
            .offset(x: 78, y: -68)
        }
    }
}
