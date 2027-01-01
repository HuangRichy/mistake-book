import SwiftUI

/// Quiet Glass focal empty state for the Capture tab aligned 1:1 with `CaptureEmptyState.tsx` and `IMG_2667.heic`.
struct CaptureEmptyStateView: View {
    let missingApiKey: Bool
    let draftCount: Int
    let isImporting: Bool
    let importProgressText: String?
    let onTapConfigureApiKey: () -> Void
    let onTapCamera: () -> Void
    let onTapPickPhotos: () -> Void
    let onTapResumeDrafts: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(AppLocalization.self) private var l10n

    var body: some View {
        ScrollView {
            VStack(spacing: QuietGlassTokens.Spacing.capturePageGap) {
                if missingApiKey {
                    Button(action: onTapConfigureApiKey) {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.captureAmberIcon)
                            Text(l10n.t("capture.missing_key_title"))
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(QuietGlassTokens.Colors.captureAmberText)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Text(l10n.t("capture.go_settings"))
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.captureAmberAction)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.captureAmberAction)
                        }
                        .padding(.horizontal, QuietGlassTokens.Spacing.captureAmberPadH)
                        .padding(.vertical, QuietGlassTokens.Spacing.captureAmberPadV)
                        .frame(maxWidth: .infinity, minHeight: QuietGlassTokens.Spacing.captureAmberMinHeight, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.banner, style: .continuous)
                                .fill(
                                    LinearGradient(
                                        colors: [
                                            QuietGlassTokens.Colors.captureAmberStart,
                                            QuietGlassTokens.Colors.captureAmberEnd
                                        ],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    )
                                )
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.banner, style: .continuous)
                                .strokeBorder(
                                    QuietGlassTokens.Colors.captureAmberBorder,
                                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(l10n.t("capture.missing_key_a11y"))
                }

                heroCard

                if draftCount > 0 {
                    Button(action: onTapResumeDrafts) {
                        HStack(spacing: 10) {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(QuietGlassTokens.Colors.accent)
                            Text(l10n.format("capture.resume_draft_bar", draftCount))
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.textTertiary.opacity(0.7))
                        }
                        .padding(.horizontal, QuietGlassTokens.Spacing.captureDraftPadH)
                        .padding(.vertical, QuietGlassTokens.Spacing.captureDraftPadV)
                        .frame(maxWidth: .infinity, minHeight: QuietGlassTokens.Spacing.captureDraftMinHeight)
                        .background(
                            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.draftRow, style: .continuous)
                                .fill(QuietGlassTokens.Colors.surface)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.draftRow, style: .continuous)
                                .strokeBorder(
                                    QuietGlassTokens.Colors.cardBorder,
                                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                                )
                        )
                        .shadow(
                            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
                            radius: QuietGlassTokens.Shadow.cardRadius,
                            x: 0,
                            y: QuietGlassTokens.Shadow.cardY
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, QuietGlassTokens.Spacing.pageHorizontal)
            .padding(.top, QuietGlassTokens.Spacing.capturePageTop)
            .padding(.bottom, QuietGlassTokens.Spacing.capturePageBottom)
        }
        .background(QuietGlassTokens.Colors.pageBackground.ignoresSafeArea())
        .topScrollEdgeOverlay(style: .rootTab)
    }

    private var heroCard: some View {
        VStack(spacing: 0) {
            ExamSheetVectorIllustration(colorScheme: colorScheme)
                .frame(maxWidth: QuietGlassTokens.Spacing.captureHeroArtMaxWidth)
                .aspectRatio(220.0 / 216.0, contentMode: .fit)
                .padding(.bottom, QuietGlassTokens.Spacing.captureHeroArtBottom)

            VStack(spacing: 8) {
                Text(l10n.t("capture.hero_title"))
                    .font(.system(size: QuietGlassTokens.Typography.heroTitle, weight: .bold))
                    .tracking(QuietGlassTokens.Typography.heroTitleTracking)
                    .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                Text(l10n.t("capture.hero_subtitle"))
                    .font(.system(size: QuietGlassTokens.Typography.heroDesc, weight: .regular))
                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(2)
                    .frame(maxWidth: 260)
            }

            VStack(spacing: 12) {
                Button(action: onTapCamera) {
                    HStack(spacing: 8) {
                        Image(systemName: "camera.fill")
                            .font(.system(size: 17, weight: .semibold))
                        Text(l10n.t("capture.take_photo"))
                            .font(.system(size: QuietGlassTokens.Typography.primaryButton, weight: .semibold))
                    }
                }
                .buttonStyle(QuietGlassActionButtonStyle(.primary, height: QuietGlassTokens.Spacing.primaryButtonHeight))
                .disabled(isImporting)

                Button(action: onTapPickPhotos) {
                    HStack(spacing: 8) {
                        if isImporting {
                            ProgressView()
                                .controlSize(.small)
                            Text(importProgressText ?? l10n.t("capture.importing"))
                                .font(.system(size: QuietGlassTokens.Typography.secondaryButton, weight: .semibold))
                        } else {
                            Image(systemName: "photo.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.accent)
                            Text(l10n.t("capture.pick_photos"))
                                .font(.system(size: QuietGlassTokens.Typography.secondaryButton, weight: .semibold))
                                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                        }
                    }
                }
                .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: QuietGlassTokens.Spacing.primaryButtonHeight))
                .disabled(isImporting)
            }
            .padding(.top, 24)
        }
        .padding(.top, QuietGlassTokens.Spacing.captureHeroPadTop)
        .padding(.horizontal, QuietGlassTokens.Spacing.captureHeroPadH)
        .padding(.bottom, QuietGlassTokens.Spacing.captureHeroPadBottom)
        .frame(maxWidth: .infinity)
        .background(
            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.captureCard, style: .continuous)
                .fill(QuietGlassTokens.Colors.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.captureCard, style: .continuous)
                .strokeBorder(
                    QuietGlassTokens.Colors.cardBorder,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
        )
        .shadow(
            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
            radius: QuietGlassTokens.Shadow.cardRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.cardY
        )
    }
}

/// 1:1 native SwiftUI `Canvas` port of `CaptureEmptyState.tsx`'s `ExamScanIllustration` (`220x216`).
/// Uses exact `--capture-art-*` tokens from `src/index.css` for Light and Dark OLED modes.
private struct ExamSheetVectorIllustration: View {
    let colorScheme: ColorScheme

    var body: some View {
        let isDark = colorScheme == .dark
        let frameColor = isDark
            ? Color(red: 0.322, green: 0.651, blue: 1.000) // #52A6FF
            : Color(red: 0.145, green: 0.459, blue: 0.988) // #2575FC
        let dashColor = isDark
            ? Color(red: 0.922, green: 0.922, blue: 0.961).opacity(0.22)
            : Color(red: 0.827, green: 0.855, blue: 0.902) // #D3DAE6
        let paperBack = isDark
            ? Color(red: 0.149, green: 0.149, blue: 0.161) // #262629
            : Color(red: 0.933, green: 0.949, blue: 0.969) // #EEF2F7
        let paperStart = isDark
            ? Color(red: 0.196, green: 0.196, blue: 0.212) // #323236
            : Color.white // #FFFFFF
        let paperEnd = isDark
            ? Color(red: 0.153, green: 0.153, blue: 0.169) // #27272B
            : Color(red: 0.957, green: 0.969, blue: 0.988) // #F4F7FC
        let paperStroke = isDark
            ? Color.white.opacity(0.14)
            : Color(red: 0.839, green: 0.867, blue: 0.910) // #D6DDE8
        let paperFold = isDark
            ? Color(red: 0.239, green: 0.239, blue: 0.259) // #3D3D42
            : Color(red: 0.890, green: 0.910, blue: 0.945) // #E3E8F1
        let ink = isDark
            ? Color(red: 0.922, green: 0.922, blue: 0.961).opacity(0.56)
            : Color(red: 0.518, green: 0.569, blue: 0.639) // #8491A3
        let inkMuted = isDark
            ? Color(red: 0.922, green: 0.922, blue: 0.961).opacity(0.28)
            : Color(red: 0.714, green: 0.753, blue: 0.808) // #B6C0CE
        let axis = isDark
            ? Color(red: 0.922, green: 0.922, blue: 0.961).opacity(0.44)
            : Color(red: 0.604, green: 0.651, blue: 0.722) // #9AA6B8
        let curve = isDark
            ? Color(red: 0.922, green: 0.922, blue: 0.961).opacity(0.52)
            : Color(red: 0.486, green: 0.549, blue: 0.643) // #7C8CA4
        let circleBlue = isDark
            ? Color(red: 0.322, green: 0.651, blue: 1.000) // #52A6FF
            : Color(red: 0.122, green: 0.435, blue: 0.922) // #1F6FEB
        let circleFill = isDark
            ? Color(red: 0.322, green: 0.651, blue: 1.000).opacity(0.16)
            : Color(red: 0.122, green: 0.435, blue: 0.922).opacity(0.08)
        let badgeBg = isDark
            ? Color(red: 0.173, green: 0.173, blue: 0.188) // #2C2C30
            : Color.white
        let badgeBorder = isDark
            ? Color(red: 0.322, green: 0.651, blue: 1.000).opacity(0.30)
            : Color(red: 0.145, green: 0.459, blue: 0.988).opacity(0.14)
        let lensFill = isDark
            ? Color(red: 0.322, green: 0.651, blue: 1.000).opacity(0.24)
            : Color(red: 0.863, green: 0.922, blue: 1.000) // #DCEBFF

        Canvas { context, size in
            let scale = min(size.width / 220.0, size.height / 216.0)
            context.scaleBy(x: scale, y: scale)

            // 1. Dashed viewfinder boundary
            let dashRect = CGRect(x: 38, y: 30, width: 144, height: 158)
            context.stroke(
                Path(roundedRect: dashRect, cornerRadius: 18),
                with: .color(dashColor),
                style: StrokeStyle(lineWidth: 1.75, dash: [4.5, 5.5])
            )

            // 2. Back stacked exam sheets
            context.drawLayer { layer in
                layer.translateBy(x: 108, y: 109)
                layer.rotate(by: .degrees(4.5))
                let back1 = Path(roundedRect: CGRect(x: 52 - 108, y: 36 - 109, width: 112, height: 146), cornerRadius: 10)
                layer.fill(back1, with: .color(paperBack))
                layer.stroke(back1, with: .color(paperStroke), lineWidth: 1.0)
            }
            context.drawLayer { layer in
                layer.translateBy(x: 107, y: 108)
                layer.rotate(by: .degrees(-3.5))
                let back2 = Path(roundedRect: CGRect(x: 51 - 107, y: 35 - 108, width: 112, height: 146), cornerRadius: 10)
                layer.fill(back2, with: .color(paperBack))
                layer.stroke(back2, with: .color(paperStroke), lineWidth: 1.0)
            }

            // 3. Foreground tilted exam sheet (-7.2 deg) with folded bottom-right corner
            context.drawLayer { layer in
                layer.translateBy(x: 108, y: 108)
                layer.rotate(by: .degrees(-7.2))
                layer.translateBy(x: -108, y: -108)

                var sheet = Path()
                sheet.move(to: CGPoint(x: 62, y: 34))
                sheet.addLine(to: CGPoint(x: 150, y: 34))
                sheet.addArc(center: CGPoint(x: 150, y: 42), radius: 8, startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
                sheet.addLine(to: CGPoint(x: 158, y: 164))
                sheet.addLine(to: CGPoint(x: 140, y: 182))
                sheet.addLine(to: CGPoint(x: 62, y: 182))
                sheet.addArc(center: CGPoint(x: 62, y: 174), radius: 8, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
                sheet.addLine(to: CGPoint(x: 54, y: 42))
                sheet.addArc(center: CGPoint(x: 62, y: 42), radius: 8, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
                sheet.closeSubpath()

                layer.fill(
                    sheet,
                    with: .linearGradient(
                        Gradient(colors: [paperStart, paperEnd]),
                        startPoint: CGPoint(x: 60, y: 30),
                        endPoint: CGPoint(x: 156, y: 188)
                    )
                )
                layer.stroke(sheet, with: .color(paperStroke), lineWidth: 1.15)

                // Folded bottom-right corner flap
                var fold = Path()
                fold.move(to: CGPoint(x: 158, y: 164))
                fold.addLine(to: CGPoint(x: 145, y: 164))
                fold.addArc(center: CGPoint(x: 145, y: 169), radius: 5, startAngle: .degrees(-90), endAngle: .degrees(180), clockwise: true)
                fold.addLine(to: CGPoint(x: 140, y: 182))
                fold.closeSubpath()
                layer.fill(fold, with: .color(paperFold))
                layer.stroke(fold, with: .color(paperStroke), style: StrokeStyle(lineWidth: 1.0, lineJoin: .round))

                // Header pill bar
                layer.fill(
                    Path(roundedRect: CGRect(x: 86, y: 45, width: 42, height: 5), cornerRadius: 2.5),
                    with: .color(inkMuted)
                )

                // Question 1
                layer.draw(
                    Text("1.")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(ink),
                    at: CGPoint(x: 65, y: 65),
                    anchor: .bottomLeading
                )
                layer.fill(Path(roundedRect: CGRect(x: 78, y: 59, width: 32, height: 2.6), cornerRadius: 1.3), with: .color(inkMuted))
                layer.stroke(Path(ellipseIn: CGRect(x: 65.4, y: 72.4, width: 4.2, height: 4.2)), with: .color(inkMuted), lineWidth: 1.1)
                layer.draw(
                    Text("x = √x + 2")
                        .font(.custom("Georgia", size: 7.8))
                        .foregroundColor(ink),
                    at: CGPoint(x: 72, y: 77.2),
                    anchor: .bottomLeading
                )
                layer.stroke(Path(ellipseIn: CGRect(x: 65.4, y: 82.4, width: 4.2, height: 4.2)), with: .color(inkMuted), lineWidth: 1.1)
                layer.fill(Path(roundedRect: CGRect(x: 72, y: 83.3, width: 18, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))

                // Mini coordinate curve Q1
                var axes1 = Path()
                axes1.move(to: CGPoint(x: 123, y: 89))
                axes1.addLine(to: CGPoint(x: 123, y: 59))
                axes1.move(to: CGPoint(x: 120, y: 84))
                axes1.addLine(to: CGPoint(x: 149, y: 84))
                layer.stroke(axes1, with: .color(axis), style: StrokeStyle(lineWidth: 1.1, lineCap: .round))

                var bell = Path()
                bell.move(to: CGPoint(x: 123, y: 84))
                bell.addCurve(to: CGPoint(x: 138, y: 67), control1: CGPoint(x: 127, y: 73), control2: CGPoint(x: 132, y: 65))
                bell.addCurve(to: CGPoint(x: 147.5, y: 81), control1: CGPoint(x: 142.2, y: 68.4), control2: CGPoint(x: 144, y: 76.5))
                layer.stroke(bell, with: .color(curve), style: StrokeStyle(lineWidth: 1.3, lineCap: .round))

                // Divider line
                var divider = Path()
                divider.move(to: CGPoint(x: 65, y: 95))
                divider.addLine(to: CGPoint(x: 147, y: 95))
                layer.stroke(divider, with: .color(paperStroke), lineWidth: 0.9)

                // Question 2 (circled mistake)
                layer.draw(
                    Text("2.")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(ink),
                    at: CGPoint(x: 67, y: 112),
                    anchor: .bottomLeading
                )
                layer.fill(Path(roundedRect: CGRect(x: 80, y: 104, width: 54, height: 2.8), cornerRadius: 1.4), with: .color(inkMuted))
                layer.fill(Path(roundedRect: CGRect(x: 80, y: 110.5, width: 42, height: 2.5), cornerRadius: 1.25), with: .color(inkMuted))

                // Checked blue mark
                let checkCircle = Path(ellipseIn: CGRect(x: 67.5, y: 117, width: 8, height: 8))
                layer.fill(checkCircle, with: .color(circleFill))
                layer.stroke(checkCircle, with: .color(circleBlue), lineWidth: 1.3)
                var checkMark = Path()
                checkMark.move(to: CGPoint(x: 69.6, y: 121.1))
                checkMark.addLine(to: CGPoint(x: 70.9, y: 122.4))
                checkMark.addLine(to: CGPoint(x: 73.4, y: 119.7))
                layer.stroke(checkMark, with: .color(circleBlue), style: StrokeStyle(lineWidth: 1.4, lineCap: .round, lineJoin: .round))

                // Option stubs
                layer.fill(Path(roundedRect: CGRect(x: 81, y: 119.7, width: 10, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))
                layer.stroke(Path(ellipseIn: CGRect(x: 98.8, y: 118.8, width: 4.4, height: 4.4)), with: .color(inkMuted), lineWidth: 1.1)
                layer.fill(Path(roundedRect: CGRect(x: 108, y: 119.7, width: 11, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))
                layer.stroke(Path(roundedRect: CGRect(x: 126, y: 118.8, width: 4.4, height: 4.4), cornerRadius: 0.9), with: .color(inkMuted), lineWidth: 1.1)

                // Organic hand-drawn blue oval circling Q2
                var oval = Path()
                oval.move(to: CGPoint(x: 55, y: 114))
                oval.addCurve(to: CGPoint(x: 109.5, y: 93), control1: CGPoint(x: 55, y: 101.5), control2: CGPoint(x: 78.5, y: 92.5))
                oval.addCurve(to: CGPoint(x: 158, y: 111.2), control1: CGPoint(x: 140.5, y: 93.5), control2: CGPoint(x: 158, y: 101))
                oval.addCurve(to: CGPoint(x: 105, y: 131), control1: CGPoint(x: 158, y: 121.8), control2: CGPoint(x: 137, y: 130.8))
                oval.addCurve(to: CGPoint(x: 55, y: 114), control1: CGPoint(x: 74.5, y: 131.2), control2: CGPoint(x: 55, y: 124.2))
                oval.closeSubpath()
                layer.fill(oval, with: .color(circleFill))
                layer.stroke(oval, with: .color(circleBlue), style: StrokeStyle(lineWidth: 2.35, lineCap: .round))

                var highlightArc = Path()
                highlightArc.move(to: CGPoint(x: 65, y: 103))
                highlightArc.addCurve(to: CGPoint(x: 121, y: 95.6), control1: CGPoint(x: 76.5, y: 96.5), control2: CGPoint(x: 100.5, y: 93.5))
                layer.stroke(highlightArc, with: .color(circleBlue.opacity(0.55)), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))

                // Question 3
                layer.draw(
                    Text("3.")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(ink),
                    at: CGPoint(x: 65, y: 141),
                    anchor: .bottomLeading
                )
                layer.draw(
                    Text("A")
                        .font(.system(size: 6.5))
                        .foregroundColor(ink),
                    at: CGPoint(x: 72, y: 151),
                    anchor: .bottomLeading
                )
                layer.stroke(Path(ellipseIn: CGRect(x: 71.9, y: 152.9, width: 4.2, height: 4.2)), with: .color(inkMuted), lineWidth: 1.1)
                layer.draw(
                    Text("B")
                        .font(.system(size: 6.5))
                        .foregroundColor(ink),
                    at: CGPoint(x: 92, y: 151),
                    anchor: .bottomLeading
                )
                layer.stroke(Path(roundedRect: CGRect(x: 91.5, y: 152.9, width: 4.2, height: 4.2), cornerRadius: 0.8), with: .color(inkMuted), lineWidth: 1.1)
                layer.fill(Path(roundedRect: CGRect(x: 78, y: 140, width: 22, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))
                layer.fill(Path(roundedRect: CGRect(x: 78, y: 160, width: 30, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))

                // Mini geometry plot Q3
                var axes3 = Path()
                axes3.move(to: CGPoint(x: 123, y: 160))
                axes3.addLine(to: CGPoint(x: 123, y: 136))
                axes3.move(to: CGPoint(x: 120, y: 156))
                axes3.addLine(to: CGPoint(x: 147, y: 156))
                layer.stroke(axes3, with: .color(axis), style: StrokeStyle(lineWidth: 1.1, lineCap: .round))

                var plot3 = Path()
                plot3.move(to: CGPoint(x: 123, y: 155))
                plot3.addLine(to: CGPoint(x: 135, y: 143))
                plot3.addLine(to: CGPoint(x: 145, y: 147))
                layer.stroke(plot3, with: .color(curve), style: StrokeStyle(lineWidth: 1.3, lineCap: .round, lineJoin: .round))

                // Question 4
                layer.draw(
                    Text("4.")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(ink),
                    at: CGPoint(x: 65, y: 174),
                    anchor: .bottomLeading
                )
                layer.fill(Path(roundedRect: CGRect(x: 78, y: 169, width: 34, height: 2.4), cornerRadius: 1.2), with: .color(inkMuted))
            }

            // 4. Three thick bright-blue viewfinder corner brackets (top-left, bottom-left, bottom-right)
            context.drawLayer { layer in
                layer.addFilter(.shadow(color: frameColor.opacity(isDark ? 0.38 : 0.34), radius: 3.5, x: 0, y: 0))

                var brackets = Path()
                // Top-left: M36 60 V42 a16 16 0 0 1 16 -16 h16
                brackets.move(to: CGPoint(x: 36, y: 60))
                brackets.addLine(to: CGPoint(x: 36, y: 42))
                brackets.addArc(center: CGPoint(x: 52, y: 42), radius: 16, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
                brackets.addLine(to: CGPoint(x: 68, y: 26))

                // Bottom-left: M36 160 v16 a16 16 0 0 0 16 16 h16
                brackets.move(to: CGPoint(x: 36, y: 160))
                brackets.addLine(to: CGPoint(x: 36, y: 176))
                brackets.addArc(center: CGPoint(x: 52, y: 176), radius: 16, startAngle: .degrees(180), endAngle: .degrees(90), clockwise: true)
                brackets.addLine(to: CGPoint(x: 68, y: 192))

                // Bottom-right: M184 160 v16 a16 16 0 0 1 -16 16 h-16
                brackets.move(to: CGPoint(x: 184, y: 160))
                brackets.addLine(to: CGPoint(x: 184, y: 176))
                brackets.addArc(center: CGPoint(x: 168, y: 176), radius: 16, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
                brackets.addLine(to: CGPoint(x: 152, y: 192))

                layer.stroke(
                    brackets,
                    with: .color(frameColor),
                    style: StrokeStyle(lineWidth: 4.2, lineCap: .round, lineJoin: .round)
                )
            }

            // 5. Top-right floating scanner badge (54x54 rounded square at 142, 16)
            context.drawLayer { layer in
                layer.translateBy(x: 142, y: 16)
                layer.addFilter(.shadow(color: Color(red: 0.059, green: 0.090, blue: 0.165).opacity(isDark ? 0.45 : 0.14), radius: 10, x: 0, y: 8))

                let badgeRect = Path(roundedRect: CGRect(x: 0, y: 0, width: 54, height: 54), cornerRadius: 16)
                layer.fill(badgeRect, with: .color(badgeBg))
                layer.stroke(badgeRect, with: .color(badgeBorder), lineWidth: 1.0)

                var innerFrame = Path()
                // Top-left
                innerFrame.move(to: CGPoint(x: 14, y: 21))
                innerFrame.addLine(to: CGPoint(x: 14, y: 17))
                innerFrame.addArc(center: CGPoint(x: 17, y: 17), radius: 3, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
                innerFrame.addLine(to: CGPoint(x: 21, y: 14))
                // Top-right
                innerFrame.move(to: CGPoint(x: 33, y: 14))
                innerFrame.addLine(to: CGPoint(x: 37, y: 14))
                innerFrame.addArc(center: CGPoint(x: 37, y: 17), radius: 3, startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
                innerFrame.addLine(to: CGPoint(x: 40, y: 21))
                // Bottom-left
                innerFrame.move(to: CGPoint(x: 14, y: 33))
                innerFrame.addLine(to: CGPoint(x: 14, y: 37))
                innerFrame.addArc(center: CGPoint(x: 17, y: 37), radius: 3, startAngle: .degrees(180), endAngle: .degrees(90), clockwise: true)
                innerFrame.addLine(to: CGPoint(x: 21, y: 40))
                // Bottom-right
                innerFrame.move(to: CGPoint(x: 33, y: 40))
                innerFrame.addLine(to: CGPoint(x: 37, y: 40))
                innerFrame.addArc(center: CGPoint(x: 37, y: 37), radius: 3, startAngle: .degrees(90), endAngle: .degrees(0), clockwise: true)
                innerFrame.addLine(to: CGPoint(x: 40, y: 33))

                layer.stroke(
                    innerFrame,
                    with: .color(frameColor),
                    style: StrokeStyle(lineWidth: 2.8, lineCap: .round, lineJoin: .round)
                )

                let lens = Path(ellipseIn: CGRect(x: 27 - 7.2, y: 27 - 7.2, width: 14.4, height: 14.4))
                layer.fill(lens, with: .color(lensFill))
                layer.stroke(lens, with: .color(frameColor), lineWidth: 2.5)
            }
        }
    }
}
