import SwiftUI
import UIKit

/// 120Hz native SwiftUI `Canvas` vector stroke eraser for removing handwritten answers/marks.
/// Supports undo/redo, pinch-zoom & pan, press-to-compare original image, and clean PNG export.
struct MaskEraserView: View {
    let page: CaptureDraftPage
    let onExportPNG: (Data) -> Void

    @Environment(\.dismiss) private var dismiss

    @State private var originalImage: UIImage?
    @State private var strokes: [EraserStroke] = []
    @State private var redoStack: [EraserStroke] = []
    @State private var activeStroke: EraserStroke?
    @State private var brushWidthNormalized: CGFloat = 0.028
    @State private var isComparingOriginal: Bool = false
    @State private var isPanMode: Bool = false

    // Zoom & pan transform state
    @State private var zoomScale: CGFloat = 1.0
    @State private var lastZoomScale: CGFloat = 1.0
    @State private var panOffset: CGSize = .zero
    @State private var lastPanOffset: CGSize = .zero
    @State private var isExporting: Bool = false

    private struct EraserStroke: Identifiable {
        let id = UUID()
        var points: [CGPoint] // Normalized [0..1] in image space
        var widthNormalized: CGFloat
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                GeometryReader { geo in
                    ZStack {
                        Color.black.opacity(0.92).ignoresSafeArea()

                        if let image = originalImage {
                            let baseFrame = Self.aspectFitRect(imageSize: image.size, containerSize: geo.size)

                            ZStack {
                                Image(uiImage: image)
                                    .resizable()
                                    .aspectRatio(contentMode: .fit)
                                    .frame(width: baseFrame.width, height: baseFrame.height)

                                if !isComparingOriginal {
                                    Canvas { context, size in
                                        let allStrokes = activeStroke.map { strokes + [$0] } ?? strokes
                                        for stroke in allStrokes {
                                            let path = Self.buildSmoothPath(points: stroke.points, size: size)
                                            let pxWidth = max(4, stroke.widthNormalized * min(size.width, size.height))
                                            context.stroke(
                                                path,
                                                with: .color(.white),
                                                style: StrokeStyle(
                                                    lineWidth: pxWidth,
                                                    lineCap: .round,
                                                    lineJoin: .round
                                                )
                                            )
                                        }
                                    }
                                    .frame(width: baseFrame.width, height: baseFrame.height)
                                    .allowsHitTesting(false)
                                }
                            }
                            .scaleEffect(zoomScale)
                            .offset(panOffset)
                            .frame(width: geo.size.width, height: geo.size.height)
                            .clipped()
                            .contentShape(Rectangle())
                            .gesture(canvasGesture(containerSize: geo.size, baseFrame: baseFrame))
                            .simultaneousGesture(magnificationGesture)

                            if isComparingOriginal {
                                VStack {
                                    Text("原图对比中")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(Capsule().fill(Color.black.opacity(0.65)))
                                        .padding(.top, 12)
                                    Spacer()
                                }
                                .allowsHitTesting(false)
                            }
                        } else {
                            ProgressView()
                                .tint(.white)
                        }
                    }
                }

                controlBar
            }
            .navigationTitle("手写擦除")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        exportCleanedImage()
                    } label: {
                        if isExporting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("应用").fontWeight(.semibold)
                        }
                    }
                    .disabled(originalImage == nil || isExporting)
                }
            }
            .task {
                originalImage = CaptureDraftStore.shared.loadOriginalImage(for: page)
                    ?? CaptureDraftStore.shared.loadImage(for: page)
            }
        }
    }

    private var controlBar: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                Image(systemName: "circle.fill")
                    .font(.system(size: 8))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
                Slider(value: $brushWidthNormalized, in: 0.010...0.075)
                    .tint(QuietGlassColors.accentBlue)
                Image(systemName: "circle.fill")
                    .font(.system(size: 20))
                    .foregroundStyle(QuietGlassColors.inkSecondary)
            }

            HStack(spacing: 10) {
                // Undo
                Button {
                    guard let last = strokes.popLast() else { return }
                    redoStack.append(last)
                } label: {
                    Image(systemName: "arrow.uturn.backward")
                        .frame(width: 44, height: 42)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
                .foregroundStyle(strokes.isEmpty ? QuietGlassColors.inkSecondary.opacity(0.45) : QuietGlassColors.inkPrimary)
                .disabled(strokes.isEmpty)

                // Redo
                Button {
                    guard let restored = redoStack.popLast() else { return }
                    strokes.append(restored)
                } label: {
                    Image(systemName: "arrow.uturn.forward")
                        .frame(width: 44, height: 42)
                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(QuietGlassColors.noteSurface))
                }
                .foregroundStyle(redoStack.isEmpty ? QuietGlassColors.inkSecondary.opacity(0.45) : QuietGlassColors.inkPrimary)
                .disabled(redoStack.isEmpty)

                // Pan / Draw mode toggle
                Button {
                    isPanMode.toggle()
                } label: {
                    Label(isPanMode ? "拖动" : "擦除", systemImage: isPanMode ? "hand.draw" : "eraser")
                        .font(.system(size: 13, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: 42)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(isPanMode ? QuietGlassColors.accentBlue : QuietGlassColors.noteSurface)
                        )
                        .foregroundStyle(isPanMode ? Color.white : QuietGlassColors.inkPrimary)
                }
                .buttonStyle(.plain)

                // Press-and-hold compare original
                Label("对比", systemImage: "eye")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(width: 78, height: 42)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(isComparingOriginal ? QuietGlassColors.accentBlueSoft : QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(isComparingOriginal ? QuietGlassColors.accentBlue : QuietGlassColors.inkPrimary)
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { _ in isComparingOriginal = true }
                            .onEnded { _ in isComparingOriginal = false }
                    )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(QuietGlassColors.cardBackground)
        .overlay(alignment: .top) {
            Rectangle().fill(QuietGlassColors.hairline).frame(height: 0.75)
        }
    }

    // MARK: - Gestures

    private func canvasGesture(containerSize: CGSize, baseFrame: CGRect) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                if isPanMode {
                    panOffset = CGSize(
                        width: lastPanOffset.width + value.translation.width,
                        height: lastPanOffset.height + value.translation.height
                    )
                    return
                }

                let normalized = Self.mapToNormalizedImagePoint(
                    location: value.location,
                    containerSize: containerSize,
                    baseFrame: baseFrame,
                    zoom: zoomScale,
                    pan: panOffset
                )
                guard let pt = normalized else { return }
                if var current = activeStroke {
                    current.points.append(pt)
                    activeStroke = current
                } else {
                    activeStroke = EraserStroke(points: [pt], widthNormalized: brushWidthNormalized)
                }
            }
            .onEnded { _ in
                if isPanMode {
                    lastPanOffset = panOffset
                    return
                }
                if let completed = activeStroke {
                    strokes.append(completed)
                    redoStack.removeAll()
                    activeStroke = nil
                }
            }
    }

    private var magnificationGesture: some Gesture {
        MagnificationGesture()
            .onChanged { value in
                let proposed = lastZoomScale * value
                zoomScale = min(max(proposed, 1.0), 5.0)
            }
            .onEnded { _ in
                lastZoomScale = zoomScale
                if zoomScale <= 1.02 {
                    withAnimation(.spring(duration: 0.25)) {
                        zoomScale = 1.0
                        lastZoomScale = 1.0
                        panOffset = .zero
                        lastPanOffset = .zero
                    }
                }
            }
    }

    // MARK: - PNG Export

    private func exportCleanedImage() {
        guard let image = originalImage else { return }
        isExporting = true
        let currentStrokes = strokes

        Task.detached(priority: .userInitiated) {
            let size = image.size
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1.0
            let renderer = UIGraphicsImageRenderer(size: size, format: format)
            let output = renderer.image { ctx in
                image.draw(in: CGRect(origin: .zero, size: size))
                let cg = ctx.cgContext
                cg.setStrokeColor(UIColor.white.cgColor)
                cg.setLineCap(.round)
                cg.setLineJoin(.round)

                for stroke in currentStrokes {
                    let swiftPath = Self.buildSmoothPath(points: stroke.points, size: size)
                    cg.setLineWidth(max(4, stroke.widthNormalized * min(size.width, size.height)))
                    cg.addPath(swiftPath.cgPath)
                    cg.strokePath()
                }
            }
            let png = output.pngData()
            await MainActor.run {
                isExporting = false
                if let png {
                    onExportPNG(png)
                }
                dismiss()
            }
        }
    }

    // MARK: - Geometry Helpers

    private nonisolated static func buildSmoothPath(points: [CGPoint], size: CGSize) -> Path {
        var path = Path()
        guard let first = points.first else { return path }
        let start = CGPoint(x: first.x * size.width, y: first.y * size.height)
        path.move(to: start)

        if points.count == 1 {
            path.addLine(to: CGPoint(x: start.x + 0.5, y: start.y + 0.5))
            return path
        }

        for idx in 1..<points.count {
            let prev = CGPoint(x: points[idx - 1].x * size.width, y: points[idx - 1].y * size.height)
            let curr = CGPoint(x: points[idx].x * size.width, y: points[idx].y * size.height)
            let mid = CGPoint(x: (prev.x + curr.x) * 0.5, y: (prev.y + curr.y) * 0.5)
            path.addQuadCurve(to: mid, control: prev)
        }
        if let last = points.last {
            path.addLine(to: CGPoint(x: last.x * size.width, y: last.y * size.height))
        }
        return path
    }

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

    private static func mapToNormalizedImagePoint(
        location: CGPoint,
        containerSize: CGSize,
        baseFrame: CGRect,
        zoom: CGFloat,
        pan: CGSize
    ) -> CGPoint? {
        let cx = containerSize.width * 0.5
        let cy = containerSize.height * 0.5
        let unscaledX = (location.x - pan.width - cx) / max(0.01, zoom) + cx
        let unscaledY = (location.y - pan.height - cy) / max(0.01, zoom) + cy
        let nx = (unscaledX - baseFrame.minX) / max(1, baseFrame.width)
        let ny = (unscaledY - baseFrame.minY) / max(1, baseFrame.height)
        guard nx >= -0.05 && nx <= 1.05 && ny >= -0.05 && ny <= 1.05 else { return nil }
        return CGPoint(x: min(max(nx, 0), 1), y: min(max(ny, 0), 1))
    }
}
