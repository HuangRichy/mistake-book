import Foundation
#if canImport(ActivityKit)
import ActivityKit

/// 批量拍题识图实时活动共享属性模型（主 App 与 MistakeBookLiveActivity Widget Extension 共用）。
@available(iOS 16.1, *)
public struct CaptureActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var completedPages: Int
        public var totalPages: Int
        public var recognizedCount: Int
        /// "running" | "completed" | "failed"
        public var status: String
        public var summaryText: String

        public init(
            completedPages: Int,
            totalPages: Int,
            recognizedCount: Int,
            status: String,
            summaryText: String
        ) {
            self.completedPages = completedPages
            self.totalPages = totalPages
            self.recognizedCount = recognizedCount
            self.status = status
            self.summaryText = summaryText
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
