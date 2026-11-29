import Foundation
import Combine
import UIKit
import SwiftUI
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
        CAPPluginMethod(name: "exportPdf", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showFloatingActionBar", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hideFloatingActionBar", returnType: CAPPluginReturnPromise)
    ]

    private var tabBarCoordinator: NativeTabBarCoordinator?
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
        let coordinator = tabBarCoordinator
        Task { @MainActor in
            coordinator?.teardown()
        }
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

    @objc public func showFloatingActionBar(_ call: CAPPluginCall) {
        let title = call.getString("title") ?? ""
        let subtitle = call.getString("subtitle") ?? ""
        let buttonTitle = call.getString("buttonTitle") ?? "存入错题本"
        let disabled = call.getBool("disabled") ?? false
        let loading = call.getBool("loading") ?? false

        Task { @MainActor [weak self] in
            guard let self = self,
                  let parentVC = self.bridge?.viewController else {
                call.resolve()
                return
            }

            let coordinator = self.ensureTabBarCoordinator()
            coordinator.showFloatingActionBar(
                in: parentVC,
                title: title,
                subtitle: subtitle,
                buttonTitle: buttonTitle,
                disabled: disabled,
                loading: loading
            )
            call.resolve()
        }
    }

    @objc public func hideFloatingActionBar(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            self?.tabBarCoordinator?.hideFloatingActionBar()
            call.resolve()
        }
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
            }
        )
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

// MARK: - 原生 iOS 26/27 液态玻璃悬浮操作栏（SwiftUI .glassEffect(.regular.interactive(), in: .capsule)）

@MainActor
private final class FloatingActionBarModel: ObservableObject {
    @Published var title: String = ""
    @Published var subtitle: String = ""
    @Published var buttonTitle: String = "存入错题本"
    @Published var disabled: Bool = false
    @Published var loading: Bool = false
    var onPress: (() -> Void)?
}

private struct NativeLiquidGlassCapsuleModifier: ViewModifier {
    func body(content: Content) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            content
                .glassEffect(.regular.interactive(), in: .capsule)
        } else {
            fallbackBody(content)
        }
        #else
        fallbackBody(content)
        #endif
    }

    @ViewBuilder
    private func fallbackBody(_ content: Content) -> some View {
        content
            .background(.regularMaterial, in: Capsule())
            .overlay(
                Capsule()
                    .strokeBorder(Color.white.opacity(0.38), lineWidth: 0.75)
            )
            .shadow(color: Color.black.opacity(0.14), radius: 14, x: 0, y: 6)
    }
}

private struct FloatingActionBarView: View {
    @ObservedObject var model: FloatingActionBarModel

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(model.title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if !model.subtitle.isEmpty {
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
        .modifier(NativeLiquidGlassCapsuleModifier())
    }
}

@MainActor
private final class NativeTabBarCoordinator: NSObject, UITabBarControllerDelegate {
    private let onSelect: (Int) -> Void
    private let onFloatingActionPress: () -> Void
    private var tabBarOverlayView: PassThroughTabOverlayView?
    private var tabBarController: UITabBarController?
    private var floatingBarHostController: UIHostingController<FloatingActionBarView>?
    private let floatingBarModel = FloatingActionBarModel()
    private var isProgrammaticSelection = false
    private var isTabBarVisible = false
    private var visibilityTransitionToken = 0
    private var isFloatingBarVisible = false
    private var floatingBarTransitionToken = 0

    private var overlayConstraints: [NSLayoutConstraint] = []
    private var floatingBarConstraints: [NSLayoutConstraint] = []
    private var floatingBarBottomConstraint: NSLayoutConstraint?
    private var keyboardObservers: [NSObjectProtocol] = []
    private var currentKeyboardEndFrame: CGRect = .zero

    init(
        onSelect: @escaping (Int) -> Void,
        onFloatingActionPress: @escaping () -> Void
    ) {
        self.onSelect = onSelect
        self.onFloatingActionPress = onFloatingActionPress
        super.init()
        self.floatingBarModel.onPress = { [weak self] in
            self?.onFloatingActionPress()
        }
        setupKeyboardObservers()
    }

    func teardown() {
        let center = NotificationCenter.default
        for observer in keyboardObservers {
            center.removeObserver(observer)
        }
        keyboardObservers.removeAll()

        NSLayoutConstraint.deactivate(floatingBarConstraints)
        floatingBarConstraints.removeAll()
        floatingBarBottomConstraint = nil

        NSLayoutConstraint.deactivate(overlayConstraints)
        overlayConstraints.removeAll()

        if let hostVC = floatingBarHostController {
            hostVC.willMove(toParent: nil)
            hostVC.view.removeFromSuperview()
            hostVC.removeFromParent()
            floatingBarHostController = nil
        }

        if let tabVC = tabBarController {
            tabVC.delegate = nil
            tabVC.willMove(toParent: nil)
            tabVC.view.removeFromSuperview()
            tabVC.removeFromParent()
            tabBarController = nil
        }

        tabBarOverlayView?.targetTabBar = nil
        tabBarOverlayView?.targetFloatingBarView = nil
        tabBarOverlayView?.removeFromSuperview()
        tabBarOverlayView = nil

        isTabBarVisible = false
        isFloatingBarVisible = false
        currentKeyboardEndFrame = .zero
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
        let wasHidden = !isTabBarVisible || tabVC.view.isHidden || tabVC.view.alpha < 0.05
        isTabBarVisible = true

        syncOverlayVisibility()
        tabVC.view.isHidden = false
        tabVC.view.isUserInteractionEnabled = true

        // 若悬浮保存栏已挂载，同步将其底部锚点切回 tabBar.topAnchor
        if let barView = floatingBarHostController?.view {
            activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)
        }

        if wasHidden {
            tabVC.view.alpha = 0
            UIView.animate(
                withDuration: 0.28,
                delay: 0,
                options: [.beginFromCurrentState, .curveEaseOut, .allowUserInteraction]
            ) {
                tabVC.view.alpha = 1
            }
        } else {
            tabVC.view.alpha = 1
        }
    }

    func hide() {
        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController else {
            isTabBarVisible = false
            return
        }

        visibilityTransitionToken += 1
        let token = visibilityTransitionToken
        isTabBarVisible = false

        // 仅隐藏底栏自身，绝不误伤独立可见的悬浮保存栏；若悬浮栏已挂载则立即按当前 isTabBarVisible 同步其底部锚点
        tabVC.view.isUserInteractionEnabled = false
        if !isFloatingBarVisible {
            overlay.isUserInteractionEnabled = false
        }
        if let barView = floatingBarHostController?.view {
            activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)
        }

        UIView.animate(
            withDuration: 0.2,
            delay: 0,
            options: [.beginFromCurrentState, .curveEaseInOut]
        ) {
            tabVC.view.alpha = 0
        } completion: { [weak self] _ in
            guard let self = self,
                  self.visibilityTransitionToken == token,
                  !self.isTabBarVisible else {
                return
            }
            tabVC.view.isHidden = true
            self.syncOverlayVisibility()
        }
    }

    func setActiveTab(index: Int) {
        guard let tabVC = tabBarController else {
            return
        }
        applySelectedIndex(index, on: tabVC)
    }

    func showFloatingActionBar(
        in parentVC: UIViewController,
        title: String,
        subtitle: String,
        buttonTitle: String,
        disabled: Bool,
        loading: Bool
    ) {
        ensureMounted(in: parentVC)
        ensureFloatingBarMounted(in: parentVC)

        floatingBarModel.title = title
        floatingBarModel.subtitle = subtitle
        floatingBarModel.buttonTitle = buttonTitle
        floatingBarModel.disabled = disabled
        floatingBarModel.loading = loading

        guard let overlay = tabBarOverlayView,
              let tabVC = tabBarController,
              let barView = floatingBarHostController?.view else {
            return
        }

        // 每次展示前均按当前 isTabBarVisible 同步底部锚点，避免底栏显隐切换后锚点残留错位
        activateFloatingBarConstraints(barView: barView, overlay: overlay, tabBar: tabVC.tabBar)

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

    func hideFloatingActionBar() {
        guard let barView = floatingBarHostController?.view else {
            isFloatingBarVisible = false
            syncOverlayVisibility()
            return
        }

        floatingBarTransitionToken += 1
        let token = floatingBarTransitionToken
        isFloatingBarVisible = false
        barView.isUserInteractionEnabled = false

        if !isTabBarVisible {
            tabBarOverlayView?.isUserInteractionEnabled = false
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

    // 父容器可见性与底栏/悬浮保存栏完全解耦：任一可见即保持父层显示与透传交互
    private func syncOverlayVisibility() {
        guard let overlay = tabBarOverlayView else { return }
        let anyVisible = isTabBarVisible || isFloatingBarVisible
        if anyVisible {
            overlay.isHidden = false
            overlay.alpha = 1
            overlay.isUserInteractionEnabled = true
        } else {
            overlay.isUserInteractionEnabled = false
            let tabHidden = tabBarController?.view.isHidden ?? true
            let floatingHidden = floatingBarHostController?.view.isHidden ?? true
            if tabHidden && floatingHidden {
                overlay.isHidden = true
            }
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
        guard let overlay = tabBarOverlayView,
              let bottomConstraint = floatingBarBottomConstraint else {
            return
        }

        let baseConstant: CGFloat = -10
        var targetConstant = baseConstant

        if currentKeyboardEndFrame.height > 1, overlay.bounds.height > 0 {
            let converted = overlay.convert(currentKeyboardEndFrame, from: nil)
            if converted.minY < overlay.bounds.maxY {
                let anchorY: CGFloat
                if isTabBarVisible, let tabBar = tabBarController?.tabBar {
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

        let hostVC = UIHostingController(rootView: FloatingActionBarView(model: floatingBarModel))
        if #available(iOS 16.0, *) {
            hostVC.sizingOptions = [.intrinsicContentSize]
        }
        hostVC.view.translatesAutoresizingMaskIntoConstraints = false
        hostVC.view.backgroundColor = .clear
        hostVC.view.isOpaque = false
        hostVC.view.isHidden = true
        hostVC.view.alpha = 0
        hostVC.view.isUserInteractionEnabled = false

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
        let preferredWidth = barView.widthAnchor.constraint(equalTo: safeGuide.widthAnchor, constant: -24)
        preferredWidth.priority = .defaultHigh

        let bottomConstraint = isTabBarVisible
            ? barView.bottomAnchor.constraint(equalTo: tabBar.topAnchor, constant: -10)
            : barView.bottomAnchor.constraint(equalTo: safeGuide.bottomAnchor, constant: -10)

        let constraints: [NSLayoutConstraint] = [
            bottomConstraint,
            barView.heightAnchor.constraint(greaterThanOrEqualToConstant: 54),
            barView.centerXAnchor.constraint(equalTo: safeGuide.centerXAnchor),
            barView.leadingAnchor.constraint(greaterThanOrEqualTo: safeGuide.leadingAnchor, constant: 12),
            barView.trailingAnchor.constraint(lessThanOrEqualTo: safeGuide.trailingAnchor, constant: -12),
            barView.widthAnchor.constraint(lessThanOrEqualToConstant: 448),
            preferredWidth
        ]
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

// MARK: - 透传容器：仅在原生悬浮操作栏胶囊与系统 UITabBar 命中区内响应，其余区域 100% 穿透给 WKWebView

private final class PassThroughTabOverlayView: UIView {
    weak var targetTabBar: UITabBar?
    weak var targetTabBarContainerView: UIView?
    weak var targetFloatingBarView: UIView?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, alpha > 0.01, isUserInteractionEnabled else {
            return nil
        }

        // 1. 悬浮操作栏可见时，仅胶囊命中区域内拦截事件，透明圆角外侧穿透给底层 WebView
        if let floatingBar = targetFloatingBarView,
           !floatingBar.isHidden,
           floatingBar.alpha > 0.01,
           floatingBar.isUserInteractionEnabled,
           floatingBar.bounds.width > 0,
           floatingBar.bounds.height > 0 {
            let pointInFloating = convert(point, to: floatingBar)
            let radius = min(floatingBar.bounds.width, floatingBar.bounds.height) / 2.0
            let capsulePath = UIBezierPath(roundedRect: floatingBar.bounds, cornerRadius: radius)
            if capsulePath.contains(pointInFloating),
               let hitView = floatingBar.hitTest(pointInFloating, with: event) {
                return hitView
            }
        }

        // 2. 底栏可见时交给系统 UITabBar（向上命中扩展严格收窄至 6pt，避免覆盖上方悬浮保存栏）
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
