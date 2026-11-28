import Foundation
import UIKit
import WebKit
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
        CAPPluginMethod(name: "setGlassStyle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSystemGlassPreferences", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exportPdf", returnType: CAPPluginReturnPromise)
    ]

    @MainActor private var tabBarCoordinator: NativeTabBarCoordinator?
    private var accessibilityObservers: [NSObjectProtocol] = []
    @MainActor private var lastReportedReduceTransparency: Bool?
    @MainActor private var lastReportedIncreaseContrast: Bool?

    public override func load() {
        super.load()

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
        accessibilityObservers = [reduceTransparencyObserver, darkerColorsObserver]
    }

    deinit {
        let center = NotificationCenter.default
        for observer in accessibilityObservers {
            center.removeObserver(observer)
        }
        accessibilityObservers.removeAll()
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

        Task { @MainActor [weak self] in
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

    @objc public func hideTabBar(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            self?.tabBarCoordinator?.hide()
            call.resolve()
        }
    }

    @objc public func setActiveTab(_ call: CAPPluginCall) {
        let requestedIndex = call.getInt("index") ?? 0

        Task { @MainActor [weak self] in
            self?.tabBarCoordinator?.setActiveTab(index: requestedIndex)
            call.resolve()
        }
    }

    @objc public func setGlassStyle(_ call: CAPPluginCall) {
        // 原生 UITabBarController 完全交由 iOS 系统「显示与亮度 → 液态玻璃（透明/着色）」与辅助功能渲染，
        // 此接口保留为安全空实现以兼容网页层调用。
        call.resolve()
    }

    @MainActor
    private func ensureTabBarCoordinator() -> NativeTabBarCoordinator {
        if let existing = tabBarCoordinator {
            return existing
        }
        let coordinator = NativeTabBarCoordinator { [weak self] selectedIndex in
            self?.notifyListeners("tabSelected", data: ["index": selectedIndex])
        }
        tabBarCoordinator = coordinator
        return coordinator
    }

    // MARK: - Lossless Multi-Page Vector PDF Export

    @objc public func exportPdf(_ call: CAPPluginCall) {
        let rawFilename = call.getString("filename") ?? "mistake-book"
        let paperSize = call.getString("paperSize") ?? "a4"
        let requestedContentHeightMm = call.getDouble("contentHeightMm")

        Task { @MainActor [weak self] in
            guard let self = self,
                  let webView = self.bridge?.webView else {
                call.reject("WebView 当前不可用，无法导出 PDF")
                return
            }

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
                call.reject("未检测到可导出的打印页面内容")
                return
            }

            let pdfData = NSMutableData()
            UIGraphicsBeginPDFContextToData(pdfData, geometry.paperRect, nil)
            renderer.prepare(forDrawingPages: NSRange(location: 0, length: pageCount))
            let pdfBounds = UIGraphicsGetPDFContextBounds()

            for pageIndex in 0..<pageCount {
                UIGraphicsBeginPDFPage()
                renderer.drawPage(at: pageIndex, in: pdfBounds)
            }
            UIGraphicsEndPDFContext()

            guard pdfData.length > 0 else {
                call.reject("生成的 PDF 文件为空")
                return
            }

            let safeFileName = Self.sanitizePdfFileName(rawFilename)
            let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent(safeFileName)

            do {
                try (pdfData as Data).write(to: fileURL, options: .atomic)
            } catch {
                call.reject("写入临时 PDF 文件失败：\(error.localizedDescription)", nil, error)
                return
            }

            var presenter = self.bridge?.viewController
            while let presented = presenter?.presentedViewController {
                if presented is UIActivityViewController {
                    try? FileManager.default.removeItem(at: fileURL)
                    call.reject("当前正在分享文件，请先关闭分享面板后再试")
                    return
                }
                presenter = presented
            }

            guard let presentingVC = presenter else {
                try? FileManager.default.removeItem(at: fileURL)
                call.reject("未找到可用的顶层视图控制器以弹出分享面板")
                return
            }

            let activityVC = UIActivityViewController(
                activityItems: [fileURL],
                applicationActivities: nil
            )
            activityVC.completionWithItemsHandler = { _, _, _, _ in
                try? FileManager.default.removeItem(at: fileURL)
            }

            if let popover = activityVC.popoverPresentationController, let sourceView = presentingVC.view {
                popover.sourceView = sourceView
                popover.sourceRect = CGRect(
                    x: sourceView.bounds.midX,
                    y: sourceView.bounds.midY,
                    width: 0,
                    height: 0
                )
                popover.permittedArrowDirections = []
            }

            presentingVC.present(activityVC, animated: true) {
                call.resolve([
                    "fileName": safeFileName,
                    "pageCount": pageCount,
                    "sizeBytes": pdfData.length
                ])
            }
        }
    }

    private static func resolvePaperGeometry(
        for paperSize: String,
        contentHeightMm: Double?
    ) -> (paperRect: CGRect, printableRect: CGRect) {
        // 1 mm = 72 / 25.4 pt；由 printableRect 唯一控制原生矢量 PDF 物理页边距
        let ptPerMm: CGFloat = 72.0 / 25.4

        switch paperSize.lowercased() {
        case "b5":
            // B5: 176mm × 250mm，四周页边距统一 10mm
            let paper = CGRect(x: 0, y: 0, width: 176.0 * ptPerMm, height: 250.0 * ptPerMm)
            let margin = 10.0 * ptPerMm
            return (paper, paper.insetBy(dx: margin, dy: margin))
        case "thermal80", "thermal58":
            // 热敏卷纸（80mm / 58mm）：左右 3mm / 上下 4mm，按前端实测内容高度动态生成单页长图
            let widthMm: CGFloat = paperSize.lowercased() == "thermal58" ? 58.0 : 80.0
            let marginXMm: CGFloat = 3.0
            let marginYMm: CGFloat = 4.0
            let minPaperHeightMm: CGFloat = 60.0
            let maxPaperHeightMm: CGFloat = 2000.0

            let rawTotalHeightMm: CGFloat
            if let measured = contentHeightMm, measured.isFinite, measured > 0 {
                // 预留 3mm 底部安全余量，避免 WebKit 子像素取整溢出到多余第二页
                rawTotalHeightMm = CGFloat(measured) + marginYMm * 2.0 + 3.0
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
            return (paper, paper.insetBy(dx: marginXMm * ptPerMm, dy: marginYMm * ptPerMm))
        default:
            // A4: 210mm × 297mm，四周页边距统一 12mm
            let paper = CGRect(x: 0, y: 0, width: 210.0 * ptPerMm, height: 297.0 * ptPerMm)
            let margin = 12.0 * ptPerMm
            return (paper, paper.insetBy(dx: margin, dy: margin))
        }
    }

    private static func sanitizePdfFileName(_ raw: String) -> String {
        let invalidChars = CharacterSet(charactersIn: "/\\:*?\"<>|\r\n\t")
        let parts = raw.components(separatedBy: invalidChars)
        let collapsed = parts
            .joined(separator: "_")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))

        let baseName = collapsed.isEmpty ? "mistake-book" : String(collapsed.prefix(80))
        if baseName.lowercased().hasSuffix(".pdf") {
            return baseName
        }
        return "\(baseName).pdf"
    }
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

@MainActor
private final class NativeTabBarCoordinator: NSObject, UITabBarControllerDelegate {
    private let onSelect: (Int) -> Void
    private var tabBarOverlayView: PassThroughTabOverlayView?
    private var tabBarController: UITabBarController?
    private var isProgrammaticSelection = false
    private var isVisible = false
    private var visibilityTransitionToken = 0

    init(onSelect: @escaping (Int) -> Void) {
        self.onSelect = onSelect
        super.init()
    }

    func show(in parentVC: UIViewController, activeIndex: Int?) {
        ensureMounted(in: parentVC)

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            return
        }

        if let targetIndex = activeIndex {
            applySelectedIndex(targetIndex, on: tabVC)
        }

        if let superview = overlay.superview {
            superview.bringSubviewToFront(overlay)
        }

        visibilityTransitionToken += 1
        let wasHidden = !isVisible || overlay.isHidden || overlay.alpha < 0.05
        isVisible = true

        overlay.isHidden = false
        overlay.isUserInteractionEnabled = true

        if wasHidden {
            overlay.alpha = 0
            UIView.animate(
                withDuration: 0.28,
                delay: 0,
                options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
            ) {
                overlay.alpha = 1
            }
        } else {
            overlay.alpha = 1
        }
    }

    func hide() {
        guard let overlay = tabBarOverlayView else {
            return
        }

        visibilityTransitionToken += 1
        let token = visibilityTransitionToken
        isVisible = false

        // 立刻禁用穿透拦截，避免淡出期间挡住打印页或底部抽屉触控
        overlay.isUserInteractionEnabled = false

        UIView.animate(
            withDuration: 0.2,
            delay: 0,
            options: [.beginFromCurrentState, .curveEaseInOut]
        ) {
            overlay.alpha = 0
        } completion: { [weak self] _ in
            guard let self = self,
                  self.visibilityTransitionToken == token,
                  !self.isVisible else {
                return
            }
            overlay.isHidden = true
        }
    }

    func setActiveTab(index: Int) {
        guard let tabVC = tabBarController else {
            return
        }
        applySelectedIndex(index, on: tabVC)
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
        onSelect(selectedIndex)
    }

    // MARK: - Private Mounting & State Sync

    private func applySelectedIndex(_ requestedIndex: Int, on tabVC: UITabBarController) {
        let clampedIndex = max(0, min(nativeTabDescriptors.count - 1, requestedIndex))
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

        if let existingOverlay = tabBarOverlayView, let existingTabVC = tabBarController {
            if existingTabVC.parent !== parentVC {
                existingTabVC.willMove(toParent: nil)
                existingTabVC.removeFromParent()
                parentVC.addChild(existingTabVC)
                existingTabVC.didMove(toParent: parentVC)
            }
            if existingOverlay.superview !== parentView {
                existingOverlay.removeFromSuperview()
                parentView.addSubview(existingOverlay)
                NSLayoutConstraint.activate([
                    existingOverlay.topAnchor.constraint(equalTo: parentView.topAnchor),
                    existingOverlay.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
                    existingOverlay.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
                    existingOverlay.trailingAnchor.constraint(equalTo: parentView.trailingAnchor)
                ])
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

        let placeholders: [UIViewController] = nativeTabDescriptors.map { item in
            let placeholderVC = TransparentTabPlaceholderViewController()
            placeholderVC.tabBarItem = UITabBarItem(
                title: item.title,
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
        overlay.targetTabBar = tabVC.tabBar
        overlay.isHidden = true
        overlay.alpha = 0
        overlay.isUserInteractionEnabled = false

        parentVC.addChild(tabVC)
        overlay.addSubview(tabVC.view)
        parentView.addSubview(overlay)

        NSLayoutConstraint.activate([
            overlay.topAnchor.constraint(equalTo: parentView.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: parentView.trailingAnchor),

            tabVC.view.topAnchor.constraint(equalTo: overlay.topAnchor),
            tabVC.view.bottomAnchor.constraint(equalTo: overlay.bottomAnchor),
            tabVC.view.leadingAnchor.constraint(equalTo: overlay.leadingAnchor),
            tabVC.view.trailingAnchor.constraint(equalTo: overlay.trailingAnchor)
        ])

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

// MARK: - 透传容器：仅在系统 UITabBar 及其隆起气泡命中区内响应，其余区域 100% 穿透给 WKWebView

private final class PassThroughTabOverlayView: UIView {
    weak var targetTabBar: UITabBar?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, alpha > 0.01, isUserInteractionEnabled else {
            return nil
        }
        guard let tabBar = targetTabBar, !tabBar.isHidden, tabBar.alpha > 0.01 else {
            return nil
        }

        let pointInTabBar = convert(point, to: tabBar)
        // 为 iOS 26/27 按住拖动时隆起放大的液态气泡预留上方与两侧命中区
        let expandedBounds = tabBar.bounds.insetBy(dx: -12, dy: -20)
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
