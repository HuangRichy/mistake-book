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
    private var previousDelegate: UNUserNotificationCenterDelegate?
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
    private static let maxTitleOrBadgeChars = 64
    private static let maxSummaryChars = 160

    @MainActor
    private final class OperationGate {
        private var isCompleted = false
        private var continuation: CheckedContinuation<Void, Never>?

        func wait() async {
            guard !isCompleted else { return }
            await withCheckedContinuation { cont in
                if isCompleted {
                    cont.resume()
                } else {
                    continuation = cont
                }
            }
        }

        func complete() {
            guard !isCompleted else { return }
            isCompleted = true
            let cont = continuation
            continuation = nil
            cont?.resume()
        }
    }

    private struct LastActivityState {
        var completedPages: Int
        var totalPages: Int
        var recognizedCount: Int
        var status: String
        var summaryText: String
        var usedDefaultSummary: Bool
    }

    private let notificationDelegate = CaptureNotificationDelegate()
    private var activeActivityBox: Any?
    private var notificationFallbackActive = false
    private var localeStrings = NativeLiveActivityLocaleStrings()
    private var sessionEpoch: UInt64 = 0
    private var lastOperationTask: Task<Void, Never>?
    private var lastKnownState: LastActivityState?

    private init() {}

    private static func clamped(_ text: String, maxChars: Int) -> String {
        guard maxChars > 0, text.count > maxChars else { return text }
        if maxChars == 1 {
            return String(text.prefix(1))
        }
        return String(text.prefix(maxChars - 1)) + "…"
    }

    private func enqueueOperation<T>(
        _ operation: @MainActor () async -> T
    ) async -> T {
        let previousTask = lastOperationTask
        let gate = OperationGate()
        let currentTask = Task<Void, Never> { @MainActor in
            await gate.wait()
        }
        lastOperationTask = currentTask
        await previousTask?.value
        defer {
            gate.complete()
            if lastOperationTask == currentTask {
                lastOperationTask = nil
            }
        }
        return await operation()
    }

    func applyLocaleStrings(_ strings: NativeLiveActivityLocaleStrings) {
        self.localeStrings = strings
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *),
           let state = self.lastKnownState,
           self.resolveCurrentActivity() != nil {
            Task { @MainActor [weak self] in
                guard let self else { return }
                _ = await self.update(
                    completedPages: state.completedPages,
                    totalPages: state.totalPages,
                    recognizedCount: state.recognizedCount,
                    status: state.status,
                    summaryText: state.usedDefaultSummary ? "" : state.summaryText
                )
            }
        }
        #endif
    }

    func endAllOrphanedActivities() async {
        sessionEpoch &+= 1
        await enqueueOperation {
            self.notificationFallbackActive = false
            self.lastKnownState = nil
            #if canImport(ActivityKit)
            if #available(iOS 16.2, *) {
                await self.endAllActiveLiveActivities(immediate: true)
            }
            #endif
        }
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
            summaryText: Self.clamped(summaryText, maxChars: Self.maxSummaryChars),
            statusBadgeText: Self.clamped(badge, maxChars: Self.maxTitleOrBadgeChars),
            compactProgressText: Self.clamped(compact, maxChars: Self.maxTitleOrBadgeChars),
            lockScreenCountText: Self.clamped(
                localeStrings.format(localeStrings.lockScreenCount, count: recognizedCount),
                maxChars: Self.maxTitleOrBadgeChars
            ),
            expandedCountText: Self.clamped(
                localeStrings.format(localeStrings.expandedCount, count: recognizedCount),
                maxChars: Self.maxTitleOrBadgeChars
            )
        )
    }
    #endif

    func start(totalPages: Int, title: String) async -> [String: Any] {
        sessionEpoch &+= 1
        let myEpoch = sessionEpoch
        return await enqueueOperation {
            guard self.sessionEpoch == myEpoch else {
                return ["started": false, "mode": "cancelled"]
            }

            let safeTotal = max(1, totalPages)
            let rawResolvedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? (safeTotal > 1 ? self.localeStrings.defaultBatchTitle : self.localeStrings.defaultSingleTitle)
                : title.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedTitle = Self.clamped(rawResolvedTitle, maxChars: Self.maxTitleOrBadgeChars)

            #if canImport(ActivityKit)
            if #available(iOS 16.2, *) {
                // 先清理可能残留的旧实时活动，避免灵动岛重复叠加
                await self.endAllActiveLiveActivities(immediate: true)
                guard self.sessionEpoch == myEpoch else {
                    return ["started": false, "mode": "cancelled"]
                }

                let authInfo = ActivityAuthorizationInfo()
                if authInfo.areActivitiesEnabled {
                    let attributes = CaptureActivityAttributes(title: resolvedTitle, startedAt: Date())
                    let initialSummary = safeTotal > 1
                        ? self.localeStrings.format(self.localeStrings.runningBatchSummary, completed: 0, total: safeTotal)
                        : self.localeStrings.runningSingleSummary
                    let initialState = self.makeContentState(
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
                        self.activeActivityBox = activity
                        self.notificationFallbackActive = false
                        self.lastKnownState = LastActivityState(
                            completedPages: 0,
                            totalPages: safeTotal,
                            recognizedCount: 0,
                            status: "running",
                            summaryText: initialSummary,
                            usedDefaultSummary: true
                        )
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

            self.lastKnownState = nil
            self.notificationFallbackActive = true
            await self.requestNotificationPermissionQuietly()
            return [
                "started": true,
                "mode": "notification_fallback"
            ]
        }
    }

    func update(
        completedPages: Int,
        totalPages: Int,
        recognizedCount: Int,
        status: String,
        summaryText: String
    ) async -> [String: Any] {
        return await enqueueOperation {
            #if canImport(ActivityKit)
            if #available(iOS 16.2, *) {
                let safeTotal = max(1, totalPages)
                let safeCompleted = min(max(0, completedPages), safeTotal)
                let safeRecognized = max(0, recognizedCount)
                let safeStatus = self.normalizeStatus(status)
                let trimmedSummary = summaryText.trimmingCharacters(in: .whitespacesAndNewlines)
                let usedDefaultSummary = trimmedSummary.isEmpty
                let safeSummary: String
                if usedDefaultSummary {
                    if safeCompleted == 0 && safeStatus == "running" {
                        safeSummary = safeTotal > 1
                            ? self.localeStrings.format(self.localeStrings.runningBatchSummary, completed: 0, total: safeTotal)
                            : self.localeStrings.runningSingleSummary
                    } else {
                        safeSummary = self.localeStrings.format(
                            self.localeStrings.progressSummary,
                            completed: safeCompleted,
                            total: safeTotal,
                            count: safeRecognized
                        )
                    }
                } else {
                    safeSummary = trimmedSummary
                }

                if let activity = self.resolveCurrentActivity() {
                    let nextState = self.makeContentState(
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
                    self.lastKnownState = LastActivityState(
                        completedPages: safeCompleted,
                        totalPages: safeTotal,
                        recognizedCount: safeRecognized,
                        status: safeStatus,
                        summaryText: safeSummary,
                        usedDefaultSummary: usedDefaultSummary
                    )
                    await activity.update(content)
                    return ["updated": true]
                }
            }
            #endif

            return ["updated": false]
        }
    }

    func end(
        completedPages: Int,
        totalPages: Int,
        recognizedCount: Int,
        status: String,
        alertTitle: String?,
        alertBody: String?
    ) async -> [String: Any] {
        sessionEpoch &+= 1
        return await enqueueOperation {
            let safeTotal = max(1, totalPages)
            let safeCompleted = min(max(0, completedPages), safeTotal)
            let safeRecognized = max(0, recognizedCount)
            let safeStatus = self.normalizeStatus(status)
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
                finalSummary = self.localeStrings.format(
                    self.localeStrings.completedSummary,
                    completed: safeCompleted,
                    total: safeTotal,
                    count: safeRecognized
                )
            } else if safeStatus == "failed" {
                finalSummary = self.localeStrings.failedSummary
            } else {
                finalSummary = self.localeStrings.endedSummary
            }

            var endedLiveActivity = false
            var endedActivityId: String?
            #if canImport(ActivityKit)
            if #available(iOS 16.2, *) {
                if let activity = self.resolveCurrentActivity() {
                    endedActivityId = activity.id
                    let finalState = self.makeContentState(
                        completedPages: safeCompleted,
                        totalPages: safeTotal,
                        recognizedCount: safeRecognized,
                        status: safeStatus,
                        summaryText: finalSummary
                    )
                    let finalContent = ActivityContent(state: finalState, staleDate: nil)

                    if shouldPresentAlert {
                        let alertConfig = AlertConfiguration(
                            title: LocalizedStringResource(stringLiteral: Self.clamped(trimmedAlertTitle, maxChars: Self.maxTitleOrBadgeChars)),
                            body: LocalizedStringResource(stringLiteral: Self.clamped(trimmedAlertBody.isEmpty ? finalSummary : trimmedAlertBody, maxChars: Self.maxSummaryChars)),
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
                    self.activeActivityBox = nil
                }
                // 兜底收尾任何其他残留活动（绝不覆盖刚刚按保留策略结束的活动）
                await self.endAllActiveLiveActivities(immediate: true, excludingId: endedActivityId)
            }
            #endif

            self.lastKnownState = nil
            var deliveredFallbackNotification = false
            if !endedLiveActivity && shouldPresentAlert {
                deliveredFallbackNotification = await self.deliverFallbackLocalNotification(
                    title: trimmedAlertTitle,
                    body: trimmedAlertBody.isEmpty ? finalSummary : trimmedAlertBody
                )
            }
            self.notificationFallbackActive = false

            return [
                "ended": true,
                "mode": endedLiveActivity ? "live_activity" : (deliveredFallbackNotification ? "notification_fallback" : "none"),
                "alertTriggered": shouldPresentAlert && (endedLiveActivity || deliveredFallbackNotification)
            ]
        }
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
            if activity.activityState != .dismissed {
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
