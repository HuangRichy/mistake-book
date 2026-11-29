import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BookOpen,
  Check,
  CheckSquare,
  ChevronDown,
  Folder,
  FolderCog,
  FolderInput,
  Loader2,
  Printer,
  RotateCcw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { db, FOLDER_COLOR_PRESETS, softDeleteQuestions } from '../../db';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import {
  presentNativeAlert,
  useNativeFloatingActionBar,
  useNativeTopBar,
  type NativeTopBarItem,
  type NativeTopBarMenuOption,
} from '../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { BatchMoveFolderSheet, FolderManageSheet } from './FolderManageSheet';
import { QuestionCard } from './QuestionCard';
import { QuestionEditSheet, SUBJECT_OPTIONS } from './QuestionEditSheet';

const FILTER_SUBJECTS = ['全部', ...SUBJECT_OPTIONS] as const;
type SubjectFilter = (typeof FILTER_SUBJECTS)[number];

const FOLDER_FILTER_ALL = '__all__';
const FOLDER_FILTER_UNCATEGORIZED = '__uncategorized__';
type FolderFilter = typeof FOLDER_FILTER_ALL | typeof FOLDER_FILTER_UNCATEGORIZED | string;

const PAGE_SIZE = 25;
const EMPTY_QUESTIONS: MistakeQuestion[] = [];
const EMPTY_FOLDERS: FolderItem[] = [];

export interface LibraryPageProps {
  selectedIds: string[];
  isScrolled?: boolean;
  onToggleSelect: (id: string) => void;
  onSetSelectedIds: Dispatch<SetStateAction<string[]>>;
  onGoPrint: (ids: string[]) => void;
}

export function LibraryPage({
  selectedIds,
  isScrolled = false,
  onToggleSelect,
  onSetSelectedIds,
  onGoPrint,
}: LibraryPageProps) {
  const [activeFolder, setActiveFolder] = useState<FolderFilter>(FOLDER_FILTER_ALL);
  const [activeSubject, setActiveSubject] = useState<SubjectFilter>('全部');
  const [searchKeyword, setSearchKeyword] = useState('');
  const deferredSearchKeyword = useDeferredValue(searchKeyword);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [folderMenuPos, setFolderMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [folderManageOpen, setFolderManageOpen] = useState(false);
  const [batchMoveOpen, setBatchMoveOpen] = useState(false);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [batchDeleteError, setBatchDeleteError] = useState<string | null>(null);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const folderTriggerRef = useRef<HTMLButtonElement | null>(null);
  const folderPopoverRef = useRef<HTMLDivElement | null>(null);

  useBodyScrollLock(batchDeleteOpen);
  useHideNativeTabBar(batchDeleteOpen);

  useBackHandler(batchDeleteOpen, () => {
    if (batchDeleting) return true;
    void haptics.impactLight();
    setBatchDeleteOpen(false);
    setBatchDeleteError(null);
    return true;
  });

  const closeFolderMenu = useCallback((restoreFocus = false) => {
    setFolderMenuOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => folderTriggerRef.current?.focus());
    }
  }, []);

  const openFolderMenu = useCallback(() => {
    const rect = folderTriggerRef.current?.getBoundingClientRect();
    if (rect) {
      const menuWidth = 240;
      const maxLeft = Math.max(12, window.innerWidth - menuWidth - 12);
      setFolderMenuPos({
        top: Math.max(12, Math.round(rect.bottom + 8)),
        left: Math.min(Math.max(12, Math.round(rect.left)), maxLeft),
      });
    }
    setFolderMenuOpen(true);
  }, []);

  useBackHandler(
    folderMenuOpen &&
      !folderManageOpen &&
      !batchMoveOpen &&
      !batchDeleteOpen &&
      !editingId,
    () => {
      void haptics.impactLight();
      closeFolderMenu(false);
      return true;
    },
  );

  // 打开下拉菜单时自动聚焦首项，监听 Esc / 页面滚动 / 窗口缩放自动收起
  useEffect(() => {
    if (!folderMenuOpen) return;

    const rafId = window.requestAnimationFrame(() => {
      const container = folderPopoverRef.current;
      if (!container) return;
      const activeItem =
        container.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
        container.querySelector<HTMLButtonElement>('[role^="menuitem"]');
      activeItem?.focus();
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeFolderMenu(true);
      }
    };

    const handleScrollOrResize = (e: Event) => {
      if (
        e.type === 'scroll' &&
        folderPopoverRef.current &&
        e.target instanceof Node &&
        folderPopoverRef.current.contains(e.target)
      ) {
        return;
      }
      closeFolderMenu(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
    };
  }, [folderMenuOpen, closeFolderMenu]);

  // 键盘上下方向键、Home / End 在菜单项间循环移动焦点
  const handleFolderMenuKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const items = Array.from(
        folderPopoverRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? [],
      );
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(currentIdx + 1 + items.length) % items.length]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(currentIdx - 1 + items.length) % items.length]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1]?.focus();
      } else if (e.key === 'Tab') {
        closeFolderMenu(false);
      }
    },
    [closeFolderMenu],
  );

  // 使用 useLiveQuery 响应式读取未删除错题，按 createdAt 倒序排列
  const questions = useLiveQuery(
    async () => {
      const list = await db.questions.orderBy('createdAt').reverse().toArray();
      return list.filter((q) => q.deleted !== true);
    },
    [],
    undefined as MistakeQuestion[] | undefined,
  );

  // 响应式读取未删除来源文件夹，按创建时间正序排列
  const folders = useLiveQuery(
    async () => {
      const list = await db.folders.orderBy('createdAt').toArray();
      return list.filter((f) => f.deleted !== true);
    },
    [],
    undefined as FolderItem[] | undefined,
  );

  const allQuestions = questions ?? EMPTY_QUESTIONS;
  const activeFolders = folders ?? EMPTY_FOLDERS;
  const isLoading = questions === undefined;

  const folderMap = useMemo(() => {
    const map = new Map<string, FolderItem>();
    for (const f of activeFolders) {
      map.set(f.id, f);
    }
    return map;
  }, [activeFolders]);

  // 若当前筛选的文件夹被远端同步删除，自动切回「全部」
  useEffect(() => {
    if (
      folders !== undefined &&
      activeFolder !== FOLDER_FILTER_ALL &&
      activeFolder !== FOLDER_FILTER_UNCATEGORIZED &&
      !folderMap.has(activeFolder)
    ) {
      setActiveFolder(FOLDER_FILTER_ALL);
    }
  }, [folders, activeFolder, folderMap]);

  // 自动淡出批量归档轻提示
  useEffect(() => {
    if (!archiveNotice) return;
    const timer = window.setTimeout(() => setArchiveNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [archiveNotice]);

  // 统计各来源文件夹及「未分类」有效题数
  const { folderCounts, uncategorizedCount } = useMemo(() => {
    const counts: Record<string, number> = {};
    let uncategorized = 0;
    for (const q of allQuestions) {
      const fid = q.folderId?.trim();
      if (fid && folderMap.has(fid)) {
        counts[fid] = (counts[fid] ?? 0) + 1;
      } else {
        uncategorized += 1;
      }
    }
    return { folderCounts: counts, uncategorizedCount: uncategorized };
  }, [allQuestions, folderMap]);

  // 先按来源文件夹筛选，再基于该集合统计各学科题数
  const folderFilteredQuestions = useMemo(() => {
    if (activeFolder === FOLDER_FILTER_ALL) {
      return allQuestions;
    }
    if (activeFolder === FOLDER_FILTER_UNCATEGORIZED) {
      return allQuestions.filter((q) => {
        const fid = q.folderId?.trim();
        return !fid || !folderMap.has(fid);
      });
    }
    return allQuestions.filter((q) => (q.folderId?.trim() || '') === activeFolder);
  }, [allQuestions, activeFolder, folderMap]);

  // 各学科题目数量统计（未归类到预设 5 大科目的均归入“其他”）
  const subjectCounts = useMemo(() => {
    const counts: Record<string, number> = { 全部: folderFilteredQuestions.length };
    const coreSubjects = new Set<string>(['数学', '物理', '化学', '英语', '语文']);
    for (const q of folderFilteredQuestions) {
      const normalized = coreSubjects.has(q.subject) ? q.subject : '其他';
      counts[normalized] = (counts[normalized] ?? 0) + 1;
    }
    return counts;
  }, [folderFilteredQuestions]);

  // 文件夹 + 学科 + 延迟防抖关键词复合筛选
  const filteredQuestions = useMemo(() => {
    const keyword = deferredSearchKeyword.trim().toLowerCase();
    const coreSubjects = new Set<string>(['数学', '物理', '化学', '英语', '语文']);

    return folderFilteredQuestions.filter((q) => {
      if (activeSubject !== '全部') {
        const normalized = coreSubjects.has(q.subject) ? q.subject : '其他';
        if (normalized !== activeSubject) {
          return false;
        }
      }

      if (!keyword) {
        return true;
      }

      const fid = q.folderId?.trim();
      const folderName = fid ? folderMap.get(fid)?.name ?? '' : '';
      const haystack = [
        q.subject,
        folderName,
        q.markdownContent,
        q.userNote ?? '',
        q.aiAnalysis ?? '',
        ...(q.tags ?? []),
      ]
        .join(' ')
        .toLowerCase();

      return haystack.includes(keyword);
    });
  }, [folderFilteredQuestions, activeSubject, deferredSearchKeyword, folderMap]);

  // 切换文件夹、学科或搜索词时重置分页数量，控制首屏 DOM 与图片解码峰值
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [activeFolder, activeSubject, deferredSearchKeyword]);

  const visibleQuestions = useMemo(
    () => filteredQuestions.slice(0, visibleCount),
    [filteredQuestions, visibleCount],
  );
  const remainingCount = Math.max(0, filteredQuestions.length - visibleQuestions.length);

  // 仅保留当前仍未删除的有效选中 ID
  const activeIdSet = useMemo(
    () => new Set(allQuestions.map((q) => q.id)),
    [allQuestions],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => activeIdSet.has(id)),
    [selectedIds, activeIdSet],
  );

  // 删除或同步删除题目后，自动清理 selectedPrintIds 中的失效 ID
  useEffect(() => {
    if (isLoading || selectedIds.length === 0) return;
    if (validSelectedIds.length !== selectedIds.length) {
      onSetSelectedIds(validSelectedIds);
    }
  }, [isLoading, selectedIds.length, validSelectedIds, onSetSelectedIds]);

  const allFilteredSelected =
    filteredQuestions.length > 0 &&
    filteredQuestions.every((q) => selectedSet.has(q.id));

  // 一键全选 / 取消全选当前筛选结果（单次状态更新 + 震动一次）
  const handleToggleSelectFiltered = () => {
    void haptics.selection();
    const filteredIds = filteredQuestions.map((q) => q.id);
    const filteredIdSet = new Set(filteredIds);
    if (allFilteredSelected) {
      onSetSelectedIds((prev) => prev.filter((id) => !filteredIdSet.has(id)));
    } else {
      onSetSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of filteredIds) {
          next.add(id);
        }
        return Array.from(next);
      });
    }
  };

  // 清空所有勾选（单次状态更新 + 震动一次）
  const handleClearSelection = () => {
    void haptics.impactLight();
    onSetSelectedIds([]);
  };

  // 若云同步等后台操作导致已选错题清空为 0，自动收起批量删除弹窗
  useEffect(() => {
    if (batchDeleteOpen && !batchDeleting && validSelectedIds.length === 0) {
      setBatchDeleteOpen(false);
      setBatchDeleteError(null);
    }
  }, [batchDeleteOpen, batchDeleting, validSelectedIds.length]);

  const handleConfirmBatchDelete = async () => {
    if (batchDeleting || validSelectedIds.length === 0) return;
    setBatchDeleting(true);
    setBatchDeleteError(null);
    try {
      const targetIds = [...validSelectedIds];
      const deletedCount = await softDeleteQuestions(targetIds);
      if (editingId && targetIds.includes(editingId)) {
        localDeletedIdRef.current = editingId;
        setEditingId(null);
      }
      onSetSelectedIds([]);
      setBatchDeleteOpen(false);
      setBatchDeleteError(null);
      void haptics.notifySuccess();
      setArchiveNotice(
        deletedCount > 0 ? `已删除 ${deletedCount} 道错题` : '所选错题已删除',
      );
    } catch (err) {
      void haptics.notifyWarning();
      const errMsg =
        err instanceof Error ? `批量删除失败：${err.message}` : '批量删除失败，请重试';
      if (isNativeIOSPlatform()) {
        void presentNativeAlert({
          title: '批量删除失败',
          message: errMsg,
          actions: [{ id: 'ok', title: '知道了', style: 'default' }],
        });
      } else {
        setBatchDeleteError(errMsg);
      }
    } finally {
      setBatchDeleting(false);
    }
  };

  const confirmBatchDeleteRef = useRef(handleConfirmBatchDelete);
  confirmBatchDeleteRef.current = handleConfirmBatchDelete;

  const libraryTopBarHandlersRef = useRef({
    clearSelection: handleClearSelection,
    toggleSelectFiltered: handleToggleSelectFiltered,
    goPrint: onGoPrint,
  });
  libraryTopBarHandlersRef.current = {
    clearSelection: handleClearSelection,
    toggleSelectFiltered: handleToggleSelectFiltered,
    goPrint: onGoPrint,
  };

  const localDeletedIdRef = useRef<string | null>(null);

  const handleEditQuestion = useCallback((q: MistakeQuestion) => {
    void haptics.impactLight();
    localDeletedIdRef.current = null;
    setEditingId(q.id);
  }, []);

  const handleDeletedQuestion = useCallback(
    (deletedId: string) => {
      localDeletedIdRef.current = deletedId;
      onSetSelectedIds((prev) => prev.filter((id) => id !== deletedId));
    },
    [onSetSelectedIds],
  );

  const editingQuestion = useMemo(
    () => (editingId ? allQuestions.find((q) => q.id === editingId) ?? null : null),
    [editingId, allQuestions],
  );

  // 若正在编辑的题目因后台云同步被远端删除，主动清理 editingId 并弹出轻提示
  useEffect(() => {
    if (isLoading || !editingId || editingQuestion) return;
    const wasLocalDelete = localDeletedIdRef.current === editingId;
    localDeletedIdRef.current = null;
    setEditingId(null);
    if (!wasLocalDelete) {
      setArchiveNotice('当前编辑的错题已在其他设备同步删除，已自动退出编辑');
    }
  }, [isLoading, editingId, editingQuestion]);

  const activeFolderTitle =
    activeFolder === FOLDER_FILTER_ALL
      ? '全部错题'
      : activeFolder === FOLDER_FILTER_UNCATEGORIZED
        ? '未分类'
        : folderMap.get(activeFolder)?.name ?? '全部错题';

  const activeFolderDotColor =
    activeFolder !== FOLDER_FILTER_ALL && activeFolder !== FOLDER_FILTER_UNCATEGORIZED
      ? folderMap.get(activeFolder)?.color
      : undefined;

  const isNativeIOS = isNativeIOSPlatform();
  const hasFloatingBar = validSelectedIds.length > 0;

  const handleRequestBatchDelete = useCallback(() => {
    if (batchDeleting || validSelectedIds.length === 0) return;
    if (isNativeIOS) {
      void presentNativeAlert({
        title: '删除已选错题',
        message: `确定删除已选的 ${validSelectedIds.length} 道错题吗？此操作将同步移除云端记录，无法撤销。`,
        actions: [
          { id: 'cancel', title: '取消', style: 'cancel' },
          { id: 'delete', title: '删除', style: 'destructive' },
        ],
      }).then((actionId) => {
        if (actionId === 'delete') {
          void confirmBatchDeleteRef.current();
        }
      });
      return;
    }
    void haptics.impactLight();
    setBatchDeleteError(null);
    setBatchDeleteOpen(true);
  }, [batchDeleting, validSelectedIds.length, isNativeIOS]);

  // iOS 原生液态玻璃顶栏：左侧原生文件夹 Menu + 右侧选择/取消/打印
  const nativeLibraryTopBar = useMemo(() => {
    if (!isNativeIOS) return null;

    const folderMenuOptions: NativeTopBarMenuOption[] = [
      {
        id: FOLDER_FILTER_ALL,
        title: `全部错题 (${allQuestions.length})`,
        icon: 'folder',
        checked: activeFolder === FOLDER_FILTER_ALL,
      },
      {
        id: FOLDER_FILTER_UNCATEGORIZED,
        title: `未分类 (${uncategorizedCount})`,
        icon: 'folder',
        checked: activeFolder === FOLDER_FILTER_UNCATEGORIZED,
      },
      ...activeFolders.map((folder) => ({
        id: folder.id,
        title: `${folder.name} (${folderCounts[folder.id] ?? 0})`,
        icon: 'folder',
        checked: activeFolder === folder.id,
      })),
      {
        id: '__manage_folders__',
        title: '管理文件夹',
        icon: 'slider.horizontal.3',
        dividerBefore: true,
      },
    ];

    const rightItems: NativeTopBarItem[] = hasFloatingBar
      ? [{ id: 'clear_selection', title: '取消' }]
      : [
          {
            id: 'select_toggle',
            title: '选择',
            disabled: filteredQuestions.length === 0,
          },
          { id: 'print', icon: 'printer' },
        ];

    return {
      priority: 15,
      leftItems: [
        {
          id: 'folder_menu',
          title: activeFolderTitle,
          icon: 'folder',
          menu: folderMenuOptions,
        },
      ],
      rightItems,
      onItemPress: (itemId: string) => {
        if (itemId === 'clear_selection') {
          libraryTopBarHandlersRef.current.clearSelection();
        } else if (itemId === 'select_toggle') {
          libraryTopBarHandlersRef.current.toggleSelectFiltered();
        } else if (itemId === 'print') {
          libraryTopBarHandlersRef.current.goPrint([]);
        }
      },
      onMenuSelect: (_itemId: string, optionId: string) => {
        if (optionId === '__manage_folders__') {
          setFolderManageOpen(true);
        } else {
          setActiveFolder(optionId);
        }
      },
    };
  }, [
    isNativeIOS,
    activeFolder,
    activeFolderTitle,
    allQuestions.length,
    uncategorizedCount,
    activeFolders,
    folderCounts,
    hasFloatingBar,
    filteredQuestions.length,
  ]);

  useNativeTopBar(nativeLibraryTopBar);

  // iOS 原生多选批量操作悬浮栏（GlassEffectContainer 承载：移动 / 删除(红) / 打印(蓝)）
  const nativeLibraryFloatingBar = useMemo(() => {
    if (!isNativeIOS || !hasFloatingBar) return null;
    return {
      mode: 'actions' as const,
      priority: 15,
      title: '',
      actions: [
        { id: 'move', title: '移动', icon: 'folder', disabled: batchDeleting },
        {
          id: 'delete',
          title: `删除 (${validSelectedIds.length})`,
          icon: 'trash',
          role: 'destructive' as const,
          disabled: batchDeleting,
          loading: batchDeleting,
        },
        {
          id: 'print',
          title: `打印 (${validSelectedIds.length})`,
          icon: 'printer',
          role: 'primary' as const,
          disabled: batchDeleting,
        },
      ],
      onActionPress: (actionId: string) => {
        if (actionId === 'move') {
          setBatchMoveOpen(true);
        } else if (actionId === 'delete') {
          handleRequestBatchDelete();
        } else if (actionId === 'print') {
          onGoPrint(validSelectedIds);
        }
      },
    };
  }, [
    isNativeIOS,
    hasFloatingBar,
    validSelectedIds,
    batchDeleting,
    handleRequestBatchDelete,
    onGoPrint,
  ]);

  useNativeFloatingActionBar(nativeLibraryFloatingBar);

  return (
    <div className={`flex min-h-full flex-col ${hasFloatingBar ? 'pb-28' : 'pb-4'}`}>
      {/* Web / Android：Apple Notes 风格大标题文件夹下拉栏 + 打印按钮（iOS 原生端由原生液态玻璃顶栏接管） */}
      {!isNativeIOS && (
      <div
        className="no-print px-5 pb-2.5 transition-all duration-200"
        style={{
          paddingTop: 'calc(env(safe-area-inset-top) + 18px)',
          opacity: isScrolled ? 0.18 : 1,
          transform: isScrolled ? 'translateY(-4px) scale(0.985)' : 'translateY(0) scale(1)',
          transformOrigin: 'left center',
        }}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="relative min-w-0">
            <button
              ref={folderTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={folderMenuOpen}
              onClick={() => {
                void haptics.selection();
                if (folderMenuOpen) {
                  closeFolderMenu(false);
                } else {
                  openFolderMenu();
                }
              }}
              className="group inline-flex max-w-full items-center gap-1.5 text-left active:opacity-75"
            >
              {activeFolderDotColor && (
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: activeFolderDotColor }}
                />
              )}
              <h1 className="lg-large-title truncate">{activeFolderTitle}</h1>
              <ChevronDown
                className={`h-5 w-5 shrink-0 text-[var(--lg-text-tertiary)] transition-transform duration-200 ${
                  folderMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {/* 原生风格来源文件夹下拉菜单：通过 Portal 挂载至 document.body，彻底脱离透明下滑标题容器 */}
            {folderMenuOpen &&
              folderMenuPos &&
              typeof document !== 'undefined' &&
              createPortal(
                <>
                  <div
                    aria-hidden="true"
                    onClick={() => closeFolderMenu(false)}
                    className="no-print fixed inset-0 z-40 bg-transparent"
                  />
                  <div
                    ref={folderPopoverRef}
                    role="menu"
                    aria-label="切换来源文件夹"
                    onKeyDown={handleFolderMenuKeyDown}
                    style={{
                      position: 'fixed',
                      top: `${folderMenuPos.top}px`,
                      left: `${folderMenuPos.left}px`,
                    }}
                    className="no-print lg-popover z-50 w-60 overflow-hidden p-1.5"
                  >
                    <div className="no-scrollbar max-h-64 space-y-0.5 overflow-y-auto">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={activeFolder === FOLDER_FILTER_ALL}
                        onClick={() => {
                          void haptics.selection();
                          setActiveFolder(FOLDER_FILTER_ALL);
                          closeFolderMenu(true);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)]"
                      >
                        <span className="truncate">全部错题</span>
                        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--lg-text-tertiary)]">
                          <span>{allQuestions.length}</span>
                          {activeFolder === FOLDER_FILTER_ALL && (
                            <Check className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                          )}
                        </span>
                      </button>

                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={activeFolder === FOLDER_FILTER_UNCATEGORIZED}
                        onClick={() => {
                          void haptics.selection();
                          setActiveFolder(FOLDER_FILTER_UNCATEGORIZED);
                          closeFolderMenu(true);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)]"
                      >
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-tertiary)]" />
                          <span className="truncate">未分类</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--lg-text-tertiary)]">
                          <span>{uncategorizedCount}</span>
                          {activeFolder === FOLDER_FILTER_UNCATEGORIZED && (
                            <Check className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                          )}
                        </span>
                      </button>

                      {activeFolders.map((folder) => {
                        const isActive = activeFolder === folder.id;
                        const count = folderCounts[folder.id] ?? 0;
                        return (
                          <button
                            key={folder.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isActive}
                            onClick={() => {
                              void haptics.selection();
                              setActiveFolder(folder.id);
                              closeFolderMenu(true);
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)]"
                          >
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{
                                  backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0],
                                }}
                              />
                              <span className="truncate">{folder.name}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--lg-text-tertiary)]">
                              <span>{count}</span>
                              {isActive && (
                                <Check className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="mt-1 border-t border-[var(--lg-separator)] pt-1">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          void haptics.impactLight();
                          closeFolderMenu(false);
                          setFolderManageOpen(true);
                        }}
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-[var(--lg-accent)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)]"
                      >
                        <FolderCog className="h-3.5 w-3.5 shrink-0" />
                        <span>管理文件夹</span>
                      </button>
                    </div>
                  </div>
                </>,
                document.body,
              )}
          </div>

          {/* 唯一打印入口（未勾选题目时在顶栏显示轻量图标；勾选后交由底部悬浮条承接，杜绝重复按钮） */}
          {!hasFloatingBar && (
            <button
              type="button"
              onClick={() => onGoPrint([])}
              title="排版打印"
              aria-label="排版打印"
              className="lg-pill-btn flex h-9 w-9 shrink-0 items-center justify-center text-[var(--lg-text-secondary)] active:scale-95"
            >
              <Printer className="h-[17px] w-[17px]" />
            </button>
          )}
        </div>
      </div>
      )}

      {/* 搜索栏 + 单排中性灰学科切换 */}
      <div
        className="space-y-2.5 px-4"
        style={
          isNativeIOS
            ? { paddingTop: 'calc(env(safe-area-inset-top) + 58px)' }
            : undefined
        }
      >
        <div className="relative flex h-10 items-center rounded-full bg-[var(--lg-surface-secondary)] px-3.5">
          <Search className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
          <input
            type="search"
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
            placeholder="搜索错题、公式、标签…"
            aria-label="搜索错题"
            className="h-full w-full bg-transparent pl-2.5 pr-7 text-[14px] text-[var(--lg-text)] placeholder:text-[var(--lg-text-tertiary)] focus:outline-none"
          />
          {searchKeyword && (
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setSearchKeyword('');
              }}
              aria-label="清空搜索词"
              className="absolute right-2 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)] active:scale-90"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* 单排中性灰学科切换 */}
        <div
          role="tablist"
          aria-label="按学科筛选"
          className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 py-0.5"
        >
          {FILTER_SUBJECTS.map((subj) => {
            const isActive = activeSubject === subj;
            const count = subjectCounts[subj] ?? 0;
            return (
              <button
                key={subj}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  if (activeSubject !== subj) {
                    void haptics.selection();
                    setActiveSubject(subj);
                  }
                }}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-[12px] font-medium transition-colors active:scale-95 ${
                  isActive
                    ? 'bg-[var(--lg-text)] text-[var(--lg-surface)]'
                    : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                }`}
              >
                <span>{subj}</span>
                {count > 0 && (
                  <span
                    className={`text-[10px] ${
                      isActive ? 'opacity-75' : 'text-[var(--lg-text-tertiary)]'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {archiveNotice && (
          <div className="flex items-center justify-between rounded-2xl border border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-green)]">
            <span>{archiveNotice}</span>
            <button
              type="button"
              onClick={() => setArchiveNotice(null)}
              aria-label="关闭提示"
              className="rounded-full p-0.5"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 统计与批量勾选栏 */}
        {!isLoading && allQuestions.length > 0 && (
          <div className="flex items-center justify-between px-1 text-[12px] text-[var(--lg-text-tertiary)]">
            <span className="min-w-0 truncate">
              {filteredQuestions.length} 道错题
            </span>
            {filteredQuestions.length > 0 && (
              <button
                type="button"
                onClick={handleToggleSelectFiltered}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-accent-soft)]"
              >
                {allFilteredSelected ? (
                  <>
                    <CheckSquare className="h-3.5 w-3.5" />
                    取消全选
                  </>
                ) : (
                  <>
                    <Square className="h-3.5 w-3.5" />
                    全选
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 错题列表区域 */}
      <div className="flex-1 space-y-3 px-4 pt-3">
        {isLoading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((idx) => (
              <div key={idx} className="lg-card h-32 animate-pulse p-4">
                <div className="mb-3 flex gap-2">
                  <div className="h-5 w-12 rounded-md bg-[var(--lg-surface-tertiary)]" />
                  <div className="h-5 w-16 rounded-md bg-[var(--lg-surface-secondary)]" />
                </div>
                <div className="space-y-2">
                  <div className="h-3.5 w-full rounded bg-[var(--lg-surface-secondary)]" />
                  <div className="h-3.5 w-4/5 rounded bg-[var(--lg-surface-secondary)]" />
                </div>
              </div>
            ))}
          </div>
        ) : allQuestions.length === 0 ? (
          <div className="lg-card mt-8 flex flex-col items-center justify-center border-dashed px-6 py-12 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--lg-surface-secondary)] text-[var(--lg-text-tertiary)]">
              <BookOpen className="h-6 w-6" />
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--lg-text)]">
              还没有错题
            </h3>
            <p className="mt-1 text-[12px] text-[var(--lg-text-secondary)]">
              前往「拍题」拍下试卷即可自动收录
            </p>
          </div>
        ) : filteredQuestions.length === 0 ? (
          <div className="lg-card mt-8 flex flex-col items-center justify-center border-dashed px-6 py-10 text-center">
            <p className="text-[15px] font-semibold text-[var(--lg-text)]">
              没有匹配的错题
            </p>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setActiveFolder(FOLDER_FILTER_ALL);
                setActiveSubject('全部');
                setSearchKeyword('');
              }}
              className="lg-pill-btn mt-4 h-9 px-4 text-[12px] font-medium"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重置筛选
            </button>
          </div>
        ) : (
          <>
            {visibleQuestions.map((question) => {
              const fid = question.folderId?.trim();
              return (
                <QuestionCard
                  key={question.id}
                  question={question}
                  folder={fid ? folderMap.get(fid) : undefined}
                  selected={selectedSet.has(question.id)}
                  onToggleSelect={onToggleSelect}
                  onEdit={handleEditQuestion}
                />
              );
            })}

            {remainingCount > 0 && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setVisibleCount((prev) => prev + PAGE_SIZE);
                  }}
                  className="lg-pill-btn h-10 px-5 text-[13px] font-semibold text-[var(--lg-accent)]"
                >
                  <ChevronDown className="h-4 w-4" />
                  <span>加载更多（剩余 {remainingCount} 题）</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Web / Android：形态变化悬浮操作胶囊（iOS 原生端由 NativeIOSKit 多按钮液态玻璃操作栏接管） */}
      {!isNativeIOS && hasFloatingBar && (
        <div
          className="no-print lg-animate-spring-up fixed left-3 right-3 z-30 mx-auto max-w-md"
          style={{ bottom: 'calc(84px + env(safe-area-inset-bottom))' }}
        >
          <div className="lg-capsule flex items-center justify-between gap-1.5 p-1.5">
            <button
              type="button"
              onClick={handleClearSelection}
              aria-label="清空已选"
              title="清空已选"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--lg-surface-tertiary)]/80 text-[var(--lg-text-secondary)] transition active:scale-95"
            >
              <X className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setBatchMoveOpen(true);
              }}
              className="lg-pill-btn h-9 shrink-0 whitespace-nowrap px-2.5 text-[12px] font-semibold text-[var(--lg-text)]"
            >
              <FolderInput className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
              <span>移动</span>
            </button>

            <button
              type="button"
              onClick={handleRequestBatchDelete}
              className="inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--lg-red)]/25 bg-[var(--lg-red-soft)] px-2.5 text-[12px] font-semibold text-[var(--lg-red)] transition active:scale-95"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              <span>删除 ({validSelectedIds.length})</span>
            </button>

            <button
              type="button"
              onClick={() => onGoPrint(validSelectedIds)}
              className="lg-primary-pill h-9 min-w-0 flex-1 whitespace-nowrap px-3 text-[12px] font-semibold"
            >
              <Printer className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">打印 ({validSelectedIds.length})</span>
            </button>
          </div>
        </div>
      )}

      {/* Web / Android 批量删除二次确认弹窗（iOS 端使用原生 UIAlertController） */}
      {!isNativeIOS && batchDeleteOpen &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="batch-delete-dialog-title"
            className="fixed inset-0 z-[90] flex items-center justify-center bg-black/45 px-6 backdrop-blur-[2px]"
            onClick={() => {
              if (!batchDeleting) {
                setBatchDeleteOpen(false);
                setBatchDeleteError(null);
              }
            }}
          >
            <div
              className="w-full max-w-xs overflow-hidden rounded-[22px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-2 px-5 pb-4 pt-5 text-center">
                <h3
                  id="batch-delete-dialog-title"
                  className="text-[16px] font-semibold text-[var(--lg-text)]"
                >
                  删除已选错题
                </h3>
                <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                  确定删除已选的 {validSelectedIds.length} 道错题吗？此操作将同步移除云端记录，无法撤销。
                </p>
                {batchDeleteError && (
                  <p
                    role="alert"
                    className="rounded-xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3 py-2 text-left text-[12px] font-medium leading-relaxed text-[var(--lg-red)]"
                  >
                    {batchDeleteError}
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 border-t border-[var(--lg-separator)]">
                <button
                  type="button"
                  disabled={batchDeleting}
                  onClick={() => {
                    void haptics.impactLight();
                    setBatchDeleteOpen(false);
                    setBatchDeleteError(null);
                  }}
                  className="min-h-[46px] border-r border-[var(--lg-separator)] text-[15px] font-medium text-[var(--lg-accent)] active:bg-[var(--lg-surface-secondary)] disabled:opacity-45"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={batchDeleting}
                  onClick={() => void handleConfirmBatchDelete()}
                  className="inline-flex min-h-[46px] items-center justify-center gap-1.5 text-[15px] font-semibold text-[var(--lg-red)] active:bg-[var(--lg-red-soft)] disabled:opacity-45"
                >
                  {batchDeleting && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>确认删除</span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* 来源文件夹管理抽屉 */}
      {folderManageOpen && (
        <FolderManageSheet
          folders={activeFolders}
          folderCounts={folderCounts}
          onClose={() => setFolderManageOpen(false)}
          onDeletedFolder={(deletedId) => {
            if (activeFolder === deletedId) {
              setActiveFolder(FOLDER_FILTER_ALL);
            }
          }}
        />
      )}

      {/* 批量移至文件夹抽屉 */}
      {batchMoveOpen && (
        <BatchMoveFolderSheet
          selectedIds={validSelectedIds}
          folders={activeFolders}
          onClose={() => setBatchMoveOpen(false)}
          onMoved={(targetName, movedCount) => {
            onSetSelectedIds([]);
            setArchiveNotice(
              movedCount > 0
                ? `已将 ${movedCount} 道错题移至「${targetName}」`
                : `所选错题已在「${targetName}」中`,
            );
          }}
        />
      )}

      {/* iOS 27 悬浮圆角底部编辑抽屉（条件挂载 + key 隔离，杜绝状态残留） */}
      {editingQuestion && (
        <QuestionEditSheet
          key={editingQuestion.id}
          question={editingQuestion}
          onClose={() => setEditingId(null)}
          onDeleted={handleDeletedQuestion}
        />
      )}
    </div>
  );
}
