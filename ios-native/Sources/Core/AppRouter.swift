import Foundation
import Observation

/// Centralized navigation state shared across Capture, Library, Print, and Settings.
@MainActor
@Observable
public final class AppRouter {
    public enum MainTab: String, CaseIterable, Hashable, Identifiable {
        case capture
        case library
        case settings

        public var id: String { rawValue }
    }

    public enum SettingsDestination: String, Hashable {
        case appearance
        case printExport
        case aiModels
        case sync
        case backup
        case signing
        case diagnostics
    }

    public var selectedTab: MainTab = .capture
    public var printQuestionIds: [String] = []
    public var isPrintWorkbenchPresented: Bool = false
    public var pendingRestoreURL: URL? = nil
    public var pendingSettingsDestination: SettingsDestination? = nil
    public var captureDraftCount: Int = 0

    public init() {}

    public func openPrintPreview(questionIds: [String]) {
        guard !questionIds.isEmpty else { return }
        printQuestionIds = questionIds
        isPrintWorkbenchPresented = true
    }

    public func openSettings(section: SettingsDestination? = nil) {
        pendingSettingsDestination = section
        selectedTab = .settings
    }
}
