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
    @State private var isPhotoPickerPresented: Bool = false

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
                        onTapConfigureApiKey: {
                            router.openSettings(section: .aiModels)
                        },
                        onTapCamera: launchScanner,
                        onTapPickPhotos: {
                            guard !draftStore.isImporting else { return }
                            isPhotoPickerPresented = true
                        },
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
            .background(
                HalfSheetPhotoPickerHost(
                    isPresented: $isPhotoPickerPresented,
                    selectionLimit: 20
                ) { providers in
                    guard !providers.isEmpty else { return }
                    Task {
                        let added = await draftStore.importPhotoProviders(providers) { done, total in
                            l10n.format("capture.importing_progress", done, total)
                        }
                        draftStore.syncRouterBadge(router)
                        if added > 0 {
                            showingDraftWorkspace = true
                            await coordinator.analyzePages()
                        }
                    }
                }
                .frame(width: 0, height: 0)
            )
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
                            Text(l10n.t("capture.collapse"))
                                .font(.system(size: 15, weight: .medium))
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(isEditingQueueOrder ? l10n.t("common.done") : l10n.t("capture.reorder")) {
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
        .alert(l10n.t("capture.scanner_unavailable_title"), isPresented: Binding(
            get: { scannerAlertMessage != nil },
            set: { if !$0 { scannerAlertMessage = nil } }
        )) {
            Button(l10n.t("common.got_it"), role: .cancel) { scannerAlertMessage = nil }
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
                        Text(l10n.t("capture.missing_key_offline_hint"))
                            .font(.system(size: 13, weight: .medium))
                        Spacer()
                        Text(l10n.t("capture.go_settings"))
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

            ScrollView {
                LazyVStack(spacing: 12) {
                    ForEach(Array(draftStore.pages.enumerated()), id: \.element.id) { index, page in
                        QuietGlassCard {
                            DraftPageRowView(
                                page: page,
                                isReordering: isEditingQueueOrder,
                                canMoveUp: index > 0,
                                canMoveDown: index < draftStore.pages.count - 1,
                                onOpenBBox: { editingBBoxPage = page },
                                onOpenEraser: { erasingPage = page },
                                onReanalyze: {
                                    Task { await coordinator.analyzePages(pageIds: [page.id]) }
                                },
                                onMoveUp: {
                                    guard index > 0 else { return }
                                    withAnimation(.snappy(duration: 0.2)) {
                                        draftStore.movePages(
                                            from: IndexSet(integer: index),
                                            to: index - 1
                                        )
                                    }
                                },
                                onMoveDown: {
                                    guard index < draftStore.pages.count - 1 else { return }
                                    withAnimation(.snappy(duration: 0.2)) {
                                        draftStore.movePages(
                                            from: IndexSet(integer: index),
                                            to: index + 2
                                        )
                                    }
                                },
                                onDelete: {
                                    withAnimation(.snappy(duration: 0.2)) {
                                        draftStore.removePages(ids: [page.id])
                                    }
                                }
                            )
                            .padding(.horizontal, QuietGlassTokens.Spacing.questionCardPadding)
                            .padding(.vertical, 14)
                        }
                    }

                    QuietGlassCard {
                        Button(role: .destructive) {
                            draftStore.clearAll()
                        } label: {
                            HStack {
                                Spacer()
                                Text(l10n.t("capture.clear_all_drafts"))
                                    .font(.system(size: 14.5, weight: .medium))
                                    .foregroundStyle(QuietGlassTokens.Colors.red)
                                Spacer()
                            }
                            .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.top, 4)
                }
                .padding(.horizontal, QuietGlassTokens.Spacing.pageHorizontal)
                .padding(.top, 8)
                .padding(.bottom, 16)
            }

            stickyBottomBar
        }
        .topScrollEdgeOverlay(style: .rootTab)
    }

    private var stickyBottomBar: some View {
        let totalSelected = draftStore.pages.reduce(0) { $0 + $1.selectedQuestionCount }

        return HStack(spacing: 10) {
            Button(action: launchScanner) {
                Image(systemName: "camera.viewfinder")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(width: 46, height: 46)
            }
            .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 46, cornerShape: .rounded(14), expandsHorizontally: false))
            .disabled(coordinator.isProcessing)

            Button {
                isPhotoPickerPresented = true
            } label: {
                Image(systemName: "photo.badge.plus")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(width: 46, height: 46)
            }
            .buttonStyle(QuietGlassActionButtonStyle(.secondary, height: 46, cornerShape: .rounded(14), expandsHorizontally: false))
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
                    } else {
                        Image(systemName: "sparkles")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    Text(totalSelected > 0 ? l10n.format("capture.recognize_review_count", totalSelected) : l10n.t("capture.analyze_recognize"))
                        .font(.system(size: 15, weight: .semibold))
                }
            }
            .buttonStyle(QuietGlassActionButtonStyle(.primary, height: 46, cornerShape: .rounded(14)))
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
            scannerAlertMessage = l10n.t("capture.scanner_unavailable_msg")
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
    @Environment(AppLocalization.self) private var l10n
    let page: CaptureDraftPage
    let isReordering: Bool
    let canMoveUp: Bool
    let canMoveDown: Bool
    let onOpenBBox: () -> Void
    let onOpenEraser: () -> Void
    let onReanalyze: () -> Void
    let onMoveUp: () -> Void
    let onMoveDown: () -> Void
    let onDelete: () -> Void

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
                            .fill(QuietGlassTokens.Colors.surfaceSecondary)
                            .overlay(
                                Image(systemName: "doc")
                                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                            )
                    }
                }
                .frame(width: 58, height: 76)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(QuietGlassTokens.Colors.cardBorder, lineWidth: QuietGlassTokens.Spacing.dividerWidth)
                )

                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(page.displayName)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                            .lineLimit(1)
                        statusBadge
                    }

                    Text(detailSummary)
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                        .lineLimit(2)

                    if page.cleanedImageFilename != nil {
                        Label(l10n.t("capture.mask_applied"), systemImage: "eraser.fill")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(QuietGlassTokens.Colors.accent)
                    }
                }

                Spacer(minLength: 4)

                if isReordering {
                    HStack(spacing: 6) {
                        Button(action: onMoveUp) {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 13, weight: .semibold))
                                .frame(width: 32, height: 32)
                                .background(QuietGlassTokens.Colors.surfaceSecondary, in: Circle())
                                .foregroundStyle(
                                    canMoveUp
                                        ? QuietGlassTokens.Colors.textPrimary
                                        : QuietGlassTokens.Colors.textQuaternary
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canMoveUp)

                        Button(action: onMoveDown) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 13, weight: .semibold))
                                .frame(width: 32, height: 32)
                                .background(QuietGlassTokens.Colors.surfaceSecondary, in: Circle())
                                .foregroundStyle(
                                    canMoveDown
                                        ? QuietGlassTokens.Colors.textPrimary
                                        : QuietGlassTokens.Colors.textQuaternary
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canMoveDown)

                        Button(action: onDelete) {
                            Image(systemName: "trash")
                                .font(.system(size: 13, weight: .semibold))
                                .frame(width: 32, height: 32)
                                .background(QuietGlassTokens.Colors.redSoft, in: Circle())
                                .foregroundStyle(QuietGlassTokens.Colors.red)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            HStack(spacing: 8) {
                Button(action: onOpenBBox) {
                    Label(l10n.format("capture.bbox_count", page.questions.count), systemImage: "viewfinder")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(QuietGlassTokens.Colors.accentSoft))
                        .foregroundStyle(QuietGlassTokens.Colors.accent)
                }
                .buttonStyle(.plain)

                Button(action: onOpenEraser) {
                    Label(l10n.t("capture.eraser"), systemImage: "eraser")
                        .font(.system(size: 13, weight: .medium))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(QuietGlassTokens.Colors.surfaceSecondary))
                        .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                }
                .buttonStyle(.plain)

                Spacer()

                if page.status == .error {
                    Button(l10n.t("common.retry"), action: onReanalyze)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(QuietGlassTokens.Colors.red)
                }
            }
        }
        .contextMenu {
            Button(role: .destructive, action: onDelete) {
                Label(l10n.t("common.delete"), systemImage: "trash")
            }
        }
        .task(id: page.cleanedImageFilename ?? page.imageFilename) {
            thumbnail = CaptureDraftStore.shared.loadThumbnail(for: page, maxPixelSize: 180)
        }
    }

    private var statusBadge: some View {
        let color: Color = {
            switch page.status {
            case .queued: return QuietGlassTokens.Colors.textSecondary
            case .processing: return QuietGlassTokens.Colors.accent
            case .ready: return QuietGlassTokens.Colors.accent
            case .recognized: return QuietGlassTokens.Colors.green
            case .error: return QuietGlassTokens.Colors.red
            }
        }()
        return Text(page.status.displayLabel(l10n: l10n))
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
            return l10n.t("capture.waiting_layout")
        }
        let engineLabel = page.layoutSource.map { " · \($0)" } ?? ""
        let timeLabel = page.durationMs.map { " · \($0)ms" } ?? ""
        return l10n.format("capture.selected_questions_summary", page.selectedQuestionCount, page.questions.count) + engineLabel + timeLabel
    }
}
