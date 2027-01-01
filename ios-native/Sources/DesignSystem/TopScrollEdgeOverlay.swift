import SwiftUI
import UIKit

/// Apple `ScrollEdgeEffectStyle.soft` inspired progressive blur & feathering overlay
/// ported from `src/components/TopScrollEdge.tsx` and `src/styles/liquid-glass.css`.
///
/// Renders a non-interactive top edge mask extending behind the status bar / Dynamic Island
/// and navigation bar transition zone so scrolled content melts cleanly instead of colliding
/// with the clock, signal indicators, or toolbar items.
public struct TopScrollEdgeOverlay: View {
    public enum Style {
        /// For root tab pages (`拍题`, `错题本`, `设置`).
        case rootTab
        /// For pushed settings / detail subpages with inline navigation headers.
        case subpage

        var extraHeight: CGFloat {
            switch self {
            case .rootTab: return 44
            case .subpage: return 52
            }
        }
    }

    public let style: Style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme

    public init(style: Style = .subpage) {
        self.style = style
    }

    public var body: some View {
        let safeTop = Self.windowSafeAreaTop
        let totalHeight = safeTop + style.extraHeight
        let safeFraction = min(max(safeTop / max(totalHeight, 1), 0.25), 0.72)

        ZStack(alignment: .top) {
            // 1. Stepped progressive blur that fades out smoothly before any hard edge.
            if !reduceTransparency {
                Rectangle()
                    .fill(.ultraThinMaterial)
                    .mask(
                        LinearGradient(
                            stops: [
                                .init(color: .black, location: 0.0),
                                .init(color: .black.opacity(0.62), location: min(0.85, safeFraction * 0.92)),
                                .init(color: .black.opacity(0.22), location: min(0.92, safeFraction + 0.16)),
                                .init(color: .clear, location: 0.78)
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
            }

            // 2. Six-stop feathering tint matched to Light `#F5F6F8` / Dark OLED `#000000`.
            LinearGradient(
                stops: [
                    .init(color: QuietGlassColors.pageBackground.opacity(0.98), location: 0.0),
                    .init(color: QuietGlassColors.pageBackground.opacity(0.95), location: safeFraction),
                    .init(color: QuietGlassColors.pageBackground.opacity(0.80), location: safeFraction + (1.0 - safeFraction) * 0.28),
                    .init(color: QuietGlassColors.pageBackground.opacity(0.42), location: safeFraction + (1.0 - safeFraction) * 0.56),
                    .init(color: QuietGlassColors.pageBackground.opacity(0.12), location: safeFraction + (1.0 - safeFraction) * 0.80),
                    .init(color: QuietGlassColors.pageBackground.opacity(0.0), location: 1.0)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            // Keep gradient reactive on theme toggles inside UIKit-hosted sheets.
            .id(colorScheme)
        }
        .frame(height: totalHeight)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea(edges: .top)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private static var windowSafeAreaTop: CGFloat {
        guard let windowScene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive })
                ?? UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            return 54
        }
        let keyWindow = windowScene.windows.first(where: \.isKeyWindow) ?? windowScene.windows.first
        let top = keyWindow?.safeAreaInsets.top ?? 0
        return top > 0 ? top : 54
    }
}

public extension View {
    /// Overlays the non-interactive soft progressive blur feather at the top safe area edge.
    func topScrollEdgeOverlay(style: TopScrollEdgeOverlay.Style = .subpage) -> some View {
        overlay(alignment: .top) {
            TopScrollEdgeOverlay(style: style)
        }
    }
}
