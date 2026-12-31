import Foundation
import PDFKit
import UIKit
import WebKit

public enum VectorPdfExportError: LocalizedError {
    case templateMissing
    case payloadEncodingFailed
    case webViewRenderFailed(String)
    case timedOut
    case emptyDocument
    case pageCountMismatch(expected: Int, actual: Int)

    public var errorDescription: String? {
        switch self {
        case .templateMissing:
            return "找不到离线排版模板 FormulaIsland/print.html"
        case .payloadEncodingFailed:
            return "排版数据序列化失败"
        case .webViewRenderFailed(let detail):
            return "PDF 排版渲染失败：\(detail)"
        case .timedOut:
            return "PDF 生成超时，请减少题量后重试"
        case .emptyDocument:
            return "没有可导出的页面内容"
        case .pageCountMismatch(let expected, let actual):
            return "分页校验不一致（预览 \(expected) 页，实际导出 \(actual) 页）"
        }
    }
}

private final class WeakPrintMessageProxy: NSObject, WKScriptMessageHandler {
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

private final class PrintNavigationGuard: NSObject, WKNavigationDelegate {
    private let allowedDir: URL
    var onLoadFinished: (() -> Void)?
    var onLoadFailed: ((Error) -> Void)?

    init(allowedDir: URL) {
        self.allowedDir = allowedDir.standardizedFileURL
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
        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }
        if url.isFileURL {
            let path = url.standardizedFileURL.path
            let prefix = allowedDir.path.hasSuffix("/") ? allowedDir.path : allowedDir.path + "/"
            if path == allowedDir.path || path.hasPrefix(prefix) {
                decisionHandler(.allow)
                return
            }
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        onLoadFinished?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        onLoadFailed?(error)
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        onLoadFailed?(error)
    }
}

/// Off-screen `WKWebView` vector PDF generator that renders KaTeX math glyphs as sharp vector paths
/// and guarantees `PDFDocument.pageCount == previewPageCount` (zero orphan footer pages).
@MainActor
public final class VectorPdfExporter: NSObject, WKScriptMessageHandler {
    public struct ExportResult: Sendable {
        public let pdfData: Data
        public let pageCount: Int
        public let previewPageCount: Int
        public let paperSize: PrintPaperSize
        public let pageCountMatches: Bool
    }

    private struct PageRectDTO {
        let x: CGFloat
        let y: CGFloat
        let width: CGFloat
        let height: CGFloat

        var cgRect: CGRect {
            CGRect(x: x, y: y, width: width, height: height)
        }
    }

    private var printReadyContinuation: CheckedContinuation<[PageRectDTO], Error>?
    private var loadContinuation: CheckedContinuation<Void, Error>?
    private var webView: WKWebView?
    private var userContentController: WKUserContentController?
    private var weakProxy: WeakPrintMessageProxy?
    private var navGuard: PrintNavigationGuard?

    public override init() {
        super.init()
    }

    public func export(
        payload: PrintPreparedPayload,
        paperSize: PrintPaperSize
    ) async throws -> ExportResult {
        guard let templateURL = PrintLayoutEngine.printTemplateURL() else {
            throw VectorPdfExportError.templateMissing
        }
        guard let jsonPayload = PrintLayoutEngine.encodePayloadJSON(payload) else {
            throw VectorPdfExportError.payloadEncodingFailed
        }
        if payload.questions.isEmpty {
            throw VectorPdfExportError.emptyDocument
        }

        let dirURL = templateURL.deletingLastPathComponent()
        let (wv, ucc, proxy, guardObj) = makeOffscreenWebView(paperSize: paperSize, allowedDir: dirURL)
        self.webView = wv
        self.userContentController = ucc
        self.weakProxy = proxy
        self.navGuard = guardObj

        defer {
            cleanup()
        }

        // 1. Load offline print.html template
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            self.loadContinuation = cont
            guardObj.onLoadFinished = { [weak self] in
                guard let self, let c = self.loadContinuation else { return }
                self.loadContinuation = nil
                c.resume()
            }
            guardObj.onLoadFailed = { [weak self] error in
                guard let self, let c = self.loadContinuation else { return }
                self.loadContinuation = nil
                c.resume(throwing: error)
            }
            wv.loadFileURL(templateURL, allowingReadAccessTo: dirURL)
        }

        try Task.checkCancellation()

        // 2. Render & paginate inside WKWebView DOM (waits for KaTeX fonts + image decode)
        let pageRects = try await renderAndAwaitPageRects(webView: wv, jsonPayload: jsonPayload)
        guard !pageRects.isEmpty else {
            throw VectorPdfExportError.emptyDocument
        }

        try Task.checkCancellation()

        // 3. Resize offscreen webview frame to encompass total stacked height for clean PDF rect capture
        let totalMaxY = pageRects.map { $0.y + $0.height }.max() ?? paperSize.cssPixelHeight
        let maxW = pageRects.map { $0.width }.max() ?? paperSize.cssPixelWidth
        wv.frame = CGRect(x: 0, y: 0, width: max(maxW, paperSize.cssPixelWidth), height: max(totalMaxY, paperSize.cssPixelHeight))
        wv.layoutIfNeeded()

        // Give WebKit one layout pass after frame expansion
        try await Task.sleep(nanoseconds: 60_000_000)

        // 4. Generate true vector PDF page-by-page using WKWebView.createPDF(configuration:)
        //    and composite each CGPDFPage onto exact physical paper bounds (A4 / 16K).
        var singlePagePDFs: [Data] = []
        singlePagePDFs.reserveCapacity(pageRects.count)

        for rectDTO in pageRects {
            try Task.checkCancellation()
            let config = WKPDFConfiguration()
            config.rect = rectDTO.cgRect
            let pageData = try await createPDFData(webView: wv, configuration: config)
            singlePagePDFs.append(pageData)
        }

        let targetBounds = CGRect(origin: .zero, size: paperSize.pointSize)
        let renderer = UIGraphicsPDFRenderer(bounds: targetBounds)
        let compositeData = renderer.pdfData { context in
            for singleData in singlePagePDFs {
                context.beginPage()
                UIColor.white.setFill()
                context.fill(targetBounds)

                guard let provider = CGDataProvider(data: singleData as CFData),
                      let cgDoc = CGPDFDocument(provider),
                      let cgPage = cgDoc.page(at: 1) else {
                    continue
                }

                let mediaBox = cgPage.getBoxRect(.mediaBox)
                guard mediaBox.width > 0, mediaBox.height > 0 else { continue }

                let scaleX = targetBounds.width / mediaBox.width
                let scaleY = targetBounds.height / mediaBox.height
                let scale = min(scaleX, scaleY)
                let drawW = mediaBox.width * scale
                let drawH = mediaBox.height * scale
                let offsetX = (targetBounds.width - drawW) * 0.5
                let offsetY = (targetBounds.height - drawH) * 0.5

                let cgContext = context.cgContext
                cgContext.saveGState()
                // Flip UIKit top-left coordinates to PDF bottom-left coordinates
                cgContext.translateBy(x: offsetX, y: targetBounds.height - offsetY)
                cgContext.scaleBy(x: scale, y: -scale)
                cgContext.translateBy(x: -mediaBox.origin.x, y: -mediaBox.origin.y)
                cgContext.drawPDFPage(cgPage)
                cgContext.restoreGState()
            }
        }

        // 5. Verify output PDF page count matches preview page count exactly
        let finalPageCount = PDFDocument(data: compositeData)?.pageCount ?? 0
        let matches = finalPageCount == pageRects.count
        if !matches {
            throw VectorPdfExportError.pageCountMismatch(
                expected: pageRects.count,
                actual: finalPageCount
            )
        }

        return ExportResult(
            pdfData: compositeData,
            pageCount: finalPageCount,
            previewPageCount: pageRects.count,
            paperSize: paperSize,
            pageCountMatches: matches
        )
    }

    /// Writes generated PDF data to a sanitized temporary `.pdf` file URL suitable for sharing or AirPrint.
    public static func writeTemporaryPDF(data: Data, suggestedTitle: String) throws -> URL {
        let baseName = sanitizeFilename(suggestedTitle)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let stamp = formatter.string(from: Date())
        let filename = "\(baseName)-\(stamp).pdf"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(filename)
        try data.write(to: url, options: .atomic)
        return url
    }

    // MARK: - Helpers

    private func makeOffscreenWebView(
        paperSize: PrintPaperSize,
        allowedDir: URL
    ) -> (WKWebView, WKUserContentController, WeakPrintMessageProxy, PrintNavigationGuard) {
        let ucc = WKUserContentController()
        let proxy = WeakPrintMessageProxy(target: self)
        ucc.add(proxy, name: "printReady")

        let config = WKWebViewConfiguration()
        config.userContentController = ucc
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false

        let wv = WKWebView(
            frame: CGRect(x: 0, y: 0, width: paperSize.cssPixelWidth, height: paperSize.cssPixelHeight),
            configuration: config
        )
        wv.isOpaque = true
        wv.backgroundColor = .white
        wv.scrollView.isScrollEnabled = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 16.4, *) {
            wv.isInspectable = false
        }

        let navGuard = PrintNavigationGuard(allowedDir: allowedDir)
        wv.navigationDelegate = navGuard
        return (wv, ucc, proxy, navGuard)
    }

    private func renderAndAwaitPageRects(
        webView: WKWebView,
        jsonPayload: String
    ) async throws -> [PageRectDTO] {
        try await withThrowingTaskGroup(of: [PageRectDTO].self) { group in
            group.addTask { @MainActor in
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<[PageRectDTO], Error>) in
                    self.printReadyContinuation = cont
                    let js = "window.__mbRenderPrint(\(jsonPayload));"
                    webView.evaluateJavaScript(js) { [weak self] _, error in
                        if let error, let self, let pending = self.printReadyContinuation {
                            self.printReadyContinuation = nil
                            pending.resume(throwing: VectorPdfExportError.webViewRenderFailed(error.localizedDescription))
                        }
                    }
                }
            }

            group.addTask {
                try await Task.sleep(nanoseconds: 15_000_000_000)
                throw VectorPdfExportError.timedOut
            }

            guard let result = try await group.next() else {
                throw VectorPdfExportError.timedOut
            }
            group.cancelAll()
            return result
        }
    }

    private func createPDFData(
        webView: WKWebView,
        configuration: WKPDFConfiguration
    ) async throws -> Data {
        try await withCheckedThrowingContinuation { cont in
            webView.createPDF(configuration: configuration) { result in
                switch result {
                case .success(let data):
                    cont.resume(returning: data)
                case .failure(let error):
                    cont.resume(throwing: VectorPdfExportError.webViewRenderFailed(error.localizedDescription))
                }
            }
        }
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == "printReady", let cont = printReadyContinuation else { return }
        printReadyContinuation = nil

        guard let body = message.body as? [String: Any],
              let rawRects = body["pageRects"] as? [[String: Any]] else {
            cont.resume(returning: [])
            return
        }

        let dtos: [PageRectDTO] = rawRects.compactMap { dict in
            guard let x = (dict["x"] as? NSNumber)?.doubleValue,
                  let y = (dict["y"] as? NSNumber)?.doubleValue,
                  let w = (dict["width"] as? NSNumber)?.doubleValue,
                  let h = (dict["height"] as? NSNumber)?.doubleValue,
                  w > 1, h > 1 else {
                return nil
            }
            return PageRectDTO(x: CGFloat(x), y: CGFloat(y), width: CGFloat(w), height: CGFloat(h))
        }
        cont.resume(returning: dtos)
    }

    private func cleanup() {
        if let cont = loadContinuation {
            loadContinuation = nil
            cont.resume(throwing: CancellationError())
        }
        if let cont = printReadyContinuation {
            printReadyContinuation = nil
            cont.resume(throwing: CancellationError())
        }
        userContentController?.removeScriptMessageHandler(forName: "printReady")
        weakProxy?.target = nil
        weakProxy = nil
        navGuard?.onLoadFinished = nil
        navGuard?.onLoadFailed = nil
        navGuard = nil
        webView?.navigationDelegate = nil
        webView?.stopLoading()
        webView = nil
        userContentController = nil
    }

    private static func sanitizeFilename(_ raw: String) -> String {
        let disallowed = CharacterSet(charactersIn: "/\\:*?\"<>|\0\n\r\t")
        let parts = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: disallowed)
            .filter { !$0.isEmpty }
        let joined = parts.joined(separator: "-")
        let trimmed = joined.trimmingCharacters(in: CharacterSet(charactersIn: " .-_"))
        return trimmed.isEmpty ? "mistake-book" : String(trimmed.prefix(48))
    }
}
