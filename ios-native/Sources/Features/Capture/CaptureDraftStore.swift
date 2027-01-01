import CoreGraphics
import Foundation
import ImageIO
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Processing state for a single draft page inside the persistent multi-page capture queue.
enum CapturePageStatus: String, Codable, Sendable {
    case queued
    case processing
    case ready
    case recognized
    case error

    @MainActor
    func displayLabel(l10n: AppLocalization) -> String {
        switch self {
        case .queued: return l10n.t("capture.status_queued")
        case .processing: return l10n.t("capture.status_processing")
        case .ready: return l10n.t("capture.status_ready")
        case .recognized: return l10n.t("capture.status_recognized")
        case .error: return l10n.t("capture.status_error")
        }
    }
}

/// Codable bridge for UniFFI `BBox`.
struct CodableBBox: Codable, Sendable, Hashable {
    var ymin: Int32
    var xmin: Int32
    var ymax: Int32
    var xmax: Int32

    init(_ bbox: BBox) {
        self.ymin = bbox.ymin
        self.xmin = bbox.xmin
        self.ymax = bbox.ymax
        self.xmax = bbox.xmax
    }

    init(ymin: Int32, xmin: Int32, ymax: Int32, xmax: Int32) {
        self.ymin = ymin
        self.xmin = xmin
        self.ymax = ymax
        self.xmax = xmax
    }

    var bbox: BBox {
        BBox(ymin: ymin, xmin: xmin, ymax: ymax, xmax: xmax)
    }

    var width: Int32 { max(0, xmax - xmin) }
    var height: Int32 { max(0, ymax - ymin) }
}

/// Codable bridge for UniFFI `DraftFigure`.
struct CodableDraftFigure: Identifiable, Codable, Sendable, Hashable {
    var id: String
    var bbox: CodableBBox
    var cleanMode: String
    var blobKey: String?
    var smiles: String?
    var renderMode: String?

    init(_ fig: DraftFigure) {
        self.id = fig.id
        self.bbox = CodableBBox(fig.bbox)
        self.cleanMode = Self.encodeCleanMode(fig.cleanMode)
        self.blobKey = fig.blobKey
        self.smiles = fig.smiles
        self.renderMode = fig.renderMode.map(Self.encodeFigureRenderMode)
    }

    init(id: String, bbox: BBox, cleanMode: CleanMode = .original, blobKey: String? = nil, smiles: String? = nil, renderMode: FigureRenderMode? = nil) {
        self.id = id
        self.bbox = CodableBBox(bbox)
        self.cleanMode = Self.encodeCleanMode(cleanMode)
        self.blobKey = blobKey
        self.smiles = smiles
        self.renderMode = renderMode.map(Self.encodeFigureRenderMode)
    }

    var draftFigure: DraftFigure {
        DraftFigure(
            id: id,
            bbox: bbox.bbox,
            cleanMode: Self.decodeCleanMode(cleanMode),
            blobKey: blobKey,
            smiles: smiles,
            renderMode: renderMode.flatMap(Self.decodeFigureRenderMode)
        )
    }

    static func encodeCleanMode(_ mode: CleanMode) -> String {
        switch mode {
        case .original: return "original"
        case .removeRedBlue: return "remove_red_blue"
        case .bwEnhance: return "bw_enhance"
        }
    }

    static func decodeCleanMode(_ raw: String) -> CleanMode {
        switch raw {
        case "remove_red_blue": return .removeRedBlue
        case "bw_enhance": return .bwEnhance
        default: return .original
        }
    }

    static func encodeRenderMode(_ mode: RenderMode) -> String {
        switch mode {
        case .hybrid: return "hybrid"
        case .cropOnly: return "crop_only"
        }
    }

    static func decodeRenderMode(_ raw: String) -> RenderMode {
        switch raw {
        case "crop_only": return .cropOnly
        default: return .hybrid
        }
    }

    static func encodeFigureRenderMode(_ mode: FigureRenderMode) -> String {
        switch mode {
        case .image: return "image"
        case .vector: return "vector"
        }
    }

    static func decodeFigureRenderMode(_ raw: String) -> FigureRenderMode? {
        switch raw {
        case "vector": return .vector
        case "image": return .image
        default: return nil
        }
    }
}

/// Codable bridge for UniFFI `DraftQuestion` so multi-page drafts persist across app launches.
struct CodableDraftQuestion: Identifiable, Codable, Sendable, Hashable {
    var tempId: String
    var label: String?
    var questionBBox: CodableBBox
    var renderMode: String
    var cropCleanMode: String?
    var subject: String
    var tags: [String]
    var markdownContent: String
    var figures: [CodableDraftFigure]
    var answerSpaceMm: Double
    var isMarked: Bool
    var markReason: String?
    var selected: Bool

    var id: String { tempId }

    init(_ draft: DraftQuestion) {
        self.tempId = draft.tempId
        self.label = draft.label
        self.questionBBox = CodableBBox(draft.questionBbox)
        self.renderMode = CodableDraftFigure.encodeRenderMode(draft.renderMode)
        self.cropCleanMode = draft.cropCleanMode.map(CodableDraftFigure.encodeCleanMode)
        self.subject = draft.subject
        self.tags = draft.tags
        self.markdownContent = draft.markdownContent
        self.figures = draft.figures.map(CodableDraftFigure.init)
        self.answerSpaceMm = draft.answerSpaceMm
        self.isMarked = draft.isMarked
        self.markReason = draft.markReason
        self.selected = draft.selected
    }

    init(
        tempId: String = "dq-\(UUID().uuidString.prefix(8))",
        label: String? = nil,
        questionBBox: BBox,
        renderMode: RenderMode = .hybrid,
        cropCleanMode: CleanMode? = .removeRedBlue,
        subject: String = "数学",
        tags: [String] = [],
        markdownContent: String = "",
        figures: [CodableDraftFigure] = [],
        answerSpaceMm: Double = 30,
        isMarked: Bool = false,
        markReason: String? = nil,
        selected: Bool = true
    ) {
        self.tempId = tempId
        self.label = label
        self.questionBBox = CodableBBox(questionBBox)
        self.renderMode = CodableDraftFigure.encodeRenderMode(renderMode)
        self.cropCleanMode = cropCleanMode.map(CodableDraftFigure.encodeCleanMode)
        self.subject = subject
        self.tags = tags
        self.markdownContent = markdownContent
        self.figures = figures
        self.answerSpaceMm = answerSpaceMm
        self.isMarked = isMarked
        self.markReason = markReason
        self.selected = selected
    }

    var draftQuestion: DraftQuestion {
        DraftQuestion(
            tempId: tempId,
            label: label,
            questionBbox: questionBBox.bbox,
            renderMode: CodableDraftFigure.decodeRenderMode(renderMode),
            cropCleanMode: cropCleanMode.map(CodableDraftFigure.decodeCleanMode),
            subject: subject,
            tags: tags,
            markdownContent: markdownContent,
            figures: figures.map(\.draftFigure),
            answerSpaceMm: answerSpaceMm,
            isMarked: isMarked,
            markReason: markReason,
            selected: selected
        )
    }
}

/// Persisted record for a single captured exam sheet page.
struct CaptureDraftPage: Identifiable, Codable, Sendable, Hashable {
    var id: String
    var displayName: String
    var imageFilename: String
    var cleanedImageFilename: String?
    var createdAt: Date
    var status: CapturePageStatus
    var questions: [CodableDraftQuestion]
    var figureBBoxes: [CodableBBox]
    var ocrFullText: String?
    var layoutSource: String?
    var errorMessage: String?
    var durationMs: Int?

    var selectedQuestionCount: Int {
        questions.filter(\.selected).count
    }

    var markedQuestionCount: Int {
        questions.filter(\.isMarked).count
    }
}

/// Disk-backed multi-page capture draft store in `Application Support/CaptureDrafts/`.
/// Supports crash-safe resume, page reorder, deletion, mask-erased overrides, and bounded-concurrency photo imports.
@MainActor
@Observable
final class CaptureDraftStore {
    static let shared = CaptureDraftStore()

    private static let maxImportConcurrency = 2
    private static let maxLongEdgePx: CGFloat = 2400

    var pages: [CaptureDraftPage] = []
    var isImporting: Bool = false
    var importProgressText: String?

    private let rootDirectory: URL
    private let manifestURL: URL
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    private init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.rootDirectory = appSupport.appendingPathComponent("CaptureDrafts", isDirectory: true)
        self.manifestURL = rootDirectory.appendingPathComponent("drafts.json", isDirectory: false)

        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .iso8601
        enc.outputFormatting = [.prettyPrinted]
        self.encoder = enc

        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        self.decoder = dec

        ensureDirectoryExists()
        load()
    }

    func load() {
        ensureDirectoryExists()
        guard FileManager.default.fileExists(atPath: manifestURL.path),
              let data = try? Data(contentsOf: manifestURL),
              let decoded = try? decoder.decode([CaptureDraftPage].self, from: data) else {
            pages = []
            return
        }
        // Only retain entries whose original image still exists on disk.
        pages = decoded.filter { page in
            FileManager.default.fileExists(atPath: imageURL(for: page.imageFilename).path)
        }
    }

    func syncRouterBadge(_ router: AppRouter) {
        router.captureDraftCount = pages.count
    }

    func imageURL(for filename: String) -> URL {
        rootDirectory.appendingPathComponent(filename, isDirectory: false)
    }

    func activeImageURL(for page: CaptureDraftPage) -> URL {
        if let cleaned = page.cleanedImageFilename {
            let url = imageURL(for: cleaned)
            if FileManager.default.fileExists(atPath: url.path) {
                return url
            }
        }
        return imageURL(for: page.imageFilename)
    }

    func originalImageURL(for page: CaptureDraftPage) -> URL {
        imageURL(for: page.imageFilename)
    }

    func loadImage(for page: CaptureDraftPage) -> UIImage? {
        UIImage(contentsOfFile: activeImageURL(for: page).path)
    }

    func loadOriginalImage(for page: CaptureDraftPage) -> UIImage? {
        UIImage(contentsOfFile: originalImageURL(for: page).path)
    }

    func loadThumbnail(for page: CaptureDraftPage, maxPixelSize: CGFloat = 240) -> UIImage? {
        Self.downsampleImage(at: activeImageURL(for: page), maxLongEdge: maxPixelSize)
    }

    func appendImageData(_ rawData: Data, displayName: String? = nil) throws -> CaptureDraftPage {
        ensureDirectoryExists()
        let downsampled = Self.downsampleToJPEGData(rawData, maxLongEdge: Self.maxLongEdgePx) ?? rawData
        let id = "page-\(UUID().uuidString)"
        let filename = "\(id).jpg"
        let fileURL = imageURL(for: filename)
        try downsampled.write(to: fileURL, options: [.atomic])

        let label = displayName ?? AppLocalization.shared.format("capture.page_n", pages.count + 1)
        let page = CaptureDraftPage(
            id: id,
            displayName: label,
            imageFilename: filename,
            cleanedImageFilename: nil,
            createdAt: Date(),
            status: .queued,
            questions: [],
            figureBBoxes: [],
            ocrFullText: nil,
            layoutSource: nil,
            errorMessage: nil,
            durationMs: nil
        )
        pages.append(page)
        persist()
        return page
    }

    func appendImage(_ image: UIImage, displayName: String? = nil) throws -> CaptureDraftPage {
        guard let data = image.jpegData(compressionQuality: 0.90) else {
            throw NSError(
                domain: "CaptureDraftStore",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: AppLocalization.shared.t("capture.err_encode_image")]
            )
        }
        return try appendImageData(data, displayName: displayName)
    }

    /// Imports multiple `NSItemProvider` selections from `PHPickerViewController` in original order
    /// with bounded concurrency (`<= 2` in-flight exports) to prevent peak RAM spikes on 48MP HEIC/RAW photos.
    func importPhotoProviders(_ providers: [NSItemProvider], progressFormat: ((Int, Int) -> String)? = nil) async -> Int {
        guard !providers.isEmpty else { return 0 }
        let formatProgress: (Int, Int) -> String = progressFormat ?? { done, total in
            "\(done)/\(total)"
        }
        isImporting = true
        importProgressText = formatProgress(0, providers.count)
        defer {
            isImporting = false
            importProgressText = nil
        }

        final class UncheckedBox: @unchecked Sendable {
            let provider: NSItemProvider
            init(_ provider: NSItemProvider) { self.provider = provider }
        }

        let indexedProviders = providers.enumerated().map { ($0.offset, UncheckedBox($0.element)) }
        var nextIndex = 0
        var importedPayloads: [(Int, Data)] = []
        var completed = 0

        await withTaskGroup(of: (Int, Data?).self) { group in
            func enqueueNext() {
                guard nextIndex < indexedProviders.count else { return }
                let (idx, box) = indexedProviders[nextIndex]
                nextIndex += 1
                group.addTask {
                    let data = await Self.loadDownsampledJPEG(from: box.provider, maxLongEdge: Self.maxLongEdgePx)
                    return (idx, data)
                }
            }

            let initialCount = min(Self.maxImportConcurrency, indexedProviders.count)
            for _ in 0..<initialCount {
                enqueueNext()
            }

            for await (idx, data) in group {
                completed += 1
                importProgressText = formatProgress(completed, providers.count)
                if let data {
                    importedPayloads.append((idx, data))
                }
                enqueueNext()
            }
        }

        importedPayloads.sort { $0.0 < $1.0 }
        var addedCount = 0
        for (_, data) in importedPayloads {
            if (try? appendImageData(data)) != nil {
                addedCount += 1
            }
        }
        return addedCount
    }

    private nonisolated static func loadDownsampledJPEG(from provider: NSItemProvider, maxLongEdge: CGFloat) async -> Data? {
        final class OnceResume: @unchecked Sendable {
            private let lock = NSLock()
            private var resumed = false
            func tryResume(_ block: () -> Void) {
                lock.lock()
                let shouldRun = !resumed
                resumed = true
                lock.unlock()
                if shouldRun { block() }
            }
        }

        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            let fromFile: Data? = await withCheckedContinuation { continuation in
                let once = OnceResume()
                provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                    let result: Data? = autoreleasepool {
                        guard let url else { return nil }
                        if let downsampled = Self.downsampleImageData(at: url, maxLongEdge: maxLongEdge) {
                            return downsampled
                        }
                        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
                           let size = attrs[.size] as? NSNumber,
                           size.int64Value <= 25 * 1024 * 1024,
                           let raw = try? Data(contentsOf: url) {
                            return raw
                        }
                        return nil
                    }
                    once.tryResume { continuation.resume(returning: result) }
                }
            }
            if let fromFile {
                return fromFile
            }
        }

        guard provider.canLoadObject(ofClass: UIImage.self) else {
            return nil
        }
        return await withCheckedContinuation { continuation in
            let once = OnceResume()
            provider.loadObject(ofClass: UIImage.self) { object, _ in
                let result: Data? = autoreleasepool {
                    guard let image = object as? UIImage else { return nil }
                    if let raw = image.jpegData(compressionQuality: 0.90),
                       let downsampled = Self.downsampleToJPEGData(raw, maxLongEdge: maxLongEdge) {
                        return downsampled
                    }
                    return image.jpegData(compressionQuality: 0.85)
                }
                once.tryResume { continuation.resume(returning: result) }
            }
        }
    }

    nonisolated static func downsampleImageData(at url: URL, maxLongEdge: CGFloat) -> Data? {
        guard let image = downsampleImage(at: url, maxLongEdge: maxLongEdge) else {
            return nil
        }
        return image.jpegData(compressionQuality: 0.90)
    }

    /// Imports multiple `PhotosPickerItem` selections with bounded concurrency (`<= 2` in-flight decodes)
    /// to keep peak memory safe on 48MP HEIC/ProRAW images.
    func importPhotos(items: [PhotosPickerItem]) async -> Int {
        guard !items.isEmpty else { return 0 }
        isImporting = true
        importProgressText = AppLocalization.shared.format("capture.importing_progress", 0, items.count)
        defer {
            isImporting = false
            importProgressText = nil
        }

        let indexedItems = Array(items.enumerated())
        var nextIndex = 0
        var importedPayloads: [(Int, Data)] = []
        var completed = 0

        await withTaskGroup(of: (Int, Data?).self) { group in
            func enqueueNext() {
                guard nextIndex < indexedItems.count else { return }
                let (idx, item) = indexedItems[nextIndex]
                nextIndex += 1
                group.addTask {
                    guard let rawData = try? await item.loadTransferable(type: Data.self) else {
                        return (idx, nil)
                    }
                    let resized = Self.downsampleToJPEGData(rawData, maxLongEdge: Self.maxLongEdgePx)
                    return (idx, resized ?? rawData)
                }
            }

            let initialCount = min(Self.maxImportConcurrency, indexedItems.count)
            for _ in 0..<initialCount {
                enqueueNext()
            }

            for await (idx, data) in group {
                completed += 1
                importProgressText = AppLocalization.shared.format("capture.importing_progress", completed, items.count)
                if let data {
                    importedPayloads.append((idx, data))
                }
                enqueueNext()
            }
        }

        importedPayloads.sort { $0.0 < $1.0 }
        var addedCount = 0
        for (_, data) in importedPayloads {
            if (try? appendImageData(data)) != nil {
                addedCount += 1
            }
        }
        return addedCount
    }

    func updatePage(_ updated: CaptureDraftPage) {
        guard let index = pages.firstIndex(where: { $0.id == updated.id }) else { return }
        pages[index] = updated
        persist()
    }

    func updateCleanedImage(pageId: String, pngData: Data) throws {
        guard let index = pages.firstIndex(where: { $0.id == pageId }) else { return }
        ensureDirectoryExists()
        let filename = "\(pageId)-cleaned.png"
        let url = imageURL(for: filename)
        try pngData.write(to: url, options: [.atomic])
        pages[index].cleanedImageFilename = filename
        persist()
    }

    func resetCleanedImage(pageId: String) {
        guard let index = pages.firstIndex(where: { $0.id == pageId }),
              let cleaned = pages[index].cleanedImageFilename else { return }
        try? FileManager.default.removeItem(at: imageURL(for: cleaned))
        pages[index].cleanedImageFilename = nil
        persist()
    }

    func movePages(from source: IndexSet, to destination: Int) {
        pages.move(fromOffsets: source, toOffset: destination)
        persist()
    }

    func removePage(id: String) {
        guard let index = pages.firstIndex(where: { $0.id == id }) else { return }
        let removed = pages.remove(at: index)
        try? FileManager.default.removeItem(at: imageURL(for: removed.imageFilename))
        if let cleaned = removed.cleanedImageFilename {
            try? FileManager.default.removeItem(at: imageURL(for: cleaned))
        }
        persist()
    }

    func removePages(ids: Set<String>) {
        guard !ids.isEmpty else { return }
        let toRemove = pages.filter { ids.contains($0.id) }
        for page in toRemove {
            try? FileManager.default.removeItem(at: imageURL(for: page.imageFilename))
            if let cleaned = page.cleanedImageFilename {
                try? FileManager.default.removeItem(at: imageURL(for: cleaned))
            }
        }
        pages.removeAll { ids.contains($0.id) }
        persist()
    }

    func clearAll() {
        for page in pages {
            try? FileManager.default.removeItem(at: imageURL(for: page.imageFilename))
            if let cleaned = page.cleanedImageFilename {
                try? FileManager.default.removeItem(at: imageURL(for: cleaned))
            }
        }
        pages.removeAll()
        persist()
    }

    private func ensureDirectoryExists() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: rootDirectory.path) {
            try? fm.createDirectory(at: rootDirectory, withIntermediateDirectories: true)
        }
    }

    private func persist() {
        ensureDirectoryExists()
        guard let data = try? encoder.encode(pages) else { return }
        try? data.write(to: manifestURL, options: [.atomic])
    }

    // MARK: - Memory-Safe ImageIO Downsampling

    nonisolated static func downsampleToJPEGData(_ rawData: Data, maxLongEdge: CGFloat) -> Data? {
        let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(rawData as CFData, options as CFDictionary) else {
            return nil
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(64, Int(maxLongEdge.rounded())),
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
            return nil
        }
        let uiImage = UIImage(cgImage: cgImage)
        return uiImage.jpegData(compressionQuality: 0.88)
    }

    nonisolated static func downsampleImage(at url: URL, maxLongEdge: CGFloat) -> UIImage? {
        let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, options as CFDictionary) else {
            return nil
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(64, Int(maxLongEdge.rounded())),
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: cgImage)
    }
}
