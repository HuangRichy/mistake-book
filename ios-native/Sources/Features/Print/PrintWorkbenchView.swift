import PDFKit
import SwiftUI
import UIKit

/// Quiet Glass print & vector PDF export workbench.
///
/// Exported contract: `init(questionIds: [String])`.
public struct PrintWorkbenchView: View {
    public let initialQuestionIds: [String]

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    private let coreService = MistakeCoreService.shared

    @State private var selectedIds: [String] = []
    @State private var config = PrintLayoutConfig()
    @State private var pdfData: Data?
    @State private var currentPage: Int = 1
    @State private var totalPages: Int = 0
    @State private var estimatedPages: Int = 0
    @State private var isRendering: Bool = false
    @State private var renderError: String?

    @State private var isSettingsPresented: Bool = false
    @State private var isQuestionPickerPresented: Bool = false
    @State private var shareFileURL: URL?
    @State private var isSharePresented: Bool = false

    @State private var renderTask: Task<Void, Never>?

    public init(questionIds: [String]) {
        self.initialQuestionIds = questionIds
    }

    private var selectedQuestions: [MistakeQuestion] {
        let lookup = Dictionary(uniqueKeysWithValues: coreService.questions.map { ($0.id, $0) })
        return selectedIds.compactMap { lookup[$0] }
    }

    private var badgePageCount: Int {
        totalPages > 0 ? totalPages : estimatedPages
    }

    public var body: some View {
        ZStack(alignment: .top) {
            previewBackground
                .ignoresSafeArea()

            // Main PDF Preview Canvas
            if selectedQuestions.isEmpty {
                emptyStateView
            } else if let pdfData {
                PDFPreviewView(
                    pdfData: pdfData,
                    backgroundColor: colorScheme == .dark
                        ? .black
                        : UIColor(red: 0.90, green: 0.92, blue: 0.95, alpha: 1.0)
                ) { page, count in
                    currentPage = page
                    totalPages = count
                }
                .ignoresSafeArea(edges: .bottom)
                .padding(.top, 64)
            } else {
                loadingCanvas
            }

            // Compact non-crowded circular glass top action bar
            topActionBar
                .padding(.horizontal, 14)
                .padding(.top, 8)

            // Non-blocking error toast
            if let renderError {
                VStack {
                    Spacer()
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(QuietGlassColors.amberBannerText)
                        Text(renderError)
                            .font(.footnote)
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .quietGlassSurface(cornerRadius: 16, interactive: false)
                    .padding(.horizontal, 18)
                    .padding(.bottom, 24)
                }
            }
        }
        .toolbar(.hidden, for: .tabBar)
        .onAppear {
            if selectedIds.isEmpty {
                let validExisting = Set(coreService.questions.map(\.id))
                let seeded = initialQuestionIds.filter { validExisting.contains($0) }
                selectedIds = seeded.isEmpty ? coreService.questions.map(\.id) : seeded
            }
            scheduleRender(immediate: true)
        }
        .onDisappear {
            renderTask?.cancel()
            cleanupShareTempFile()
        }
        .onChange(of: config) { _, _ in
            scheduleRender(immediate: false)
        }
        .onChange(of: selectedIds) { _, _ in
            scheduleRender(immediate: false)
        }
        .sheet(isPresented: $isSettingsPresented) {
            PrintSettingsSheet(config: $config)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $isQuestionPickerPresented) {
            PrintQuestionSelectionSheet(
                allQuestions: coreService.questions,
                selectedIds: $selectedIds
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $isSharePresented, onDismiss: {
            cleanupShareTempFile()
        }) {
            if let shareFileURL {
                ShareSheetController(activityItems: [shareFileURL])
                    .ignoresSafeArea()
            }
        }
    }

    private var previewBackground: Color {
        colorScheme == .dark ? .black : Color(red: 0.90, green: 0.92, blue: 0.95)
    }

    // MARK: - Top Circular Glass Bar

    private var topActionBar: some View {
        HStack(spacing: 10) {
            circularGlassButton(
                systemName: "xmark",
                accessibilityLabel: "关闭预览"
            ) {
                dismiss()
            }

            Spacer(minLength: 8)

            // Live page count pill
            HStack(spacing: 6) {
                if isRendering {
                    ProgressView()
                        .controlSize(.mini)
                }
                Text(pageBadgeLabel)
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .foregroundStyle(QuietGlassColors.inkPrimary)
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .quietGlassSurface(cornerRadius: 18, interactive: false)

            Spacer(minLength: 8)

            HStack(spacing: 8) {
                circularGlassButton(
                    systemName: "list.bullet",
                    accessibilityLabel: "选择与排序题目"
                ) {
                    isQuestionPickerPresented = true
                }

                circularGlassButton(
                    systemName: "slider.horizontal.3",
                    accessibilityLabel: "排版设置"
                ) {
                    isSettingsPresented = true
                }

                circularGlassButton(
                    systemName: "printer",
                    accessibilityLabel: "隔空打印",
                    isDisabled: pdfData == nil || isRendering
                ) {
                    presentAirPrint()
                }

                circularGlassButton(
                    systemName: "square.and.arrow.up",
                    accessibilityLabel: "导出 PDF",
                    isDisabled: pdfData == nil || isRendering
                ) {
                    exportAndSharePDF()
                }
            }
        }
    }

    private var pageBadgeLabel: String {
        if badgePageCount <= 0 {
            return "0 页"
        }
        if totalPages > 1 && currentPage >= 1 && currentPage <= totalPages {
            return "\(currentPage)/\(totalPages) 页"
        }
        return "\(badgePageCount) 页"
    }

    private func circularGlassButton(
        systemName: String,
        accessibilityLabel: String,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(
                    isDisabled ? QuietGlassColors.inkSecondary.opacity(0.5) : QuietGlassColors.inkPrimary
                )
                .frame(width: 40, height: 40)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .quietGlassSurface(cornerRadius: 20, interactive: true)
        .accessibilityLabel(accessibilityLabel)
    }

    // MARK: - Placeholder States

    private var emptyStateView: some View {
        VStack(spacing: 14) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 42, weight: .light))
                .foregroundStyle(QuietGlassColors.inkSecondary)
            Text("尚未选择要打印的题目")
                .font(.headline)
                .foregroundStyle(QuietGlassColors.inkPrimary)
            Text("点击右上角列表按钮勾选并排序题目")
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
            Button {
                isQuestionPickerPresented = true
            } label: {
                Text("选择题目")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .background(QuietGlassColors.accentBlue, in: Capsule())
            }
            .buttonStyle(.plain)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var loadingCanvas: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("正在排版矢量 PDF…")
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Rendering Pipeline

    private func scheduleRender(immediate: Bool) {
        renderTask?.cancel()
        let snapshotQuestions = selectedQuestions
        let snapshotFolders = coreService.folders
        let snapshotConfig = config

        estimatedPages = PrintLayoutEngine.estimatePageCount(
            questions: snapshotQuestions,
            config: snapshotConfig
        )

        guard !snapshotQuestions.isEmpty else {
            pdfData = nil
            totalPages = 0
            currentPage = 0
            renderError = nil
            isRendering = false
            return
        }

        renderTask = Task { @MainActor in
            if !immediate {
                try? await Task.sleep(nanoseconds: 280_000_000)
                if Task.isCancelled { return }
            }

            isRendering = true
            renderError = nil

            let payload = PrintLayoutEngine.buildPayload(
                questions: snapshotQuestions,
                folders: snapshotFolders,
                config: snapshotConfig,
                blobReader: { key in
                    coreService.readBlob(key: key)
                }
            )

            do {
                let exporter = VectorPdfExporter()
                let result = try await exporter.export(
                    payload: payload,
                    paperSize: snapshotConfig.paperSize
                )
                if Task.isCancelled { return }
                self.pdfData = result.pdfData
                self.totalPages = result.pageCount
                self.currentPage = min(max(1, self.currentPage), max(1, result.pageCount))
                self.isRendering = false
            } catch is CancellationError {
                // Superseded by a newer layout change
            } catch {
                if Task.isCancelled { return }
                self.renderError = error.localizedDescription
                self.isRendering = false
            }
        }
    }

    // MARK: - AirPrint & Share

    private func presentAirPrint() {
        guard let pdfData else { return }
        let printController = UIPrintInteractionController.shared
        let printInfo = UIPrintInfo(dictionary: nil)
        printInfo.outputType = .general
        printInfo.jobName = config.docTitle.isEmpty ? "错题巩固练习卷" : config.docTitle
        printController.printInfo = printInfo
        printController.printingItem = pdfData
        printController.present(animated: true, completionHandler: nil)
    }

    private func exportAndSharePDF() {
        guard let pdfData else { return }
        do {
            cleanupShareTempFile()
            let url = try VectorPdfExporter.writeTemporaryPDF(
                data: pdfData,
                suggestedTitle: config.docTitle
            )
            shareFileURL = url
            isSharePresented = true
        } catch {
            renderError = error.localizedDescription
        }
    }

    private func cleanupShareTempFile() {
        if let shareFileURL {
            try? FileManager.default.removeItem(at: shareFileURL)
            self.shareFileURL = nil
        }
    }
}

// MARK: - Settings Sheet

private struct PrintSettingsSheet: View {
    @Binding var config: PrintLayoutConfig
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("卷面抬头") {
                    TextField("请输入练习卷标题", text: $config.docTitle)
                }

                Section("纸张与分栏") {
                    Picker("纸张尺寸", selection: $config.paperSize) {
                        ForEach(PrintPaperSize.allCases) { size in
                            Text("\(size.displayName) (\(size.dimensionLabel))").tag(size)
                        }
                    }

                    Picker("栏数", selection: $config.columnLayout) {
                        ForEach(PrintColumnLayout.allCases) { layout in
                            Text(layout.displayName).tag(layout)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section("字号缩放") {
                    HStack {
                        Text("正文字号")
                        Spacer()
                        Text(String(format: "%.1f pt", config.fontSizePt))
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    }
                    Slider(value: $config.fontSizePt, in: 7.5...12.5, step: 0.5)
                        .tint(QuietGlassColors.accentBlue)
                }

                Section("作答留白") {
                    Picker("默认留白", selection: $config.answerSpacePreset) {
                        ForEach(PrintAnswerSpacePreset.allCases) { preset in
                            Text(preset.displayName).tag(preset)
                        }
                    }
                    .pickerStyle(.segmented)

                    Picker("留白样式", selection: $config.answerSpaceStyle) {
                        ForEach(PrintAnswerSpaceStyle.allCases) { style in
                            Text(style.displayName).tag(style)
                        }
                    }
                    .pickerStyle(.segmented)

                    Toggle("优先使用单题自定义留白", isOn: $config.usePerQuestionSpace)
                }

                Section("解析与笔记") {
                    Picker("解析位置", selection: $config.answerPosition) {
                        ForEach(PrintAnswerPosition.allCases) { pos in
                            Text(pos.displayName).tag(pos)
                        }
                    }
                    .pickerStyle(.segmented)

                    Toggle("显示用户笔记", isOn: $config.showUserNote)
                }
            }
            .navigationTitle("排版设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }
}

// MARK: - Question Selection & Drag-Reorder Sheet

private struct PrintQuestionSelectionSheet: View {
    let allQuestions: [MistakeQuestion]
    @Binding var selectedIds: [String]
    @Environment(\.dismiss) private var dismiss

    private var questionMap: [String: MistakeQuestion] {
        Dictionary(uniqueKeysWithValues: allQuestions.map { ($0.id, $0) })
    }

    private var unselectedQuestions: [MistakeQuestion] {
        let chosen = Set(selectedIds)
        return allQuestions.filter { !chosen.contains($0.id) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("已选题目（可拖动排序 · \(selectedIds.count)）") {
                    if selectedIds.isEmpty {
                        Text("暂未勾选题目")
                            .font(.subheadline)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                    } else {
                        ForEach(selectedIds, id: \.self) { id in
                            if let q = questionMap[id] {
                                HStack(spacing: 10) {
                                    Button {
                                        selectedIds.removeAll { $0 == id }
                                    } label: {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(QuietGlassColors.accentBlue)
                                            .font(.title3)
                                    }
                                    .buttonStyle(.plain)

                                    questionSummary(q)
                                }
                            }
                        }
                        .onMove { from, to in
                            selectedIds.move(fromOffsets: from, toOffset: to)
                        }
                        .deleteDisabled(true)
                    }
                }

                if !unselectedQuestions.isEmpty {
                    Section("题库其他题目（点击加入）") {
                        ForEach(unselectedQuestions, id: \.id) { q in
                            Button {
                                selectedIds.append(q.id)
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "circle")
                                        .foregroundStyle(QuietGlassColors.inkSecondary)
                                        .font(.title3)
                                    questionSummary(q)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                        .deleteDisabled(true)
                        .moveDisabled(true)
                    }
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("选择与排序")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(selectedIds.count == allQuestions.count ? "全不选" : "全选") {
                        if selectedIds.count == allQuestions.count {
                            selectedIds = []
                        } else {
                            selectedIds = allQuestions.map(\.id)
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
    }

    private func questionSummary(_ q: MistakeQuestion) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                if !q.subject.isEmpty {
                    Text(q.subject)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(QuietGlassColors.noteSurface, in: Capsule())
                }
                if !q.figures.isEmpty {
                    Label("\(q.figures.count)", systemImage: "photo")
                        .font(.caption2)
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
            }
            Text(previewSnippet(q.markdownContent))
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkPrimary)
                .lineLimit(2)
        }
    }

    private func previewSnippet(_ raw: String) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return collapsed.isEmpty ? "（纯图片题目）" : collapsed
    }
}

// MARK: - UIActivityViewController Wrapper

private struct ShareSheetController: UIViewControllerRepresentable {
    let activityItems: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(
            activityItems: activityItems,
            applicationActivities: nil
        )
        if let popover = controller.popoverPresentationController,
           let windowScene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene,
           let rootView = windowScene.windows.first(where: { $0.isKeyWindow })?.rootViewController?.view {
            popover.sourceView = rootView
            popover.sourceRect = CGRect(x: rootView.bounds.midX, y: rootView.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
