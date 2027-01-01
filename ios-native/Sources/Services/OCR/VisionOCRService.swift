import Foundation
import ImageIO
import UIKit
import Vision

/// A single recognized text line with normalized `[0..1000]` top-left coordinates.
struct OCRTextLine: Identifiable, Sendable, Hashable {
    let id: String
    let text: String
    let bbox: BBox
    let confidence: Float
}

/// Complete offline OCR output for one document page.
struct OCRPageResult: Sendable {
    let lines: [OCRTextLine]
    let fullText: String
    let durationMs: Int
}

enum VisionOCRError: LocalizedError {
    case invalidImage

    var errorDescription: String? {
        switch self {
        case .invalidImage:
            return "无法读取页面图像数据"
        }
    }
}

/// Offline Apple Vision OCR wrapper supporting Simplified/Traditional Chinese and English.
actor VisionOCRService {
    static let shared = VisionOCRService()

    private static let supportedLanguages = ["zh-Hans", "zh-Hant", "en-US"]

    func recognizeText(in image: UIImage) async throws -> OCRPageResult {
        guard let cgImage = image.cgImage else {
            throw VisionOCRError.invalidImage
        }
        let orientation = cgImagePropertyOrientation(from: image.imageOrientation)
        return try await recognizeText(cgImage: cgImage, orientation: orientation)
    }

    func recognizeText(in imageData: Data) async throws -> OCRPageResult {
        guard let image = UIImage(data: imageData) else {
            throw VisionOCRError.invalidImage
        }
        return try await recognizeText(in: image)
    }

    func recognizeText(
        cgImage: CGImage,
        orientation: CGImagePropertyOrientation = .up
    ) async throws -> OCRPageResult {
        let start = CFAbsoluteTimeGetCurrent()
        let lines = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<[OCRTextLine], Error>) in
            let request = VNRecognizeTextRequest { request, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                let observations = (request.results as? [VNRecognizedTextObservation]) ?? []
                var parsed: [OCRTextLine] = []
                parsed.reserveCapacity(observations.count)

                for (index, observation) in observations.enumerated() {
                    guard let candidate = observation.topCandidates(1).first else {
                        continue
                    }
                    let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { continue }
                    let bbox = Self.normalizedBBox(fromVisionRect: observation.boundingBox)
                    parsed.append(
                        OCRTextLine(
                            id: "ocr-\(index)-\(bbox.ymin)-\(bbox.xmin)",
                            text: trimmed,
                            bbox: bbox,
                            confidence: candidate.confidence
                        )
                    )
                }

                // Sort top-to-bottom, then left-to-right within the same horizontal band.
                parsed.sort { lhs, rhs in
                    if abs(lhs.bbox.ymin - rhs.bbox.ymin) > 12 {
                        return lhs.bbox.ymin < rhs.bbox.ymin
                    }
                    return lhs.bbox.xmin < rhs.bbox.xmin
                }
                continuation.resume(returning: parsed)
            }

            request.recognitionLevel = .accurate
            request.recognitionLanguages = Self.supportedLanguages
            request.usesLanguageCorrection = true

            let handler = VNImageRequestHandler(
                cgImage: cgImage,
                orientation: orientation,
                options: [:]
            )
            do {
                try handler.perform([request])
            } catch {
                continuation.resume(throwing: error)
            }
        }

        let durationMs = max(0, Int((CFAbsoluteTimeGetCurrent() - start) * 1000.0))
        let fullText = lines.map(\.text).joined(separator: "\n")
        return OCRPageResult(lines: lines, fullText: fullText, durationMs: durationMs)
    }

    /// Converts Vision's bottom-left `[0..1]` rect to Rust core's top-left `[0..1000]` `BBox`.
    static func normalizedBBox(fromVisionRect rect: CGRect) -> BBox {
        let xmin = Int32((rect.minX * 1000.0).rounded()).clamped(to: 0...1000)
        let xmax = Int32((rect.maxX * 1000.0).rounded()).clamped(to: xmin...1000)
        let ymin = Int32(((1.0 - rect.maxY) * 1000.0).rounded()).clamped(to: 0...1000)
        let ymax = Int32(((1.0 - rect.minY) * 1000.0).rounded()).clamped(to: ymin...1000)
        return BBox(
            ymin: ymin,
            xmin: xmin,
            ymax: max(ymin + 1, ymax).clamped(to: 1...1000),
            xmax: max(xmin + 1, xmax).clamped(to: 1...1000)
        )
    }

    private func cgImagePropertyOrientation(from orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch orientation {
        case .up: return .up
        case .upMirrored: return .upMirrored
        case .down: return .down
        case .downMirrored: return .downMirrored
        case .left: return .left
        case .leftMirrored: return .leftMirrored
        case .right: return .right
        case .rightMirrored: return .rightMirrored
        @unknown default: return .up
        }
    }
}

private extension Int32 {
    func clamped(to range: ClosedRange<Int32>) -> Int32 {
        Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
    }
}
