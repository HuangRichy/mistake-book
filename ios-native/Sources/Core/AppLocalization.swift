import Foundation
import Observation

/// Shared `UserDefaults` preference keys aligned across app root, Settings, and Print.
public enum AppPreferenceKeys {
    public static let appearanceMode = "mb.settings.appearanceMode"
    public static let appLocale = "mb.settings.appLocale"
    public static let glassStyle = "mb.settings.glassStyle"
    public static let printFilenameTemplate = "mb.settings.printFilenameTemplate"
    public static let defaultPrintPaper = "mb.settings.defaultPrintPaper"
    public static let defaultPrintColumns = "mb.settings.defaultPrintColumns"
    public static let defaultPrintAnswerSpace = "mb.settings.defaultPrintAnswerSpace"
}

/// Reactive in-app localization controller backed directly by `.lproj/Localizable.strings`.
/// Supports `"auto"` (follow device language) plus `"zh-Hans"`, `"zh-HK"`, `"zh-Hant"`, and `"en"`.
@MainActor
@Observable
public final class AppLocalization {
    public static let shared = AppLocalization()

    public static let autoPreference = "auto"
    public static let supportedCodes = ["zh-Hans", "zh-HK", "zh-Hant", "en"]

    /// User preference (`"auto"` or one of `supportedCodes`).
    public var preference: String

    /// Effective resolved locale code (`"zh-Hans"`, `"zh-HK"`, `"zh-Hant"`, or `"en"`).
    public var languageCode: String

    private init() {
        let saved = UserDefaults.standard.string(forKey: AppPreferenceKeys.appLocale)
        let normalizedPref = Self.normalizePreference(saved)
        self.preference = normalizedPref
        if normalizedPref == Self.autoPreference {
            UserDefaults.standard.removeObject(forKey: "AppleLanguages")
            self.languageCode = Self.resolveSystemLanguage()
        } else {
            self.languageCode = normalizedPref
        }
    }

    public static func normalizePreference(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed.lowercased() != autoPreference else {
            return autoPreference
        }
        return normalize(trimmed)
    }

    public static func normalize(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return "zh-Hans"
        }
        switch trimmed {
        case "zh-Hans", "zh-CN", "zh-SG":
            return "zh-Hans"
        case "zh-HK", "zh-MO", "zh-Hant-HK", "zh-Hant-MO":
            return "zh-HK"
        case "zh-Hant", "zh-TW", "zh-Hant-TW":
            return "zh-Hant"
        case "en", "en-US", "en-GB":
            return "en"
        default:
            return supportedCodes.contains(trimmed) ? trimmed : "zh-Hans"
        }
    }

    /// Resolves the device's preferred language from system settings without reading stale in-app overrides.
    public static func resolveSystemLanguage() -> String {
        let preferred = Locale.preferredLanguages
        for entry in preferred {
            let lower = entry.lowercased()
            if lower.hasPrefix("zh-hans") || lower.hasPrefix("zh-cn") || lower.hasPrefix("zh-sg") {
                return "zh-Hans"
            }
            if lower.hasPrefix("zh-hk") || lower.hasPrefix("zh-hant-hk") || lower.hasPrefix("zh-mo") || lower.hasPrefix("zh-hant-mo") {
                return "zh-HK"
            }
            if lower.hasPrefix("zh-hant") || lower.hasPrefix("zh-tw") {
                return "zh-Hant"
            }
            if lower.hasPrefix("en") {
                return "en"
            }
        }
        return "zh-Hans"
    }

    public func setPreference(_ raw: String) {
        let normalizedPref = Self.normalizePreference(raw)
        preference = normalizedPref
        UserDefaults.standard.set(normalizedPref, forKey: AppPreferenceKeys.appLocale)
        if normalizedPref == Self.autoPreference {
            UserDefaults.standard.removeObject(forKey: "AppleLanguages")
            languageCode = Self.resolveSystemLanguage()
        } else {
            languageCode = normalizedPref
            UserDefaults.standard.set([normalizedPref], forKey: "AppleLanguages")
        }
    }

    public func setLanguage(_ code: String) {
        setPreference(code)
    }

    public var locale: Locale {
        Locale(identifier: languageCode)
    }

    public func shortLabel(for code: String) -> String {
        switch Self.normalize(code) {
        case "zh-Hans": return "简体中文"
        case "zh-HK": return "繁體中文（香港）"
        case "zh-Hant": return "繁體中文（台灣）"
        case "en": return "English"
        default: return "简体中文"
        }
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
