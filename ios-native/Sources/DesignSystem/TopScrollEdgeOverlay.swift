import SwiftUI
import UIKit

/// 1:1 port of `src/components/TopScrollEdge.tsx` and `src/styles/liquid-glass.css` lines 1336–1407.
///
/// Renders a non-interactive top edge mask extending behind the status bar / Dynamic Island:
/// - 3-tier stepped progressive blur band ending cleanly at `safeTop + 56pt`
/// - 6-stop feathering tint gradient extending to `safeTop + 108pt` matched to
///   Light `#F2F2F7` / Dark OLED `#000000`.
public struct TopScrollEdgeOverlay: View {
    public enum Style {
        /// For root tab pages (`拍题`, `错题本`, `设置`).
        case rootTab
        /// For pushed settings / detail subpages with inline navigation headers.
        case subpage
    }

    public let style: Style
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var colorScheme

    public init(style: Style = .subpage) {
        self.style = style
    }

    public var body: some View {
        let safeTop = Self.windowSafeAreaTop
        let extra = QuietGlassTokens.TopScrollEdge.extraHeight
        let totalHeight = safeTop + extra
        let tier1Height = safeTop + QuietGlassTokens.TopScrollEdge.blurBand1Extra
        let tier2Height = QuietGlassTokens.TopScrollEdge.blurBand2Height
        let tier3Height = QuietGlassTokens.TopScrollEdge.blurBand3Height
        let blurTotalHeight = tier1Height + tier2Height + tier3Height

        ZStack(alignment: .top) {
            // 1. Three-tier stepped progressive blur band ending cleanly at safeTop + 56pt.
            if !reduceTransparency {
                VStack(spacing: 0) {
                    // Tier 1: 0 -> safeTop + 22pt (CSS blur 8px)
                    Rectangle()
                        .fill(.thinMaterial)
                        .frame(height: tier1Height)
                        .opacity(0.95)

                    // Tier 2: safeTop + 22pt -> safeTop + 40pt (18pt, CSS blur 4px)
                    Rectangle()
                        .fill(.ultraThinMaterial)
                        .frame(height: tier2Height)
                        .opacity(0.55)

                    // Tier 3: safeTop + 40pt -> safeTop + 56pt (16pt, CSS blur 1.5px)
                    Rectangle()
                        .fill(.ultraThinMaterial)
                        .frame(height: tier3Height)
                        .opacity(0.22)
                }
                .frame(height: blurTotalHeight, alignment: .top)
                .mask(
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0.0),
                            .init(color: .black.opacity(0.85), location: min(0.92, tier1Height / max(blurTotalHeight, 1))),
                            .init(color: .black.opacity(0.36), location: min(0.96, (tier1Height + tier2Height) / max(blurTotalHeight, 1))),
                            .init(color: .clear, location: 1.0)
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
            }

            // 2. Exact 6-stop feathering tint matched to Light `#F2F2F7` / Dark OLED `#000000`.
            LinearGradient(
                stops: QuietGlassTokens.TopScrollEdge.gradientOffsetsAndAlphas.map { entry in
                    let location: CGFloat = entry.offset == 0
                        ? 0.0
                        : min(1.0, (safeTop + entry.offset) / max(totalHeight, 1))
                    return Gradient.Stop(
                        color: QuietGlassTokens.Colors.pageBackground.opacity(entry.alpha),
                        location: location
                    )
                },
                startPoint: .top,
                endPoint: .bottom
            )
            // Keep gradient reactive on theme toggles inside UIKit-hosted sheets.
            .id(colorScheme)
        }
        .frame(height: totalHeight, alignment: .top)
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
