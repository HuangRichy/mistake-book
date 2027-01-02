import Foundation
import Combine
import UIKit
import QuartzCore
import SwiftUI
import WebKit
import PDFKit
import Vision
import ImageIO
import PhotosUI
import Security
import UniformTypeIdentifiers
import Capacitor

// 注意：本文件首个 @objc(...) 类声明将被 Capacitor 8 CLI 自动扫描写入 packageClassList，
// 必须保持 @objc(NativeIOSKitPlugin) 位于首个位置。
@objc(NativeIOSKitPlugin)
public class NativeIOSKitPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeIOSKitPlugin"
    public let jsName = "NativeIOSKit"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "showTabBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hideTabBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setActiveTab", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSwipeBackProgress", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "commitSwipeBackPop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setGlassStyle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSystemGlassPreferences", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetAllOverlays", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getVerticalBarEdge", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSecureSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSecureSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteSecureSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeAutoBackup", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readAutoBackupMeta", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkPendingRestore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readPendingRestore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumePendingRestore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTopBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hideTopBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showFloatingActionBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hideFloatingActionBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "presentAlert", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "presentActionSheet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSigningStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkLoopbackAndPairing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appleSignIn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "submit2FA", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "appleSignOut", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetAnisetteCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepareRenewalOrUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installPreparedPackage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearPreparedPackage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "importPairingFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scheduleExpiryReminder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickLocalIpa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardStagedIpa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installLocalIpa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "renewCachedThirdPartyApp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteCachedThirdPartyIpa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startBackgroundKeepAlive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopBackgroundKeepAlive", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startCaptureLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateCaptureLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endCaptureLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recognizeTextLayout", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickPhotos", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLocaleConfig", returnType: CAPPluginReturnPromise)
    ]

    private var tabBarCoordinator: NativeTabBarCoordinator?
    private var accessibilityObservers: [NSObjectProtocol] = []
    private var webViewUrlObservation: NSKeyValueObservation?
    private var webViewLoadingObservation: NSKeyValueObservation?
    private var navigationDelegateProxy: WebViewNavigationDelegateProxy?
    private var observedWebViewId: ObjectIdentifier?
    private weak var observedWebViewRef: WKWebView?
    @MainActor private var lastReportedReduceTransparency: Bool?
    @MainActor private var lastReportedIncreaseContrast: Bool?
    @MainActor private var lastReportedVerticalBarEdge: NativeVerticalBarEdge?
    @MainActor private var lastReportedVerticalBarInsetPt: Double?
    @MainActor private var hasCommittedInitialWebNavigation: Bool = false
    @MainActor private var lastCommittedDocumentBase: String?
    @MainActor private var lastCommittedDocumentFragment: String?
    @MainActor private var activePopoverDelegate: AlertPopoverDismissDelegate?
    @MainActor private weak var activeAlertController: UIAlertController?
    @MainActor private var activeAlertResolveNil: (() -> Void)?
    @MainActor private var activeShareDismissDelegate: AlertPopoverDismissDelegate?
    @MainActor private var defaultAlertOkTitle: String = "确定"
    @MainActor private var defaultSaveButtonTitle: String = "存入错题本"
    @MainActor private var lastInjectedSafeTop: CGFloat?
    @MainActor private var lastInjectedSafeBottom: CGFloat?
    @MainActor private var isExportingPdf: Bool = false
    @MainActor private var pendingPhotoPickCall: CAPPluginCall?
    @MainActor private var activePhotoPickerDelegate: NativePhotoPickerDelegate?
    @MainActor private weak var activePhotoPickerController: PHPickerViewController?

    private static let safeTopDefaultsPrefix = "NativeIOSKit.safeAreaTop."
    private static let safeBottomDefaultsPrefix = "NativeIOSKit.safeAreaBottom."

    public override func load() {
        super.load()
        SelfSignerRuntime.shared.ensureInitialized()

        // 在 loadWebView() 之前同步注入首帧安全区兜底 CSS 变量，避免冷启动首帧 env(safe-area-inset-top) 为 0 导致标题顶到状态栏后再下移
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                self.installColdStartSafeAreaScript()
                self.installWebViewLifecycleObserversIfNeeded()
            }
        } else {
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated {
                    self?.installColdStartSafeAreaScript()
                    self?.installWebViewLifecycleObserversIfNeeded()
                }
            }
        }

        Task { @MainActor [weak self] in
            BackgroundKeepAliveManager.shared.forceStop()
            await CaptureLiveActivityController.shared.endAllOrphanedActivities()
            CaptureLiveActivityController.shared.bindDeepLinkHandler { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.emitCaptureDeepLinkFromNotification()
                }
            }
        }

        let center = NotificationCenter.default
        let reduceTransparencyObserver = center.addObserver(
            forName: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let plugin = self else { return }
            Task { @MainActor in
                plugin.emitSystemGlassPreferencesIfNeeded()
            }
        }
        let darkerColorsObserver = center.addObserver(
            forName: UIAccessibility.darkerSystemColorsStatusDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let plugin = self else { return }
            Task { @MainActor in
                plugin.emitSystemGlassPreferencesIfNeeded()
            }
        }
        let openUrlObserver = center.addObserver(
            forName: Notification.Name.capacitorOpenURL,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let plugin = self,
                  let url = notification.userInfo?["url"] as? URL else {
                return
            }
            Task { @MainActor in
                plugin.handleIncomingPairingDeepLink(url)
                plugin.handleIncomingCaptureDeepLink(url)
            }
        }
        let viewDidAppearObserver = center.addObserver(
            forName: Notification.Name.capacitorViewDidAppear,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let plugin = self else { return }
            Task { @MainActor in
                plugin.installWebViewLifecycleObserversIfNeeded()
                plugin.syncLiveSafeAreaInsets()
                plugin.syncVerticalBarEdgeAndEmitIfNeeded()
            }
        }
        let viewWillTransitionObserver = center.addObserver(
            forName: Notification.Name.capacitorViewWillTransition,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let plugin = self else { return }
            Task { @MainActor in
                plugin.syncLiveSafeAreaInsets()
                plugin.syncVerticalBarEdgeAndEmitIfNeeded()
                plugin.scheduleDelayedSafeAreaSync(delaySeconds: 0.35)
            }
        }
        let didBecomeActiveObserver = center.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let plugin = self else { return }
            Task { @MainActor in
                plugin.installWebViewLifecycleObserversIfNeeded()
                if let webView = plugin.bridge?.webView,
                   webView.url == nil,
                   plugin.hasCommittedInitialWebNavigation {
                    plugin.hasCommittedInitialWebNavigation = false
                    plugin.lastCommittedDocumentBase = nil
                    plugin.lastCommittedDocumentFragment = nil
                    plugin.resetAllOverlaysInternal(
                        clearCaches: true,
                        dismissPluginSheets: true,
                        preserveTabBar: false,
                        notifyJS: true,
                        reason: "became_active_without_url"
                    )
                }
                plugin.syncLiveSafeAreaInsets()
                plugin.syncVerticalBarEdgeAndEmitIfNeeded()
            }
        }
        let willTerminateObserver = center.addObserver(
            forName: UIApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                BackgroundKeepAliveManager.shared.forceStop()
            }
            Task { @MainActor in
                await CaptureLiveActivityController.shared.endAllOrphanedActivities()
            }
        }
        accessibilityObservers = [
            reduceTransparencyObserver,
            darkerColorsObserver,
            openUrlObserver,
            viewDidAppearObserver,
            viewWillTransitionObserver,
            didBecomeActiveObserver,
            willTerminateObserver
        ]
    }

    deinit {
        let center = NotificationCenter.default
        for observer in accessibilityObservers {
            center.removeObserver(observer)
        }
        accessibilityObservers.removeAll()

        webViewUrlObservation?.invalidate()
        webViewUrlObservation = nil
        webViewLoadingObservation?.invalidate()
        webViewLoadingObservation = nil

        if let webView = observedWebViewRef,
           let proxy = navigationDelegateProxy,
           webView.navigationDelegate === proxy {
            let original = proxy.targetDelegate
            DispatchQueue.main.async {
                if webView.navigationDelegate === proxy {
                    webView.navigationDelegate = original
                }
            }
        }
        navigationDelegateProxy = nil

        let coordinator = tabBarCoordinator
        Task { @MainActor in
            coordinator?.teardown()
        }
    }

    @MainActor
    private func resolveActiveWindowAndScene() -> (UIWindow?, UIWindowScene?) {
        if let window = self.bridge?.viewController?.view.window {
            return (window, window.windowScene)
        }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeScene = scenes.first(where: { $0.activationState == .foregroundActive })
            ?? scenes.first(where: { $0.activationState == .foregroundInactive })
            ?? scenes.first
        let window = activeScene?.windows.first(where: { $0.isKeyWindow }) ?? activeScene?.windows.first
        return (window, activeScene)
    }

    @MainActor
    private func safeAreaSizeKey(for size: CGSize) -> String? {
        guard size.width > 0 && size.height > 0 else { return nil }
        return "\(Int(size.width.rounded()))x\(Int(size.height.rounded()))"
    }

    @MainActor
    private func persistSafeAreaInsets(top: CGFloat, bottom: CGFloat, size: CGSize) {
        let clampedTop = max(0, min(120, top))
        let clampedBottom = max(0, min(120, bottom))
        let defaults = UserDefaults.standard
        if let sizeKey = safeAreaSizeKey(for: size) {
            defaults.set(Double(clampedTop), forKey: Self.safeTopDefaultsPrefix + sizeKey)
            defaults.set(Double(clampedBottom), forKey: Self.safeBottomDefaultsPrefix + sizeKey)
        }
    }

    @MainActor
    private func resolveInitialSafeAreaInsets() -> (top: CGFloat, bottom: CGFloat) {
        let (window, scene) = resolveActiveWindowAndScene()
        let size = window?.bounds.size ?? scene?.coordinateSpace.bounds.size ?? .zero

        if let window = window {
            let insets = window.safeAreaInsets
            if insets.top > 0 || insets.bottom > 0 {
                persistSafeAreaInsets(top: insets.top, bottom: insets.bottom, size: size)
                return (insets.top, insets.bottom)
            }
        }

        let defaults = UserDefaults.standard
        if let sizeKey = safeAreaSizeKey(for: size),
           defaults.object(forKey: Self.safeTopDefaultsPrefix + sizeKey) != nil {
            let savedTop = CGFloat(defaults.double(forKey: Self.safeTopDefaultsPrefix + sizeKey))
            let savedBottom = CGFloat(defaults.double(forKey: Self.safeBottomDefaultsPrefix + sizeKey))
            return (max(0, min(120, savedTop)), max(0, min(120, savedBottom)))
        }

        if let statusBarHeight = scene?.statusBarManager?.statusBarFrame.height,
           statusBarHeight > 0 {
            let estimatedBottom: CGFloat = statusBarHeight >= 44 ? 34 : 0
            return (statusBarHeight, estimatedBottom)
        }

        return (0, 0)
    }

    @MainActor
    private func installColdStartSafeAreaScript() {
        guard let webView = self.bridge?.webView else { return }
        let (top, bottom) = resolveInitialSafeAreaInsets()
        guard top > 0 || bottom > 0 else { return }

        let topCss = String(format: "%.1fpx", Double(top))
        let bottomCss = String(format: "%.1fpx", Double(bottom))
        let source = """
        (function(){
          var apply=function(){
            if(window.innerWidth>window.innerHeight)return;
            var r=document.documentElement;
            if(!r)return;
            r.style.setProperty('--ios-safe-top-fallback','\(topCss)');
            r.style.setProperty('--ios-safe-bottom-fallback','\(bottomCss)');
          };
          if(document.documentElement){apply();}
          else{document.addEventListener('DOMContentLoaded',apply,{once:true});}
        })();
        """
        let script = WKUserScript(
            source: source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        webView.configuration.userContentController.addUserScript(script)
        lastInjectedSafeTop = top
        lastInjectedSafeBottom = bottom
    }

    @MainActor
    private func scheduleDelayedSafeAreaSync(delaySeconds: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delaySeconds) { [weak self] in
            MainActor.assumeIsolated {
                self?.syncLiveSafeAreaInsets()
                self?.syncVerticalBarEdgeAndEmitIfNeeded()
            }
        }
    }

    @MainActor
    private func syncLiveSafeAreaInsets() {
        let (window, _) = resolveActiveWindowAndScene()
        guard let window = window,
              window.bounds.width > 0,
              window.bounds.height > 0 else {
            return
        }
        let insets = window.safeAreaInsets
        let top = max(0, min(120, insets.top))
        let bottom = max(0, min(120, insets.bottom))
        persistSafeAreaInsets(top: top, bottom: bottom, size: window.bounds.size)

        if let prevTop = lastInjectedSafeTop,
           let prevBottom = lastInjectedSafeBottom,
           abs(prevTop - top) < 0.25,
           abs(prevBottom - bottom) < 0.25 {
            return
        }
        lastInjectedSafeTop = top
        lastInjectedSafeBottom = bottom

        guard let webView = self.bridge?.webView else { return }
        let topCss = String(format: "%.1fpx", Double(top))
        let bottomCss = String(format: "%.1fpx", Double(bottom))
        let js = """
        (function(){
          var r=document.documentElement;
          if(!r)return;
          r.style.setProperty('--ios-safe-top-fallback','\(topCss)');
          r.style.setProperty('--ios-safe-bottom-fallback','\(bottomCss)');
        })();
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    @MainActor
    private func emitSystemGlassPreferencesIfNeeded() {
        let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
        let increaseContrast = UIAccessibility.isDarkerSystemColorsEnabled
        if lastReportedReduceTransparency == reduceTransparency &&
            lastReportedIncreaseContrast == increaseContrast {
            return
        }
        lastReportedReduceTransparency = reduceTransparency
        lastReportedIncreaseContrast = increaseContrast
        notifyListeners("systemGlassPreferencesChanged", data: [
            "reduceTransparency": reduceTransparency,
            "increaseContrast": increaseContrast
        ])
    }

    // MARK: - WKWebView Reload & Process Termination Safety

    private static func isMainDocumentURL(_ url: URL?) -> Bool {
        guard let scheme = url?.scheme?.lowercased() else { return false }
        return scheme == "capacitor" || scheme == "http" || scheme == "https"
    }

    private static func splitDocumentURL(_ url: URL) -> (base: String, fragment: String?) {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return (url.absoluteString, nil)
        }
        let fragment = components.fragment
        components.fragment = nil
        let base = components.string ?? url.absoluteString
        return (base, fragment)
    }

    @MainActor
    private func installWebViewLifecycleObserversIfNeeded() {
        guard let webView = self.bridge?.webView else { return }
        let webViewId = ObjectIdentifier(webView)

        // Wrap Capacitor's navigationDelegate safely using a forwarding proxy (never overwrite destructively).
        if let currentDelegate = webView.navigationDelegate {
            if let existingProxy = currentDelegate as? WebViewNavigationDelegateProxy {
                self.navigationDelegateProxy = existingProxy
            } else {
                let proxy = WebViewNavigationDelegateProxy(
                    target: currentDelegate,
                    onProcessTerminated: { [weak self] in
                        Task { @MainActor [weak self] in
                            self?.hasCommittedInitialWebNavigation = false
                            self?.lastCommittedDocumentBase = nil
                            self?.lastCommittedDocumentFragment = nil
                            self?.resetAllOverlaysInternal(
                                clearCaches: true,
                                dismissPluginSheets: true,
                                preserveTabBar: false,
                                notifyJS: true,
                                reason: "process_terminated"
                            )
                        }
                    },
                    onDidCommitNavigation: { [weak self] committedWebView, navigation in
                        guard navigation != nil else { return }
                        let committedURL = committedWebView.url
                        guard Self.isMainDocumentURL(committedURL),
                              let validURL = committedURL else {
                            // Ignore blob:, about:, data:, or non-document commits
                            return
                        }
                        let parts = Self.splitDocumentURL(validURL)
                        Task { @MainActor [weak self] in
                            guard let self = self else { return }
                            if self.hasCommittedInitialWebNavigation {
                                // Skip pure hash/fragment changes on the same document
                                if self.lastCommittedDocumentBase == parts.base &&
                                    self.lastCommittedDocumentFragment != parts.fragment {
                                    self.lastCommittedDocumentFragment = parts.fragment
                                    return
                                }
                                self.lastCommittedDocumentBase = parts.base
                                self.lastCommittedDocumentFragment = parts.fragment
                                // Genuine main-frame document reload / crash recovery
                                self.resetAllOverlaysInternal(
                                    clearCaches: true,
                                    dismissPluginSheets: true,
                                    preserveTabBar: false,
                                    notifyJS: true,
                                    reason: "document_reload"
                                )
                            } else {
                                self.hasCommittedInitialWebNavigation = true
                                self.lastCommittedDocumentBase = parts.base
                                self.lastCommittedDocumentFragment = parts.fragment
                            }
                        }
                    }
                )
                self.navigationDelegateProxy = proxy
                webView.navigationDelegate = proxy
            }
        }

        if observedWebViewId == webViewId && observedWebViewRef === webView {
            return
        }

        webViewUrlObservation?.invalidate()
        webViewLoadingObservation?.invalidate()
        observedWebViewId = webViewId
        observedWebViewRef = webView

        webViewUrlObservation = webView.observe(\.url, options: [.old, .new]) { [weak self] _, change in
            let hadURL = change.oldValue ?? nil
            let newURL = change.newValue ?? nil
            // Only treat clearing of a real main-frame document URL (capacitor/http/https) as a reload/crash
            if Self.isMainDocumentURL(hadURL) && newURL == nil {
                Task { @MainActor [weak self] in
                    guard let self = self, self.hasCommittedInitialWebNavigation else { return }
                    self.hasCommittedInitialWebNavigation = false
                    self.lastCommittedDocumentBase = nil
                    self.lastCommittedDocumentFragment = nil
                    self.resetAllOverlaysInternal(
                        clearCaches: true,
                        dismissPluginSheets: true,
                        preserveTabBar: false,
                        notifyJS: true,
                        reason: "url_cleared"
                    )
                }
            }
        }

        webViewLoadingObservation = webView.observe(\.isLoading, options: [.old, .new]) { [weak self, weak webView] _, change in
            let wasLoading = change.oldValue ?? false
            let isLoading = change.newValue ?? false
            if wasLoading && !isLoading, let webView = webView, webView.url == nil {
                Task { @MainActor [weak self] in
                    guard let self = self, self.hasCommittedInitialWebNavigation else { return }
                    self.hasCommittedInitialWebNavigation = false
                    self.lastCommittedDocumentBase = nil
                    self.lastCommittedDocumentFragment = nil
                    self.resetAllOverlaysInternal(
                        clearCaches: true,
                        dismissPluginSheets: true,
                        preserveTabBar: false,
                        notifyJS: true,
                        reason: "loading_ended_without_url"
                    )
                }
            }
        }
    }

    @MainActor
    private func resetAllOverlaysInternal(
        clearCaches: Bool,
        dismissPluginSheets: Bool,
        preserveTabBar: Bool = false,
        notifyJS: Bool = false,
        reason: String = "manual"
    ) {
        tabBarCoordinator?.resetAllOverlays(clearCaches: clearCaches, preserveTabBar: preserveTabBar)

        if dismissPluginSheets {
            if let alertVC = activeAlertController {
                activeAlertController = nil
                activePopoverDelegate = nil
                let resolveNil = activeAlertResolveNil
                activeAlertResolveNil = nil
                if alertVC.presentingViewController != nil && !alertVC.isBeingDismissed {
                    alertVC.dismiss(animated: false, completion: nil)
                }
                resolveNil?()
            } else {
                let resolveNil = activeAlertResolveNil
                activeAlertResolveNil = nil
                activePopoverDelegate = nil
                resolveNil?()
            }

            if let pickerVC = activePhotoPickerController {
                activePhotoPickerController = nil
                let pending = pendingPhotoPickCall
                pendingPhotoPickCall = nil
                activePhotoPickerDelegate = nil
                if pickerVC.presentingViewController != nil && !pickerVC.isBeingDismissed {
                    pickerVC.dismiss(animated: false, completion: nil)
                }
                pending?.resolve(["cancelled": true, "images": []])
            }
        }

        if notifyJS && !preserveTabBar {
            notifyListeners("overlaysReset", data: [
                "preserveTabBar": false,
                "reason": reason
            ])
        }
    }

    @objc public func resetAllOverlays(_ call: CAPPluginCall) {
        let preserveTabBar = call.getBool("preserveTabBar") ?? false
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.resetAllOverlaysInternal(
                    clearCaches: true,
                    dismissPluginSheets: true,
                    preserveTabBar: preserveTabBar,
                    notifyJS: false,
                    reason: "js_reset"
                )
                call.resolve()
            }
        }
    }

    // MARK: - iPhone Duo Hardware Vertical Bar Edge Detection (Xcode 26 Safe Dynamic Lookup)

    @MainActor
    private func detectCurrentVerticalBarEdge() -> (edge: NativeVerticalBarEdge, insetPt: Double) {
        let (window, _) = resolveActiveWindowAndScene()
        let traitCollection = self.bridge?.viewController?.traitCollection ?? window?.traitCollection
        return NativeVerticalBarDetector.detect(window: window, traitCollection: traitCollection)
    }

    @MainActor
    private func syncVerticalBarEdgeAndEmitIfNeeded() {
        let (edge, insetPt) = detectCurrentVerticalBarEdge()
        tabBarCoordinator?.applyVerticalBarEdge(edge, insetPt: CGFloat(insetPt))

        let edgeChanged = lastReportedVerticalBarEdge != edge
        let insetChanged = abs((lastReportedVerticalBarInsetPt ?? -1) - insetPt) >= 0.5
        guard edgeChanged || insetChanged else {
            return
        }
        lastReportedVerticalBarEdge = edge
        lastReportedVerticalBarInsetPt = insetPt
        notifyListeners("verticalBarEdgeChanged", data: [
            "verticalBarEdge": edge.rawValue,
            "insetPt": insetPt
        ])
    }

    @objc public func getVerticalBarEdge(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self else {
                    call.resolve([
                        "verticalBarEdge": NativeVerticalBarEdge.none.rawValue,
                        "insetPt": 0.0
                    ])
                    return
                }
                let (edge, insetPt) = self.detectCurrentVerticalBarEdge()
                self.lastReportedVerticalBarEdge = edge
                self.lastReportedVerticalBarInsetPt = insetPt
                self.tabBarCoordinator?.applyVerticalBarEdge(edge, insetPt: CGFloat(insetPt))
                call.resolve([
                    "verticalBarEdge": edge.rawValue,
                    "insetPt": insetPt
                ])
            }
        }
    }

    // MARK: - Native Keychain Secret Vault

    @objc public func setSecureSecret(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        let value = call.getString("value") ?? ""
        DispatchQueue.global(qos: .userInitiated).async {
            call.resolve(NativeSecretVault.setSecret(key: key, value: value))
        }
    }

    @objc public func getSecureSecret(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        DispatchQueue.global(qos: .userInitiated).async {
            call.resolve(NativeSecretVault.getSecret(key: key))
        }
    }

    @objc public func deleteSecureSecret(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        DispatchQueue.global(qos: .userInitiated).async {
            call.resolve(NativeSecretVault.deleteSecret(key: key))
        }
    }

    // MARK: - Files Sharing & Atomic Auto-Backup I/O (Documents/AutoBackup/)

    @objc public func writeAutoBackup(_ call: CAPPluginCall) {
        let zipBase64 = call.getString("zipBase64") ?? ""
        let metaObj = call.getObject("meta")
        let metaJson = call.getString("metaJson") ?? (call.getString("meta"))

        DispatchQueue.global(qos: .utility).async {
            call.resolve(NativeAutoBackupStore.writeAutoBackup(zipBase64: zipBase64, metaObject: metaObj, metaJson: metaJson))
        }
    }

    @objc public func readAutoBackupMeta(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async {
            call.resolve(NativeAutoBackupStore.readAutoBackupMeta())
        }
    }

    @objc public func checkPendingRestore(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async {
            call.resolve(NativeAutoBackupStore.checkPendingRestore())
        }
    }

    @objc public func readPendingRestore(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async {
            call.resolve(NativeAutoBackupStore.readPendingRestore())
        }
    }

    @objc public func consumePendingRestore(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async {
            call.resolve(NativeAutoBackupStore.consumePendingRestore())
        }
    }

    // MARK: - System Glass & Accessibility Preferences

    @objc public func getSystemGlassPreferences(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
            let increaseContrast = UIAccessibility.isDarkerSystemColorsEnabled
            self?.lastReportedReduceTransparency = reduceTransparency
            self?.lastReportedIncreaseContrast = increaseContrast
            call.resolve([
                "reduceTransparency": reduceTransparency,
                "increaseContrast": increaseContrast
            ])
        }
    }

    // MARK: - Native System UITabBarController (iOS 26/27 Liquid Glass)

    @objc public func showTabBar(_ call: CAPPluginCall) {
        let requestedIndex = call.getInt("activeIndex")

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self,
                      let parentVC = self.bridge?.viewController else {
                    call.resolve()
                    return
                }

                let coordinator = self.ensureTabBarCoordinator()
                coordinator.show(in: parentVC, activeIndex: requestedIndex)
                call.resolve()
            }
        }
    }

    @objc public func hideTabBar(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.hide()
                call.resolve()
            }
        }
    }

    @objc public func setActiveTab(_ call: CAPPluginCall) {
        let requestedIndex = call.getInt("index") ?? 0

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.setActiveTab(index: requestedIndex)
                call.resolve()
            }
        }
    }

    @objc public func setSwipeBackProgress(_ call: CAPPluginCall) {
        let rawProgress = call.getDouble("progress") ?? 0
        let clamped = rawProgress.isFinite ? min(max(rawProgress, 0.0), 1.0) : 0.0
        let active = call.getBool("active") ?? false
        let committed = call.getBool("committed") ?? false

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.setSwipeBackProgress(progress: clamped, active: active, committed: committed)
                call.resolve()
            }
        }
    }

    @objc public func commitSwipeBackPop(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.commitSwipeBackPop()
                call.resolve()
            }
        }
    }

    @objc public func setGlassStyle(_ call: CAPPluginCall) {
        // 原生 UITabBarController、顶栏与悬浮操作栏均采用系统合规 .regular 液态玻璃与辅助功能适配，
        // 此接口保留为安全空实现以兼容网页层调用。
        call.resolve()
    }

    // MARK: - Native Locale Sync (TabBar / TopBar Cache / Alert / Live Activity / Expiry Reminders)

    @objc public func setLocaleConfig(_ call: CAPPluginCall) {
        let rawTabTitles = (call.getArray("tabTitles") ?? []).compactMap { $0 as? String }
        let rawAlertOk = call.getString("defaultAlertOkTitle")
        let rawSaveBtn = call.getString("defaultSaveButtonTitle")
        let rawLiveActivity = call.getObject("liveActivity")
        let rawReminders = call.getObject("expiryReminders")
        let rawTabCaches = call.getObject("tabTopBarCaches")

        let parsedLiveActivity: NativeLiveActivityLocaleStrings? = rawLiveActivity.map { dict in
            var strings = NativeLiveActivityLocaleStrings()
            if let v = dict["defaultSingleTitle"] as? String, !v.isEmpty { strings.defaultSingleTitle = v }
            if let v = dict["defaultBatchTitle"] as? String, !v.isEmpty { strings.defaultBatchTitle = v }
            if let v = dict["runningSingleSummary"] as? String, !v.isEmpty { strings.runningSingleSummary = v }
            if let v = dict["runningBatchSummary"] as? String, !v.isEmpty { strings.runningBatchSummary = v }
            if let v = dict["progressSummary"] as? String, !v.isEmpty { strings.progressSummary = v }
            if let v = dict["completedSummary"] as? String, !v.isEmpty { strings.completedSummary = v }
            if let v = dict["failedSummary"] as? String, !v.isEmpty { strings.failedSummary = v }
            if let v = dict["endedSummary"] as? String, !v.isEmpty { strings.endedSummary = v }
            if let v = dict["badgeCompleted"] as? String, !v.isEmpty { strings.badgeCompleted = v }
            if let v = dict["badgeFailed"] as? String, !v.isEmpty { strings.badgeFailed = v }
            if let v = dict["badgePages"] as? String, !v.isEmpty { strings.badgePages = v }
            if let v = dict["compactCount"] as? String, !v.isEmpty { strings.compactCount = v }
            if let v = dict["lockScreenCount"] as? String, !v.isEmpty { strings.lockScreenCount = v }
            if let v = dict["expandedCount"] as? String, !v.isEmpty { strings.expandedCount = v }
            return strings
        }

        let reminderTitle48h = rawReminders?["title48h"] as? String
        let reminderBody48h = rawReminders?["body48h"] as? String
        let reminderTitle12h = rawReminders?["title12h"] as? String
        let reminderBody12h = rawReminders?["body12h"] as? String

        let parsedCaches: [Int: NativeTopBarCacheDirective]? = rawTabCaches.map { dict in
            var map: [Int: NativeTopBarCacheDirective] = [:]
            for (key, value) in dict {
                guard let tabIndex = Int(key),
                      tabIndex >= 0 && tabIndex < nativeTabDescriptors.count else {
                    continue
                }
                if value is NSNull {
                    map[tabIndex] = .clear
                } else if let obj = value as? JSObject {
                    let left = Self.parseTopBarItems(obj["leftItems"] as? JSArray)
                    let right = Self.parseTopBarItems(obj["rightItems"] as? JSArray)
                    let centerTitle = obj["centerTitle"] as? String ?? ""
                    let centerBadge = obj["centerBadge"] as? String ?? ""
                    let snapshot = NativeTopBarSnapshot(
                        leftItems: left,
                        centerTitle: centerTitle,
                        centerBadge: centerBadge,
                        rightItems: right
                    )
                    map[tabIndex] = snapshot.isEmpty ? .clear : .set(snapshot)
                }
            }
            return map
        }

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self else {
                    call.resolve()
                    return
                }
                if let v = rawAlertOk?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
                    self.defaultAlertOkTitle = v
                }
                if let v = rawSaveBtn?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
                    self.defaultSaveButtonTitle = v
                }
                if let liveStrings = parsedLiveActivity {
                    CaptureLiveActivityController.shared.applyLocaleStrings(liveStrings)
                }
                ExpiryReminderScheduler.applyLocaleStrings(
                    title48h: reminderTitle48h,
                    body48h: reminderBody48h,
                    title12h: reminderTitle12h,
                    body12h: reminderBody12h
                )
                let coordinator = self.ensureTabBarCoordinator()
                coordinator.applyLocaleConfig(
                    tabTitles: rawTabTitles.isEmpty ? nil : rawTabTitles,
                    tabTopBarCaches: parsedCaches,
                    defaultSaveButtonTitle: self.defaultSaveButtonTitle
                )
                call.resolve()
            }
        }
    }

    // MARK: - Native Floating Liquid Glass Top Bar

    @objc public func setTopBar(_ call: CAPPluginCall) {
        let leftItems = Self.parseTopBarItems(call.getArray("leftItems"))
        let rightItems = Self.parseTopBarItems(call.getArray("rightItems"))
        let centerTitle = call.getString("centerTitle") ?? ""
        let centerBadge = call.getString("centerBadge") ?? ""
        let tabIndex = call.getInt("tabIndex")
        let animated = call.getBool("animated")
        let cacheOnly = call.getBool("cacheOnly") ?? false

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self,
                      let parentVC = self.bridge?.viewController else {
                    call.resolve()
                    return
                }

                let coordinator = self.ensureTabBarCoordinator()
                coordinator.setTopBar(
                    in: parentVC,
                    leftItems: leftItems,
                    centerTitle: centerTitle,
                    centerBadge: centerBadge,
                    rightItems: rightItems,
                    tabIndex: tabIndex,
                    animated: animated,
                    cacheOnly: cacheOnly
                )
                call.resolve()
            }
        }
    }

    @objc public func hideTopBar(_ call: CAPPluginCall) {
        let clearTabIndex = call.getInt("clearTabIndex")
        let animated = call.getBool("animated")

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.hideTopBar(
                    clearTabIndex: clearTabIndex,
                    animated: animated
                )
                call.resolve()
            }
        }
    }

    // MARK: - Native Floating Liquid Glass Action Bar (Save + Multi-Action Modes)

    @objc public func showFloatingActionBar(_ call: CAPPluginCall) {
        let rawMode = (call.getString("mode") ?? "save").lowercased()
        let mode: NativeFloatingBarMode = rawMode == "actions" ? .actions : .save
        let title = call.getString("title") ?? ""
        let subtitle = call.getString("subtitle") ?? ""
        let subtitleMenu = Self.parseMenuOptions(call.getArray("subtitleMenu"))
        let rawButtonTitle = call.getString("buttonTitle")
        let disabled = call.getBool("disabled") ?? false
        let loading = call.getBool("loading") ?? false
        let actions = Self.parseFloatingActions(call.getArray("actions"))

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self,
                      let parentVC = self.bridge?.viewController else {
                    call.resolve()
                    return
                }

                let trimmedButtonTitle = rawButtonTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let isDefaultButtonTitle = trimmedButtonTitle.isEmpty
                let buttonTitle = isDefaultButtonTitle ? self.defaultSaveButtonTitle : trimmedButtonTitle
                let coordinator = self.ensureTabBarCoordinator()
                coordinator.showFloatingActionBar(
                    in: parentVC,
                    mode: mode,
                    title: title,
                    subtitle: subtitle,
                    subtitleMenu: subtitleMenu,
                    buttonTitle: buttonTitle,
                    isDefaultButtonTitle: isDefaultButtonTitle,
                    disabled: disabled,
                    loading: loading,
                    actions: actions
                )
                call.resolve()
            }
        }
    }

    @objc public func hideFloatingActionBar(_ call: CAPPluginCall) {
        let animated = call.getBool("animated") ?? true
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                self?.tabBarCoordinator?.hideFloatingActionBar(animated: animated)
                call.resolve()
            }
        }
    }

    // MARK: - Native UIAlertController (Alert & ActionSheet)

    @objc public func presentAlert(_ call: CAPPluginCall) {
        presentAlertController(call, style: .alert)
    }

    @objc public func presentActionSheet(_ call: CAPPluginCall) {
        presentAlertController(call, style: .actionSheet)
    }

    private func presentAlertController(_ call: CAPPluginCall, style: UIAlertController.Style) {
        let title = call.getString("title") ?? ""
        let rawMessage = call.getString("message")
        let message = (rawMessage?.isEmpty == false) ? rawMessage : nil
        let actions = Self.parseAlertActions(call.getArray("actions"))

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self else {
                    call.resolve(["actionId": NSNull()])
                    return
                }

                var presenter = self.bridge?.viewController
                while let presented = presenter?.presentedViewController {
                    if presented.isBeingDismissed {
                        break
                    }
                    presenter = presented
                }

                // 若当前顶层控制器仍在展示其他模态面板（或正在退场中），直接安全返回 nil，防止 Promise 永久挂起
                guard let presentingVC = presenter,
                      presentingVC.presentedViewController == nil,
                      !presentingVC.isBeingDismissed else {
                    call.resolve(["actionId": NSNull()])
                    return
                }

                let alert = UIAlertController(
                    title: title.isEmpty ? nil : title,
                    message: message,
                    preferredStyle: style
                )

                let gate = MainActorOnceGate()
                let resolveOnce: @MainActor (String?) -> Void = { [weak self] actionId in
                    guard !gate.hasResolved else { return }
                    gate.hasResolved = true
                    self?.activePopoverDelegate = nil
                    self?.activeAlertController = nil
                    self?.activeAlertResolveNil = nil
                    if let actionId = actionId {
                        call.resolve(["actionId": actionId])
                    } else {
                        call.resolve(["actionId": NSNull()])
                    }
                }

                let effectiveActions = actions.isEmpty
                    ? [NativeAlertActionSpec(id: "ok", title: self.defaultAlertOkTitle, style: .default)]
                    : actions

                // UIAlertController 严禁存在多个 .cancel 动作，第 2 个起自动降级为 .default 防止 ObjC 异常闪退
                var hasCancelAction = false
                for spec in effectiveActions {
                    let uiStyle: UIAlertAction.Style
                    switch spec.style {
                    case .cancel:
                        if hasCancelAction {
                            uiStyle = .default
                        } else {
                            hasCancelAction = true
                            uiStyle = .cancel
                        }
                    case .destructive:
                        uiStyle = .destructive
                    case .default:
                        uiStyle = .default
                    }
                    let actionId = spec.id
                    let action = UIAlertAction(title: spec.title, style: uiStyle) { _ in
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                resolveOnce(actionId)
                            }
                        }
                    }
                    alert.addAction(action)
                }

                if let popover = alert.popoverPresentationController, let sourceView = presentingVC.view {
                    popover.sourceView = sourceView
                    popover.sourceRect = CGRect(
                        x: sourceView.bounds.midX,
                        y: sourceView.bounds.midY,
                        width: 0,
                        height: 0
                    )
                    popover.permittedArrowDirections = []
                    let delegate = AlertPopoverDismissDelegate {
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                resolveOnce(nil)
                            }
                        }
                    }
                    self.activePopoverDelegate = delegate
                    popover.delegate = delegate
                }

                guard presentingVC.presentedViewController == nil, !presentingVC.isBeingDismissed else {
                    resolveOnce(nil)
                    return
                }
                self.activeAlertController = alert
                self.activeAlertResolveNil = {
                    resolveOnce(nil)
                }
                presentingVC.present(alert, animated: true, completion: nil)
            }
        }
    }

    // MARK: - Payload Parsing Helpers (Pure Sendable)

    private static func parseRole(_ raw: String?) -> NativeBarItemRole {
        switch (raw ?? "default").lowercased() {
        case "primary":
            return .primary
        case "destructive":
            return .destructive
        default:
            return .default
        }
    }

    private static func parseMenuOptions(_ rawArray: JSArray?) -> [NativeTopBarMenuOptionSpec] {
        guard let rawArray = rawArray else { return [] }
        var result: [NativeTopBarMenuOptionSpec] = []
        for entry in rawArray {
            guard let dict = entry as? JSObject,
                  let id = dict["id"] as? String, !id.isEmpty,
                  let title = dict["title"] as? String, !title.isEmpty else {
                continue
            }
            let icon = (dict["icon"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let checked = (dict["checked"] as? Bool) ?? false
            let destructive = (dict["destructive"] as? Bool) ?? false
            let dividerBefore = (dict["dividerBefore"] as? Bool) ?? false
            result.append(
                NativeTopBarMenuOptionSpec(
                    id: id,
                    title: title,
                    icon: (icon?.isEmpty == false) ? icon : nil,
                    checked: checked,
                    destructive: destructive,
                    dividerBefore: dividerBefore
                )
            )
        }
        return result
    }

    private static func parseTopBarItems(_ rawArray: JSArray?) -> [NativeTopBarItemSpec] {
        guard let rawArray = rawArray else { return [] }
        var result: [NativeTopBarItemSpec] = []
        for entry in rawArray {
            guard let dict = entry as? JSObject,
                  let id = dict["id"] as? String, !id.isEmpty else {
                continue
            }
            let title = (dict["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let icon = (dict["icon"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let role = parseRole(dict["role"] as? String)
            let disabled = (dict["disabled"] as? Bool) ?? false
            let loading = (dict["loading"] as? Bool) ?? false
            let menu = parseMenuOptions(dict["menu"] as? JSArray)
            result.append(
                NativeTopBarItemSpec(
                    id: id,
                    title: title,
                    icon: icon,
                    role: role,
                    disabled: disabled,
                    loading: loading,
                    menu: menu
                )
            )
        }
        return result
    }

    private static func parseFloatingActions(_ rawArray: JSArray?) -> [NativeFloatingActionSpec] {
        guard let rawArray = rawArray else { return [] }
        var result: [NativeFloatingActionSpec] = []
        for entry in rawArray {
            guard let dict = entry as? JSObject,
                  let id = dict["id"] as? String, !id.isEmpty,
                  let title = dict["title"] as? String, !title.isEmpty else {
                continue
            }
            let icon = (dict["icon"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let role = parseRole(dict["role"] as? String)
            let disabled = (dict["disabled"] as? Bool) ?? false
            let loading = (dict["loading"] as? Bool) ?? false
            result.append(
                NativeFloatingActionSpec(
                    id: id,
                    title: title,
                    icon: icon,
                    role: role,
                    disabled: disabled,
                    loading: loading
                )
            )
        }
        return result
    }

    private static func parseAlertActions(_ rawArray: JSArray?) -> [NativeAlertActionSpec] {
        guard let rawArray = rawArray else { return [] }
        var result: [NativeAlertActionSpec] = []
        for entry in rawArray {
            guard let dict = entry as? JSObject,
                  let id = dict["id"] as? String, !id.isEmpty,
                  let title = dict["title"] as? String, !title.isEmpty else {
                continue
            }
            let rawStyle = (dict["style"] as? String ?? "default").lowercased()
            let style: NativeAlertActionStyleSpec
            switch rawStyle {
            case "cancel":
                style = .cancel
            case "destructive":
                style = .destructive
            default:
                style = .default
            }
            result.append(NativeAlertActionSpec(id: id, title: title, style: style))
        }
        return result
    }

    @MainActor
    private func ensureTabBarCoordinator() -> NativeTabBarCoordinator {
        if let existing = tabBarCoordinator {
            return existing
        }
        let coordinator = NativeTabBarCoordinator(
            onSelect: { [weak self] selectedIndex in
                self?.notifyListeners("tabSelected", data: ["index": selectedIndex])
            },
            onFloatingActionPress: { [weak self] in
                self?.notifyListeners("floatingActionBarPressed", data: [:])
            },
            onFloatingActionItemPress: { [weak self] actionId in
                self?.notifyListeners("floatingActionBarActionPressed", data: ["actionId": actionId])
            },
            onFloatingActionMenuSelect: { [weak self] optionId in
                self?.notifyListeners("floatingActionBarMenuSelected", data: ["optionId": optionId])
            },
            onTopBarItemPress: { [weak self] itemId in
                self?.notifyListeners("topBarItemPressed", data: ["itemId": itemId])
            },
            onTopBarMenuSelect: { [weak self] itemId, optionId in
                self?.notifyListeners("topBarMenuSelected", data: ["itemId": itemId, "optionId": optionId])
            }
        )
        tabBarCoordinator = coordinator
        return coordinator
    }

    // MARK: - Lossless Multi-Page Vector PDF Export & AirPrint

    private struct GeneratedVectorPdfArtifact {
        let exportDirURL: URL
        let fileURL: URL
        let safeFileName: String
        let pageCount: Int
        let fileSizeBytes: Int
    }

    @MainActor
    private func generateVerifiedVectorPdfToTempDir(
        webView: WKWebView,
        rawFilename: String,
        paperSize: String,
        requestedContentHeightMm: Double?,
        expectedPageCount: Int?,
        parsedPageRects: [CGRect]
    ) async throws -> GeneratedVectorPdfArtifact {
        let safeFileName = Self.sanitizePdfFileName(rawFilename)
        let exportDirURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("mistake-pdf-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(
                at: exportDirURL,
                withIntermediateDirectories: true,
                attributes: nil
            )
        } catch {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -10,
                userInfo: [NSLocalizedDescriptionKey: "创建临时 PDF 导出目录失败：\(error.localizedDescription)"]
            )
        }

        let fileURL = exportDirURL.appendingPathComponent(safeFileName)
        var cleanupTempDirOnExit = true
        defer {
            if cleanupTempDirOnExit {
                try? FileManager.default.removeItem(at: exportDirURL)
            }
        }

        let (effectivePageRects, didExpandOversized) = Self.expandOversizedPageRectsIfNeeded(
            pageRects: parsedPageRects,
            paperSize: paperSize
        )

        let renderedPageCount: Int

        if !effectivePageRects.isEmpty {
            do {
                renderedPageCount = try await Self.renderDeterministicVectorPdfToDisk(
                    webView: webView,
                    pageRects: effectivePageRects,
                    paperSize: paperSize,
                    contentHeightMm: requestedContentHeightMm,
                    outputURL: fileURL
                )
            } catch {
                throw NSError(
                    domain: "NativeIOSKit.ExportPdf",
                    code: -11,
                    userInfo: [NSLocalizedDescriptionKey: "逐页矢量 PDF 生成失败：\(error.localizedDescription)"]
                )
            }
        } else {
            // 兜底路径（未传 pageRects 时走 UIPrintPageRenderer 直接写盘，外部边距固定为 0，由前端 .print-page 唯一控制页边距）
            let geometry = Self.resolvePaperGeometry(
                for: paperSize,
                contentHeightMm: requestedContentHeightMm
            )
            let formatter = webView.viewPrintFormatter()
            formatter.perPageContentInsets = .zero

            let renderer = VectorPDFPrintPageRenderer(
                paperRect: geometry.paperRect,
                printableRect: geometry.printableRect
            )
            renderer.addPrintFormatter(formatter, startingAtPageAt: 0)

            let pageCount = renderer.numberOfPages
            guard pageCount > 0 else {
                throw NSError(
                    domain: "NativeIOSKit.ExportPdf",
                    code: -12,
                    userInfo: [NSLocalizedDescriptionKey: "未检测到可导出的打印页面内容"]
                )
            }

            guard UIGraphicsBeginPDFContextToFile(fileURL.path, geometry.paperRect, nil) else {
                throw NSError(
                    domain: "NativeIOSKit.ExportPdf",
                    code: -13,
                    userInfo: [NSLocalizedDescriptionKey: "无法创建临时 PDF 输出文件"]
                )
            }
            renderer.prepare(forDrawingPages: NSRange(location: 0, length: pageCount))
            let pdfBounds = UIGraphicsGetPDFContextBounds()

            for pageIndex in 0..<pageCount {
                autoreleasepool {
                    UIGraphicsBeginPDFPage()
                    renderer.drawPage(at: pageIndex, in: pdfBounds)
                }
            }
            UIGraphicsEndPDFContext()
            renderedPageCount = pageCount
        }

        // 脱离 @MainActor 在后台线程通过轻量 CGPDFDocument 校验页数与文件大小
        let (verifiedPageCount, fileSizeBytes): (Int, Int) = await Task.detached(priority: .userInitiated) {
            let pages = CGPDFDocument(fileURL as CFURL)?.numberOfPages ?? 0
            let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path)
            let size = (attrs?[.size] as? NSNumber)?.intValue ?? 0
            return (pages, size)
        }.value

        guard fileSizeBytes > 0, verifiedPageCount > 0 else {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -14,
                userInfo: [NSLocalizedDescriptionKey: "生成的 PDF 文件为空或已损坏"]
            )
        }

        if !effectivePageRects.isEmpty && verifiedPageCount != renderedPageCount {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -15,
                userInfo: [NSLocalizedDescriptionKey: "PDF 页数校验失败：预期 \(renderedPageCount) 页，实际 \(verifiedPageCount) 页"]
            )
        }

        if !didExpandOversized, let expected = expectedPageCount, expected > 0, verifiedPageCount != expected {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -16,
                userInfo: [NSLocalizedDescriptionKey: "PDF 页数与排版页数不一致：预期 \(expected) 页，实际 \(verifiedPageCount) 页"]
            )
        }

        cleanupTempDirOnExit = false
        return GeneratedVectorPdfArtifact(
            exportDirURL: exportDirURL,
            fileURL: fileURL,
            safeFileName: safeFileName,
            pageCount: verifiedPageCount,
            fileSizeBytes: fileSizeBytes
        )
    }

    @objc public func exportPdf(_ call: CAPPluginCall) {
        let rawFilename = call.getString("filename") ?? "mistake-book"
        let paperSize = call.getString("paperSize") ?? "a4"
        let requestedContentHeightMm = call.getDouble("contentHeightMm")
        let expectedPageCount = call.getInt("expectedPageCount")
        let parsedPageRects = Self.parsePageRects(call.getArray("pageRects"))

        Task { @MainActor [weak self] in
            guard let self = self,
                  let webView = self.bridge?.webView else {
                call.reject("WebView 当前不可用，无法导出 PDF")
                return
            }

            if self.isExportingPdf {
                call.reject("当前正在导出或打印 PDF，请稍候完成后再试")
                return
            }
            self.isExportingPdf = true

            var releaseLockOnExit = true
            defer {
                if releaseLockOnExit {
                    self.isExportingPdf = false
                }
            }

            let artifact: GeneratedVectorPdfArtifact
            do {
                artifact = try await self.generateVerifiedVectorPdfToTempDir(
                    webView: webView,
                    rawFilename: rawFilename,
                    paperSize: paperSize,
                    requestedContentHeightMm: requestedContentHeightMm,
                    expectedPageCount: expectedPageCount,
                    parsedPageRects: parsedPageRects
                )
            } catch {
                call.reject(error.localizedDescription, nil, error)
                return
            }

            var cleanupTempDirOnExit = true
            defer {
                if cleanupTempDirOnExit {
                    try? FileManager.default.removeItem(at: artifact.exportDirURL)
                }
            }

            // 弹窗展示前二次校验 PDF 可读性与非空文件大小，避免向系统分享面板传入损坏或被回收的临时文件
            let filePath = artifact.fileURL.path
            guard FileManager.default.isReadableFile(atPath: filePath) else {
                call.reject("生成的 PDF 文件不可读，请重试 (reason=file_unreadable)", "file_unreadable")
                return
            }
            let verifiedAttrs = try? FileManager.default.attributesOfItem(atPath: filePath)
            let verifiedSize = (verifiedAttrs?[.size] as? NSNumber)?.int64Value ?? 0
            guard verifiedSize > 0 else {
                call.reject("生成的 PDF 文件为空，请重试 (reason=file_empty)", "file_empty")
                return
            }

            let activityVC = UIActivityViewController(
                activityItems: [artifact.fileURL],
                applicationActivities: nil
            )

            // 严禁在分享面板展示期间删除临时 PDF；待 completionWithItemsHandler 或 presentationControllerDidDismiss 触发后再清理临时目录、释放互斥锁并回传前端恢复原生 TopBar
            let gate = MainActorOnceGate()
            let completeShare: @MainActor () -> Void = { [weak self] in
                guard !gate.hasResolved else { return }
                gate.hasResolved = true
                self?.activeShareDismissDelegate = nil
                try? FileManager.default.removeItem(at: artifact.exportDirURL)
                self?.isExportingPdf = false
                call.resolve([
                    "fileName": artifact.safeFileName,
                    "pageCount": artifact.pageCount,
                    "sizeBytes": artifact.fileSizeBytes
                ])
            }

            let dismissDelegate = AlertPopoverDismissDelegate {
                completeShare()
            }
            self.activeShareDismissDelegate = dismissDelegate
            activityVC.presentationController?.delegate = dismissDelegate

            activityVC.completionWithItemsHandler = { _, _, _, _ in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        completeShare()
                    }
                }
            }

            // 移交临时目录与互斥锁生命周期给 Share Sheet 流程与回调
            cleanupTempDirOnExit = false
            releaseLockOnExit = false
            self.presentActivityControllerWhenReady(
                activityVC: activityVC,
                artifact: artifact,
                call: call,
                gate: gate,
                attempt: 0
            )
        }
    }

    @MainActor
    private struct TopPresentingLookupResult {
        let viewController: UIViewController?
        let isTransitioning: Bool
        let isAlreadyPresentingActivity: Bool
        let hasWindow: Bool
        let diagnosticReason: String?
    }

    @MainActor
    private func findTopPresentingViewController() -> TopPresentingLookupResult {
        let windowScenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let activeScene = windowScenes.first(where: { $0.activationState == .foregroundActive })
            ?? windowScenes.first(where: { $0.activationState == .foregroundInactive })

        let sceneWindow = activeScene?.windows.first(where: { $0.isKeyWindow && !$0.isHidden && $0.alpha > 0.01 })
            ?? activeScene?.windows.first(where: { !$0.isHidden && $0.alpha > 0.01 && $0.rootViewController != nil })
            ?? self.bridge?.viewController?.viewIfLoaded?.window

        guard let root = sceneWindow?.rootViewController ?? self.bridge?.viewController else {
            return TopPresentingLookupResult(
                viewController: nil,
                isTransitioning: false,
                isAlreadyPresentingActivity: false,
                hasWindow: sceneWindow != nil,
                diagnosticReason: "window_missing"
            )
        }

        var current = root
        var isTransitioning = current.isBeingDismissed || current.isBeingPresented || current.transitionCoordinator != nil
        while let presented = current.presentedViewController {
            if presented is UIActivityViewController {
                return TopPresentingLookupResult(
                    viewController: current,
                    isTransitioning: presented.isBeingDismissed || presented.transitionCoordinator != nil,
                    isAlreadyPresentingActivity: true,
                    hasWindow: (current.viewIfLoaded?.window ?? sceneWindow) != nil,
                    diagnosticReason: "already_presenting"
                )
            }
            if presented.isBeingDismissed || presented.isBeingPresented || presented.transitionCoordinator != nil {
                isTransitioning = true
            }
            if presented.isBeingDismissed {
                break
            }
            current = presented
        }

        let hasWindow = (current.viewIfLoaded?.window ?? sceneWindow) != nil
        if current.isBeingDismissed || current.isBeingPresented || current.transitionCoordinator != nil {
            isTransitioning = true
        }
        if current.presentedViewController != nil {
            isTransitioning = true
        }

        let reason: String?
        if !hasWindow {
            reason = "window_missing"
        } else if isTransitioning {
            reason = "transition_active"
        } else if current.presentedViewController != nil {
            reason = "already_presenting"
        } else {
            reason = nil
        }

        return TopPresentingLookupResult(
            viewController: current,
            isTransitioning: isTransitioning,
            isAlreadyPresentingActivity: false,
            hasWindow: hasWindow,
            diagnosticReason: reason
        )
    }

    @MainActor
    private func presentActivityControllerWhenReady(
        activityVC: UIActivityViewController,
        artifact: GeneratedVectorPdfArtifact,
        call: CAPPluginCall,
        gate: MainActorOnceGate,
        attempt: Int
    ) {
        let maxAttempts = 8
        let retryDelay: TimeInterval = 0.05

        let rejectShare: @MainActor (String, String) -> Void = { [weak self] message, reason in
            guard !gate.hasResolved else { return }
            gate.hasResolved = true
            self?.activeShareDismissDelegate = nil
            try? FileManager.default.removeItem(at: artifact.exportDirURL)
            self?.isExportingPdf = false
            call.reject("\(message) (reason=\(reason))", reason)
        }

        guard !gate.hasResolved else { return }

        let lookup = findTopPresentingViewController()
        if lookup.isAlreadyPresentingActivity {
            if lookup.isTransitioning && attempt < maxAttempts {
                DispatchQueue.main.asyncAfter(deadline: .now() + retryDelay) { [weak self] in
                    MainActor.assumeIsolated {
                        self?.presentActivityControllerWhenReady(
                            activityVC: activityVC,
                            artifact: artifact,
                            call: call,
                            gate: gate,
                            attempt: attempt + 1
                        )
                    }
                }
                return
            }
            rejectShare("当前正在分享文件，请先关闭分享面板后再试", "already_presenting")
            return
        }

        guard let presentingVC = lookup.viewController, lookup.hasWindow else {
            if attempt < maxAttempts {
                DispatchQueue.main.asyncAfter(deadline: .now() + retryDelay) { [weak self] in
                    MainActor.assumeIsolated {
                        self?.presentActivityControllerWhenReady(
                            activityVC: activityVC,
                            artifact: artifact,
                            call: call,
                            gate: gate,
                            attempt: attempt + 1
                        )
                    }
                }
                return
            }
            rejectShare("未找到可用的顶层视图控制器以弹出分享面板", "window_missing")
            return
        }

        if lookup.isTransitioning || presentingVC.presentedViewController != nil {
            if attempt < maxAttempts {
                if let coordinator = presentingVC.presentedViewController?.transitionCoordinator ?? presentingVC.transitionCoordinator {
                    let didRetry = MainActorOnceGate()
                    let scheduleRetry: @MainActor () -> Void = { [weak self] in
                        guard !didRetry.hasResolved else { return }
                        didRetry.hasResolved = true
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                self?.presentActivityControllerWhenReady(
                                    activityVC: activityVC,
                                    artifact: artifact,
                                    call: call,
                                    gate: gate,
                                    attempt: attempt + 1
                                )
                            }
                        }
                    }
                    _ = coordinator.animate(alongsideTransition: nil) { _ in
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated {
                                scheduleRetry()
                            }
                        }
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + retryDelay) {
                        MainActor.assumeIsolated {
                            scheduleRetry()
                        }
                    }
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + retryDelay) { [weak self] in
                        MainActor.assumeIsolated {
                            self?.presentActivityControllerWhenReady(
                                activityVC: activityVC,
                                artifact: artifact,
                                call: call,
                                gate: gate,
                                attempt: attempt + 1
                            )
                        }
                    }
                }
                return
            }
            let reason = lookup.isTransitioning ? "transition_active" : (lookup.diagnosticReason ?? "already_presenting")
            rejectShare("当前页面正在转场，无法弹出系统分享面板，请稍后重试", reason)
            return
        }

        if let popover = activityVC.popoverPresentationController {
            let candidateView: UIView? = presentingVC.view?.window ?? presentingVC.view
            let isCandidateUsable: (UIView?) -> Bool = { view in
                guard let view = view, view.bounds.width > 0, view.bounds.height > 0 else {
                    return false
                }
                return (view is UIWindow) ? !view.isHidden : (view.window != nil)
            }
            let resolvedSourceView: UIView?
            if isCandidateUsable(candidateView) {
                resolvedSourceView = candidateView
            } else if isCandidateUsable(presentingVC.view) {
                resolvedSourceView = presentingVC.view
            } else {
                resolvedSourceView = nil
            }
            guard let sourceView = resolvedSourceView else {
                rejectShare("当前视图尚未挂载到屏幕，无法定位分享弹窗", "window_missing")
                return
            }
            let rectWidth = min(1, sourceView.bounds.width)
            let rectHeight = min(1, sourceView.bounds.height)
            let rectX = max(0, min(sourceView.bounds.width - rectWidth, sourceView.bounds.midX - rectWidth / 2))
            let rectY = max(0, min(sourceView.bounds.height - rectHeight, sourceView.bounds.midY - rectHeight / 2))
            popover.sourceView = sourceView
            popover.sourceRect = CGRect(x: rectX, y: rectY, width: rectWidth, height: rectHeight)
            popover.permittedArrowDirections = []
        }

        presentingVC.present(activityVC, animated: true, completion: nil)

        // 延迟安全校验：避免 UIKit 排队展示 Share Sheet 时误判失败并提前删掉临时 PDF；仅在 1500ms 后仍未挂入窗口层级时回收锁与目录
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak presentingVC, weak activityVC] in
            MainActor.assumeIsolated {
                guard !gate.hasResolved else { return }
                guard let activityVC else {
                    rejectShare("系统分享面板未能完成展示，请稍后重试", "present_deferred_timeout")
                    return
                }
                let attachedToPresenter = presentingVC?.presentedViewController === activityVC
                let hasPresentingVC = activityVC.presentingViewController != nil
                let hasWindow = activityVC.viewIfLoaded?.window != nil
                if !attachedToPresenter && !hasPresentingVC && !hasWindow {
                    let reason: String
                    if presentingVC?.viewIfLoaded?.window == nil {
                        reason = "window_missing"
                    } else if presentingVC?.transitionCoordinator != nil || presentingVC?.isBeingDismissed == true {
                        reason = "transition_active"
                    } else if presentingVC?.presentedViewController != nil {
                        reason = "already_presenting"
                    } else {
                        reason = "present_deferred_timeout"
                    }
                    rejectShare("无法弹出系统分享面板，请稍后重试", reason)
                }
            }
        }
    }

    /// 确定性矢量 PDF 直连系统打印（弃用 webView.viewPrintFormatter，杜绝 AirPrint 默认页边距差值导致每页后翻倍裂出空白页）
    @objc public func printPdf(_ call: CAPPluginCall) {
        let rawFilename = call.getString("filename") ?? "mistake-book"
        let paperSize = call.getString("paperSize") ?? "a4"
        let requestedContentHeightMm = call.getDouble("contentHeightMm")
        let expectedPageCount = call.getInt("expectedPageCount")
        let parsedPageRects = Self.parsePageRects(call.getArray("pageRects"))

        Task { @MainActor [weak self] in
            guard let self = self,
                  let webView = self.bridge?.webView else {
                call.reject("WebView 当前不可用，无法调用系统打印")
                return
            }

            guard UIPrintInteractionController.isPrintingAvailable else {
                call.reject("当前设备暂不支持系统打印服务")
                return
            }

            if self.isExportingPdf {
                call.reject("当前正在导出或打印 PDF，请稍候完成后再试")
                return
            }
            self.isExportingPdf = true

            var releaseLockOnExit = true
            defer {
                if releaseLockOnExit {
                    self.isExportingPdf = false
                }
            }

            let artifact: GeneratedVectorPdfArtifact
            do {
                artifact = try await self.generateVerifiedVectorPdfToTempDir(
                    webView: webView,
                    rawFilename: rawFilename,
                    paperSize: paperSize,
                    requestedContentHeightMm: requestedContentHeightMm,
                    expectedPageCount: expectedPageCount,
                    parsedPageRects: parsedPageRects
                )
            } catch {
                call.reject(error.localizedDescription, nil, error)
                return
            }

            var cleanupTempDirOnExit = true
            defer {
                if cleanupTempDirOnExit {
                    try? FileManager.default.removeItem(at: artifact.exportDirURL)
                }
            }

            guard UIPrintInteractionController.canPrint(artifact.fileURL) else {
                call.reject("系统打印服务无法读取生成的矢量 PDF 文件")
                return
            }

            let printController = UIPrintInteractionController.shared
            let printInfo = UIPrintInfo(dictionary: nil)
            let jobTitle = artifact.safeFileName.hasSuffix(".pdf")
                ? String(artifact.safeFileName.dropLast(4))
                : artifact.safeFileName
            printInfo.jobName = jobTitle.isEmpty ? "mistake-book" : jobTitle
            printInfo.outputType = .general
            printInfo.orientation = .portrait
            printController.printInfo = printInfo
            printController.printFormatter = nil
            printController.printPageRenderer = nil
            printController.printingItem = artifact.fileURL
            printController.showsNumberOfCopies = true

            // 打印面板关闭后再清理临时 PDF 文件并释放互斥锁，前端在 resolve 后恢复原生 TopBar
            let gate = MainActorOnceGate()
            let completePrint: @MainActor (Bool, Error?) -> Void = { [weak self] completed, error in
                guard !gate.hasResolved else { return }
                gate.hasResolved = true
                printController.printingItem = nil
                try? FileManager.default.removeItem(at: artifact.exportDirURL)
                self?.isExportingPdf = false
                if let error = error {
                    call.reject("系统打印失败：\(error.localizedDescription)", nil, error)
                } else {
                    call.resolve([
                        "printed": completed,
                        "fileName": artifact.safeFileName,
                        "pageCount": artifact.pageCount
                    ])
                }
            }

            let completionHandler: UIPrintInteractionController.CompletionHandler = { _, completed, error in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        completePrint(completed, error)
                    }
                }
            }

            // 移交临时目录与互斥锁生命周期给系统打印面板回调
            cleanupTempDirOnExit = false
            releaseLockOnExit = false

            let presented: Bool
            if let sourceView = self.bridge?.viewController?.view,
               sourceView.window != nil,
               (sourceView.traitCollection.horizontalSizeClass == .regular || sourceView.bounds.width >= 600) {
                let anchorRect = CGRect(
                    x: max(1, sourceView.bounds.midX),
                    y: max(1, sourceView.bounds.midY),
                    width: 1,
                    height: 1
                )
                presented = printController.present(
                    from: anchorRect,
                    in: sourceView,
                    animated: true,
                    completionHandler: completionHandler
                )
            } else {
                presented = printController.present(
                    animated: true,
                    completionHandler: completionHandler
                )
            }

            if !presented {
                let presentError = NSError(
                    domain: "NativeIOSKit.PrintPdf",
                    code: -20,
                    userInfo: [NSLocalizedDescriptionKey: "无法弹出系统打印面板，请稍后重试"]
                )
                completePrint(false, presentError)
            }
        }
    }

    private static func parsePageRects(_ raw: [Any]?) -> [CGRect] {
        guard let list = raw else { return [] }
        let maxRectCount = 200
        var rects: [CGRect] = []
        rects.reserveCapacity(min(list.count, maxRectCount))
        for item in list {
            if rects.count >= maxRectCount { break }
            guard let dict = item as? [String: Any] else { continue }
            guard let x = (dict["x"] as? NSNumber)?.doubleValue,
                  let y = (dict["y"] as? NSNumber)?.doubleValue,
                  let width = (dict["width"] as? NSNumber)?.doubleValue,
                  let height = (dict["height"] as? NSNumber)?.doubleValue,
                  x.isFinite, y.isFinite, width.isFinite, height.isFinite,
                  width > 1.0, width <= 10_000.0,
                  height > 1.0, height <= 100_000.0,
                  abs(x) <= 100_000.0, abs(y) <= 100_000.0 else {
                continue
            }
            rects.append(CGRect(x: x, y: y, width: width, height: height))
        }
        return rects
    }

    private static func expandOversizedPageRectsIfNeeded(
        pageRects: [CGRect],
        paperSize: String
    ) -> (rects: [CGRect], didExpand: Bool) {
        let normalizedPaper = paperSize.lowercased()
        guard normalizedPaper != "thermal80" && normalizedPaper != "thermal58" else {
            return (pageRects, false)
        }
        let maxExpandedRects = 200
        var result: [CGRect] = []
        result.reserveCapacity(min(pageRects.count, maxExpandedRects))
        var didExpand = false

        for rect in pageRects {
            if result.count >= maxExpandedRects { break }
            let targetBox = Self.resolveTargetPageRect(
                paperSize: normalizedPaper,
                pageRect: rect,
                contentHeightMm: nil
            )
            let singlePageHeight = rect.width * (targetBox.height / max(targetBox.width, 1.0))
            guard singlePageHeight.isFinite, singlePageHeight > 1.0, rect.height > singlePageHeight + 2.0 else {
                result.append(rect)
                continue
            }
            didExpand = true
            var offsetY: CGFloat = 0
            var sliceCount = 0
            while offsetY < rect.height && result.count < maxExpandedRects {
                let remaining = rect.height - offsetY
                if sliceCount > 0 && remaining <= 2.0 {
                    break
                }
                let sliceH = min(singlePageHeight, remaining)
                let nextOffsetY = offsetY + sliceH
                guard sliceH > 0, nextOffsetY > offsetY else {
                    break
                }
                result.append(CGRect(
                    x: rect.origin.x,
                    y: rect.origin.y + offsetY,
                    width: rect.width,
                    height: sliceH
                ))
                offsetY = nextOffsetY
                sliceCount += 1
            }
        }
        return (result, didExpand)
    }

    private static func resolveTargetPageRect(
        paperSize: String,
        pageRect: CGRect,
        contentHeightMm: Double?
    ) -> CGRect {
        let ptPerMm: CGFloat = 72.0 / 25.4
        let normalizedPaper = paperSize.lowercased()
        switch normalizedPaper {
        case "b5":
            // ISO B5: 176mm × 250mm = 498.90pt × 708.66pt
            return CGRect(x: 0, y: 0, width: 498.90, height: 708.66)
        case "thermal80", "thermal58":
            let widthMm: CGFloat = normalizedPaper == "thermal58" ? 58.0 : 80.0
            let targetWidthPt = widthMm * ptPerMm
            let ratioHeightPt = targetWidthPt * (pageRect.height / max(pageRect.width, 1.0))
            let measuredHeightPt: CGFloat
            if let measuredMm = contentHeightMm, measuredMm.isFinite, measuredMm > 0 {
                measuredHeightPt = max(ratioHeightPt, CGFloat(measuredMm) * ptPerMm)
            } else {
                measuredHeightPt = ratioHeightPt
            }
            let minHeightPt = 60.0 * ptPerMm
            let maxHeightPt = 2000.0 * ptPerMm
            let clampedHeightPt = min(maxHeightPt, max(minHeightPt, measuredHeightPt))
            return CGRect(x: 0, y: 0, width: targetWidthPt, height: clampedHeightPt)
        default:
            // ISO A4: 210mm × 297mm = 595.28pt × 841.89pt
            return CGRect(x: 0, y: 0, width: 595.28, height: 841.89)
        }
    }

    @MainActor
    private static func createWebViewPdfData(
        webView: WKWebView,
        configuration: WKPDFConfiguration
    ) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            webView.createPDF(configuration: configuration) { result in
                switch result {
                case .success(let data):
                    continuation.resume(returning: data)
                case .failure(let error):
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// 磁盘流式逐页矢量 PDF 生成：每页经 WKWebView.createPDF 渲染后立即在 autoreleasepool 内写入 CGContext 磁盘流并释放单页缓冲
    @MainActor
    private static func renderDeterministicVectorPdfToDisk(
        webView: WKWebView,
        pageRects: [CGRect],
        paperSize: String,
        contentHeightMm: Double?,
        outputURL: URL
    ) async throws -> Int {
        guard let firstRect = pageRects.first else {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "未检测到可导出的打印页面内容"]
            )
        }

        var initialMediaBox = Self.resolveTargetPageRect(
            paperSize: paperSize,
            pageRect: firstRect,
            contentHeightMm: contentHeightMm
        )
        guard let pdfContext = CGContext(outputURL as CFURL, mediaBox: &initialMediaBox, nil) else {
            throw NSError(
                domain: "NativeIOSKit.ExportPdf",
                code: -3,
                userInfo: [NSLocalizedDescriptionKey: "无法初始化磁盘流式 PDF 上下文"]
            )
        }

        var writtenPages = 0
        defer {
            pdfContext.closePDF()
        }

        for pageRect in pageRects {
            let config = WKPDFConfiguration()
            config.rect = pageRect

            let singlePageData = try await Self.createWebViewPdfData(
                webView: webView,
                configuration: config
            )

            try autoreleasepool {
                guard let provider = CGDataProvider(data: singlePageData as CFData),
                      let cgDoc = CGPDFDocument(provider),
                      let cgPage = cgDoc.page(at: 1) else {
                    throw NSError(
                        domain: "NativeIOSKit.ExportPdf",
                        code: -1,
                        userInfo: [NSLocalizedDescriptionKey: "无法解析单页矢量 PDF 渲染结果"]
                    )
                }

                var targetRect = Self.resolveTargetPageRect(
                    paperSize: paperSize,
                    pageRect: pageRect,
                    contentHeightMm: contentHeightMm
                )
                let mediaBoxData = Data(bytes: &targetRect, count: MemoryLayout<CGRect>.size)
                let pageInfo: [CFString: Any] = [
                    kCGPDFContextMediaBox: mediaBoxData
                ]
                pdfContext.beginPDFPage(pageInfo as CFDictionary)
                pdfContext.saveGState()

                // 纯白物理纸底（CGContext PDF 坐标系本身为左下角原点、Y 轴向上，与 drawPDFPage 一致，无需翻转）
                pdfContext.setFillColor(UIColor.white.cgColor)
                pdfContext.fill(targetRect)

                let sourceBox = cgPage.getBoxRect(.mediaBox)
                let srcW = max(sourceBox.width, 1.0)
                let srcH = max(sourceBox.height, 1.0)
                let scale = min(targetRect.width / srcW, targetRect.height / srcH)
                let drawnW = srcW * scale
                let drawnH = srcH * scale
                let offsetX = (targetRect.width - drawnW) * 0.5
                // 顶对齐：PDF 左下角坐标系中顶部位于 y = targetRect.height
                let offsetY = targetRect.height - drawnH

                pdfContext.translateBy(x: offsetX, y: offsetY)
                pdfContext.scaleBy(x: scale, y: scale)
                pdfContext.translateBy(x: -sourceBox.origin.x, y: -sourceBox.origin.y)
                pdfContext.drawPDFPage(cgPage)

                pdfContext.restoreGState()
                pdfContext.endPDFPage()
            }

            writtenPages += 1
        }

        return writtenPages
    }

    private static func resolvePaperGeometry(
        for paperSize: String,
        contentHeightMm: Double?
    ) -> (paperRect: CGRect, printableRect: CGRect) {
        // 统一「唯一页边距真相源」：原生外部页边距恒为 0，物理留白完全由前端 .print-page 内部 padding 控制
        let ptPerMm: CGFloat = 72.0 / 25.4

        switch paperSize.lowercased() {
        case "b5":
            let paper = CGRect(x: 0, y: 0, width: 498.90, height: 708.66)
            return (paper, paper)
        case "thermal80", "thermal58":
            let widthMm: CGFloat = paperSize.lowercased() == "thermal58" ? 58.0 : 80.0
            let minPaperHeightMm: CGFloat = 60.0
            let maxPaperHeightMm: CGFloat = 2000.0
            let rawTotalHeightMm: CGFloat
            if let measured = contentHeightMm, measured.isFinite, measured > 0 {
                rawTotalHeightMm = CGFloat(measured) + 2.0
            } else {
                rawTotalHeightMm = 297.0
            }
            let clampedHeightMm = min(maxPaperHeightMm, max(minPaperHeightMm, rawTotalHeightMm))
            let paper = CGRect(
                x: 0,
                y: 0,
                width: widthMm * ptPerMm,
                height: clampedHeightMm * ptPerMm
            )
            return (paper, paper)
        default:
            let paper = CGRect(x: 0, y: 0, width: 595.28, height: 841.89)
            return (paper, paper)
        }
    }

    private static let windowsReservedDeviceNames: Set<String> = [
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    ]

    private static func isBlockedControlOrBidiScalar(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        if v <= 0x1F || (v >= 0x7F && v <= 0x9F) {
            return true
        }
        if v == 0x061C || v == 0x200E || v == 0x200F {
            return true
        }
        if (v >= 0x202A && v <= 0x202E) || (v >= 0x2066 && v <= 0x2069) {
            return true
        }
        return false
    }

    private static func truncateUtf8Safe(_ input: String, maxBytes: Int) -> String {
        guard maxBytes > 0, !input.isEmpty else { return "" }
        var used = 0
        var out = ""
        for ch in input {
            let bytes = ch.utf8.count
            if used + bytes > maxBytes {
                break
            }
            out.append(ch)
            used += bytes
        }
        return out
    }

    private static func sanitizePdfFileName(_ raw: String) -> String {
        let bounded = String(raw.prefix(512))
        var filteredScalars = String.UnicodeScalarView()
        let invalidPunctuation: Set<Unicode.Scalar> = ["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]
        for scalar in bounded.unicodeScalars {
            if isBlockedControlOrBidiScalar(scalar) {
                continue
            }
            if invalidPunctuation.contains(scalar) {
                filteredScalars.append(" ")
            } else {
                filteredScalars.append(scalar)
            }
        }

        let trimmedChars = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))
        var cleaned = String(filteredScalars)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: trimmedChars)

        if cleaned.lowercased().hasSuffix(".pdf") {
            cleaned = String(cleaned.dropLast(4)).trimmingCharacters(in: trimmedChars)
        }

        if cleaned.isEmpty {
            cleaned = "mistake-book"
        }

        let stem = cleaned.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
            .first
            .map { String($0).uppercased() } ?? ""
        if windowsReservedDeviceNames.contains(stem) {
            cleaned = "_\(cleaned)"
        }

        // UTF-8 字节预算（总长含 `.pdf` 严格 ≤ 200 字节），按 Character 边界截断防止切碎多字节码点或触发 ENAMETOOLONG
        let maxBaseBytes = 196
        var baseName = truncateUtf8Safe(cleaned, maxBytes: maxBaseBytes)
            .trimmingCharacters(in: trimmedChars)
        if baseName.isEmpty {
            baseName = "mistake-book"
        }

        return "\(baseName).pdf"
    }

    // MARK: - Apple Vision 高分 OCR 坐标骨架（EXIF 方向校正 + 禁用语言纠错 + 子串精确框）

    private static func cgImageOrientation(from orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch orientation {
        case .up: return .up
        case .down: return .down
        case .left: return .left
        case .right: return .right
        case .upMirrored: return .upMirrored
        case .downMirrored: return .downMirrored
        case .leftMirrored: return .leftMirrored
        case .rightMirrored: return .rightMirrored
        @unknown default: return .up
        }
    }

    private static func visionRectToTopLeft1000(_ rect: CGRect) -> [Int] {
        var ymin = Int(round((1.0 - (rect.origin.y + rect.size.height)) * 1000.0))
        var xmin = Int(round(rect.origin.x * 1000.0))
        var ymax = Int(round((1.0 - rect.origin.y) * 1000.0))
        var xmax = Int(round((rect.origin.x + rect.size.width) * 1000.0))
        ymin = max(0, min(1000, ymin))
        xmin = max(0, min(1000, xmin))
        ymax = max(0, min(1000, ymax))
        xmax = max(0, min(1000, xmax))
        if ymin > ymax { swap(&ymin, &ymax) }
        if xmin > xmax { swap(&xmin, &xmax) }
        if ymax <= ymin {
            if ymin >= 1000 { ymin = 999; ymax = 1000 } else { ymax = ymin + 1 }
        }
        if xmax <= xmin {
            if xmin >= 1000 { xmin = 999; xmax = 1000 } else { xmax = xmin + 1 }
        }
        return [ymin, xmin, ymax, xmax]
    }

    private static let maxOcrBase64PayloadBytes = 28_000_000
    private static let maxOcrFileBytes = 20 * 1024 * 1024
    private static let maxOcrThumbnailPixelSize = 3072

    private static let ocrTokenRegexes: [(index: Int, regex: NSRegularExpression)] = {
        let patterns = [
            // 行首题号或大题头
            "^\\s*(?:\\d{1,3}[\\.．、\\s]|[（(]\\s*\\d{1,2}\\s*[)）]|【[^】]{1,12}】|例\\s*\\d+)",
            // 右括号紧接中文或连续中文正文片段（ICU 正则使用 \uXXXX 语法）
            "[)）]?\\s*[\\u4e00-\\u9fa5][\\u4e00-\\u9fa5，。、；：！？（）()]*",
            // 空白切分兜底词段
            "\\S+"
        ]
        var compiled: [(index: Int, regex: NSRegularExpression)] = []
        for (idx, pattern) in patterns.enumerated() {
            if let regex = try? NSRegularExpression(pattern: pattern, options: []) {
                compiled.append((index: idx, regex: regex))
            }
        }
        return compiled
    }()

    private static func isPathInsideAllowedOcrDirectories(_ url: URL) -> Bool {
        let resolvedPath = url.standardizedFileURL.resolvingSymlinksInPath().path
        let fm = FileManager.default
        var allowedRoots: [String] = [
            fm.temporaryDirectory.standardizedFileURL.resolvingSymlinksInPath().path
        ]
        if let cachesURL = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
            allowedRoots.append(cachesURL.standardizedFileURL.resolvingSymlinksInPath().path)
        }
        for root in allowedRoots {
            let prefix = root.hasSuffix("/") ? root : root + "/"
            if resolvedPath.hasPrefix(prefix) {
                return true
            }
        }
        return false
    }

    private static func loadImageDataForOcr(dataUrl: String?, base64: String?, filePath: String?) -> Data? {
        if let rawUrl = dataUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !rawUrl.isEmpty {
            let payload: String
            if let commaIdx = rawUrl.firstIndex(of: ",") {
                payload = String(rawUrl[rawUrl.index(after: commaIdx)...])
            } else {
                payload = rawUrl
            }
            guard payload.utf8.count <= maxOcrBase64PayloadBytes else { return nil }
            return Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
        }
        if let rawB64 = base64?.trimmingCharacters(in: .whitespacesAndNewlines), !rawB64.isEmpty {
            guard rawB64.utf8.count <= maxOcrBase64PayloadBytes else { return nil }
            return Data(base64Encoded: rawB64, options: .ignoreUnknownCharacters)
        }
        if let rawPath = filePath?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPath.isEmpty {
            let url = rawPath.hasPrefix("file://") ? URL(string: rawPath) : URL(fileURLWithPath: rawPath)
            guard let fileUrl = url, fileUrl.isFileURL else { return nil }
            let resolvedUrl = fileUrl.standardizedFileURL.resolvingSymlinksInPath()
            guard isPathInsideAllowedOcrDirectories(resolvedUrl) else { return nil }
            guard let values = try? resolvedUrl.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  values.isRegularFile == true,
                  let fileSize = values.fileSize,
                  fileSize > 0,
                  fileSize <= maxOcrFileBytes else {
                return nil
            }
            return try? Data(contentsOf: resolvedUrl, options: [.mappedIfSafe])
        }
        return nil
    }

    private static func decodeDownsampledCgImage(from data: Data, maxPixelSize: Int) -> CGImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return nil
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: false
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary)
    }

    private static func extractOcrTokens(from candidate: VNRecognizedText) -> [[String: Any]] {
        let text = candidate.string
        let fullRange = NSRange(location: 0, length: (text as NSString).length)
        var seenRanges = Set<String>()
        var tokens: [[String: Any]] = []

        for entry in ocrTokenRegexes {
            if entry.index == 2 && !tokens.isEmpty && !text.contains(" ") {
                continue
            }
            let matches = entry.regex.matches(in: text, options: [], range: fullRange)
            for match in matches {
                let nsRange = match.range
                guard nsRange.length > 0 else { continue }
                let key = "\(nsRange.location):\(nsRange.length)"
                if seenRanges.contains(key) { continue }
                guard let swiftRange = Range(nsRange, in: text) else { continue }
                let subText = String(text[swiftRange]).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !subText.isEmpty else { continue }
                guard let boxObs = try? candidate.boundingBox(for: swiftRange) else { continue }
                seenRanges.insert(key)
                tokens.append([
                    "text": subText,
                    "bbox": visionRectToTopLeft1000(boxObs.boundingBox)
                ])
            }
        }
        return tokens
    }

    @objc func recognizeTextLayout(_ call: CAPPluginCall) {
        let dataUrl = call.getString("dataUrl")
        let base64 = call.getString("base64")
        let filePath = call.getString("filePath")
        let startTime = CFAbsoluteTimeGetCurrent()

        DispatchQueue.global(qos: .userInitiated).async {
            autoreleasepool {
                let makeFallback: () -> [String: Any] = {
                    let elapsed = max(0, Int(round((CFAbsoluteTimeGetCurrent() - startTime) * 1000.0)))
                    return [
                        "supported": false,
                        "engine": "none",
                        "elapsedMs": elapsed,
                        "lines": []
                    ]
                }

                guard let data = Self.loadImageDataForOcr(dataUrl: dataUrl, base64: base64, filePath: filePath),
                      let cgImage = Self.decodeDownsampledCgImage(from: data, maxPixelSize: Self.maxOcrThumbnailPixelSize) else {
                    call.resolve(makeFallback())
                    return
                }

                let request = VNRecognizeTextRequest()
                request.recognitionLevel = .accurate
                request.recognitionLanguages = ["zh-Hans", "en-US"]
                request.usesLanguageCorrection = false

                // Thumbnail 已应用 CreateThumbnailWithTransform，方向已归一化为 .up
                let handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
                do {
                    try handler.perform([request])
                } catch {
                    call.resolve(makeFallback())
                    return
                }

                var lines: [[String: Any]] = []
                if let observations = request.results {
                    for obs in observations {
                        guard let candidate = obs.topCandidates(1).first else { continue }
                        let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
                        if trimmed.isEmpty { continue }
                        var lineDict: [String: Any] = [
                            "text": trimmed,
                            "bbox": Self.visionRectToTopLeft1000(obs.boundingBox),
                            "confidence": Double(candidate.confidence)
                        ]
                        let tokens = Self.extractOcrTokens(from: candidate)
                        if !tokens.isEmpty {
                            lineDict["tokens"] = tokens
                        }
                        lines.append(lineDict)
                    }
                }

                let elapsed = max(0, Int(round((CFAbsoluteTimeGetCurrent() - startTime) * 1000.0)))
                call.resolve([
                    "supported": true,
                    "engine": "apple-vision",
                    "elapsedMs": elapsed,
                    "lines": lines
                ])
            }
        }
    }

    // MARK: - 原生半屏系统相册选择器（PHPickerViewController，零相册权限）

    @objc func pickPhotos(_ call: CAPPluginCall) {
        let multiple = call.getBool("multiple") ?? true
        let requestedMax = call.getInt("maxCount") ?? 20
        let selectionLimit = multiple ? max(1, min(requestedMax, 20)) : 1

        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self = self else {
                    call.resolve(["cancelled": true, "images": []])
                    return
                }
                if self.pendingPhotoPickCall != nil {
                    call.reject("相册选择器已在打开中，请先完成当前选择")
                    return
                }

                guard let rootVC = self.bridge?.viewController else {
                    call.reject("当前页面无法弹出相册选择器，请稍后重试")
                    return
                }
                var topVC: UIViewController = rootVC
                while let presented = topVC.presentedViewController {
                    topVC = presented
                }
                guard topVC.view.window != nil && !topVC.isBeingDismissed && topVC.presentedViewController == nil else {
                    call.reject("当前页面无法弹出相册选择器，请稍后重试")
                    return
                }

                // 保留 picked-photos 根目录，仅清理超过 30 分钟的旧批次子目录，并为本轮选图创建独立 UUID 子目录防止并发互删
                let fm = FileManager.default
                let pickedRootDir = fm.temporaryDirectory
                    .appendingPathComponent("picked-photos", isDirectory: true)
                let pickedDir = pickedRootDir
                    .appendingPathComponent(UUID().uuidString, isDirectory: true)
                do {
                    try fm.createDirectory(at: pickedRootDir, withIntermediateDirectories: true)
                    let now = Date()
                    let staleThreshold: TimeInterval = 30 * 60
                    if let entries = try? fm.contentsOfDirectory(
                        at: pickedRootDir,
                        includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey, .creationDateKey],
                        options: [.skipsHiddenFiles]
                    ) {
                        for entry in entries {
                            let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey, .creationDateKey])
                            guard values?.isDirectory == true,
                                  let timestamp = values?.contentModificationDate ?? values?.creationDate else {
                                continue
                            }
                            if now.timeIntervalSince(timestamp) >= staleThreshold {
                                try? fm.removeItem(at: entry)
                            }
                        }
                    }
                    try fm.createDirectory(at: pickedDir, withIntermediateDirectories: true)
                } catch {
                    call.reject("无法创建临时图片目录，请检查设备存储空间后重试：\(error.localizedDescription)")
                    return
                }

                var config = PHPickerConfiguration()
                config.filter = .images
                config.selectionLimit = selectionLimit
                config.preferredAssetRepresentationMode = .compatible

                let picker = PHPickerViewController(configuration: config)
                picker.modalPresentationStyle = .pageSheet

                if let sheet = picker.sheetPresentationController {
                    sheet.detents = [.medium(), .large()]
                    sheet.selectedDetentIdentifier = .medium
                    sheet.prefersGrabberVisible = true
                    sheet.prefersScrollingExpandsWhenScrolledToEdge = true
                    sheet.prefersEdgeAttachedInCompactHeight = true
                }

                let delegate = NativePhotoPickerDelegate(outputDir: pickedDir) { [weak self] payload in
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            guard let self = self else { return }
                            let pending = self.pendingPhotoPickCall
                            self.pendingPhotoPickCall = nil
                            self.activePhotoPickerDelegate = nil
                            self.activePhotoPickerController = nil
                            pending?.resolve(payload)
                        }
                    }
                }
                self.pendingPhotoPickCall = call
                self.activePhotoPickerDelegate = delegate
                self.activePhotoPickerController = picker
                picker.delegate = delegate
                picker.presentationController?.delegate = delegate

                topVC.present(picker, animated: true) { [weak self, weak picker] in
                    MainActor.assumeIsolated {
                        guard let self = self else { return }
                        if picker?.presentingViewController == nil {
                            let pending = self.pendingPhotoPickCall
                            self.pendingPhotoPickCall = nil
                            self.activePhotoPickerDelegate = nil
                            self.activePhotoPickerController = nil
                            pending?.reject("相册选择器展示失败，请稍后重试")
                        }
                    }
                }
            }
        }
    }
}

// MARK: - 原生半屏 PHPicker 保序导出与防挂起代理

private final class NativePhotoPickerDelegate: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    fileprivate static let maxFileBytes: Int64 = 20 * 1024 * 1024
    fileprivate static let maxConcurrentExports = 2
    fileprivate static let maxFallbackPixelSize: CGFloat = 3072

    private let outputDir: URL
    private let onComplete: ([String: Any]) -> Void
    private let lock = NSLock()
    private var hasFinished = false
    private var activePump: PhotoExportPump?

    init(outputDir: URL, onComplete: @escaping ([String: Any]) -> Void) {
        self.outputDir = outputDir
        self.onComplete = onComplete
    }

    private func finishOnce(_ payload: [String: Any]) {
        lock.lock()
        let shouldFinish = !hasFinished
        hasFinished = true
        activePump = nil
        lock.unlock()
        if shouldFinish {
            onComplete(payload)
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        finishOnce(["cancelled": true, "images": []])
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)

        if results.isEmpty {
            finishOnce(["cancelled": true, "images": []])
            return
        }

        // P2-15: Bounded non-blocking pump (<= 2 concurrent NSItemProvider exports, zero blocked GCD threads)
        let pump = PhotoExportPump(
            providers: results.map { $0.itemProvider },
            outputDir: outputDir,
            maxConcurrent: Self.maxConcurrentExports
        ) { [weak self] images in
            self?.finishOnce([
                "cancelled": images.isEmpty,
                "images": images
            ])
        }
        lock.lock()
        activePump = pump
        lock.unlock()
        pump.start()
    }

    fileprivate static func readHeaderBytes(from url: URL, count: Int) -> [UInt8] {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return [] }
        defer { try? handle.close() }
        let data = (try? handle.read(upToCount: count)) ?? Data()
        return [UInt8](data)
    }

    fileprivate static func downsampleIfNeeded(_ image: UIImage, maxPixelSize: CGFloat) -> UIImage {
        let scale = max(image.scale, 1.0)
        let pixelWidth = image.size.width * scale
        let pixelHeight = image.size.height * scale
        let maxDim = max(pixelWidth, pixelHeight)
        guard maxDim > maxPixelSize, maxDim > 0 else {
            return image
        }
        let ratio = maxPixelSize / maxDim
        let targetSize = CGSize(
            width: max(1, (pixelWidth * ratio).rounded()),
            height: max(1, (pixelHeight * ratio).rounded())
        )
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: targetSize))
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }

    fileprivate static func loadFallbackJpeg(
        provider: NSItemProvider,
        storeResult: @escaping (Data?, String, String) -> Void,
        completion: @escaping () -> Void
    ) {
        guard provider.canLoadObject(ofClass: UIImage.self) else {
            completion()
            return
        }
        provider.loadObject(ofClass: UIImage.self) { object, _ in
            autoreleasepool {
                guard let rawImage = object as? UIImage else { return }
                let prepared = Self.downsampleIfNeeded(rawImage, maxPixelSize: Self.maxFallbackPixelSize)
                if let jpeg = prepared.jpegData(compressionQuality: 0.88),
                   Int64(jpeg.count) <= Self.maxFileBytes {
                    storeResult(jpeg, "jpg", "image/jpeg")
                } else if let smaller = prepared.jpegData(compressionQuality: 0.72),
                          Int64(smaller.count) <= Self.maxFileBytes {
                    storeResult(smaller, "jpg", "image/jpeg")
                }
            }
            completion()
        }
    }

    fileprivate static func detectImageMeta(from provider: NSItemProvider, headerBytes: [UInt8]) -> (String, String) {
        // 优先按真实文件魔数判定实际格式，避免 .compatible 将 HEIC 转码为 JPEG 后扩展名/MIME 错配
        if headerBytes.count >= 8 {
            if headerBytes[0] == 0x89 && headerBytes[1] == 0x50 && headerBytes[2] == 0x4E && headerBytes[3] == 0x47 {
                return ("png", "image/png")
            }
            if headerBytes[0] == 0xFF && headerBytes[1] == 0xD8 && headerBytes[2] == 0xFF {
                return ("jpg", "image/jpeg")
            }
            if headerBytes[0] == 0x47 && headerBytes[1] == 0x49 && headerBytes[2] == 0x46 && headerBytes[3] == 0x38 {
                return ("gif", "image/gif")
            }
        }
        if headerBytes.count >= 12 {
            if headerBytes[0] == 0x52 && headerBytes[1] == 0x49 && headerBytes[2] == 0x46 && headerBytes[3] == 0x46
                && headerBytes[8] == 0x57 && headerBytes[9] == 0x45 && headerBytes[10] == 0x42 && headerBytes[11] == 0x50 {
                return ("webp", "image/webp")
            }
            if headerBytes[4] == 0x66 && headerBytes[5] == 0x74 && headerBytes[6] == 0x79 && headerBytes[7] == 0x70 {
                let brand = String(bytes: headerBytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
                if brand.hasPrefix("hei") || brand == "mif1" || brand == "msf1" {
                    return ("heic", "image/heic")
                }
                if brand.hasPrefix("avi") {
                    return ("avif", "image/avif")
                }
            }
        }
        if let reg = provider.registeredTypeIdentifiers.first,
           let utType = UTType(reg) {
            if utType.conforms(to: .png) { return ("png", "image/png") }
            if utType.conforms(to: .jpeg) { return ("jpg", "image/jpeg") }
            if utType.conforms(to: .heic) || utType.conforms(to: .heif) { return ("heic", "image/heic") }
            if utType.conforms(to: .webP) { return ("webp", "image/webp") }
        }
        return ("jpg", "image/jpeg")
    }
}

private final class PhotoExportPump: @unchecked Sendable {
    private let providers: [NSItemProvider]
    private let outputDir: URL
    private let maxConcurrent: Int
    private let total: Int
    private let buffer: OrderedPhotoBuffer
    private let pumpQueue = DispatchQueue(label: "com.mistakebook.photopicker.pump", qos: .utility)

    private var nextIndex = 0
    private var inFlight = 0
    private var finishedCount = 0
    private var onDone: (([[String: Any]]) -> Void)?

    init(
        providers: [NSItemProvider],
        outputDir: URL,
        maxConcurrent: Int,
        onDone: @escaping ([[String: Any]]) -> Void
    ) {
        self.providers = providers
        self.outputDir = outputDir
        self.maxConcurrent = max(1, maxConcurrent)
        self.total = providers.count
        self.buffer = OrderedPhotoBuffer(count: providers.count)
        self.onDone = onDone
    }

    func start() {
        pumpQueue.async {
            self.pumpNextOnQueue()
        }
    }

    private func pumpNextOnQueue() {
        while inFlight < maxConcurrent && nextIndex < total {
            let index = nextIndex
            nextIndex += 1
            inFlight += 1
            let provider = providers[index]
            exportSingle(provider: provider, index: index)
        }
    }

    private func markItemFinished() {
        pumpQueue.async {
            self.inFlight = max(0, self.inFlight - 1)
            self.finishedCount += 1
            if self.finishedCount >= self.total {
                let images = self.buffer.compacted()
                let callback = self.onDone
                self.onDone = nil
                callback?(images)
            } else {
                self.pumpNextOnQueue()
            }
        }
    }

    private func exportSingle(provider: NSItemProvider, index: Int) {
        let outputDir = self.outputDir
        let buffer = self.buffer
        let doneOnce = ExportCompletionGuard { [weak self] in
            self?.markItemFinished()
        }

        let storeDataFallback: @Sendable (Data?, String, String) -> Void = { data, ext, mimeType in
            autoreleasepool {
                guard let data = data,
                      !data.isEmpty,
                      Int64(data.count) <= NativePhotoPickerDelegate.maxFileBytes else {
                    return
                }
                let shortId = String(UUID().uuidString.prefix(8))
                let fileName = String(format: "photo_%02d_%@.%@", index + 1, shortId, ext)
                let destUrl = outputDir.appendingPathComponent(fileName)
                do {
                    try data.write(to: destUrl, options: .atomic)
                    buffer.set([
                        "filePath": destUrl.path,
                        "mimeType": mimeType,
                        "fileName": fileName
                    ], at: index)
                } catch {
                    // 忽略单张写入失败，避免中断其余页面
                }
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { srcUrl, _ in
                var copied = false
                autoreleasepool {
                    if let srcUrl = srcUrl {
                        let fm = FileManager.default
                        if let attrs = try? fm.attributesOfItem(atPath: srcUrl.path),
                           let fileSize = attrs[.size] as? NSNumber,
                           fileSize.int64Value > 0,
                           fileSize.int64Value <= NativePhotoPickerDelegate.maxFileBytes {
                            let head = NativePhotoPickerDelegate.readHeaderBytes(from: srcUrl, count: 16)
                            let (ext, mime) = NativePhotoPickerDelegate.detectImageMeta(from: provider, headerBytes: head)
                            let shortId = String(UUID().uuidString.prefix(8))
                            let fileName = String(format: "photo_%02d_%@.%@", index + 1, shortId, ext)
                            let destUrl = outputDir.appendingPathComponent(fileName)
                            do {
                                if fm.fileExists(atPath: destUrl.path) {
                                    try? fm.removeItem(at: destUrl)
                                }
                                try fm.copyItem(at: srcUrl, to: destUrl)
                                buffer.set([
                                    "filePath": destUrl.path,
                                    "mimeType": mime,
                                    "fileName": fileName
                                ], at: index)
                                copied = true
                            } catch {
                                try? fm.removeItem(at: destUrl)
                            }
                        }
                    }
                }
                if copied {
                    doneOnce.complete()
                    return
                }
                NativePhotoPickerDelegate.loadFallbackJpeg(provider: provider, storeResult: storeDataFallback) {
                    doneOnce.complete()
                }
            }
        } else {
            NativePhotoPickerDelegate.loadFallbackJpeg(provider: provider, storeResult: storeDataFallback) {
                doneOnce.complete()
            }
        }
    }
}

// MARK: - Forwarding WKNavigationDelegate Proxy (Non-Destructive)

private final class WebViewNavigationDelegateProxy: NSObject, WKNavigationDelegate {
    weak var targetDelegate: WKNavigationDelegate?
    private let onProcessTerminated: () -> Void
    private let onDidCommitNavigation: (WKWebView, WKNavigation?) -> Void

    init(
        target: WKNavigationDelegate,
        onProcessTerminated: @escaping () -> Void,
        onDidCommitNavigation: @escaping (WKWebView, WKNavigation?) -> Void
    ) {
        self.targetDelegate = target
        self.onProcessTerminated = onProcessTerminated
        self.onDidCommitNavigation = onDidCommitNavigation
        super.init()
    }

    override func responds(to aSelector: Selector!) -> Bool {
        guard let aSelector = aSelector else { return false }
        if super.responds(to: aSelector) {
            return true
        }
        return targetDelegate?.responds(to: aSelector) ?? false
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        guard let aSelector = aSelector,
              let target = targetDelegate,
              target.responds(to: aSelector) else {
            return super.forwardingTarget(for: aSelector)
        }
        return target
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        onProcessTerminated()
        targetDelegate?.webViewWebContentProcessDidTerminate?(webView)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        onDidCommitNavigation(webView, navigation)
        targetDelegate?.webView?(webView, didCommit: navigation)
    }
}

// MARK: - Native Keychain Secret Vault (Security.framework)

private enum NativeSecretVault {
    private static let lock = NSLock()
    private static let serviceName: String = "\(Bundle.main.bundleIdentifier ?? "com.local.mistakebook").secrets"
    private static let keyAllowlistRegex = try? NSRegularExpression(pattern: "\\A[a-zA-Z0-9._:-]{1,128}\\z", options: [])

    private static func isValidKey(_ key: String) -> Bool {
        let byteCount = key.utf8.count
        guard byteCount >= 1 && byteCount <= 128, let regex = keyAllowlistRegex else {
            return false
        }
        let range = NSRange(location: 0, length: (key as NSString).length)
        return regex.firstMatch(in: key, options: [], range: range) != nil
    }

    private static func isKeychainSupported(for status: OSStatus) -> Bool {
        if status == errSecMissingEntitlement || status == errSecUnimplemented {
            return false
        }
        return true
    }

    private static func describeStatus(_ status: OSStatus) -> String {
        if status == errSecInteractionNotAllowed {
            return "KEYCHAIN_LOCKED: 设备钥匙串当前处于锁定状态（状态码：\(status)）"
        }
        if let msg = SecCopyErrorMessageString(status, nil) as String?, !msg.isEmpty {
            return "OSStatus \(status): \(msg)"
        }
        return "OSStatus \(status)"
    }

    static func setSecret(key: String, value: String) -> [String: Any] {
        guard isValidKey(key) else {
            return [
                "supported": true,
                "ok": false,
                "osStatus": Int(errSecParam),
                "error": "invalid_secret_key"
            ]
        }
        guard var data = value.data(using: .utf8) else {
            return [
                "supported": true,
                "ok": false,
                "osStatus": Int(errSecParam),
                "error": "invalid_secret_value"
            ]
        }
        defer {
            if !data.isEmpty {
                data.resetBytes(in: 0..<data.count)
            }
        }

        lock.lock()
        defer { lock.unlock() }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: key
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]

        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(addQuery as CFDictionary, nil)
        }

        if status == errSecSuccess {
            return [
                "supported": true,
                "ok": true,
                "osStatus": 0
            ]
        }
        return [
            "supported": isKeychainSupported(for: status),
            "ok": false,
            "osStatus": Int(status),
            "error": describeStatus(status)
        ]
    }

    static func getSecret(key: String) -> [String: Any] {
        guard isValidKey(key) else {
            return [
                "supported": true,
                "ok": false,
                "osStatus": Int(errSecParam),
                "error": "invalid_secret_key"
            ]
        }

        lock.lock()
        defer { lock.unlock() }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]

        var item: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &item)

        if status == errSecSuccess {
            if var data = item as? Data {
                defer {
                    if !data.isEmpty {
                        data.resetBytes(in: 0..<data.count)
                    }
                }
                if let decoded = String(data: data, encoding: .utf8) {
                    return [
                        "supported": true,
                        "ok": true,
                        "value": decoded,
                        "osStatus": 0
                    ]
                }
            }
            return [
                "supported": true,
                "ok": false,
                "osStatus": Int(errSecDecode),
                "error": "invalid_utf8_secret"
            ]
        }
        if status == errSecItemNotFound {
            return [
                "supported": true,
                "ok": true,
                "osStatus": Int(errSecItemNotFound)
            ]
        }
        return [
            "supported": isKeychainSupported(for: status),
            "ok": false,
            "osStatus": Int(status),
            "error": describeStatus(status)
        ]
    }

    static func deleteSecret(key: String) -> [String: Any] {
        guard isValidKey(key) else {
            return [
                "supported": true,
                "ok": false,
                "osStatus": Int(errSecParam),
                "error": "invalid_secret_key"
            ]
        }

        lock.lock()
        defer { lock.unlock() }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: key
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return [
                "supported": true,
                "ok": true,
                "osStatus": 0
            ]
        }
        return [
            "supported": isKeychainSupported(for: status),
            "ok": false,
            "osStatus": Int(status),
            "error": describeStatus(status)
        ]
    }
}

// MARK: - iPhone Duo Hardware Vertical Bar Edge Detector (Dynamic ObjC Runtime Lookup)

private enum NativeVerticalBarEdge: String, Sendable, Equatable {
    case none
    case left
    case right
}

private enum NativeVerticalBarDetector {
    static let defaultCapsuleWidthPt: CGFloat = 48
    static let defaultEdgeMarginPt: CGFloat = 8

    @MainActor
    static func detect(
        window: UIWindow?,
        traitCollection: UITraitCollection?
    ) -> (edge: NativeVerticalBarEdge, insetPt: Double) {
        let safeInsets = window?.safeAreaInsets ?? .zero
        let tc = traitCollection ?? window?.traitCollection

        // 1. Dynamic runtime probe for iOS 27.1+ traitCollection.verticalBarEdge without referencing SDK symbols
        if let tc = tc, let dynamicEdge = probeDynamicVerticalBarEdge(on: tc) {
            switch dynamicEdge {
            case .none:
                return (.none, 0.0)
            case .left:
                let inset = safeInsets.left >= 1.0 ? safeInsets.left : (defaultCapsuleWidthPt + defaultEdgeMarginPt)
                return (.left, Double(inset))
            case .right:
                let inset = safeInsets.right >= 1.0 ? safeInsets.right : (defaultCapsuleWidthPt + defaultEdgeMarginPt)
                return (.right, Double(inset))
            }
        }

        // 2. Fallback for older SDKs / simulators: asymmetric safeAreaInsets + window aspect ratio + rotation / Split View
        guard let window = window else {
            return (.none, 0.0)
        }
        let bounds = window.bounds
        guard bounds.width > 0 && bounds.height > 0 else {
            return (.none, 0.0)
        }

        let leftInset = max(0, safeInsets.left)
        let rightInset = max(0, safeInsets.right)
        let orientation = window.windowScene?.interfaceOrientation ?? .unknown

        // Standard straight iPhone in portrait with symmetric horizontal safe area insets -> always bottom bar
        let isStandardPortraitPhone = (tc?.userInterfaceIdiom == .phone)
            && bounds.height > bounds.width
            && abs(leftInset - rightInset) < 24.0
        if isStandardPortraitPhone {
            return (.none, 0.0)
        }

        // Asymmetric hardware safe-area insets (e.g., folded outer display or Duo side rail)
        if abs(leftInset - rightInset) >= 24.0 && max(leftInset, rightInset) >= 44.0 {
            if rightInset > leftInset {
                return (.right, Double(rightInset))
            }
            return (.left, Double(leftInset))
        }

        let aspectRatio = bounds.width / bounds.height
        let sceneBounds = window.windowScene?.coordinateSpace.bounds ?? bounds
        let isSplitView = sceneBounds.width > 0 && bounds.width < sceneBounds.width * 0.85

        // Unfolded landscape or wide phone landscape -> vertical dock hugging hardware edge
        let isLandscapeDockCandidate = (aspectRatio >= 1.25 && bounds.height <= 520)
            || (aspectRatio >= 1.25 && max(bounds.width, bounds.height) >= 700 && bounds.height <= 900)
            || (isSplitView && aspectRatio >= 1.15 && bounds.width >= 600)

        guard isLandscapeDockCandidate else {
            // Unfolded portrait or standard portrait phone/tablet -> horizontal bottom bar
            return (.none, 0.0)
        }

        let edge: NativeVerticalBarEdge
        if isSplitView {
            // Split View left half hugs left edge; right half hugs right edge
            let windowMidX = window.frame.midX
            let sceneMidX = sceneBounds.midX
            edge = windowMidX < sceneMidX ? .left : .right
        } else if orientation == .landscapeRight || orientation == .portraitUpsideDown {
            // 180-degree rotation flips vertical dock to left edge
            edge = .left
        } else {
            edge = .right
        }

        let hardwareInset = edge == .left ? leftInset : rightInset
        let resolvedInset = hardwareInset >= 1.0 ? hardwareInset : (defaultCapsuleWidthPt + defaultEdgeMarginPt)
        return (edge, Double(resolvedInset))
    }

    private static func probeDynamicVerticalBarEdge(on traitCollection: UITraitCollection) -> NativeVerticalBarEdge? {
        let selector = NSSelectorFromString("verticalBarEdge")
        guard traitCollection.responds(to: selector),
              let method = class_getInstanceMethod(type(of: traitCollection), selector) else {
            return nil
        }

        let returnTypePtr = method_copyReturnType(method)
        let returnType = String(cString: returnTypePtr)
        free(returnTypePtr)

        let imp = method_getImplementation(method)
        let layoutDir = traitCollection.layoutDirection
        var rawInt: Int?
        var rawString: String?

        if returnType == "q" || returnType == "l" {
            typealias IntGetter = @convention(c) (AnyObject, Selector) -> Int
            rawInt = unsafeBitCast(imp, to: IntGetter.self)(traitCollection, selector)
        } else if returnType == "Q" || returnType == "L" {
            typealias UIntGetter = @convention(c) (AnyObject, Selector) -> UInt
            rawInt = Int(clamping: unsafeBitCast(imp, to: UIntGetter.self)(traitCollection, selector))
        } else if returnType == "i" {
            typealias Int32Getter = @convention(c) (AnyObject, Selector) -> Int32
            rawInt = Int(unsafeBitCast(imp, to: Int32Getter.self)(traitCollection, selector))
        } else if returnType == "I" {
            typealias UInt32Getter = @convention(c) (AnyObject, Selector) -> UInt32
            rawInt = Int(clamping: unsafeBitCast(imp, to: UInt32Getter.self)(traitCollection, selector))
        } else if returnType.hasPrefix("@") {
            typealias ObjGetter = @convention(c) (AnyObject, Selector) -> Unmanaged<AnyObject>?
            if let obj = unsafeBitCast(imp, to: ObjGetter.self)(traitCollection, selector)?.takeUnretainedValue() {
                if let num = obj as? NSNumber {
                    rawInt = num.intValue
                } else if let str = obj as? String {
                    rawString = str
                } else {
                    rawString = String(describing: obj)
                }
            }
        } else {
            return nil
        }

        if let str = rawString?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !str.isEmpty {
            if str.contains("none") || str.contains("unspecified") { return .none }
            if str.contains("left") { return .left }
            if str.contains("right") { return .right }
            if str.contains("leading") { return layoutDir == .rightToLeft ? .right : .left }
            if str.contains("trailing") { return layoutDir == .rightToLeft ? .left : .right }
        }

        if let value = rawInt {
            switch value {
            case 0:
                return .none
            case 1:
                return layoutDir == .rightToLeft ? .right : .left
            case 2:
                return layoutDir == .rightToLeft ? .left : .right
            default:
                return .none
            }
        }

        return nil
    }
}

// MARK: - Files Sharing & Atomic Auto-Backup Store (Documents/AutoBackup/)

private enum NativeAutoBackupStore {
    private static let folderName = "AutoBackup"
    private static let latestZipName = "latest-backup.zip"
    private static let metaFileName = "backup-meta.json"
    private static let pendingRestoreName = "pending-restore.zip"
    private static let maxWriteZipBytes = 256 * 1024 * 1024
    private static let maxReadBridgeZipBytes = 64 * 1024 * 1024
    private static let lock = NSLock()

    private static let isoFormatter: ISO8601DateFormatter = {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fmt
    }()

    private static func ensureAutoBackupDir() throws -> URL {
        let fm = FileManager.default
        guard let docsURL = fm.urls(for: .documentDirectory, in: .userDomainMask).first else {
            throw NSError(
                domain: "NativeIOSKit.AutoBackup",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Documents directory unavailable"]
            )
        }
        let dirURL = docsURL.appendingPathComponent(folderName, isDirectory: true)
        if !fm.fileExists(atPath: dirURL.path) {
            try fm.createDirectory(at: dirURL, withIntermediateDirectories: true, attributes: nil)
        }
        let attrs = try fm.attributesOfItem(atPath: dirURL.path)
        if let fileType = attrs[.type] as? FileAttributeType, fileType == .typeSymbolicLink {
            throw NSError(
                domain: "NativeIOSKit.AutoBackup",
                code: -4,
                userInfo: [NSLocalizedDescriptionKey: "AutoBackup directory cannot be a symlink"]
            )
        }
        return dirURL.standardizedFileURL.resolvingSymlinksInPath()
    }

    private static func safeChildURL(named fileName: String, in dirURL: URL) throws -> URL {
        guard !fileName.isEmpty,
              !fileName.contains("/"),
              !fileName.contains("\\"),
              !fileName.contains("\0"),
              fileName != ".",
              fileName != ".." else {
            throw NSError(
                domain: "NativeIOSKit.AutoBackup",
                code: -2,
                userInfo: [NSLocalizedDescriptionKey: "Invalid backup filename"]
            )
        }
        let rootPath = dirURL.standardizedFileURL.resolvingSymlinksInPath().path
        let prefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        let candidate = dirURL.appendingPathComponent(fileName, isDirectory: false)
        let resolvedPath = candidate.standardizedFileURL.resolvingSymlinksInPath().path
        guard resolvedPath.hasPrefix(prefix) else {
            throw NSError(
                domain: "NativeIOSKit.AutoBackup",
                code: -3,
                userInfo: [NSLocalizedDescriptionKey: "Path escapes AutoBackup directory"]
            )
        }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: candidate.path),
           let fileType = attrs[.type] as? FileAttributeType,
           fileType == .typeSymbolicLink {
            throw NSError(
                domain: "NativeIOSKit.AutoBackup",
                code: -4,
                userInfo: [NSLocalizedDescriptionKey: "Symlinks are not permitted in AutoBackup directory"]
            )
        }
        return candidate
    }

    private static func writeAtomically(data: Data, to destURL: URL, in dirURL: URL) throws {
        let fm = FileManager.default
        let tempURL = try safeChildURL(named: ".tmp-\(UUID().uuidString)", in: dirURL)
        defer {
            if fm.fileExists(atPath: tempURL.path) {
                try? fm.removeItem(at: tempURL)
            }
        }
        try data.write(to: tempURL, options: .atomic)
        if fm.fileExists(atPath: destURL.path) {
            _ = try fm.replaceItemAt(destURL, withItemAt: tempURL, backupItemName: nil, options: [])
        } else {
            try fm.moveItem(at: tempURL, to: destURL)
        }
    }

    private static func hasZipMagicBytes(_ data: Data) -> Bool {
        guard data.count >= 4 else { return false }
        let b0 = data[data.startIndex]
        let b1 = data[data.index(data.startIndex, offsetBy: 1)]
        let b2 = data[data.index(data.startIndex, offsetBy: 2)]
        let b3 = data[data.index(data.startIndex, offsetBy: 3)]
        return b0 == 0x50 && b1 == 0x4B && b2 == 0x03 && b3 == 0x04
    }

    static func writeAutoBackup(zipBase64: String, metaObject: JSObject?, metaJson: String?) -> [String: Any] {
        let maxBase64Chars = ((maxWriteZipBytes / 3) + 2) * 4 + 1024
        guard !zipBase64.isEmpty,
              zipBase64.utf8.count <= maxBase64Chars else {
            return ["ok": false, "error": "backup_zip_too_large"]
        }
        let estimatedDecoded = (zipBase64.utf8.count / 4) * 3
        guard estimatedDecoded <= maxWriteZipBytes + 1024 else {
            return ["ok": false, "error": "backup_zip_too_large"]
        }
        guard let zipData = Data(base64Encoded: zipBase64, options: .ignoreUnknownCharacters),
              !zipData.isEmpty else {
            return ["ok": false, "error": "invalid_zip_base64"]
        }
        guard zipData.count <= maxWriteZipBytes else {
            return ["ok": false, "error": "backup_zip_too_large"]
        }
        guard hasZipMagicBytes(zipData) else {
            return ["ok": false, "error": "invalid_zip_magic"]
        }

        let metaData: Data
        if let metaObject = metaObject {
            guard JSONSerialization.isValidJSONObject(metaObject),
                  let serialized = try? JSONSerialization.data(withJSONObject: metaObject, options: [.sortedKeys]) else {
                return ["ok": false, "error": "invalid_meta_json"]
            }
            metaData = serialized
        } else if let metaJson = metaJson?.trimmingCharacters(in: .whitespacesAndNewlines), !metaJson.isEmpty,
                  let parsed = metaJson.data(using: .utf8),
                  (try? JSONSerialization.jsonObject(with: parsed)) != nil {
            metaData = parsed
        } else {
            let fallback: [String: Any] = [
                "updatedAt": isoFormatter.string(from: Date()),
                "sizeBytes": zipData.count
            ]
            metaData = (try? JSONSerialization.data(withJSONObject: fallback, options: [.sortedKeys])) ?? Data("{}".utf8)
        }

        lock.lock()
        defer { lock.unlock() }

        do {
            let dirURL = try ensureAutoBackupDir()
            let zipURL = try safeChildURL(named: latestZipName, in: dirURL)
            let metaURL = try safeChildURL(named: metaFileName, in: dirURL)

            try writeAtomically(data: zipData, to: zipURL, in: dirURL)
            try writeAtomically(data: metaData, to: metaURL, in: dirURL)

            return [
                "ok": true,
                "path": "AutoBackup/\(latestZipName)",
                "sizeBytes": zipData.count,
                "writtenAt": isoFormatter.string(from: Date())
            ]
        } catch {
            return [
                "ok": false,
                "error": "auto_backup_write_failed"
            ]
        }
    }

    static func readAutoBackupMeta() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }

        do {
            let dirURL = try ensureAutoBackupDir()
            let metaURL = try safeChildURL(named: metaFileName, in: dirURL)
            let fm = FileManager.default
            guard fm.fileExists(atPath: metaURL.path) else {
                return ["exists": false, "meta": NSNull()]
            }
            let attrs = try fm.attributesOfItem(atPath: metaURL.path)
            guard (attrs[.type] as? FileAttributeType) == .typeRegular,
                  let metaFileSize = attrs[.size] as? NSNumber,
                  metaFileSize.intValue > 0,
                  metaFileSize.intValue <= 2 * 1024 * 1024 else {
                return ["exists": false, "meta": NSNull()]
            }
            let data = try Data(contentsOf: metaURL)
            guard data.count <= 2 * 1024 * 1024 else {
                return ["exists": false, "meta": NSNull()]
            }
            let parsed = try JSONSerialization.jsonObject(with: data)
            guard let dict = parsed as? [String: Any] else {
                return ["exists": false, "meta": NSNull()]
            }
            let zipURL = try safeChildURL(named: latestZipName, in: dirURL)
            guard fm.fileExists(atPath: zipURL.path),
                  let zipAttrs = try? fm.attributesOfItem(atPath: zipURL.path),
                  (zipAttrs[.type] as? FileAttributeType) == .typeRegular,
                  let zipSize = zipAttrs[.size] as? NSNumber,
                  zipSize.intValue > 0 else {
                return ["exists": false, "meta": NSNull()]
            }
            if let expectedSize = (dict["sizeBytes"] as? NSNumber)?.intValue,
               expectedSize > 0,
               expectedSize != zipSize.intValue {
                return ["exists": false, "meta": NSNull()]
            }
            var response: [String: Any] = [
                "exists": true,
                "meta": dict,
                "sizeBytes": zipSize.intValue
            ]
            if let modified = attrs[.modificationDate] as? Date {
                response["updatedAt"] = isoFormatter.string(from: modified)
            }
            return response
        } catch {
            return ["exists": false, "meta": NSNull()]
        }
    }

    static func checkPendingRestore() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }

        do {
            let dirURL = try ensureAutoBackupDir()
            let restoreURL = try safeChildURL(named: pendingRestoreName, in: dirURL)
            let fm = FileManager.default
            guard fm.fileExists(atPath: restoreURL.path) else {
                return ["exists": false]
            }
            let attrs = try fm.attributesOfItem(atPath: restoreURL.path)
            guard (attrs[.type] as? FileAttributeType) == .typeRegular,
                  let sizeNum = attrs[.size] as? NSNumber,
                  sizeNum.intValue > 0,
                  sizeNum.intValue <= maxWriteZipBytes else {
                return ["exists": false]
            }
            var result: [String: Any] = [
                "exists": true,
                "sizeBytes": sizeNum.intValue
            ]
            if let modified = attrs[.modificationDate] as? Date {
                result["modifiedAt"] = isoFormatter.string(from: modified)
            }
            return result
        } catch {
            return ["exists": false]
        }
    }

    static func readPendingRestore() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }

        do {
            let dirURL = try ensureAutoBackupDir()
            let restoreURL = try safeChildURL(named: pendingRestoreName, in: dirURL)
            let fm = FileManager.default
            guard fm.fileExists(atPath: restoreURL.path) else {
                return ["ok": false, "exists": false, "error": "pending_restore_not_found"]
            }
            let attrs = try fm.attributesOfItem(atPath: restoreURL.path)
            guard (attrs[.type] as? FileAttributeType) == .typeRegular,
                  let sizeNum = attrs[.size] as? NSNumber,
                  sizeNum.intValue > 0 else {
                return ["ok": false, "exists": false, "error": "invalid_pending_restore_file"]
            }
            guard sizeNum.intValue <= maxReadBridgeZipBytes else {
                return ["ok": false, "exists": true, "sizeBytes": sizeNum.intValue, "error": "file_too_large"]
            }
            let data = try Data(contentsOf: restoreURL, options: [.mappedIfSafe])
            guard hasZipMagicBytes(data) else {
                return ["ok": false, "exists": true, "sizeBytes": data.count, "error": "invalid_zip_magic"]
            }
            return [
                "ok": true,
                "exists": true,
                "zipBase64": data.base64EncodedString(),
                "sizeBytes": data.count
            ]
        } catch {
            return ["ok": false, "exists": false, "error": "pending_restore_read_failed"]
        }
    }

    static func consumePendingRestore() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }

        do {
            let dirURL = try ensureAutoBackupDir()
            let restoreURL = try safeChildURL(named: pendingRestoreName, in: dirURL)
            let fm = FileManager.default
            guard fm.fileExists(atPath: restoreURL.path) else {
                return ["ok": true, "removed": false]
            }
            try fm.removeItem(at: restoreURL)
            return ["ok": true, "removed": true]
        } catch {
            return ["ok": false, "removed": false, "error": "pending_restore_consume_failed"]
        }
    }
}

private final class ExportCompletionGuard: @unchecked Sendable {
    private let lock = NSLock()
    private var completed = false
    private let action: () -> Void

    init(action: @escaping () -> Void) {
        self.action = action
    }

    func complete() {
        lock.lock()
        let run = !completed
        completed = true
        lock.unlock()
        if run {
            action()
        }
    }
}

private final class OrderedPhotoBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [[String: Any]?]

    init(count: Int) {
        self.items = Array(repeating: nil, count: max(0, count))
    }

    func set(_ entry: [String: Any], at index: Int) {
        lock.lock()
        if index >= 0 && index < items.count {
            items[index] = entry
        }
        lock.unlock()
    }

    func compacted() -> [[String: Any]] {
        lock.lock()
        let result = items.compactMap { $0 }
        lock.unlock()
        return result
    }
}

// MARK: - iPad Popover 外部点击关闭代理与一次性解析守卫

@MainActor
private final class MainActorOnceGate {
    var hasResolved = false
}

@MainActor
private final class AlertPopoverDismissDelegate: NSObject, UIPopoverPresentationControllerDelegate {
    private let onDismiss: () -> Void

    init(onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        onDismiss()
    }
}

// MARK: - Sendable 跨线程数据规格

private enum NativeBarItemRole: Sendable, Equatable {
    case `default`
    case primary
    case destructive
}

private enum NativeFloatingBarMode: Sendable, Equatable {
    case save
    case actions
}

private enum NativeAlertActionStyleSpec: Sendable, Equatable {
    case `default`
    case cancel
    case destructive
}

private struct NativeAlertActionSpec: Sendable, Equatable {
    let id: String
    let title: String
    let style: NativeAlertActionStyleSpec
}

private struct NativeTopBarMenuOptionSpec: Sendable, Equatable, Identifiable {
    let id: String
    let title: String
    let icon: String?
    let checked: Bool
    let destructive: Bool
    let dividerBefore: Bool
}

private struct NativeTopBarItemSpec: Sendable, Equatable, Identifiable {
    let id: String
    let title: String
    let icon: String
    let role: NativeBarItemRole
    let disabled: Bool
    let loading: Bool
    let menu: [NativeTopBarMenuOptionSpec]

    var isIconOnly: Bool {
        title.isEmpty && !icon.isEmpty
    }
}

private struct NativeTopBarSnapshot: Sendable, Equatable {
    let leftItems: [NativeTopBarItemSpec]
    let centerTitle: String
    let centerBadge: String
    let rightItems: [NativeTopBarItemSpec]

    var isEmpty: Bool {
        leftItems.isEmpty && centerTitle.isEmpty && centerBadge.isEmpty && rightItems.isEmpty
    }
}

private enum NativeTopBarCacheDirective: Sendable {
    case set(NativeTopBarSnapshot)
    case clear
}

private struct NativeFloatingActionSpec: Sendable, Equatable, Identifiable {
    let id: String
    let title: String
    let icon: String
    let role: NativeBarItemRole
    let disabled: Bool
    let loading: Bool
}

// MARK: - 系统真·原生 UITabBarController 协调器（零自定义外观干预，保留系统液态玻璃与拖动折射）

private struct NativeTabDescriptor {
    let index: Int
    let title: String
    let systemImage: String
}

private let nativeTabDescriptors: [NativeTabDescriptor] = [
    NativeTabDescriptor(index: 0, title: "拍题", systemImage: "camera"),
    NativeTabDescriptor(index: 1, title: "错题本", systemImage: "book"),
    NativeTabDescriptor(index: 2, title: "设置", systemImage: "gearshape")
]

// MARK: - Apple iOS 26/27 官方合规 Liquid Glass 容器与表面修饰器

private enum NativeGlassShapeKind {
    case circle
    case capsule
}

private struct NativeGlassGroupContainer<Content: View>: View {
    let spacing: CGFloat
    let content: Content

    init(spacing: CGFloat, @ViewBuilder content: () -> Content) {
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            GlassEffectContainer(spacing: spacing) {
                content
            }
        } else {
            content
        }
        #else
        content
        #endif
    }
}

private struct NativeLiquidGlassSurfaceModifier: ViewModifier {
    let shape: NativeGlassShapeKind
    let role: NativeBarItemRole
    let interactive: Bool
    let fallbackRegular: Bool

    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            applyIOS26Glass(content)
        } else {
            fallbackBody(content)
        }
        #else
        fallbackBody(content)
        #endif
    }

    #if compiler(>=6.2)
    @available(iOS 26.0, *)
    @ViewBuilder
    private func applyIOS26Glass(_ content: Content) -> some View {
        let baseGlass: Glass = {
            switch role {
            case .primary:
                return .regular.tint(.accentColor)
            case .destructive:
                return .regular.tint(Color(uiColor: .systemRed))
            case .default:
                return .regular
            }
        }()
        let finalGlass = interactive ? baseGlass.interactive() : baseGlass

        switch shape {
        case .circle:
            content.glassEffect(finalGlass, in: .circle)
        case .capsule:
            content.glassEffect(finalGlass, in: .capsule)
        }
    }
    #endif

    @ViewBuilder
    private func fallbackBody(_ content: Content) -> some View {
        switch shape {
        case .circle:
            fallbackFilled(content, shape: Circle())
        case .capsule:
            fallbackFilled(content, shape: Capsule())
        }
    }

    @ViewBuilder
    private func fallbackFilled<S: InsettableShape>(_ content: Content, shape: S) -> some View {
        switch role {
        case .primary:
            content
                .background(Color(uiColor: .systemBlue), in: shape)
                .shadow(color: Color.black.opacity(0.14), radius: 10, x: 0, y: 4)
        case .destructive:
            content
                .background(Color(uiColor: .systemRed), in: shape)
                .shadow(color: Color.black.opacity(0.14), radius: 10, x: 0, y: 4)
        case .default:
            if fallbackRegular {
                content
                    .background(.regularMaterial, in: shape)
                    .overlay(
                        shape.strokeBorder(Color.white.opacity(0.36), lineWidth: 0.75)
                    )
                    .shadow(color: Color.black.opacity(0.13), radius: 12, x: 0, y: 5)
            } else {
                content
                    .background(.ultraThinMaterial, in: shape)
                    .overlay(
                        shape.strokeBorder(Color.white.opacity(0.34), lineWidth: 0.75)
                    )
                    .shadow(color: Color.black.opacity(0.12), radius: 10, x: 0, y: 4)
            }
        }
    }
}

// MARK: - 原生 iOS 26/27 悬浮液态玻璃顶栏视图（左簇 / 居中标题 / 右簇独立自适应挂载）

@MainActor
private final class TopBarClusterModel: ObservableObject {
    @Published var items: [NativeTopBarItemSpec] = []
    var onItemPress: ((String) -> Void)?
    var onMenuSelect: ((String, String) -> Void)?
}

@MainActor
private final class TopBarCenterModel: ObservableObject {
    @Published var title: String = ""
    @Published var badge: String = ""
}

private struct TopBarClusterView: View {
    @ObservedObject var model: TopBarClusterModel

    var body: some View {
        NativeGlassGroupContainer(spacing: 8) {
            HStack(spacing: 8) {
                ForEach(model.items) { item in
                    topBarControl(for: item)
                }
            }
        }
        .fixedSize(horizontal: true, vertical: true)
        .transaction { transaction in
            transaction.animation = nil
        }
    }

    @ViewBuilder
    private func topBarControl(for item: NativeTopBarItemSpec) -> some View {
        if !item.menu.isEmpty {
            Menu {
                ForEach(item.menu) { option in
                    if option.dividerBefore {
                        Divider()
                    }
                    Button(role: option.destructive ? .destructive : nil) {
                        let generator = UISelectionFeedbackGenerator()
                        generator.selectionChanged()
                        model.onMenuSelect?(item.id, option.id)
                    } label: {
                        menuOptionLabel(option)
                    }
                }
            } label: {
                itemLabel(for: item)
            }
            .disabled(item.disabled || item.loading)
            .opacity((item.disabled || item.loading) ? 0.48 : 1.0)
        } else {
            Button {
                guard !item.disabled && !item.loading else { return }
                let generator = UIImpactFeedbackGenerator(style: .light)
                generator.impactOccurred()
                model.onItemPress?(item.id)
            } label: {
                itemLabel(for: item)
            }
            .buttonStyle(.plain)
            .disabled(item.disabled || item.loading)
            .opacity((item.disabled || item.loading) ? 0.48 : 1.0)
        }
    }

    @ViewBuilder
    private func menuOptionLabel(_ option: NativeTopBarMenuOptionSpec) -> some View {
        if option.checked {
            Label(option.title, systemImage: "checkmark")
        } else if let icon = option.icon, !icon.isEmpty {
            Label(option.title, systemImage: icon)
        } else {
            Text(option.title)
        }
    }

    @ViewBuilder
    private func itemLabel(for item: NativeTopBarItemSpec) -> some View {
        let isTinted = item.role == .primary || item.role == .destructive
        let fgColor: Color = isTinted ? .white : .primary

        if item.isIconOnly {
            ZStack {
                if item.loading {
                    ProgressView()
                        .controlSize(.small)
                        .tint(fgColor)
                } else {
                    Image(systemName: item.icon)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(fgColor)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
            .modifier(
                NativeLiquidGlassSurfaceModifier(
                    shape: .circle,
                    role: item.role,
                    interactive: true,
                    fallbackRegular: false
                )
            )
        } else {
            HStack(spacing: 5) {
                if item.loading {
                    ProgressView()
                        .controlSize(.small)
                        .tint(fgColor)
                } else if !item.icon.isEmpty {
                    Image(systemName: item.icon)
                        .font(.system(size: 14, weight: .semibold))
                }
                if !item.title.isEmpty {
                    Text(item.title)
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .foregroundStyle(fgColor)
            .padding(.horizontal, 12)
            .frame(minWidth: 44, maxWidth: 164, minHeight: 44)
            .contentShape(Capsule())
            .modifier(
                NativeLiquidGlassSurfaceModifier(
                    shape: .capsule,
                    role: item.role,
                    interactive: true,
                    fallbackRegular: false
                )
            )
        }
    }
}

private struct TopBarCenterView: View {
    @ObservedObject var model: TopBarCenterModel

    var body: some View {
        HStack(spacing: 5) {
            if !model.title.isEmpty {
                Text(model.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            if !model.badge.isEmpty {
                Text(model.badge)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 36)
        .frame(maxWidth: 186)
        .modifier(
            NativeLiquidGlassSurfaceModifier(
                shape: .capsule,
                role: .default,
                interactive: false,
                fallbackRegular: false
            )
        )
        .transaction { transaction in
            transaction.animation = nil
        }
    }
}

// MARK: - 原生 iOS 26/27 液态玻璃悬浮操作栏（支持 save 单保存栏 + actions 多按钮批量栏）

@MainActor
private final class FloatingActionBarModel: ObservableObject {
    @Published var mode: NativeFloatingBarMode = .save
    @Published var title: String = ""
    @Published var subtitle: String = ""
    @Published var subtitleMenu: [NativeTopBarMenuOptionSpec] = []
    @Published var buttonTitle: String = "存入错题本"
    var isUsingDefaultSaveButtonTitle: Bool = true
    @Published var disabled: Bool = false
    @Published var loading: Bool = false
    @Published var actions: [NativeFloatingActionSpec] = []
    var onPress: (() -> Void)?
    var onActionPress: ((String) -> Void)?
    var onMenuSelect: ((String) -> Void)?
}

private struct FloatingActionBarView: View {
    @ObservedObject var model: FloatingActionBarModel

    var body: some View {
        switch model.mode {
        case .save:
            saveModeBody
        case .actions:
            actionsModeBody
        }
    }

    private var saveModeBody: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(model.title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if !model.subtitleMenu.isEmpty {
                    Menu {
                        ForEach(model.subtitleMenu) { option in
                            if option.dividerBefore {
                                Divider()
                            }
                            Button(role: option.destructive ? .destructive : nil) {
                                let generator = UISelectionFeedbackGenerator()
                                generator.selectionChanged()
                                model.onMenuSelect?(option.id)
                            } label: {
                                if option.checked {
                                    Label(option.title, systemImage: "checkmark")
                                } else if let icon = option.icon, !icon.isEmpty {
                                    Label(option.title, systemImage: icon)
                                } else {
                                    Text(option.title)
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "folder")
                                .font(.system(size: 10, weight: .semibold))
                            Text(model.subtitle)
                                .font(.system(size: 11, weight: .medium))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .foregroundStyle(.secondary)
                    }
                    .disabled(model.loading)
                } else if !model.subtitle.isEmpty {
                    Text(model.subtitle)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)

            Button {
                guard !model.disabled && !model.loading else { return }
                let generator = UIImpactFeedbackGenerator(style: .medium)
                generator.impactOccurred()
                model.onPress?()
            } label: {
                HStack(spacing: 6) {
                    if model.loading {
                        ProgressView()
                            .controlSize(.small)
                            .tint(.white)
                    } else {
                        Image(systemName: "square.and.arrow.down")
                            .font(.system(size: 13, weight: .semibold))
                    }
                    Text(model.buttonTitle)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(Color.white)
                .padding(.horizontal, 16)
                .frame(height: 38)
                .background(Color(uiColor: .systemBlue), in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(model.disabled || model.loading)
            .opacity((model.disabled || model.loading) ? 0.45 : 1.0)
            .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 54)
        .modifier(
            NativeLiquidGlassSurfaceModifier(
                shape: .capsule,
                role: .default,
                interactive: true,
                fallbackRegular: true
            )
        )
    }

    private var actionsModeBody: some View {
        NativeGlassGroupContainer(spacing: 8) {
            HStack(spacing: 8) {
                ForEach(model.actions) { action in
                    let isTinted = action.role == .primary || action.role == .destructive
                    let fgColor: Color = isTinted ? .white : .primary
                    Button {
                        guard !action.disabled && !action.loading else { return }
                        let generator = UIImpactFeedbackGenerator(style: .medium)
                        generator.impactOccurred()
                        model.onActionPress?(action.id)
                    } label: {
                        HStack(spacing: 4) {
                            if action.loading {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(fgColor)
                            } else if !action.icon.isEmpty {
                                Image(systemName: action.icon)
                                    .font(.system(size: 13, weight: .semibold))
                            }
                            Text(action.title)
                                .font(.system(size: 13, weight: .semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                        }
                        .foregroundStyle(fgColor)
                        .padding(.horizontal, 11)
                        .frame(minHeight: 44)
                        .contentShape(Capsule())
                        .modifier(
                            NativeLiquidGlassSurfaceModifier(
                                shape: .capsule,
                                role: action.role,
                                interactive: true,
                                fallbackRegular: true
                            )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(action.disabled || action.loading)
                    .opacity((action.disabled || action.loading) ? 0.45 : 1.0)
                }
            }
        }
    }
}

// MARK: - 统一原生浮层协调器（UITabBar + 独立左中右顶栏 + 底部悬浮操作栏）

@MainActor
private final class VerticalDockModel: ObservableObject {
    @Published var activeIndex: Int = 0
    @Published var titles: [String] = nativeTabDescriptors.map { $0.title }
    var onSelect: ((Int) -> Void)?
}

private struct VerticalDockView: View {
    @ObservedObject var model: VerticalDockModel

    var body: some View {
        VStack(spacing: 6) {
            ForEach(nativeTabDescriptors, id: \.index) { item in
                let isSelected = model.activeIndex == item.index
                let label = item.index < model.titles.count ? model.titles[item.index] : item.title
                Button {
                    let generator = UISelectionFeedbackGenerator()
                    generator.selectionChanged()
                    model.onSelect?(item.index)
                } label: {
                    ZStack {
                        if isSelected {
                            Circle()
                                .fill(Color.accentColor.opacity(0.18))
                        }
                        Image(systemName: item.systemImage)
                            .font(.system(size: 17, weight: isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? Color.accentColor : Color.primary)
                    }
                    .frame(width: 40, height: 40)
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(label)
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])
            }
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 4)
        .frame(width: 48)
        .modifier(
            NativeLiquidGlassSurfaceModifier(
                shape: .capsule,
                role: .default,
                interactive: true,
                fallbackRegular: true
            )
        )
        .transaction { transaction in
            transaction.animation = nil
        }
    }
}

@MainActor
private final class NativeTabBarCoordinator: NSObject, UITabBarControllerDelegate {
    private let onSelect: (Int) -> Void
    private let onFloatingActionPress: () -> Void
    private let onFloatingActionItemPress: (String) -> Void
    private let onFloatingActionMenuSelect: (String) -> Void
    private let onTopBarItemPress: (String) -> Void
    private let onTopBarMenuSelect: (String, String) -> Void

    private weak var hostParentVC: UIViewController?
    private var tabBarOverlayView: PassThroughTabOverlayView?
    private var tabBarController: UITabBarController?
    private var verticalDockHostController: UIHostingController<VerticalDockView>?
    private var floatingBarHostController: UIHostingController<FloatingActionBarView>?
    private var topLeftHostController: UIHostingController<TopBarClusterView>?
    private var topCenterHostController: UIHostingController<TopBarCenterView>?
    private var topRightHostController: UIHostingController<TopBarClusterView>?

    private let verticalDockModel = VerticalDockModel()
    private let floatingBarModel = FloatingActionBarModel()
    private let topLeftModel = TopBarClusterModel()
    private let topCenterModel = TopBarCenterModel()
    private let topRightModel = TopBarClusterModel()

    private var isProgrammaticSelection = false
    private var activeTabIndex: Int = 0
    private var tabTitles: [String] = nativeTabDescriptors.map { $0.title }
    private var cachedTopBarByTab: [Int: NativeTopBarSnapshot] = [:]
    private var readyTabs: Set<Int> = []
    private var currentTopBarSnapshot: NativeTopBarSnapshot?
    private var lastTopBarCenterSuppressed = false
    private var suppressTopBarAnimationUntil: TimeInterval = 0
    private var isTabBarVisible = false
    private var isSubpageMode = false
    private var visibilityTransitionToken = 0
    private var swipeBackGestureActive = false
    private var currentVerticalBarEdge: NativeVerticalBarEdge = .none
    private var currentVerticalBarInsetPt: CGFloat = 0
    private var isUsingVerticalDock: Bool {
        currentVerticalBarEdge == .left || currentVerticalBarEdge == .right
    }
    private var isFloatingBarVisible = false
    private var currentDefaultSaveButtonTitle: String = "存入错题本"
    private var floatingBarTransitionToken = 0
    private var isTopBarVisible = false
    private var topBarTransitionToken = 0

    private var overlayConstraints: [NSLayoutConstraint] = []
    private var verticalDockConstraints: [NSLayoutConstraint] = []
    private var floatingBarConstraints: [NSLayoutConstraint] = []
    private var floatingBarBottomConstraint: NSLayoutConstraint?
    private var topBarConstraints: [NSLayoutConstraint] = []
    private var keyboardObservers: [NSObjectProtocol] = []
    private var currentKeyboardEndFrame: CGRect = .zero

    init(
        onSelect: @escaping (Int) -> Void,
        onFloatingActionPress: @escaping () -> Void,
        onFloatingActionItemPress: @escaping (String) -> Void,
        onFloatingActionMenuSelect: @escaping (String) -> Void,
        onTopBarItemPress: @escaping (String) -> Void,
        onTopBarMenuSelect: @escaping (String, String) -> Void
    ) {
        self.onSelect = onSelect
        self.onFloatingActionPress = onFloatingActionPress
        self.onFloatingActionItemPress = onFloatingActionItemPress
        self.onFloatingActionMenuSelect = onFloatingActionMenuSelect
        self.onTopBarItemPress = onTopBarItemPress
        self.onTopBarMenuSelect = onTopBarMenuSelect
        super.init()

        self.verticalDockModel.onSelect = { [weak self] selectedIndex in
            guard let self = self else { return }
            let clamped = max(0, min(nativeTabDescriptors.count - 1, selectedIndex))
            if clamped != self.activeTabIndex {
                self.activeTabIndex = clamped
                self.verticalDockModel.activeIndex = clamped
                if let tabVC = self.tabBarController {
                    self.applySelectedIndex(clamped, on: tabVC)
                }
                self.applyCachedTopBarForTabSwitch(to: clamped)
            }
            self.onSelect(clamped)
        }
        self.floatingBarModel.onPress = { [weak self] in
            self?.onFloatingActionPress()
        }
        self.floatingBarModel.onActionPress = { [weak self] actionId in
            self?.onFloatingActionItemPress(actionId)
        }
        self.floatingBarModel.onMenuSelect = { [weak self] optionId in
            self?.onFloatingActionMenuSelect(optionId)
        }
        self.topLeftModel.onItemPress = { [weak self] itemId in
            self?.onTopBarItemPress(itemId)
        }
        self.topLeftModel.onMenuSelect = { [weak self] itemId, optionId in
            self?.onTopBarMenuSelect(itemId, optionId)
        }
        self.topRightModel.onItemPress = { [weak self] itemId in
            self?.onTopBarItemPress(itemId)
        }
        self.topRightModel.onMenuSelect = { [weak self] itemId, optionId in
            self?.onTopBarMenuSelect(itemId, optionId)
        }

        setupKeyboardObservers()
    }

    private func performWithoutImplicitAnimation(_ block: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        UIView.performWithoutAnimation {
            block()
        }
        CATransaction.commit()
    }

    func applyLocaleConfig(
        tabTitles newTitles: [String]?,
        tabTopBarCaches: [Int: NativeTopBarCacheDirective]?,
        defaultSaveButtonTitle: String
    ) {
        if let newTitles, !newTitles.isEmpty {
            var resolved = self.tabTitles
            for idx in 0..<min(resolved.count, newTitles.count) {
                let trimmed = newTitles[idx].trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    resolved[idx] = trimmed
                }
            }
            self.tabTitles = resolved
            self.verticalDockModel.titles = resolved
            if let controllers = tabBarController?.viewControllers {
                performWithoutImplicitAnimation {
                    for idx in 0..<min(controllers.count, resolved.count) {
                        controllers[idx].tabBarItem.title = resolved[idx]
                    }
                    tabBarController?.tabBar.setNeedsLayout()
                    tabBarController?.tabBar.layoutIfNeeded()
                }
            }
        }

        let previousDefault = currentDefaultSaveButtonTitle
        currentDefaultSaveButtonTitle = defaultSaveButtonTitle
        let currentTitle = floatingBarModel.buttonTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if floatingBarModel.isUsingDefaultSaveButtonTitle
            || currentTitle.isEmpty
            || currentTitle == previousDefault {
            floatingBarModel.buttonTitle = defaultSaveButtonTitle
            floatingBarModel.isUsingDefaultSaveButtonTitle = true
        }

        if let caches = tabTopBarCaches {
            for (tabIndex, directive) in caches {
                guard tabIndex >= 0 && tabIndex < nativeTabDescriptors.count else { continue }
                switch directive {
                case .set(let snapshot):
                    if !snapshot.isEmpty {
                        cachedTopBarByTab[tabIndex] = snapshot
                    } else {
                        cachedTopBarByTab.removeValue(forKey: tabIndex)
                    }
                case .clear:
                    cachedTopBarByTab.removeValue(forKey: tabIndex)
                }
            }
        }
    }

    func resetAllOverlays(clearCaches: Bool, preserveTabBar: Bool = false) {
        visibilityTransitionToken += 1
        topBarTransitionToken += 1
        floatingBarTransitionToken += 1

        isFloatingBarVisible = false
        isTopBarVisible = false
        swipeBackGestureActive = false
        isSubpageMode = false
        currentTopBarSnapshot = nil
        lastTopBarCenterSuppressed = false
        suppressTopBarAnimationUntil = 0

        if clearCaches {
            readyTabs.removeAll()
            cachedTopBarByTab.removeAll()
        }

        topLeftModel.items = []
        topCenterModel.title = ""
        topCenterModel.badge = ""
        topRightModel.items = []
        floatingBarModel.title = ""
        floatingBarModel.subtitle = ""
        floatingBarModel.subtitleMenu = []
        floatingBarModel.actions = []

        performWithoutImplicitAnimation {
            let overlayViewsToHide: [UIView] = [
                topLeftHostController?.view,
                topCenterHostController?.view,
                topRightHostController?.view,
                floatingBarHostController?.view
            ].compactMap { $0 }

            for view in overlayViewsToHide {
                view.layer.removeAllAnimations()
                view.isUserInteractionEnabled = false
                view.alpha = 0
                view.transform = .identity
                view.isHidden = true
            }

            if preserveTabBar, let tabVC = tabBarController {
                isTabBarVisible = true
                let dockView = verticalDockHostController?.view
                if isUsingVerticalDock, let dockView = dockView {
                    tabVC.view.layer.removeAllAnimations()
                    tabVC.view.isUserInteractionEnabled = false
                    tabVC.view.alpha = 0
                    tabVC.view.transform = .identity
                    tabVC.view.isHidden = true

                    dockView.layer.removeAllAnimations()
                    dockView.isHidden = false
                    dockView.alpha = 1
                    dockView.transform = .identity
                    dockView.isUserInteractionEnabled = true
                } else {
                    dockView?.layer.removeAllAnimations()
                    dockView?.isUserInteractionEnabled = false
                    dockView?.alpha = 0
                    dockView?.transform = .identity
                    dockView?.isHidden = true

                    tabVC.view.layer.removeAllAnimations()
                    tabVC.view.isHidden = false
                    tabVC.view.alpha = 1
                    tabVC.view.transform = .identity
                    tabVC.view.isUserInteractionEnabled = true
                    tabVC.tabBar.isHidden = false
                    tabVC.tabBar.alpha = 1
                }
                if let overlay = tabBarOverlayView {
                    overlay.layer.removeAllAnimations()
                    overlay.isHidden = false
                    overlay.alpha = 1
                    overlay.isUserInteractionEnabled = true
                }
            } else {
                isTabBarVisible = false
                let barViewsToHide: [UIView] = [
                    verticalDockHostController?.view,
                    tabBarController?.view
                ].compactMap { $0 }

                for view in barViewsToHide {
                    view.layer.removeAllAnimations()
                    view.isUserInteractionEnabled = false
                    view.alpha = 0
                    view.transform = .identity
                    view.isHidden = true
                }

                if let overlay = tabBarOverlayView {
                    overlay.layer.removeAllAnimations()
                    overlay.isUserInteractionEnabled = false
                    overlay.isHidden = true
                }
            }
        }
    }

    func applyVerticalBarEdge(_ edge: NativeVerticalBarEdge, insetPt: CGFloat) {
        let edgeChanged = currentVerticalBarEdge != edge
        let insetChanged = abs(currentVerticalBarInsetPt - insetPt) >= 0.5
        guard edgeChanged || insetChanged else {
            return
        }
        currentVerticalBarEdge = edge
        currentVerticalBarInsetPt = max(0, insetPt)

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            return
        }

        if isUsingVerticalDock, let parentVC = hostParentVC {
            ensureVerticalDockMounted(in: parentVC)
        }

        if let dockView = verticalDockHostController?.view {
            activateVerticalDockConstraints(dockView: dockView, overlay: overlay)
        }

        visibilityTransitionToken += 1
        let transitionToken = visibilityTransitionToken
        syncTabBarPresentationMode(animated: true, token: transitionToken)

        if let barView = floatingBarHostController?.view {
            activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)
        }
    }

    private func ensureVerticalDockMounted(in parentVC: UIViewController) {
        guard let overlay = tabBarOverlayView else {
            return
        }
        if let existingHost = verticalDockHostController {
            if existingHost.parent !== parentVC {
                existingHost.willMove(toParent: nil)
                existingHost.removeFromParent()
                parentVC.addChild(existingHost)
                existingHost.didMove(toParent: parentVC)
            }
            if existingHost.view.superview !== overlay {
                NSLayoutConstraint.deactivate(verticalDockConstraints)
                verticalDockConstraints.removeAll()
                existingHost.view.removeFromSuperview()
                overlay.addSubview(existingHost.view)
                activateVerticalDockConstraints(dockView: existingHost.view, overlay: overlay)
            }
            overlay.targetVerticalDockView = existingHost.view
            return
        }

        let hostVC = makeTransparentHostingController(rootView: VerticalDockView(model: verticalDockModel))
        parentVC.addChild(hostVC)
        overlay.addSubview(hostVC.view)
        activateVerticalDockConstraints(dockView: hostVC.view, overlay: overlay)
        hostVC.didMove(toParent: parentVC)
        overlay.targetVerticalDockView = hostVC.view
        verticalDockHostController = hostVC
    }

    private func activateVerticalDockConstraints(dockView: UIView, overlay: UIView) {
        NSLayoutConstraint.deactivate(verticalDockConstraints)
        verticalDockConstraints.removeAll()

        let safeGuide = overlay.safeAreaLayoutGuide
        let edgeMargin: CGFloat = 8
        let edgeConstraint: NSLayoutConstraint
        if currentVerticalBarEdge == .left {
            edgeConstraint = dockView.leadingAnchor.constraint(equalTo: safeGuide.leadingAnchor, constant: edgeMargin)
        } else {
            edgeConstraint = dockView.trailingAnchor.constraint(equalTo: safeGuide.trailingAnchor, constant: -edgeMargin)
        }

        let constraints: [NSLayoutConstraint] = [
            edgeConstraint,
            dockView.centerYAnchor.constraint(equalTo: safeGuide.centerYAnchor),
            dockView.widthAnchor.constraint(equalToConstant: NativeVerticalBarDetector.defaultCapsuleWidthPt)
        ]
        NSLayoutConstraint.activate(constraints)
        verticalDockConstraints = constraints
    }

    private func syncTabBarPresentationMode(animated: Bool, token: Int? = nil) {
        guard let tabVC = tabBarController else { return }
        let dockView = verticalDockHostController?.view
        let activeToken = token ?? visibilityTransitionToken

        if !isTabBarVisible {
            performWithoutImplicitAnimation {
                tabVC.view.layer.removeAllAnimations()
                dockView?.layer.removeAllAnimations()
                tabVC.view.isUserInteractionEnabled = false
                tabVC.view.alpha = 0
                tabVC.view.transform = .identity
                tabVC.view.isHidden = true
                dockView?.isUserInteractionEnabled = false
                dockView?.alpha = 0
                dockView?.transform = .identity
                dockView?.isHidden = true
                syncOverlayVisibility()
            }
            return
        }

        if isUsingVerticalDock {
            tabVC.view.layer.removeAllAnimations()
            tabVC.view.isUserInteractionEnabled = false
            tabVC.view.alpha = 0
            tabVC.view.transform = .identity
            tabVC.view.isHidden = true

            if let dockView = dockView {
                dockView.layer.removeAllAnimations()
                dockView.isHidden = false
                dockView.isUserInteractionEnabled = true
                dockView.transform = .identity
                if animated && dockView.alpha < 0.05 {
                    dockView.alpha = 0
                    UIView.animate(
                        withDuration: 0.24,
                        delay: 0,
                        options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
                    ) {
                        dockView.alpha = 1
                    } completion: { [weak self] _ in
                        guard let self = self,
                              self.visibilityTransitionToken == activeToken,
                              self.isTabBarVisible,
                              self.isUsingVerticalDock else {
                            return
                        }
                        dockView.alpha = 1
                        dockView.isHidden = false
                        dockView.isUserInteractionEnabled = true
                        dockView.transform = .identity
                        if let overlay = self.tabBarOverlayView {
                            overlay.isHidden = false
                            overlay.alpha = 1
                            overlay.isUserInteractionEnabled = true
                        }
                    }
                } else {
                    dockView.alpha = 1
                }
            }
        } else {
            dockView?.layer.removeAllAnimations()
            dockView?.isUserInteractionEnabled = false
            dockView?.alpha = 0
            dockView?.transform = .identity
            dockView?.isHidden = true

            tabVC.view.layer.removeAllAnimations()
            tabVC.view.isHidden = false
            tabVC.view.isUserInteractionEnabled = true
            tabVC.view.transform = .identity
            tabVC.tabBar.isHidden = false
            tabVC.tabBar.alpha = 1
            if let overlay = tabBarOverlayView {
                overlay.isHidden = false
                overlay.alpha = 1
                overlay.isUserInteractionEnabled = true
            }
            if animated && tabVC.view.alpha < 0.05 {
                tabVC.view.alpha = 0
                UIView.animate(
                    withDuration: 0.24,
                    delay: 0,
                    options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
                ) {
                    tabVC.view.alpha = 1
                } completion: { [weak self] _ in
                    guard let self = self,
                          self.visibilityTransitionToken == activeToken,
                          self.isTabBarVisible,
                          !self.isUsingVerticalDock else {
                        return
                    }
                    tabVC.view.alpha = 1
                    tabVC.view.isHidden = false
                    tabVC.view.isUserInteractionEnabled = true
                    tabVC.tabBar.isHidden = false
                    tabVC.tabBar.alpha = 1
                    tabVC.view.transform = .identity
                    if let overlay = self.tabBarOverlayView {
                        overlay.isHidden = false
                        overlay.alpha = 1
                        overlay.isUserInteractionEnabled = true
                    }
                }
            } else {
                tabVC.view.alpha = 1
            }
        }
        syncOverlayVisibility()
    }

    func teardown() {
        let center = NotificationCenter.default
        for observer in keyboardObservers {
            center.removeObserver(observer)
        }
        keyboardObservers.removeAll()

        NSLayoutConstraint.deactivate(topBarConstraints)
        topBarConstraints.removeAll()

        NSLayoutConstraint.deactivate(verticalDockConstraints)
        verticalDockConstraints.removeAll()

        NSLayoutConstraint.deactivate(floatingBarConstraints)
        floatingBarConstraints.removeAll()
        floatingBarBottomConstraint = nil

        NSLayoutConstraint.deactivate(overlayConstraints)
        overlayConstraints.removeAll()

        detachChildHost(&topLeftHostController)
        detachChildHost(&topCenterHostController)
        detachChildHost(&topRightHostController)
        detachChildHost(&verticalDockHostController)
        detachChildHost(&floatingBarHostController)

        if let tabVC = tabBarController {
            tabVC.delegate = nil
            tabVC.willMove(toParent: nil)
            tabVC.view.removeFromSuperview()
            tabVC.removeFromParent()
            tabBarController = nil
        }

        tabBarOverlayView?.targetTabBar = nil
        tabBarOverlayView?.targetTabBarContainerView = nil
        tabBarOverlayView?.targetVerticalDockView = nil
        tabBarOverlayView?.targetFloatingBarView = nil
        tabBarOverlayView?.targetTopLeftView = nil
        tabBarOverlayView?.targetTopCenterView = nil
        tabBarOverlayView?.targetTopRightView = nil
        tabBarOverlayView?.removeFromSuperview()
        tabBarOverlayView = nil
        hostParentVC = nil

        isTabBarVisible = false
        isSubpageMode = false
        isFloatingBarVisible = false
        isTopBarVisible = false
        swipeBackGestureActive = false
        currentVerticalBarEdge = .none
        currentVerticalBarInsetPt = 0
        currentTopBarSnapshot = nil
        lastTopBarCenterSuppressed = false
        readyTabs.removeAll()
        cachedTopBarByTab.removeAll()
        suppressTopBarAnimationUntil = 0
        currentKeyboardEndFrame = .zero
    }

    private func detachChildHost<V: View>(_ slot: inout UIHostingController<V>?) {
        guard let hostVC = slot else { return }
        hostVC.willMove(toParent: nil)
        hostVC.view.removeFromSuperview()
        hostVC.removeFromParent()
        slot = nil
    }

    // MARK: - Tab Bar

    func show(in parentVC: UIViewController, activeIndex: Int?) {
        ensureMounted(in: parentVC)

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            return
        }

        if let targetIndex = activeIndex {
            applySelectedIndex(targetIndex, on: tabVC)
        }

        if isUsingVerticalDock {
            ensureVerticalDockMounted(in: parentVC)
        }

        if let superview = overlay.superview {
            superview.bringSubviewToFront(overlay)
        }

        let dockView = verticalDockHostController?.view
        tabVC.view.layer.removeAllAnimations()
        tabVC.view.transform = .identity
        dockView?.layer.removeAllAnimations()
        dockView?.transform = .identity

        visibilityTransitionToken += 1
        let token = visibilityTransitionToken
        let activeBarView: UIView? = isUsingVerticalDock ? dockView : tabVC.view
        let isAlreadyCrispVisible = !(activeBarView?.isHidden ?? true) && ((activeBarView?.alpha ?? 0) >= 0.95)
        let shouldAnimateShow = !isAlreadyCrispVisible && (!isTabBarVisible || (activeBarView?.isHidden ?? true) || ((activeBarView?.alpha ?? 0) < 0.05))
        isSubpageMode = false
        swipeBackGestureActive = false
        isTabBarVisible = true

        syncTabBarPresentationMode(animated: shouldAnimateShow, token: token)

        // 若悬浮操作栏已挂载，同步将其底部锚点按当前 Dock 模式刷新
        if let barView = floatingBarHostController?.view {
            activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)
        }
    }

    func hide() {
        isSubpageMode = true
        isTabBarVisible = false
        swipeBackGestureActive = false
        visibilityTransitionToken += 1

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            syncOverlayVisibility()
            return
        }

        let dockView = verticalDockHostController?.view

        // 同步立即隐藏底栏与竖向 Dock，彻底消除子页内 0.2s 淡出残留透底竞态；
        // 绝不误伤独立可见的顶栏或悬浮操作栏；若悬浮栏已挂载则立即按当前 isTabBarVisible 同步锚点
        performWithoutImplicitAnimation {
            tabVC.view.layer.removeAllAnimations()
            dockView?.layer.removeAllAnimations()

            tabVC.view.isUserInteractionEnabled = false
            tabVC.view.alpha = 0
            tabVC.view.transform = .identity
            tabVC.view.isHidden = true

            dockView?.isUserInteractionEnabled = false
            dockView?.alpha = 0
            dockView?.transform = .identity
            dockView?.isHidden = true

            if !isFloatingBarVisible && !isTopBarVisible {
                overlay.isUserInteractionEnabled = false
            }
            if let barView = floatingBarHostController?.view {
                activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)
            }
            syncOverlayVisibility()
        }
    }

    func setActiveTab(index: Int) {
        guard let tabVC = tabBarController else {
            return
        }
        let clampedIndex = max(0, min(nativeTabDescriptors.count - 1, index))
        let didChange = tabVC.selectedIndex != clampedIndex || activeTabIndex != clampedIndex
        applySelectedIndex(clampedIndex, on: tabVC)
        if didChange && isTabBarVisible {
            applyCachedTopBarForTabSwitch(to: clampedIndex)
        }
    }

    func setSwipeBackProgress(progress: Double, active: Bool, committed: Bool = false) {
        if !active && committed {
            commitSwipeBackPop()
            return
        }

        guard let overlay = tabBarOverlayView else {
            if !active {
                swipeBackGestureActive = false
            }
            return
        }

        let p = CGFloat(progress.isFinite ? min(max(progress, 0.0), 1.0) : 0.0)
        var topSlots: [(view: UIView, hasContent: Bool, interactive: Bool)] = []
        if let leftView = topLeftHostController?.view {
            topSlots.append((leftView, !topLeftModel.items.isEmpty, true))
        }
        if let centerView = topCenterHostController?.view {
            topSlots.append((centerView, !topCenterModel.title.isEmpty || !topCenterModel.badge.isEmpty, false))
        }
        if let rightView = topRightHostController?.view {
            topSlots.append((rightView, !topRightModel.items.isEmpty, true))
        }

        if active {
            if !swipeBackGestureActive {
                swipeBackGestureActive = true
                visibilityTransitionToken += 1
                topBarTransitionToken += 1
            }
            performWithoutImplicitAnimation {
                // 统一按完整拖拽宽度平移所有可见 TopBar 槽位并单调淡出，彻底避免「<」滞留左侧
                let dx = overlay.bounds.width * p
                let topAlpha = max(0, 1 - p * 1.4)
                for slot in topSlots {
                    slot.view.layer.removeAllAnimations()
                    slot.view.isUserInteractionEnabled = false
                    if isTopBarVisible && slot.hasContent {
                        slot.view.isHidden = false
                        slot.view.transform = CGAffineTransform(translationX: dx, y: 0)
                        slot.view.alpha = topAlpha
                    } else {
                        slot.view.alpha = 0
                        slot.view.isHidden = true
                        slot.view.transform = .identity
                    }
                }

                if let tabVC = tabBarController, !isTabBarVisible {
                    let dockView = verticalDockHostController?.view
                    let activeBarView: UIView? = isUsingVerticalDock ? dockView : tabVC.view
                    let inactiveBarView: UIView? = isUsingVerticalDock ? tabVC.view : dockView

                    inactiveBarView?.layer.removeAllAnimations()
                    inactiveBarView?.isUserInteractionEnabled = false
                    inactiveBarView?.alpha = 0
                    inactiveBarView?.transform = .identity
                    inactiveBarView?.isHidden = true

                    if p <= 0.02 {
                        activeBarView?.layer.removeAllAnimations()
                        activeBarView?.isUserInteractionEnabled = false
                        activeBarView?.alpha = 0
                        activeBarView?.transform = .identity
                        activeBarView?.isHidden = true
                    } else if let activeBarView = activeBarView {
                        let barProgress = min(1, max(0, (p - 0.02) / 0.98))
                        overlay.layer.removeAllAnimations()
                        overlay.isHidden = false
                        overlay.alpha = 1
                        overlay.isUserInteractionEnabled = false

                        activeBarView.layer.removeAllAnimations()
                        activeBarView.isHidden = false
                        activeBarView.isUserInteractionEnabled = false
                        activeBarView.alpha = barProgress
                        if isUsingVerticalDock {
                            let slideSign: CGFloat = currentVerticalBarEdge == .left ? -1 : 1
                            activeBarView.transform = CGAffineTransform(translationX: slideSign * (1 - barProgress) * 18, y: 0)
                        } else {
                            tabVC.tabBar.isHidden = false
                            tabVC.tabBar.alpha = 1
                            activeBarView.transform = CGAffineTransform(translationX: 0, y: (1 - barProgress) * 18)
                        }
                    }
                }
            }
            return
        }

        // active == false && committed == false（取消回弹）
        guard swipeBackGestureActive else {
            return
        }
        swipeBackGestureActive = false

        performWithoutImplicitAnimation {
            for slot in topSlots {
                slot.view.layer.removeAllAnimations()
                slot.view.transform = .identity
                let visible = isTopBarVisible && slot.hasContent
                slot.view.isHidden = !visible
                slot.view.alpha = visible ? 1 : 0
                slot.view.isUserInteractionEnabled = visible && slot.interactive
            }

            tabBarController?.view.transform = .identity
            verticalDockHostController?.view.transform = .identity
            visibilityTransitionToken += 1
            syncTabBarPresentationMode(animated: false, token: visibilityTransitionToken)
        }
    }

    func commitSwipeBackPop() {
        swipeBackGestureActive = false
        isSubpageMode = false
        isTopBarVisible = false
        currentTopBarSnapshot = nil
        lastTopBarCenterSuppressed = false
        topBarTransitionToken += 1
        visibilityTransitionToken += 1
        isTabBarVisible = true

        performWithoutImplicitAnimation {
            let topViews: [UIView] = [
                topLeftHostController?.view,
                topCenterHostController?.view,
                topRightHostController?.view
            ].compactMap { $0 }
            for view in topViews {
                view.layer.removeAllAnimations()
                view.isUserInteractionEnabled = false
                view.alpha = 0
                view.transform = .identity
                view.isHidden = true
            }

            if let tabVC = tabBarController {
                let dockView = verticalDockHostController?.view
                if isUsingVerticalDock, let dockView = dockView {
                    tabVC.view.layer.removeAllAnimations()
                    tabVC.view.isUserInteractionEnabled = false
                    tabVC.view.alpha = 0
                    tabVC.view.transform = .identity
                    tabVC.view.isHidden = true

                    dockView.layer.removeAllAnimations()
                    dockView.transform = .identity
                    dockView.alpha = 1
                    dockView.isHidden = false
                    dockView.isUserInteractionEnabled = true
                } else {
                    dockView?.layer.removeAllAnimations()
                    dockView?.isUserInteractionEnabled = false
                    dockView?.alpha = 0
                    dockView?.transform = .identity
                    dockView?.isHidden = true

                    tabVC.view.layer.removeAllAnimations()
                    tabVC.view.transform = .identity
                    tabVC.view.alpha = 1
                    tabVC.view.isHidden = false
                    tabVC.view.isUserInteractionEnabled = true
                    tabVC.tabBar.isHidden = false
                    tabVC.tabBar.alpha = 1
                }
            }
            syncOverlayVisibility()
        }
    }

    // MARK: - Top Bar

    /// 切 Tab 瞬间仅打开短窗口抑制过渡动画，不再提前隐藏当前顶栏与悬浮操作栏；
    /// 等待 Web 在同一 React commit 帧提交目标 Tab 的最终态后零动画直切或收起，避免提前抽走造成空白闪烁。
    private func applyCachedTopBarForTabSwitch(to targetIndex: Int) {
        suppressTopBarAnimationUntil = ProcessInfo.processInfo.systemUptime + 0.25
    }

    func setTopBar(
        in parentVC: UIViewController,
        leftItems: [NativeTopBarItemSpec],
        centerTitle: String,
        centerBadge: String,
        rightItems: [NativeTopBarItemSpec],
        tabIndex: Int? = nil,
        animated: Bool? = nil,
        cacheOnly: Bool = false
    ) {
        let snapshot = NativeTopBarSnapshot(
            leftItems: leftItems,
            centerTitle: centerTitle,
            centerBadge: centerBadge,
            rightItems: rightItems
        )

        if let tabIdx = tabIndex, tabIdx >= 0 && tabIdx < nativeTabDescriptors.count {
            readyTabs.insert(tabIdx)
            if snapshot.isEmpty {
                cachedTopBarByTab.removeValue(forKey: tabIdx)
            } else {
                cachedTopBarByTab[tabIdx] = snapshot
            }
        }

        if cacheOnly {
            return
        }

        let hasLeft = !leftItems.isEmpty
        let rawHasCenter = !centerTitle.isEmpty || !centerBadge.isEmpty
        let hasRight = !rightItems.isEmpty

        if snapshot.isEmpty {
            hideTopBar(clearTabIndex: nil, animated: animated)
            return
        }

        ensureMounted(in: parentVC)
        ensureTopBarMounted(in: parentVC)

        guard let overlay = tabBarOverlayView,
              let leftView = topLeftHostController?.view,
              let centerView = topCenterHostController?.view,
              let rightView = topRightHostController?.view else {
            return
        }

        // 依据当前安全区宽度预估中间标题胶囊可用空间，避免窄屏或右侧按钮 ≥3 个时挤压成「...」死胶囊
        let safeWidth: CGFloat = {
            let guideWidth = overlay.safeAreaLayoutGuide.layoutFrame.width
            if guideWidth > 0 { return guideWidth }
            if overlay.bounds.width > 0 { return overlay.bounds.width }
            return parentVC.view.bounds.width
        }()
        let estimateClusterWidth: ([NativeTopBarItemSpec], CGFloat) -> CGFloat = { items, textItemWidth in
            guard !items.isEmpty else { return 0 }
            let widths = items.reduce(CGFloat(0)) { acc, item in
                acc + (item.title.isEmpty ? 44 : textItemWidth)
            }
            let spacing = CGFloat(max(0, items.count - 1)) * 6
            return widths + spacing + 8
        }
        let horizontalPadding: CGFloat = 32
        let availableCenterWidth = safeWidth
            - horizontalPadding
            - estimateClusterWidth(leftItems, 76)
            - estimateClusterWidth(rightItems, 84)
        let shouldSuppressCenter = rawHasCenter && (
            (safeWidth > 0 && rightItems.count >= 3 && safeWidth < 460)
                || (safeWidth > 0 && availableCenterWidth < 72)
        )
        let hasCenter = rawHasCenter && !shouldSuppressCenter

        // 若切 Tab 时原生已同步展示完全相同的缓存态且标题显隐状态未变，跳过冗余重排，防止无谓闪烁
        if isTopBarVisible && currentTopBarSnapshot == snapshot && lastTopBarCenterSuppressed == shouldSuppressCenter {
            if let superview = overlay.superview {
                superview.bringSubviewToFront(overlay)
            }
            return
        }

        let now = ProcessInfo.processInfo.systemUptime
        let shouldAnimate = (animated ?? true) && (now >= suppressTopBarAnimationUntil)

        let updateModelsAndLayout = {
            self.topLeftModel.items = leftItems
            self.topCenterModel.title = hasCenter ? centerTitle : ""
            self.topCenterModel.badge = hasCenter ? centerBadge : ""
            self.topRightModel.items = rightItems
            self.currentTopBarSnapshot = snapshot
            self.lastTopBarCenterSuppressed = shouldSuppressCenter

            self.activateTopBarConstraints(overlay: overlay, hasLeft: hasLeft, hasRight: hasRight)

            if #unavailable(iOS 16.0) {
                leftView.sizeToFit()
                centerView.sizeToFit()
                rightView.sizeToFit()
            }
            leftView.invalidateIntrinsicContentSize()
            centerView.invalidateIntrinsicContentSize()
            rightView.invalidateIntrinsicContentSize()
            overlay.setNeedsLayout()

            overlay.bringSubviewToFront(centerView)
            overlay.bringSubviewToFront(leftView)
            overlay.bringSubviewToFront(rightView)
            if let superview = overlay.superview {
                superview.bringSubviewToFront(overlay)
            }
        }

        topBarTransitionToken += 1
        let wasHidden = !isTopBarVisible
        isTopBarVisible = true
        syncOverlayVisibility()

        if !shouldAnimate {
            performWithoutImplicitAnimation {
                updateModelsAndLayout()
                let applyInstant: (UIView, Bool, Bool) -> Void = { view, visible, interactive in
                    view.layer.removeAllAnimations()
                    if visible {
                        view.isHidden = false
                        view.isUserInteractionEnabled = interactive
                        view.alpha = 1
                        view.transform = .identity
                    } else {
                        view.isUserInteractionEnabled = false
                        view.alpha = 0
                        view.isHidden = true
                        view.transform = .identity
                    }
                }
                applyInstant(leftView, hasLeft, true)
                applyInstant(centerView, hasCenter, false)
                applyInstant(rightView, hasRight, true)
                overlay.layoutIfNeeded()
            }
            return
        }

        performWithoutImplicitAnimation {
            updateModelsAndLayout()
            overlay.layoutIfNeeded()
        }

        let applySlot: (UIView, Bool, Bool) -> Void = { view, visible, interactive in
            if visible {
                view.isHidden = false
                view.isUserInteractionEnabled = interactive
                if wasHidden || view.alpha < 0.05 {
                    view.layer.removeAllAnimations()
                    view.alpha = 0
                    view.transform = CGAffineTransform(translationX: 0, y: -6)
                    UIView.animate(
                        withDuration: 0.22,
                        delay: 0,
                        options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
                    ) {
                        view.alpha = 1
                        view.transform = .identity
                    }
                } else {
                    view.alpha = 1
                    view.transform = .identity
                }
            } else {
                view.layer.removeAllAnimations()
                view.isUserInteractionEnabled = false
                view.alpha = 0
                view.isHidden = true
                view.transform = .identity
            }
        }

        applySlot(leftView, hasLeft, true)
        applySlot(centerView, hasCenter, false)
        applySlot(rightView, hasRight, true)
    }

    func hideTopBar(clearTabIndex: Int? = nil, animated: Bool? = nil) {
        if let tabIdx = clearTabIndex, tabIdx >= 0 && tabIdx < nativeTabDescriptors.count {
            readyTabs.insert(tabIdx)
            cachedTopBarByTab.removeValue(forKey: tabIdx)
        }

        currentTopBarSnapshot = nil
        lastTopBarCenterSuppressed = false

        let views = [
            topLeftHostController?.view,
            topCenterHostController?.view,
            topRightHostController?.view
        ].compactMap { $0 }

        guard !views.isEmpty else {
            isTopBarVisible = false
            syncOverlayVisibility()
            return
        }

        topBarTransitionToken += 1
        let token = topBarTransitionToken
        isTopBarVisible = false

        let now = ProcessInfo.processInfo.systemUptime
        let shouldAnimate = (animated ?? true) && (now >= suppressTopBarAnimationUntil)

        if !shouldAnimate {
            performWithoutImplicitAnimation {
                for view in views {
                    view.layer.removeAllAnimations()
                    view.isUserInteractionEnabled = false
                    view.alpha = 0
                    view.transform = .identity
                    view.isHidden = true
                }
                if !isTabBarVisible && !isFloatingBarVisible {
                    tabBarOverlayView?.isUserInteractionEnabled = false
                }
                syncOverlayVisibility()
            }
            return
        }

        for view in views {
            view.isUserInteractionEnabled = false
        }

        if !isTabBarVisible && !isFloatingBarVisible {
            tabBarOverlayView?.isUserInteractionEnabled = false
        }

        UIView.animate(
            withDuration: 0.16,
            delay: 0,
            options: [.beginFromCurrentState, .curveEaseInOut]
        ) {
            for view in views {
                view.alpha = 0
                view.transform = CGAffineTransform(translationX: 0, y: -4)
            }
        } completion: { [weak self] _ in
            guard let self = self,
                  self.topBarTransitionToken == token,
                  !self.isTopBarVisible else {
                return
            }
            for view in views {
                view.isHidden = true
                view.transform = .identity
            }
            self.syncOverlayVisibility()
        }
    }

    private func ensureTopBarMounted(in parentVC: UIViewController) {
        guard let overlay = tabBarOverlayView else {
            return
        }

        let needsMount = topLeftHostController == nil
            || topCenterHostController == nil
            || topRightHostController == nil

        if !needsMount {
            let hosts: [UIViewController] = [
                topLeftHostController,
                topCenterHostController,
                topRightHostController
            ].compactMap { $0 }
            var needsRelayout = false
            for host in hosts {
                if host.parent !== parentVC {
                    host.willMove(toParent: nil)
                    host.removeFromParent()
                    parentVC.addChild(host)
                    host.didMove(toParent: parentVC)
                }
                if host.view.superview !== overlay {
                    host.view.removeFromSuperview()
                    overlay.addSubview(host.view)
                    needsRelayout = true
                }
            }
            if needsRelayout {
                activateTopBarConstraints(
                    overlay: overlay,
                    hasLeft: !topLeftModel.items.isEmpty,
                    hasRight: !topRightModel.items.isEmpty
                )
            }
            overlay.targetTopLeftView = topLeftHostController?.view
            overlay.targetTopCenterView = topCenterHostController?.view
            overlay.targetTopRightView = topRightHostController?.view
            return
        }

        let leftHost = makeTransparentHostingController(rootView: TopBarClusterView(model: topLeftModel))
        let centerHost = makeTransparentHostingController(rootView: TopBarCenterView(model: topCenterModel))
        let rightHost = makeTransparentHostingController(rootView: TopBarClusterView(model: topRightModel))

        for host in [centerHost as UIViewController, leftHost, rightHost] {
            parentVC.addChild(host)
            overlay.addSubview(host.view)
            host.didMove(toParent: parentVC)
        }

        self.topLeftHostController = leftHost
        self.topCenterHostController = centerHost
        self.topRightHostController = rightHost

        overlay.targetTopLeftView = leftHost.view
        overlay.targetTopCenterView = centerHost.view
        overlay.targetTopRightView = rightHost.view

        activateTopBarConstraints(
            overlay: overlay,
            hasLeft: !topLeftModel.items.isEmpty,
            hasRight: !topRightModel.items.isEmpty
        )
    }

    private func activateTopBarConstraints(overlay: UIView, hasLeft: Bool, hasRight: Bool) {
        NSLayoutConstraint.deactivate(topBarConstraints)
        topBarConstraints.removeAll()

        guard let leftView = topLeftHostController?.view,
              let centerView = topCenterHostController?.view,
              let rightView = topRightHostController?.view else {
            return
        }

        leftView.setContentCompressionResistancePriority(.required, for: .horizontal)
        rightView.setContentCompressionResistancePriority(.required, for: .horizontal)
        centerView.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        let safeGuide = overlay.safeAreaLayoutGuide
        let centerXConstraint = centerView.centerXAnchor.constraint(equalTo: safeGuide.centerXAnchor)
        centerXConstraint.priority = .defaultLow

        var constraints: [NSLayoutConstraint] = [
            leftView.topAnchor.constraint(equalTo: safeGuide.topAnchor, constant: 4),
            leftView.leadingAnchor.constraint(equalTo: safeGuide.leadingAnchor, constant: 16),

            rightView.topAnchor.constraint(equalTo: safeGuide.topAnchor, constant: 4),
            rightView.trailingAnchor.constraint(equalTo: safeGuide.trailingAnchor, constant: -16),

            // 与 44pt 高度左右按钮簇几何中心对齐（top + 4 + 22 = top + 26），375pt 窄屏优先避让左右按钮簇
            centerXConstraint,
            centerView.centerYAnchor.constraint(equalTo: safeGuide.topAnchor, constant: 26),
            centerView.leadingAnchor.constraint(greaterThanOrEqualTo: safeGuide.leadingAnchor, constant: 16),
            centerView.trailingAnchor.constraint(lessThanOrEqualTo: safeGuide.trailingAnchor, constant: -16)
        ]

        if hasLeft {
            constraints.append(
                centerView.leadingAnchor.constraint(greaterThanOrEqualTo: leftView.trailingAnchor, constant: 8)
            )
        }
        if hasRight {
            constraints.append(
                centerView.trailingAnchor.constraint(lessThanOrEqualTo: rightView.leadingAnchor, constant: -8)
            )
        }

        NSLayoutConstraint.activate(constraints)
        topBarConstraints = constraints
    }

    private func makeTransparentHostingController<V: View>(rootView: V) -> UIHostingController<V> {
        let hostVC = UIHostingController(rootView: rootView)
        if #available(iOS 16.0, *) {
            hostVC.sizingOptions = [.intrinsicContentSize]
        }
        hostVC.view.translatesAutoresizingMaskIntoConstraints = false
        hostVC.view.backgroundColor = .clear
        hostVC.view.isOpaque = false
        hostVC.view.clipsToBounds = false
        hostVC.view.isHidden = true
        hostVC.view.alpha = 0
        hostVC.view.isUserInteractionEnabled = false
        return hostVC
    }

    // MARK: - Floating Action Bar

    func showFloatingActionBar(
        in parentVC: UIViewController,
        mode: NativeFloatingBarMode,
        title: String,
        subtitle: String,
        subtitleMenu: [NativeTopBarMenuOptionSpec],
        buttonTitle: String,
        isDefaultButtonTitle: Bool = false,
        disabled: Bool,
        loading: Bool,
        actions: [NativeFloatingActionSpec]
    ) {
        ensureMounted(in: parentVC)
        ensureFloatingBarMounted(in: parentVC)

        floatingBarModel.mode = mode
        floatingBarModel.title = title
        floatingBarModel.subtitle = subtitle
        floatingBarModel.subtitleMenu = subtitleMenu
        floatingBarModel.buttonTitle = buttonTitle
        floatingBarModel.isUsingDefaultSaveButtonTitle = isDefaultButtonTitle || buttonTitle == currentDefaultSaveButtonTitle
        floatingBarModel.disabled = disabled
        floatingBarModel.loading = loading
        floatingBarModel.actions = actions

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController,
              let barView = floatingBarHostController?.view else {
            return
        }

        overlay.floatingBarIsActionsMode = (mode == .actions)

        // 每次展示前均按当前 isTabBarVisible 与 mode 同步约束，避免底栏显隐或模式切换后锚点残留错位
        activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)

        barView.invalidateIntrinsicContentSize()
        overlay.setNeedsLayout()

        overlay.bringSubviewToFront(barView)
        if let superview = overlay.superview {
            superview.bringSubviewToFront(overlay)
        }

        floatingBarTransitionToken += 1
        let wasHidden = !isFloatingBarVisible || barView.isHidden || barView.alpha < 0.05
        isFloatingBarVisible = true

        syncOverlayVisibility()
        barView.isHidden = false
        barView.isUserInteractionEnabled = true
        applyKeyboardOffsetToFloatingBar(animated: false, duration: 0, curveRawValue: 0)

        if wasHidden {
            barView.alpha = 0
            barView.transform = CGAffineTransform(translationX: 0, y: 12)
            UIView.animate(
                withDuration: 0.26,
                delay: 0,
                options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
            ) {
                barView.alpha = 1
                barView.transform = .identity
            }
        } else {
            barView.alpha = 1
            barView.transform = .identity
        }
    }

    func hideFloatingActionBar(animated: Bool = true) {
        guard let barView = floatingBarHostController?.view else {
            isFloatingBarVisible = false
            syncOverlayVisibility()
            return
        }

        floatingBarTransitionToken += 1
        let token = floatingBarTransitionToken
        isFloatingBarVisible = false
        barView.isUserInteractionEnabled = false

        if !isTabBarVisible && !isTopBarVisible {
            tabBarOverlayView?.isUserInteractionEnabled = false
        }

        if !animated {
            performWithoutImplicitAnimation {
                barView.layer.removeAllAnimations()
                barView.alpha = 0
                barView.transform = .identity
                barView.isHidden = true
                syncOverlayVisibility()
            }
            return
        }

        UIView.animate(
            withDuration: 0.18,
            delay: 0,
            options: [.beginFromCurrentState, .curveEaseInOut]
        ) {
            barView.alpha = 0
            barView.transform = CGAffineTransform(translationX: 0, y: 8)
        } completion: { [weak self] _ in
            guard let self = self,
                  self.floatingBarTransitionToken == token,
                  !self.isFloatingBarVisible else {
                return
            }
            barView.isHidden = true
            barView.transform = .identity
            self.syncOverlayVisibility()
        }
    }

    // 父容器可见性与底栏/顶栏/悬浮操作栏完全解耦：严格依据目标布尔状态决定父层显隐，避免动画期间旧 isHidden 误隐藏
    private func syncOverlayVisibility() {
        guard let overlay = tabBarOverlayView else { return }
        let anyVisible = isTabBarVisible || isFloatingBarVisible || isTopBarVisible
        if anyVisible {
            overlay.isHidden = false
            overlay.alpha = 1
            overlay.isUserInteractionEnabled = true
        } else {
            overlay.isUserInteractionEnabled = false
            overlay.isHidden = true
        }
    }

    private func setupKeyboardObservers() {
        let center = NotificationCenter.default
        let willChangeObserver = center.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self = self else { return }
            let endFrame = (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
            let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
            let curveRaw = (notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
            Task { @MainActor in
                self.currentKeyboardEndFrame = endFrame
                self.applyKeyboardOffsetToFloatingBar(animated: true, duration: duration, curveRawValue: curveRaw)
            }
        }
        let willHideObserver = center.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self = self else { return }
            let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.22
            let curveRaw = (notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
            Task { @MainActor in
                self.currentKeyboardEndFrame = .zero
                self.applyKeyboardOffsetToFloatingBar(animated: true, duration: duration, curveRawValue: curveRaw)
            }
        }
        keyboardObservers = [willChangeObserver, willHideObserver]
    }

    private func applyKeyboardOffsetToFloatingBar(
        animated: Bool,
        duration: Double,
        curveRawValue: UInt
    ) {
        guard isFloatingBarVisible,
              let overlay = tabBarOverlayView,
              let bottomConstraint = floatingBarBottomConstraint else {
            return
        }

        let baseConstant: CGFloat = -10
        var targetConstant = baseConstant

        if currentKeyboardEndFrame.height > 1, overlay.bounds.height > 0 {
            let converted = overlay.convert(currentKeyboardEndFrame, from: nil)
            if converted.minY < overlay.bounds.maxY {
                let anchorY: CGFloat
                if isTabBarVisible && !isUsingVerticalDock, let tabBar = tabBarController?.tabBar {
                    let tabFrameInOverlay = overlay.convert(tabBar.bounds, from: tabBar)
                    anchorY = tabFrameInOverlay.minY
                } else {
                    anchorY = overlay.bounds.maxY - overlay.safeAreaInsets.bottom
                }
                let desiredBottomY = converted.minY - 10
                let extraLift = max(0, (anchorY + baseConstant) - desiredBottomY)
                targetConstant = baseConstant - extraLift
            }
        }

        guard abs(bottomConstraint.constant - targetConstant) > 0.5 else {
            return
        }

        bottomConstraint.constant = targetConstant
        if animated && duration > 0 {
            let options = UIView.AnimationOptions(rawValue: (curveRawValue << 16) | UIView.AnimationOptions.beginFromCurrentState.rawValue)
            UIView.animate(withDuration: duration, delay: 0, options: options) {
                overlay.layoutIfNeeded()
            }
        } else {
            overlay.layoutIfNeeded()
        }
    }

    private func ensureFloatingBarMounted(in parentVC: UIViewController) {
        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            return
        }

        if let existingHost = floatingBarHostController {
            if existingHost.parent !== parentVC {
                existingHost.willMove(toParent: nil)
                existingHost.removeFromParent()
                parentVC.addChild(existingHost)
                existingHost.didMove(toParent: parentVC)
            }
            if existingHost.view.superview !== overlay {
                NSLayoutConstraint.deactivate(floatingBarConstraints)
                floatingBarConstraints.removeAll()
                floatingBarBottomConstraint = nil
                existingHost.view.removeFromSuperview()
                overlay.addSubview(existingHost.view)
                activateFloatingBarConstraints(barView: existingHost.view, overlay: overlay, tabBar: tabVC.tabBar)
            }
            overlay.targetFloatingBarView = existingHost.view
            return
        }

        let hostVC = makeTransparentHostingController(rootView: FloatingActionBarView(model: floatingBarModel))
        parentVC.addChild(hostVC)
        overlay.addSubview(hostVC.view)
        activateFloatingBarConstraints(barView: hostVC.view, overlay: overlay, tabBar: tabVC.tabBar)
        hostVC.didMove(toParent: parentVC)

        overlay.targetFloatingBarView = hostVC.view
        self.floatingBarHostController = hostVC
    }

    private func activateFloatingBarConstraints(
        barView: UIView,
        overlay: UIView,
        tabBar: UITabBar
    ) {
        // 重挂或切换锚点前先彻底停用旧约束，防止约束冲突或重复堆积
        NSLayoutConstraint.deactivate(floatingBarConstraints)
        floatingBarConstraints.removeAll()
        floatingBarBottomConstraint = nil

        let safeGuide = overlay.safeAreaLayoutGuide
        let bottomConstraint = (isTabBarVisible && !isUsingVerticalDock)
            ? barView.bottomAnchor.constraint(equalTo: tabBar.topAnchor, constant: -10)
            : barView.bottomAnchor.constraint(equalTo: safeGuide.bottomAnchor, constant: -10)

        let dockClearance: CGFloat = isTabBarVisible && isUsingVerticalDock
            ? (NativeVerticalBarDetector.defaultCapsuleWidthPt + 20)
            : 12
        let leadingPad: CGFloat = currentVerticalBarEdge == .left ? dockClearance : 12
        let trailingPad: CGFloat = currentVerticalBarEdge == .right ? dockClearance : 12

        var constraints: [NSLayoutConstraint] = [
            bottomConstraint,
            barView.centerXAnchor.constraint(equalTo: safeGuide.centerXAnchor),
            barView.leadingAnchor.constraint(greaterThanOrEqualTo: safeGuide.leadingAnchor, constant: leadingPad),
            barView.trailingAnchor.constraint(lessThanOrEqualTo: safeGuide.trailingAnchor, constant: -trailingPad),
            barView.widthAnchor.constraint(lessThanOrEqualToConstant: 448)
        ]

        if floatingBarModel.mode == .save {
            let preferredWidth = barView.widthAnchor.constraint(equalTo: safeGuide.widthAnchor, constant: -(leadingPad + trailingPad))
            preferredWidth.priority = .defaultHigh
            constraints.append(barView.heightAnchor.constraint(greaterThanOrEqualToConstant: 54))
            constraints.append(preferredWidth)
        } else {
            constraints.append(barView.heightAnchor.constraint(greaterThanOrEqualToConstant: 44))
        }

        NSLayoutConstraint.activate(constraints)
        floatingBarConstraints = constraints
        floatingBarBottomConstraint = bottomConstraint
        applyKeyboardOffsetToFloatingBar(animated: false, duration: 0, curveRawValue: 0)
    }

    // MARK: - UITabBarControllerDelegate

    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        guard !isProgrammaticSelection else {
            return
        }
        let selectedIndex = tabBarController.selectedIndex
        guard selectedIndex >= 0 && selectedIndex < nativeTabDescriptors.count else {
            return
        }
        if selectedIndex != activeTabIndex {
            activeTabIndex = selectedIndex
            // 在同一主线程周期内先同步收起旧顶栏或切换至目标 Tab 缓存顶栏，再通知前端切换视图
            applyCachedTopBarForTabSwitch(to: selectedIndex)
        }
        onSelect(selectedIndex)
    }

    // MARK: - Private Mounting & State Sync

    private func applySelectedIndex(_ requestedIndex: Int, on tabVC: UITabBarController) {
        let clampedIndex = max(0, min(nativeTabDescriptors.count - 1, requestedIndex))
        activeTabIndex = clampedIndex
        verticalDockModel.activeIndex = clampedIndex
        guard tabVC.selectedIndex != clampedIndex else {
            return
        }
        isProgrammaticSelection = true
        tabVC.selectedIndex = clampedIndex
        isProgrammaticSelection = false
    }

    private func ensureMounted(in parentVC: UIViewController) {
        guard let parentView = parentVC.view else {
            return
        }
        self.hostParentVC = parentVC

        if let existingOverlay = tabBarOverlayView, let existingTabVC = tabBarController {
            if existingTabVC.parent !== parentVC {
                existingTabVC.willMove(toParent: nil)
                existingTabVC.removeFromParent()
                parentVC.addChild(existingTabVC)
                existingTabVC.didMove(toParent: parentVC)
            }
            if existingOverlay.superview !== parentView {
                NSLayoutConstraint.deactivate(overlayConstraints)
                overlayConstraints.removeAll()
                existingOverlay.removeFromSuperview()
                parentView.addSubview(existingOverlay)
                let newOverlayConstraints = [
                    existingOverlay.topAnchor.constraint(equalTo: parentView.topAnchor),
                    existingOverlay.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
                    existingOverlay.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
                    existingOverlay.trailingAnchor.constraint(equalTo: parentView.trailingAnchor)
                ]
                NSLayoutConstraint.activate(newOverlayConstraints)
                overlayConstraints = newOverlayConstraints
            }
            return
        }

        // 构建系统原生 UITabBarController，绝不设置不透明背景或覆写 UITabBarAppearance，
        // 完全交由 iOS 26/27 原生渲染悬浮液态玻璃胶囊、拖动放大透镜与系统辅助功能适配。
        let tabVC = UITabBarController()
        tabVC.delegate = self
        tabVC.view.translatesAutoresizingMaskIntoConstraints = false
        tabVC.view.backgroundColor = .clear
        tabVC.view.isOpaque = false
        tabVC.view.isHidden = true
        tabVC.view.alpha = 0
        tabVC.view.isUserInteractionEnabled = false

        let placeholders: [UIViewController] = nativeTabDescriptors.map { item in
            let placeholderVC = TransparentTabPlaceholderViewController()
            let resolvedTitle = item.index < tabTitles.count ? tabTitles[item.index] : item.title
            placeholderVC.tabBarItem = UITabBarItem(
                title: resolvedTitle,
                image: UIImage(systemName: item.systemImage),
                tag: item.index
            )
            return placeholderVC
        }
        tabVC.viewControllers = placeholders

        // 确保除系统 tabBar 外的内部过渡容器完全透明且不拦截事件
        for subview in tabVC.view.subviews where subview !== tabVC.tabBar {
            subview.backgroundColor = .clear
            subview.isOpaque = false
            subview.isUserInteractionEnabled = false
        }

        let overlay = PassThroughTabOverlayView()
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.backgroundColor = .clear
        overlay.isOpaque = false
        overlay.clipsToBounds = false
        overlay.targetTabBar = tabVC.tabBar
        overlay.targetTabBarContainerView = tabVC.view
        overlay.isHidden = true
        overlay.alpha = 1
        overlay.isUserInteractionEnabled = false

        parentVC.addChild(tabVC)
        overlay.addSubview(tabVC.view)
        parentView.addSubview(overlay)

        let mountedOverlayConstraints = [
            overlay.topAnchor.constraint(equalTo: parentView.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: parentView.trailingAnchor)
        ]
        NSLayoutConstraint.activate(mountedOverlayConstraints + [
            tabVC.view.topAnchor.constraint(equalTo: overlay.topAnchor),
            tabVC.view.bottomAnchor.constraint(equalTo: overlay.bottomAnchor),
            tabVC.view.leadingAnchor.constraint(equalTo: overlay.leadingAnchor),
            tabVC.view.trailingAnchor.constraint(equalTo: overlay.trailingAnchor)
        ])
        overlayConstraints = mountedOverlayConstraints

        tabVC.didMove(toParent: parentVC)

        self.tabBarController = tabVC
        self.tabBarOverlayView = overlay
    }
}

// MARK: - 透明占位子视图控制器（不遮挡也不截获底层 WKWebView 任何事件）

private final class TransparentTabPlaceholderViewController: UIViewController {
    override func loadView() {
        let passThroughView = TransparentEmptyView()
        passThroughView.backgroundColor = .clear
        passThroughView.isOpaque = false
        passThroughView.isUserInteractionEnabled = false
        self.view = passThroughView
    }
}

private final class TransparentEmptyView: UIView {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        return nil
    }
}

// MARK: - 透传容器：仅在左/中/右原生顶栏容器、原生悬浮操作栏与系统 UITabBar 命中区内响应，其余空白全部穿透给 WKWebView

private final class PassThroughTabOverlayView: UIView {
    weak var targetTabBar: UITabBar?
    weak var targetTabBarContainerView: UIView?
    weak var targetVerticalDockView: UIView?
    weak var targetFloatingBarView: UIView?
    weak var targetTopLeftView: UIView?
    weak var targetTopCenterView: UIView?
    weak var targetTopRightView: UIView?
    var floatingBarIsActionsMode: Bool = false

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, alpha > 0.01, isUserInteractionEnabled else {
            return nil
        }

        // 1. 原生悬浮液态玻璃顶栏：仅命中可见且可交互的左/右/中独立容器 frame，容器之间空白 100% 穿透给 WebView
        for candidate in [targetTopLeftView, targetTopRightView, targetTopCenterView] {
            guard let topView = candidate,
                  !topView.isHidden,
                  topView.alpha > 0.01,
                  topView.isUserInteractionEnabled,
                  topView.bounds.width > 0,
                  topView.bounds.height > 0 else {
                continue
            }
            let localPoint = convert(point, to: topView)
            if topView.bounds.contains(localPoint),
               let hitView = topView.hitTest(localPoint, with: event) {
                return hitView
            }
        }

        // 1.5 iPhone Duo 竖向侧边悬浮 Dock 胶囊（48pt 宽）
        if let dockView = targetVerticalDockView,
           !dockView.isHidden,
           dockView.alpha > 0.01,
           dockView.isUserInteractionEnabled,
           dockView.bounds.width > 0,
           dockView.bounds.height > 0 {
            let localPoint = convert(point, to: dockView)
            let radius = min(dockView.bounds.width, dockView.bounds.height) / 2.0
            let capsulePath = UIBezierPath(roundedRect: dockView.bounds, cornerRadius: radius)
            if capsulePath.contains(localPoint),
               let hitView = dockView.hitTest(localPoint, with: event) {
                return hitView
            }
        }

        // 2. 悬浮操作栏可见时，仅命中胶囊/按钮簇自身区域，外侧空白穿透给底层 WebView
        if let floatingBar = targetFloatingBarView,
           !floatingBar.isHidden,
           floatingBar.alpha > 0.01,
           floatingBar.isUserInteractionEnabled,
           floatingBar.bounds.width > 0,
           floatingBar.bounds.height > 0 {
            let pointInFloating = convert(point, to: floatingBar)
            if floatingBarIsActionsMode {
                if floatingBar.bounds.contains(pointInFloating),
                   let hitView = floatingBar.hitTest(pointInFloating, with: event) {
                    return hitView
                }
            } else {
                let radius = min(floatingBar.bounds.width, floatingBar.bounds.height) / 2.0
                let capsulePath = UIBezierPath(roundedRect: floatingBar.bounds, cornerRadius: radius)
                if capsulePath.contains(pointInFloating),
                   let hitView = floatingBar.hitTest(pointInFloating, with: event) {
                    return hitView
                }
            }
        }

        // 3. 底栏可见时交给系统 UITabBar（向上命中扩展严格收窄至 6pt，避免覆盖上方悬浮操作栏）
        if let container = targetTabBarContainerView,
           (container.isHidden || container.alpha <= 0.01 || !container.isUserInteractionEnabled) {
            return nil
        }
        guard let tabBar = targetTabBar, !tabBar.isHidden, tabBar.alpha > 0.01 else {
            return nil
        }

        let pointInTabBar = convert(point, to: tabBar)
        let expandedBounds = CGRect(
            x: tabBar.bounds.minX - 10,
            y: tabBar.bounds.minY - 6,
            width: tabBar.bounds.width + 20,
            height: tabBar.bounds.height + 16
        )
        guard expandedBounds.contains(pointInTabBar) else {
            return nil
        }

        if let hitView = tabBar.hitTest(pointInTabBar, with: event) {
            return hitView
        }

        // 若系统悬浮液态气泡子视图在动画期间超出 tabBar.bounds，仍允许精确命中该子视图
        for subview in tabBar.subviews.reversed() {
            guard !subview.isHidden, subview.alpha > 0.01, subview.isUserInteractionEnabled else {
                continue
            }
            let pointInSubview = convert(point, to: subview)
            if let hitView = subview.hitTest(pointInSubview, with: event) {
                return hitView
            }
        }

        return nil
    }
}

// MARK: - 矢量 PDF 纸张与可打印区渲染器

private final class VectorPDFPrintPageRenderer: UIPrintPageRenderer {
    private let customPaperRect: CGRect
    private let customPrintableRect: CGRect

    init(paperRect: CGRect, printableRect: CGRect) {
        self.customPaperRect = paperRect
        self.customPrintableRect = printableRect
        super.init()
    }

    override var paperRect: CGRect {
        return customPaperRect
    }

    override var printableRect: CGRect {
        return customPrintableRect
    }
}
