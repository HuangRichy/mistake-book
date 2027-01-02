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
import { ModalShell } from '../../components/ModalShell';
import { db, FOLDER_COLOR_PRESETS, softDeleteQuestions } from '../../db';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import {
  hasNativeShellChrome,
  presentNativeAlert,
  useNativeFloatingActionBar,
  useNativeTopBar,
  type NativeTopBarItem,
  type NativeTopBarMenuOption,
} from '../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../utils/platform';
import { useIsTabActive } from '../../utils/tabActive';
import { useI18n } from '../../i18n';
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

// 跨 Tab 切换轻量内存快照：切回「错题本」首帧即渲染已有列表，消除骨架闪屏与顶部内容跳动
let cachedLibraryQuestions: MistakeQuestion[] | undefined;
let cachedLibraryFolders: FolderItem[] | undefined;

export interface LibraryPageProps {
  selectedIds: string[];
  isScrolled?: boolean;
  viewport?: import('../../hooks/useViewportMode').ViewportState;
  onToggleSelect: (id: string) => void;
  onSetSelectedIds: Dispatch<SetStateAction<string[]>>;
  onGoPrint: (ids: string[], folderId?: string | null) => void;
}

export function LibraryPage({
  selectedIds,
  isScrolled = false,
  viewport,
  onToggleSelect,
  onSetSelectedIds,
  onGoPrint,
}: LibraryPageProps) {
  const isDualLibrary = viewport?.mode === 'expanded-dual';
  const { t, getSubjectLabel } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const isTabActive = useIsTabActive();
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

  useEffect(() => {
    if (!isTabActive && folderMenuOpen) {
      setFolderMenuOpen(false);
    }
  }, [isTabActive, folderMenuOpen]);

  useBodyScrollLock(batchDeleteOpen);
  useHideNativeTabBar(batchDeleteOpen);

  useBackHandler(batchDeleteOpen, () => {
    if (batchDeleting) return true;
    void haptics.impactLight();
    setBatchDeleteOpen(false);
    setBatchDeleteError(null);
    return true;
  });

  useEffect(() => {
    if (!batchDeleteOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !batchDeleting) {
        e.preventDefault();
        void haptics.impactLight();
        setBatchDeleteOpen(false);
        setBatchDeleteError(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [batchDeleteOpen, batchDeleting]);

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

  // 使用 useLiveQuery 响应式读取未删除错题，按 createdAt 倒序排列（以模块快照为初始值避免切 Tab 跳动）
  const questions = useLiveQuery(
    async () => {
      const list = await db.questions.orderBy('createdAt').reverse().toArray();
      const active = list.filter((q) => q.deleted !== true);
      cachedLibraryQuestions = active;
      return active;
    },
    [],
    cachedLibraryQuestions,
  );

  // 响应式读取未删除来源文件夹，按创建时间正序排列
  const folders = useLiveQuery(
    async () => {
      const list = await db.folders.orderBy('createdAt').toArray();
      const active = list.filter((f) => f.deleted !== true);
      cachedLibraryFolders = active;
      return active;
    },
    [],
    cachedLibraryFolders,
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
        getSubjectLabel(q.subject),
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
  }, [folderFilteredQuestions, activeSubject, deferredSearchKeyword, folderMap, getSubjectLabel]);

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
        deletedCount > 0
          ? t('library.deletedNotice', { count: deletedCount })
          : t('library.deletedNoticeFallback'),
      );
    } catch (err) {
      void haptics.notifyWarning();
      const errMsg =
        err instanceof Error
          ? t('library.batchDeleteFailed', { error: err.message })
          : t('library.batchDeleteFailedGeneric');
      if (hasNativeShellChrome()) {
        void presentNativeAlert({
          title: t('library.batchDeleteFailedTitle'),
          message: errMsg,
          actions: [{ id: 'ok', title: t('common.gotIt'), style: 'default' }],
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

  const activePrintFolderId =
    activeFolder !== FOLDER_FILTER_ALL && activeFolder !== FOLDER_FILTER_UNCATEGORIZED
      ? activeFolder
      : null;

  const libraryTopBarHandlersRef = useRef({
    clearSelection: handleClearSelection,
    toggleSelectFiltered: handleToggleSelectFiltered,
    goPrint: (ids: string[]) => onGoPrint(ids, activePrintFolderId),
  });
  libraryTopBarHandlersRef.current = {
    clearSelection: handleClearSelection,
    toggleSelectFiltered: handleToggleSelectFiltered,
    goPrint: (ids: string[]) => onGoPrint(ids, activePrintFolderId),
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
      setArchiveNotice(t('library.remoteDeletedNotice'));
    }
  }, [isLoading, editingId, editingQuestion, t]);

  const activeFolderTitle =
    activeFolder === FOLDER_FILTER_ALL
      ? t('library.allQuestions')
      : activeFolder === FOLDER_FILTER_UNCATEGORIZED
        ? t('common.uncategorized')
        : folderMap.get(activeFolder)?.name ?? t('library.allQuestions');

  const activeFolderDotColor =
    activeFolder !== FOLDER_FILTER_ALL && activeFolder !== FOLDER_FILTER_UNCATEGORIZED
      ? folderMap.get(activeFolder)?.color
      : undefined;

  const isNativeIOSOnly = isNativeIOSPlatform();
  const isNativeIOS = hasNativeShellChrome();
  const useNativeLibraryTopBar = isNativeIOS && !isNativeIOSOnly;
  const hasFloatingBar = validSelectedIds.length > 0;

  const handleRequestBatchDelete = useCallback(() => {
    if (batchDeleting || validSelectedIds.length === 0) return;
    if (isNativeIOS) {
      void presentNativeAlert({
        title: t('library.batchDeleteConfirmTitle'),
        message: t('library.batchDeleteConfirmMessage', { count: validSelectedIds.length }),
        actions: [
          { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
          { id: 'delete', title: t('common.delete'), style: 'destructive' },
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
  }, [batchDeleting, validSelectedIds.length, isNativeIOS, t]);

  // iOS 主 Tab 改用页内 Web 液态玻璃同帧悬浮顶栏（零跨桥 IPC）；仅 HarmonyOS 继续复用原生 TopBar
  const nativeLibraryTopBar = useMemo(() => {
    if (!useNativeLibraryTopBar || !isTabActive || isLoading) return null;

    const folderMenuOptions: NativeTopBarMenuOption[] = [
      {
        id: FOLDER_FILTER_ALL,
        title: t('library.folderCount', {
          name: t('library.allQuestions'),
          count: allQuestions.length,
        }),
        icon: 'folder',
        checked: activeFolder === FOLDER_FILTER_ALL,
      },
      {
        id: FOLDER_FILTER_UNCATEGORIZED,
        title: t('library.folderCount', {
          name: t('common.uncategorized'),
          count: uncategorizedCount,
        }),
        icon: 'folder',
        checked: activeFolder === FOLDER_FILTER_UNCATEGORIZED,
      },
      ...activeFolders.map((folder) => ({
        id: folder.id,
        title: t('library.folderCount', {
          name: folder.name,
          count: folderCounts[folder.id] ?? 0,
        }),
        icon: 'folder',
        checked: activeFolder === folder.id,
      })),
      {
        id: '__manage_folders__',
        title: t('library.manageFolders'),
        icon: 'slider.horizontal.3',
        dividerBefore: true,
      },
    ];

    const rightItems: NativeTopBarItem[] = hasFloatingBar
      ? [{ id: 'clear_selection', title: t('common.cancel') }]
      : [
          {
            id: 'select_toggle',
            title: t('common.select'),
            disabled: filteredQuestions.length === 0,
          },
          { id: 'print', icon: 'printer' },
        ];

    return {
      priority: 15,
      tabIndex: 1,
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
    useNativeLibraryTopBar,
    isTabActive,
    isLoading,
    t,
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
    if (!isNativeIOS || !isTabActive || !hasFloatingBar) return null;
    return {
      mode: 'actions' as const,
      priority: 15,
      title: '',
      actions: [
        { id: 'move', title: t('common.move'), icon: 'folder', disabled: batchDeleting },
        {
          id: 'delete',
          title: t('library.deleteCount', { count: validSelectedIds.length }),
          icon: 'trash',
          role: 'destructive' as const,
          disabled: batchDeleting,
          loading: batchDeleting,
        },
        {
          id: 'print',
          title: t('library.printCount', { count: validSelectedIds.length }),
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
          onGoPrint(validSelectedIds, activePrintFolderId);
        }
      },
    };
  }, [
    isNativeIOS,
    isTabActive,
    hasFloatingBar,
    t,
    validSelectedIds,
    batchDeleting,
    handleRequestBatchDelete,
    onGoPrint,
    activePrintFolderId,
  ]);

  useNativeFloatingActionBar(nativeLibraryFloatingBar);

  return (
    <div className={`flex min-h-full flex-col ${hasFloatingBar ? 'pb-28' : 'pb-4'}`}>
      {/* 顶部栏：Android 采用 M3 Top App Bar（含多选上下文顶栏），Web/非原生沿用大标题栏，iOS 原生端由原生液态玻璃顶栏接管 */}
      {!isNativeIOS && isAndroidM3 && (
        <header
          className="no-print m3-top-app-bar"
          data-scrolled={isScrolled}
          data-contextual={hasFloatingBar}
        >
          {hasFloatingBar ? (
            <div className="m3-top-app-bar-row" data-has-leading="true">
              <button
                type="button"
                onClick={handleClearSelection}
                aria-label={t('library.clearSelection')}
                className="m3-icon-btn"
              >
                <X className="h-6 w-6" />
              </button>
              <h1 className="m3-top-app-bar-title tabular-nums">
                {t('library.selectedCount', { count: validSelectedIds.length })}
              </h1>
              {filteredQuestions.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleSelectFiltered}
                  aria-label={allFilteredSelected ? t('common.deselectAll') : t('common.selectAll')}
                  title={allFilteredSelected ? t('common.deselectAll') : t('common.selectAll')}
                  className="m3-icon-btn"
                  data-tone="primary"
                >
                  {allFilteredSelected ? (
                    <CheckSquare className="h-5 w-5" />
                  ) : (
                    <Square className="h-5 w-5" />
                  )}
                </button>
              )}
            </div>
          ) : (
            <div className="m3-top-app-bar-row">
              <div className="relative min-w-0 flex-1">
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
                  className="m3-state-layer inline-flex min-h-[48px] max-w-full items-center gap-2 rounded-full px-2 text-left"
                >
                  {activeFolderDotColor && (
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: activeFolderDotColor }}
                    />
                  )}
                  <h1 className="m3-top-app-bar-title">{activeFolderTitle}</h1>
                  <ChevronDown
                    className={`h-5 w-5 shrink-0 text-[var(--md-sys-color-on-surface-variant)] transition-transform duration-200 ${
                      folderMenuOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>
              </div>
              <div className="flex shrink-0 items-center">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setFolderManageOpen(true);
                  }}
                  title={t('library.manageFolders')}
                  aria-label={t('library.manageFolders')}
                  className="m3-icon-btn"
                >
                  <FolderCog className="h-5 w-5" />
                </button>
                <button
                  type="button"
                  onClick={() => onGoPrint([], activePrintFolderId)}
                  title={t('library.printLayout')}
                  aria-label={t('library.printLayout')}
                  className="m3-icon-btn"
                  data-tone="primary"
                >
                  <Printer className="h-5 w-5" />
                </button>
              </div>
            </div>
          )}
        </header>
      )}

      {!isNativeIOS && !isAndroidM3 && (
        <div
          className="no-print px-5 pb-3 transition-[opacity,transform] duration-200"
          style={{
            paddingTop: 'calc(var(--safe-top) + 20px)',
            opacity: isScrolled ? 0 : 1,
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
                className="group inline-flex max-w-full items-center gap-1.5 text-left active:opacity-70"
              >
                {activeFolderDotColor && (
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: activeFolderDotColor }}
                  />
                )}
                <h1 className="lg-large-title truncate">{activeFolderTitle}</h1>
                <ChevronDown
                  className={`h-5 w-5 shrink-0 text-[var(--lg-text-secondary)] transition-transform duration-200 ${
                    folderMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
            </div>

            {/* 唯一打印入口（未勾选题目时在顶栏显示轻量图标；勾选后交由底部悬浮条承接，杜绝重复按钮） */}
            {!hasFloatingBar && (
              <button
                type="button"
                onClick={() => onGoPrint([], activePrintFolderId)}
                title={t('library.printLayout')}
                aria-label={t('library.printLayout')}
                data-shape="circle"
                className="lg-glass-btn"
              >
                <Printer className="h-[19px] w-[19px]" strokeWidth={1.9} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* iOS 页内液态玻璃悬浮顶栏：与错题本主体同帧合成，零原生 TopBar IPC 往返；多选态切换为「取消」并保留原生底部操作栏 */}
      {isNativeIOSOnly && (
        <header
          className="no-print pointer-events-none fixed inset-x-0 md:left-[calc(56px+var(--safe-left,0px))] top-0 z-[30] flex items-center justify-between gap-2 px-4 pb-2"
          style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
        >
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
            className="pointer-events-auto lg-capsule inline-flex min-h-[40px] max-w-[60%] items-center gap-1.5 px-3.5 text-[15px] font-semibold text-[var(--lg-text)] transition-transform active:scale-[0.97]"
          >
            {activeFolderDotColor ? (
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: activeFolderDotColor }}
              />
            ) : (
              <Folder className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />
            )}
            <span className="truncate">{activeFolderTitle}</span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 text-[var(--lg-text-secondary)] transition-transform duration-200 ${
                folderMenuOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          <div className="pointer-events-auto lg-capsule inline-flex min-h-[40px] shrink-0 items-center overflow-hidden p-0.5">
            {hasFloatingBar ? (
              <button
                type="button"
                onClick={handleClearSelection}
                className="inline-flex min-h-[36px] items-center rounded-full px-3.5 text-[15px] font-medium text-[var(--lg-accent)] active:opacity-60"
              >
                {t('common.cancel')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={filteredQuestions.length === 0}
                  onClick={handleToggleSelectFiltered}
                  className="inline-flex min-h-[36px] items-center rounded-full px-3 text-[14.5px] font-medium text-[var(--lg-text)] active:opacity-60 disabled:opacity-35"
                >
                  {t('common.select')}
                </button>
                <span aria-hidden="true" className="h-4 w-px bg-[var(--lg-separator)]" />
                <button
                  type="button"
                  onClick={() => onGoPrint([], activePrintFolderId)}
                  title={t('library.printLayout')}
                  aria-label={t('library.printLayout')}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[var(--lg-text)] active:opacity-60"
                >
                  <Printer className="h-[17px] w-[17px]" />
                </button>
              </>
            )}
          </div>
        </header>
      )}

      {/* 来源文件夹下拉菜单：通过 Portal 挂载至 document.body，iOS / Web / Android 共用 */}
      {!useNativeLibraryTopBar &&
        isTabActive &&
        folderMenuOpen &&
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
              aria-label={t('library.switchFolderAria')}
              onKeyDown={handleFolderMenuKeyDown}
              style={{
                position: 'fixed',
                top: `${folderMenuPos.top}px`,
                left: `${folderMenuPos.left}px`,
              }}
              className={`no-print lg-popover z-50 w-60 overflow-hidden p-1.5 ${
                isAndroidM3 ? 'm3-menu-surface' : ''
              }`}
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
                  className={`flex w-full items-center justify-between gap-2 rounded-[14px] px-3 py-2 text-left text-[15px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)] ${
                    isAndroidM3 ? 'min-h-[48px]' : 'min-h-[44px]'
                  }`}
                >
                  <span className="truncate">{t('library.allQuestions')}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[13px] tabular-nums text-[var(--lg-text-secondary)]">
                    <span>{allQuestions.length}</span>
                    {activeFolder === FOLDER_FILTER_ALL && (
                      <Check className="h-4 w-4 text-[var(--lg-accent)]" strokeWidth={2.5} />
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
                  className={`flex w-full items-center justify-between gap-2 rounded-[14px] px-3 py-2 text-left text-[15px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)] ${
                    isAndroidM3 ? 'min-h-[48px]' : 'min-h-[44px]'
                  }`}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Folder className="h-4 w-4 shrink-0 text-[var(--lg-text-secondary)]" />
                    <span className="truncate">{t('common.uncategorized')}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[13px] tabular-nums text-[var(--lg-text-secondary)]">
                    <span>{uncategorizedCount}</span>
                    {activeFolder === FOLDER_FILTER_UNCATEGORIZED && (
                      <Check className="h-4 w-4 text-[var(--lg-accent)]" strokeWidth={2.5} />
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
                      className={`flex w-full items-center justify-between gap-2 rounded-[14px] px-3 py-2 text-left text-[15px] font-medium text-[var(--lg-text)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)] ${
                        isAndroidM3 ? 'min-h-[48px]' : 'min-h-[44px]'
                      }`}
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
                      <span className="flex shrink-0 items-center gap-1.5 text-[13px] tabular-nums text-[var(--lg-text-secondary)]">
                        <span>{count}</span>
                        {isActive && (
                          <Check className="h-4 w-4 text-[var(--lg-accent)]" strokeWidth={2.5} />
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
                  className={`flex w-full items-center gap-2 rounded-[14px] px-3 py-2 text-left text-[15px] font-medium text-[var(--lg-accent)] hover:bg-[var(--lg-surface-secondary)] focus-visible:bg-[var(--lg-surface-secondary)] focus-visible:outline-none active:bg-[var(--lg-surface-secondary)] ${
                    isAndroidM3 ? 'min-h-[48px]' : 'min-h-[44px]'
                  }`}
                >
                  <FolderCog className="h-4 w-4 shrink-0" />
                  <span>{t('library.manageFolders')}</span>
                </button>
              </div>
            </div>
          </>,
          document.body,
        )}

      {/* 搜索栏 + 筛选行（Android M3 采用 Docked Search Bar 与带勾选态的文件夹/学科 Filter Chip；iOS 保持原样） */}
      <div
        className={isAndroidM3 ? 'library-filters space-y-3 px-4 pt-2' : 'library-filters space-y-2.5 px-4'}
        style={
          isNativeIOS
            ? { paddingTop: 'calc(var(--safe-top) + 60px)' }
            : undefined
        }
      >
        <div className={isAndroidM3 ? 'm3-search-bar' : 'lg-search'}>
          <Search
            className={
              isAndroidM3
                ? 'h-5 w-5 shrink-0 text-[var(--md-sys-color-on-surface-variant)]'
                : 'h-4 w-4 shrink-0 text-[var(--lg-text-secondary)]'
            }
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
            placeholder={t('library.searchPlaceholder')}
            aria-label={t('library.searchAria')}
          />
          {searchKeyword && (
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setSearchKeyword('');
              }}
              aria-label={t('library.clearSearchAria')}
              className={
                isAndroidM3
                  ? 'm3-icon-btn -mr-1'
                  : 'flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)] active:scale-90'
              }
            >
              <X className={isAndroidM3 ? 'h-5 w-5' : 'h-3.5 w-3.5'} />
            </button>
          )}
        </div>

        {/* Android M3：带勾选态的文件夹 Filter Chip 横向筛选行 */}
        {isAndroidM3 && (
          <div className="no-scrollbar -mx-4 flex flex-nowrap items-center gap-2 overflow-x-auto px-4 py-1">
            <div
              role="tablist"
              aria-label={t('library.switchFolderAria')}
              className="flex flex-nowrap items-center gap-2"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeFolder === FOLDER_FILTER_ALL}
                data-active={activeFolder === FOLDER_FILTER_ALL}
                onClick={() => {
                  if (activeFolder !== FOLDER_FILTER_ALL) {
                    void haptics.selection();
                    setActiveFolder(FOLDER_FILTER_ALL);
                  }
                }}
                className="m3-filter-chip shrink-0"
              >
                {activeFolder === FOLDER_FILTER_ALL && (
                  <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                )}
                <span>{t('library.allQuestions')}</span>
                {allQuestions.length > 0 && (
                  <span className="text-[11px] tabular-nums opacity-80">{allQuestions.length}</span>
                )}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeFolder === FOLDER_FILTER_UNCATEGORIZED}
                data-active={activeFolder === FOLDER_FILTER_UNCATEGORIZED}
                onClick={() => {
                  if (activeFolder !== FOLDER_FILTER_UNCATEGORIZED) {
                    void haptics.selection();
                    setActiveFolder(FOLDER_FILTER_UNCATEGORIZED);
                  }
                }}
                className="m3-filter-chip shrink-0"
              >
                {activeFolder === FOLDER_FILTER_UNCATEGORIZED ? (
                  <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                ) : (
                  <Folder className="h-3.5 w-3.5 shrink-0 opacity-75" />
                )}
                <span>{t('common.uncategorized')}</span>
                {uncategorizedCount > 0 && (
                  <span className="text-[11px] tabular-nums opacity-80">{uncategorizedCount}</span>
                )}
              </button>

              {activeFolders.map((folder) => {
                const isActive = activeFolder === folder.id;
                const count = folderCounts[folder.id] ?? 0;
                return (
                  <button
                    key={folder.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    data-active={isActive}
                    onClick={() => {
                      if (!isActive) {
                        void haptics.selection();
                        setActiveFolder(folder.id);
                      }
                    }}
                    className="m3-filter-chip shrink-0"
                  >
                    {isActive ? (
                      <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                    ) : (
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0] }}
                      />
                    )}
                    <span className="max-w-[140px] truncate">{folder.name}</span>
                    {count > 0 && (
                      <span className="text-[11px] tabular-nums opacity-80">{count}</span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setFolderManageOpen(true);
              }}
              className="m3-assist-chip shrink-0"
            >
              <FolderCog className="h-3.5 w-3.5 shrink-0 text-[var(--md-sys-color-primary)]" />
              <span>{t('library.manageFolders')}</span>
            </button>
          </div>
        )}

        {/* 单排横向滚动学科筛选（Android 采用带勾选态的 M3 Filter Chip） */}
        <div
          role="tablist"
          aria-label={t('library.subjectFilterAria')}
          className={`no-scrollbar -mx-4 flex flex-nowrap gap-2 overflow-x-auto px-4 ${
            isAndroidM3 ? 'py-1' : 'py-0.5'
          }`}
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
                data-active={isActive}
                onClick={() => {
                  if (activeSubject !== subj) {
                    void haptics.selection();
                    setActiveSubject(subj);
                  }
                }}
                className={
                  isAndroidM3
                    ? 'm3-filter-chip shrink-0'
                    : 'lg-chip h-8 shrink-0 px-3.5 text-[13px] font-medium'
                }
                data-variant={isAndroidM3 ? undefined : 'plain'}
              >
                {isAndroidM3 && isActive && (
                  <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                )}
                <span>{getSubjectLabel(subj)}</span>
                {count > 0 && (
                  <span
                    className={`text-[11px] tabular-nums ${
                      isAndroidM3
                        ? 'opacity-80'
                        : isActive
                          ? 'opacity-60'
                          : 'text-[var(--lg-text-tertiary)]'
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
          <div className="lg-banner items-center" data-tone="success" role="status">
            <span className="min-w-0 flex-1">{archiveNotice}</span>
            <button
              type="button"
              onClick={() => setArchiveNotice(null)}
              aria-label={t('common.closeNotice')}
              className={
                isAndroidM3
                  ? 'm3-icon-btn -mr-2'
                  : 'shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65'
              }
            >
              <X className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
            </button>
          </div>
        )}

        {/* 统计与批量勾选栏（首次加载中预留稳定高度防止上下跳动） */}
        {(isLoading || allQuestions.length > 0) && (
          <div className="flex min-h-[28px] items-center justify-between px-1 pt-0.5">
            {!isLoading && (
              <>
                <span className="lg-meta min-w-0 truncate">
                  {t('library.questionCount', { count: filteredQuestions.length })}
                </span>
                {filteredQuestions.length > 0 && (
                  <button
                    type="button"
                    onClick={handleToggleSelectFiltered}
                    className={
                      isAndroidM3
                        ? 'm3-btn-text -mr-2 shrink-0'
                        : 'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[13px] font-medium text-[var(--lg-accent)] active:opacity-65'
                    }
                  >
                    {allFilteredSelected ? (
                      <>
                        <CheckSquare className="h-4 w-4" />
                        {t('common.deselectAll')}
                      </>
                    ) : (
                      <>
                        <Square className="h-4 w-4" />
                        {t('common.selectAll')}
                      </>
                    )}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* 错题列表区域（expanded-dual 下升级为左列表 + 右常驻详情/编辑 Master-Detail 双栏） */}
      <div
        className={isDualLibrary ? 'workbench-dual-grid flex-1 px-4 pt-3' : 'flex-1 px-4 pt-3'}
        style={
          isDualLibrary
            ? {
                gridTemplateColumns: viewport?.isFoldSquareExpanded
                  ? 'minmax(0, 1fr) minmax(0, 1fr)'
                  : 'minmax(0, 42fr) minmax(0, 58fr)',
                gap: `${viewport?.creaseGapPx ?? 16}px`,
              }
            : undefined
        }
      >
        <div
          className={`workbench-dual-pane space-y-3 ${
            isDualLibrary && !viewport?.isFoldSquareExpanded
              ? 'border-r border-[var(--lg-separator)] pr-4'
              : ''
          }`}
        >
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
          <div className="lg-animate-fade-in flex flex-col items-center justify-center px-6 py-20 text-center">
            <span className="lg-hero-glyph mb-6" aria-hidden="true">
              <BookOpen className="h-9 w-9" strokeWidth={1.6} />
            </span>
            <h3 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--lg-text)]">
              {t('library.emptyAllTitle')}
            </h3>
            <p className="mt-2 max-w-[260px] text-[15px] leading-relaxed text-[var(--lg-text-secondary)]">
              {t('library.emptyAllDesc')}
            </p>
          </div>
        ) : filteredQuestions.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <p className="text-[17px] font-semibold text-[var(--lg-text)]">
              {t('library.emptyFilteredTitle')}
            </p>
            <p className="mt-1 text-[13px] text-[var(--lg-text-secondary)]">
              {t('library.emptyFilteredDesc')}
            </p>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setActiveFolder(FOLDER_FILTER_ALL);
                setActiveSubject('全部');
                setSearchKeyword('');
              }}
              className={
                isAndroidM3
                  ? 'm3-btn-tonal mt-5'
                  : 'lg-pill-btn mt-4 h-10 px-4 text-[14px] font-medium text-[var(--lg-accent)]'
              }
            >
              <RotateCcw className="h-4 w-4" />
              {t('library.resetFilters')}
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
                  className={
                    isAndroidM3
                      ? 'm3-btn-tonal tabular-nums'
                      : 'lg-pill-btn h-10 px-5 text-[14px] font-medium tabular-nums text-[var(--lg-accent)]'
                  }
                >
                  <ChevronDown className="h-4 w-4" />
                  <span>{t('library.loadMore', { count: remainingCount })}</span>
                </button>
              </div>
            )}
          </>
        )}
        </div>
        {isDualLibrary && (
          <div className="workbench-dual-pane workbench-dual-pane-sticky">
            {editingQuestion ? (
              <QuestionEditSheet
                key={editingQuestion.id}
                question={editingQuestion}
                embedded
                onClose={() => setEditingId(null)}
                onDeleted={handleDeletedQuestion}
              />
            ) : (
              <div className="lg-card flex min-h-[260px] flex-col items-center justify-center px-6 py-12 text-center">
                <BookOpen className="mb-3 h-9 w-9 text-[var(--lg-text-tertiary)]" strokeWidth={1.4} />
                <p className="text-[14px] font-medium text-[var(--lg-text-secondary)]">
                  {t('editSheet.title')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 多选操作栏：Android 采用 M3 色调上下文底部动作条；Web/非原生沿用悬浮胶囊；iOS 原生端由 NativeIOSKit 接管 */}
      {!isNativeIOS && hasFloatingBar && (
        isAndroidM3 ? (
          <div className="no-print lg-animate-spring-up m3-floating-above-nav fixed left-4 right-4 z-30 mx-auto max-w-[680px]">
            <div className="flex items-center gap-2 rounded-[20px] bg-[var(--md-sys-color-surface-container-high)] p-2 shadow-[var(--md-sys-elevation-level3)]">
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setBatchMoveOpen(true);
                }}
                className="m3-btn-tonal shrink-0 whitespace-nowrap px-4"
              >
                <FolderInput className="h-4 w-4" />
                <span>{t('common.move')}</span>
              </button>

              <button
                type="button"
                onClick={handleRequestBatchDelete}
                data-tone="error"
                className="m3-btn-tonal shrink-0 whitespace-nowrap px-4 tabular-nums"
              >
                <Trash2 className="h-4 w-4 shrink-0" />
                <span>{t('library.deleteCount', { count: validSelectedIds.length })}</span>
              </button>

              <button
                type="button"
                onClick={() => onGoPrint(validSelectedIds, activePrintFolderId)}
                className="m3-btn-filled min-w-0 flex-1 whitespace-nowrap px-4 tabular-nums"
              >
                <Printer className="h-4 w-4 shrink-0" />
                <span className="truncate">{t('library.printCount', { count: validSelectedIds.length })}</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            className="no-print fixed left-6 right-6 z-30 mx-auto max-w-[360px]"
            style={{ bottom: 'calc(80px + var(--safe-bottom))' }}
          >
            {/* iOS 26+ 悬浮工具条：次级操作仅保留图标，主操作承载数量 */}
            <div className="lg-capsule lg-selection-bar lg-animate-spring-up flex items-center gap-1 p-1.5">
              <button
                type="button"
                onClick={handleClearSelection}
                aria-label={t('library.clearSelection')}
                title={t('library.clearSelection')}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--lg-text-secondary)] transition active:scale-90 active:bg-[var(--lg-surface-secondary)]"
              >
                <X className="h-[18px] w-[18px]" strokeWidth={2} />
              </button>

              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setBatchMoveOpen(true);
                }}
                aria-label={t('common.move')}
                title={t('common.move')}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--lg-text)] transition active:scale-90 active:bg-[var(--lg-surface-secondary)]"
              >
                <FolderInput className="h-[19px] w-[19px]" strokeWidth={1.8} />
              </button>

              <button
                type="button"
                onClick={handleRequestBatchDelete}
                aria-label={t('library.deleteCount', { count: validSelectedIds.length })}
                title={t('library.deleteCount', { count: validSelectedIds.length })}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--lg-red)] transition active:scale-90 active:bg-[var(--lg-red-soft)]"
              >
                <Trash2 className="h-[19px] w-[19px]" strokeWidth={1.8} />
              </button>

              <button
                type="button"
                onClick={() => onGoPrint(validSelectedIds, activePrintFolderId)}
                className="lg-primary-pill ml-1 h-11 min-w-0 flex-1 whitespace-nowrap px-4 text-[15px] font-semibold tabular-nums"
              >
                <Printer className="h-4 w-4 shrink-0" />
                <span className="truncate">{t('library.printCount', { count: validSelectedIds.length })}</span>
              </button>
            </div>
          </div>
        )
      )}

      {/* Web / Android 批量删除二次确认弹窗（Android 采用 M3 Basic Alert Dialog；iOS 端使用原生 UIAlertController） */}
      <ModalShell
        open={isTabActive && !isNativeIOS && batchDeleteOpen}
        role="dialog"
        ariaLabelledBy="batch-delete-dialog-title"
        usePortal
        closeOnBackdropClick={!batchDeleting}
        backdropClassName={`no-print lg-animate-backdrop fixed inset-0 z-[90] flex items-center justify-center px-6 ${
          isAndroidM3 ? 'bg-[var(--md-sys-color-scrim)]' : 'bg-black/45 backdrop-blur-[3px]'
        }`}
        className={
          isAndroidM3
            ? 'lg-popover w-full max-w-[328px] overflow-hidden p-6'
            : 'lg-popover lg-alert w-full max-w-[300px] overflow-hidden'
        }
        onClose={() => {
          if (!batchDeleting) {
            setBatchDeleteOpen(false);
            setBatchDeleteError(null);
          }
        }}
      >
        {isAndroidM3 ? (
          <>
            <h3
              id="batch-delete-dialog-title"
              className="text-[22px] font-medium leading-7 text-[var(--md-sys-color-on-surface)]"
            >
              {t('library.batchDeleteConfirmTitle')}
            </h3>
            <p className="mt-3 text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
              {t('library.batchDeleteConfirmMessage', { count: validSelectedIds.length })}
            </p>
            {batchDeleteError && (
              <div className="lg-banner mt-4 text-left" data-tone="error" role="alert">
                <span className="min-w-0 flex-1 break-words">{batchDeleteError}</span>
              </div>
            )}
            <div className="mt-6 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={batchDeleting}
                onClick={() => {
                  void haptics.impactLight();
                  setBatchDeleteOpen(false);
                  setBatchDeleteError(null);
                }}
                className="m3-btn-text"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={batchDeleting}
                onClick={() => void handleConfirmBatchDelete()}
                data-tone="error"
                className="m3-btn-text font-semibold"
              >
                {batchDeleting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>{t('common.delete')}</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-2 px-5 pb-4 pt-6 text-center">
              <h3
                id="batch-delete-dialog-title"
                className="text-[17px] font-semibold text-[var(--lg-text)]"
              >
                {t('library.batchDeleteConfirmTitle')}
              </h3>
              <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                {t('library.batchDeleteConfirmMessage', { count: validSelectedIds.length })}
              </p>
              {batchDeleteError && (
                <div className="lg-banner text-left" data-tone="error" role="alert">
                  <span className="min-w-0 flex-1 break-words">{batchDeleteError}</span>
                </div>
              )}
            </div>
            <div className="lg-alert-actions">
              <button
                type="button"
                disabled={batchDeleting}
                onClick={() => {
                  void haptics.impactLight();
                  setBatchDeleteOpen(false);
                  setBatchDeleteError(null);
                }}
                className="lg-alert-btn"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={batchDeleting}
                onClick={() => void handleConfirmBatchDelete()}
                data-tone="destructive"
                className="lg-alert-btn"
              >
                {batchDeleting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>{t('common.delete')}</span>
              </button>
            </div>
          </>
        )}
      </ModalShell>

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
                ? t('library.movedNotice', { count: movedCount, folder: targetName })
                : t('folderSheet.alreadyInFolder', { folder: targetName }),
            );
          }}
        />
      )}

      {/* 窄屏底部编辑抽屉（与双栏内嵌详情共享 editingId，折叠开合零丢状态） */}
      {!isDualLibrary && editingQuestion && (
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
