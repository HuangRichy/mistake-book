import CoreGraphics
import Foundation
import UIKit
import Vision

#if canImport(onnxruntime_objc)
import onnxruntime_objc
#endif

/// Semantic layout block detected by ONNX PP-DocLayout or Vision fallback.
struct DetectedLayoutBlock: Sendable, Hashable {
    let category: String
    let rawLabel: String
    let classId: Int
    let bbox: BBox
    let score: Float
}

enum LayoutEngineSource: String, Sendable {
    case onnx
    case visionFallback
}

/// Result of page layout segmentation and question grouping.
struct LayoutDetectionResult: Sendable {
    let blocks: [DetectedLayoutBlock]
    let questions: [LayoutQuestionBox]
    let source: LayoutEngineSource
    let durationMs: Int
    let modelTier: LayoutModelManager.ModelTier?
}

/// Hybrid layout analysis engine using CocoaPods `onnxruntime-objc` when available
/// and a downloaded `.onnx` model exists, with graceful fallback to Apple Vision grouping.
actor ONNXLayoutEngine {
    static let shared = ONNXLayoutEngine()
    static let defaultScoreThreshold: Float = 0.35

    #if canImport(onnxruntime_objc)
    private var ortEnv: ORTEnv?
    private var activeSession: ORTSession?
    private var activeTier: LayoutModelManager.ModelTier?
    #endif

    func evictSession(for tier: LayoutModelManager.ModelTier) {
        #if canImport(onnxruntime_objc)
        if activeTier == tier {
            activeSession = nil
            activeTier = nil
        }
        #endif
    }

    func reset() {
        #if canImport(onnxruntime_objc)
        activeSession = nil
        activeTier = nil
        ortEnv = nil
        #endif
    }

    /// Runs layout analysis on a page image, automatically falling back to Apple Vision
    /// if no `.onnx` model is downloaded, `onnxruntime_objc` is absent, or inference fails.
    func detect(
        image: UIImage,
        ocrResult: OCRPageResult? = nil,
        scoreThreshold: Float = ONNXLayoutEngine.defaultScoreThreshold
    ) async -> LayoutDetectionResult {
        let start = CFAbsoluteTimeGetCurrent()

        let preferred = await MainActor.run { () -> (LayoutModelManager.ModelTier, URL, Bool) in
            let manager = LayoutModelManager.shared
            let tier = manager.selectedTier
            return (tier, manager.modelFileURL(for: tier), manager.isDownloaded(tier))
        }

        if let cgImage = image.cgImage, preferred.2 {
            #if canImport(onnxruntime_objc)
            if let onnxBlocks = try? runOnnxInference(
                cgImage: cgImage,
                tier: preferred.0,
                modelURL: preferred.1,
                scoreThreshold: scoreThreshold
            ), !onnxBlocks.isEmpty {
                let grouped = groupBlocksIntoQuestions(
                    blocks: onnxBlocks,
                    ocrLines: ocrResult?.lines ?? [],
                    cgImage: cgImage
                )
                let durationMs = max(0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000.0))
                return LayoutDetectionResult(
                    blocks: onnxBlocks,
                    questions: grouped,
                    source: .onnx,
                    durationMs: durationMs,
                    modelTier: preferred.0
                )
            }
            #endif
        }

        // Graceful fallback to Apple Vision text + rectangle grouping.
        let resolvedOCR: OCRPageResult
        if let ocrResult {
            resolvedOCR = ocrResult
        } else {
            resolvedOCR = (try? await VisionOCRService.shared.recognizeText(in: image))
                ?? OCRPageResult(lines: [], fullText: "", durationMs: 0)
        }

        let figureRects = (try? detectRectangleRegions(in: image)) ?? []
        let fallbackQuestions = groupVisionLinesIntoQuestions(
            lines: resolvedOCR.lines,
            figureBoxes: figureRects,
            cgImage: image.cgImage
        )
        let fallbackBlocks: [DetectedLayoutBlock] = resolvedOCR.lines.map { line in
            DetectedLayoutBlock(
                category: "text",
                rawLabel: "text",
                classId: 2,
                bbox: line.bbox,
                score: line.confidence
            )
        } + figureRects.map { rect in
            DetectedLayoutBlock(
                category: "figure",
                rawLabel: "image",
                classId: 1,
                bbox: rect,
                score: 0.7
            )
        }

        let durationMs = max(0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000.0))
        return LayoutDetectionResult(
            blocks: fallbackBlocks,
            questions: fallbackQuestions,
            source: .visionFallback,
            durationMs: durationMs,
            modelTier: nil
        )
    }

    // MARK: - ONNX Runtime Objective-C Bridge

    #if canImport(onnxruntime_objc)
    private func ensureSession(
        tier: LayoutModelManager.ModelTier,
        modelURL: URL
    ) throws -> ORTSession {
        if ortEnv != nil, let session = activeSession, activeTier == tier {
            return session
        }

        let env: ORTEnv
        if let existing = ortEnv {
            env = existing
        } else {
            env = try ORTEnv(loggingLevel: .warning, logID: "mistake-book-layout")
            ortEnv = env
        }

        let options = try ORTSessionOptions()
        try options.setIntraOpNumThreads(2)
        try options.setGraphOptimizationLevel(.basic)

        let session = try ORTSession(
            env: env,
            modelPath: modelURL.path,
            sessionOptions: options
        )
        activeSession = session
        activeTier = tier
        return session
    }

    private func runOnnxInference(
        cgImage: CGImage,
        tier: LayoutModelManager.ModelTier,
        modelURL: URL,
        scoreThreshold: Float
    ) throws -> [DetectedLayoutBlock] {
        let session = try ensureSession(tier: tier, modelURL: modelURL)

        let inputSize = tier.inputSize
        let origW = max(1.0, Float(cgImage.width))
        let origH = max(1.0, Float(cgImage.height))

        let imageFloats = try makeCHWFloatTensor(cgImage: cgImage, inputSize: inputSize, mean: tier.mean, std: tier.std)
        let imageData = imageFloats.withUnsafeBufferPointer { Data(buffer: $0) }
        let imageValue = try ORTValue(
            tensorData: NSMutableData(data: imageData),
            elementType: .float,
            shape: [1, 3, NSNumber(value: inputSize), NSNumber(value: inputSize)]
        )

        var inputs: [String: ORTValue] = [:]
        let inputNames = try session.inputNames()
        for name in inputNames {
            switch name {
            case "image":
                inputs[name] = imageValue
            case "im_shape":
                let shapeVals: [Float] = [Float(inputSize), Float(inputSize)]
                let data = shapeVals.withUnsafeBufferPointer { Data(buffer: $0) }
                inputs[name] = try ORTValue(
                    tensorData: NSMutableData(data: data),
                    elementType: .float,
                    shape: [1, 2]
                )
            case "scale_factor":
                let scaleVals: [Float] = [Float(inputSize) / origH, Float(inputSize) / origW]
                let data = scaleVals.withUnsafeBufferPointer { Data(buffer: $0) }
                inputs[name] = try ORTValue(
                    tensorData: NSMutableData(data: data),
                    elementType: .float,
                    shape: [1, 2]
                )
            default:
                break
            }
        }
        if inputs.isEmpty, let firstName = inputNames.first {
            inputs[firstName] = imageValue
        }

        let outputNames = Set(try session.outputNames())
        let outputs = try session.run(withInputs: inputs, outputNames: outputNames, runOptions: nil)
        guard let firstOutputName = try session.outputNames().first,
              let outputValue = outputs[firstOutputName] else {
            return []
        }

        let tensorData = try outputValue.tensorData() as Data
        return decodeDetections(
            tensorData: tensorData,
            tier: tier,
            origW: origW,
            origH: origH,
            threshold: scoreThreshold
        )
    }

    private func makeCHWFloatTensor(
        cgImage: CGImage,
        inputSize: Int,
        mean: [Float],
        std: [Float]
    ) throws -> [Float] {
        let bytesPerRow = inputSize * 4
        var rgba = [UInt8](repeating: 0, count: inputSize * bytesPerRow)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &rgba,
            width: inputSize,
            height: inputSize,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return []
        }
        ctx.interpolationQuality = .medium
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: inputSize, height: inputSize))

        let plane = inputSize * inputSize
        var tensor = [Float](repeating: 0, count: 3 * plane)
        let rMean = mean[0], gMean = mean[1], bMean = mean[2]
        let rStd = std[0], gStd = std[1], bStd = std[2]

        for i in 0..<plane {
            let offset = i * 4
            let r = Float(rgba[offset]) / 255.0
            let g = Float(rgba[offset + 1]) / 255.0
            let b = Float(rgba[offset + 2]) / 255.0
            tensor[i] = (r - rMean) / rStd
            tensor[plane + i] = (g - gMean) / gStd
            tensor[2 * plane + i] = (b - bMean) / bStd
        }
        return tensor
    }

    private func decodeDetections(
        tensorData: Data,
        tier: LayoutModelManager.ModelTier,
        origW: Float,
        origH: Float,
        threshold: Float
    ) -> [DetectedLayoutBlock] {
        let floatCount = tensorData.count / MemoryLayout<Float>.size
        guard floatCount >= 6 else { return [] }

        var floats = [Float](repeating: 0, count: floatCount)
        _ = floats.withUnsafeMutableBytes { tensorData.copyBytes(to: $0) }

        let rowCount = floatCount / 6
        var blocks: [DetectedLayoutBlock] = []
        blocks.reserveCapacity(min(rowCount, 64))

        for rowIdx in 0..<rowCount {
            let base = rowIdx * 6
            let classId = Int(floats[base].rounded())
            let score = floats[base + 1]
            if score < threshold || classId < 0 { continue }

            let x1 = floats[base + 2]
            let y1 = floats[base + 3]
            let x2 = floats[base + 4]
            let y2 = floats[base + 5]

            let xmin = Int32(((x1 / origW) * 1000.0).rounded()).clamped(to: 0...1000)
            let ymin = Int32(((y1 / origH) * 1000.0).rounded()).clamped(to: 0...1000)
            let xmax = Int32(((x2 / origW) * 1000.0).rounded()).clamped(to: xmin...1000)
            let ymax = Int32(((y2 / origH) * 1000.0).rounded()).clamped(to: ymin...1000)
            if xmax - xmin < 4 || ymax - ymin < 4 { continue }

            let rawLabel = classId < tier.labels.count ? tier.labels[classId] : "other"
            blocks.append(
                DetectedLayoutBlock(
                    category: Self.mapCategory(rawLabel),
                    rawLabel: rawLabel,
                    classId: classId,
                    bbox: BBox(ymin: ymin, xmin: xmin, ymax: ymax, xmax: xmax),
                    score: score
                )
            )
        }
        return blocks
    }
    #endif

    // MARK: - Vision Fallback & Question Grouping

    private func detectRectangleRegions(in image: UIImage) throws -> [BBox] {
        guard let cgImage = image.cgImage else { return [] }
        let request = VNDetectRectanglesRequest()
        request.maximumObservations = 16
        request.minimumSize = 0.08
        request.minimumConfidence = 0.55
        request.minimumAspectRatio = 0.25

        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try handler.perform([request])
        let observations = request.results ?? []

        return observations.compactMap { obs in
            let bbox = VisionOCRService.normalizedBBox(fromVisionRect: obs.boundingBox)
            let w = bbox.xmax - bbox.xmin
            let h = bbox.ymax - bbox.ymin
            // Skip page-wide borders and tiny artifacts.
            guard w >= 60, h >= 50, !(w > 900 && h > 900) else { return nil }
            return bbox
        }
    }

    private func groupBlocksIntoQuestions(
        blocks: [DetectedLayoutBlock],
        ocrLines: [OCRTextLine],
        cgImage: CGImage
    ) -> [LayoutQuestionBox] {
        let contentBlocks = blocks.filter { $0.category != "header_footer" }
        let figureBlocks = contentBlocks.filter { $0.category == "figure" || $0.category == "table" }
        let textBlocks = contentBlocks.filter { $0.category != "figure" && $0.category != "table" }

        // Split columns heuristically when page has clear two-column layout.
        let sorted = textBlocks.sorted { lhs, rhs in
            let lhsCol = lhs.bbox.xmin >= 480 ? 1 : 0
            let rhsCol = rhs.bbox.xmin >= 480 ? 1 : 0
            if lhsCol != rhsCol { return lhsCol < rhsCol }
            return lhs.bbox.ymin < rhs.bbox.ymin
        }

        var rawBoxes: [LayoutQuestionBox] = []
        var currentBBox: BBox?
        var currentLabel: String?
        var questionIndex = 1

        for block in sorted {
            let matchingText = ocrLines
                .filter { overlaps($0.bbox, block.bbox) }
                .sorted { $0.bbox.ymin < $1.bbox.ymin }
                .first?.text ?? ""
            let isStart = Self.isQuestionStart(matchingText)

            if let existing = currentBBox {
                let verticalGap = block.bbox.ymin - existing.ymax
                let sameColumn = abs(block.bbox.xmin - existing.xmin) < 280
                if isStart || verticalGap > 42 || !sameColumn {
                    let figs = figureBlocks.map(\.bbox).filter { isNear(existing, $0) }
                    let mark = Self.detectInkMarks(in: cgImage, box: existing)
                    rawBoxes.append(
                        LayoutQuestionBox(
                            id: "q-\(questionIndex)",
                            label: currentLabel ?? "\(questionIndex)",
                            bbox: existing,
                            figureBboxes: figs,
                            isMarked: mark.isMarked,
                            markReason: mark.reason
                        )
                    )
                    questionIndex += 1
                    currentBBox = block.bbox
                    currentLabel = Self.extractQuestionLabel(matchingText)
                } else {
                    currentBBox = union(existing, block.bbox)
                }
            } else {
                currentBBox = block.bbox
                currentLabel = Self.extractQuestionLabel(matchingText)
            }
        }

        if let last = currentBBox {
            let figs = figureBlocks.map(\.bbox).filter { isNear(last, $0) }
            let mark = Self.detectInkMarks(in: cgImage, box: last)
            rawBoxes.append(
                LayoutQuestionBox(
                    id: "q-\(questionIndex)",
                    label: currentLabel ?? "\(questionIndex)",
                    bbox: last,
                    figureBboxes: figs,
                    isMarked: mark.isMarked,
                    markReason: mark.reason
                )
            )
        }

        if rawBoxes.isEmpty && !ocrLines.isEmpty {
            return groupVisionLinesIntoQuestions(lines: ocrLines, figureBoxes: figureBlocks.map(\.bbox), cgImage: cgImage)
        }

        let processed = postProcessLayoutQuestions(items: rawBoxes)
        return sortQuestionsByXyCut(
            items: processed,
            options: XyCutOptions(rowBucketToleranceY: 18, columnOverlapToleranceX: 12)
        )
    }

    private func groupVisionLinesIntoQuestions(
        lines: [OCRTextLine],
        figureBoxes: [BBox],
        cgImage: CGImage?
    ) -> [LayoutQuestionBox] {
        guard !lines.isEmpty else { return [] }

        // Detect simple two-column layout if many lines start in the right half.
        let rightHalfLines = lines.filter { $0.bbox.xmin >= 500 }.count
        let leftHalfLines = lines.filter { $0.bbox.xmax <= 520 }.count
        let isTwoColumn = rightHalfLines >= 3 && leftHalfLines >= 3

        let orderedLines = lines.sorted { lhs, rhs in
            if isTwoColumn {
                let lc = lhs.bbox.xmin >= 480 ? 1 : 0
                let rc = rhs.bbox.xmin >= 480 ? 1 : 0
                if lc != rc { return lc < rc }
            }
            if abs(lhs.bbox.ymin - rhs.bbox.ymin) > 10 {
                return lhs.bbox.ymin < rhs.bbox.ymin
            }
            return lhs.bbox.xmin < rhs.bbox.xmin
        }

        var groups: [(label: String?, bbox: BBox)] = []
        for line in orderedLines {
            let startsNew = Self.isQuestionStart(line.text)
            if var last = groups.last {
                let verticalGap = line.bbox.ymin - last.bbox.ymax
                let columnSwitch = isTwoColumn && ((line.bbox.xmin >= 480) != (last.bbox.xmin >= 480))
                if startsNew || verticalGap > 38 || columnSwitch {
                    groups.append((Self.extractQuestionLabel(line.text), line.bbox))
                } else {
                    last.bbox = union(last.bbox, line.bbox)
                    groups[groups.count - 1] = last
                }
            } else {
                groups.append((Self.extractQuestionLabel(line.text), line.bbox))
            }
        }

        // Expand slightly for breathing room and attach nearby figure rects.
        let rawBoxes: [LayoutQuestionBox] = groups.enumerated().map { idx, group in
            let padded = BBox(
                ymin: max(0, group.bbox.ymin - 6),
                xmin: max(0, group.bbox.xmin - 8),
                ymax: min(1000, group.bbox.ymax + 8),
                xmax: min(1000, group.bbox.xmax + 8)
            )
            let figs = figureBoxes.filter { isNear(padded, $0) }
            let mark: (isMarked: Bool, reason: String?) = cgImage.map { Self.detectInkMarks(in: $0, box: padded) } ?? (false, nil)
            return LayoutQuestionBox(
                id: "v-\(idx + 1)",
                label: group.label ?? "\(idx + 1)",
                bbox: padded,
                figureBboxes: figs,
                isMarked: mark.isMarked,
                markReason: mark.reason
            )
        }

        let processed = postProcessLayoutQuestions(items: rawBoxes)
        return sortQuestionsByXyCut(
            items: processed,
            options: XyCutOptions(rowBucketToleranceY: 18, columnOverlapToleranceX: 12)
        )
    }

    // MARK: - Red/Blue Pen Mark Detection Heuristic

    /// Detects red or blue pen circles, underlines, crosses, or checkmarks inside a question bbox.
    static func detectInkMarks(in cgImage: CGImage, box: BBox) -> (isMarked: Bool, reason: String?) {
        let imgW = cgImage.width
        let imgH = cgImage.height
        guard imgW > 0, imgH > 0 else { return (false, nil) }

        let x = max(0, min(imgW - 1, Int(Double(box.xmin) / 1000.0 * Double(imgW))))
        let y = max(0, min(imgH - 1, Int(Double(box.ymin) / 1000.0 * Double(imgH))))
        let w = max(1, min(imgW - x, Int(Double(box.xmax - box.xmin) / 1000.0 * Double(imgW))))
        let h = max(1, min(imgH - y, Int(Double(box.ymax - box.ymin) / 1000.0 * Double(imgH))))

        // Include a small margin around the question number to catch circled numbers.
        let marginX = max(8, w / 16)
        let marginY = max(6, h / 12)
        let cropX = max(0, x - marginX)
        let cropY = max(0, y - marginY)
        let cropW = min(imgW - cropX, w + marginX * 2)
        let cropH = min(imgH - cropY, h + marginY * 2)

        guard let cropped = cgImage.cropping(to: CGRect(x: cropX, y: cropY, width: cropW, height: cropH)) else {
            return (false, nil)
        }

        // Downsample crop to a tiny buffer for instant <1ms pixel inspection.
        let sampleW = min(160, max(24, cropW / 4))
        let sampleH = min(120, max(24, cropH / 4))
        var rgba = [UInt8](repeating: 0, count: sampleW * sampleH * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &rgba,
            width: sampleW,
            height: sampleH,
            bitsPerComponent: 8,
            bytesPerRow: sampleW * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return (false, nil)
        }
        ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))

        let total = sampleW * sampleH
        var redCount = 0
        var blueCount = 0
        var leftEdgeColored = 0

        for py in 0..<sampleH {
            for px in 0..<sampleW {
                let idx = (py * sampleW + px) * 4
                let r = Int(rgba[idx])
                let g = Int(rgba[idx + 1])
                let b = Int(rgba[idx + 2])

                let isRed = r > 155 && (r - g) > 55 && (r - b) > 55
                let isBlue = b > 140 && (b - r) > 45 && (b - g) > 25
                if isRed {
                    redCount += 1
                    if px < sampleW / 4 { leftEdgeColored += 1 }
                } else if isBlue {
                    blueCount += 1
                    if px < sampleW / 4 { leftEdgeColored += 1 }
                }
            }
        }

        let redRatio = Double(redCount) / Double(max(1, total))
        let blueRatio = Double(blueCount) / Double(max(1, total))
        let leftRatio = Double(leftEdgeColored) / Double(max(1, total / 4))

        if leftRatio > 0.015 {
            return (true, "题号疑似圈画")
        }
        if redRatio > 0.008 {
            return (true, "检测到红笔批注")
        }
        if blueRatio > 0.012 {
            return (true, "检测到蓝笔标记")
        }
        return (false, nil)
    }

    // MARK: - Helpers

    private static let questionStartPattern = try! NSRegularExpression(
        pattern: #"^(?:\d{1,3}\s*[.、．]|第[一二三四五六七八九十百\d]+题|例\s*\d+|[（(]\s*\d{1,2}\s*[)）]|[一二三四五六七八九十]+[、.．]\s*)"#
    )

    static func isQuestionStart(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return questionStartPattern.firstMatch(in: trimmed, range: range) != nil
    }

    static func extractQuestionLabel(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        guard let match = questionStartPattern.firstMatch(in: trimmed, range: range),
              let swiftRange = Range(match.range, in: trimmed) else {
            return nil
        }
        return String(trimmed[swiftRange]).trimmingCharacters(in: CharacterSet(charactersIn: ".、． "))
    }

    private func union(_ a: BBox, _ b: BBox) -> BBox {
        BBox(
            ymin: min(a.ymin, b.ymin),
            xmin: min(a.xmin, b.xmin),
            ymax: max(a.ymax, b.ymax),
            xmax: max(a.xmax, b.xmax)
        )
    }

    private func overlaps(_ a: BBox, _ b: BBox) -> Bool {
        let xOverlap = min(a.xmax, b.xmax) - max(a.xmin, b.xmin)
        let yOverlap = min(a.ymax, b.ymax) - max(a.ymin, b.ymin)
        return xOverlap > 0 && yOverlap > 0
    }

    private func isNear(_ question: BBox, _ figure: BBox) -> Bool {
        let expanded = BBox(
            ymin: max(0, question.ymin - 24),
            xmin: max(0, question.xmin - 24),
            ymax: min(1000, question.ymax + 24),
            xmax: min(1000, question.xmax + 24)
        )
        return overlaps(expanded, figure)
    }

    private static func mapCategory(_ rawLabel: String) -> String {
        switch rawLabel {
        case "image", "chart", "seal":
            return "figure"
        case "formula":
            return "formula"
        case "table":
            return "table"
        case "paragraph_title", "doc_title", "figure_title", "table_title", "chart_title":
            return "title"
        case "header", "footer", "header_image", "footer_image", "footnote", "number":
            return "header_footer"
        case "text", "abstract", "content", "reference", "algorithm", "aside_text", "reference_content":
            return "text"
        default:
            return "other"
        }
    }
}

private extension Int32 {
    func clamped(to range: ClosedRange<Int32>) -> Int32 {
        min(max(self, range.lowerBound), range.upperBound)
    }
}
