import CoreGraphics
import Foundation

// MARK: - Print Configuration Models

public enum PrintPaperSize: String, CaseIterable, Identifiable, Sendable {
    case a4 = "a4"
    case sixteenK = "16k"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .a4: return "A4"
        case .sixteenK: return "16K"
        }
    }

    public var dimensionLabel: String {
        switch self {
        case .a4: return "210 × 297 mm"
        case .sixteenK: return "185 × 260 mm"
        }
    }

    public var widthMm: Double {
        switch self {
        case .a4: return 210.0
        case .sixteenK: return 185.0
        }
    }

    public var heightMm: Double {
        switch self {
        case .a4: return 297.0
        case .sixteenK: return 260.0
        }
    }

    public var marginMm: Double {
        switch self {
        case .a4: return 12.0
        case .sixteenK: return 10.0
        }
    }

    /// Exact PDF physical bounds in points (72 pt / inch).
    public var pointSize: CGSize {
        switch self {
        case .a4: return CGSize(width: 595.28, height: 841.89)
        case .sixteenK: return CGSize(width: 524.41, height: 737.01)
        }
    }

    /// Exact CSS pixel width at 96 dpi.
    public var cssPixelWidth: CGFloat {
        CGFloat(widthMm * (96.0 / 25.4))
    }

    /// Exact CSS pixel height at 96 dpi.
    public var cssPixelHeight: CGFloat {
        CGFloat(heightMm * (96.0 / 25.4))
    }
}

public enum PrintColumnLayout: String, CaseIterable, Identifiable, Sendable {
    case single = "single"
    case double = "double"

    public var id: String { rawValue }

    public var columnCount: Int {
        switch self {
        case .single: return 1
        case .double: return 2
        }
    }

    public var displayName: String {
        switch self {
        case .single: return "单栏"
        case .double: return "双栏"
        }
    }
}

public enum PrintAnswerSpacePreset: String, CaseIterable, Identifiable, Sendable {
    case none = "none"
    case compact = "compact"
    case normal = "normal"
    case spacious = "spacious"

    public var id: String { rawValue }

    public var millimeters: Double {
        switch self {
        case .none: return 0
        case .compact: return 18
        case .normal: return 32
        case .spacious: return 52
        }
    }

    public var displayName: String {
        switch self {
        case .none: return "无"
        case .compact: return "紧凑"
        case .normal: return "标准"
        case .spacious: return "宽裕"
        }
    }
}

public enum PrintAnswerSpaceStyle: String, CaseIterable, Identifiable, Sendable {
    case dotted = "dotted"
    case blank = "blank"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .dotted: return "点阵横线"
        case .blank: return "纯白留白"
        }
    }
}

public enum PrintAnswerPosition: String, CaseIterable, Identifiable, Sendable {
    case hidden = "hidden"
    case inline = "inline"
    case end = "end"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .hidden: return "不显示"
        case .inline: return "题后解析"
        case .end: return "卷尾汇总"
        }
    }
}

public struct PrintLayoutConfig: Equatable, Sendable {
    public var paperSize: PrintPaperSize = .a4
    public var columnLayout: PrintColumnLayout = .single
    public var fontSizePt: Double = 9.5
    public var answerSpacePreset: PrintAnswerSpacePreset = .normal
    public var answerSpaceStyle: PrintAnswerSpaceStyle = .dotted
    public var usePerQuestionSpace: Bool = true
    public var answerPosition: PrintAnswerPosition = .end
    public var showUserNote: Bool = true
    public var docTitle: String = "错题巩固练习卷"

    public init() {}
}

// MARK: - Serializable Print Payload (matches FormulaIsland/print.html)

public struct PrintFigurePayload: Encodable, Sendable {
    public let dataUrl: String?
    public let smiles: String?
    public let renderMode: String?
    public let label: String?
}

public struct PrintQuestionPayload: Encodable, Sendable {
    public let id: String
    public let renderMode: String
    public let cropDataUrl: String?
    public let markdown: String
    public let figures: [String: PrintFigurePayload]
    public let subject: String
    public let tags: [String]
    public let spaceMm: Double
    public let userNote: String?
    public let aiAnalysis: String?
}

public struct PrintPreparedPayload: Encodable, Sendable {
    public let paperType: String
    public let columnCount: Int
    public let fontSizePt: Double
    public let defaultSpaceMm: Double
    public let spaceStyle: String
    public let answerPosition: String
    public let showUserNote: Bool
    public let docTitle: String
    public let metaText: String
    public let footerLeft: String
    public let questions: [PrintQuestionPayload]
}

// MARK: - Print Layout Engine

public enum PrintLayoutEngine {
    /// Locates the bundled offline `FormulaIsland/print.html` template.
    public static func printTemplateURL() -> URL? {
        Bundle.main.url(
            forResource: "print",
            withExtension: "html",
            subdirectory: "FormulaIsland"
        ) ?? Bundle.main.url(forResource: "print", withExtension: "html")
    }

    /// Builds a self-contained JSON payload embedding question crops and figures as safe base64 raster `data:` URIs.
    public static func buildPayload(
        questions: [MistakeQuestion],
        folders: [FolderItem],
        config: PrintLayoutConfig,
        blobReader: (String) -> Data?
    ) -> PrintPreparedPayload {
        let trimmedTitle = config.docTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveTitle = trimmedTitle.isEmpty ? "错题巩固练习卷" : trimmedTitle

        let uniqueSubjects = Set(
            questions
                .map { $0.subject.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
        let uniqueFolderIds = Set(questions.compactMap { $0.folderId })
        var metaParts: [String] = []
        if uniqueFolderIds.count == 1,
           let fid = uniqueFolderIds.first,
           let folderName = folders.first(where: { $0.id == fid })?.name,
           !folderName.isEmpty {
            metaParts.append(folderName)
        }
        if uniqueSubjects.count == 1, let subject = uniqueSubjects.first {
            metaParts.append(subject)
        }
        metaParts.append("共 \(questions.count) 题")
        metaParts.append(formattedTodayDate())
        let metaText = metaParts.joined(separator: "  ·  ")

        let preparedQuestions: [PrintQuestionPayload] = questions.map { q in
            let cropDataUrl: String?
            if q.renderMode == .cropOnly {
                let candidateKey = q.croppedQuestionBlobKey ?? q.sourceBlobKey
                cropDataUrl = safeRasterDataURL(forKey: candidateKey, blobReader: blobReader)
            } else {
                cropDataUrl = nil
            }

            var figureMap: [String: PrintFigurePayload] = [:]
            for (idx, fig) in q.figures.enumerated() {
                let label = q.figures.count > 1 ? "配图 \(idx + 1)" : "题目配图"
                if fig.renderMode == .vector,
                   let smiles = fig.smiles?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !smiles.isEmpty {
                    figureMap[fig.id] = PrintFigurePayload(
                        dataUrl: nil,
                        smiles: smiles,
                        renderMode: "vector",
                        label: label
                    )
                } else {
                    let dataUrl = safeRasterDataURL(forKey: fig.blobKey, blobReader: blobReader)
                    figureMap[fig.id] = PrintFigurePayload(
                        dataUrl: dataUrl,
                        smiles: nil,
                        renderMode: "image",
                        label: label
                    )
                }
            }

            let resolvedSpaceMm: Double
            if config.usePerQuestionSpace, q.answerSpaceMm.isFinite, q.answerSpaceMm > 0 {
                resolvedSpaceMm = min(max(q.answerSpaceMm, 0), 100)
            } else {
                resolvedSpaceMm = config.answerSpacePreset.millimeters
            }

            return PrintQuestionPayload(
                id: q.id,
                renderMode: q.renderMode == .cropOnly ? "crop_only" : "hybrid",
                cropDataUrl: cropDataUrl,
                markdown: q.markdownContent,
                figures: figureMap,
                subject: q.subject,
                tags: Array(q.tags.prefix(3)),
                spaceMm: resolvedSpaceMm,
                userNote: q.userNote,
                aiAnalysis: q.aiAnalysis
            )
        }

        return PrintPreparedPayload(
            paperType: config.paperSize.rawValue,
            columnCount: config.columnLayout.columnCount,
            fontSizePt: min(max(config.fontSizePt, 7.5), 12.5),
            defaultSpaceMm: config.answerSpacePreset.millimeters,
            spaceStyle: config.answerSpaceStyle.rawValue,
            answerPosition: config.answerPosition.rawValue,
            showUserNote: config.showUserNote,
            docTitle: effectiveTitle,
            metaText: metaText,
            footerLeft: effectiveTitle,
            questions: preparedQuestions
        )
    }

    public static func encodePayloadJSON(_ payload: PrintPreparedPayload) -> String? {
        let encoder = JSONEncoder()
        guard let data = try? encoder.encode(payload) else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    /// Fast deterministic page estimate shown before `WKWebView` completes exact DOM measurement.
    public static func estimatePageCount(
        questions: [MistakeQuestion],
        config: PrintLayoutConfig
    ) -> Int {
        guard !questions.isEmpty else { return 0 }
        let usableH = config.paperSize.heightMm - config.paperSize.marginMm * 2.0 - 14.0
        let colCount = Double(config.columnLayout.columnCount)
        let fontScale = config.fontSizePt / 9.5

        var totalQuestionMm = 0.0
        var totalAnswerMm = 0.0
        for q in questions {
            let textLines = max(2.0, Double(q.markdownContent.count) / (colCount == 2 ? 22.0 : 44.0))
            let figureMm = Double(q.figures.count) * 32.0
            let spaceMm = (config.usePerQuestionSpace && q.answerSpaceMm > 0)
                ? q.answerSpaceMm
                : config.answerSpacePreset.millimeters
            let cropMm = q.renderMode == .cropOnly ? 55.0 : 0.0
            let inlineAnalysisMm: Double
            if config.answerPosition == .inline, let analysis = q.aiAnalysis, !analysis.isEmpty {
                inlineAnalysisMm = max(16.0, Double(analysis.count) / (colCount == 2 ? 26.0 : 52.0) * 5.2 * fontScale)
            } else {
                inlineAnalysisMm = 0
            }
            totalQuestionMm += max(cropMm, textLines * 5.4 * fontScale + figureMm) + 12.0 + spaceMm + inlineAnalysisMm

            if config.answerPosition == .end, let analysis = q.aiAnalysis, !analysis.isEmpty {
                let aLines = max(2.0, Double(analysis.count) / (colCount == 2 ? 26.0 : 52.0))
                totalAnswerMm += aLines * 5.2 * fontScale + 12.0
            }
        }

        let effectiveColCap = usableH * colCount
        let qPages = max(1, Int(ceil((totalQuestionMm + 24.0) / effectiveColCap)))
        let aPages = totalAnswerMm > 0 ? max(1, Int(ceil((totalAnswerMm + 16.0) / effectiveColCap))) : 0
        return qPages + aPages
    }

    /// Reads a blob and converts it to a strict raster `data:image/...;base64,...` URI.
    /// Explicitly rejects SVG/HTML/XML payloads to prevent XSS or rendering anomalies.
    public static func safeRasterDataURL(
        forKey key: String,
        blobReader: (String) -> Data?
    ) -> String? {
        guard !key.isEmpty, let bytes = blobReader(key), !bytes.isEmpty else {
            return nil
        }
        guard let mime = sniffSafeRasterMimeType(bytes) else {
            return nil
        }
        return "data:\(mime);base64,\(bytes.base64EncodedString())"
    }

    private static func sniffSafeRasterMimeType(_ data: Data) -> String? {
        let count = data.count
        guard count >= 3 else { return nil }
        let prefix = Array(data.prefix(16))

        // Reject HTML/SVG/XML prefixes
        let headString = String(bytes: data.prefix(min(count, 128)), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if headString.hasPrefix("<svg") || headString.hasPrefix("<?xml")
            || headString.hasPrefix("<!doctype") || headString.hasPrefix("<html")
            || headString.hasPrefix("<script") {
            return nil
        }

        // PNG
        if data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            return "image/png"
        }
        // JPEG
        if data.starts(with: [0xFF, 0xD8, 0xFF]) {
            return "image/jpeg"
        }
        // WebP
        if count >= 12
            && data.starts(with: Array("RIFF".utf8))
            && Array(prefix[8...11]) == Array("WEBP".utf8) {
            return "image/webp"
        }
        // GIF
        if count >= 6 {
            if data.starts(with: Array("GIF87a".utf8)) || data.starts(with: Array("GIF89a".utf8)) {
                return "image/gif"
            }
        }
        // BMP with valid DIB header size
        if count >= 18 && prefix[0] == 0x42 && prefix[1] == 0x4D {
            let dibSize = data.withUnsafeBytes { raw -> UInt32 in
                let b0 = UInt32(raw[14])
                let b1 = UInt32(raw[15]) << 8
                let b2 = UInt32(raw[16]) << 16
                let b3 = UInt32(raw[17]) << 24
                return b0 | b1 | b2 | b3
            }
            if [12, 40, 52, 56, 108, 124].contains(dibSize) {
                return "image/bmp"
            }
            return nil
        }
        // HEIC / HEIF / AVIF
        if count >= 12 && Array(prefix[4...7]) == Array("ftyp".utf8) {
            let brand = String(bytes: prefix[8...11], encoding: .ascii)?.lowercased() ?? ""
            if brand.hasPrefix("avif") || brand.hasPrefix("avis") {
                return "image/avif"
            }
            let heicBrands = ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]
            if heicBrands.contains(where: { brand.hasPrefix($0) }) {
                return "image/heic"
            }
        }
        return nil
    }

    private static func formattedTodayDate() -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: Date())
    }
}
