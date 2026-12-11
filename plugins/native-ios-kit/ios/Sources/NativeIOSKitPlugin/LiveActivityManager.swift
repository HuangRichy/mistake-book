import Foundation
import UIKit
import UserNotifications
import Capacitor
#if canImport(ActivityKit)
import ActivityKit
#endif

/// 捕获降级本地通知点击事件并转发至拍题页深链，同时保留已有代理链（不破坏其他通知插件）。
private final class CaptureNotificationDelegate: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let notificationIdPrefix = "com.local.mistakebook.capture."
    static let deepLinkKey = "deepLink"
    static let captureDeepLink = "mistakebook://capture"

    private let lock = NSLock()
    private weak var previousDelegate: UNUserNotificationCenterDelegate?
    private var onOpenCapture: (@Sendable (String) -> Void)?

    func installIfNeeded(onOpenCapture: @escaping @Sendable (String) -> Void) {
        lock.lock()
        self.onOpenCapture = onOpenCapture
        let center = UNUserNotificationCenter.current()
        if center.delegate !== self {
            if let existing = center.delegate, existing !== self {
                previousDelegate = existing
            }
            center.delegate = self
        }
        lock.unlock()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if notification.request.identifier.hasPrefix(Self.notificationIdPrefix) {
            completionHandler([.banner, .sound])
            return
        }
        lock.lock()
        let fallback = previousDelegate
        lock.unlock()
        if let fallback, fallback.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
            fallback.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
        } else {
            completionHandler([.banner, .sound])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let req = response.notification.request
        let link = req.content.userInfo[Self.deepLinkKey] as? String
        if req.identifier.hasPrefix(Self.notificationIdPrefix) || link == Self.captureDeepLink {
            lock.lock()
            let callback = onOpenCapture
            lock.unlock()
            callback?("notification")
            completionHandler()
            return
        }
        lock.lock()
        let fallback = previousDelegate
        lock.unlock()
        if let fallback, fallback.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
            fallback.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
        } else {
            completionHandler()
        }
    }
}

/// 原生实时活动多语言默认文案与模板（支持 `{completed}` / `{total}` / `{count}` 占位符）。
struct NativeLiveActivityLocaleStrings: Sendable {
    var defaultSingleTitle: String = "错题识图"
    var defaultBatchTitle: String = "批量错题识图"
    var runningSingleSummary: String = "正在识别题目…"
    var runningBatchSummary: String = "正在后台识别 {completed}/{total} 页…"
    var progressSummary: String = "已处理 {completed}/{total} 页"
    var completedSummary: String = "已完成 {completed}/{total} 页，共 {count} 道错题"
    var failedSummary: String = "识别未完成，点按返回查看"
    var endedSummary: String = "已结束识图"
    var badgeCompleted: String = "已完成"
    var badgeFailed: String = "需处理"
    var badgePages: String = "{completed}/{total} 页"
    var compactCount: String = "{count}题"
    var lockScreenCount: String = "已识别 {count} 题"
    var expandedCount: String = "已识别 {count} 道错题"

    func format(_ template: String, completed: Int = 0, total: Int = 0, count: Int = 0) -> String {
        template
            .replacingOccurrences(of: "{completed}", with: String(completed))
            .replacingOccurrences(of: "{total}", with: String(total))
            .replacingOccurrences(of: "{count}", with: String(count))
    }
}

/// iOS 拍题识图实时活动管理器：
/// - iOS 16.2+ 且已开启实时活动时，驱动灵动岛与刘海屏锁屏实时卡片；
/// - 识图完成且 App 在后台时，通过 `AlertConfiguration` 触发灵动岛展开大弹窗 / 刘海屏顶部系统横幅；
/// - 低版本系统或关闭实时活动权限时，自动降级为 `UNUserNotificationCenter` 本地通知横幅（点击跳回拍题页）。
@MainActor
final class CaptureLiveActivityController {
    static let shared = CaptureLiveActivityController()

    private static let staleWindowSeconds: TimeInterval = 15 * 60
    private static let completedAlertKeepSeconds: TimeInterval = 25
    private static let completedForegroundKeepSeconds: TimeInterval = 6

    private let notificationDelegate = CaptureNotificationDelegate()
    private var activeActivityBox: Any?
    private var notificationFallbackActive = false
    private var localeStrings = NativeLiveActivityLocaleStrings()

    private init() {}

    func applyLocaleStrings(_ strings: NativeLiveActivityLocaleStrings) {
        self.localeStrings = strings
    }

    func bindDeepLinkHandler(_ handler: @escaping @Sendable (String) -> Void) {
        notificationDelegate.installIfNeeded(onOpenCapture: handler)
    }

    #if canImport(ActivityKit)
    @available(iOS 16.1, *)
    private func makeContentState(
        completedPages: Int,
        totalPages: Int,
        recognizedCount: Int,
        status: String,
        summaryText: String
    ) -> CaptureActivityAttributes.ContentState {
        let badge: String
        let compact: String
        if status == "completed" {
            badge = localeStrings.badgeCompleted
            compact = localeStrings.format(localeStrings.compactCount, count: recognizedCount)
        } else if status == "failed" {
            badge = localeStrings.badgeFailed
            compact = "\(completedPages)/\(totalPages)"
        } else {
            badge = localeStrings.format(
                localeStrings.badgePages,
                completed: completedPages,
                total: totalPages
            )
            compact = "\(completedPages)/\(totalPages)"
        }

        return CaptureActivityAttributes.ContentState(
            completedPages: completedPages,
            totalPages: totalPages,
            recognizedCount: recognizedCount,
            status: status,
            summaryText: summaryText,
            statusBadgeText: badge,
            compactProgressText: compact,
            lockScreenCountText: localeStrings.format(localeStrings.lockScreenCount, count: recognizedCount),
            expandedCountText: localeStrings.format(localeStrings.expandedCount, count: recognizedCount)
        )
    }
    #endif

    func start(totalPages: Int, title: String) async -> [String: Any] {
        let safeTotal = max(1, totalPages)
        let resolvedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (safeTotal > 1 ? localeStrings.defaultBatchTitle : localeStrings.defaultSingleTitle)
            : title.trimmingCharacters(in: .whitespacesAndNewlines)

        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            // 先清理可能残留的旧实时活动，避免灵动岛重复叠加
            await endAllActiveLiveActivities(immediate: true)

            let authInfo = ActivityAuthorizationInfo()
            if authInfo.areActivitiesEnabled {
                let attributes = CaptureActivityAttributes(title: resolvedTitle, startedAt: Date())
                let initialSummary = safeTotal > 1
                    ? localeStrings.format(localeStrings.runningBatchSummary, completed: 0, total: safeTotal)
                    : localeStrings.runningSingleSummary
                let initialState = makeContentState(
                    completedPages: 0,
                    totalPages: safeTotal,
                    recognizedCount: 0,
                    status: "running",
                    summaryText: initialSummary
                )
                let content = ActivityContent(
                    state: initialState,
                    staleDate: Date().addingTimeInterval(Self.staleWindowSeconds)
                )
                do {
                    let activity = try Activity<CaptureActivityAttributes>.request(
                        attributes: attributes,
                        content: content,
                        pushType: nil
                    )
                    activeActivityBox = activity
                    notificationFallbackActive = false
                    return [
                        "started": true,
                        "mode": "live_activity",
                        "activityId": activity.id
                    ]
                } catch {
                    // 实时活动启动失败（例如达到系统并发上限或权限受限），自动降级为本地通知
                }
            }
        }
        #endif

        notificationFallbackActive = true
        await requestNotificationPermissionQuietly()
        return [
            "started": true,
            "mode": "notification_fallback"
        ]
    }

    func update(
        completedPages: Int,
        totalPages: Int,
        recognizedCount: Int,
        status: String,
        summaryText: String
    ) async -> [String: Any] {
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            let safeTotal = max(1, totalPages)
            let safeCompleted = min(max(0, completedPages), safeTotal)
            let safeRecognized = max(0, recognizedCount)
            let safeStatus = normalizeStatus(status)
            let safeSummary = summaryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? localeStrings.format(
                    localeStrings.progressSummary,
                    completed: safeCompleted,
                    total: safeTotal,
                    count: safeRecognized
                )
                : summaryText.trimmingCharacters(in: .whitespacesAndNewlines)

            if let activity = resolveCurrentActivity() {
                let nextState = makeContentState(
                    completedPages: safeCompleted,
                    totalPages: safeTotal,
                    recognizedCount: safeRecognized,
                    status: safeStatus,
                    summaryText: safeSummary
                )
                let content = ActivityContent(
                    state: nextState,
                    staleDate: Date().addingTimeInterval(Self.staleWindowSeconds)
                )
                await activity.update(content)
                return ["updated": true]
            }
        }
        #endif

        return ["updated": false]
    }

    func end(
        completedPages: Int,
        totalPages: Int,
        recognizedCount: Int,
        status: String,
        alertTitle: String?,
        alertBody: String?
    ) async -> [String: Any] {
        let safeTotal = max(1, totalPages)
        let safeCompleted = min(max(0, completedPages), safeTotal)
        let safeRecognized = max(0, recognizedCount)
        let safeStatus = normalizeStatus(status)
        let trimmedAlertTitle = alertTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedAlertBody = alertBody?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let isInBackground = UIApplication.shared.applicationState != .active
        let shouldPresentAlert = isInBackground
            && (safeStatus == "completed" || safeStatus == "failed")
            && !trimmedAlertTitle.isEmpty

        let finalSummary: String
        if !trimmedAlertBody.isEmpty {
            finalSummary = trimmedAlertBody
        } else if safeStatus == "completed" {
            finalSummary = localeStrings.format(
                localeStrings.completedSummary,
                completed: safeCompleted,
                total: safeTotal,
                count: safeRecognized
            )
        } else if safeStatus == "failed" {
            finalSummary = localeStrings.failedSummary
        } else {
            finalSummary = localeStrings.endedSummary
        }

        var endedLiveActivity = false
        var endedActivityId: String?
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            if let activity = resolveCurrentActivity() {
                endedActivityId = activity.id
                let finalState = makeContentState(
                    completedPages: safeCompleted,
                    totalPages: safeTotal,
                    recognizedCount: safeRecognized,
                    status: safeStatus,
                    summaryText: finalSummary
                )
                let finalContent = ActivityContent(state: finalState, staleDate: nil)

                if shouldPresentAlert {
                    let alertConfig = AlertConfiguration(
                        title: LocalizedStringResource(stringLiteral: trimmedAlertTitle),
                        body: LocalizedStringResource(stringLiteral: trimmedAlertBody.isEmpty ? finalSummary : trimmedAlertBody),
                        sound: .default
                    )
                    // 先以 AlertConfiguration 触发灵动岛大弹窗 / 刘海屏顶部横幅，再按保留策略收起
                    await activity.update(finalContent, alertConfiguration: alertConfig)
                    await activity.end(
                        finalContent,
                        dismissalPolicy: .after(Date().addingTimeInterval(Self.completedAlertKeepSeconds))
                    )
                } else if safeStatus == "completed" {
                    await activity.end(
                        finalContent,
                        dismissalPolicy: .after(Date().addingTimeInterval(Self.completedForegroundKeepSeconds))
                    )
                } else {
                    await activity.end(finalContent, dismissalPolicy: .immediate)
                }
                endedLiveActivity = true
                activeActivityBox = nil
            }
            // 兜底收尾任何其他残留活动（绝不覆盖刚刚按保留策略结束的活动）
            await endAllActiveLiveActivities(immediate: true, excludingId: endedActivityId)
        }
        #endif

        var deliveredFallbackNotification = false
        if !endedLiveActivity && shouldPresentAlert {
            deliveredFallbackNotification = await deliverFallbackLocalNotification(
                title: trimmedAlertTitle,
                body: trimmedAlertBody.isEmpty ? finalSummary : trimmedAlertBody
            )
        }
        notificationFallbackActive = false

        return [
            "ended": true,
            "mode": endedLiveActivity ? "live_activity" : (deliveredFallbackNotification ? "notification_fallback" : "none"),
            "alertTriggered": shouldPresentAlert && (endedLiveActivity || deliveredFallbackNotification)
        ]
    }

    private func normalizeStatus(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "completed":
            return "completed"
        case "failed":
            return "failed"
        default:
            return "running"
        }
    }

    #if canImport(ActivityKit)
    @available(iOS 16.2, *)
    private func resolveCurrentActivity() -> Activity<CaptureActivityAttributes>? {
        if let boxed = activeActivityBox as? Activity<CaptureActivityAttributes>,
           boxed.activityState == .active || boxed.activityState == .stale {
            return boxed
        }
        if let existing = Activity<CaptureActivityAttributes>.activities.first(where: {
            $0.activityState == .active || $0.activityState == .stale
        }) {
            activeActivityBox = existing
            return existing
        }
        activeActivityBox = nil
        return nil
    }

    @available(iOS 16.2, *)
    private func endAllActiveLiveActivities(immediate: Bool, excludingId: String? = nil) async {
        activeActivityBox = nil
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .default
        for activity in Activity<CaptureActivityAttributes>.activities {
            if let excludingId, activity.id == excludingId {
                continue
            }
            if activity.activityState == .active || activity.activityState == .stale {
                await activity.end(nil, dismissalPolicy: policy)
            }
        }
    }
    #endif

    private func requestNotificationPermissionQuietly() async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
    }

    private func deliverFallbackLocalNotification(title: String, body: String) async -> Bool {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        let authorized: Bool
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            authorized = true
        case .notDetermined:
            authorized = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        default:
            authorized = false
        }
        guard authorized else { return false }

        let identifier = "\(CaptureNotificationDelegate.notificationIdPrefix)done"
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.userInfo = [
            CaptureNotificationDelegate.deepLinkKey: CaptureNotificationDelegate.captureDeepLink
        ]

        let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        do {
            try await center.add(request)
            return true
        } catch {
            return false
        }
    }
}

// MARK: - Capacitor Plugin Methods & DeepLink Routing

extension NativeIOSKitPlugin {
    @MainActor
    func handleIncomingCaptureDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "mistakebook",
              url.host?.lowercased() == "capture" else {
            return
        }
        notifyListeners(
            "captureDeepLinkOpened",
            data: [
                "url": url.absoluteString,
                "source": "url_scheme"
            ],
            retainUntilConsumed: true
        )
    }

    @MainActor
    func emitCaptureDeepLinkFromNotification() {
        notifyListeners(
            "captureDeepLinkOpened",
            data: [
                "url": "mistakebook://capture",
                "source": "notification"
            ],
            retainUntilConsumed: true
        )
    }

    @objc public func startCaptureLiveActivity(_ call: CAPPluginCall) {
        let totalPages = call.getInt("totalPages") ?? 1
        let title = call.getString("title") ?? ""
        Task { @MainActor in
            let res = await CaptureLiveActivityController.shared.start(
                totalPages: totalPages,
                title: title
            )
            call.resolve(res)
        }
    }

    @objc public func updateCaptureLiveActivity(_ call: CAPPluginCall) {
        let completedPages = call.getInt("completedPages") ?? 0
        let totalPages = call.getInt("totalPages") ?? 1
        let recognizedCount = call.getInt("recognizedCount") ?? 0
        let status = call.getString("status") ?? "running"
        let summaryText = call.getString("summaryText") ?? ""
        Task { @MainActor in
            let res = await CaptureLiveActivityController.shared.update(
                completedPages: completedPages,
                totalPages: totalPages,
                recognizedCount: recognizedCount,
                status: status,
                summaryText: summaryText
            )
            call.resolve(res)
        }
    }

    @objc public func endCaptureLiveActivity(_ call: CAPPluginCall) {
        let completedPages = call.getInt("completedPages") ?? 0
        let totalPages = call.getInt("totalPages") ?? 1
        let recognizedCount = call.getInt("recognizedCount") ?? 0
        let status = call.getString("status") ?? "completed"
        let alertTitle = call.getString("alertTitle")
        let alertBody = call.getString("alertBody")
        Task { @MainActor in
            let res = await CaptureLiveActivityController.shared.end(
                completedPages: completedPages,
                totalPages: totalPages,
                recognizedCount: recognizedCount,
                status: status,
                alertTitle: alertTitle,
                alertBody: alertBody
            )
            call.resolve(res)
        }
    }
}
