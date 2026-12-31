import SwiftUI

struct LibraryView: View {
    @Environment(MistakeCoreService.self) private var core
    @Environment(AppRouter.self) private var router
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
                    VStack(alignment: .leading, spacing: 14) {
                        headerSection
                        searchBar
                        subjectFilterRow
                        folderFilterRow

                        if filteredQuestions.isEmpty {
                            emptyStateCard
                                .padding(.top, 24)
                        } else {
                            questionCollection
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .padding(.bottom, isSelecting ? 104 : 28)
                }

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
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
            }
            .confirmationDialog(
                NSLocalizedString("library.delete_confirm_title", comment: ""),
                isPresented: $showDeleteConfirm,
                titleVisibility: .visible
            ) {
                Button(
                    String(
                        format: NSLocalizedString("library.delete_confirm_message", comment: ""),
                        selectedIds.count
                    ),
                    role: .destructive
                ) {
                    try? core.deleteQuestions(ids: Array(selectedIds))
                    exitSelectionMode()
                }
                Button(NSLocalizedString("common.cancel", comment: ""), role: .cancel) {}
            }
            .alert(NSLocalizedString("library.new_folder", comment: ""), isPresented: $showNewFolderAlert) {
                TextField(NSLocalizedString("library.folder_name", comment: ""), text: $newFolderName)
                Button(NSLocalizedString("common.save", comment: "")) {
                    createFolder(name: newFolderName)
                    newFolderName = ""
                }
                Button(NSLocalizedString("common.cancel", comment: ""), role: .cancel) {
                    newFolderName = ""
                }
            }
        }
    }

    // MARK: - Header & Filters (NO top-right ⋮ button)

    private var headerSection: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(NSLocalizedString("library.title", comment: ""))
                .font(.largeTitle.weight(.bold))
                .foregroundStyle(QuietGlassColors.inkPrimary)

            Spacer()

            if !filteredQuestions.isEmpty || isSelecting {
                if isSelecting {
                    Button(
                        selectedIds.count == filteredQuestions.count
                            ? NSLocalizedString("library.deselect_all", comment: "")
                            : NSLocalizedString("library.select_all", comment: "")
                    ) {
                        if selectedIds.count == filteredQuestions.count {
                            selectedIds.removeAll()
                        } else {
                            selectedIds = Set(filteredQuestions.map(\.id))
                        }
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(QuietGlassColors.accentBlue)
                    .padding(.trailing, 8)
                }

                Button(
                    isSelecting
                        ? NSLocalizedString("common.done", comment: "")
                        : NSLocalizedString("library.select", comment: "")
                ) {
                    withAnimation(.snappy(duration: 0.22)) {
                        if isSelecting {
                            exitSelectionMode()
                        } else {
                            isSelecting = true
                        }
                    }
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(QuietGlassColors.accentBlue)
            }
        }
        .padding(.top, 6)
    }

    private var searchBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(QuietGlassColors.inkSecondary)

            TextField(
                NSLocalizedString("library.search_placeholder", comment: ""),
                text: $searchText
            )
            .font(.subheadline)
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
        .frame(height: 46)
        .background(
            QuietGlassColors.cardBackground,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(QuietGlassColors.hairline, lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(0.03), radius: 8, x: 0, y: 2)
    }

    private var subjectFilterRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                subjectPill(
                    title: NSLocalizedString("common.all", comment: ""),
                    isActive: selectedSubject == allSubjectToken
                ) {
                    selectedSubject = allSubjectToken
                }

                ForEach(availableSubjects, id: \.self) { subject in
                    subjectPill(title: subject, isActive: selectedSubject == subject) {
                        selectedSubject = subject
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func subjectPill(title: String, isActive: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.subheadline.weight(isActive ? .semibold : .medium))
                .foregroundStyle(isActive ? QuietGlassColors.activePillForeground : QuietGlassColors.inkPrimary)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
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

    private var folderFilterRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                folderChip(
                    title: NSLocalizedString("common.all", comment: ""),
                    icon: "tray.full",
                    isActive: selectedFolderId == nil && !filterUnfiledOnly
                ) {
                    selectedFolderId = nil
                    filterUnfiledOnly = false
                }

                folderChip(
                    title: NSLocalizedString("library.unfiled", comment: ""),
                    icon: "folder.badge.questionmark",
                    isActive: filterUnfiledOnly
                ) {
                    selectedFolderId = nil
                    filterUnfiledOnly = true
                }

                ForEach(core.folders, id: \.id) { folder in
                    folderChip(
                        title: folder.name,
                        icon: "folder",
                        isActive: selectedFolderId == folder.id
                    ) {
                        selectedFolderId = folder.id
                        filterUnfiledOnly = false
                    }
                }

                Button {
                    showNewFolderAlert = true
                } label: {
                    Image(systemName: "folder.badge.plus")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(QuietGlassColors.accentBlue)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(QuietGlassColors.accentBlueSoft, in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func folderChip(title: String, icon: String, isActive: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                Text(title)
                    .font(.caption.weight(isActive ? .semibold : .medium))
            }
            .foregroundStyle(isActive ? QuietGlassColors.accentBlue : QuietGlassColors.inkSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                isActive ? QuietGlassColors.accentBlueSoft : QuietGlassColors.noteSurface,
                in: Capsule()
            )
        }
        .buttonStyle(.plain)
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
            Image(systemName: "books.vertical")
                .font(.system(size: 38, weight: .light))
                .foregroundStyle(QuietGlassColors.accentBlue)
                .padding(.bottom, 2)

            Text(NSLocalizedString("library.empty_title", comment: ""))
                .font(.title3.weight(.semibold))
                .foregroundStyle(QuietGlassColors.inkPrimary)

            Text(NSLocalizedString("library.empty_subtitle", comment: ""))
                .font(.subheadline)
                .foregroundStyle(QuietGlassColors.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)

            Button {
                router.selectedTab = .capture
            } label: {
                Text(NSLocalizedString("library.go_capture", comment: ""))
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

    // MARK: - High-Opacity Frosted Batch Action Bar

    private var floatingBatchActionBar: some View {
        HStack(spacing: 10) {
            Text(String(format: NSLocalizedString("common.selected_count", comment: ""), selectedIds.count))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(QuietGlassColors.inkPrimary)
                .padding(.leading, 6)

            Spacer(minLength: 4)

            Button {
                let ordered = filteredQuestions
                    .filter { selectedIds.contains($0.id) }
                    .map(\.id)
                router.openPrintPreview(questionIds: ordered)
            } label: {
                Label(NSLocalizedString("library.batch_print", comment: ""), systemImage: "printer.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .frame(height: 40)
                    .background(QuietGlassColors.accentBlue, in: Capsule())
            }

            Button {
                showMoveSheet = true
            } label: {
                Image(systemName: "folder")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(QuietGlassColors.inkPrimary)
                    .frame(width: 40, height: 40)
                    .background(QuietGlassColors.noteSurface, in: Circle())
            }
            .accessibilityLabel(NSLocalizedString("library.batch_move", comment: ""))

            Button {
                showDeleteConfirm = true
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(QuietGlassColors.danger)
                    .frame(width: 40, height: 40)
                    .background(QuietGlassColors.dangerSoft, in: Circle())
            }
            .accessibilityLabel(NSLocalizedString("library.batch_delete", comment: ""))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            QuietGlassColors.cardBackground.opacity(0.88),
            in: RoundedRectangle(cornerRadius: 24, style: .continuous)
        )
        .quietGlassSurface(cornerRadius: 24, interactive: true)
    }

    // MARK: - Computed & Actions

    private var availableSubjects: [String] {
        let subjects = Set(
            core.questions
                .map { $0.subject.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        )
        return subjects.sorted()
    }

    private var filteredQuestions: [MistakeQuestion] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return core.questions
            .filter { q in
                if selectedSubject != allSubjectToken && q.subject != selectedSubject {
                    return false
                }
                if filterUnfiledOnly {
                    if let fid = q.folderId, !fid.isEmpty {
                        return false
                    }
                } else if let selectedFolderId, q.folderId != selectedFolderId {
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

    var body: some View {
        NavigationStack {
            List {
                Button {
                    onSelect(nil)
                } label: {
                    Label(NSLocalizedString("library.unfiled", comment: ""), systemImage: "folder.badge.questionmark")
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

                Section(NSLocalizedString("library.new_folder", comment: "")) {
                    HStack {
                        TextField(NSLocalizedString("library.folder_name", comment: ""), text: $newName)
                        Button(NSLocalizedString("common.save", comment: "")) {
                            onCreateFolder(newName)
                            newName = ""
                        }
                        .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .navigationTitle(NSLocalizedString("library.move_to_folder", comment: ""))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(NSLocalizedString("common.cancel", comment: "")) {
                        dismiss()
                    }
                }
            }
        }
    }
}
