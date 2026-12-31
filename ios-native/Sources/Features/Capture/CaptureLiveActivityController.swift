import ActivityKit
import Foundation

/// Drives Dynamic Island & Lock Screen Live Activity updates during multi-page capture recognition.
@MainActor
final class CaptureLiveActivityController {
    static let shared = CaptureLiveActivityController()

    private var currentActivity: Activity<CaptureActivityAttributes>?

    private init() {}

    func start(totalPages: Int, title: String = "正在识别试卷") {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        guard totalPages > 0 else { return }

        // End any stale activity before creating a new session.
        if currentActivity != nil {
            end(statusText: "已开启新任务")
        }

        let attributes = CaptureActivityAttributes(
            title: title,
            startedAt: Date()
        )
        let state = CaptureActivityAttributes.ContentState(
            completedPages: 0,
            totalPages: totalPages,
            statusText: "准备分析版面…",
            progress: 0.02
        )

        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(300))
        do {
            currentActivity = try Activity<CaptureActivityAttributes>.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
        } catch {
            // Gracefully ignore when Live Activities are unavailable (e.g., Simulator restrictions).
            currentActivity = nil
        }
    }

    func update(completedPages: Int, totalPages: Int, statusText: String) {
        guard let activity = currentActivity else { return }
        let safeTotal = max(1, totalPages)
        let clampedCompleted = min(max(0, completedPages), safeTotal)
        let progress = min(max(Double(clampedCompleted) / Double(safeTotal), 0.02), 1.0)

        let state = CaptureActivityAttributes.ContentState(
            completedPages: clampedCompleted,
            totalPages: safeTotal,
            statusText: statusText,
            progress: progress
        )
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(180))
        Task {
            await activity.update(content)
        }
    }

    func finish(totalPages: Int, statusText: String = "识别完成，等待审校") {
        guard let activity = currentActivity else { return }
        currentActivity = nil
        let safeTotal = max(1, totalPages)
        let state = CaptureActivityAttributes.ContentState(
            completedPages: safeTotal,
            totalPages: safeTotal,
            statusText: statusText,
            progress: 1.0
        )
        let content = ActivityContent(state: state, staleDate: nil)
        Task {
            await activity.end(content, dismissalPolicy: .after(Date().addingTimeInterval(10)))
        }
    }

    func end(statusText: String = "已结束") {
        guard let activity = currentActivity else { return }
        currentActivity = nil
        let previous = activity.content.state
        let state = CaptureActivityAttributes.ContentState(
            completedPages: previous.completedPages,
            totalPages: previous.totalPages,
            statusText: statusText,
            progress: previous.progress
        )
        let content = ActivityContent(state: state, staleDate: nil)
        Task {
            await activity.end(content, dismissalPolicy: .immediate)
        }
    }
}
