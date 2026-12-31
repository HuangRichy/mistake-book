import SwiftUI

@main
struct MistakeBookNativeApp: App {
    @State private var router = AppRouter()
    @State private var core = MistakeCoreService.shared

    @AppStorage("appearanceMode") private var appearanceMode: String = "system"
    @AppStorage("appLanguage") private var appLanguage: String = "auto"

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environment(router)
                .environment(core)
                .preferredColorScheme(resolvedColorScheme)
                .environment(\.locale, resolvedLocale)
                .tint(QuietGlassColors.accentBlue)
                .onOpenURL { url in
                    handleIncomingURL(url)
                }
                .onAppear {
                    if router.pendingRestoreURL == nil,
                       core.hasPendingLegacyRestore,
                       let legacyURL = core.pendingLegacyRestoreURL {
                        router.pendingRestoreURL = legacyURL
                    }
                }
        }
    }

    private var resolvedColorScheme: ColorScheme? {
        switch appearanceMode {
        case "light":
            return .light
        case "dark":
            return .dark
        default:
            return nil
        }
    }

    private var resolvedLocale: Locale {
        switch appLanguage {
        case "zh-Hans", "zh-CN":
            return Locale(identifier: "zh-Hans")
        case "zh-HK":
            return Locale(identifier: "zh-HK")
        case "zh-Hant", "zh-TW":
            return Locale(identifier: "zh-Hant")
        case "en", "en-US":
            return Locale(identifier: "en")
        default:
            return Locale.autoupdatingCurrent
        }
    }

    private func handleIncomingURL(_ url: URL) {
        guard url.pathExtension.lowercased() == "zip" else { return }
        let fm = FileManager.default
        let isScoped = url.startAccessingSecurityScopedResource()
        defer {
            if isScoped {
                url.stopAccessingSecurityScopedResource()
            }
        }

        let stagingDir = fm.temporaryDirectory.appendingPathComponent("IncomingBackup", isDirectory: true)
        try? fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        let stagedURL = stagingDir.appendingPathComponent(url.lastPathComponent)

        do {
            if fm.fileExists(atPath: stagedURL.path) {
                try fm.removeItem(at: stagedURL)
            }
            try fm.copyItem(at: url, to: stagedURL)
            router.pendingRestoreURL = stagedURL
        } catch {
            // Fallback to original URL if direct read works
            router.pendingRestoreURL = url
        }
    }
}
