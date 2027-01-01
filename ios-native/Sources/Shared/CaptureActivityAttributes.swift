import Foundation
#if canImport(ActivityKit)
import ActivityKit

/// Shared Live Activity attribute model compiled into both `MistakeBookNative`
/// and `CaptureLiveActivityExtension`.
public struct CaptureActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var completedPages: Int
        public var totalPages: Int
        public var statusText: String
        public var progress: Double

        public init(
            completedPages: Int,
            totalPages: Int,
            statusText: String,
            progress: Double
        ) {
            self.completedPages = completedPages
            self.totalPages = totalPages
            self.statusText = statusText
            self.progress = progress
        }
    }

    public var title: String
    public var startedAt: Date

    public init(title: String, startedAt: Date = Date()) {
        self.title = title
        self.startedAt = startedAt
    }
}
#endif
