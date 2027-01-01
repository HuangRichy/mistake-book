import Foundation
import Observation

/// Shared `UserDefaults` preference keys aligned across app root, Settings, and Print.
public enum AppPreferenceKeys {
    public static let appearanceMode = "mb.settings.appearanceMode"
    public static let appLocale = "mb.settings.appLocale"
    public static let printFilenameTemplate = "mb.settings.printFilenameTemplate"
    public static let defaultPrintPaper = "mb.settings.defaultPrintPaper"
    public static let defaultPrintColumns = "mb.settings.defaultPrintColumns"
    public static let defaultPrintAnswerSpace = "mb.settings.defaultPrintAnswerSpace"
}

/// Reactive in-app localization controller backed directly by `.lproj/Localizable.strings`.
/// Avoids `NSLocalizedString` ignoring SwiftUI `.environment(\.locale, ...)` and guarantees
/// instant switching across `zh-Hans`, `zh-HK`, `zh-Hant`, and `en` without mixed scripts.
@MainActor
@Observable
public final class AppLocalization {
    public static let shared = AppLocalization()

    public static let supportedCodes = ["zh-Hans", "zh-HK", "zh-Hant", "en"]

    public var languageCode: String

    private init() {
        let saved = UserDefaults.standard.string(forKey: AppPreferenceKeys.appLocale)
        self.languageCode = Self.normalize(saved)
    }

    public static func normalize(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return "zh-Hans"
        }
        switch trimmed {
        case "zh-Hans", "zh-CN", "zh-SG":
            return "zh-Hans"
        case "zh-HK", "zh-MO":
            return "zh-HK"
        case "zh-Hant", "zh-TW":
            return "zh-Hant"
        case "en", "en-US", "en-GB":
            return "en"
        default:
            return supportedCodes.contains(trimmed) ? trimmed : "zh-Hans"
        }
    }

    public func setLanguage(_ code: String) {
        let normalized = Self.normalize(code)
        languageCode = normalized
        UserDefaults.standard.set(normalized, forKey: AppPreferenceKeys.appLocale)
        UserDefaults.standard.set([normalized], forKey: "AppleLanguages")
    }

    public var locale: Locale {
        Locale(identifier: languageCode)
    }

    public func t(_ key: String) -> String {
        // Touch `languageCode` so SwiftUI `@Observable` tracks language changes everywhere.
        let code = languageCode
        let bundle = Self.bundle(for: code)
        let localized = bundle.localizedString(forKey: key, value: "__MISSING__", table: nil)
        if localized != "__MISSING__" {
            return localized
        }
        let fallbackBundle = Self.bundle(for: "zh-Hans")
        let fallback = fallbackBundle.localizedString(forKey: key, value: "__MISSING__", table: nil)
        if fallback != "__MISSING__" {
            return fallback
        }
        return Bundle.main.localizedString(forKey: key, value: key, table: nil)
    }

    public func format(_ key: String, _ args: CVarArg...) -> String {
        String(format: t(key), locale: locale, arguments: args)
    }

    private static func bundle(for languageCode: String) -> Bundle {
        if let path = Bundle.main.path(forResource: languageCode, ofType: "lproj"),
           let bundle = Bundle(path: path) {
            return bundle
        }
        return Bundle.main
    }
}
