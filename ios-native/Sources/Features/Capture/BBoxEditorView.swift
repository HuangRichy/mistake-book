import SwiftUI
import UIKit

/// 120Hz native SwiftUI `Canvas` bounding box editor for exam page segmentation.
/// Defaults to displaying ALL detected questions on the page, with a compact toggle
/// to auto-select circled/marked mistakes using red/blue pen ink detection.
struct BBoxEditorView: View {
    let page: CaptureDraftPage
    let onSave: ([CodableDraftQuestion]) -> Void
    let onOpenMaskEraser: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var questions: [CodableDraftQuestion]
    @State private var pageImage: UIImage?
    @State private var isDrawMode: Bool = false
    @State private var activeDrag: ActiveDragState?
    @State private var drawPreviewRect: CGRect?
    @State private var statusBanner: String?

    private enum DragHandle {
        case move
        case topLeft
        case topRight
        case bottomLeft
        case bottomRight
    }

    private struct ActiveDragState {
        let index: Int
        let handle: DragHandle
        let initialBox: CodableBBox
    }

    init(
        page: CaptureDraftPage,
        onSave: @escaping ([CodableDraftQuestion]) -> Void,
        onOpenMaskEraser: @escaping () -> Void
    ) {
        self.page = page
        self.onSave = onSave
        self.onOpenMaskEraser = onOpenMaskEraser
        _questions = State(initialValue: page.questions)
    }

    private var selectedCount: Int {
        questions.filter(\.selected).count
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                compactActionStrip

                GeometryReader { geo in
                    ZStack {
                        QuietGlassColors.pageBackground

                        if let image = pageImage {
                            let imageFrame = Self.aspectFitRect(
                                imageSize: image.size,
                                containerSize: geo.size
                            )

                            Image(uiImage: image)
                                .resizable()
                                .aspectRatio(contentMode: .fit)
                                .frame(width: imageFrame.width, height: imageFrame.height)
                                .position(x: imageFrame.midX, y: imageFrame.midY)

                            // 120Hz Canvas overlay drawing all boxes, selection fills, labels, and corner handles.
                            Canvas { context, _ in
                                let accent = colorScheme == .dark
                                    ? Color(red: 0.231, green: 0.510, blue: 0.965) // #3B82F6
                                    : Color(red: 0.102, green: 0.427, blue: 1.000) // #1A6DFF
                                let markedTint = Color.orange

                                for (idx, q) in questions.enumerated() {
                                    let rect = Self.screenRect(from: q.questionBBox, in: imageFrame)
                                    let strokeColor: Color = q.selected ? accent : (q.isMarked ? markedTint : Color.gray.opacity(0.65))
                                    let fillColor: Color = q.selected
                                        ? accent.opacity(0.14)
                                        : (q.isMarked ? markedTint.opacity(0.08) : Color.black.opacity(0.04))

                                    let path = Path(roundedRect: rect, cornerRadius: 6, style: .continuous)
                                    context.fill(path, with: .color(fillColor))
                                    context.stroke(
                                        path,
                                        with: .color(strokeColor),
                                        style: StrokeStyle(
                                            lineWidth: q.selected ? 2.4 : 1.4,
                                            dash: q.selected ? [] : [5, 4]
                                        )
                                    )

                                    // Compact index badge at top-left
                                    let badgeText = q.label ?? "\(idx + 1)"
                                    let markSuffix = q.isMarked ? " ·" : ""
                                    let pillWidth = CGFloat(max(24, (badgeText.count + markSuffix.count) * 10 + 12))
                                    let pillRect = CGRect(
                                        x: rect.minX,
                                        y: max(imageFrame.minY, rect.minY - 22),
                                        width: pillWidth,
                                        height: 20
                                    )
                                    context.fill(
                                        Path(roundedRect: pillRect, cornerRadius: 6, style: .continuous),
                                        with: .color(strokeColor)
                                    )
                                    context.draw(
                                        Text("\(badgeText)\(markSuffix)")
                                            .font(.system(size: 11, weight: .bold))
                                            .foregroundColor(.white),
                                        at: CGPoint(x: pillRect.midX, y: pillRect.midY)
                                    )

                                    // Corner resize handles on selected boxes
                                    if q.selected && !isDrawMode {
                                        let corners = [
                                            CGPoint(x: rect.minX, y: rect.minY),
                                            CGPoint(x: rect.maxX, y: rect.minY),
                                            CGPoint(x: rect.minX, y: rect.maxY),
                                            CGPoint(x: rect.maxX, y: rect.maxY),
                                        ]
                                        for pt in corners {
                                            let handleRect = CGRect(x: pt.x - 6, y: pt.y - 6, width: 12, height: 12)
                                            context.fill(Path(ellipseIn: handleRect), with: .color(.white))
                                            context.stroke(Path(ellipseIn: handleRect), with: .color(accent), lineWidth: 2.2)
                                        }
                                    }
                                }

                                if let preview = drawPreviewRect {
                                    let path = Path(roundedRect: preview, cornerRadius: 6, style: .continuous)
                                    context.fill(path, with: .color(accent.opacity(0.18)))
                                    context.stroke(
                                        path,
                                        with: .color(accent),
                                        style: StrokeStyle(lineWidth: 2, dash: [6, 4])
                                    )
                                }
                            }
                            .allowsHitTesting(false)

                            // Transparent gesture receiver aligned to full canvas
                            Color.clear
                                .contentShape(Rectangle())
                                .gesture(canvasDragGesture(imageFrame: imageFrame))
                                .simultaneousGesture(
                                    SpatialTapGesture().onEnded { value in
                                        guard !isDrawMode else { return }
                                        toggleBox(at: value.location, imageFrame: imageFrame)
                                    }
                                )
                        } else {
                            ProgressView("正在加载页面…")
                        }
                    }
                }

                if let banner = statusBanner {
                    Text(banner)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity)
                        .background(QuietGlassColors.cardBackground)
                }

                bottomToolbar
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle("框选题目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        onSave(questions)
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .task {
                pageImage = CaptureDraftStore.shared.loadImage(for: page)
            }
        }
    }

    private var compactActionStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Button {
                    autoSelectMarked()
                } label: {
                    Label("自动选中圈画题", systemImage: "highlighter")
                        .font(.system(size: 13, weight: .semibold))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                        .foregroundStyle(QuietGlassColors.accentBlue)
                }
                .buttonStyle(.plain)

                Button {
                    for idx in questions.indices { questions[idx].selected = true }
                    statusBanner = "已全选 \(questions.count) 道题"
                } label: {
                    Text("全选(\(questions.count))")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(QuietGlassColors.noteSurface))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                }
                .buttonStyle(.plain)

                Button {
                    for idx in questions.indices { questions[idx].selected = false }
                    statusBanner = "已清空选中"
                } label: {
                    Text("清空")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(QuietGlassColors.noteSurface))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
                .buttonStyle(.plain)

                Button(action: onOpenMaskEraser) {
                    Label("手写擦除", systemImage: "eraser")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(QuietGlassColors.noteSurface))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
        .background(QuietGlassColors.cardBackground)
        .overlay(alignment: .bottom) {
            Rectangle().fill(QuietGlassColors.hairline).frame(height: 0.75)
        }
    }

    private var bottomToolbar: some View {
        HStack(spacing: 12) {
            Button {
                isDrawMode.toggle()
                statusBanner = isDrawMode ? "在图片上拖拽即可新增题框" : "点击切换选中，拖拽四角调整大小"
            } label: {
                Label(isDrawMode ? "退出画框" : "新增框", systemImage: isDrawMode ? "hand.tap" : "plus.rectangle.on.rectangle")
                    .font(.system(size: 14, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(isDrawMode ? QuietGlassColors.accentBlue : QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(isDrawMode ? Color.white : QuietGlassColors.inkPrimary)
            }
            .buttonStyle(.plain)

            Button {
                mergeSelectedBoxes()
            } label: {
                Label("合并(\(selectedCount))", systemImage: "rectangle.compress.vertical")
                    .font(.system(size: 14, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(selectedCount >= 2 ? QuietGlassColors.accentBlueSoft : QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(selectedCount >= 2 ? QuietGlassColors.accentBlue : QuietGlassColors.inkSecondary)
            }
            .buttonStyle(.plain)
            .disabled(selectedCount < 2)

            Button {
                questions.removeAll(where: \.selected)
                statusBanner = "已移除选中题框"
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 48, height: 44)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(selectedCount > 0 ? QuietGlassColors.dangerSoft : QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(selectedCount > 0 ? QuietGlassColors.danger : QuietGlassColors.inkSecondary)
            }
            .buttonStyle(.plain)
            .disabled(selectedCount == 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(QuietGlassColors.cardBackground)
        .overlay(alignment: .top) {
            Rectangle().fill(QuietGlassColors.hairline).frame(height: 0.75)
        }
    }

    // MARK: - Interactions

    private func toggleBox(at location: CGPoint, imageFrame: CGRect) {
        // Check topmost (smallest area) box first.
        let candidates = questions.enumerated().compactMap { idx, q -> (Int, CGFloat)? in
            let rect = Self.screenRect(from: q.questionBBox, in: imageFrame)
            guard rect.insetBy(dx: -8, dy: -8).contains(location) else { return nil }
            return (idx, rect.width * rect.height)
        }.sorted { $0.1 < $1.1 }

        if let hit = candidates.first {
            questions[hit.0].selected.toggle()
            statusBanner = "已选中 \(selectedCount) / \(questions.count) 题"
        }
    }

    private func canvasDragGesture(imageFrame: CGRect) -> some Gesture {
        DragGesture(minimumDistance: 4)
            .onChanged { value in
                if isDrawMode {
                    let start = Self.clampPoint(value.startLocation, to: imageFrame)
                    let current = Self.clampPoint(value.location, to: imageFrame)
                    drawPreviewRect = CGRect(
                        x: min(start.x, current.x),
                        y: min(start.y, current.y),
                        width: abs(current.x - start.x),
                        height: abs(current.y - start.y)
                    )
                    return
                }

                if activeDrag == nil {
                    activeDrag = hitTestDragHandle(at: value.startLocation, imageFrame: imageFrame)
                }
                guard let drag = activeDrag, drag.index < questions.count else { return }

                let dxNorm = Int32(((value.translation.width / max(1, imageFrame.width)) * 1000.0).rounded())
                let dyNorm = Int32(((value.translation.height / max(1, imageFrame.height)) * 1000.0).rounded())
                let minSpan: Int32 = 25

                var box = drag.initialBox
                switch drag.handle {
                case .move:
                    let w = box.xmax - box.xmin
                    let h = box.ymax - box.ymin
                    let newXMin = min(max(0, box.xmin + dxNorm), 1000 - w)
                    let newYMin = min(max(0, box.ymin + dyNorm), 1000 - h)
                    box.xmin = newXMin
                    box.ymin = newYMin
                    box.xmax = newXMin + w
                    box.ymax = newYMin + h
                case .topLeft:
                    box.xmin = min(max(0, box.xmin + dxNorm), box.xmax - minSpan)
                    box.ymin = min(max(0, box.ymin + dyNorm), box.ymax - minSpan)
                case .topRight:
                    box.xmax = max(min(1000, box.xmax + dxNorm), box.xmin + minSpan)
                    box.ymin = min(max(0, box.ymin + dyNorm), box.ymax - minSpan)
                case .bottomLeft:
                    box.xmin = min(max(0, box.xmin + dxNorm), box.xmax - minSpan)
                    box.ymax = max(min(1000, box.ymax + dyNorm), box.ymin + minSpan)
                case .bottomRight:
                    box.xmax = max(min(1000, box.xmax + dxNorm), box.xmin + minSpan)
                    box.ymax = max(min(1000, box.ymax + dyNorm), box.ymin + minSpan)
                }
                questions[drag.index].questionBBox = box
            }
            .onEnded { _ in
                if isDrawMode, let preview = drawPreviewRect {
                    drawPreviewRect = nil
                    if preview.width >= 18 && preview.height >= 14 {
                        let newBBox = Self.normalizedBBox(from: preview, in: imageFrame)
                        let newQuestion = CodableDraftQuestion(
                            label: "\(questions.count + 1)",
                            questionBBox: newBBox,
                            selected: true
                        )
                        questions.append(newQuestion)
                        statusBanner = "已新增题框（共 \(questions.count) 题）"
                    }
                    isDrawMode = false
                }
                activeDrag = nil
            }
    }

    private func hitTestDragHandle(at point: CGPoint, imageFrame: CGRect) -> ActiveDragState? {
        let hitRadius: CGFloat = 24
        for (idx, q) in questions.enumerated().reversed() where q.selected {
            let rect = Self.screenRect(from: q.questionBBox, in: imageFrame)
            let handles: [(DragHandle, CGPoint)] = [
                (.topLeft, CGPoint(x: rect.minX, y: rect.minY)),
                (.topRight, CGPoint(x: rect.maxX, y: rect.minY)),
                (.bottomLeft, CGPoint(x: rect.minX, y: rect.maxY)),
                (.bottomRight, CGPoint(x: rect.maxX, y: rect.maxY)),
            ]
            for (handle, corner) in handles {
                if hypot(point.x - corner.x, point.y - corner.y) <= hitRadius {
                    return ActiveDragState(index: idx, handle: handle, initialBox: q.questionBBox)
                }
            }
            if rect.contains(point) {
                return ActiveDragState(index: idx, handle: .move, initialBox: q.questionBBox)
            }
        }
        return nil
    }

    private func autoSelectMarked() {
        guard let cgImage = pageImage?.cgImage else { return }
        var markedCount = 0
        for idx in questions.indices {
            let detection = ONNXLayoutEngine.detectInkMarks(in: cgImage, box: questions[idx].questionBBox.bbox)
            questions[idx].isMarked = detection.isMarked
            questions[idx].markReason = detection.reason
            questions[idx].selected = detection.isMarked
            if detection.isMarked { markedCount += 1 }
        }
        statusBanner = markedCount > 0
            ? "已自动选中 \(markedCount) 道圈画/红蓝笔标记题"
            : "未检测到明显圈画标记，请手动勾选"
    }

    private func mergeSelectedBoxes() {
        let selectedIds = questions.filter(\.selected).map(\.tempId)
        guard selectedIds.count >= 2 else { return }
        let draftInputs = questions.map(\.draftQuestion)
        if let merged = MistakeCoreService.shared.mergeQuestions(draftInputs, selectedTempIds: selectedIds) {
            let idSet = Set(selectedIds)
            var remaining = questions.filter { !idSet.contains($0.tempId) }
            remaining.append(CodableDraftQuestion(merged))
            remaining.sort { lhs, rhs in
                if abs(lhs.questionBBox.ymin - rhs.questionBBox.ymin) > 18 {
                    return lhs.questionBBox.ymin < rhs.questionBBox.ymin
                }
                return lhs.questionBBox.xmin < rhs.questionBBox.xmin
            }
            questions = remaining
            statusBanner = "已合并 \(selectedIds.count) 个题框"
        }
    }

    // MARK: - Geometry Helpers

    private static func aspectFitRect(imageSize: CGSize, containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, containerSize.width > 0, containerSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        return CGRect(
            x: (containerSize.width - w) * 0.5,
            y: (containerSize.height - h) * 0.5,
            width: w,
            height: h
        )
    }

    private static func screenRect(from box: CodableBBox, in imageFrame: CGRect) -> CGRect {
        let x = imageFrame.minX + CGFloat(box.xmin) / 1000.0 * imageFrame.width
        let y = imageFrame.minY + CGFloat(box.ymin) / 1000.0 * imageFrame.height
        let w = CGFloat(max(1, box.xmax - box.xmin)) / 1000.0 * imageFrame.width
        let h = CGFloat(max(1, box.ymax - box.ymin)) / 1000.0 * imageFrame.height
        return CGRect(x: x, y: y, width: w, height: h)
    }

    private static func normalizedBBox(from rect: CGRect, in imageFrame: CGRect) -> BBox {
        let xmin = Int32(((rect.minX - imageFrame.minX) / max(1, imageFrame.width) * 1000.0).rounded())
        let ymin = Int32(((rect.minY - imageFrame.minY) / max(1, imageFrame.height) * 1000.0).rounded())
        let xmax = Int32(((rect.maxX - imageFrame.minX) / max(1, imageFrame.width) * 1000.0).rounded())
        let ymax = Int32(((rect.maxY - imageFrame.minY) / max(1, imageFrame.height) * 1000.0).rounded())
        let clampedXMin = min(max(0, xmin), 999)
        let clampedYMin = min(max(0, ymin), 999)
        return BBox(
            ymin: clampedYMin,
            xmin: clampedXMin,
            ymax: max(clampedYMin + 1, min(1000, ymax)),
            xmax: max(clampedXMin + 1, min(1000, xmax))
        )
    }

    private static func clampPoint(_ point: CGPoint, to rect: CGRect) -> CGPoint {
        CGPoint(
            x: min(max(point.x, rect.minX), rect.maxX),
            y: min(max(point.y, rect.minY), rect.maxY)
        )
    }
}
