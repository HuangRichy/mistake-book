import SwiftUI

@main
struct MistakeBookNativeApp: App {
    @State private var router = AppRouter()
    @State private var core = MistakeCoreService.shared
    @State private var localization = AppLocalization.shared

    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(AppPreferenceKeys.appearanceMode) private var appearanceMode: String = "system"

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environment(router)
                .environment(core)
                .environment(localization)
                .preferredColorScheme(resolvedColorScheme)
                .environment(\.locale, localization.locale)
                .tint(QuietGlassTokens.Colors.accent)
                .onOpenURL { url in
                    handleIncomingURL(url)
                }
                .onAppear {
                    localization.refreshSystemLanguageIfNeeded()
                    if router.pendingRestoreURL == nil,
                       core.hasPendingLegacyRestore,
                       let legacyURL = core.pendingLegacyRestoreURL {
                        router.pendingRestoreURL = legacyURL
                    }
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active {
                        localization.refreshSystemLanguageIfNeeded()
                    }
                }
                .task {
                    await IosSignerService.shared.runSilentLaunchUpdateCheckIfNeeded()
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
