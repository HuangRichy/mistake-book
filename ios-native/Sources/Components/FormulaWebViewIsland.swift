import SwiftUI
import WebKit
import CryptoKit

// MARK: - Weak WKScriptMessageHandler Proxy

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

// MARK: - Strict Offline Navigation Guard

private final class FormulaIslandNavigationGuard: NSObject, WKNavigationDelegate {
    private let allowedDirectoryURL: URL?

    init(allowedDirectoryURL: URL?) {
        self.allowedDirectoryURL = allowedDirectoryURL?.standardizedFileURL
        super.init()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        // Allow only local file URLs inside the bundled FormulaIsland folder
        if url.isFileURL, let allowedDir = allowedDirectoryURL {
            let candidatePath = url.standardizedFileURL.path
            let allowedPrefix = allowedDir.path.hasSuffix("/") ? allowedDir.path : allowedDir.path + "/"
            if candidatePath == allowedDir.path || candidatePath.hasPrefix(allowedPrefix) {
                decisionHandler(.allow)
                return
            }
        }

        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }

        // Block all external network, mailto, tel, and cross-directory navigations
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard let url = navigationResponse.response.url else {
            decisionHandler(.cancel)
            return
        }
        if url.isFileURL || url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }
}

// MARK: - Pooled Read-Only WKWebView Manager

@MainActor
private final class FormulaIslandWebViewPool {
    static let shared = FormulaIslandWebViewPool()

    private let maxPoolSize = 8
    private var idleWebViews: [PooledWebView] = []
    private let sharedProcessPool = WKProcessPool()

    let indexURL: URL?
    let resourceDirURL: URL?

    final class PooledWebView: NSObject, WKScriptMessageHandler {
        let webView: WKWebView
        let navigationGuard: FormulaIslandNavigationGuard
        private let userContentController: WKUserContentController
        private var weakProxy: WeakScriptMessageProxy?

        var isReady: Bool = false
        var lastPayloadHash: String = ""
        var pendingRenderPayload: [String: Any]?
        var onHeightChange: ((CGFloat) -> Void)?

        init(indexURL: URL?, resourceDirURL: URL?, processPool: WKProcessPool) {
            let ucc = WKUserContentController()
            let config = WKWebViewConfiguration()
            config.userContentController = ucc
            config.processPool = processPool
            config.websiteDataStore = .nonPersistent()
            config.allowsInlineMediaPlayback = false
            config.mediaTypesRequiringUserActionForPlayback = .all
            config.preferences.javaScriptCanOpenWindowsAutomatically = false
            if #available(iOS 17.0, *) {
                config.preferences.isElementFullscreenEnabled = false
            }

            let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 48), configuration: config)
            wv.isOpaque = false
            wv.backgroundColor = .clear
            wv.scrollView.backgroundColor = .clear
            wv.scrollView.isScrollEnabled = false
            wv.scrollView.bounces = false
            wv.scrollView.alwaysBounceVertical = false
            wv.scrollView.alwaysBounceHorizontal = false
            wv.scrollView.showsVerticalScrollIndicator = false
            wv.scrollView.showsHorizontalScrollIndicator = false
            wv.scrollView.contentInsetAdjustmentBehavior = .never
            wv.scrollView.pinchGestureRecognizer?.isEnabled = false
            wv.isUserInteractionEnabled = false
            wv.allowsBackForwardNavigationGestures = false
            wv.allowsLinkPreview = false
            if #available(iOS 16.4, *) {
                wv.isInspectable = false
            }

            let navGuard = FormulaIslandNavigationGuard(allowedDirectoryURL: resourceDirURL)
            wv.navigationDelegate = navGuard

            self.webView = wv
            self.navigationGuard = navGuard
            self.userContentController = ucc
            super.init()

            let proxy = WeakScriptMessageProxy(target: self)
            self.weakProxy = proxy
            ucc.add(proxy, name: "heightChanged")
            ucc.add(proxy, name: "islandReady")

            if let indexURL, let resourceDirURL {
                wv.loadFileURL(indexURL, allowingReadAccessTo: resourceDirURL)
            }
        }

        func detachCallbacks() {
            onHeightChange = nil
            pendingRenderPayload = nil
        }

        func teardown() {
            detachCallbacks()
            userContentController.removeScriptMessageHandler(forName: "heightChanged")
            userContentController.removeScriptMessageHandler(forName: "islandReady")
            weakProxy?.target = nil
            weakProxy = nil
            webView.navigationDelegate = nil
            webView.stopLoading()
        }

        func render(markdown: String, isDark: Bool, payloadHash: String) {
            guard lastPayloadHash != payloadHash else { return }
            lastPayloadHash = payloadHash

            let payload: [String: Any] = [
                "markdown": markdown,
                "isDark": isDark,
            ]

            if !isReady {
                pendingRenderPayload = payload
                return
            }
            evaluateRender(payload: payload)
        }

        private func evaluateRender(payload: [String: Any]) {
            guard let jsonData = try? JSONSerialization.data(withJSONObject: payload, options: []),
                  let jsonString = String(data: jsonData, encoding: .utf8) else {
                return
            }
            let js = "window.__mbRender && window.__mbRender(\(jsonString));"
            webView.evaluateJavaScript(js) { [weak self] result, _ in
                guard let self else { return }
                if let heightNumber = result as? NSNumber {
                    self.emitHeight(CGFloat(truncating: heightNumber))
                }
            }
        }

        private func emitHeight(_ rawHeight: CGFloat) {
            guard rawHeight.isFinite else { return }
            let clamped = min(max(rawHeight.rounded(.up), 24), 24_000)
            onHeightChange?(clamped)
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            if message.name == "islandReady" {
                isReady = true
                if let pending = pendingRenderPayload {
                    pendingRenderPayload = nil
                    evaluateRender(payload: pending)
                }
                return
            }
            if message.name == "heightChanged" {
                if let num = message.body as? NSNumber {
                    emitHeight(CGFloat(truncating: num))
                } else if let dbl = message.body as? Double {
                    emitHeight(CGFloat(dbl))
                }
            }
        }
    }

    private init() {
        let bundledIndex = Bundle.main.url(
            forResource: "index",
            withExtension: "html",
            subdirectory: "FormulaIsland"
        ) ?? Bundle.main.url(forResource: "index", withExtension: "html")
        self.indexURL = bundledIndex
        self.resourceDirURL = bundledIndex?.deletingLastPathComponent()
    }

    func prewarm() {
        guard idleWebViews.isEmpty, indexURL != nil else { return }
        let entry = PooledWebView(
            indexURL: indexURL,
            resourceDirURL: resourceDirURL,
            processPool: sharedProcessPool
        )
        idleWebViews.append(entry)
    }

    func checkout() -> PooledWebView {
        if let reused = idleWebViews.popLast() {
            return reused
        }
        return PooledWebView(
            indexURL: indexURL,
            resourceDirURL: resourceDirURL,
            processPool: sharedProcessPool
        )
    }

    func recycle(_ entry: PooledWebView) {
        entry.detachCallbacks()
        entry.webView.removeFromSuperview()
        if idleWebViews.count < maxPoolSize {
            idleWebViews.append(entry)
        } else {
            entry.teardown()
        }
    }
}

// MARK: - SwiftUI Bridge

private struct FormulaWebViewRepresentable: UIViewRepresentable {
    let markdown: String
    let isDark: Bool
    let widthHint: CGFloat
    let onHeightChange: (CGFloat) -> Void

    final class Coordinator {
        var pooled: FormulaIslandWebViewPool.PooledWebView?
        var lastReportedHeight: CGFloat = 24
        var lastWidth: CGFloat = 0

        deinit {
            if let entry = pooled {
                Task { @MainActor in
                    FormulaIslandWebViewPool.shared.recycle(entry)
                }
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let pooled = FormulaIslandWebViewPool.shared.checkout()
        context.coordinator.pooled = pooled

        let coordinator = context.coordinator
        pooled.onHeightChange = { newHeight in
            if abs(newHeight - coordinator.lastReportedHeight) >= 1 {
                coordinator.lastReportedHeight = newHeight
                onHeightChange(newHeight)
            }
        }

        if widthHint > 0 {
            pooled.webView.frame.size.width = widthHint
            coordinator.lastWidth = widthHint
        }

        let hash = payloadDigest(markdown: markdown, isDark: isDark)
        pooled.render(markdown: markdown, isDark: isDark, payloadHash: hash)
        return pooled.webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        guard let pooled = context.coordinator.pooled else { return }

        let coordinator = context.coordinator
        pooled.onHeightChange = { newHeight in
            if abs(newHeight - coordinator.lastReportedHeight) >= 1 {
                coordinator.lastReportedHeight = newHeight
                onHeightChange(newHeight)
            }
        }

        let widthChanged = widthHint > 0 && abs(widthHint - coordinator.lastWidth) >= 2
        if widthChanged {
            coordinator.lastWidth = widthHint
            uiView.frame.size.width = widthHint
        }

        let hash = payloadDigest(markdown: markdown, isDark: isDark)
        if pooled.lastPayloadHash != hash {
            pooled.render(markdown: markdown, isDark: isDark, payloadHash: hash)
        } else if widthChanged && pooled.isReady {
            uiView.evaluateJavaScript("window.__mbScheduleResize && window.__mbScheduleResize();", completionHandler: nil)
        }
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        if let entry = coordinator.pooled {
            coordinator.pooled = nil
            FormulaIslandWebViewPool.shared.recycle(entry)
        }
    }

    private func payloadDigest(markdown: String, isDark: Bool) -> String {
        let raw = "\(isDark ? "D" : "L"):\(markdown)"
        let digest = SHA256.hash(data: Data(raw.utf8))
        return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - Public Exported SwiftUI View

/// Offline, read-only, non-scrolling KaTeX + mhchem + SMILES formula rendering island.
///
/// Uses a strict Content-Security-Policy blocking all external requests and a bounded
/// pooled `WKWebView` manager so scrolling lists do not leak WebContent processes.
public struct FormulaWebViewIsland: View {
    public let markdown: String
    public let colorScheme: ColorScheme
    public let onHeightChange: (CGFloat) -> Void

    @State private var measuredHeight: CGFloat = 24
    @State private var containerWidth: CGFloat = 0

    public init(
        markdown: String,
        colorScheme: ColorScheme,
        onHeightChange: @escaping (CGFloat) -> Void = { _ in }
    ) {
        self.markdown = markdown
        self.colorScheme = colorScheme
        self.onHeightChange = onHeightChange
    }

    public var body: some View {
        Group {
            if markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Color.clear
                    .frame(height: 24)
            } else if FormulaIslandWebViewPool.shared.indexURL != nil {
                FormulaWebViewRepresentable(
                    markdown: markdown,
                    isDark: colorScheme == .dark,
                    widthHint: containerWidth
                ) { nextHeight in
                    let clamped = max(24, nextHeight)
                    if abs(clamped - measuredHeight) >= 1 {
                        measuredHeight = clamped
                    }
                    onHeightChange(clamped)
                }
                .frame(maxWidth: .infinity)
                .frame(height: max(24, measuredHeight))
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear {
                                containerWidth = proxy.size.width
                            }
                            .onChange(of: proxy.size.width) { _, newWidth in
                                containerWidth = newWidth
                            }
                    }
                )
            } else {
                // Defensive fallback if FormulaIsland bundle resources are unavailable
                Text(markdown)
                    .font(.system(size: 15))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 2)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(markdown)
    }

    /// Pre-warms a pooled offline `WKWebView` so the first visible card renders immediately.
    @MainActor
    public static func prewarm() {
        FormulaIslandWebViewPool.shared.prewarm()
    }
}
