import SwiftUI
import UIKit

/// System-native dynamic color aliases backed by Apple semantic UIKit colors so every view
/// adapts seamlessly to Light mode and OLED Dark mode without custom CSS hex overrides.
public enum QuietGlassColors {
    public static let pageBackground = Color(uiColor: .systemGroupedBackground)
    public static let cardBackground = Color(uiColor: .secondarySystemGroupedBackground)
    public static let inkPrimary = Color.primary
    public static let inkSecondary = Color.secondary
    public static let inkTertiary = Color(uiColor: .tertiaryLabel)
    public static let accentBlue = Color(uiColor: .systemBlue)
    public static let accentText = Color(uiColor: .systemBlue)
    public static let accentBlueSoft = Color(uiColor: .systemBlue).opacity(0.12)
    public static let secondaryButtonFill = Color(uiColor: .tertiarySystemFill)
    public static let noteSurface = Color(uiColor: .tertiarySystemFill)
    public static let amberBannerBg = Color(uiColor: .systemOrange).opacity(0.14)
    public static let amberBannerText = Color(uiColor: .systemOrange)
    public static let hairline = Color(uiColor: .separator)

    // Inverted high-contrast pill tokens used for active subject filters
    public static let activePillBackground = Color.primary
    public static let activePillForeground = Color(uiColor: .systemBackground)

    public static let danger = Color(uiColor: .systemRed)
    public static let dangerSoft = Color(uiColor: .systemRed).opacity(0.12)
    public static let success = Color(uiColor: .systemGreen)

    // Print preview stage matches native grouped canvas
    public static let printStageBackground = Color(uiColor: .systemGroupedBackground)
    public static let printStageUIColor = UIColor.systemGroupedBackground

    // Low-saturation Settings icon tint palette (system semantic colors)
    public static let iconBlue = Color(uiColor: .systemBlue)
    public static let iconOrange = Color(uiColor: .systemOrange)
    public static let iconPurple = Color(uiColor: .systemPurple)
    public static let iconTeal = Color(uiColor: .systemTeal)
    public static let iconGreen = Color(uiColor: .systemGreen)
    public static let iconGray = Color(uiColor: .systemGray)
    public static let iconIndigo = Color(uiColor: .systemIndigo)
}

/// Low-saturation tinted `28×28pt` rounded SF Symbol icon tile for native Settings rows.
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
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(tint.opacity(colorScheme == .dark ? 0.22 : 0.14))
                .frame(width: 28, height: 28)
            Image(systemName: systemName)
                .font(.system(size: 14.5, weight: .medium))
                .symbolVariant(.none)
                .foregroundStyle(tint)
        }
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
        if verticalSizeClass == .compact && size.width > size.height * 1.15 && size.width >= 600 {
            return preferredEdge
        }
        if horizontalSizeClass == .regular && verticalSizeClass == .regular && size.width >= 760 {
            return preferredEdge
        }
        return nil
    }
}

/// Floating surface modifier using native iOS 26 liquid glass when compiled with Swift 6.2+
/// and falling back cleanly to `.regularMaterial` on iOS 17–18.
public struct QuietGlassSurfaceModifier: ViewModifier {
    public let cornerRadius: CGFloat
    public let interactive: Bool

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

    private func fallbackSurface(content: Content, shape: RoundedRectangle) -> some View {
        content
            .background(.regularMaterial, in: shape)
            .overlay(
                shape.strokeBorder(Color(uiColor: .separator).opacity(0.45), lineWidth: 0.5)
            )
    }
}

public extension View {
    /// Applies a native material/glass floating surface for side docks and print preview controls.
    func quietGlassSurface(cornerRadius: CGFloat = 20, interactive: Bool = false) -> some View {
        modifier(QuietGlassSurfaceModifier(cornerRadius: cornerRadius, interactive: interactive))
    }
}
