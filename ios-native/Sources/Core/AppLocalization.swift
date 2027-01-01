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
        // Purge any stale in-app override from earlier builds so `Locale.preferredLanguages` reflects the OS.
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
        return matchSupportedCode(trimmed) ?? "zh-Hans"
    }

    /// Reads the OS-level preferred language list first (unaffected by stale per-app defaults),
    /// followed by `Locale.preferredLanguages`, `Bundle.main.preferredLocalizations`, and `Locale.autoupdatingCurrent`.
    public static func systemPreferredLanguageIdentifiers() -> [String] {
        var candidates: [String] = []
        var seen = Set<String>()

        func appendUnique(_ raw: String?) {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else { return }
            let key = trimmed.lowercased()
            if seen.insert(key).inserted {
                candidates.append(trimmed)
            }
        }

        if let globalList = CFPreferencesCopyValue(
            "AppleLanguages" as CFString,
            kCFPreferencesAnyApplication,
            kCFPreferencesCurrentUser,
            kCFPreferencesAnyHost
        ) as? [String] {
            for entry in globalList {
                appendUnique(entry)
            }
        }
        for entry in Locale.preferredLanguages {
            appendUnique(entry)
        }
        for entry in Bundle.main.preferredLocalizations {
            appendUnique(entry)
        }
        appendUnique(Locale.autoupdatingCurrent.identifier)
        return candidates
    }

    private static func matchSupportedCode(_ raw: String) -> String? {
        let normalized = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        let subtags = normalized.split(separator: "-").map(String.init)
        guard let primary = subtags.first else { return nil }

        if primary == "zh" || primary == "cmn" || primary == "yue" {
            let tagSet = Set(subtags.dropFirst())
            if tagSet.contains("hans") || tagSet.contains("cn") || tagSet.contains("sg") {
                return "zh-Hans"
            }
            if tagSet.contains("hk") || tagSet.contains("mo") {
                return "zh-HK"
            }
            if tagSet.contains("hant") || tagSet.contains("tw") {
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

    /// Resolves the device's preferred language from OS settings without ever falling through
    /// from `zh-Hans-CN` / `zh-CN` into `zh-Hant` / `zh-TW`.
    public static func resolveSystemLanguage(
        from candidates: [String]? = nil
    ) -> String {
        let list = candidates ?? systemPreferredLanguageIdentifiers()
        for entry in list {
            if let matched = matchSupportedCode(entry) {
                return matched
            }
        }
        return "zh-Hans"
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
