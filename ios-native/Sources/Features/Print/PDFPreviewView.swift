import CryptoKit
import PDFKit
import SwiftUI
import UIKit

/// Native `PDFKit` preview wrapper with vertical continuous scrolling, `autoScales`,
/// and page change callbacks.
public struct PDFPreviewView: UIViewRepresentable {
    public let pdfData: Data?
    public let backgroundColor: UIColor
    public var onPageChange: ((Int, Int) -> Void)?

    public init(
        pdfData: Data?,
        backgroundColor: UIColor = UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor.black
                : UIColor(red: 0.90, green: 0.92, blue: 0.95, alpha: 1.0)
        },
        onPageChange: ((Int, Int) -> Void)? = nil
    ) {
        self.pdfData = pdfData
        self.backgroundColor = backgroundColor
        self.onPageChange = onPageChange
    }

    public final class Coordinator: NSObject {
        var lastDigest: Data?
        weak var pdfView: PDFView?
        var onPageChange: ((Int, Int) -> Void)?
        private var observer: NSObjectProtocol?

        func observe(pdfView: PDFView) {
            self.pdfView = pdfView
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
            observer = NotificationCenter.default.addObserver(
                forName: .PDFViewPageChanged,
                object: pdfView,
                queue: .main
            ) { [weak self] _ in
                self?.emitPageStatus()
            }
        }

        func emitPageStatus() {
            guard let pdfView, let doc = pdfView.document, doc.pageCount > 0 else {
                onPageChange?(0, 0)
                return
            }
            let currentIdx: Int
            if let currentPage = pdfView.currentPage {
                let idx = doc.index(for: currentPage)
                currentIdx = idx >= 0 ? idx + 1 : 1
            } else {
                currentIdx = 1
            }
            onPageChange?(currentIdx, doc.pageCount)
        }

        deinit {
            if let observer {
                NotificationCenter.default.removeObserver(observer)
            }
        }
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    public func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.pageBreakMargins = UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        view.backgroundColor = backgroundColor
        view.displaysAsBook = false

        context.coordinator.onPageChange = onPageChange
        context.coordinator.observe(pdfView: view)
        updateDocumentIfNeeded(on: view, coordinator: context.coordinator)
        return view
    }

    public func updateUIView(_ uiView: PDFView, context: Context) {
        uiView.backgroundColor = backgroundColor
        context.coordinator.onPageChange = onPageChange
        updateDocumentIfNeeded(on: uiView, coordinator: context.coordinator)
    }

    private func updateDocumentIfNeeded(on pdfView: PDFView, coordinator: Coordinator) {
        guard let pdfData, !pdfData.isEmpty else {
            if pdfView.document != nil {
                pdfView.document = nil
                coordinator.lastDigest = nil
                coordinator.emitPageStatus()
            }
            return
        }

        let digest = Data(SHA256.hash(data: pdfData))
        guard coordinator.lastDigest != digest else { return }
        coordinator.lastDigest = digest

        if let doc = PDFDocument(data: pdfData) {
            pdfView.document = doc
            pdfView.minScaleFactor = pdfView.scaleFactorForSizeToFit * 0.65
            pdfView.maxScaleFactor = 4.0
            pdfView.autoScales = true
            coordinator.emitPageStatus()
        }
    }
}
