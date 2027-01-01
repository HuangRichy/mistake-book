import PhotosUI
import SwiftUI
import UIKit

/// Invisible host that presents a native half-sheet `PHPickerViewController`
/// directly on the topmost view controller, matching `NativeIOSKitPlugin.pickPhotos`.
///
/// Sheet behavior:
/// - `detents = [.medium(), .large()]`
/// - `selectedDetentIdentifier = .medium`
/// - `prefersGrabberVisible = true`
/// - `prefersScrollingExpandsWhenScrolledToEdge = true`
/// - `prefersEdgeAttachedInCompactHeight = true`
struct HalfSheetPhotoPickerHost: UIViewControllerRepresentable {
    @Binding var isPresented: Bool
    var selectionLimit: Int = 20
    var onPickProviders: ([NSItemProvider]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIViewController(context: Context) -> UIViewController {
        let controller = UIViewController()
        controller.view.backgroundColor = .clear
        controller.view.isUserInteractionEnabled = false
        return controller
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {
        context.coordinator.parent = self
        if isPresented {
            context.coordinator.presentIfNeeded(from: uiViewController)
        } else {
            context.coordinator.dismissIfNeeded()
        }
    }

    @MainActor
    final class Coordinator: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
        var parent: HalfSheetPhotoPickerHost
        private weak var activePicker: PHPickerViewController?
        private var isPresenting = false

        init(parent: HalfSheetPhotoPickerHost) {
            self.parent = parent
        }

        func presentIfNeeded(from hostVC: UIViewController) {
            guard activePicker == nil, !isPresenting else { return }
            guard let topVC = Self.topmostPresenter(startingAt: hostVC),
                  topVC.view.window != nil,
                  !topVC.isBeingDismissed,
                  topVC.presentedViewController == nil else {
                // Retry on the next main run loop tick if SwiftUI is still finishing a transition.
                DispatchQueue.main.async { [weak self, weak hostVC] in
                    guard let self, let hostVC, self.parent.isPresented else { return }
                    if let retryTop = Self.topmostPresenter(startingAt: hostVC),
                       retryTop.view.window != nil,
                       retryTop.presentedViewController == nil {
                        self.doPresent(from: retryTop)
                    } else {
                        self.parent.isPresented = false
                    }
                }
                return
            }
            doPresent(from: topVC)
        }

        private func doPresent(from presenter: UIViewController) {
            guard activePicker == nil, !isPresenting else { return }
            isPresenting = true

            var config = PHPickerConfiguration()
            config.filter = .images
            config.selectionLimit = max(1, min(parent.selectionLimit, 20))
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
            picker.delegate = self
            picker.presentationController?.delegate = self
            activePicker = picker

            presenter.present(picker, animated: true) { [weak self, weak picker] in
                guard let self else { return }
                self.isPresenting = false
                if picker?.presentingViewController == nil {
                    self.activePicker = nil
                    self.parent.isPresented = false
                }
            }
        }

        func dismissIfNeeded() {
            guard let picker = activePicker, !picker.isBeingDismissed else { return }
            activePicker = nil
            isPresenting = false
            picker.dismiss(animated: true)
        }

        nonisolated func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            let providers = results.map(\.itemProvider)
            Task { @MainActor [weak self, weak picker] in
                guard let self else { return }
                self.activePicker = nil
                self.isPresenting = false
                self.parent.isPresented = false
                let finish = {
                    if !providers.isEmpty {
                        self.parent.onPickProviders(providers)
                    }
                }
                if let picker, picker.presentingViewController != nil {
                    picker.dismiss(animated: true, completion: finish)
                } else {
                    finish()
                }
            }
        }

        nonisolated func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.activePicker = nil
                self.isPresenting = false
                self.parent.isPresented = false
            }
        }

        private static func topmostPresenter(startingAt hostVC: UIViewController) -> UIViewController? {
            var top: UIViewController = hostVC
            if let root = hostVC.view.window?.rootViewController {
                top = root
            }
            while let presented = top.presentedViewController {
                top = presented
            }
            return top
        }
    }
}
