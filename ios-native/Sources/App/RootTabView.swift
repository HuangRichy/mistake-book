import SwiftUI

struct RootTabView: View {
    @Environment(AppRouter.self) private var router
    @Environment(MistakeCoreService.self) private var core
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    @State private var isRestoring = false
    @State private var restoreError: String?
    @State private var restoreResultMessage: String?
    @State private var showRestoreResultAlert = false

    var body: some View {
        @Bindable var bindableRouter = router

        GeometryReader { proxy in
            let verticalEdge = QuietGlassLayoutMetrics.resolveVerticalBarEdge(
                size: proxy.size,
                horizontalSizeClass: horizontalSizeClass,
                verticalSizeClass: verticalSizeClass
            )

            Group {
                if horizontalSizeClass == .regular && verticalSizeClass == .regular {
                    iPadSplitLayout
                } else if let edge = verticalEdge {
                    sideDockLayout(edge: edge)
                } else {
                    phoneTabLayout
                }
            }
            .environment(\.verticalBarEdge, verticalEdge)
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        }
        .sheet(isPresented: $bindableRouter.isPrintWorkbenchPresented) {
            PrintWorkbenchView(questionIds: router.printQuestionIds)
                .environment(router)
                .environment(core)
        }
        .sheet(
            isPresented: Binding(
                get: { router.pendingRestoreURL != nil },
                set: { newValue in
                    if !newValue && !isRestoring {
                        router.pendingRestoreURL = nil
                    }
                }
            )
        ) {
            if let restoreURL = router.pendingRestoreURL {
                PendingRestoreSheet(
                    url: restoreURL,
                    isRestoring: isRestoring,
                    errorMessage: restoreError,
                    onImport: { allowPartial in
                        await performRestore(from: restoreURL, allowPartial: allowPartial)
                    },
                    onSkip: {
                        core.dismissPendingLegacyRestore()
                        restoreError = nil
                        router.pendingRestoreURL = nil
                    }
                )
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
                .interactiveDismissDisabled(isRestoring)
            }
        }
        .alert(
            NSLocalizedString("restore.title", comment: ""),
            isPresented: $showRestoreResultAlert
        ) {
            Button(NSLocalizedString("common.confirm", comment: ""), role: .cancel) {}
        } message: {
            Text(restoreResultMessage ?? "")
        }
    }

    // MARK: - Navigation Containers

    private var phoneTabLayout: some View {
        @Bindable var bindableRouter = router
        return TabView(selection: $bindableRouter.selectedTab) {
            CaptureWorkbenchView()
                .tabItem {
                    Label(tabTitle(.capture), systemImage: tabIcon(.capture))
                }
                .tag(AppRouter.MainTab.capture)

            LibraryView()
                .tabItem {
                    Label(tabTitle(.library), systemImage: tabIcon(.library))
                }
                .tag(AppRouter.MainTab.library)

            SettingsView()
                .tabItem {
                    Label(tabTitle(.settings), systemImage: tabIcon(.settings))
                }
                .tag(AppRouter.MainTab.settings)
        }
    }

    private var iPadSplitLayout: some View {
        NavigationSplitView {
            List(AppRouter.MainTab.allCases, selection: Binding(
                get: { router.selectedTab as AppRouter.MainTab? },
                set: { if let tab = $0 { router.selectedTab = tab } }
            )) { tab in
                Label(tabTitle(tab), systemImage: tabIcon(tab))
                    .tag(tab)
            }
            .listStyle(.sidebar)
            .navigationTitle(NSLocalizedString("app.name", comment: ""))
        } detail: {
            activeTabContent(router.selectedTab)
        }
    }

    private func sideDockLayout(edge: Edge) -> some View {
        HStack(spacing: 0) {
            if edge == .leading {
                verticalSideDock
            }
            activeTabContent(router.selectedTab)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if edge == .trailing {
                verticalSideDock
            }
        }
    }

    private var verticalSideDock: some View {
        VStack(spacing: 14) {
            Spacer(minLength: 8)
            ForEach(AppRouter.MainTab.allCases) { tab in
                let isActive = router.selectedTab == tab
                Button {
                    withAnimation(.snappy(duration: 0.22)) {
                        router.selectedTab = tab
                    }
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: tabIcon(tab))
                            .font(.system(size: 19, weight: isActive ? .semibold : .regular))
                        Text(tabTitle(tab))
                            .font(.system(size: 10, weight: isActive ? .semibold : .medium))
                    }
                    .foregroundStyle(isActive ? QuietGlassColors.accentBlue : QuietGlassColors.inkSecondary)
                    .frame(width: 58, height: 54)
                    .background(
                        isActive ? QuietGlassColors.accentBlueSoft : Color.clear,
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
            }
            Spacer(minLength: 8)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 6)
        .quietGlassSurface(cornerRadius: 24, interactive: true)
        .padding(.horizontal, 8)
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private func activeTabContent(_ tab: AppRouter.MainTab) -> some View {
        switch tab {
        case .capture:
            CaptureWorkbenchView()
        case .library:
            LibraryView()
        case .settings:
            SettingsView()
        }
    }

    private func tabTitle(_ tab: AppRouter.MainTab) -> String {
        switch tab {
        case .capture:
            return NSLocalizedString("tab.capture", comment: "")
        case .library:
            return NSLocalizedString("tab.library", comment: "")
        case .settings:
            return NSLocalizedString("tab.settings", comment: "")
        }
    }

    private func tabIcon(_ tab: AppRouter.MainTab) -> String {
        switch tab {
        case .capture:
            return "camera.viewfinder"
        case .library:
            return "books.vertical"
        case .settings:
            return "gearshape"
        }
    }

    // MARK: - Restore Flow

    private func performRestore(from url: URL, allowPartial: Bool) async {
        isRestoring = true
        restoreError = nil
        defer { isRestoring = false }

        do {
            let report = try await core.importBackupZip(
                from: url,
                allowPartialMissingBlobs: allowPartial
            )
            let fmt = NSLocalizedString("restore.success", comment: "")
            restoreResultMessage = String(format: fmt, report.addedQuestions, report.updatedQuestions)
            router.pendingRestoreURL = nil
            router.selectedTab = .library
            showRestoreResultAlert = true
        } catch {
            restoreError = error.localizedDescription
        }
    }
}

private struct PendingRestoreSheet: View {
    let url: URL
    let isRestoring: Bool
    let errorMessage: String?
    let onImport: (Bool) async -> Void
    let onSkip: () -> Void

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 14) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(QuietGlassColors.accentBlueSoft)
                            .frame(width: 48, height: 48)
                        Image(systemName: "archivebox.fill")
                            .font(.system(size: 22))
                            .foregroundStyle(QuietGlassColors.accentBlue)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(NSLocalizedString("restore.title", comment: ""))
                            .font(.headline)
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                        Text(url.lastPathComponent)
                            .font(.subheadline)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Text(
                    String(
                        format: NSLocalizedString("restore.message", comment: ""),
                        url.lastPathComponent
                    )
                )
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)

                if let errorMessage, !errorMessage.isEmpty {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(QuietGlassColors.danger)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            QuietGlassColors.dangerSoft,
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                }

                Spacer()

                VStack(spacing: 10) {
                    Button {
                        Task { await onImport(false) }
                    } label: {
                        HStack {
                            if isRestoring {
                                ProgressView()
                                    .tint(.white)
                                    .padding(.trailing, 4)
                            }
                            Text(NSLocalizedString("restore.import_now", comment: ""))
                                .fontWeight(.semibold)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                        .background(QuietGlassColors.accentBlue)
                        .foregroundStyle(.white)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .disabled(isRestoring)

                    if errorMessage != nil {
                        Button {
                            Task { await onImport(true) }
                        } label: {
                            Text(NSLocalizedString("restore.import_partial", comment: ""))
                                .font(.subheadline.weight(.medium))
                                .frame(maxWidth: .infinity)
                                .frame(height: 44)
                                .background(QuietGlassColors.noteSurface)
                                .foregroundStyle(QuietGlassColors.inkPrimary)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .disabled(isRestoring)
                    }

                    Button(action: onSkip) {
                        Text(NSLocalizedString("restore.skip", comment: ""))
                            .font(.subheadline)
                            .foregroundStyle(QuietGlassColors.inkSecondary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                    }
                    .disabled(isRestoring)
                }
            }
            .padding(22)
            .background(QuietGlassColors.pageBackground.ignoresSafeArea())
        }
    }
}
