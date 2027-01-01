import SwiftUI
import UIKit
import VisionKit

/// SwiftUI bridge around `VNDocumentCameraViewController` for multi-page exam sheet scanning.
struct DocumentScannerSheet: UIViewControllerRepresentable {
    var onComplete: ([Data]) -> Void
    var onCancel: () -> Void
    var onFailure: (Error) -> Void

    static var isSupported: Bool {
        VNDocumentCameraViewController.isSupported
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let controller = VNDocumentCameraViewController()
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {
        // No dynamic configuration updates required while camera session is active.
    }

    final class Coordinator: NSObject, VNDocumentCameraViewControllerDelegate {
        private let parent: DocumentScannerSheet

        init(parent: DocumentScannerSheet) {
            self.parent = parent
        }

        func documentCameraViewController(
            _ controller: VNDocumentCameraViewController,
            didFinishWith scan: VNDocumentCameraScan
        ) {
            var pages: [Data] = []
            pages.reserveCapacity(scan.pageCount)
            for idx in 0..<scan.pageCount {
                let image = scan.imageOfPage(at: idx)
                if let jpeg = image.jpegData(compressionQuality: 0.90) {
                    pages.append(jpeg)
                }
            }
            parent.onComplete(pages)
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
            parent.onCancel()
        }

        func documentCameraViewController(
            _ controller: VNDocumentCameraViewController,
            didFailWithError error: Error
        ) {
            parent.onFailure(error)
        }
    }
}
