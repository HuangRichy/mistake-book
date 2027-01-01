import PhotosUI
import SwiftUI
import UIKit

/// Main Capture tab root view (`拍题`).
/// Zero-arg `init()` exported to `RootTabView`. NO top-right `⋮` button.
struct CaptureWorkbenchView: View {
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.colorScheme) private var colorScheme

    @State private var draftStore = CaptureDraftStore.shared
    @State private var coordinator = CapturePipelineCoordinator()
    @State private var showingDraftWorkspace: Bool = false
    @State private var selectedPhotoItems: [PhotosPickerItem] = []

    @State private var isScannerPresented: Bool = false
    @State private var scannerAlertMessage: String?
    @State private var editingBBoxPage: CaptureDraftPage?
    @State private var erasingPage: CaptureDraftPage?
    @State private var isReviewPresented: Bool = false
    @State private var isEditingQueueOrder: Bool = false

    init() {}

    private var missingApiKey: Bool {
        !CaptureVlmPreferences.hasAnyApiKey
    }

    var body: some View {
        NavigationStack {
            Group {
                if !showingDraftWorkspace || draftStore.pages.isEmpty {
                    CaptureEmptyStateView(
                        missingApiKey: missingApiKey,
                        draftCount: draftStore.pages.count,
                        isImporting: draftStore.isImporting,
                        importProgressText: draftStore.importProgressText,
                        selectedPhotoItems: $selectedPhotoItems,
                        onTapConfigureApiKey: {
                            router.openSettings(section: .aiModels)
                        },
                        onTapCamera: launchScanner,
                        onTapResumeDrafts: {
                            withAnimation(.easeInOut(duration: 0.22)) {
                                showingDraftWorkspace = true
                            }
                        }
                    )
                } else {
                    draftWorkspaceView
                }
            }
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
            .navigationTitle(l10n.t("capture.title"))
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                if showingDraftWorkspace && !draftStore.pages.isEmpty {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                showingDraftWorkspace = false
                            }
                        } label: {
                            Text("收起")
                                .font(.system(size: 15, weight: .medium))
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(isEditingQueueOrder ? "完成" : "排序") {
                            isEditingQueueOrder.toggle()
                        }
                        .font(.system(size: 15, weight: .medium))
                    }
                }
            }
        }
        .onAppear {
            draftStore.syncRouterBadge(router)
        }
        .onChange(of: draftStore.pages.count) { _, _ in
            draftStore.syncRouterBadge(router)
            if draftStore.pages.isEmpty {
                showingDraftWorkspace = false
                isEditingQueueOrder = false
            }
        }
        .onChange(of: selectedPhotoItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            let itemsToImport = newItems
            selectedPhotoItems = []
            Task {
                let added = await draftStore.importPhotos(items: itemsToImport)
                draftStore.syncRouterBadge(router)
                if added > 0 {
                    showingDraftWorkspace = true
                    await coordinator.analyzePages()
                }
            }
        }
        .fullScreenCover(isPresented: $isScannerPresented) {
            DocumentScannerSheet(
                onComplete: { jpegPages in
                    isScannerPresented = false
                    handleScannedPages(jpegPages)
                },
                onCancel: {
                    isScannerPresented = false
                },
                onFailure: { error in
                    isScannerPresented = false
                    scannerAlertMessage = error.localizedDescription
                }
            )
            .ignoresSafeArea()
        }
        .sheet(item: $editingBBoxPage) { page in
            BBoxEditorView(
                page: page,
                onSave: { updatedQuestions in
                    var updated = page
                    updated.questions = updatedQuestions
                    updated.status = .ready
                    draftStore.updatePage(updated)
                },
                onOpenMaskEraser: {
                    editingBBoxPage = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        erasingPage = page
                    }
                }
            )
        }
        .sheet(item: $erasingPage) { page in
            MaskEraserView(page: page) { pngData in
                try? draftStore.updateCleanedImage(pageId: page.id, pngData: pngData)
            }
        }
        .sheet(isPresented: $isReviewPresented) {
            QuestionReviewSheet(coordinator: coordinator)
        }
        .alert("相机扫描不可用", isPresented: Binding(
            get: { scannerAlertMessage != nil },
            set: { if !$0 { scannerAlertMessage = nil } }
        )) {
            Button("知道了", role: .cancel) { scannerAlertMessage = nil }
        } message: {
            Text(scannerAlertMessage ?? "")
        }
    }

    // MARK: - Multi-page Draft Workspace

    private var draftWorkspaceView: some View {
        VStack(spacing: 0) {
            if missingApiKey {
                Button {
                    router.openSettings(section: .aiModels)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 13, weight: .semibold))
                        Text("未配置 API Key，将仅使用离线 OCR")
                            .font(.system(size: 13, weight: .medium))
                        Spacer()
                        Text("去设置")
                            .font(.system(size: 13, weight: .semibold))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(QuietGlassColors.amberBannerText)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(QuietGlassColors.amberBannerBg)
                    )
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 8)
            }

            if coordinator.isProcessing {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressView(value: coordinator.progress)
                        .tint(QuietGlassColors.accentBlue)
                    Text(coordinator.statusText)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(QuietGlassColors.cardBackground)
            } else if let error = coordinator.lastError {
                Text(error)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(QuietGlassColors.danger)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(QuietGlassColors.dangerSoft)
            }

            List {
                ForEach(draftStore.pages) { page in
                    DraftPageRowView(
                        page: page,
                        onOpenBBox: { editingBBoxPage = page },
                        onOpenEraser: { erasingPage = page },
                        onReanalyze: {
                            Task { await coordinator.analyzePages(pageIds: [page.id]) }
                        }
                    )
                    .listRowBackground(QuietGlassColors.cardBackground)
                    .listRowSeparatorTint(QuietGlassColors.hairline)
                }
                .onMove { source, destination in
                    draftStore.movePages(from: source, to: destination)
                }
                .onDelete { offsets in
                    let ids = offsets.map { draftStore.pages[$0].id }
                    draftStore.removePages(ids: Set(ids))
                }

                Section {
                    Button(role: .destructive) {
                        draftStore.clearAll()
                    } label: {
                        HStack {
                            Spacer()
                            Text("清空全部草稿")
                                .font(.system(size: 14, weight: .medium))
                            Spacer()
                        }
                    }
                    .listRowBackground(QuietGlassColors.cardBackground)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .environment(\.editMode, .constant(isEditingQueueOrder ? .active : .inactive))

            stickyBottomBar
        }
    }

    private var stickyBottomBar: some View {
        let totalSelected = draftStore.pages.reduce(0) { $0 + $1.selectedQuestionCount }

        return HStack(spacing: 10) {
            Button(action: launchScanner) {
                Image(systemName: "camera.viewfinder")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(width: 46, height: 46)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(QuietGlassColors.inkPrimary)
            }
            .buttonStyle(.plain)
            .disabled(coordinator.isProcessing)

            PhotosPicker(
                selection: $selectedPhotoItems,
                maxSelectionCount: 20,
                matching: .images
            ) {
                Image(systemName: "photo.badge.plus")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(width: 46, height: 46)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.noteSurface)
                    )
                    .foregroundStyle(QuietGlassColors.inkPrimary)
            }
            .buttonStyle(.plain)
            .disabled(coordinator.isProcessing || draftStore.isImporting)

            Button {
                Task {
                    await coordinator.recognizeAndPrepareReview()
                    if !coordinator.reviewItems.isEmpty {
                        isReviewPresented = true
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    if coordinator.isProcessing {
                        ProgressView()
                            .controlSize(.small)
                            .tint(.white)
                    } else {
                        Image(systemName: "sparkles")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    Text(totalSelected > 0 ? "识题并审校（\(totalSelected)）" : "分析并识题")
                        .font(.system(size: 15, weight: .semibold))
                }
                .foregroundStyle(Color.white)
                .frame(maxWidth: .infinity)
                .frame(height: 46)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(QuietGlassColors.accentBlue)
                )
            }
            .buttonStyle(.plain)
            .disabled(coordinator.isProcessing || draftStore.pages.isEmpty)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .quietGlassSurface(cornerRadius: 24, interactive: true)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }

    // MARK: - Actions

    private func launchScanner() {
        if DocumentScannerSheet.isSupported {
            isScannerPresented = true
        } else {
            scannerAlertMessage = "当前设备不支持文档相机扫描，请使用「从相册选取」。"
        }
    }

    private func handleScannedPages(_ jpegPages: [Data]) {
        var addedIds: [String] = []
        for data in jpegPages {
            if let page = try? draftStore.appendImageData(data) {
                addedIds.append(page.id)
            }
        }
        draftStore.syncRouterBadge(router)
        guard !addedIds.isEmpty else { return }
        showingDraftWorkspace = true
        Task {
            await coordinator.analyzePages(pageIds: addedIds)
        }
    }
}

private struct DraftPageRowView: View {
    let page: CaptureDraftPage
    let onOpenBBox: () -> Void
    let onOpenEraser: () -> Void
    let onReanalyze: () -> Void

    @State private var thumbnail: UIImage?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Group {
                    if let thumbnail {
                        Image(uiImage: thumbnail)
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                    } else {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(QuietGlassColors.noteSurface)
                            .overlay(
                                Image(systemName: "doc")
                                    .foregroundStyle(QuietGlassColors.inkSecondary)
                            )
                    }
                }
                .frame(width: 58, height: 76)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
                )

                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(page.displayName)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                            .lineLimit(1)
                        statusBadge
                    }

                    Text(detailSummary)
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                        .lineLimit(2)

                    if page.cleanedImageFilename != nil {
                        Label("已应用手写擦除", systemImage: "eraser.fill")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(QuietGlassColors.accentBlue)
                    }
                }

                Spacer(minLength: 4)
            }

            HStack(spacing: 8) {
                Button(action: onOpenBBox) {
                    Label("框选 (\(page.questions.count))", systemImage: "viewfinder")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(QuietGlassColors.accentBlueSoft))
                        .foregroundStyle(QuietGlassColors.accentBlue)
                }
                .buttonStyle(.plain)

                Button(action: onOpenEraser) {
                    Label("擦除", systemImage: "eraser")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(QuietGlassColors.noteSurface))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                }
                .buttonStyle(.plain)

                Spacer()

                if page.status == .error {
                    Button("重试", action: onReanalyze)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.danger)
                }
            }
        }
        .padding(.vertical, 4)
        .task(id: page.cleanedImageFilename ?? page.imageFilename) {
            thumbnail = CaptureDraftStore.shared.loadThumbnail(for: page, maxPixelSize: 180)
        }
    }

    private var statusBadge: some View {
        let color: Color = {
            switch page.status {
            case .queued: return QuietGlassColors.inkSecondary
            case .processing: return QuietGlassColors.accentBlue
            case .ready: return QuietGlassColors.accentBlue
            case .recognized: return QuietGlassColors.success
            case .error: return QuietGlassColors.danger
            }
        }()
        return Text(page.status.displayLabel)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(color.opacity(0.12)))
    }

    private var detailSummary: String {
        if let err = page.errorMessage, page.status == .error {
            return err
        }
        if page.questions.isEmpty {
            return "等待版面分析与题目框选"
        }
        let engineLabel = page.layoutSource.map { " · \($0)" } ?? ""
        let timeLabel = page.durationMs.map { " · \($0)ms" } ?? ""
        return "已选 \(page.selectedQuestionCount)/\(page.questions.count) 题\(engineLabel)\(timeLabel)"
    }
}
