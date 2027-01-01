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
        // Purge any stale per-app `"AppleLanguages"` override written by earlier builds
        // so `Locale.preferredLanguages` strictly reflects iOS System Settings.
        UserDefaults.standard.removeObject(forKey: "AppleLanguages")
        let saved = UserDefaults.standard.string(forKey: AppPreferenceKeys.appLocale)
        let normalizedPref = Self.normalizePreference(saved)
        self.preference = normalizedPref
        if normalizedPref == Self.autoPreference {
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
        return matchSupportedCode(trimmed) ?? "en"
    }

    /// Reads strictly from `Locale.preferredLanguages` (in user-configured OS priority order),
    /// only falling back to `Locale.autoupdatingCurrent.identifier` when `preferredLanguages` is empty.
    /// Intentionally avoids `CFPreferencesCopyValue` and `Bundle.main.preferredLocalizations`
    /// because sandboxed `knownRegions` ordering can return `zh-Hant` ahead of `zh-Hans`.
    public static func systemPreferredLanguageIdentifiers() -> [String] {
        let preferred = Locale.preferredLanguages
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !preferred.isEmpty {
            return preferred
        }
        let fallback = Locale.autoupdatingCurrent.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        return fallback.isEmpty ? [] : [fallback]
    }

    /// Maps a single BCP-47 / ICU locale identifier to one of `supportedCodes`, or `nil` if unsupported.
    public static func matchSupportedCode(_ raw: String) -> String? {
        let withoutKeywords = raw.split(separator: "@", maxSplits: 1).first.map(String.init) ?? raw
        let normalized = withoutKeywords
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        let subtags = normalized.split(separator: "-").map(String.init)
        guard let primary = subtags.first else { return nil }

        if primary == "zh" || primary == "cmn" || primary == "yue" {
            let tagSet = Set(subtags.dropFirst())
            // Explicit script always wins over region (e.g. `zh-Hans-TW`, `zh-Hans-US`, `zh-Hans-JP`).
            if tagSet.contains("hans") {
                return "zh-Hans"
            }
            if tagSet.contains("hant") {
                if tagSet.contains("hk") || tagSet.contains("mo") {
                    return "zh-HK"
                }
                return "zh-Hant"
            }
            // No explicit script subtag: resolve by region / primary language.
            if tagSet.contains("cn") || tagSet.contains("sg") {
                return "zh-Hans"
            }
            if tagSet.contains("hk") || tagSet.contains("mo") {
                return "zh-HK"
            }
            if tagSet.contains("tw") {
                return "zh-Hant"
            }
            if primary == "yue" {
                return "zh-HK"
            }
            return "zh-Hans"
        }

        if primary == "en" {
            return "en"
        }
        return nil
    }

    /// Resolves the device's preferred language in strict BCP-47 priority order.
    /// Defaults to `"en"` when none of the candidate identifiers match Chinese or English.
    public static func resolveSystemLanguage(
        from candidates: [String]? = nil
    ) -> String {
        let list = candidates ?? systemPreferredLanguageIdentifiers()
        for entry in list {
            if let matched = matchSupportedCode(entry) {
                return matched
            }
        }
        return "en"
    }

    public func refreshSystemLanguageIfNeeded() {
        guard preference == Self.autoPreference else { return }
        let resolved = Self.resolveSystemLanguage()
        if languageCode != resolved {
            languageCode = resolved
        }
    }

    public func setPreference(_ raw: String) {
        let normalizedPref = Self.normalizePreference(raw)
        preference = normalizedPref
        UserDefaults.standard.set(normalizedPref, forKey: AppPreferenceKeys.appLocale)
        // Never write `"AppleLanguages"` so in-app switching never pollutes `Locale.preferredLanguages`.
        UserDefaults.standard.removeObject(forKey: "AppleLanguages")
        if normalizedPref == Self.autoPreference {
            languageCode = Self.resolveSystemLanguage()
        } else {
            languageCode = normalizedPref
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
        default: return "English"
        }
    }

    public func t(_ key: String) -> String {
        // Touch `languageCode` so SwiftUI `@Observable` tracks language changes everywhere.
        let code = Self.normalize(languageCode)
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
        let canonical = Self.normalize(languageCode)
        if let path = Bundle.main.path(forResource: canonical, ofType: "lproj"),
           let bundle = Bundle(path: path) {
            return bundle
        }
        if canonical != "zh-Hans",
           let zhHansPath = Bundle.main.path(forResource: "zh-Hans", ofType: "lproj"),
           let zhHansBundle = Bundle(path: zhHansPath) {
            return zhHansBundle
        }
        return Bundle.main
    }
}
