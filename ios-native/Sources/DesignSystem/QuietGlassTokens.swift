import SwiftUI
import UIKit

/// 1:1 pixel-accurate Quiet Glass design tokens extracted directly from
/// `src/styles/liquid-glass.css` and `src/index.css` (`1px = 1pt`).
///
/// Covers both Light mode and Dark OLED mode with zero magic numbers scattered
/// across feature views.
public enum QuietGlassTokens {

    // MARK: - Colors (Light / Dark OLED)

    public enum Colors {
        // Page & Surfaces
        /// `--lg-bg` / `--lg-page-bg`: Light `#F2F2F7`, Dark `#000000`
        public static let pageBackground = dynamicColor(light: 0xF2F2F7, dark: 0x000000)
        /// `--lg-surface`: Light `#FFFFFF`, Dark `#1C1C1E`
        public static let surface = dynamicColor(light: 0xFFFFFF, dark: 0x1C1C1E)
        /// `--lg-surface-elevated`: Light `#FFFFFF`, Dark `#2C2C2E`
        public static let surfaceElevated = dynamicColor(light: 0xFFFFFF, dark: 0x2C2C2E)
        /// `--lg-surface-secondary`: Light `rgba(118,118,128,0.10)`, Dark `rgba(118,118,128,0.22)`
        public static let surfaceSecondary = dynamicColor(
            light: 0x767680, lightAlpha: 0.10,
            dark: 0x767680, darkAlpha: 0.22
        )
        /// `--lg-surface-tertiary`: Light `rgba(118,118,128,0.16)`, Dark `rgba(118,118,128,0.32)`
        public static let surfaceTertiary = dynamicColor(
            light: 0x767680, lightAlpha: 0.16,
            dark: 0x767680, darkAlpha: 0.32
        )

        // Borders & Separators
        /// `--lg-card-border`: Light `rgba(0,0,0,0.045)`, Dark `rgba(255,255,255,0.05)`
        public static let cardBorder = dynamicColor(
            light: 0x000000, lightAlpha: 0.045,
            dark: 0xFFFFFF, darkAlpha: 0.05
        )
        /// `--lg-card-shadow`: Light `rgba(0,0,0,0.03)` (`y: 1, r: 2`), Dark `none`
        public static let cardShadowColor = dynamicColor(
            light: 0x000000, lightAlpha: 0.03,
            dark: 0x000000, darkAlpha: 0.0
        )
        /// `--lg-separator`: Light `rgba(60,60,67,0.13)`, Dark `rgba(84,84,88,0.55)`
        public static let separator = dynamicColor(
            light: 0x3C3C43, lightAlpha: 0.13,
            dark: 0x545458, darkAlpha: 0.55
        )
        /// `--lg-separator-opaque`: Light `#D1D1D6`, Dark `#38383A`
        public static let separatorOpaque = dynamicColor(light: 0xD1D1D6, dark: 0x38383A)
        /// Unchecked selection ring: Light `#D1D1D6`, Dark `rgba(235,235,245,0.36)`
        public static let uncheckedCircleBorder = dynamicColor(
            light: 0xD1D1D6, lightAlpha: 1.0,
            dark: 0xEBEBF5, darkAlpha: 0.36
        )

        // Typography Ink Hierarchy
        /// `--lg-text`: Light `#1D1D1F`, Dark `#F5F5F7`
        public static let textPrimary = dynamicColor(light: 0x1D1D1F, dark: 0xF5F5F7)
        /// `--lg-text-secondary`: Light `rgba(60,60,67,0.78)`, Dark `rgba(235,235,245,0.68)`
        public static let textSecondary = dynamicColor(
            light: 0x3C3C43, lightAlpha: 0.78,
            dark: 0xEBEBF5, darkAlpha: 0.68
        )
        /// `--lg-text-tertiary`: Light `rgba(60,60,67,0.73)`, Dark `rgba(235,235,245,0.55)`
        public static let textTertiary = dynamicColor(
            light: 0x3C3C43, lightAlpha: 0.73,
            dark: 0xEBEBF5, darkAlpha: 0.55
        )
        /// `--lg-text-quaternary`: Light `rgba(60,60,67,0.26)`, Dark `rgba(235,235,245,0.22)`
        public static let textQuaternary = dynamicColor(
            light: 0x3C3C43, lightAlpha: 0.26,
            dark: 0xEBEBF5, darkAlpha: 0.22
        )

        // Accents & Interactive Selection
        /// `--lg-accent`: Light `#0066CC`, Dark `#4AA3FF` (WCAG AA >= 4.5:1)
        public static let accent = dynamicColor(light: 0x0066CC, dark: 0x4AA3FF)
        /// `--lg-accent-fill`: Light `#0071E3`, Dark `#0064E0`
        public static let accentFill = dynamicColor(light: 0x0071E3, dark: 0x0064E0)
        /// `--lg-accent-soft`: Light `rgba(0,113,227,0.10)`, Dark `rgba(74,163,255,0.16)`
        public static let accentSoft = dynamicColor(
            light: 0x0071E3, lightAlpha: 0.10,
            dark: 0x4AA3FF, darkAlpha: 0.16
        )
        /// `--lg-accent-border`: Light `rgba(0,113,227,0.30)`, Dark `rgba(74,163,255,0.40)`
        public static let accentBorder = dynamicColor(
            light: 0x0071E3, lightAlpha: 0.30,
            dark: 0x4AA3FF, darkAlpha: 0.40
        )
        /// Multi-select card background: Light `#F5F9FD` (`4% #0066CC` over `#FFFFFF`),
        /// Dark `#1F252E` (`7% #4AA3FF` over `#1C1C1E`).
        public static let cardSelectedBackground = dynamicColor(light: 0xF5F9FD, dark: 0x1F252E)
        /// Multi-select card border: Light `#0066CC`, Dark `rgba(74,163,255,0.72)`
        public static let cardSelectedBorder = dynamicColor(
            light: 0x0066CC, lightAlpha: 1.0,
            dark: 0x4AA3FF, darkAlpha: 0.72
        )

        // Semantic Status
        /// `--lg-green`: Light `#1F7A35`, Dark `#30D158`
        public static let green = dynamicColor(light: 0x1F7A35, dark: 0x30D158)
        /// `--lg-green-soft`: Light `rgba(52,199,89,0.12)`, Dark `rgba(48,209,88,0.15)`
        public static let greenSoft = dynamicColor(
            light: 0x34C759, lightAlpha: 0.12,
            dark: 0x30D158, darkAlpha: 0.15
        )
        /// `--lg-orange`: Light `#C24E00`, Dark `#FF9F0A`
        public static let orange = dynamicColor(light: 0xC24E00, dark: 0xFF9F0A)
        /// `--lg-orange-soft`: Light `rgba(255,149,0,0.12)`, Dark `rgba(255,159,10,0.15)`
        public static let orangeSoft = dynamicColor(
            light: 0xFF9500, lightAlpha: 0.12,
            dark: 0xFF9F0A, darkAlpha: 0.15
        )
        /// `--lg-red`: Light `#D70015`, Dark `#FF6961`
        public static let red = dynamicColor(light: 0xD70015, dark: 0xFF6961)
        /// `--lg-red-fill`: Light `#D70015`, Dark `#D93025`
        public static let redFill = dynamicColor(light: 0xD70015, dark: 0xD93025)
        /// `--lg-red-soft`: Light `rgba(255,59,48,0.09)`, Dark `rgba(255,105,97,0.15)`
        public static let redSoft = dynamicColor(
            light: 0xFF3B30, lightAlpha: 0.09,
            dark: 0xFF6961, darkAlpha: 0.15
        )

        // Settings Icon Palette (`--lg-icon-*`)
        public static let iconBlue = dynamicColor(light: 0x0071E3, dark: 0x4AA3FF)
        public static let iconIndigo = dynamicColor(light: 0x4B44C8, dark: 0x8E8AFF)
        public static let iconTeal = dynamicColor(light: 0x00727F, dark: 0x40C8E0)
        public static let iconGreen = dynamicColor(light: 0x1F7A35, dark: 0x30D158)
        public static let iconOrange = dynamicColor(light: 0xC24E00, dark: 0xFF9F0A)
        public static let iconGray = dynamicColor(light: 0x636366, dark: 0xAEAEB2)
        public static let iconPurple = dynamicColor(light: 0x8540B0, dark: 0xD08CFF)
        public static let iconTileAlphaLight: Double = 0.12
        public static let iconTileAlphaDark: Double = 0.18

        // Inverted Active Filter Chips
        /// `--lg-chip-active-bg`: Light `#1D1D1F`, Dark `#F5F5F7`
        public static let chipActiveBackground = dynamicColor(light: 0x1D1D1F, dark: 0xF5F5F7)
        /// `--lg-chip-active-text`: Light `#FFFFFF`, Dark `#000000`
        public static let chipActiveForeground = dynamicColor(light: 0xFFFFFF, dark: 0x000000)

        // Tab Bar & Segmented Controls
        /// `--lg-tab-lens-bg`: Light `rgba(0,113,227,0.11)`, Dark `rgba(74,163,255,0.18)`
        public static let tabLensBackground = dynamicColor(
            light: 0x0071E3, lightAlpha: 0.11,
            dark: 0x4AA3FF, darkAlpha: 0.18
        )
        /// `--lg-track-bg`: Light `rgba(118,118,128,0.12)`, Dark `rgba(118,118,128,0.24)`
        public static let segmentedTrackBackground = dynamicColor(
            light: 0x767680, lightAlpha: 0.12,
            dark: 0x767680, darkAlpha: 0.24
        )
        /// `--lg-lens-bg`: Light `#FFFFFF`, Dark `#5A5A5E`
        public static let segmentedThumbBackground = dynamicColor(light: 0xFFFFFF, dark: 0x5A5A5E)
        /// `--lg-lens-text`: Light `#1D1D1F`, Dark `#FFFFFF`
        public static let segmentedThumbText = dynamicColor(light: 0x1D1D1F, dark: 0xFFFFFF)
        /// `--lg-lens-border`: Light `rgba(0,0,0,0.04)`, Dark `rgba(255,255,255,0.08)`
        public static let segmentedThumbBorder = dynamicColor(
            light: 0x000000, lightAlpha: 0.04,
            dark: 0xFFFFFF, darkAlpha: 0.08
        )

        // Floating Glass & Batch Selection Bar
        /// `--lg-glass-bg`: Light `rgba(255,255,255,0.66)`, Dark `rgba(40,40,44,0.62)`
        public static let glassBackground = dynamicColor(
            light: 0xFFFFFF, lightAlpha: 0.66,
            dark: 0x28282C, darkAlpha: 0.62
        )
        /// `--lg-glass-bg-strong`: Light `rgba(255,255,255,0.86)`, Dark `rgba(34,34,38,0.88)`
        public static let glassBackgroundStrong = dynamicColor(
            light: 0xFFFFFF, lightAlpha: 0.86,
            dark: 0x222226, darkAlpha: 0.88
        )
        /// `--lg-glass-border`: Light `rgba(0,0,0,0.07)`, Dark `rgba(255,255,255,0.10)`
        public static let glassBorder = dynamicColor(
            light: 0x000000, lightAlpha: 0.07,
            dark: 0xFFFFFF, darkAlpha: 0.10
        )
        /// `.lg-selection-bar`: Light `rgba(255,255,255,0.92)`, Dark `rgba(28,30,36,0.92)`
        public static let selectionBarBackground = dynamicColor(
            light: 0xFFFFFF, lightAlpha: 0.92,
            dark: 0x1C1E24, darkAlpha: 0.92
        )

        // Print Preview Stage (`--lg-print-stage-bg`)
        /// Light `#E8E8ED`, Dark `#101012`
        public static let printStageBackground = dynamicColor(light: 0xE8E8ED, dark: 0x101012)
        public static let printStageUIColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(rgbHex: 0x101012, alpha: 1.0)
                : UIColor(rgbHex: 0xE8E8ED, alpha: 1.0)
        }

        // Capture Empty State Amber Banner (`--capture-amber-*` in `src/index.css`)
        public static let captureAmberStart = dynamicColor(
            light: 0xFFF5E2, lightAlpha: 1.0,
            dark: 0xFF9F0A, darkAlpha: 0.14
        )
        public static let captureAmberEnd = dynamicColor(
            light: 0xFDEFD4, lightAlpha: 1.0,
            dark: 0xFF9F0A, darkAlpha: 0.14
        )
        public static let captureAmberBorder = dynamicColor(
            light: 0xEB9F28, lightAlpha: 0.30,
            dark: 0xFF9F0A, darkAlpha: 0.28
        )
        public static let captureAmberText = dynamicColor(light: 0x6E4B17, dark: 0xFCE5BD)
        public static let captureAmberAction = dynamicColor(light: 0x6E4B17, dark: 0xF6CF88)
        public static let captureAmberIcon = dynamicColor(light: 0xF5A623, dark: 0xFFB020)

        // WCAG-AA High-Contrast Disabled States
        public static let disabledFill = dynamicColor(
            light: 0xE6E9EF, lightAlpha: 1.0,
            dark: 0x787880, darkAlpha: 0.30
        )
        public static let disabledForeground = dynamicColor(
            light: 0x525866, lightAlpha: 1.0,
            dark: 0xEBEBF5, darkAlpha: 0.66
        )
        public static let disabledBorder = dynamicColor(
            light: 0x000000, lightAlpha: 0.06,
            dark: 0xFFFFFF, darkAlpha: 0.10
        )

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

    // MARK: - Concentric Corner Radii (`1px = 1pt`)

    public enum Radius {
        /// `--lg-radius-outer`
        public static let outer: CGFloat = 32
        /// `--lg-radius-alert`
        public static let alert: CGFloat = 28
        /// `.capture-empty-card`
        public static let captureCard: CGFloat = 28
        /// `--lg-radius-popover`
        public static let popover: CGFloat = 26
        /// `--lg-radius-card` (`.lg-inset-group`, `.lg-card`, `QuestionCard`)
        public static let card: CGFloat = 22
        /// `.capture-empty-draft`
        public static let draftRow: CGFloat = 18
        /// `--lg-radius-inner`
        public static let inner: CGFloat = 16
        /// `.capture-empty-amber` / `.lg-banner`
        public static let banner: CGFloat = 16
        /// `--lg-radius-control`
        public static let control: CGFloat = 12
        /// `QuestionCard` rounded note box
        public static let noteBox: CGFloat = 12
        /// `.lg-row-icon` (`30x30`)
        public static let rowIcon: CGFloat = 8
        /// `.lg-tag` (`22pt` height)
        public static let tag: CGFloat = 7
        /// Capsule / pill
        public static let pill: CGFloat = 9999
    }

    // MARK: - Exact Spacing & Component Sizing (`1px = 1pt`)

    public enum Spacing {
        public static let pageHorizontal: CGFloat = 16
        /// `space-y-6`
        public static let sectionGap: CGFloat = 24

        // Overview section header/footer (`.lg-group-header` / `.lg-group-footer`)
        public static let sectionHeaderHorizontal: CGFloat = 18
        public static let sectionHeaderBottom: CGFloat = 8
        public static let sectionFooterHorizontal: CGFloat = 18
        public static let sectionFooterTop: CGFloat = 8

        // Subpage section header/footer (`.settings-detail`)
        public static let subpageSectionHeaderHorizontal: CGFloat = 4
        public static let subpageSectionHeaderBottom: CGFloat = 10
        public static let subpageSectionFooterHorizontal: CGFloat = 4
        public static let subpageSectionFooterTop: CGFloat = 10

        // Inset group rows (`.lg-list-row` / `.lg-settings-index-row`)
        public static let rowHorizontal: CGFloat = 18
        public static let rowVertical: CGFloat = 11
        public static let rowGap: CGFloat = 12
        public static let indexRowGap: CGFloat = 10
        public static let rowMinHeight: CGFloat = 48
        public static let indexRowMinHeight: CGFloat = 52
        public static let dividerWidth: CGFloat = 0.5
        /// `18 + 30 + 12 = 60pt`
        public static let dividerInsetWithIcon: CGFloat = 60
        public static let dividerInsetPlain: CGFloat = 18
        public static let rowIconSize: CGFloat = 30

        // Controls
        public static let primaryButtonHeight: CGFloat = 52
        public static let controlButtonHeight: CGFloat = 44
        public static let searchBarHeight: CGFloat = 40
        public static let topCapsuleHeight: CGFloat = 40
        public static let glassCircleSize: CGFloat = 44
        public static let segmentedTrackPadding: CGFloat = 2.5

        // QuestionCard
        public static let questionCardPadding: CGFloat = 16
        public static let questionCardMetaGap: CGFloat = 10
        public static let questionCardCheckSize: CGFloat = 24
        public static let questionCardTagHeight: CGFloat = 22
        public static let questionCardTagHorizontal: CGFloat = 8
        public static let questionCardNotePadH: CGFloat = 12
        public static let questionCardNotePadV: CGFloat = 9

        // Capture Empty State
        public static let capturePageGap: CGFloat = 14
        public static let capturePageTop: CGFloat = 4
        public static let capturePageBottom: CGFloat = 24
        public static let captureHeroPadTop: CGFloat = 28
        public static let captureHeroPadH: CGFloat = 20
        public static let captureHeroPadBottom: CGFloat = 22
        public static let captureHeroArtMaxWidth: CGFloat = 232
        public static let captureHeroArtBottom: CGFloat = 10
        public static let captureAmberMinHeight: CGFloat = 48
        public static let captureAmberPadV: CGFloat = 10
        public static let captureAmberPadH: CGFloat = 14
        public static let captureDraftMinHeight: CGFloat = 54
        public static let captureDraftPadV: CGFloat = 14
        public static let captureDraftPadH: CGFloat = 18

        // Floating Batch Selection Bar
        public static let selectionBarMaxWidth: CGFloat = 360
        public static let selectionBarPadding: CGFloat = 6
    }

    // MARK: - Typography

    public enum Typography {
        public static let largeTitle: CGFloat = 34
        public static let largeTitleTracking: CGFloat = -0.68
        public static let navTitle: CGFloat = 17
        public static let navTitleTracking: CGFloat = -0.20
        public static let sectionHeader: CGFloat = 13
        public static let subpageSectionHeader: CGFloat = 14
        public static let rowTitle: CGFloat = 16
        public static let rowTitleTracking: CGFloat = -0.16
        public static let rowValue: CGFloat = 15
        public static let meta: CGFloat = 12.5
        public static let subpageFooter: CGFloat = 14
        public static let tag: CGFloat = 11.5
        public static let heroTitle: CGFloat = 22
        public static let heroTitleTracking: CGFloat = -0.44
        public static let heroDesc: CGFloat = 14.5
        public static let primaryButton: CGFloat = 16.5
        public static let secondaryButton: CGFloat = 15.5
        public static let chip: CGFloat = 13
        public static let chipCount: CGFloat = 11
    }

    // MARK: - Elevation & Shadows

    public enum Shadow {
        public static let cardRadius: CGFloat = 2
        public static let cardY: CGFloat = 1
        public static let cardAlphaLight: Double = 0.03

        public static let segmentedThumbRadius: CGFloat = 8
        public static let segmentedThumbY: CGFloat = 3
        public static let segmentedThumbAlphaLight: Double = 0.10
        public static let segmentedThumbAlphaDark: Double = 0.36

        public static let glassCapsuleRadius: CGFloat = 12
        public static let glassCapsuleY: CGFloat = 4
        public static let glassCapsuleAlphaLight: Double = 0.07
        public static let glassCapsuleAlphaDark: Double = 0.35

        public static let selectionBarRadius: CGFloat = 24
        public static let selectionBarY: CGFloat = 8
        public static let selectionBarAlphaLight: Double = 0.12
        public static let selectionBarAlphaDark: Double = 0.45
    }

    // MARK: - TopScrollEdge Progressive Blur Parameters (`liquid-glass.css` lines 1336–1407)

    public enum TopScrollEdge {
        public static let extraHeight: CGFloat = 108
        public static let blurBand1Extra: CGFloat = 22
        public static let blurBand2Height: CGFloat = 18
        public static let blurBand3Height: CGFloat = 16
        public static let blurTotalExtra: CGFloat = blurBand1Extra + blurBand2Height + blurBand3Height // 56pt
        public static let blurRadii: (CGFloat, CGFloat, CGFloat) = (8.0, 4.0, 1.5)
        /// `(offsetAboveSafeTop, alpha)` — stop 0 sits at `y = 0` (`safeTop` ignored for stop 0).
        public static let gradientOffsetsAndAlphas: [(offset: CGFloat, alpha: Double)] = [
            (0, 0.98),
            (28, 0.96),
            (52, 0.84),
            (74, 0.45),
            (92, 0.12),
            (108, 0.00)
        ]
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
