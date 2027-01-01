import SwiftUI

struct LibraryView: View {
    @Environment(MistakeCoreService.self) private var core
    @Environment(AppRouter.self) private var router
    @Environment(AppLocalization.self) private var l10n
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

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
                        .foregroundStyle(QuietGlassColors.accentText)
                    Text(activeFolderTitle)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 40)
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
                    .foregroundStyle(QuietGlassColors.accentText)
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
                            ? QuietGlassColors.inkPrimary.opacity(0.38)
                            : QuietGlassColors.inkPrimary
                    )
                    .disabled(filteredQuestions.isEmpty)
                    .padding(.horizontal, 12)
                    .frame(height: 36)

                    Rectangle()
                        .fill(QuietGlassColors.hairline)
                        .frame(width: 1, height: 16)

                    Button {
                        let ids = filteredQuestions.map(\.id)
                        router.openPrintPreview(questionIds: ids)
                    } label: {
                        Image(systemName: "printer")
                            .font(.system(size: 16.5, weight: .medium))
                            .foregroundStyle(
                                filteredQuestions.isEmpty
                                    ? QuietGlassColors.inkPrimary.opacity(0.55)
                                    : QuietGlassColors.inkPrimary
                            )
                            .frame(width: 38, height: 36)
                    }
                    .buttonStyle(.plain)
                    .disabled(filteredQuestions.isEmpty)
                    .accessibilityLabel(l10n.t("library.print_quick"))
                }
            }
            .padding(.horizontal, 2)
            .frame(minHeight: 40)
            .quietGlassCapsule(interactive: true)
        }
    }

    private var searchBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(QuietGlassColors.inkSecondary)

            TextField(
                l10n.t("library.search_placeholder"),
                text: $searchText
            )
            .font(.system(size: 15))
            .foregroundStyle(QuietGlassColors.inkPrimary)
            .submitLabel(.search)

            if !searchText.isEmpty {
                Button {
                    searchText = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(QuietGlassColors.inkSecondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 44)
        .background(QuietGlassColors.cardBackground, in: Capsule())
        .overlay(
            Capsule().strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(0.03), radius: 8, x: 0, y: 2)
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
                    .font(.system(size: 14, weight: isActive ? .semibold : .medium))
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: 12, weight: .medium).monospacedDigit())
                        .opacity(isActive ? 0.78 : 0.55)
                }
            }
            .foregroundStyle(isActive ? QuietGlassColors.activePillForeground : QuietGlassColors.inkPrimary)
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(
                isActive ? QuietGlassColors.activePillBackground : QuietGlassColors.cardBackground,
                in: Capsule()
            )
            .overlay(
                Capsule().strokeBorder(
                    isActive ? Color.clear : QuietGlassColors.hairline,
                    lineWidth: 0.75
                )
            )
        }
        .buttonStyle(.plain)
    }

    private var countAndSelectAllRow: some View {
        let allSelected = !filteredQuestions.isEmpty && selectedIds.count == filteredQuestions.count
        return HStack {
            Text(l10n.format("library.question_count", filteredQuestions.count))
                .font(.system(size: 13, weight: .regular).monospacedDigit())
                .foregroundStyle(QuietGlassColors.inkSecondary)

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
                        .font(.system(size: 13.5, weight: .medium))
                }
                .foregroundStyle(QuietGlassColors.accentText)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 4)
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
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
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
                .foregroundStyle(QuietGlassColors.accentBlue)
                .padding(.bottom, 2)

            Text(l10n.t("library.empty_title"))
                .font(.title3.weight(.semibold))
                .foregroundStyle(QuietGlassColors.inkPrimary)

            Text(l10n.t("library.empty_subtitle"))
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)

            Button {
                router.selectedTab = .capture
            } label: {
                Text(l10n.t("library.go_capture"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 24)
                    .frame(height: 44)
                    .background(QuietGlassColors.accentBlue, in: Capsule())
            }
            .padding(.top, 4)
        }
        .padding(.vertical, 44)
        .padding(.horizontal, 20)
        .frame(maxWidth: .infinity)
        .background(
            QuietGlassColors.cardBackground,
            in: RoundedRectangle(cornerRadius: 24, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
    }

    // MARK: - Floating Batch Action Bar (aligned with IMG_2669.heic)

    private var floatingBatchActionBar: some View {
        HStack(spacing: 10) {
            Button {
                showMoveSheet = true
            } label: {
                Label(l10n.t("library.batch_move"), systemImage: "folder")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .padding(.horizontal, 14)
                    .frame(height: 40)
                    .quietGlassCapsule(interactive: true)
            }
            .buttonStyle(.plain)

            Button {
                showDeleteConfirm = true
            } label: {
                Label("\(l10n.t("library.batch_delete")) (\(selectedIds.count))", systemImage: "trash")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(height: 40)
                    .background(QuietGlassColors.danger, in: Capsule())
            }
            .buttonStyle(.plain)

            Button {
                let ordered = filteredQuestions
                    .filter { selectedIds.contains($0.id) }
                    .map(\.id)
                router.openPrintPreview(questionIds: ordered)
            } label: {
                Label("\(l10n.t("library.batch_print")) (\(selectedIds.count))", systemImage: "printer")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(height: 40)
                    .background(QuietGlassColors.accentBlue, in: Capsule())
            }
            .buttonStyle(.plain)
        }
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
            List {
                Button {
                    onSelect(nil)
                } label: {
                    Label(l10n.t("library.unfiled"), systemImage: "folder.badge.questionmark")
                        .foregroundStyle(QuietGlassColors.inkPrimary)
                }

                ForEach(folders, id: \.id) { folder in
                    Button {
                        onSelect(folder.id)
                    } label: {
                        Label(folder.name, systemImage: "folder")
                            .foregroundStyle(QuietGlassColors.inkPrimary)
                    }
                }

                Section(l10n.t("library.new_folder")) {
                    HStack {
                        TextField(l10n.t("library.folder_name"), text: $newName)
                        Button(l10n.t("common.save")) {
                            onCreateFolder(newName)
                            newName = ""
                        }
                        .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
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
