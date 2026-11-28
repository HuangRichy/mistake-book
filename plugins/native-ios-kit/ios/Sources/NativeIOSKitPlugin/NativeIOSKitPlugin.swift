import Foundation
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
        CAPPluginMethod(name: "exportPdf", returnType: CAPPluginReturnPromise)
    ]

    private let tabBarModel = NativeTabBarModel()
    private var containerView: PassThroughTabContainerView?
    private var hostingController: UIHostingController<NativeLiquidGlassTabBarView>?
    private var accessibilityObservers: [NSObjectProtocol] = []
    private var lastReportedReduceTransparency: Bool?
    private var lastReportedIncreaseContrast: Bool?

    public override func load() {
        super.load()

        let center = NotificationCenter.default
        let reduceTransparencyObserver = center.addObserver(
            forName: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.emitSystemGlassPreferencesIfNeeded()
        }
        let darkerColorsObserver = center.addObserver(
            forName: UIAccessibility.darkerSystemColorsStatusDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.emitSystemGlassPreferencesIfNeeded()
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

    // MARK: - Native iOS 26/27 Liquid Glass Tab Bar

    @objc public func showTabBar(_ call: CAPPluginCall) {
        let requestedIndex = call.getInt("activeIndex")
        let requestedGlassStyle = call.getString("glassStyle")

        Task { @MainActor [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            let targetIndex = requestedIndex ?? self.tabBarModel.activeIndex
            let clampedIndex = max(0, min(3, targetIndex))
            self.tabBarModel.activeIndex = clampedIndex
            if let styleRaw = requestedGlassStyle {
                self.tabBarModel.glassStyle = NativeGlassStyle(rawInput: styleRaw)
            }
            self.ensureTabBarMounted()

            guard let container = self.containerView,
                  let tabView = self.hostingController?.view else {
                call.resolve()
                return
            }

            if let parentView = container.superview {
                parentView.bringSubviewToFront(container)
            }

            let wasHidden = container.isHidden || container.alpha < 0.05
            container.isHidden = false
            container.isUserInteractionEnabled = true

            if wasHidden {
                container.alpha = 0
                tabView.transform = CGAffineTransform(translationX: 0, y: 20).scaledBy(x: 0.96, y: 0.96)
                UIView.animate(
                    withDuration: 0.32,
                    delay: 0,
                    usingSpringWithDamping: 0.82,
                    initialSpringVelocity: 0.4,
                    options: [.beginFromCurrentState, .allowUserInteraction]
                ) {
                    container.alpha = 1
                    tabView.transform = .identity
                }
            } else {
                container.alpha = 1
                tabView.transform = .identity
            }
            call.resolve()
        }
    }

    @objc public func hideTabBar(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self = self,
                  let container = self.containerView,
                  let tabView = self.hostingController?.view else {
                call.resolve()
                return
            }

            container.isUserInteractionEnabled = false
            UIView.animate(
                withDuration: 0.22,
                delay: 0,
                options: [.beginFromCurrentState, .curveEaseInOut]
            ) {
                container.alpha = 0
                tabView.transform = CGAffineTransform(translationX: 0, y: 20).scaledBy(x: 0.96, y: 0.96)
            } completion: { _ in
                if container.alpha <= 0.01 {
                    container.isHidden = true
                }
            }
            call.resolve()
        }
    }

    @objc public func setActiveTab(_ call: CAPPluginCall) {
        let requestedIndex = call.getInt("index") ?? 0
        let clampedIndex = max(0, min(3, requestedIndex))

        Task { @MainActor [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            if self.tabBarModel.activeIndex != clampedIndex {
                withAnimation(.spring(response: 0.34, dampingFraction: 0.78)) {
                    self.tabBarModel.activeIndex = clampedIndex
                }
            }
            call.resolve()
        }
    }

    @objc public func setGlassStyle(_ call: CAPPluginCall) {
        let rawStyle = call.getString("style") ?? call.getString("glassStyle")
        let nextStyle = NativeGlassStyle(rawInput: rawStyle)

        Task { @MainActor [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            if self.tabBarModel.glassStyle != nextStyle {
                withAnimation(.easeInOut(duration: 0.22)) {
                    self.tabBarModel.glassStyle = nextStyle
                }
            }
            call.resolve()
        }
    }

    @MainActor
    private func ensureTabBarMounted() {
        guard let parentVC = self.bridge?.viewController,
              let parentView = parentVC.view else {
            return
        }

        if let existing = containerView {
            if existing.superview !== parentView {
                existing.removeFromSuperview()
                parentView.addSubview(existing)
                NSLayoutConstraint.activate([
                    existing.topAnchor.constraint(equalTo: parentView.topAnchor),
                    existing.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
                    existing.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
                    existing.trailingAnchor.constraint(equalTo: parentView.trailingAnchor)
                ])
            }
            return
        }

        let container = PassThroughTabContainerView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.backgroundColor = .clear
        container.isOpaque = false

        let rootView = NativeLiquidGlassTabBarView(model: tabBarModel) { [weak self] selectedIndex in
            self?.notifyListeners("tabSelected", data: ["index": selectedIndex])
        }
        let host = UIHostingController(rootView: rootView)
        if #available(iOS 16.4, *) {
            host.safeAreaRegions = []
        }
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        host.view.isOpaque = false

        parentVC.addChild(host)
        container.addSubview(host.view)
        container.interactiveTargetView = host.view
        parentView.addSubview(container)

        let preferredWidth = host.view.widthAnchor.constraint(equalToConstant: 424)
        preferredWidth.priority = .defaultHigh

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: parentView.topAnchor),
            container.bottomAnchor.constraint(equalTo: parentView.bottomAnchor),
            container.leadingAnchor.constraint(equalTo: parentView.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: parentView.trailingAnchor),

            host.view.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            host.view.leadingAnchor.constraint(greaterThanOrEqualTo: container.leadingAnchor, constant: 12),
            host.view.trailingAnchor.constraint(lessThanOrEqualTo: container.trailingAnchor, constant: -12),
            preferredWidth,
            host.view.heightAnchor.constraint(equalToConstant: 62),
            host.view.bottomAnchor.constraint(equalTo: container.safeAreaLayoutGuide.bottomAnchor, constant: -10)
        ])

        host.didMove(toParent: parentVC)
        self.containerView = container
        self.hostingController = host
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

// MARK: - 透传容器：仅拦截底部胶囊区域点击，其余区域 100% 穿透给 WKWebView

private final class PassThroughTabContainerView: UIView {
    weak var interactiveTargetView: UIView?

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, alpha > 0.01, isUserInteractionEnabled else {
            return nil
        }
        guard let target = interactiveTargetView, !target.isHidden else {
            return nil
        }
        let converted = convert(point, to: target)
        guard target.bounds.contains(converted) else {
            return nil
        }
        return target.hitTest(converted, with: event)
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

// MARK: - SwiftUI 真·原生 iOS 26/27 液态玻璃底栏

private enum NativeGlassStyle: String {
    case clear
    case regular

    init(rawInput: String?) {
        switch rawInput?.lowercased() {
        case "regular":
            self = .regular
        default:
            self = .clear
        }
    }
}

private final class NativeTabBarModel: ObservableObject {
    @Published var activeIndex: Int = 0
    @Published var glassStyle: NativeGlassStyle = .clear
}

private struct NativeTabItem: Identifiable {
    let id: Int
    let title: String
    let systemImage: String
}

private let nativeTabItems: [NativeTabItem] = [
    NativeTabItem(id: 0, title: "拍题", systemImage: "camera"),
    NativeTabItem(id: 1, title: "错题本", systemImage: "book"),
    NativeTabItem(id: 2, title: "打印", systemImage: "printer"),
    NativeTabItem(id: 3, title: "设置", systemImage: "gearshape")
]

private struct NativeLiquidGlassTabBarView: View {
    @ObservedObject var model: NativeTabBarModel
    let onSelect: (Int) -> Void

    @Namespace private var tabLensNamespace
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            // 系统会自动联动 iOS 26.1+ 透明/着色与辅助功能（降低透明度/增强对比度）
            GlassEffectContainer(spacing: 8) {
                if model.glassStyle == .regular {
                    tabButtonsRow(useNativeLiquidGlass: true)
                        .padding(5)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .glassEffect(.regular.interactive(), in: .capsule)
                } else {
                    tabButtonsRow(useNativeLiquidGlass: true)
                        .padding(5)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .glassEffect(.clear.interactive(), in: .capsule)
                }
            }
        } else {
            fallbackTabBar
        }
        #else
        fallbackTabBar
        #endif
    }

    private var fallbackTabBar: some View {
        tabButtonsRow(useNativeLiquidGlass: false)
            .padding(5)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                if reduceTransparency {
                    Capsule()
                        .fill(
                            colorScheme == .dark
                                ? Color(red: 0.11, green: 0.13, blue: 0.18)
                                : Color.white.opacity(0.98)
                        )
                } else if model.glassStyle == .regular {
                    Capsule().fill(.thinMaterial)
                } else {
                    Capsule().fill(.ultraThinMaterial)
                }
            }
            .overlay(
                Capsule()
                    .strokeBorder(
                        reduceTransparency
                            ? (colorScheme == .dark
                                ? Color.white.opacity(0.26)
                                : Color.black.opacity(0.16))
                            : (colorScheme == .dark
                                ? Color.white.opacity(model.glassStyle == .clear ? 0.24 : 0.18)
                                : Color.white.opacity(model.glassStyle == .clear ? 0.85 : 0.75)),
                        lineWidth: reduceTransparency ? 1.0 : 0.75
                    )
            )
            .shadow(
                color: Color.black.opacity(colorScheme == .dark ? 0.42 : 0.10),
                radius: 18,
                x: 0,
                y: 8
            )
    }

    private func tabButtonsRow(useNativeLiquidGlass: Bool) -> some View {
        HStack(spacing: 2) {
            ForEach(nativeTabItems) { item in
                let isSelected = model.activeIndex == item.id
                Button {
                    let generator = UISelectionFeedbackGenerator()
                    generator.selectionChanged()
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.78)) {
                        model.activeIndex = item.id
                    }
                    onSelect(item.id)
                } label: {
                    VStack(spacing: 2) {
                        Image(systemName: item.systemImage)
                            .font(.system(size: 18, weight: isSelected ? .semibold : .regular))
                        Text(item.title)
                            .font(.system(size: 10, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Capsule())
                    .background {
                        if isSelected {
                            Capsule()
                                .fill(
                                    reduceTransparency
                                        ? Color.accentColor.opacity(colorScheme == .dark ? 0.26 : 0.16)
                                        : (useNativeLiquidGlass
                                            ? (colorScheme == .dark
                                                ? Color.white.opacity(model.glassStyle == .clear ? 0.16 : 0.14)
                                                : Color.accentColor.opacity(model.glassStyle == .clear ? 0.14 : 0.13))
                                            : (colorScheme == .dark
                                                ? Color.white.opacity(0.16)
                                                : Color.white.opacity(0.84)))
                                )
                                .overlay(
                                    Capsule()
                                        .strokeBorder(
                                            Color.white.opacity(colorScheme == .dark ? 0.26 : 0.74),
                                            lineWidth: 0.5
                                        )
                                )
                                .matchedGeometryEffect(id: "activeTabLens", in: tabLensNamespace)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }
}
