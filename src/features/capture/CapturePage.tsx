import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
import { pickPhotosFromNativeGallery } from '../../services/media/nativePhotoPicker';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  AlertCircle,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Folder,
  FolderPlus,
  GitMerge,
  Image as ImageIcon,
  ImagePlus,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  Settings,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { FriendlyErrorBanner } from '../../components/FriendlyErrorBanner';
import { ModalShell } from '../../components/ModalShell';
import { createFolder, db, FOLDER_COLOR_PRESETS } from '../../db';
import { useI18n } from '../../i18n';
import type { FolderItem } from '../../types/schema';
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
import { usePlatformCapabilities } from '../../utils/platformCapabilities';
import { useIsTabActive } from '../../utils/tabActive';
import { BBoxEditor } from './BBoxEditor';
import { CaptureEmptyState } from './CaptureEmptyState';
import { CaptureSaveBar } from './CaptureSaveBar';
import {
  addDirectOcrQuestionToPage,
  addFigureToQuestion,
  addManualQuestionToPage,
  cancelCapturePageRecognition,
  clearCaptureDraftMetadata,
  clearCaptureSaveError,
  clearCaptureSaveNotice,
  closeApiKeyDialog,
  deleteFigureFromQuestion,
  deleteQuestionFromPage,
  dismissLastMergeUndo,
  enqueueCaptureFiles,
  loadCaptureDraftMetadata,
  mergeQuestionIntoPrevious,
  mergeSelectedQuestionsInPage,
  patchQuestionInPage,
  reRecognizeQuestionInPage,
  refreshCaptureVlmConfig,
  removeCapturePage,
  resetAllCapturePages,
  retryCapturePage,
  saveCapturePages,
  selectOnlyMarkedQuestionsInPage,
  selectQuestionInPage,
  setActiveCapturePage,
  setAllQuestionsSelectedInPage,
  setCaptureTargetFolderId,
  toggleQuestionSelectedInPage,
  undoLastQuestionMerge,
  updateFigureBBoxInPage,
  updateQuestionBBoxInPage,
  useCaptureStore,
  type PersistedCaptureDraftMetadata,
} from './captureStore';
import { detectCrossPageContinuation } from './questionMerge';
import { QuestionReviewCard } from './QuestionReviewCard';

const EMPTY_FOLDERS: FolderItem[] = [];

export interface CapturePageProps {
  isScrolled?: boolean;
  viewport?: import('../../hooks/useViewportMode').ViewportState;
  onSaved: (ids: string[]) => void;
  onOpenSettings: () => void;
}

export function CapturePage({
  isScrolled = false,
  viewport,
  onSaved,
  onOpenSettings,
}: CapturePageProps) {
  const { t } = useI18n();
  const caps = usePlatformCapabilities();
  const isTabActive = useIsTabActive();
  const isAndroidM3 = useIsAndroidM3();
  const {
    pages,
    activePageId,
    targetFolderId,
    vlmConfig,
    advancedConfig,
    configLoaded,
    apiKeyDialog,
    saving,
    saveProgress,
    saveError,
    saveNotice,
    lastMergeUndo,
  } = useCaptureStore();

  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [preferSinglePane, setPreferSinglePane] = useState(false);
  const [pendingDraftMeta, setPendingDraftMeta] = useState<PersistedCaptureDraftMetadata | null>(null);
  const [draftDialogOpen, setDraftDialogOpen] = useState(false);
  const reviewCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const isDualCapture =
    viewport?.mode === 'expanded-dual' && !preferSinglePane;

  useEffect(() => {
    if (pages.length > 0) {
      setPendingDraftMeta(null);
      setDraftDialogOpen(false);
      return;
    }
    let cancelled = false;
    void loadCaptureDraftMetadata().then((meta) => {
      if (cancelled) return;
      if (meta && meta.pages.length > 0) {
        setPendingDraftMeta(meta);
      } else {
        setPendingDraftMeta(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [pages.length]);

  useHideNativeTabBar(apiKeyDialog.open || folderPickerOpen || draftDialogOpen);
  useBodyScrollLock(apiKeyDialog.open || folderPickerOpen || draftDialogOpen);
  useBackHandler(apiKeyDialog.open, () => {
    const dialog = apiKeyDialogRef.current;
    if (dialog?.open) {
      dialog.close('back');
    } else {
      closeApiKeyDialog();
    }
    return true;
  });
  useBackHandler(draftDialogOpen && !apiKeyDialog.open, () => {
    void haptics.impactLight();
    setDraftDialogOpen(false);
    return true;
  });
  useBackHandler(folderPickerOpen && !apiKeyDialog.open, () => {
    if (saving) return true;
    void haptics.impactLight();
    setFolderPickerOpen(false);
    setCreatingFolder(false);
    setFolderError(null);
    return true;
  });

  const [copiedRaw, setCopiedRaw] = useState(false);
  const [filterHint, setFilterHint] = useState<string | null>(null);
  const filterHintTimerRef = useRef<number | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderColor, setNewFolderColor] = useState<string>(FOLDER_COLOR_PRESETS[0]);
  const [folderError, setFolderError] = useState<string | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const galleryPickingRef = useRef(false);
  const apiKeyDialogRef = useRef<HTMLDialogElement | null>(null);
  const dialogBackdropDownRef = useRef(false);
  const dialogTitleId = useId();
  const isNativeIOS = hasNativeShellChrome();

  const showTempFilterHint = useCallback((text: string) => {
    setFilterHint(text);
    if (filterHintTimerRef.current !== null) {
      window.clearTimeout(filterHintTimerRef.current);
    }
    filterHintTimerRef.current = window.setTimeout(() => {
      setFilterHint(null);
      filterHintTimerRef.current = null;
    }, 2600);
  }, []);

  const handleOpenGallery = useCallback(async () => {
    if (saving || galleryPickingRef.current) return;
    galleryPickingRef.current = true;
    try {
      const res = await pickPhotosFromNativeGallery({ multiple: true, maxCount: 20 });
      if (res.supported) {
        if (!res.cancelled && res.files.length > 0) {
          enqueueCaptureFiles(res.files);
        } else if (res.error) {
          showTempFilterHint(res.error);
        }
        return;
      }
      albumInputRef.current?.click();
    } catch {
      // 原生桥未抛出 UNIMPLEMENTED 时不误弹旧三选一系统菜单
    } finally {
      galleryPickingRef.current = false;
    }
  }, [saving, showTempFilterHint]);

  useEffect(() => {
    return () => {
      if (filterHintTimerRef.current !== null) {
        window.clearTimeout(filterHintTimerRef.current);
      }
    };
  }, []);

  // 响应式读取未删除来源文件夹
  const folders = useLiveQuery(
    async () => {
      const list = await db.folders.orderBy('createdAt').toArray();
      return list.filter((f) => f.deleted !== true);
    },
    [],
    undefined as FolderItem[] | undefined,
  );
  const activeFolders = folders ?? EMPTY_FOLDERS;
  const selectedFolder = useMemo(
    () => (targetFolderId ? activeFolders.find((f) => f.id === targetFolderId) ?? null : null),
    [activeFolders, targetFolderId],
  );
  const targetFolderName = selectedFolder ? selectedFolder.name : t('common.uncategorized');

  // 若上次记忆的文件夹已被删除，自动回退为「未分类」
  useEffect(() => {
    if (folders !== undefined && targetFolderId && !selectedFolder) {
      setCaptureTargetFolderId(undefined);
    }
  }, [folders, targetFolderId, selectedFolder]);

  const handleQuickCreateFolder = async () => {
    if (saving) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setFolderError(t('capture.folderPicker.nameEmpty'));
      return;
    }
    setFolderError(null);
    try {
      const created = await createFolder(trimmed, newFolderColor);
      setCaptureTargetFolderId(created.id);
      setNewFolderName('');
      setCreatingFolder(false);
      setFolderPickerOpen(false);
      void haptics.notifySuccess();
    } catch (err) {
      void haptics.notifyWarning();
      setFolderError(err instanceof Error ? err.message : t('capture.folderPicker.createFailed'));
    }
  };

  const hasApiKey = Boolean(vlmConfig?.apiKey?.trim());
  const activePage = useMemo(
    () => pages.find((p) => p.id === activePageId) ?? pages[0] ?? null,
    [pages, activePageId],
  );

  // 每次进入/切回拍题页时同步最新模型配置（保留模块级未保存队列）
  useEffect(() => {
    if (!isTabActive) return;
    void refreshCaptureVlmConfig();
  }, [isTabActive]);

  // 同步原生 <dialog> 的打开状态与关闭回传（后台保活态不弹出覆盖其他 Tab）
  useEffect(() => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;

    if (isTabActive && apiKeyDialog.open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isTabActive, apiKeyDialog.open]);

  useEffect(() => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      const returnValue = dialog.returnValue;
      dialog.returnValue = '';
      closeApiKeyDialog();
      if (returnValue === 'settings') {
        onOpenSettings();
      }
    };

    dialog.addEventListener('close', handleClose);
    return () => {
      dialog.removeEventListener('close', handleClose);
    };
  }, [onOpenSettings]);

  // 桌面端 Ctrl+V 连续粘贴图片入队（仅当前台激活拍题 Tab 时监听）
  useEffect(() => {
    if (!isTabActive) return;
    const handlePaste = (event: ClipboardEvent) => {
      if (saving) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const items = event.clipboardData?.items;
      if (!items) return;

      const pastedFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) pastedFiles.push(file);
        }
      }

      if (pastedFiles.length > 0) {
        event.preventDefault();
        enqueueCaptureFiles(pastedFiles);
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [isTabActive, saving]);

  const queueStats = useMemo(() => {
    let processingCount = 0;
    let unsavedQuestionCount = 0;
    let unsavedTotalQuestionCount = 0;
    let unsavedReadyPageCount = 0;
    for (const page of pages) {
      if (
        page.status === 'queued' ||
        page.status === 'normalizing' ||
        page.status === 'recognizing' ||
        Boolean(page.streamingLayout)
      ) {
        processingCount += 1;
      }
      if (
        page.status === 'ready' &&
        !page.streamingLayout &&
        page.normalizedImage &&
        !page.saved
      ) {
        const selectedInPage = page.questions.filter((q) => q.selected).length;
        unsavedTotalQuestionCount += page.questions.length;
        if (selectedInPage > 0) {
          unsavedQuestionCount += selectedInPage;
          unsavedReadyPageCount += 1;
        }
      }
    }
    return {
      processingCount,
      unsavedQuestionCount,
      unsavedTotalQuestionCount,
      unsavedReadyPageCount,
    };
  }, [pages]);

  const activePageSelectedCount = useMemo(
    () => (activePage ? activePage.questions.filter((q) => q.selected).length : 0),
    [activePage],
  );
  const activePageMarkedCount = useMemo(
    () => (activePage ? activePage.questions.filter((q) => q.isMarked).length : 0),
    [activePage],
  );
  const activePageOcrRunningCount = useMemo(
    () => (activePage ? activePage.questions.filter((q) => q.recognizing).length : 0),
    [activePage],
  );

  const activePageStreaming = Boolean(activePage?.streamingLayout);

  const activePageCanSave = Boolean(
    activePage &&
      activePage.status === 'ready' &&
      !activePage.streamingLayout &&
      activePage.normalizedImage &&
      activePageSelectedCount > 0 &&
      !activePage.saved,
  );

  // 顶栏极简进行态文案（流式逐框定位实时显示已发现题数，完成后自动消失）
  const activeTopStatusLabel = useMemo(() => {
    if (!activePage) return null;
    if (activePage.status === 'queued') return t('capture.saveBar.queued');
    if (activePage.status === 'normalizing') return t('capture.saveBar.normalizing');
    if (activePage.streamingLayout) {
      const count = activePage.streamedCount ?? activePage.questions.length;
      return count > 0
        ? t('capture.saveBar.locatingFound', { count })
        : t('capture.saveBar.locating');
    }
    if (activePage.status === 'recognizing') {
      return activePage.pipelineMode === 'two_stage'
        ? t('capture.saveBar.locating')
        : t('capture.saveBar.recognizing');
    }
    if (activePage.status === 'ready' && activePageOcrRunningCount > 0) {
      return t('capture.saveBar.ocrBusySubtitle', { count: activePageOcrRunningCount });
    }
    return null;
  }, [activePage, activePageOcrRunningCount, t]);

  // iOS 原生端：拍题工作台且无局部弹窗时，启用原生液态玻璃顶栏与悬浮保存栏（全屏抽屉由 Hook 自动避让）
  const shouldUseNativeWorkspaceChrome = Boolean(
    isNativeIOS && activePage && !apiKeyDialog.open && !folderPickerOpen,
  );

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const handleRequestResetCapturePages = () => {
    if (saving) return;
    if (isNativeIOS) {
      const isSingle = pages.length === 1;
      void presentNativeAlert({
        title: isSingle
          ? t('capture.resetAlert.retakeTitle')
          : t('capture.resetAlert.titleMulti', { count: pages.length }),
        message: isSingle
          ? t('capture.resetAlert.messageSingle')
          : t('capture.resetAlert.messageMulti', { count: pages.length }),
        actions: [
          { id: 'cancel', title: t('common.cancel'), style: 'cancel' },
          {
            id: 'reset',
            title: isSingle ? t('capture.toolbar.retake') : t('capture.resetAlert.confirmAll'),
            style: 'destructive',
          },
        ],
      }).then((actionId) => {
        if (actionId === 'reset') {
          resetAllCapturePages();
        }
      });
      return;
    }
    resetAllCapturePages();
  };

  // 原生悬浮保存栏左下角「存入文件夹」原生液态玻璃菜单选项
  const nativeFolderMenuOptions = useMemo<NativeTopBarMenuOption[]>(() => {
    const items: NativeTopBarMenuOption[] = [
      {
        id: '__uncategorized__',
        title: t('common.uncategorized'),
        icon: 'folder',
        checked: !selectedFolder,
      },
      ...activeFolders.map((folder) => ({
        id: folder.id,
        title: folder.name,
        icon: 'folder',
        checked: selectedFolder?.id === folder.id,
      })),
      {
        id: '__manage__',
        title: t('capture.saveBar.manageFolders'),
        icon: 'slider.horizontal.3',
        dividerBefore: true,
      },
    ];
    return items;
  }, [activeFolders, selectedFolder, t]);

  // 原生液态玻璃顶栏（左侧拍照/加图/重拍融合簇 + 中央实时进度胶囊 + 右侧取消/重识别）
  const nativeTopBarConfig = useMemo(() => {
    if (!shouldUseNativeWorkspaceChrome || !activePage) return null;
    const isCancellable =
      activePage.status === 'queued' ||
      activePage.status === 'recognizing' ||
      activePageStreaming ||
      activePageOcrRunningCount > 0;
    const rightItems: NativeTopBarItem[] = isCancellable
      ? [{ id: 'cancel', title: t('capture.toolbar.cancel'), disabled: saving }]
      : [
          {
            id: 'retry',
            icon: 'arrow.clockwise',
            disabled: saving,
          },
        ];

    return {
      tabIndex: 0,
      priority: 15,
      leftItems: [
        { id: 'camera', icon: 'camera', disabled: saving },
        { id: 'album', icon: 'photo.badge.plus', disabled: saving },
        { id: 'reset', icon: 'arrow.counterclockwise', disabled: saving },
      ],
      centerBadge: activeTopStatusLabel ?? undefined,
      rightItems,
      onItemPress: (itemId: string) => {
        if (itemId === 'camera') {
          cameraInputRef.current?.click();
        } else if (itemId === 'album') {
          void handleOpenGallery();
        } else if (itemId === 'reset') {
          handleRequestResetCapturePages();
        } else if (itemId === 'cancel') {
          cancelCapturePageRecognition(activePage.id);
        } else if (itemId === 'retry') {
          void retryCapturePage(activePage.id, true);
        }
      },
    };
  }, [
    shouldUseNativeWorkspaceChrome,
    activePage,
    activePageStreaming,
    activePageOcrRunningCount,
    activeTopStatusLabel,
    saving,
    pages.length,
    t,
  ]);

  useNativeTopBar(nativeTopBarConfig);

  // 原生底部悬浮液态玻璃保存栏（含原生文件夹下拉菜单）
  const nativeFloatingBarConfig = useMemo(() => {
    if (!shouldUseNativeWorkspaceChrome || !activePage) return null;

    const isActivePageStreaming = Boolean(activePage.streamingLayout);
    const isAnyPageStreaming = pages.some((p) => Boolean(p.streamingLayout));
    const isActivePageBusy =
      activePage.status === 'queued' ||
      activePage.status === 'normalizing' ||
      activePage.status === 'recognizing' ||
      isActivePageStreaming;
    const ocrBusySelectedCount =
      pages.length > 1
        ? pages.reduce((sum, page) => {
            if (
              page.status !== 'ready' ||
              page.streamingLayout ||
              !page.normalizedImage ||
              page.saved
            ) {
              return sum;
            }
            return (
              sum +
              page.questions.filter(
                (q) => q.selected && q.renderMode !== 'crop_only' && Boolean(q.recognizing),
              ).length
            );
          }, 0)
        : activePage.questions.filter(
            (q) => q.selected && q.renderMode !== 'crop_only' && Boolean(q.recognizing),
          ).length;

    const totalForTitle =
      pages.length > 1 ? queueStats.unsavedTotalQuestionCount : activePage.questions.length;
    const selectedForTitle =
      pages.length > 1 ? queueStats.unsavedQuestionCount : activePageSelectedCount;

    let title: string;
    let subtitle: string;
    let buttonTitle: string;
    let disabled: boolean;
    let loading = false;

    const folderSubtitle = t('capture.saveBar.saveToFolder', { folder: targetFolderName });

    if (saving) {
      title = saveProgress || t('capture.saveBar.saving');
      subtitle = folderSubtitle;
      buttonTitle = t('capture.saveBar.savingBtn');
      disabled = true;
      loading = true;
    } else if (
      isActivePageStreaming ||
      (isAnyPageStreaming && queueStats.unsavedQuestionCount === 0)
    ) {
      const streamingPage = isActivePageStreaming
        ? activePage
        : pages.find((p) => Boolean(p.streamingLayout)) ?? activePage;
      const discovered = streamingPage.streamedCount ?? streamingPage.questions.length;
      title =
        discovered > 0
          ? t('capture.saveBar.locatingFound', { count: discovered })
          : t('capture.saveBar.locating');
      subtitle = folderSubtitle;
      buttonTitle = t('capture.saveBar.locatingBtn');
      disabled = true;
      loading = true;
    } else if (isActivePageBusy && queueStats.unsavedQuestionCount === 0) {
      title =
        activePage.status === 'queued'
          ? t('capture.saveBar.queued')
          : activePage.status === 'normalizing'
            ? t('capture.saveBar.normalizing')
            : activePage.pipelineMode === 'two_stage'
              ? t('capture.saveBar.locating')
              : t('capture.saveBar.recognizing');
      subtitle = folderSubtitle;
      buttonTitle = t('capture.saveBar.locatingBtn');
      disabled = true;
      loading = true;
    } else if (activePage.status === 'error' && queueStats.unsavedQuestionCount === 0) {
      title = t('capture.saveBar.errorTitle');
      subtitle = t('capture.saveBar.errorSubtitle');
      buttonTitle = t('capture.saveBar.saveSelected');
      disabled = true;
    } else if (activePage.saved && queueStats.unsavedQuestionCount === 0) {
      title = t('capture.saveBar.savedTitle', { count: activePage.savedIds.length });
      subtitle = folderSubtitle;
      buttonTitle = t('capture.saveBar.savedBtn');
      disabled = true;
    } else {
      title = t('capture.saveBar.selectedTitle', {
        selected: selectedForTitle,
        total: totalForTitle,
      });
      subtitle =
        ocrBusySelectedCount > 0
          ? t('capture.saveBar.ocrBusySubtitle', { count: ocrBusySelectedCount })
          : folderSubtitle;
      buttonTitle =
        ocrBusySelectedCount > 0
          ? t('capture.saveBar.ocrBusyBtn')
          : t('capture.saveBar.saveSelected');
      disabled = queueStats.unsavedQuestionCount === 0;
      loading = ocrBusySelectedCount > 0;
    }

    return {
      mode: 'save' as const,
      priority: 15,
      title,
      subtitle,
      subtitleMenu: ocrBusySelectedCount > 0 ? undefined : nativeFolderMenuOptions,
      buttonTitle,
      disabled,
      loading,
      onPress: () => {
        void saveCapturePages('all', (ids) => onSavedRef.current(ids));
      },
      onMenuSelect: (optionId: string) => {
        if (optionId === '__manage__') {
          openFolderPicker();
        } else if (optionId === '__uncategorized__') {
          setCaptureTargetFolderId(undefined);
        } else {
          setCaptureTargetFolderId(optionId);
        }
      },
    };
  }, [
    shouldUseNativeWorkspaceChrome,
    activePage,
    pages,
    activePageSelectedCount,
    queueStats.unsavedQuestionCount,
    queueStats.unsavedTotalQuestionCount,
    saving,
    saveProgress,
    targetFolderName,
    nativeFolderMenuOptions,
    t,
  ]);

  useNativeFloatingActionBar(nativeFloatingBarConfig);

  const handleFilesSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (selected.length > 0) {
      enqueueCaptureFiles(selected);
    }
  };

  const handleDialogPointerDown = (e: ReactPointerEvent<HTMLDialogElement>) => {
    dialogBackdropDownRef.current = e.target === e.currentTarget;
  };

  const handleDialogPointerUp = (e: ReactPointerEvent<HTMLDialogElement>) => {
    if (dialogBackdropDownRef.current && e.target === e.currentTarget) {
      e.currentTarget.close('backdrop');
    }
    dialogBackdropDownRef.current = false;
  };

  const handleCopyRawOutput = async (rawText: string) => {
    if (!rawText) return;
    try {
      await navigator.clipboard.writeText(rawText);
      setCopiedRaw(true);
      void haptics.notifySuccess();
      window.setTimeout(() => setCopiedRaw(false), 1800);
    } catch {
      // 忽略剪贴板权限受限
    }
  };

  const openFolderPicker = () => {
    if (saving) return;
    void haptics.impactLight();
    setFolderError(null);
    setFolderPickerOpen(true);
  };

  return (
    <div className="flex min-h-full flex-col">
      {/* 顶部悬浮保存报错 Toast */}
      {saveError && (
        <div
          role="alert"
          className={`fixed left-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 ${
            isNativeIOS && Boolean(activePage)
              ? 'top-[calc(var(--safe-top)+60px)]'
              : 'top-[calc(var(--safe-top)+0.75rem)]'
          }`}
        >
          <div className="lg-popover flex items-start gap-2.5 px-4 py-3 text-[13px] leading-snug text-[var(--lg-text)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--lg-red)]" />
            <span className="min-w-0 flex-1 whitespace-pre-line break-words">
              {saveError}
            </span>
            <button
              type="button"
              onClick={clearCaptureSaveError}
              aria-label={t('capture.toolbar.closeSaveError')}
              className="relative shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65 after:absolute after:-inset-[11px] after:content-['']"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 隐藏文件选择控件 */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*,.heic,.heif"
        capture="environment"
        onChange={handleFilesSelected}
        className="hidden"
      />
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*,.heic,.heif"
        multiple
        onChange={handleFilesSelected}
        className="hidden"
      />

      {/* 未配置 API Key 模态弹窗 */}
      <dialog
        ref={apiKeyDialogRef}
        aria-labelledby={dialogTitleId}
        {...({ closedby: 'any' } as Record<string, string>)}
        onPointerDown={handleDialogPointerDown}
        onPointerUp={handleDialogPointerUp}
        className={`lg-popover m-auto w-[calc(100%-2rem)] max-w-sm p-0 text-[var(--lg-text)] overscroll-contain backdrop:overflow-hidden backdrop:overscroll-contain ${
          isAndroidM3
            ? 'backdrop:bg-black/45'
            : 'backdrop:bg-black/45 backdrop:backdrop-blur-md'
        }`}
      >
        <div className="p-6">
          <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-[14px] bg-[var(--lg-orange-soft)] text-[var(--lg-orange)]">
            <KeyRound className="h-5 w-5" />
          </div>
          <h2 id={dialogTitleId} className="lg-nav-title">
            {t('capture.apiDialog.title')}
          </h2>
          <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--lg-text-secondary)]">
            {apiKeyDialog.reason === 'entry'
              ? t('capture.apiDialog.entryDesc')
              : t('capture.apiDialog.retryDesc')}
          </p>
          <form method="dialog" className="mt-5 flex flex-col gap-2.5">
            <button
              type="submit"
              value="settings"
              autoFocus
              className={
                isAndroidM3
                  ? 'm3-btn-filled w-full text-[15px]'
                  : 'lg-primary-pill h-12 w-full text-[15px] font-semibold'
              }
            >
              <Settings className="h-4 w-4" />
              {t('capture.apiDialog.goSettings')}
            </button>
            <button
              type="submit"
              value="manual"
              className={
                isAndroidM3
                  ? 'm3-btn-tonal w-full text-[14px]'
                  : 'lg-pill-btn h-11 w-full text-[14px] font-medium'
              }
            >
              {pages.length > 0 ? t('capture.apiDialog.manualContinue') : t('common.cancel')}
            </button>
          </form>
        </div>
      </dialog>

      {/* 阶段一：单视觉焦点空态首页 */}
      {!activePage ? (
        <CaptureEmptyState
          configLoaded={configLoaded}
          hasApiKey={hasApiKey}
          draftPageCount={pendingDraftMeta?.pages.length ?? 0}
          onResumeDraft={pendingDraftMeta ? () => setDraftDialogOpen(true) : undefined}
          onOpenCamera={() => cameraInputRef.current?.click()}
          onOpenAlbum={() => void handleOpenGallery()}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        /* 阶段二：多图队列工作台（底部预留充足留白，彻底避开原生悬浮保存栏与原生底栏） */
        <div
          className="flex flex-1 flex-col pb-[calc(14rem+var(--safe-bottom))]"
          style={
            isNativeIOS
              ? { paddingTop: 'calc(var(--safe-top) + 60px)' }
              : undefined
          }
        >
          {/* 顶部操作栏：iOS 原生端由 NativeIOSKit 接管；Android 使用 M3 64dp Top App Bar；Web/鸿蒙保留克制悬浮条 */}
          {!isNativeIOS && isAndroidM3 && (
            <header
              className="no-print m3-top-app-bar mb-2"
              data-scrolled={isScrolled ? 'true' : 'false'}
            >
              <div className="m3-top-app-bar-row justify-between gap-1" data-has-leading="true">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      cameraInputRef.current?.click();
                    }}
                    className="m3-btn-tonal min-h-[40px] px-3.5 text-[13px]"
                  >
                    <Camera className="h-4 w-4" />
                    <span>{t('capture.toolbar.camera')}</span>
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      void handleOpenGallery();
                    }}
                    aria-label={t('capture.toolbar.addImage')}
                    title={t('capture.toolbar.addImage')}
                    className="m3-icon-btn"
                  >
                    <ImagePlus className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleRequestResetCapturePages}
                    aria-label={
                      pages.length === 1
                        ? t('capture.toolbar.retake')
                        : t('capture.toolbar.clearAll')
                    }
                    title={t('capture.toolbar.clearAllTitle')}
                    className="m3-icon-btn"
                  >
                    <RotateCcw className="h-5 w-5" />
                  </button>
                </div>

                <div className="flex min-w-0 items-center gap-1">
                  {activeTopStatusLabel ? (
                    <>
                      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary-container)] px-3 py-1.5 text-[12px] font-medium text-[var(--md-sys-color-on-primary-container)]">
                        {activePage.status === 'queued' ? (
                          <Clock className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                        )}
                        <span className="truncate">{activeTopStatusLabel}</span>
                      </span>
                      {(activePage.status === 'queued' ||
                        activePage.status === 'recognizing' ||
                        activePageStreaming) && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => cancelCapturePageRecognition(activePage.id)}
                          className="m3-btn-text min-h-[48px] shrink-0 px-3 text-[13px]"
                        >
                          {t('capture.toolbar.cancel')}
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void retryCapturePage(activePage.id, true)}
                      className="m3-btn-tonal min-h-[40px] shrink-0 px-3.5 text-[13px]"
                    >
                      <RefreshCw className="h-4 w-4" />
                      <span>
                        {activePage.status === 'error'
                          ? t('common.retry')
                          : t('capture.toolbar.retry')}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </header>
          )}

          {!isNativeIOS && !isAndroidM3 && (
            <div
              className="px-4 pb-2"
              style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
            >
              <div className="lg-bar flex items-center justify-between gap-2 rounded-full px-2 py-1.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      cameraInputRef.current?.click();
                    }}
                    className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[13px] font-semibold text-[var(--lg-accent)] transition-transform active:scale-95 disabled:opacity-45"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    {t('capture.toolbar.camera')}
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      void handleOpenGallery();
                    }}
                    className="lg-pill-btn h-8 px-2.5 text-[13px] font-medium"
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    {t('capture.toolbar.addImage')}
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleRequestResetCapturePages}
                    title={t('capture.toolbar.clearAllTitle')}
                    className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[13px] font-medium text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-45"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">
                      {pages.length === 1
                        ? t('capture.toolbar.retake')
                        : t('capture.toolbar.clearAll')}
                    </span>
                  </button>
                </div>

                <div className="flex min-w-0 items-center gap-1.5 pr-0.5">
                  {activeTopStatusLabel ? (
                    <>
                      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-accent)]">
                        {activePage.status === 'queued' ? (
                          <Clock className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                        )}
                        <span className="truncate">{activeTopStatusLabel}</span>
                      </span>
                      {(activePage.status === 'queued' ||
                        activePage.status === 'recognizing' ||
                        activePageStreaming) && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => cancelCapturePageRecognition(activePage.id)}
                          className="inline-flex h-8 shrink-0 items-center rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] active:scale-95 disabled:opacity-40"
                        >
                          {t('capture.toolbar.cancel')}
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void retryCapturePage(activePage.id, true)}
                      className="lg-pill-btn h-8 shrink-0 px-3 text-[12px] font-medium"
                    >
                      <RefreshCw className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                      {activePage.status === 'error'
                        ? t('common.retry')
                        : t('capture.toolbar.retry')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 多图队列横向缩略图托盘（实体卡片承载，严禁内容流内玻璃叠玻璃） */}
          {pages.length > 1 && (
            <div className="px-4 pb-2.5">
              <div className="lg-card px-2.5 py-2">
                <div className="no-scrollbar flex items-center gap-2 overflow-x-auto py-0.5">
                  {pages.map((page, idx) => {
                    const isActive = page.id === activePage.id;
                    const isBusy =
                      page.status === 'normalizing' ||
                      page.status === 'recognizing' ||
                      Boolean(page.streamingLayout);

                    return (
                      <div key={page.id} className="relative shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            if (activePage.id !== page.id) {
                              void haptics.selection();
                            }
                            setActiveCapturePage(page.id);
                          }}
                          className={`relative flex h-[5rem] w-16 flex-col overflow-hidden rounded-[12px] border-[1.5px] bg-[var(--lg-surface)] transition-all duration-200 ${
                            isActive
                              ? 'border-[var(--lg-accent)] ring-2 ring-[var(--lg-accent-soft)]'
                              : 'border-[var(--lg-card-border)] opacity-85 hover:opacity-100'
                          }`}
                        >
                          <div className="relative flex w-full flex-1 items-center justify-center overflow-hidden bg-[var(--lg-surface-secondary)]">
                            {page.thumbnailUrl ? (
                              <img
                                src={page.thumbnailUrl}
                                alt={t('capture.queue.thumbAlt', { index: idx + 1 })}
                                onError={(e) => {
                                  e.currentTarget.style.display = 'none';
                                }}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <ImageIcon className="h-5 w-5 text-[var(--lg-text-tertiary)]" />
                            )}

                            <span className="absolute left-1 top-1 rounded bg-black/75 px-1 py-px text-[11px] font-semibold leading-tight text-white tabular-nums">
                              P{idx + 1}
                            </span>

                            {isBusy && (
                              <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                                <Loader2 className="h-4 w-4 animate-spin text-white" />
                              </div>
                            )}
                          </div>

                          <div
                            className={`flex h-[18px] w-full items-center justify-center gap-0.5 px-1 text-[11px] font-semibold leading-none tabular-nums ${
                              page.status === 'error'
                                ? 'bg-[var(--lg-red-fill)] text-white'
                                : isBusy
                                  ? 'bg-[var(--lg-accent-fill)] text-white'
                                  : page.status === 'queued'
                                    ? 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                                    : page.saved
                                      ? 'bg-[var(--lg-green-soft)] text-[var(--lg-green)]'
                                      : page.questions.length > 0
                                        ? 'bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]'
                                        : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                            }`}
                          >
                            {page.status === 'queued' && (
                              <span>{t('capture.queue.badgeQueued')}</span>
                            )}
                            {page.status === 'normalizing' && (
                              <span>{t('capture.queue.badgeNormalizing')}</span>
                            )}
                            {(page.status === 'recognizing' || page.streamingLayout) && (
                              <span>
                                {page.streamingLayout && page.questions.length > 0
                                  ? t('capture.queue.badgeCount', { count: page.questions.length })
                                  : t('capture.queue.badgeRecognizing')}
                              </span>
                            )}
                            {page.status === 'error' && (
                              <>
                                <AlertCircle className="h-2.5 w-2.5" />
                                <span>{t('common.retry')}</span>
                              </>
                            )}
                            {page.status === 'ready' && !page.streamingLayout && page.saved && (
                              <>
                                <Check className="h-2.5 w-2.5" />
                                <span>{t('capture.queue.badgeSaved')}</span>
                              </>
                            )}
                            {page.status === 'ready' && !page.streamingLayout && !page.saved && (
                              <span>
                                {page.questions.filter((q) => q.selected).length}/
                                {page.questions.length}
                              </span>
                            )}
                          </div>
                        </button>

                        {!saving && (
                          <button
                            type="button"
                            aria-label={t('capture.queue.removePage', { index: idx + 1 })}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeCapturePage(page.id);
                            }}
                            className="absolute -right-1 -top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-black/80 text-white shadow active:bg-[var(--lg-red-fill)] after:absolute after:-inset-3 after:content-['']"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      void handleOpenGallery();
                    }}
                    className="flex h-[5rem] w-14 shrink-0 flex-col items-center justify-center gap-1 rounded-[12px] border border-dashed border-[var(--lg-separator-opaque)] bg-[var(--lg-surface-secondary)] text-[11px] font-medium text-[var(--lg-text-secondary)] active:opacity-70 disabled:opacity-40"
                  >
                    <ImagePlus className="h-4 w-4" />
                    <span>{t('capture.queue.addMore')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 当前页已入库提示条 */}
          {activePage.saved && (
            <div className="px-4 pb-2.5">
              <div className="lg-banner items-center" data-tone="success" role="status">
                <CheckCircle2 className="lg-banner-icon h-4 w-4" />
                <span className="min-w-0 flex-1 font-medium tabular-nums">
                  {t('capture.saveBar.pageSavedTitle', { count: activePage.savedIds.length })}
                </span>
                {pages.length > 1 && queueStats.unsavedReadyPageCount > 0 && (
                  <span className="shrink-0 text-[12px] text-[var(--lg-text-secondary)]">
                    {t('capture.status.otherUnsavedPages', {
                      count: queueStats.unsavedReadyPageCount,
                    })}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* 单页保存成功后的轻提示 */}
          {saveNotice && (
            <div className="px-4 pb-2.5">
              <div className="lg-banner items-center" data-tone="success" role="status">
                <CheckCircle2 className="lg-banner-icon h-4 w-4" />
                <span className="min-w-0 flex-1">{saveNotice}</span>
                <button
                  type="button"
                  onClick={clearCaptureSaveNotice}
                  aria-label={t('common.closeNotice')}
                  className="relative shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65 after:absolute after:-inset-[11px] after:content-['']"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 合并操作可逆撤销提示条 */}
          {lastMergeUndo && (
            <div className="px-4 pb-2.5">
              <div className="lg-banner items-center" data-tone="info" role="status">
                <GitMerge className="lg-banner-icon h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 text-[13px] font-medium">
                  {lastMergeUndo.kind === 'selected_boxes'
                    ? t('capture.merge.selectedDone', {
                        count: lastMergeUndo.summaryCount ?? 2,
                      })
                    : lastMergeUndo.kind === 'adjacent_cross_page'
                      ? t('capture.merge.crossPageDone')
                      : lastMergeUndo.kind === 'remove_figure'
                        ? t('capture.merge.figureRemovedDone')
                        : t('capture.merge.samePageDone')}
                </span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => undoLastQuestionMerge()}
                  className="relative inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 text-[12px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-45 after:absolute after:-inset-y-2 after:-left-1 after:right-0 after:content-['']"
                >
                  <Undo2 className="h-3 w-3" />
                  <span>{t('capture.merge.undoBtn')}</span>
                </button>
                <button
                  type="button"
                  onClick={dismissLastMergeUndo}
                  aria-label={t('capture.merge.dismissAria')}
                  className="relative shrink-0 rounded-full p-1 text-[var(--lg-text-secondary)] active:opacity-65 after:absolute after:-inset-y-[11px] after:-left-0.5 after:-right-[11px] after:content-['']"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 情况 A：尚未完成图片归一化 */}
          {!activePage.normalizedImage ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12 text-center">
              {activePage.status === 'error' ? (
                <div className="lg-banner w-full max-w-md flex-col gap-3 p-4 text-left" data-tone="error" role="alert">
                  <div className="flex items-start gap-2.5">
                    <AlertCircle className="lg-banner-icon h-4 w-4" />
                    <p className="min-w-0 flex-1 whitespace-pre-line break-words text-[13px] font-medium leading-relaxed">
                      {activePage.errorMessage || t('capture.status.imageProcessFailed')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2 pl-6">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void retryCapturePage(activePage.id, false)}
                      className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--lg-red-fill)] px-4 text-[13px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t('common.retry')}
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => removeCapturePage(activePage.id)}
                      className="lg-pill-btn h-9 px-4 text-[13px] font-medium text-[var(--lg-red)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {t('capture.status.removePageBtn')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-3 px-6 py-8">
                  {activePage.status === 'queued' ? (
                    <Clock className="h-6 w-6 text-[var(--lg-text-secondary)]" />
                  ) : (
                    <Loader2 className="h-6 w-6 animate-spin text-[var(--lg-accent)]" />
                  )}
                  <p className="text-[14px] font-medium text-[var(--lg-text-secondary)]">
                    {activePage.status === 'queued'
                      ? t('capture.status.queuedShort')
                      : t('capture.status.normalizingShort')}
                  </p>
                </div>
              )}
            </div>
          ) : (
            /* 情况 B：聚焦主画布与单层题目卡片 */
            <>
              {activePage.status === 'error' && activePage.errorMessage && (
                <div className="px-4 pb-2.5">
                  <div className="lg-banner flex-col gap-2.5 p-3.5" data-tone="error" role="alert">
                    <div className="flex w-full items-start gap-2.5">
                      <AlertCircle className="lg-banner-icon h-4 w-4" />
                      <div className="min-w-0 flex-1 space-y-2.5">
                        <FriendlyErrorBanner
                          error={activePage.errorMessage}
                          context="ocr"
                          compact
                        />
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void retryCapturePage(activePage.id, true)}
                            className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-red-fill)] px-3.5 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            {t('capture.status.retryBtn')}
                          </button>
                          {!hasApiKey && (
                            <button
                              type="button"
                              onClick={onOpenSettings}
                              className="lg-pill-btn h-8 px-3.5 text-[12px] font-medium text-[var(--lg-accent)]"
                            >
                              <Settings className="h-3.5 w-3.5" />
                              {t('capture.empty.goSettings')}
                            </button>
                          )}
                        </div>

                        {activePage.rawVlmOutput && (
                          <details className="overflow-hidden rounded-[10px] bg-[var(--lg-surface)] text-[12px]">
                            <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 font-medium text-[var(--lg-text-secondary)]">
                              <span>{t('capture.status.viewRawOutput')}</span>
                              <ChevronDown className="h-3.5 w-3.5" />
                            </summary>
                            <div className="border-t border-[var(--lg-separator)] p-2.5">
                              <div className="mb-1.5 flex justify-end">
                                <button
                                  type="button"
                                  onClick={() => void handleCopyRawOutput(activePage.rawVlmOutput)}
                                  className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[11px] font-medium text-[var(--lg-text-secondary)]"
                                >
                                  {copiedRaw ? (
                                    <>
                                      <Check className="h-3 w-3 text-[var(--lg-green)]" />
                                      {t('common.copied')}
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-3 w-3" />
                                      {t('common.copy')}
                                    </>
                                  )}
                                </button>
                              </div>
                              <pre className="no-scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-[8px] bg-[var(--lg-surface-secondary)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--lg-text)]">
                                {activePage.rawVlmOutput}
                              </pre>
                            </div>
                          </details>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {activePage.recognizedEmptyHint &&
                activePage.status === 'ready' &&
                !activePage.errorMessage && (
                  <div className="px-4 pb-2.5">
                    <div className="lg-banner flex-col gap-1.5 p-3.5" data-tone="warning" role="status">
                      <p className="font-semibold text-[var(--lg-text)]">
                        {t('capture.status.emptyTitle')}
                      </p>
                      <p className="text-[12px] text-[var(--lg-text-secondary)]">
                        {t('capture.status.emptyManualHint')}
                      </p>
                      {activePage.rawVlmOutput && (
                        <details className="mt-1 w-full overflow-hidden rounded-[10px] bg-[var(--lg-surface)]">
                          <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-[var(--lg-text-secondary)]">
                            {t('capture.status.viewRawOutput')}
                          </summary>
                          <pre className="no-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] p-2.5 font-mono text-[11px] text-[var(--lg-text)]">
                            {activePage.rawVlmOutput}
                          </pre>
                        </details>
                      )}
                    </div>
                  </div>
                )}

              {/* 轻量选框计数 + ONNX 透明状态标签 + 来源文件夹 + 快捷勾选行 */}
              <div className="space-y-2 px-4 pb-1 pt-0.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <h3 className="text-[14px] font-semibold tabular-nums text-[var(--lg-text)]">
                      {activePageStreaming
                        ? t('capture.status.streamingFoundHeader', {
                            count: activePage.questions.length,
                          })
                        : t('capture.status.selectedHeader', {
                            selected: activePageSelectedCount,
                            total: activePage.questions.length,
                          })}
                    </h3>

                    {activePage.status === 'ready' &&
                      !activePageStreaming &&
                      ((caps.supportsNativeOcr &&
                        activePage.nativeOcrEngine &&
                        activePage.nativeOcrEngine !== 'none') ||
                        (advancedConfig.enableOnnxLayout &&
                          activePage.onnxLayoutStatus &&
                          activePage.onnxLayoutStatus !== 'disabled')) && (() => {
                        const ocrPart =
                          caps.supportsNativeOcr &&
                          activePage.nativeOcrEngine &&
                          activePage.nativeOcrEngine !== 'none'
                            ? caps.nativeOcrDisplayMode === 'apple-vision'
                              ? t('capture.ocr.vision', {
                                  ms: activePage.nativeOcrDurationMs ?? 0,
                                })
                              : caps.nativeOcrDisplayMode === 'local-offline'
                                ? t('capture.ocr.localOffline', {
                                    ms: activePage.nativeOcrDurationMs ?? 0,
                                  })
                                : ''
                            : '';
                        const hasOnnxBadge =
                          advancedConfig.enableOnnxLayout &&
                          activePage.onnxLayoutStatus &&
                          activePage.onnxLayoutStatus !== 'disabled';
                        const onnxPart = hasOnnxBadge
                          ? activePage.onnxLayoutStatus === 'fused'
                            ? t('capture.onnx.fused', {
                                ms: activePage.onnxLayoutDurationMs ?? 0,
                              })
                            : t('capture.onnx.degraded', {
                                reason: t(
                                  activePage.onnxLayoutDegradeReason === 'model_not_downloaded'
                                    ? 'capture.onnx.reasonNotDownloaded'
                                    : activePage.onnxLayoutDegradeReason === 'timeout'
                                      ? 'capture.onnx.reasonTimeout'
                                      : activePage.onnxLayoutDegradeReason === 'unsupported'
                                        ? 'capture.onnx.reasonUnsupported'
                                        : activePage.onnxLayoutDegradeReason === 'empty'
                                          ? 'capture.onnx.reasonEmpty'
                                          : 'capture.onnx.reasonError',
                                ),
                              })
                          : '';
                        const isHealthy =
                          !hasOnnxBadge || activePage.onnxLayoutStatus === 'fused';
                        const label = [ocrPart, onnxPart].filter(Boolean).join(' · ');
                        return (
                          <span
                            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                              isHealthy
                                ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                isHealthy ? 'bg-emerald-500' : 'bg-amber-500'
                              }`}
                            />
                            {label}
                          </span>
                        );
                      })()}
                  </div>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={openFolderPicker}
                    className={
                      isAndroidM3
                        ? 'm3-assist-chip max-w-[196px]'
                        : 'lg-pill-btn inline-flex h-8 max-w-[180px] items-center gap-1.5 px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] disabled:opacity-45'
                    }
                  >
                    <Folder
                      className="h-3.5 w-3.5 shrink-0"
                      style={
                        selectedFolder?.color ? { color: selectedFolder.color } : undefined
                      }
                    />
                    <span className="truncate">{targetFolderName}</span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  </button>
                </div>

                {activePage.questions.length > 0 && !activePageStreaming && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={saving || activePage.saved}
                      data-active={
                        isAndroidM3
                          ? activePageMarkedCount > 0 &&
                            activePageSelectedCount === activePageMarkedCount
                          : undefined
                      }
                      onClick={() => {
                        const res = selectOnlyMarkedQuestionsInPage(activePage.id);
                        if (res.markedCount === 0) {
                          showTempFilterHint(t('capture.filter.noMarkedHint'));
                        } else {
                          showTempFilterHint(
                            t('capture.filter.selectedMarkedHint', { count: res.markedCount }),
                          );
                        }
                      }}
                      className={
                        isAndroidM3
                          ? 'm3-filter-chip'
                          : `inline-flex h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium transition-all active:scale-95 disabled:opacity-40 ${
                              activePageMarkedCount > 0
                                ? 'bg-[var(--lg-orange-soft)] text-[var(--lg-orange)]'
                                : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                            }`
                      }
                    >
                      <Star className="h-3.5 w-3.5 fill-current" />
                      <span className="tabular-nums">
                        {t('capture.filter.onlyMarked', { count: activePageMarkedCount })}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={
                        saving ||
                        activePage.saved ||
                        activePageSelectedCount === activePage.questions.length
                      }
                      onClick={() => setAllQuestionsSelectedInPage(activePage.id, true)}
                      className={
                        isAndroidM3
                          ? 'm3-assist-chip'
                          : 'inline-flex h-8 items-center rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] transition-all active:scale-95 disabled:opacity-40'
                      }
                    >
                      {t('common.selectAll')}
                    </button>

                    <button
                      type="button"
                      disabled={saving || activePage.saved || activePageSelectedCount === 0}
                      onClick={() => setAllQuestionsSelectedInPage(activePage.id, false)}
                      className={
                        isAndroidM3
                          ? 'm3-assist-chip'
                          : 'inline-flex h-8 items-center rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text-secondary)] transition-all active:scale-95 disabled:opacity-40'
                      }
                    >
                      {t('common.clear')}
                    </button>
                  </div>
                )}

                {filterHint && (
                  <p className="text-[12px] text-[var(--lg-text-secondary)]" role="status">
                    {filterHint}
                  </p>
                )}
              </div>

              {viewport?.mode === 'expanded-dual' && (
                <div className="mb-2 flex justify-end px-4">
                  <button
                    type="button"
                    onClick={() => setPreferSinglePane((v) => !v)}
                    className="lg-pill-btn h-8 px-3 text-[12px] font-medium text-[var(--lg-accent)]"
                  >
                    {preferSinglePane
                      ? t('responsiveWorkbench.layout.switchToDual')
                      : t('responsiveWorkbench.layout.switchToSingle')}
                  </button>
                </div>
              )}

              <div
                className={isDualCapture ? 'workbench-dual-grid px-4' : ''}
                style={
                  isDualCapture
                    ? {
                        gridTemplateColumns: viewport?.isFoldSquareExpanded
                          ? 'minmax(0, 1fr) minmax(0, 1fr)'
                          : 'minmax(0, 42fr) minmax(0, 58fr)',
                        gap: `${viewport?.creaseGapPx ?? 16}px`,
                      }
                    : undefined
                }
              >
                <div className={isDualCapture ? 'workbench-dual-pane workbench-dual-pane-sticky' : ''}>
                  <BBoxEditor
                    key={activePage.id}
                    imageUrl={activePage.thumbnailUrl}
                    imageWidth={activePage.normalizedImage.width}
                    imageHeight={activePage.normalizedImage.height}
                    questions={activePage.questions}
                    selectedQuestionId={activePage.selectedQuestionId}
                    onnxLayoutBlocks={activePage.onnxLayoutBlocks}
                    showOnnxLayoutOverlay={advancedConfig.showOnnxLayoutOverlay}
                    streamingLayout={activePageStreaming}
                    disabled={saving || activePage.saved || activePageStreaming}
                    onSelectQuestion={(tempId) => {
                      selectQuestionInPage(activePage.id, tempId);
                      if (tempId) {
                        const targetEl = reviewCardRefs.current.get(tempId);
                        targetEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                      }
                    }}
                    onToggleQuestionSelected={(tempId) =>
                      toggleQuestionSelectedInPage(activePage.id, tempId)
                    }
                    onUpdateQuestionBBox={(tempId, bbox) =>
                      updateQuestionBBoxInPage(activePage.id, tempId, bbox)
                    }
                    onDeleteQuestion={(tempId) => deleteQuestionFromPage(activePage.id, tempId)}
                    onAddManualQuestion={(bbox) => addManualQuestionToPage(activePage.id, bbox)}
                    onAddDirectOcrQuestion={(bbox) =>
                      addDirectOcrQuestionToPage(activePage.id, bbox)
                    }
                    onAddFigure={(qId, bbox) => addFigureToQuestion(activePage.id, qId, bbox)}
                    onUpdateFigureBBox={(qId, figId, bbox) =>
                      updateFigureBBoxInPage(activePage.id, qId, figId, bbox)
                    }
                    onDeleteFigure={(qId, figId) =>
                      deleteFigureFromQuestion(activePage.id, qId, figId)
                    }
                    onMergeSelectedQuestions={() => {
                      mergeSelectedQuestionsInPage(activePage.id);
                    }}
                  />
                </div>

                <section
                  aria-label={t('capture.list.ariaLabel')}
                  className={isDualCapture ? 'workbench-dual-pane space-y-3 pt-1' : 'space-y-3 px-4 pt-4'}
                >
                  {activePage.questions.length === 0 ? (
                    <div className="lg-card px-4 py-8 text-center">
                      <p className="text-[15px] font-medium text-[var(--lg-text)]">
                        {activePage.status === 'recognizing' ||
                        activePage.status === 'queued' ||
                        activePageStreaming
                          ? t('capture.saveBar.locating')
                          : t('capture.list.emptyTitle')}
                      </p>
                      {activePage.status !== 'recognizing' &&
                        activePage.status !== 'queued' &&
                        !activePageStreaming && (
                          <p className="mt-1 text-[13px] text-[var(--lg-text-secondary)]">
                            {t('capture.list.emptyManualHint')}
                          </p>
                        )}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {(() => {
                        const activePageIndex = pages.findIndex((p) => p.id === activePage.id);
                        let crossPagePrev: {
                          pageNumber: number;
                          question: (typeof activePage.questions)[number];
                        } | null = null;
                        for (let i = activePageIndex - 1; i >= 0; i -= 1) {
                          const cand = pages[i];
                          if (
                            cand.status === 'ready' &&
                            !cand.saved &&
                            !cand.streamingLayout &&
                            cand.questions.length > 0
                          ) {
                            crossPagePrev = {
                              pageNumber: i + 1,
                              question: cand.questions[cand.questions.length - 1],
                            };
                            break;
                          }
                        }

                        return activePage.questions.map((q, idx) => {
                          const isFirstOnPage = idx === 0;
                          const prevQuestion = isFirstOnPage
                            ? crossPagePrev?.question ?? null
                            : activePage.questions[idx - 1];
                          const isCrossPage = Boolean(isFirstOnPage && crossPagePrev);
                          const canMergeIntoPrev = Boolean(
                            prevQuestion &&
                              !activePage.saved &&
                              !q.recognizing &&
                              !prevQuestion.recognizing,
                          );
                          const showCrossPageContinuationHint = Boolean(
                            isCrossPage &&
                              prevQuestion &&
                              canMergeIntoPrev &&
                              queueStats.processingCount === 0 &&
                              detectCrossPageContinuation(prevQuestion, q),
                          );

                          return (
                            <div
                              key={q.tempId}
                              ref={(el) => {
                                if (el) {
                                  reviewCardRefs.current.set(q.tempId, el);
                                } else {
                                  reviewCardRefs.current.delete(q.tempId);
                                }
                              }}
                            >
                              <QuestionReviewCard
                                index={idx}
                                question={q}
                                sourceBlob={activePage.normalizedImage!.blob}
                                onnxLayoutBlocks={activePage.onnxLayoutBlocks}
                                nativeOcrLines={activePage.nativeOcrLines}
                                isSelected={q.tempId === activePage.selectedQuestionId}
                                disabled={saving || activePage.saved || activePageStreaming}
                                canMergeIntoPrev={canMergeIntoPrev}
                                mergePrevIsCrossPage={isCrossPage}
                                mergePrevPageNumber={isCrossPage ? crossPagePrev?.pageNumber : undefined}
                                showCrossPageContinuationHint={showCrossPageContinuationHint}
                                onSelect={() => selectQuestionInPage(activePage.id, q.tempId)}
                                onToggleSelected={() =>
                                  toggleQuestionSelectedInPage(activePage.id, q.tempId)
                                }
                                onChange={(updater) =>
                                  patchQuestionInPage(activePage.id, q.tempId, updater)
                                }
                                onDelete={() => deleteQuestionFromPage(activePage.id, q.tempId)}
                                onDeleteFigure={(figId) =>
                                  deleteFigureFromQuestion(activePage.id, q.tempId, figId)
                                }
                                onReRecognize={() =>
                                  void reRecognizeQuestionInPage(activePage.id, q.tempId)
                                }
                                onMergeIntoPrev={() => {
                                  mergeQuestionIntoPrevious(activePage.id, q.tempId);
                                }}
                              />
                            </div>
                          );
                        });
                      })()}
                    </div>
                  )}
                </section>
              </div>
            </>
          )}

          {/* 底部悬浮保存胶囊（iOS 原生端始终由真·原生 Liquid Glass 悬浮栏接管，避免弹窗打开时 HTML 底栏闪现） */}
          {!isNativeIOS && (
            <CaptureSaveBar
              pageCount={pages.length}
              activePage={activePage}
              activePageSelectedCount={activePageSelectedCount}
              activePageCanSave={activePageCanSave}
              unsavedQuestionCount={queueStats.unsavedQuestionCount}
              saving={saving}
              saveProgress={saveProgress}
              targetFolderName={targetFolderName}
              targetFolderColor={selectedFolder?.color}
              onOpenFolderPicker={openFolderPicker}
              onSaveCurrent={() => void saveCapturePages('current', onSaved)}
              onSaveAll={() => void saveCapturePages('all', onSaved)}
            />
          )}
        </div>
      )}

      {/* 来源文件夹选择抽屉（iOS Inset Grouped / Android M3 Modal Bottom Sheet） */}
      <ModalShell
        open={folderPickerOpen}
        ariaLabel={t('capture.folderPicker.ariaLabel')}
        closeOnBackdropClick={!saving}
        onClose={() => {
          if (saving) return;
          void haptics.impactLight();
          setFolderPickerOpen(false);
          setCreatingFolder(false);
        }}
        backdropClassName={`no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center ${
          isAndroidM3
            ? 'm3-sheet-backdrop'
            : 'bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]'
        }`}
        className={`lg-sheet lg-animate-sheet flex max-h-[75dvh] w-full flex-col overflow-hidden ${
          isAndroidM3 ? 'm3-sheet-container' : 'max-w-md'
        }`}
      >
            <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
              <span className="lg-sheet-grabber mb-2.5" aria-hidden="true" />
              <div className="flex items-center justify-between">
                <h3 className="lg-nav-title">{t('capture.folderPicker.drawerTitle')}</h3>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setFolderPickerOpen(false);
                    setCreatingFolder(false);
                  }}
                  aria-label={t('common.close')}
                  className={
                    isAndroidM3
                      ? 'm3-icon-btn'
                      : "lg-icon-btn relative after:absolute after:-inset-1.5 after:content-['']"
                  }
                >
                  <X className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
                </button>
              </div>
            </div>

            <div className="no-scrollbar flex-1 space-y-4 overflow-y-auto px-4 py-4">
              <div className="lg-inset-group">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    void haptics.selection();
                    setCaptureTargetFolderId(undefined);
                    setFolderPickerOpen(false);
                  }}
                  className="lg-list-row"
                >
                  <Folder className="h-4 w-4 shrink-0 text-[var(--lg-text-secondary)]" />
                  <span className="lg-row-title truncate">{t('common.uncategorized')}</span>
                  {!selectedFolder && (
                    <Check className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" strokeWidth={2.5} />
                  )}
                </button>

                {activeFolders.map((folder) => {
                  const active = selectedFolder?.id === folder.id;
                  return (
                    <button
                      key={folder.id}
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        void haptics.selection();
                        setCaptureTargetFolderId(folder.id);
                        setFolderPickerOpen(false);
                      }}
                      className="lg-list-row"
                    >
                      <span
                        className="h-3 w-3 shrink-0 rounded-full"
                        style={{ backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0] }}
                      />
                      <span className="lg-row-title truncate">{folder.name}</span>
                      {active && (
                        <Check className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" strokeWidth={2.5} />
                      )}
                    </button>
                  );
                })}
              </div>

              <div>
                {!creatingFolder ? (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      setFolderError(null);
                      setCreatingFolder(true);
                    }}
                    className={
                      isAndroidM3
                        ? 'm3-btn-tonal w-full'
                        : 'lg-pill-btn h-11 w-full text-[14px] font-medium text-[var(--lg-accent)]'
                    }
                  >
                    <FolderPlus className="h-4 w-4" />
                    {t('capture.folderPicker.newBtn')}
                  </button>
                ) : (
                  <div className="lg-card space-y-3 p-3.5">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        disabled={saving}
                        value={newFolderName}
                        onChange={(e) => {
                          setNewFolderName(e.target.value);
                          if (folderError) setFolderError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleQuickCreateFolder();
                          }
                        }}
                        placeholder={t('capture.folderPicker.namePlaceholder')}
                        maxLength={32}
                        className="lg-input h-9 min-w-0 flex-1 px-3 text-[14px] disabled:opacity-55"
                      />
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleQuickCreateFolder()}
                        className={
                          isAndroidM3
                            ? 'm3-btn-filled shrink-0'
                            : 'lg-primary-pill h-9 shrink-0 px-4 text-[13px] font-semibold'
                        }
                      >
                        {t('common.create')}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-5 pt-0.5">
                      {FOLDER_COLOR_PRESETS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          disabled={saving}
                          aria-label={t('capture.folderPicker.colorAria', { color })}
                          onClick={() => {
                            void haptics.selection();
                            setNewFolderColor(color);
                          }}
                          className={`relative h-6 w-6 rounded-full transition-transform after:absolute after:-inset-2.5 after:content-[''] ${
                            newFolderColor === color
                              ? 'scale-110 ring-2 ring-[var(--lg-text)]/45 ring-offset-2 ring-offset-[var(--lg-surface)]'
                              : 'opacity-80'
                          }`}
                          style={{ backgroundColor: color }}
                        />
                      ))}
                    </div>
                    {folderError && (
                      <p className="text-[12px] font-medium text-[var(--lg-red)]">
                        {folderError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
      </ModalShell>

      {/* 未完成草稿恢复/清除提示弹窗 */}
      <ModalShell
        open={Boolean(isTabActive && !activePage && draftDialogOpen && pendingDraftMeta)}
        role="dialog"
        ariaLabelledBy="capture-draft-dialog-title"
        usePortal
        backdropClassName={`lg-animate-backdrop fixed inset-0 z-[90] flex items-center justify-center px-6 ${
          isAndroidM3 ? 'bg-[var(--md-sys-color-scrim)]' : 'bg-black/45 backdrop-blur-[3px]'
        }`}
        className={
          isAndroidM3
            ? 'lg-popover w-full max-w-[328px] overflow-hidden p-6'
            : 'lg-popover lg-alert w-full max-w-[300px] overflow-hidden'
        }
        onClose={() => setDraftDialogOpen(false)}
      >
        {isAndroidM3 ? (
          <>
            <h3
              id="capture-draft-dialog-title"
              className="text-[22px] font-medium leading-7 text-[var(--md-sys-color-on-surface)]"
            >
              {t('capture.empty.draftDialogTitle')}
            </h3>
            <p className="mt-3 text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
              {t('capture.empty.draftDialogDesc', { count: pendingDraftMeta?.pages.length ?? 0 })}
            </p>
            <div className="mt-6 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void haptics.notifyWarning();
                  void clearCaptureDraftMetadata();
                  setPendingDraftMeta(null);
                  setDraftDialogOpen(false);
                }}
                data-tone="error"
                className="m3-btn-text"
              >
                {t('capture.empty.draftDialogDiscard')}
              </button>
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setDraftDialogOpen(false);
                  void handleOpenGallery();
                }}
                className="m3-btn-text font-semibold"
              >
                {t('capture.empty.draftDialogRepick')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-2 px-5 pb-4 pt-6 text-center">
              <h3
                id="capture-draft-dialog-title"
                className="text-[17px] font-semibold text-[var(--lg-text)]"
              >
                {t('capture.empty.draftDialogTitle')}
              </h3>
              <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
                {t('capture.empty.draftDialogDesc', { count: pendingDraftMeta?.pages.length ?? 0 })}
              </p>
            </div>
            <div className="lg-alert-actions">
              <button
                type="button"
                onClick={() => {
                  void haptics.notifyWarning();
                  void clearCaptureDraftMetadata();
                  setPendingDraftMeta(null);
                  setDraftDialogOpen(false);
                }}
                data-tone="destructive"
                className="lg-alert-btn"
              >
                {t('capture.empty.draftDialogDiscard')}
              </button>
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setDraftDialogOpen(false);
                  void handleOpenGallery();
                }}
                className="lg-alert-btn font-semibold text-[var(--lg-accent)]"
              >
                {t('capture.empty.draftDialogRepick')}
              </button>
            </div>
          </>
        )}
      </ModalShell>
    </div>
  );
}
