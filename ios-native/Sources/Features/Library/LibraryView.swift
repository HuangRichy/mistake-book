import SwiftUI

struct LibraryView: View {
    @Environment(MistakeCoreService.self) private var core
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme

    @State private var searchText: String = ""
    @State private var selectedSubject: String = "__all__"
    @State private var selectedFolderId: String? = nil
    @State private var filterUnfiledOnly: Bool = false

    @State private var isSelecting: Bool = false
    @State private var selectedIds: Set<String> = []
    @State private var showMoveSheet: Bool = false
    @State private var showDeleteConfirm: Bool = false
    @State private var showNewFolderAlert: Bool = false
    @State private var newFolderName: String = ""
    @State private var navigationPath = NavigationPath()

    private let allSubjectToken = "__all__"

    var body: some View {
        NavigationStack(path: $navigationPath) {
            ZStack(alignment: .bottom) {
                QuietGlassColors.pageBackground.ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        headerSection
                        searchBar
                        subjectFilterRow

                        if !filteredQuestions.isEmpty {
                            countAndSelectAllRow
                        }

                        if filteredQuestions.isEmpty {
                            emptyStateCard
                                .padding(.top, 20)
                        } else {
                            questionCollection
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
                    .padding(.bottom, isSelecting ? 104 : 28)
                }
                .topScrollEdgeOverlay(style: .rootTab)

                if isSelecting && !selectedIds.isEmpty {
                    floatingBatchActionBar
                        .padding(.horizontal, 18)
                        .padding(.bottom, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { questionId in
                QuestionDetailView(questionId: questionId)
            }
            .sheet(isPresented: $showMoveSheet) {
                MoveToFolderSheet(
                    folders: core.folders,
                    onSelect: { folderId in
                        try? core.moveQuestions(ids: Array(selectedIds), folderId: folderId)
                        exitSelectionMode()
                        showMoveSheet = false
                    },
                    onCreateFolder: { name in
                        createFolder(name: name)
                    }
                )
                .environment(l10n)
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
            }
            .confirmationDialog(
                l10n.t("library.delete_confirm_title"),
                isPresented: $showDeleteConfirm,
                titleVisibility: .visible
            ) {
                Button(
                    l10n.format("library.delete_confirm_message", selectedIds.count),
                    role: .destructive
                ) {
                    try? core.deleteQuestions(ids: Array(selectedIds))
                    exitSelectionMode()
                }
                Button(l10n.t("common.cancel"), role: .cancel) {}
            }
            .alert(l10n.t("library.new_folder"), isPresented: $showNewFolderAlert) {
                TextField(l10n.t("library.folder_name"), text: $newFolderName)
                Button(l10n.t("common.save")) {
                    createFolder(name: newFolderName)
                    newFolderName = ""
                }
                Button(l10n.t("common.cancel"), role: .cancel) {
                    newFolderName = ""
                }
            }
        }
    }

    // MARK: - Compact Liquid Glass Top Bar (aligned with LibraryPage.tsx & IMG_2668.heic, NO ⋮ button)

    private var activeFolderTitle: String {
        if filterUnfiledOnly {
            return l10n.t("library.unfiled")
        }
        if let selectedFolderId,
           let folder = core.folders.first(where: { $0.id == selectedFolderId }) {
            return folder.name
        }
        return l10n.t("library.all_mistakes")
    }

    private var headerSection: some View {
        HStack(alignment: .center, spacing: 10) {
            Menu {
                Button {
                    selectedFolderId = nil
                    filterUnfiledOnly = false
                } label: {
                    let label = "\(l10n.t("library.all_mistakes")) (\(core.questions.count))"
                    if selectedFolderId == nil && !filterUnfiledOnly {
                        Label(label, systemImage: "checkmark")
                    } else {
                        Label(label, systemImage: "tray.full")
                    }
                }

                Button {
                    selectedFolderId = nil
                    filterUnfiledOnly = true
                } label: {
                    let label = "\(l10n.t("library.unfiled")) (\(unfiledQuestionCount))"
                    if filterUnfiledOnly {
                        Label(label, systemImage: "checkmark")
                    } else {
                        Label(label, systemImage: "folder")
                    }
                }

                if !core.folders.isEmpty {
                    Divider()
                    ForEach(core.folders, id: \.id) { folder in
                        let count = core.questions.filter { $0.folderId == folder.id }.count
                        Button {
                            selectedFolderId = folder.id
                            filterUnfiledOnly = false
                        } label: {
                            let label = "\(folder.name) (\(count))"
                            if selectedFolderId == folder.id && !filterUnfiledOnly {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Label(label, systemImage: "folder")
                            }
                        }
                    }
                }

                Divider()

                Button {
                    showNewFolderAlert = true
                } label: {
                    Label(l10n.t("library.new_folder"), systemImage: "folder.badge.plus")
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "folder")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(QuietGlassTokens.Colors.accent)
                    Text(activeFolderTitle)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: QuietGlassTokens.Spacing.topCapsuleHeight)
                .quietGlassCapsule(interactive: true)
            }
            .buttonStyle(.plain)

            Spacer(minLength: 8)

            HStack(spacing: 0) {
                if isSelecting {
                    Button(l10n.t("common.cancel")) {
                        withAnimation(.snappy(duration: 0.22)) {
                            exitSelectionMode()
                        }
                    }
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(QuietGlassTokens.Colors.accent)
                    .padding(.horizontal, 14)
                    .frame(height: 36)
                } else {
                    Button(l10n.t("library.select")) {
                        withAnimation(.snappy(duration: 0.22)) {
                            isSelecting = true
                        }
                    }
                    .font(.system(size: 14.5, weight: .medium))
                    .foregroundStyle(
                        filteredQuestions.isEmpty
                            ? QuietGlassTokens.Colors.textPrimary.opacity(0.38)
                            : QuietGlassTokens.Colors.textPrimary
                    )
                    .disabled(filteredQuestions.isEmpty)
                    .padding(.horizontal, 12)
                    .frame(height: 36)

                    Rectangle()
                        .fill(QuietGlassTokens.Colors.separator)
                        .frame(width: QuietGlassTokens.Spacing.dividerWidth, height: 16)

                    Button {
                        let ids = filteredQuestions.map(\.id)
                        router.openPrintPreview(questionIds: ids)
                    } label: {
                        Image(systemName: "printer")
                            .font(.system(size: 16.5, weight: .medium))
                            .foregroundStyle(
                                filteredQuestions.isEmpty
                                    ? QuietGlassTokens.Colors.textPrimary.opacity(0.55)
                                    : QuietGlassTokens.Colors.textPrimary
                            )
                            .frame(width: 38, height: 36)
                    }
                    .buttonStyle(.plain)
                    .disabled(filteredQuestions.isEmpty)
                    .accessibilityLabel(l10n.t("library.print_quick"))
                }
            }
            .padding(.horizontal, 2)
            .frame(minHeight: QuietGlassTokens.Spacing.topCapsuleHeight)
            .quietGlassCapsule(interactive: true)
        }
    }

    private var searchBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(QuietGlassTokens.Colors.textTertiary)

            TextField(
                l10n.t("library.search_placeholder"),
                text: $searchText
            )
            .font(.system(size: 15))
            .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
            .submitLabel(.search)

            if !searchText.isEmpty {
                Button {
                    searchText = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(QuietGlassTokens.Colors.textTertiary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: QuietGlassTokens.Spacing.searchBarHeight)
        .background(QuietGlassTokens.Colors.surface, in: Capsule())
        .overlay(
            Capsule().strokeBorder(
                QuietGlassTokens.Colors.cardBorder,
                lineWidth: QuietGlassTokens.Spacing.dividerWidth
            )
        )
        .shadow(
            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
            radius: QuietGlassTokens.Shadow.cardRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.cardY
        )
    }

    private var subjectFilterRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                subjectPill(
                    title: l10n.t("common.all"),
                    count: folderFilteredQuestions.count,
                    isActive: selectedSubject == allSubjectToken
                ) {
                    selectedSubject = allSubjectToken
                }

                ForEach(availableSubjects, id: \.self) { subject in
                    let count = folderFilteredQuestions.filter { $0.subject == subject }.count
                    subjectPill(
                        title: subject,
                        count: count,
                        isActive: selectedSubject == subject
                    ) {
                        selectedSubject = subject
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func subjectPill(
        title: String,
        count: Int,
        isActive: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title)
                    .font(.system(size: QuietGlassTokens.Typography.chip, weight: .medium))
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: QuietGlassTokens.Typography.chipCount, weight: .medium).monospacedDigit())
                        .foregroundStyle(
                            isActive
                                ? QuietGlassTokens.Colors.chipActiveForeground.opacity(0.60)
                                : QuietGlassTokens.Colors.textTertiary
                        )
                }
            }
            .foregroundStyle(
                isActive
                    ? QuietGlassTokens.Colors.chipActiveForeground
                    : QuietGlassTokens.Colors.textPrimary
            )
            .padding(.horizontal, 14)
            .frame(height: 32)
            .background(
                isActive
                    ? QuietGlassTokens.Colors.chipActiveBackground
                    : QuietGlassTokens.Colors.surface,
                in: Capsule()
            )
            .overlay(
                Capsule().strokeBorder(
                    isActive ? Color.clear : QuietGlassTokens.Colors.cardBorder,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
            )
        }
        .buttonStyle(.plain)
    }

    private var countAndSelectAllRow: some View {
        let allSelected = !filteredQuestions.isEmpty && selectedIds.count == filteredQuestions.count
        return HStack {
            Text(l10n.format("library.question_count", filteredQuestions.count))
                .font(.system(size: QuietGlassTokens.Typography.meta, weight: .regular).monospacedDigit())
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)

            Spacer()

            Button {
                withAnimation(.snappy(duration: 0.2)) {
                    if allSelected {
                        selectedIds.removeAll()
                        isSelecting = false
                    } else {
                        isSelecting = true
                        selectedIds = Set(filteredQuestions.map(\.id))
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: allSelected ? "checkmark.square.fill" : "square")
                        .font(.system(size: 14, weight: .medium))
                    Text(allSelected ? l10n.t("library.deselect_all") : l10n.t("library.select_all"))
                        .font(.system(size: QuietGlassTokens.Typography.chip, weight: .medium))
                }
                .foregroundStyle(QuietGlassTokens.Colors.accent)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 4)
        .frame(minHeight: 28)
        .padding(.top, 2)
    }

    // MARK: - Collection

    @ViewBuilder
    private var questionCollection: some View {
        if horizontalSizeClass == .regular {
            LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 320), spacing: 14, alignment: .top)],
                spacing: 14
            ) {
                ForEach(filteredQuestions, id: \.id) { question in
                    cardButton(question)
                }
            }
        } else {
            LazyVStack(spacing: 12) {
                ForEach(filteredQuestions, id: \.id) { question in
                    cardButton(question)
                }
            }
        }
    }

    private func cardButton(_ question: MistakeQuestion) -> some View {
        let folderName = question.folderId.flatMap { fid in
            core.folders.first(where: { $0.id == fid })?.name
        }
        let isSelected = selectedIds.contains(question.id)

        return QuestionCardView(
            question: question,
            folderName: folderName,
            isSelecting: isSelecting,
            isSelected: isSelected
        )
        .contentShape(RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.card, style: .continuous))
        .onTapGesture {
            if isSelecting {
                toggleSelection(question.id)
            } else {
                navigationPath.append(question.id)
            }
        }
        .onLongPressGesture(minimumDuration: 0.35) {
            withAnimation(.snappy(duration: 0.22)) {
                isSelecting = true
                selectedIds.insert(question.id)
            }
        }
    }

    private var emptyStateCard: some View {
        VStack(spacing: 14) {
            Image(systemName: "book")
                .font(.system(size: 38, weight: .light))
                .foregroundStyle(QuietGlassTokens.Colors.accent)
                .padding(.bottom, 2)

            Text(l10n.t("library.empty_title"))
                .font(.system(size: 22, weight: .semibold))
                .tracking(-0.44)
                .foregroundStyle(QuietGlassTokens.Colors.textPrimary)

            Text(l10n.t("library.empty_subtitle"))
                .font(.system(size: 15))
                .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)

            Button {
                router.selectedTab = .capture
            } label: {
                Text(l10n.t("library.go_capture"))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 24)
                    .frame(height: QuietGlassTokens.Spacing.controlButtonHeight)
                    .background(QuietGlassTokens.Colors.accentFill, in: Capsule())
            }
            .padding(.top, 4)
        }
        .padding(.vertical, 44)
        .padding(.horizontal, 20)
        .frame(maxWidth: .infinity)
        .background(
            QuietGlassTokens.Colors.surface,
            in: RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.card, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: QuietGlassTokens.Radius.card, style: .continuous)
                .strokeBorder(
                    QuietGlassTokens.Colors.cardBorder,
                    lineWidth: QuietGlassTokens.Spacing.dividerWidth
                )
        )
        .shadow(
            color: QuietGlassTokens.Colors.cardShadowColor.opacity(colorScheme == .dark ? 0 : 1),
            radius: QuietGlassTokens.Shadow.cardRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.cardY
        )
    }

    // MARK: - Floating Batch Action Bar (1:1 port of `.lg-selection-bar` in LibraryPage.tsx)

    private var floatingBatchActionBar: some View {
        HStack(spacing: 4) {
            Button {
                withAnimation(.snappy(duration: 0.22)) {
                    exitSelectionMode()
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(QuietGlassTokens.Colors.textSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(l10n.t("library.deselect_all"))

            Button {
                showMoveSheet = true
            } label: {
                Image(systemName: "folder")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(QuietGlassTokens.Colors.textPrimary)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(l10n.t("library.batch_move"))

            Button {
                showDeleteConfirm = true
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(QuietGlassTokens.Colors.red)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(l10n.t("library.batch_delete")) (\(selectedIds.count))")

            Button {
                let ordered = filteredQuestions
                    .filter { selectedIds.contains($0.id) }
                    .map(\.id)
                router.openPrintPreview(questionIds: ordered)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "printer")
                        .font(.system(size: 15, weight: .semibold))
                    Text("\(l10n.t("library.batch_print")) (\(selectedIds.count))")
                        .font(.system(size: 15, weight: .semibold).monospacedDigit())
                        .lineLimit(1)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(QuietGlassTokens.Colors.accentFill, in: Capsule())
            }
            .buttonStyle(.plain)
            .padding(.leading, 4)
        }
        .padding(QuietGlassTokens.Spacing.selectionBarPadding)
        .frame(maxWidth: QuietGlassTokens.Spacing.selectionBarMaxWidth)
        .background(
            QuietGlassTokens.Colors.selectionBarBackground,
            in: Capsule()
        )
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(
            Capsule().strokeBorder(
                QuietGlassTokens.Colors.glassBorder,
                lineWidth: QuietGlassTokens.Spacing.dividerWidth
            )
        )
        .shadow(
            color: Color.black.opacity(
                colorScheme == .dark
                    ? QuietGlassTokens.Shadow.selectionBarAlphaDark
                    : QuietGlassTokens.Shadow.selectionBarAlphaLight
            ),
            radius: QuietGlassTokens.Shadow.selectionBarRadius,
            x: 0,
            y: QuietGlassTokens.Shadow.selectionBarY
        )
    }

    // MARK: - Computed & Actions

    private var unfiledQuestionCount: Int {
        let validIds = Set(core.folders.map(\.id))
        return core.questions.filter { q in
            guard let fid = q.folderId, !fid.isEmpty else { return true }
            return !validIds.contains(fid)
        }.count
    }

    private var folderFilteredQuestions: [MistakeQuestion] {
        let validIds = Set(core.folders.map(\.id))
        return core.questions.filter { q in
            if filterUnfiledOnly {
                guard let fid = q.folderId, !fid.isEmpty else { return true }
                return !validIds.contains(fid)
            }
            if let selectedFolderId {
                return q.folderId == selectedFolderId
            }
            return true
        }
    }

    private var availableSubjects: [String] {
        let subjects = Set(
            folderFilteredQuestions
                .map { $0.subject.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
        return subjects.sorted()
    }

    private var filteredQuestions: [MistakeQuestion] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return folderFilteredQuestions
            .filter { q in
                if selectedSubject != allSubjectToken && q.subject != selectedSubject {
                    return false
                }
                if !query.isEmpty {
                    let haystack = [
                        q.subject,
                        q.markdownContent,
                        q.userNote ?? "",
                        q.tags.joined(separator: " ")
                    ].joined(separator: " ").lowercased()
                    if !haystack.contains(query) {
                        return false
                    }
                }
                return true
            }
            .sorted { $0.createdAt > $1.createdAt }
    }

    private func toggleSelection(_ id: String) {
        if selectedIds.contains(id) {
            selectedIds.remove(id)
        } else {
            selectedIds.insert(id)
        }
    }

    private func exitSelectionMode() {
        isSelecting = false
        selectedIds.removeAll()
    }

    private func createFolder(name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let now = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
        let folder = FolderItem(
            id: UUID().uuidString.lowercased(),
            name: trimmed,
            color: nil,
            createdAt: now,
            updatedAt: now,
            deleted: false
        )
        try? core.saveFolder(folder)
    }
}

private struct MoveToFolderSheet: View {
    let folders: [FolderItem]
    let onSelect: (String?) -> Void
    let onCreateFolder: (String) -> Void

    @State private var newName: String = ""
    @Environment(\.dismiss) private var dismiss
    @Environment(AppLocalization.self) private var l10n

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: QuietGlassTokens.Spacing.sectionGap) {
                    QuietGlassCard {
                        QuietGlassRow(
                            icon: "folder.badge.questionmark",
                            iconTint: QuietGlassTokens.Colors.iconGray,
                            title: l10n.t("library.unfiled"),
                            showsChevron: true,
                            showDivider: !folders.isEmpty
                        ) {
                            onSelect(nil)
                        }

                        ForEach(Array(folders.enumerated()), id: \.element.id) { index, folder in
                            QuietGlassRow(
                                icon: "folder",
                                iconTint: QuietGlassTokens.Colors.iconBlue,
                                title: folder.name,
                                showsChevron: true,
                                showDivider: index < folders.count - 1
                            ) {
                                onSelect(folder.id)
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 0) {
                        QuietGlassSectionHeader(
                            title: l10n.t("library.new_folder"),
                            style: .subpage
                        )
                        QuietGlassCard {
                            HStack(spacing: 10) {
                                TextField(l10n.t("library.folder_name"), text: $newName)
                                    .font(.system(size: QuietGlassTokens.Typography.rowTitle))
                                    .foregroundStyle(QuietGlassTokens.Colors.textPrimary)

                                Button {
                                    onCreateFolder(newName)
                                    newName = ""
                                } label: {
                                    Text(l10n.t("common.save"))
                                        .font(.system(size: 14, weight: .semibold))
                                        .padding(.horizontal, 16)
                                }
                                .buttonStyle(
                                    QuietGlassActionButtonStyle(
                                        .primary,
                                        height: 36,
                                        expandsHorizontally: false
                                    )
                                )
                                .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                            .padding(.horizontal, QuietGlassTokens.Spacing.rowHorizontal)
                            .padding(.vertical, 10)
                            .frame(minHeight: QuietGlassTokens.Spacing.rowMinHeight)
                        }
                    }
                }
                .padding(.horizontal, QuietGlassTokens.Spacing.pageHorizontal)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(QuietGlassTokens.Colors.pageBackground.ignoresSafeArea())
            .topScrollEdgeOverlay(style: .subpage)
            .navigationTitle(l10n.t("library.move_to_folder"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(l10n.t("common.cancel")) {
                        dismiss()
                    }
                }
            }
        }
    }
}
