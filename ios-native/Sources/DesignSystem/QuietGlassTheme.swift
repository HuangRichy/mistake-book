import SwiftUI
import UIKit

/// Quiet Glass design tokens with automatic Light / Dark OLED adaptation.
///
/// Light palette:
/// - Page: `#F5F6F8`, Card: `#FFFFFF`, Ink: `#14171F`, Primary Blue: `#1A6DFF`, Text Blue: `#0066CC`
/// Dark OLED palette:
/// - Page: `#000000`, Card: `#15171C`, Ink: `#F5F7FA`, Blue: `#3B82F6`
public enum QuietGlassColors {
    public static let pageBackground = dynamicColor(light: 0xF5F6F8, dark: 0x000000)
    public static let cardBackground = dynamicColor(light: 0xFFFFFF, dark: 0x15171C)
    public static let inkPrimary = dynamicColor(light: 0x14171F, dark: 0xF5F7FA)
    public static let inkSecondary = dynamicColor(light: 0x646B78, dark: 0x9CA3AF)
    public static let accentBlue = dynamicColor(light: 0x1A6DFF, dark: 0x3B82F6)
    public static let accentText = dynamicColor(light: 0x0066CC, dark: 0x3B82F6)
    public static let accentBlueSoft = dynamicColor(
        light: 0x1A6DFF, lightAlpha: 0.11,
        dark: 0x3B82F6, darkAlpha: 0.18
    )
    public static let secondaryButtonFill = dynamicColor(light: 0xF2F4F7, dark: 0x23262F)
    public static let noteSurface = dynamicColor(light: 0xF1F3F6, dark: 0x1F222A)
    public static let amberBannerBg = dynamicColor(light: 0xFFF6E5, dark: 0x2B200D)
    public static let amberBannerText = dynamicColor(light: 0x9A5B00, dark: 0xFBBF24)
    public static let hairline = dynamicColor(
        light: 0x14171F, lightAlpha: 0.08,
        dark: 0xFFFFFF, darkAlpha: 0.10
    )

    // Inverted ink-black pill tokens used for active subject filters
    public static let activePillBackground = dynamicColor(light: 0x14171F, dark: 0xF5F7FA)
    public static let activePillForeground = dynamicColor(light: 0xFFFFFF, dark: 0x14171F)

    public static let danger = dynamicColor(light: 0xDC2626, dark: 0xEF4444)
    public static let dangerSoft = dynamicColor(
        light: 0xDC2626, lightAlpha: 0.10,
        dark: 0xEF4444, darkAlpha: 0.18
    )
    public static let success = dynamicColor(light: 0x16A34A, dark: 0x22C55E)

    // WCAG-AA high-contrast disabled action button tokens (never faded blue + pale white)
    public static let disabledButtonFill = dynamicColor(light: 0xE6E9EF, dark: 0x252830)
    public static let disabledButtonForeground = dynamicColor(light: 0x525866, dark: 0xA1A7B3)
    public static let disabledButtonBorder = dynamicColor(
        light: 0x14171F, lightAlpha: 0.08,
        dark: 0xFFFFFF, darkAlpha: 0.10
    )
    public static let segmentThumbFill = dynamicColor(light: 0xFFFFFF, dark: 0x2E323D)

    private static func dynamicColor(
        light: UInt32,
        lightAlpha: CGFloat = 1.0,
        dark: UInt32,
        darkAlpha: CGFloat = 1.0
    ) -> Color {
        Color(
            uiColor: UIColor { traits in
                if traits.userInterfaceStyle == .dark {
                    return UIColor(rgbHex: dark, alpha: darkAlpha)
                }
                return UIColor(rgbHex: light, alpha: lightAlpha)
            }
        )
    }
}

private extension UIColor {
    convenience init(rgbHex hex: UInt32, alpha: CGFloat) {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b, alpha: alpha)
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
            .background(.ultraThinMaterial, in: shape)
            .overlay(
                shape.strokeBorder(
                    colorScheme == .dark
                        ? Color.white.opacity(0.14)
                        : Color.black.opacity(0.08),
                    lineWidth: 0.75
                )
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.08),
                radius: 16,
                x: 0,
                y: 6
            )
    }
}

/// Crisp capsule glass surface for floating navigation controls (Library top bar, action pills).
/// Ensures high-contrast separation in light mode on `#F5F6F8`.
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
                        .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.5)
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
                QuietGlassColors.cardBackground.opacity(colorScheme == .dark ? 0.78 : 0.88),
                in: Capsule()
            )
            .background(.ultraThinMaterial, in: Capsule())
            .overlay(
                Capsule().strokeBorder(
                    colorScheme == .dark
                        ? Color.white.opacity(0.14)
                        : Color.black.opacity(0.08),
                    lineWidth: 0.8
                )
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.07),
                radius: 12,
                x: 0,
                y: 4
            )
    }
}

public extension View {
    /// Applies the Quiet Glass surface treatment with graceful iOS 17–18 material fallback.
    func quietGlassSurface(cornerRadius: CGFloat = 20, interactive: Bool = false) -> some View {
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
        height: CGFloat = 44,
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
        guard isEnabled else { return QuietGlassColors.disabledButtonForeground }
        switch variant {
        case .primary, .success: return .white
        case .secondary: return QuietGlassColors.inkPrimary
        case .accentSoft: return QuietGlassColors.accentText
        case .dangerSoft: return QuietGlassColors.danger
        }
    }

    private var resolvedBackground: Color {
        guard isEnabled else { return QuietGlassColors.disabledButtonFill }
        switch variant {
        case .primary: return QuietGlassColors.accentBlue
        case .secondary: return QuietGlassColors.secondaryButtonFill
        case .accentSoft: return QuietGlassColors.accentBlueSoft
        case .success: return QuietGlassColors.success
        case .dangerSoft: return QuietGlassColors.dangerSoft
        }
    }

    private var resolvedBorder: Color? {
        guard isEnabled else { return QuietGlassColors.disabledButtonBorder }
        switch variant {
        case .secondary: return QuietGlassColors.hairline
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
                Capsule().strokeBorder(stroke, lineWidth: 0.75)
            case .rounded(let radius):
                RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(stroke, lineWidth: 0.75)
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

/// Custom capsule segmented control matching `LiquidSegmented.tsx` with crisp SF Symbols icons
/// and an animated sliding pill thumb. Unlike UIKit's `UISegmentedControl`, labels can display
/// both an icon and text cleanly side-by-side.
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
                                .fill(optionDisabled ? QuietGlassColors.disabledButtonFill : QuietGlassColors.segmentThumbFill)
                                .overlay(
                                    Capsule().strokeBorder(
                                        optionDisabled ? QuietGlassColors.disabledButtonBorder : QuietGlassColors.hairline,
                                        lineWidth: 0.5
                                    )
                                )
                                .shadow(
                                    color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.08),
                                    radius: 4,
                                    x: 0,
                                    y: 1.5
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
        .padding(3)
        .background(Capsule().fill(QuietGlassColors.noteSurface))
        .overlay(Capsule().strokeBorder(QuietGlassColors.hairline, lineWidth: 0.5))
    }

    private func foregroundColor(isSelected: Bool, isDisabled: Bool) -> Color {
        if isDisabled {
            return QuietGlassColors.disabledButtonForeground
        }
        return isSelected ? QuietGlassColors.inkPrimary : QuietGlassColors.inkSecondary
    }
}
