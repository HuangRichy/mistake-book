import SwiftUI
import UIKit

/// Backwards-compatible semantic color alias delegating 100% to `QuietGlassTokens.Colors`
/// so all existing views inherit exact CSS-extracted Light (`#F2F2F7` / `#FFFFFF` / `#0066CC`)
/// and Dark OLED (`#000000` / `#1C1C1E` / `#4AA3FF`) values.
public enum QuietGlassColors {
    public static let pageBackground = QuietGlassTokens.Colors.pageBackground
    public static let cardBackground = QuietGlassTokens.Colors.surface
    public static let inkPrimary = QuietGlassTokens.Colors.textPrimary
    public static let inkSecondary = QuietGlassTokens.Colors.textSecondary
    public static let inkTertiary = QuietGlassTokens.Colors.textTertiary
    public static let accentBlue = QuietGlassTokens.Colors.accentFill
    public static let accentText = QuietGlassTokens.Colors.accent
    public static let accentBlueSoft = QuietGlassTokens.Colors.accentSoft
    public static let secondaryButtonFill = QuietGlassTokens.Colors.surfaceSecondary
    public static let noteSurface = QuietGlassTokens.Colors.surfaceSecondary
    public static let amberBannerBg = QuietGlassTokens.Colors.captureAmberStart
    public static let amberBannerText = QuietGlassTokens.Colors.captureAmberText
    public static let hairline = QuietGlassTokens.Colors.separator

    // Inverted ink-black pill tokens used for active subject filters
    public static let activePillBackground = QuietGlassTokens.Colors.chipActiveBackground
    public static let activePillForeground = QuietGlassTokens.Colors.chipActiveForeground

    public static let danger = QuietGlassTokens.Colors.red
    public static let dangerSoft = QuietGlassTokens.Colors.redSoft
    public static let success = QuietGlassTokens.Colors.green

    // WCAG-AA high-contrast disabled action button tokens (never faded blue + pale white)
    public static let disabledButtonFill = QuietGlassTokens.Colors.disabledFill
    public static let disabledButtonForeground = QuietGlassTokens.Colors.disabledForeground
    public static let disabledButtonBorder = QuietGlassTokens.Colors.disabledBorder
    public static let segmentThumbFill = QuietGlassTokens.Colors.segmentedThumbBackground
}

// MARK: - Canonical Quiet Glass Layout Primitives (Zero Form/List)

/// Section header aligned with `.lg-group-header` (`overview`) and `.settings-detail` (`subpage`).
public struct QuietGlassSectionHeader: View {
    public enum Style {
        case overview
        case subpage
    }

    public let title: String
    public let trailing: String?
    public let style: Style

    public init(title: String, trailing: String? = nil, style: Style = .overview) {
        self.title = title
        self.trailing = trailing
        self.style = style
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(
                    .system(
                        size: style == .overview
                            ? QuietGlassTokens.Typography.sectionHeader
                            : QuietGlassTokens.Typography.subpageSectionHeader,
                        weight: style == .overview ? .medium : .semibold
                    )
                )
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)

            Spacer(minLength: 8)

            if let trailing, !trailing.isEmpty {
                Text(trailing)
                    .font(.system(size: QuietGlassTokens.Typography.meta, weight: .regular))
                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
            }
        }
        .padding(
            .horizontal,
            style == .overview
                ? QuietGlassTokens.Spacing.sectionHeaderHorizontal
                : QuietGlassTokens.Spacing.subpageSectionHeaderHorizontal
        )
        .padding(
            .bottom,
            style == .overview
                ? QuietGlassTokens.Spacing.sectionHeaderBottom
                : QuietGlassTokens.Spacing.subpageSectionHeaderBottom
        )
    }
}

/// Section footer aligned with `.lg-group-footer` (`overview`) and `.settings-detail` (`subpage`).
public struct QuietGlassSectionFooter: View {
    public let text: String
    public let style: QuietGlassSectionHeader.Style

    public init(text: String, style: QuietGlassSectionHeader.Style = .subpage) {
        self.text = text
        self.style = style
    }

    public var body: some View {
        Text(text)
            .font(
                .system(
                    size: style == .overview
                        ? QuietGlassTokens.Typography.meta
                        : QuietGlassTokens.Typography.subpageFooter,
                    weight: .regular
                )
            )
            .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
            .padding(
                .horizontal,
                style == .overview
                    ? QuietGlassTokens.Spacing.sectionFooterHorizontal
                    : QuietGlassTokens.Spacing.subpageSectionFooterHorizontal
            )
            .padding(
                .top,
                style == .overview
                    ? QuietGlassTokens.Spacing.sectionFooterTop
                    : QuietGlassTokens.Spacing.subpageSectionFooterTop
            )
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Pure white / OLED dark grouped card (`.lg-inset-group`, `22pt` radius, `0.5pt` border, soft light shadow).
public struct QuietGlassCard<Content: View>: View {
    public let cornerRadius: CGFloat
    @ViewBuilder public let content: Content

    @Environment(\.colorScheme) private var colorScheme

    public init(
        cornerRadius: CGFloat = QuietGlassTokens.Radius.card,
        @ViewBuilder content: () -> Content
    ) {
        self.cornerRadius = cornerRadius
        self.content = content()
    }

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)

        VStack(spacing: 0) {
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(shape.fill(QuietGlassTokens.Colors.surface))
        .overlay(
            shape.strokeBorder(
                QuietGlassTokens.Colors.cardBorder,
                lineWidth: QuietGlassTokens.Spacing.dividerWidth
            )
        )
        .clipShape(shape)
        .shadow(
            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
            radius: QuietGlassTokens.Shadow.cardRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.cardY
        )
    }
}

/// Hairline `0.5pt` internal row divider aligned to the title leading edge (`60pt` with icon, `18pt` plain).
public struct QuietGlassDivider: View {
    public let leadingInset: CGFloat

    public init(leadingInset: CGFloat = QuietGlassTokens.Spacing.dividerInsetWithIcon) {
        self.leadingInset = leadingInset
    }

    public var body: some View {
        Rectangle()
            .fill(QuietGlassTokens.Colors.separator)
            .frame(height: QuietGlassTokens.Spacing.dividerWidth)
            .padding(.leading, leadingInset)
    }
}

/// Low-saturation tinted `30×30` rounded icon tile matching `.lg-row-icon`.
public struct QuietGlassIconTile: View {
    public let systemName: String
    public let tint: Color
    @Environment(\.colorScheme) private var colorScheme

    public init(systemName: String, tint: Color) {
        self.systemName = systemName
        self.tint = tint
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.rowIcon, style: .continuous)
                .fill(
                    tint.opacity(
                        colorScheme == .dark
                            ? QuietGlassTokens.Colors.iconTileAlphaDark
                            : QuietGlassTokens.Colors.iconTileAlphaLight
                    )
                )
                .frame(
                    width: QuietGlassTokens.Spacing.rowIconSize,
                    height: QuietGlassTokens.Spacing.rowIconSize
                )
            Image(systemName: systemName)
                .font(.system(size: 15.5, weight: .medium))
                .symbolVariant(.none)
                .foregroundStyle(tint)
        }
    }
}

/// Canonical single-line left/right row matching `.lg-list-row` / `.lg-settings-index-row`.
/// Automatically omits the trailing divider on the last row when `showDivider` is `false`.
public struct QuietGlassRow: View {
    public enum Density {
        case index
        case subpage

        var minHeight: CGFloat {
            switch self {
            case .index: return QuietGlassTokens.Spacing.indexRowMinHeight
            case .subpage: return QuietGlassTokens.Spacing.rowMinHeight
            }
        }

        var gap: CGFloat {
            switch self {
            case .index: return QuietGlassTokens.Spacing.indexRowGap
            case .subpage: return QuietGlassTokens.Spacing.rowGap
            }
        }
    }

    public let icon: String?
    public let iconTint: Color?
    public let title: String
    public let titleColor: Color?
    public let value: String?
    public let showsChevron: Bool
    public let isChecked: Bool
    public let showDivider: Bool
    public let density: Density
    public let action: (() -> Void)?

    public init(
        icon: String? = nil,
        iconTint: Color? = nil,
        title: String,
        titleColor: Color? = nil,
        value: String? = nil,
        showsChevron: Bool = false,
        isChecked: Bool = false,
        showDivider: Bool = false,
        density: Density = .subpage,
        action: (() -> Void)? = nil
    ) {
        self.icon = icon
        self.iconTint = iconTint
        self.title = title
        self.titleColor = titleColor
        self.value = value
        self.showsChevron = showsChevron
        self.isChecked = isChecked
        self.showDivider = showDivider
        self.density = density
        self.action = action
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let action {
                Button(action: action) {
                    rowContent
                }
                .buttonStyle(.plain)
            } else {
                rowContent
            }

            if showDivider {
                QuietGlassDivider(
                    leadingInset: icon != nil
                        ? QuietGlassTokens.Spacing.dividerInsetWithIcon
                        : QuietGlassTokens.Spacing.dividerInsetPlain
                )
            }
        }
    }

    private var rowContent: some View {
        HStack(spacing: density.gap) {
            if let icon, let iconTint {
                QuietGlassIconTile(systemName: icon, tint: iconTint)
            } else if let icon {
                Image(systemName: icon)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(titleColor ?? QuietGlassTokens.Colors.accent)
                    .frame(width: 22)
            }

            Text(title)
                .font(.system(size: QuietGlassTokens.Typography.rowTitle, weight: .regular))
                .tracking(QuietGlassTokens.Typography.rowTitleTracking)
                .foregroundStyle(titleColor ?? QuietGlassTokens.Colors.textPrimary)
                .lineLimit(1)

            Spacer(minLength: 8)

            if let value, !value.isEmpty {
                Text(value)
                    .font(.system(size: QuietGlassTokens.Typography.rowValue, weight: .regular))
                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if isChecked {
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(QuietGlassTokens.Colors.accent)
            }

            if showsChevron {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(QuietGlassTokens.Colors.textTertiary.opacity(0.7))
            }
        }
        .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
        .padding(.vertical, QuietGlassTokens.Spacing.rowVertical)
        .frame(minHeight: density.minHeight)
        .contentShape(Rectangle())
    }
}

/// Environment key indicating when primary navigation should dock vertically along a side edge
/// (for example on wide landscape iPhones, split-view iPads, or foldable / Duo postures).
public struct VerticalBarEdgeKey: EnvironmentKey {
    public static let defaultValue: Edge? = nil
}

public extension EnvironmentValues {
    var verticalBarEdge: Edge? {
        get { self[VerticalBarEdgeKey.self] }
        set { self[VerticalBarEdgeKey.self] = newValue }
    }
}

/// Layout posture helpers for iPhone Duo / side-dock detection without relying on private APIs.
public enum QuietGlassLayoutMetrics {
    /// Determines whether the current container geometry favors a vertical side navigation dock.
    public static func resolveVerticalBarEdge(
        size: CGSize,
        horizontalSizeClass: UserInterfaceSizeClass?,
        verticalSizeClass: UserInterfaceSizeClass?,
        preferredEdge: Edge = .leading
    ) -> Edge? {
        // Wide landscape compact-height phone (including Duo unfolded landscape-like ratios)
        if verticalSizeClass == .compact && size.width > size.height * 1.15 && size.width >= 600 {
            return preferredEdge
        }
        // Unfolded square/near-wide dual-pane posture on large displays
        if horizontalSizeClass == .regular && verticalSizeClass == .regular && size.width >= 760 {
            return preferredEdge
        }
        return nil
    }
}

/// Quiet Glass surface modifier that opts into iOS 26 liquid glass when compiled with Swift 6.2+
/// and running on iOS 26+, falling back to `.ultraThinMaterial` on iOS 17–18.
public struct QuietGlassSurfaceModifier: ViewModifier {
    public let cornerRadius: CGFloat
    public let interactive: Bool
    @Environment(\.colorScheme) private var colorScheme

    public init(cornerRadius: CGFloat, interactive: Bool) {
        self.cornerRadius = cornerRadius
        self.interactive = interactive
    }

    public func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content
                .glassEffect(
                    interactive ? .regular.interactive() : .regular,
                    in: shape
                )
        } else {
            fallbackSurface(content: content, shape: shape)
        }
        #else
        fallbackSurface(content: content, shape: shape)
        #endif
    }

    @ViewBuilder
    private func fallbackSurface(content: Content, shape: RoundedRectangle) -> some View {
        content
            .background(QuietGlassTokens.Colors.glassBackground, in: shape)
            .background(.ultraThinMaterial, in: shape)
            .overlay(
                shape.strokeBorder(
                    QuietGlassTokens.Colors.glassBorder,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
            )
            .shadow(
                color: Color.black.opacity(
                    colorScheme == .dark
                        ? QuietGlassTokens.Shadow.glassCapsuleAlphaDark
                        : QuietGlassTokens.Shadow.glassCapsuleAlphaLight
                ),
                radius: 16,
                x: 0,
                y: 6
            )
    }
}

/// Crisp capsule glass surface for floating navigation controls (Library top bar, action pills).
/// Uses `--lg-glass-bg-strong` + `--lg-glass-border` for unmistakable light-mode contrast on `#F2F2F7`.
public struct QuietGlassCapsuleModifier: ViewModifier {
    public let interactive: Bool
    @Environment(\.colorScheme) private var colorScheme

    public init(interactive: Bool) {
        self.interactive = interactive
    }

    public func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content
                .glassEffect(
                    interactive ? .regular.interactive() : .regular,
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(
                            QuietGlassTokens.Colors.glassBorder,
                            lineWidth: QuietGlassTokens.Spacing.dividerWidth
                        )
                )
        } else {
            fallbackCapsule(content: content)
        }
        #else
        fallbackCapsule(content: content)
        #endif
    }

    @ViewBuilder
    private func fallbackCapsule(content: Content) -> some View {
        content
            .background(
                QuietGlassTokens.Colors.glassBackgroundStrong,
                in: Capsule()
            )
            .background(.ultraThinMaterial, in: Capsule())
            .overlay(
                Capsule().strokeBorder(
                    QuietGlassTokens.Colors.glassBorder,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
            )
            .shadow(
                color: Color.black.opacity(
                    colorScheme == .dark
                        ? QuietGlassTokens.Shadow.glassCapsuleAlphaDark
                        : QuietGlassTokens.Shadow.glassCapsuleAlphaLight
                ),
                radius: QuietGlassTokens.Shadow.glassCapsuleRadius,
                x: 0,
                y: QuietGlassTokens.Shadow.glassCapsuleY
            )
    }
}

public extension View {
    /// Applies the Quiet Glass surface treatment with graceful iOS 17–18 material fallback.
    func quietGlassSurface(cornerRadius: CGFloat = QuietGlassTokens.Radius.card, interactive: Bool = false) -> some View {
        modifier(QuietGlassSurfaceModifier(cornerRadius: cornerRadius, interactive: interactive))
    }

    /// Applies the Quiet Glass capsule surface treatment with crisp light-mode border contrast.
    func quietGlassCapsule(interactive: Bool = false) -> some View {
        modifier(QuietGlassCapsuleModifier(interactive: interactive))
    }
}

// MARK: - High-Contrast Action Button Style (WCAG-AA Disabled States)

/// Reusable action button style that replaces washed-out translucent blue disabled states
/// with crisp light-gray / dark-gray surfaces and readable secondary ink.
public struct QuietGlassActionButtonStyle: ButtonStyle {
    public enum Variant {
        case primary
        case secondary
        case accentSoft
        case success
        case dangerSoft
    }

    public enum CornerShape {
        case capsule
        case rounded(CGFloat)
    }

    public let variant: Variant
    public let height: CGFloat
    public let cornerShape: CornerShape
    public let expandsHorizontally: Bool

    @Environment(\.isEnabled) private var isEnabled

    public init(
        _ variant: Variant,
        height: CGFloat = QuietGlassTokens.Spacing.controlButtonHeight,
        cornerShape: CornerShape = .capsule,
        expandsHorizontally: Bool = true
    ) {
        self.variant = variant
        self.height = height
        self.cornerShape = cornerShape
        self.expandsHorizontally = expandsHorizontally
    }

    public func makeBody(configuration: Configuration) -> some View {
        let fg = resolvedForeground
        let bg = resolvedBackground
        let border = resolvedBorder

        configuration.label
            .foregroundStyle(fg)
            .tint(fg)
            .frame(maxWidth: expandsHorizontally ? .infinity : nil)
            .frame(minHeight: height)
            .background(shapeBackground(fill: bg))
            .overlay(shapeBorder(stroke: border))
            .contentShape(contentHitShape)
            .scaleEffect(isEnabled && configuration.isPressed ? 0.985 : 1.0)
            .opacity(isEnabled && configuration.isPressed ? 0.92 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.16), value: isEnabled)
    }

    private var resolvedForeground: Color {
        guard isEnabled else { return QuietGlassTokens.Colors.disabledForeground }
        switch variant {
        case .primary, .success: return .white
        case .secondary: return QuietGlassTokens.Colors.textPrimary
        case .accentSoft: return QuietGlassTokens.Colors.accent
        case .dangerSoft: return QuietGlassTokens.Colors.red
        }
    }

    private var resolvedBackground: Color {
        guard isEnabled else { return QuietGlassTokens.Colors.disabledFill }
        switch variant {
        case .primary: return QuietGlassTokens.Colors.accentFill
        case .secondary: return QuietGlassTokens.Colors.surfaceSecondary
        case .accentSoft: return QuietGlassTokens.Colors.accentSoft
        case .success: return QuietGlassTokens.Colors.green
        case .dangerSoft: return QuietGlassTokens.Colors.redSoft
        }
    }

    private var resolvedBorder: Color? {
        guard isEnabled else { return QuietGlassTokens.Colors.disabledBorder }
        switch variant {
        case .secondary: return QuietGlassTokens.Colors.cardBorder
        case .primary, .accentSoft, .success, .dangerSoft: return nil
        }
    }

    @ViewBuilder
    private func shapeBackground(fill: Color) -> some View {
        switch cornerShape {
        case .capsule:
            Capsule().fill(fill)
        case .rounded(let radius):
            RoundedRectangle(cornerRadius: radius, style: .continuous).fill(fill)
        }
    }

    @ViewBuilder
    private func shapeBorder(stroke: Color?) -> some View {
        if let stroke {
            switch cornerShape {
            case .capsule:
                Capsule().strokeBorder(stroke, lineWidth: QuietGlassTokens.Spacing.dividerWidth)
            case .rounded(let radius):
                RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(
                    stroke,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
            }
        }
    }

    private var contentHitShape: AnyShape {
        switch cornerShape {
        case .capsule:
            return AnyShape(Capsule())
        case .rounded(let radius):
            return AnyShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        }
    }
}

// MARK: - Quiet Glass Segmented Control (with SF Symbols Icons)

public struct QuietGlassSegmentOption<Value: Hashable>: Identifiable {
    public let value: Value
    public let title: String
    public let systemImage: String?
    public let isDisabled: Bool

    public var id: Value { value }

    public init(value: Value, title: String, systemImage: String? = nil, isDisabled: Bool = false) {
        self.value = value
        self.title = title
        self.systemImage = systemImage
        self.isDisabled = isDisabled
    }
}

/// Custom capsule segmented control matching `LiquidSegmented.tsx` with exact track padding,
/// crisp SF Symbols icons, and animated sliding pill thumb (`--lg-track-bg` / `--lg-lens-bg`).
public struct QuietGlassSegmentedControl<Value: Hashable>: View {
    public let options: [QuietGlassSegmentOption<Value>]
    @Binding public var selection: Value
    public var isDisabled: Bool
    public var height: CGFloat

    @Namespace private var thumbNamespace
    @Environment(\.colorScheme) private var colorScheme

    public init(
        options: [QuietGlassSegmentOption<Value>],
        selection: Binding<Value>,
        isDisabled: Bool = false,
        height: CGFloat = 36
    ) {
        self.options = options
        self._selection = selection
        self.isDisabled = isDisabled
        self.height = height
    }

    public var body: some View {
        HStack(spacing: 2) {
            ForEach(options) { option in
                let isSelected = option.value == selection
                let optionDisabled = isDisabled || option.isDisabled
                Button {
                    guard !optionDisabled, option.value != selection else { return }
                    let generator = UISelectionFeedbackGenerator()
                    generator.selectionChanged()
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        selection = option.value
                    }
                } label: {
                    HStack(spacing: 5) {
                        if let systemImage = option.systemImage {
                            Image(systemName: systemImage)
                                .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                        }
                        Text(option.title)
                            .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .foregroundStyle(foregroundColor(isSelected: isSelected, isDisabled: optionDisabled))
                    .frame(maxWidth: .infinity)
                    .frame(height: height)
                    .background {
                        if isSelected {
                            Capsule()
                                .fill(
                                    optionDisabled
                                        ? QuietGlassTokens.Colors.disabledFill
                                        : QuietGlassTokens.Colors.segmentedThumbBackground
                                )
                                .overlay(
                                    Capsule().strokeBorder(
                                        optionDisabled
                                            ? QuietGlassTokens.Colors.disabledBorder
                                            : QuietGlassTokens.Colors.segmentedThumbBorder,
                                        lineWidth: QuietGlassTokens.Spacing.dividerWidth
                                    )
                                )
                                .shadow(
                                    color: Color.black.opacity(
                                        colorScheme == .dark
                                            ? QuietGlassTokens.Shadow.segmentedThumbAlphaDark
                                            : QuietGlassTokens.Shadow.segmentedThumbAlphaLight
                                    ),
                                    radius: QuietGlassTokens.Shadow.segmentedThumbRadius,
                                    x: 0,
                                    y: QuietGlassTokens.Shadow.segmentedThumbY
                                )
                                .matchedGeometryEffect(id: "segmentThumb", in: thumbNamespace)
                        }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(optionDisabled)
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])
            }
        }
        .padding(QuietGlassTokens.Spacing.segmentedTrackPadding)
        .background(Capsule().fill(QuietGlassTokens.Colors.segmentedTrackBackground))
    }

    private func foregroundColor(isSelected: Bool, isDisabled: Bool) -> Color {
        if isDisabled {
            return QuietGlassTokens.Colors.disabledForeground
        }
        return isSelected
            ? QuietGlassTokens.Colors.segmentedThumbText
            : QuietGlassTokens.Colors.textSecondary
    }
}
