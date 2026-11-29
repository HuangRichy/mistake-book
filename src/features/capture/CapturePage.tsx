import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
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
  X,
} from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { createFolder, db, FOLDER_COLOR_PRESETS } from '../../db';
import type { FolderItem } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import {
  presentNativeAlert,
  useNativeFloatingActionBar,
  useNativeTopBar,
  type NativeTopBarItem,
  type NativeTopBarMenuOption,
} from '../../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { BBoxEditor } from './BBoxEditor';
import { CaptureEmptyState } from './CaptureEmptyState';
import { CaptureSaveBar } from './CaptureSaveBar';
import {
  addFigureToQuestion,
  addManualQuestionToPage,
  cancelCapturePageRecognition,
  clearCaptureSaveError,
  clearCaptureSaveNotice,
  closeApiKeyDialog,
  deleteFigureFromQuestion,
  deleteQuestionFromPage,
  enqueueCaptureFiles,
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
  updateFigureBBoxInPage,
  updateQuestionBBoxInPage,
  useCaptureStore,
} from './captureStore';
import { QuestionReviewCard } from './QuestionReviewCard';

const EMPTY_FOLDERS: FolderItem[] = [];

export interface CapturePageProps {
  onSaved: (ids: string[]) => void;
  onOpenSettings: () => void;
}

export function CapturePage({ onSaved, onOpenSettings }: CapturePageProps) {
  const {
    pages,
    activePageId,
    targetFolderId,
    vlmConfig,
    configLoaded,
    apiKeyDialog,
    saving,
    saveProgress,
    saveError,
    saveNotice,
  } = useCaptureStore();

  const [folderPickerOpen, setFolderPickerOpen] = useState(false);

  useHideNativeTabBar(apiKeyDialog.open || folderPickerOpen);
  useBackHandler(apiKeyDialog.open, () => {
    const dialog = apiKeyDialogRef.current;
    if (dialog?.open) {
      dialog.close('back');
    } else {
      closeApiKeyDialog();
    }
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
  const apiKeyDialogRef = useRef<HTMLDialogElement | null>(null);
  const dialogBackdropDownRef = useRef(false);
  const dialogTitleId = useId();
  const isNativeIOS = isNativeIOSPlatform();

  useEffect(() => {
    return () => {
      if (filterHintTimerRef.current !== null) {
        window.clearTimeout(filterHintTimerRef.current);
      }
    };
  }, []);

  const showTempFilterHint = (text: string) => {
    setFilterHint(text);
    if (filterHintTimerRef.current !== null) {
      window.clearTimeout(filterHintTimerRef.current);
    }
    filterHintTimerRef.current = window.setTimeout(() => {
      setFilterHint(null);
      filterHintTimerRef.current = null;
    }, 2600);
  };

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
  const targetFolderName = selectedFolder ? selectedFolder.name : '未分类';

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
      setFolderError('请输入文件夹名称');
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
      setFolderError(err instanceof Error ? err.message : '新建文件夹失败');
    }
  };

  const hasApiKey = Boolean(vlmConfig?.apiKey?.trim());
  const activePage = useMemo(
    () => pages.find((p) => p.id === activePageId) ?? pages[0] ?? null,
    [pages, activePageId],
  );

  // 每次进入拍题页时同步最新模型配置（保留模块级未保存队列）
  useEffect(() => {
    void refreshCaptureVlmConfig();
  }, []);

  // 同步原生 <dialog> 的打开状态与关闭回传
  useEffect(() => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;

    if (apiKeyDialog.open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [apiKeyDialog.open]);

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

  // 桌面端 Ctrl+V 连续粘贴图片入队
  useEffect(() => {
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
  }, [saving]);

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
    if (activePage.status === 'queued') return '排队中';
    if (activePage.status === 'normalizing') return '处理图片…';
    if (activePage.streamingLayout) {
      const count = activePage.streamedCount ?? activePage.questions.length;
      return count > 0 ? `正在框选：已发现 ${count} 题…` : '正在定位题目…';
    }
    if (activePage.status === 'recognizing') {
      return activePage.pipelineMode === 'two_stage' ? '正在定位题目…' : '正在识别题目…';
    }
    if (activePage.status === 'ready' && activePageOcrRunningCount > 0) {
      return `正在识别 ${activePageOcrRunningCount} 题…`;
    }
    return null;
  }, [activePage, activePageOcrRunningCount]);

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
        title: isSingle ? '重拍当前试卷？' : '清空全部图片？',
        message: isSingle
          ? '将移除当前图片及未保存的框选进度。'
          : `将清空当前队列中的 ${pages.length} 张图片及未保存进度。`,
        actions: [
          { id: 'cancel', title: '取消', style: 'cancel' },
          { id: 'reset', title: isSingle ? '重拍' : '清空全部', style: 'destructive' },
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
        title: '未分类',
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
        title: '新建 / 管理文件夹',
        icon: 'slider.horizontal.3',
        dividerBefore: true,
      },
    ];
    return items;
  }, [activeFolders, selectedFolder]);

  // 原生液态玻璃顶栏（左侧拍照/加图/重拍融合簇 + 中央实时进度胶囊 + 右侧取消/重识别）
  const nativeTopBarConfig = useMemo(() => {
    if (!shouldUseNativeWorkspaceChrome || !activePage) return null;
    const isCancellable =
      activePage.status === 'queued' ||
      activePage.status === 'recognizing' ||
      activePageStreaming ||
      activePageOcrRunningCount > 0;
    const rightItems: NativeTopBarItem[] = isCancellable
      ? [{ id: 'cancel', title: '取消', disabled: saving }]
      : [
          {
            id: 'retry',
            icon: 'arrow.clockwise',
            disabled: saving,
          },
        ];

    return {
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
          albumInputRef.current?.click();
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

    if (saving) {
      title = saveProgress || '正在保存…';
      subtitle = `存入：${targetFolderName}`;
      buttonTitle = '保存中…';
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
      title = discovered > 0 ? `正在框选：已发现 ${discovered} 题…` : '正在定位题目…';
      subtitle = `存入：${targetFolderName}`;
      buttonTitle = '正在定位…';
      disabled = true;
      loading = true;
    } else if (isActivePageBusy && queueStats.unsavedQuestionCount === 0) {
      title =
        activePage.status === 'queued'
          ? '排队中'
          : activePage.status === 'normalizing'
            ? '处理图片…'
            : activePage.pipelineMode === 'two_stage'
              ? '正在定位题目…'
              : '正在识别题目…';
      subtitle = `存入：${targetFolderName}`;
      buttonTitle = '正在定位…';
      disabled = true;
      loading = true;
    } else if (activePage.status === 'error' && queueStats.unsavedQuestionCount === 0) {
      title = '识别未完成';
      subtitle = '可重试或手动框选';
      buttonTitle = '存入错题本';
      disabled = true;
    } else if (activePage.saved && queueStats.unsavedQuestionCount === 0) {
      title = `已保存 ${activePage.savedIds.length} 题`;
      subtitle = `存入：${targetFolderName}`;
      buttonTitle = '已保存';
      disabled = true;
    } else {
      title = `已选 ${selectedForTitle} / 共 ${totalForTitle} 题`;
      subtitle =
        ocrBusySelectedCount > 0
          ? `正在识别 ${ocrBusySelectedCount} 题…`
          : `存入：${targetFolderName}`;
      buttonTitle = ocrBusySelectedCount > 0 ? '识别中…' : '存入错题本';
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
          className={`fixed left-1/2 z-50 w-[calc(100%-1.75rem)] max-w-md -translate-x-1/2 ${
            isNativeIOS && Boolean(activePage)
              ? 'top-[calc(env(safe-area-inset-top)+58px)]'
              : 'top-[calc(env(safe-area-inset-top)+0.75rem)]'
          }`}
        >
          <div className="flex items-start gap-2.5 rounded-[20px] border border-[var(--lg-red)]/35 bg-[var(--lg-surface)]/95 px-3.5 py-3 text-[12px] font-medium text-[var(--lg-red)] shadow-[0_14px_34px_rgba(0,0,0,0.22)] backdrop-blur-xl">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 whitespace-pre-line break-words leading-snug">
              {saveError}
            </span>
            <button
              type="button"
              onClick={clearCaptureSaveError}
              aria-label="关闭保存错误提示"
              className="shrink-0 rounded-full p-1 text-[var(--lg-text-tertiary)] active:bg-[var(--lg-surface-tertiary)]"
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
        className="lg-popover m-auto w-[calc(100%-2rem)] max-w-sm p-0 text-[var(--lg-text)] overscroll-contain backdrop:overflow-hidden backdrop:bg-black/50 backdrop:backdrop-blur-md backdrop:overscroll-contain"
      >
        <div className="p-5">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--lg-orange-soft)] text-[var(--lg-orange)]">
            <KeyRound className="h-5 w-5" />
          </div>
          <h2 id={dialogTitleId} className="lg-nav-title">
            未配置模型 API Key
          </h2>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
            {apiKeyDialog.reason === 'entry'
              ? '前往设置填写 API Key 后可自动识别错题；你也可以先手动框选原图保存。'
              : '自动识别需要配置 OpenAI 或 Gemini API Key。'}
          </p>
          <form method="dialog" className="mt-5 flex flex-col gap-2">
            <button
              type="submit"
              value="settings"
              autoFocus
              className="lg-primary-pill h-11 w-full text-[14px] font-semibold"
            >
              <Settings className="h-4 w-4" />
              前往设置
            </button>
            <button
              type="submit"
              value="manual"
              className="lg-pill-btn h-10 w-full text-[13px] font-medium"
            >
              {pages.length > 0 ? '先手动框选' : '取消'}
            </button>
          </form>
        </div>
      </dialog>

      {/* 阶段一：极简空态首页 */}
      {!activePage ? (
        <CaptureEmptyState
          configLoaded={configLoaded}
          hasApiKey={hasApiKey}
          onOpenCamera={() => cameraInputRef.current?.click()}
          onOpenAlbum={() => albumInputRef.current?.click()}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        /* 阶段二：多图队列工作台（底部预留充足留白，彻底避开原生悬浮保存栏与原生底栏） */
        <div
          className="flex flex-1 flex-col pb-[calc(14rem+env(safe-area-inset-bottom))]"
          style={
            isNativeIOS
              ? { paddingTop: 'calc(env(safe-area-inset-top) + 56px)' }
              : undefined
          }
        >
          {/* 顶部紧凑操作栏：iOS 原生端已交由真·原生液态玻璃顶栏接管，仅 Web/Android 渲染网页顶栏 */}
          {!isNativeIOS && (
            <div
              className="px-3.5 pb-2"
              style={{ paddingTop: 'calc(env(safe-area-inset-top) + 10px)' }}
            >
              <div className="lg-bar flex items-center justify-between gap-2 rounded-full px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      cameraInputRef.current?.click();
                    }}
                    className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[12px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-50"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    拍照
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      albumInputRef.current?.click();
                    }}
                    className="lg-pill-btn h-8 px-2.5 text-[12px] font-medium"
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    加图
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleRequestResetCapturePages}
                    title="清空全部图片"
                    className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-[12px] font-medium text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span className="hidden xs:inline sm:inline">
                      {pages.length === 1 ? '重拍' : '清空'}
                    </span>
                  </button>
                </div>

                <div className="flex min-w-0 items-center gap-1.5 pr-0.5">
                  {activeTopStatusLabel ? (
                    <>
                      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)]">
                        {activePage.status === 'queued' ? (
                          <Clock className="h-3 w-3 shrink-0" />
                        ) : (
                          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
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
                          className="inline-flex h-7 shrink-0 items-center rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)] active:scale-95 disabled:opacity-40"
                        >
                          取消
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void retryCapturePage(activePage.id, true)}
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-3 text-[12px] font-medium text-[var(--lg-text)] active:scale-95 disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                      {activePage.status === 'error' ? '重试' : '重识别'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 多图队列横向缩略图托盘 */}
          {pages.length > 1 && (
            <div className="px-3.5 pb-2">
              <div className="lg-bar rounded-[22px] px-2.5 py-2">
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
                          className={`relative flex h-[4.85rem] w-16 flex-col overflow-hidden rounded-[16px] border-2 bg-[var(--lg-surface)] transition-all duration-200 ${
                            isActive
                              ? 'border-[var(--lg-accent)] shadow-md ring-2 ring-[var(--lg-accent-soft)]'
                              : 'border-[var(--lg-card-border)] opacity-85 hover:opacity-100'
                          }`}
                        >
                          <div className="relative flex w-full flex-1 items-center justify-center overflow-hidden bg-[var(--lg-surface-secondary)]">
                            {page.thumbnailUrl ? (
                              <img
                                src={page.thumbnailUrl}
                                alt={`第 ${idx + 1} 页缩略图`}
                                onError={(e) => {
                                  e.currentTarget.style.display = 'none';
                                }}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <ImageIcon className="h-5 w-5 text-[var(--lg-text-tertiary)]" />
                            )}

                            <span className="absolute left-1 top-1 rounded-md bg-black/70 px-1 py-0.5 text-[9px] font-semibold leading-none text-white">
                              P{idx + 1}
                            </span>

                            {isBusy && (
                              <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                                <Loader2 className="h-4 w-4 animate-spin text-white" />
                              </div>
                            )}
                          </div>

                          <div
                            className={`flex h-4 w-full items-center justify-center gap-0.5 px-1 text-[10px] font-semibold leading-none ${
                              page.status === 'error'
                                ? 'bg-[var(--lg-red)] text-white'
                                : isBusy
                                  ? 'bg-[var(--lg-accent)] text-white'
                                  : page.status === 'queued'
                                    ? 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                                    : page.saved
                                      ? 'bg-[var(--lg-green)] text-white'
                                      : page.questions.length > 0
                                        ? 'bg-[var(--lg-green-soft)] text-[var(--lg-green)]'
                                        : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-tertiary)]'
                            }`}
                          >
                            {page.status === 'queued' && <span>排队</span>}
                            {page.status === 'normalizing' && <span>处理</span>}
                            {(page.status === 'recognizing' || page.streamingLayout) && (
                              <span>
                                {page.streamingLayout && page.questions.length > 0
                                  ? `${page.questions.length}题…`
                                  : '识别中'}
                              </span>
                            )}
                            {page.status === 'error' && (
                              <>
                                <AlertCircle className="h-2.5 w-2.5" />
                                <span>重试</span>
                              </>
                            )}
                            {page.status === 'ready' && !page.streamingLayout && page.saved && (
                              <>
                                <Check className="h-2.5 w-2.5" />
                                <span>已存</span>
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
                            aria-label={`移除第 ${idx + 1} 页`}
                            onClick={(e) => {
                              e.stopPropagation();
                              removeCapturePage(page.id);
                            }}
                            className="absolute -right-1 -top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900/85 text-white shadow active:bg-[var(--lg-red)]"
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
                      albumInputRef.current?.click();
                    }}
                    className="flex h-[4.85rem] w-14 shrink-0 flex-col items-center justify-center gap-1 rounded-[16px] border-2 border-dashed border-[var(--lg-text-tertiary)]/40 bg-[var(--lg-surface)]/70 text-[10px] font-semibold text-[var(--lg-text-secondary)] active:border-[var(--lg-accent)] active:text-[var(--lg-accent)] disabled:opacity-40"
                  >
                    <ImagePlus className="h-4 w-4" />
                    <span>加图</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 当前页已入库提示条 */}
          {activePage.saved && (
            <div className="px-3.5 pb-2">
              <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] px-3.5 py-2 text-[12px] font-medium text-[var(--lg-green)]">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  本页已保存 {activePage.savedIds.length} 题
                </span>
                {pages.length > 1 && queueStats.unsavedReadyPageCount > 0 && (
                  <span className="text-[11px] opacity-90">
                    还有 {queueStats.unsavedReadyPageCount} 页待保存
                  </span>
                )}
              </div>
            </div>
          )}

          {/* 单页保存成功后的轻提示 */}
          {saveNotice && (
            <div className="px-3.5 pb-2">
              <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] px-3.5 py-2 text-[12px] font-medium text-[var(--lg-green)]">
                <span>{saveNotice}</span>
                <button
                  type="button"
                  onClick={clearCaptureSaveNotice}
                  aria-label="关闭提示"
                  className="rounded-full p-0.5"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 情况 A：尚未完成图片归一化 */}
          {!activePage.normalizedImage ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-5 py-12 text-center">
              {activePage.status === 'error' ? (
                <div className="w-full max-w-md space-y-3 rounded-[24px] border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] p-4 text-left">
                  <div className="flex items-start gap-2 text-[var(--lg-red)]">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <p className="min-w-0 flex-1 whitespace-pre-line break-words text-[12px] font-medium leading-relaxed">
                      {activePage.errorMessage || '图片处理失败'}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void retryCapturePage(activePage.id, false)}
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-red)] px-3.5 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      重试
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => removeCapturePage(activePage.id)}
                      className="lg-pill-btn h-8 px-3.5 text-[12px] font-medium text-[var(--lg-red)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      移除
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-3 px-6 py-8">
                  {activePage.status === 'queued' ? (
                    <Clock className="h-6 w-6 text-[var(--lg-text-tertiary)]" />
                  ) : (
                    <Loader2 className="h-6 w-6 animate-spin text-[var(--lg-accent)]" />
                  )}
                  <p className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                    {activePage.status === 'queued' ? '排队中…' : '正在处理图片…'}
                  </p>
                </div>
              )}
            </div>
          ) : (
            /* 情况 B：聚焦主画布与单层题目卡片 */
            <>
              {activePage.status === 'error' && activePage.errorMessage && (
                <div className="px-3.5 pb-2">
                  <div className="rounded-[20px] border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3.5 py-3">
                    <div className="flex items-start gap-2">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--lg-red)]" />
                      <div className="min-w-0 flex-1 space-y-2">
                        <p className="whitespace-pre-line break-words text-[12px] font-semibold leading-relaxed text-[var(--lg-red)]">
                          {activePage.errorMessage}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void retryCapturePage(activePage.id, true)}
                            className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-red)] px-3 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-50"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            重试识别
                          </button>
                          {!hasApiKey && (
                            <button
                              type="button"
                              onClick={onOpenSettings}
                              className="lg-pill-btn h-8 px-3 text-[12px] font-medium text-[var(--lg-red)]"
                            >
                              <Settings className="h-3.5 w-3.5" />
                              去设置
                            </button>
                          )}
                        </div>

                        {activePage.rawVlmOutput && (
                          <details className="rounded-xl border border-[var(--lg-red)]/25 bg-[var(--lg-surface)] text-[12px]">
                            <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 font-medium text-[var(--lg-red)]">
                              <span>查看模型原始返回</span>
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
                                      已复制
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-3 w-3" />
                                      复制
                                    </>
                                  )}
                                </button>
                              </div>
                              <pre className="no-scrollbar max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-[#0D111A] p-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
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
                  <div className="px-3.5 pb-2">
                    <div className="rounded-[20px] border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] px-3.5 py-2.5 text-[12px] text-[var(--lg-text)]">
                      <p className="font-semibold text-[var(--lg-orange)]">未检测到题目</p>
                      <p className="mt-0.5 text-[var(--lg-text-secondary)]">
                        可点击「+ 题框」手动框选题目。
                      </p>
                      {activePage.rawVlmOutput && (
                        <details className="mt-2 rounded-xl border border-[var(--lg-orange)]/25 bg-[var(--lg-surface)]">
                          <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-medium text-[var(--lg-orange)]">
                            查看模型原始返回
                          </summary>
                          <pre className="no-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-separator)] bg-[#0D111A] p-2 font-mono text-[11px] text-slate-100">
                            {activePage.rawVlmOutput}
                          </pre>
                        </details>
                      )}
                    </div>
                  </div>
                )}

              {/* 快捷勾选与来源文件夹条：置于原图选框上方，默认首屏即可直达且彻底避免与底部悬浮保存栏重合 */}
              <div className="px-3.5 pb-1">
                <div className="lg-bar space-y-2 rounded-[20px] px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[13px] font-semibold text-[var(--lg-text)]">
                      {activePageStreaming
                        ? `已发现 ${activePage.questions.length} 题，定位中…`
                        : `已选 ${activePageSelectedCount} / ${activePage.questions.length} 题`}
                    </h3>

                    <button
                      type="button"
                      disabled={saving}
                      onClick={openFolderPicker}
                      className="lg-pill-btn inline-flex h-7 max-w-[170px] items-center gap-1.5 px-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)] disabled:opacity-50"
                    >
                      <Folder
                        className="h-3 w-3 shrink-0"
                        style={
                          selectedFolder?.color ? { color: selectedFolder.color } : undefined
                        }
                      />
                      <span className="truncate">{targetFolderName}</span>
                      <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                    </button>
                  </div>

                  {activePage.questions.length > 0 && !activePageStreaming && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={saving || activePage.saved}
                        onClick={() => {
                          const res = selectOnlyMarkedQuestionsInPage(activePage.id);
                          if (res.markedCount === 0) {
                            showTempFilterHint('未检测到圈画标记，已保留当前勾选');
                          } else {
                            showTempFilterHint(`已勾选 ${res.markedCount} 道圈画题`);
                          }
                        }}
                        className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-all active:scale-95 disabled:opacity-45 ${
                          activePageMarkedCount > 0
                            ? 'bg-[var(--lg-orange-soft)] text-[var(--lg-orange)]'
                            : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)]'
                        }`}
                      >
                        <Star className="h-3 w-3 fill-current" />
                        <span>自动选圈画题 ({activePageMarkedCount})</span>
                      </button>

                      <button
                        type="button"
                        disabled={
                          saving ||
                          activePage.saved ||
                          activePageSelectedCount === activePage.questions.length
                        }
                        onClick={() => setAllQuestionsSelectedInPage(activePage.id, true)}
                        className="inline-flex h-7 items-center rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)] transition-all active:scale-95 disabled:opacity-40"
                      >
                        全选
                      </button>

                      <button
                        type="button"
                        disabled={saving || activePage.saved || activePageSelectedCount === 0}
                        onClick={() => setAllQuestionsSelectedInPage(activePage.id, false)}
                        className="inline-flex h-7 items-center rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)] transition-all active:scale-95 disabled:opacity-40"
                      >
                        清空
                      </button>
                    </div>
                  )}

                  {filterHint && (
                    <div className="rounded-xl bg-[var(--lg-surface-secondary)] px-3 py-1.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
                      {filterHint}
                    </div>
                  )}
                </div>
              </div>

              <BBoxEditor
                key={activePage.id}
                imageUrl={activePage.thumbnailUrl}
                imageWidth={activePage.normalizedImage.width}
                imageHeight={activePage.normalizedImage.height}
                questions={activePage.questions}
                selectedQuestionId={activePage.selectedQuestionId}
                streamingLayout={activePageStreaming}
                disabled={saving || activePage.saved || activePageStreaming}
                onSelectQuestion={(tempId) => selectQuestionInPage(activePage.id, tempId)}
                onToggleQuestionSelected={(tempId) =>
                  toggleQuestionSelectedInPage(activePage.id, tempId)
                }
                onUpdateQuestionBBox={(tempId, bbox) =>
                  updateQuestionBBoxInPage(activePage.id, tempId, bbox)
                }
                onDeleteQuestion={(tempId) => deleteQuestionFromPage(activePage.id, tempId)}
                onAddManualQuestion={(bbox) => addManualQuestionToPage(activePage.id, bbox)}
                onAddFigure={(qId, bbox) => addFigureToQuestion(activePage.id, qId, bbox)}
                onUpdateFigureBBox={(qId, figId, bbox) =>
                  updateFigureBBoxInPage(activePage.id, qId, figId, bbox)
                }
                onDeleteFigure={(qId, figId) =>
                  deleteFigureFromQuestion(activePage.id, qId, figId)
                }
              />

              <section aria-label="错题列表" className="space-y-3 px-3.5 pt-3.5">

                {activePage.questions.length === 0 ? (
                  <div className="lg-card border-dashed px-4 py-8 text-center">
                    <p className="text-[14px] font-medium text-[var(--lg-text)]">
                      {activePage.status === 'recognizing' ||
                      activePage.status === 'queued' ||
                      activePageStreaming
                        ? '正在定位题目…'
                        : '暂无题目'}
                    </p>
                    {activePage.status !== 'recognizing' &&
                      activePage.status !== 'queued' &&
                      !activePageStreaming && (
                        <p className="mt-1 text-[12px] text-[var(--lg-text-secondary)]">
                          可点击「+ 题框」手动框选
                        </p>
                      )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {activePage.questions.map((q, idx) => (
                      <QuestionReviewCard
                        key={q.tempId}
                        index={idx}
                        question={q}
                        sourceBlob={activePage.normalizedImage!.blob}
                        isSelected={q.tempId === activePage.selectedQuestionId}
                        disabled={saving || activePage.saved || activePageStreaming}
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
                      />
                    ))}
                  </div>
                )}
              </section>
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

      {/* 来源文件夹选择抽屉（轻点来源胶囊或底栏「存入：…」弹出） */}
      {folderPickerOpen && (
        <div
          className="no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]"
          role="dialog"
          aria-modal="true"
          aria-label="选择来源文件夹"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) {
              void haptics.impactLight();
              setFolderPickerOpen(false);
              setCreatingFolder(false);
            }
          }}
        >
          <div className="lg-sheet lg-animate-sheet flex max-h-[75dvh] w-full max-w-md flex-col overflow-hidden">
            <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
              <div className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--lg-text-tertiary)]/40" />
              <div className="flex items-center justify-between">
                <h3 className="lg-nav-title">存入文件夹</h3>
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setFolderPickerOpen(false);
                    setCreatingFolder(false);
                  }}
                  aria-label="关闭"
                  className="lg-pill-btn h-8 w-8 p-0"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="no-scrollbar flex-1 space-y-2 overflow-y-auto px-4 py-3.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  void haptics.selection();
                  setCaptureTargetFolderId(undefined);
                  setFolderPickerOpen(false);
                }}
                className="lg-card flex w-full items-center justify-between px-3.5 py-2.5 text-left active:scale-[0.99]"
              >
                <span className="inline-flex items-center gap-2.5 text-[13px] font-medium text-[var(--lg-text)]">
                  <Folder className="h-4 w-4 text-[var(--lg-text-tertiary)]" />
                  未分类
                </span>
                {!selectedFolder && <Check className="h-4 w-4 text-[var(--lg-accent)]" />}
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
                    className="lg-card flex w-full items-center justify-between px-3.5 py-2.5 text-left active:scale-[0.99]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5 text-[13px] font-medium text-[var(--lg-text)]">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0] }}
                      />
                      <span className="truncate">{folder.name}</span>
                    </span>
                    {active && <Check className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />}
                  </button>
                );
              })}

              <div className="border-t border-[var(--lg-separator)] pt-2.5">
                {!creatingFolder ? (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      void haptics.impactLight();
                      setFolderError(null);
                      setCreatingFolder(true);
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[var(--lg-separator)] py-2.5 text-[12px] font-semibold text-[var(--lg-accent)] active:bg-[var(--lg-surface-secondary)]"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    新建文件夹
                  </button>
                ) : (
                  <div className="space-y-2.5 rounded-2xl bg-[var(--lg-surface-secondary)] p-3">
                    <div className="flex items-center gap-1.5">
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
                        placeholder="文件夹名称"
                        maxLength={32}
                        className="lg-input h-8 min-w-0 flex-1 px-2.5 text-[12px] disabled:opacity-60"
                      />
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleQuickCreateFolder()}
                        className="lg-primary-pill h-8 shrink-0 px-3 text-[12px] font-semibold"
                      >
                        创建
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      {FOLDER_COLOR_PRESETS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          disabled={saving}
                          aria-label={`颜色 ${color}`}
                          onClick={() => {
                            void haptics.selection();
                            setNewFolderColor(color);
                          }}
                          className={`h-4 w-4 rounded-full transition-transform ${
                            newFolderColor === color
                              ? 'scale-125 ring-2 ring-[var(--lg-text)]/40 ring-offset-1'
                              : 'opacity-75'
                          }`}
                          style={{ backgroundColor: color }}
                        />
                      ))}
                    </div>
                    {folderError && (
                      <p className="text-[11px] font-medium text-[var(--lg-red)]">
                        {folderError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
