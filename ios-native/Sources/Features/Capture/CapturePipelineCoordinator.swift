import CoreGraphics
import Foundation
import Observation
import UIKit

/// Reviewable question draft produced from a single page or merged across adjacent pages.
struct ReviewableQuestionItem: Identifiable, Sendable {
    let id: String
    var sourcePageIds: [String]
    var draft: CodableDraftQuestion
    var sourceImageData: Data?
    var croppedPreviewData: Data?
    var isCrossPageMerged: Bool
    var mergeCandidateNextId: String?
    var saveSucceeded: Bool = false
}

/// Non-secret VLM provider preferences read alongside Keychain secrets on demand.
struct CaptureVlmPreferences {
    static let protocolKey = "ai.protocol"
    static let modelKey = "ai.model"
    static let baseUrlKey = "ai.baseUrl"

    static func currentProtocol() -> VlmProtocol {
        let raw = UserDefaults.standard.string(forKey: protocolKey)?.lowercased() ?? "gemini"
        return raw == "openai" ? .openAi : .gemini
    }

    static func buildEphemeralConfig() -> VlmRequestConfig? {
        let proto = currentProtocol()
        let keyType: KeychainVault.SecretKey = (proto == .openAi) ? .openaiApiKey : .geminiApiKey
        guard let rawKey = KeychainVault.shared.get(keyType)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !rawKey.isEmpty else {
            return nil
        }

        let storedModel = UserDefaults.standard.string(forKey: modelKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let model: String
        if let storedModel, !storedModel.isEmpty {
            model = storedModel
        } else {
            model = (proto == .openAi) ? "gpt-4o-mini" : defaultGeminiModel()
        }

        let storedBaseUrl = UserDefaults.standard.string(forKey: baseUrlKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let baseUrl: String
        if let storedBaseUrl, !storedBaseUrl.isEmpty {
            baseUrl = storedBaseUrl
        } else {
            baseUrl = (proto == .openAi)
                ? "https://api.openai.com/v1"
                : "https://generativelanguage.googleapis.com"
        }

        return VlmRequestConfig(
            `protocol`: proto,
            baseUrl: baseUrl,
            apiKey: rawKey,
            model: model,
            maxConcurrency: 2,
            timeoutSecs: 60,
            maxRetries: 2
        )
    }

    static var hasAnyApiKey: Bool {
        KeychainVault.shared.has(.geminiApiKey) || KeychainVault.shared.has(.openaiApiKey)
    }
}

/// Coordinates end-to-end capture processing:
/// 1) Local ONNX PP-DocLayout / Vision fallback + Chinese/English OCR
/// 2) On-demand VLM batch transcription via `MistakeCoreService.shared.runVlmPipeline`
/// 3) `inkAwareCrop` figure cropping
/// 4) Cross-page continuation detection & merging (`detectCrossPageContinuation` + `mergeAdjacentQuestions`)
/// 5) Live Activity progress updates and commit to `MistakeCoreService`
@MainActor
@Observable
final class CapturePipelineCoordinator {
    var isProcessing: Bool = false
    var statusText: String = ""
    var progress: Double = 0
    var lastError: String?
    var reviewItems: [ReviewableQuestionItem] = []

    private let draftStore = CaptureDraftStore.shared
    private let liveActivity = CaptureLiveActivityController.shared

    /// Runs offline layout segmentation & OCR on queued pages (or a single page).
    func analyzePages(pageIds: [String]? = nil) async {
        let targets: [CaptureDraftPage]
        if let pageIds {
            let idSet = Set(pageIds)
            targets = draftStore.pages.filter { idSet.contains($0.id) }
        } else {
            targets = draftStore.pages
        }
        guard !targets.isEmpty else { return }

        isProcessing = true
        lastError = nil
        progress = 0.05
        statusText = "正在进行本地版面分析…"
        liveActivity.start(totalPages: targets.count, title: "正在分析试卷版面")

        defer {
            isProcessing = false
            liveActivity.finish(totalPages: targets.count, statusText: "版面分析完成")
        }

        for (idx, var page) in targets.enumerated() {
            statusText = "分析第 \(idx + 1)/\(targets.count) 页…"
            progress = Double(idx) / Double(max(1, targets.count))
            liveActivity.update(
                completedPages: idx,
                totalPages: targets.count,
                statusText: statusText
            )

            page.status = .processing
            page.errorMessage = nil
            draftStore.updatePage(page)

            guard let image = draftStore.loadImage(for: page) else {
                page.status = .error
                page.errorMessage = "无法加载页面图片"
                draftStore.updatePage(page)
                continue
            }

            do {
                let ocrResult = try await VisionOCRService.shared.recognizeText(in: image)
                let layout = await ONNXLayoutEngine.shared.detect(image: image, ocrResult: ocrResult)

                let drafts: [CodableDraftQuestion] = layout.questions.enumerated().map { qIdx, qBox in
                    let lineText = ocrResult.lines
                        .filter { Self.overlaps($0.bbox, qBox.bbox) }
                        .map(\.text)
                        .joined(separator: "\n")
                    let figs = qBox.figureBboxes.enumerated().map { fIdx, fBox in
                        CodableDraftFigure(
                            id: "\(page.id)-q\(qIdx)-f\(fIdx)",
                            bbox: fBox,
                            cleanMode: .removeRedBlue
                        )
                    }
                    return CodableDraftQuestion(
                        tempId: "\(page.id)-q\(qIdx + 1)",
                        label: qBox.label ?? "\(qIdx + 1)",
                        questionBBox: qBox.bbox,
                        renderMode: .hybrid,
                        cropCleanMode: .removeRedBlue,
                        subject: Self.inferSubject(from: lineText),
                        tags: [],
                        markdownContent: lineText,
                        figures: figs,
                        answerSpaceMm: 30,
                        isMarked: qBox.isMarked,
                        markReason: qBox.markReason,
                        // Default to ALL detected questions selected on page.
                        selected: true
                    )
                }

                page.questions = drafts
                page.figureBBoxes = layout.blocks
                    .filter { $0.category == "figure" || $0.category == "table" }
                    .map { CodableBBox($0.bbox) }
                page.ocrFullText = ocrResult.fullText
                page.layoutSource = layout.source == .onnx
                    ? (layout.modelTier?.shortName ?? "ONNX")
                    : "Vision"
                page.durationMs = layout.durationMs
                page.status = .ready
                draftStore.updatePage(page)
            } catch {
                page.status = .error
                page.errorMessage = error.localizedDescription
                draftStore.updatePage(page)
                lastError = error.localizedDescription
            }

            progress = Double(idx + 1) / Double(max(1, targets.count))
        }
    }

    /// Runs VLM recognition on all selected question boxes across draft pages (if API key configured),
    /// or falls back cleanly to local OCR text + crisp ink-aware crops so the review sheet always works.
    func recognizeAndPrepareReview() async {
        guard !draftStore.pages.isEmpty else { return }

        // Ensure any un-analyzed pages run local OCR + layout first.
        let unanalyzedIds = draftStore.pages
            .filter { $0.status == .queued || $0.questions.isEmpty }
            .map(\.id)
        if !unanalyzedIds.isEmpty {
            await analyzePages(pageIds: unanalyzedIds)
        }

        let pages = draftStore.pages
        let totalSelected = pages.reduce(0) { $0 + $1.selectedQuestionCount }
        guard totalSelected > 0 else {
            lastError = "请先在页面中至少勾选一道题目"
            return
        }

        isProcessing = true
        lastError = nil
        progress = 0.1
        statusText = "正在准备题目裁剪…"
        liveActivity.start(totalPages: totalSelected, title: "正在识别题目内容")

        defer {
            isProcessing = false
            liveActivity.finish(totalPages: totalSelected, statusText: "识别完成，请审校入库")
        }

        var vlmRequests: [VlmBatchImageRequest] = []
        var cropCache: [String: Data] = [:]

        var preparedCount = 0
        for page in pages {
            guard let pageImage = draftStore.loadImage(for: page) else { continue }
            for q in page.questions where q.selected {
                let key = "\(page.id)|\(q.tempId)"
                let cropped = Self.cropImageWithInkAware(image: pageImage, bbox: q.questionBBox.bbox)
                let jpegData = cropped?.jpegData(compressionQuality: 0.90) ?? pageImage.jpegData(compressionQuality: 0.85) ?? Data()
                cropCache[key] = jpegData

                let prompt = Self.buildRecognitionPrompt(subject: q.subject, fallbackOcr: q.markdownContent)
                vlmRequests.append(
                    VlmBatchImageRequest(
                        requestId: key,
                        prompt: prompt,
                        imageBytes: jpegData,
                        mimeType: "image/jpeg",
                        fileSlice: nil
                    )
                )
                preparedCount += 1
                liveActivity.update(
                    completedPages: min(preparedCount, totalSelected),
                    totalPages: totalSelected,
                    statusText: "已裁剪 \(preparedCount)/\(totalSelected) 题"
                )
            }
        }

        // Read API key on demand only for the duration of the VLM call.
        var vlmTextByKey: [String: String] = [:]
        if let vlmConfig = CaptureVlmPreferences.buildEphemeralConfig(), !vlmRequests.isEmpty {
            statusText = "正在调用模型识别公式与题干…"
            progress = 0.45
            liveActivity.update(
                completedPages: max(1, totalSelected / 2),
                totalPages: totalSelected,
                statusText: "模型正在解析公式与排版…"
            )
            do {
                let results = try await MistakeCoreService.shared.runVlmPipeline(
                    config: vlmConfig,
                    requests: vlmRequests
                )
                var failures: [String] = []
                for result in results {
                    if result.ok, let text = result.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        vlmTextByKey[result.requestId] = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    } else if let msg = result.errorMessage {
                        failures.append(msg)
                    }
                }
                if vlmTextByKey.isEmpty, let firstFailure = failures.first {
                    lastError = "模型识别失败，已保留离线 OCR 结果：\(firstFailure)"
                }
            } catch {
                lastError = "模型识别不可用，已保留离线 OCR 结果：\(error.localizedDescription)"
            }
        } else {
            statusText = "未配置 API Key，已使用离线 OCR 结果"
        }

        // Build review items in page/question order & update draft store with recognized markdown.
        var builtItems: [ReviewableQuestionItem] = []
        for var page in draftStore.pages {
            var updatedPage = false
            for idx in page.questions.indices {
                var q = page.questions[idx]
                guard q.selected else { continue }
                let key = "\(page.id)|\(q.tempId)"
                if let recognized = vlmTextByKey[key] {
                    q.markdownContent = recognized
                    q.subject = Self.inferSubject(from: recognized)
                    page.questions[idx] = q
                    updatedPage = true
                }
                builtItems.append(
                    ReviewableQuestionItem(
                        id: key,
                        sourcePageIds: [page.id],
                        draft: q,
                        sourceImageData: nil,
                        croppedPreviewData: cropCache[key],
                        isCrossPageMerged: false,
                        mergeCandidateNextId: nil
                    )
                )
            }
            if updatedPage {
                page.status = .recognized
                draftStore.updatePage(page)
            }
        }

        // Detect cross-page continuations using Rust UniFFI heuristic.
        for idx in 0..<max(0, builtItems.count - 1) {
            let current = builtItems[idx]
            let next = builtItems[idx + 1]
            let differentPage = Set(current.sourcePageIds).isDisjoint(with: Set(next.sourcePageIds))
            if differentPage && detectCrossPageContinuation(prev: current.draft.draftQuestion, next: next.draft.draftQuestion) {
                builtItems[idx].mergeCandidateNextId = next.id
            }
        }

        reviewItems = builtItems
        progress = 1.0
        statusText = "已就绪，共 \(builtItems.count) 道题等待审校"
    }

    /// Merges a question with its detected cross-page continuation using Rust `mergeAdjacentQuestions`.
    func mergeWithNext(itemId: String) {
        guard let idx = reviewItems.firstIndex(where: { $0.id == itemId }),
              idx + 1 < reviewItems.count else { return }
        let prev = reviewItems[idx]
        let next = reviewItems[idx + 1]
        let isCrossPage = Set(prev.sourcePageIds).isDisjoint(with: Set(next.sourcePageIds))
        let mergedDraft = mergeAdjacentQuestions(
            prev: prev.draft.draftQuestion,
            next: next.draft.draftQuestion,
            isCrossPage: isCrossPage
        )

        var combinedSourcePages = prev.sourcePageIds
        for pid in next.sourcePageIds where !combinedSourcePages.contains(pid) {
            combinedSourcePages.append(pid)
        }

        let mergedItem = ReviewableQuestionItem(
            id: prev.id,
            sourcePageIds: combinedSourcePages,
            draft: CodableDraftQuestion(mergedDraft),
            sourceImageData: prev.sourceImageData,
            croppedPreviewData: prev.croppedPreviewData,
            isCrossPageMerged: true,
            mergeCandidateNextId: next.mergeCandidateNextId
        )
        reviewItems[idx] = mergedItem
        reviewItems.remove(at: idx + 1)
    }

    /// Persists a single reviewed question and its cropped blobs into `MistakeCoreService.shared`.
    func saveQuestion(itemId: String, router: AppRouter) throws {
        guard let idx = reviewItems.firstIndex(where: { $0.id == itemId }) else { return }
        var item = reviewItems[idx]
        if item.saveSucceeded { return }

        let core = MistakeCoreService.shared
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let questionId = "q-\(UUID().uuidString.lowercased())"

        // Save primary source page blob (from first source page).
        var sourceBlobKey = ""
        if let firstPageId = item.sourcePageIds.first,
           let page = draftStore.pages.first(where: { $0.id == firstPageId }),
           let pageData = try? Data(contentsOf: draftStore.activeImageURL(for: page)) {
            let key = "src-\(questionId).jpg"
            try core.saveBlob(key: key, bytes: pageData, mimeType: "image/jpeg")
            sourceBlobKey = key
        }

        // Save cropped question preview blob.
        var croppedBlobKey: String?
        if let cropData = item.croppedPreviewData, !cropData.isEmpty {
            let key = "crop-\(questionId).jpg"
            try core.saveBlob(key: key, bytes: cropData, mimeType: "image/jpeg")
            croppedBlobKey = key
        }

        // Save ink-aware cropped figure blobs when available.
        var savedFigures: [FigureItem] = []
        if let firstPageId = item.sourcePageIds.first,
           let page = draftStore.pages.first(where: { $0.id == firstPageId }),
           let pageImage = draftStore.loadImage(for: page) {
            for (fIdx, fig) in item.draft.figures.enumerated() {
                let figImage = Self.cropImageWithInkAware(image: pageImage, bbox: fig.bbox.bbox)
                guard let pngData = figImage?.pngData() else { continue }
                let figKey = "fig-\(questionId)-\(fIdx).png"
                try core.saveBlob(key: figKey, bytes: pngData, mimeType: "image/png")
                savedFigures.append(
                    FigureItem(
                        id: fig.id,
                        bbox: fig.bbox.bbox,
                        cleanMode: CodableDraftFigure.decodeCleanMode(fig.cleanMode),
                        blobKey: figKey,
                        smiles: fig.smiles,
                        renderMode: fig.renderMode.flatMap(CodableDraftFigure.decodeFigureRenderMode)
                    )
                )
            }
        }

        let model = MistakeQuestion(
            id: questionId,
            sourceBlobKey: sourceBlobKey.isEmpty ? (croppedBlobKey ?? "missing") : sourceBlobKey,
            renderMode: CodableDraftFigure.decodeRenderMode(item.draft.renderMode),
            questionBbox: item.draft.questionBBox.bbox,
            croppedQuestionBlobKey: croppedBlobKey,
            cropCleanMode: item.draft.cropCleanMode.map(CodableDraftFigure.decodeCleanMode),
            markdownContent: item.draft.markdownContent.trimmingCharacters(in: .whitespacesAndNewlines),
            figures: savedFigures,
            subject: item.draft.subject.isEmpty ? "数学" : item.draft.subject,
            folderId: nil,
            tags: item.draft.tags,
            answerSpaceMm: item.draft.answerSpaceMm,
            userNote: nil,
            aiAnalysis: nil,
            createdAt: nowMs,
            updatedAt: nowMs,
            deleted: false
        )

        try core.saveQuestion(model)
        core.reloadAll()
        core.triggerAutoBackupDebounced()

        item.saveSucceeded = true
        reviewItems[idx] = item
        draftStore.syncRouterBadge(router)
    }

    func saveAll(router: AppRouter) throws -> Int {
        var savedCount = 0
        var committedPageIds = Set<String>()

        for item in reviewItems where !item.saveSucceeded {
            try saveQuestion(itemId: item.id, router: router)
            savedCount += 1
            committedPageIds.formUnion(item.sourcePageIds)
        }

        if !committedPageIds.isEmpty {
            draftStore.removePages(ids: committedPageIds)
            draftStore.syncRouterBadge(router)
        }
        return savedCount
    }

    // MARK: - Helpers

    /// Crops a normalized `[0..1000]` `BBox` using Rust `computeInkAwareCrop` to avoid cutting off strokes.
    nonisolated static func cropImageWithInkAware(image: UIImage, bbox: BBox) -> UIImage? {
        guard let cgImage = image.cgImage else { return nil }
        let width = cgImage.width
        let height = cgImage.height
        guard width > 0, height > 0 else { return nil }

        let initialX = Int32((Double(bbox.xmin) / 1000.0 * Double(width)).rounded()).clamped(to: 0...Int32(width - 1))
        let initialY = Int32((Double(bbox.ymin) / 1000.0 * Double(height)).rounded()).clamped(to: 0...Int32(height - 1))
        let initialW = max(1, Int32((Double(bbox.xmax - bbox.xmin) / 1000.0 * Double(width)).rounded()))
        let initialH = max(1, Int32((Double(bbox.ymax - bbox.ymin) / 1000.0 * Double(height)).rounded()))
        let clampedW = min(initialW, Int32(width) - initialX)
        let clampedH = min(initialH, Int32(height) - initialY)

        let initialRect = PixelRect(x: initialX, y: initialY, width: clampedW, height: clampedH)
        var finalRect = initialRect

        // Downsampled RGBA buffer only if image is reasonably sized (<= 16 MP) to stay memory safe.
        if width * height <= 16_000_000 {
            let bytesPerRow = width * 4
            var rgba = [UInt8](repeating: 0, count: height * bytesPerRow)
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            if let ctx = CGContext(
                data: &rgba,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: bytesPerRow,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) {
                ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
                let rgbaData = Data(rgba)
                let options = InkCropOptions(
                    maxExpandRatio: 0.04,
                    breathingPx: 6,
                    idleWhiteMarginPx: 4,
                    boundsRect: nil,
                    exclusionBoxes: [],
                    onnxFigureBoxes: [],
                    questionWidthPx: clampedW,
                    bottomHardStopY: nil
                )
                let inkResult = computeInkAwareCrop(
                    rgba: rgbaData,
                    width: UInt32(width),
                    height: UInt32(height),
                    initialRect: initialRect,
                    options: options
                )
                finalRect = inkResult.rect
            }
        }

        let cropRect = CGRect(
            x: max(0, Int(finalRect.x)),
            y: max(0, Int(finalRect.y)),
            width: max(1, min(width - max(0, Int(finalRect.x)), Int(finalRect.width))),
            height: max(1, min(height - max(0, Int(finalRect.y)), Int(finalRect.height)))
        )
        guard let cropped = cgImage.cropping(to: cropRect) else { return nil }
        return UIImage(cgImage: cropped, scale: image.scale, orientation: image.imageOrientation)
    }

    private static func buildRecognitionPrompt(subject: String, fallbackOcr: String) -> String {
        var prompt = """
        请精准识别图片中的完整题目（学科参考：\(subject)），要求：
        1. 输出纯 Markdown 题干与选项，不要添加“解题思路”或“答案”等额外解释。
        2. 所有行内公式使用 $...$，独立公式使用 $$...$$。
        3. 若含化学结构式或几何图形，保留原文描述位置并忽略手写红/蓝批注答案。
        """
        if !fallbackOcr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            prompt += "\n\n参考 OCR 文本：\n\(fallbackOcr)"
        }
        return prompt
    }

    private static func overlaps(_ a: BBox, _ b: BBox) -> Bool {
        let xOverlap = min(a.xmax, b.xmax) - max(a.xmin, b.xmin)
        let yOverlap = min(a.ymax, b.ymax) - max(a.ymin, b.ymin)
        return xOverlap > 0 && yOverlap > 0
    }

    private static func inferSubject(from text: String) -> String {
        if text.contains("反应") || text.contains("摩尔") || text.contains("溶液") || text.contains("mol") {
            return "化学"
        }
        if text.contains("速度") || text.contains("电流") || text.contains("加速度") || text.contains("磁场") || text.contains("牛顿") {
            return "物理"
        }
        if text.contains("细胞") || text.contains("基因") || text.contains("DNA") || text.contains("光合作用") {
            return "生物"
        }
        if text.contains("the ") || text.contains("Choose ") || text.contains("passage") {
            return "英语"
        }
        if text.contains("文言") || text.contains("古诗") || text.contains("阅读下面的文字") {
            return "语文"
        }
        return "数学"
    }
}

private extension Int32 {
    func clamped(to range: ClosedRange<Int32>) -> Int32 {
        Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
    }
}
