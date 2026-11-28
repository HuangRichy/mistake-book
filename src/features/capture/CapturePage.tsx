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
import { isNativeIOSPlatform, NativeIOSKit } from 'native-ios-kit';
import { createFolder, db, FOLDER_COLOR_PRESETS } from '../../db';
import type { FolderItem } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import {
  useHideNativeTabBar,
  useIsNativeTabBarSuppressed,
} from '../../utils/nativeTabBar';
import { BBoxEditor } from './BBoxEditor';
import { CaptureEmptyState } from './CaptureEmptyState';
import { CaptureInlineSaveButton, CaptureSaveBar } from './CaptureSaveBar';
import {
  CAPTURE_CONCURRENCY,
  addFigureToQuestion,
  addManualQuestionToPage,
  cancelCapturePageRecognition,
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
  setQuestionRenderModeInPage,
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

  useHideNativeTabBar(apiKeyDialog.open);
  useBackHandler(apiKeyDialog.open, () => {
    const dialog = apiKeyDialogRef.current;
    if (dialog?.open) {
      dialog.close('back');
    } else {
      closeApiKeyDialog();
    }
    return true;
  });

  const [copiedRaw, setCopiedRaw] = useState(false);
  const [filterHint, setFilterHint] = useState<string | null>(null);
  const filterHintTimerRef = useRef<number | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderColor, setNewFolderColor] = useState<string>(FOLDER_COLOR_PRESETS[0]);
  const [folderError, setFolderError] = useState<string | null>(null);
  const folderBarRef = useRef<HTMLDivElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const apiKeyDialogRef = useRef<HTMLDialogElement | null>(null);
  const dialogBackdropDownRef = useRef(false);
  const dialogTitleId = useId();
  const isNativeIOS = isNativeIOSPlatform();
  const isOverlayOpen = useIsNativeTabBarSuppressed();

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
      setFolderError('请输入来源文件夹名称');
      return;
    }
    setFolderError(null);
    try {
      const created = await createFolder(trimmed, newFolderColor);
      setCaptureTargetFolderId(created.id);
      setNewFolderName('');
      setCreatingFolder(false);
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
        page.status === 'recognizing'
      ) {
        processingCount += 1;
      }
      if (page.status === 'ready' && page.normalizedImage && !page.saved) {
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

  const activePageIndex = activePage
    ? pages.findIndex((p) => p.id === activePage.id)
    : -1;
  const activePageCanSave = Boolean(
    activePage &&
      activePage.status === 'ready' &&
      activePage.normalizedImage &&
      activePageSelectedCount > 0 &&
      !activePage.saved,
  );

  // iOS 原生端：仅当拍题工作台存在页面且无任何全屏弹窗/抽屉打开时，交由真·原生液态玻璃悬浮保存栏接管
  const shouldUseNativeFloatingBar = Boolean(
    isNativeIOS && activePage && !isOverlayOpen && !apiKeyDialog.open,
  );

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  // 监听原生悬浮保存栏点击事件 -> 触发保存全部已勾选错题
  useEffect(() => {
    if (!isNativeIOS) return;

    let disposed = false;
    let removeListener: (() => Promise<void>) | null = null;

    void NativeIOSKit.addListener('floatingActionBarPressed', () => {
      void saveCapturePages('all', (ids) => onSavedRef.current(ids));
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeListener = () => handle.remove();
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      if (removeListener) {
        void removeListener().catch(() => undefined);
      }
      void NativeIOSKit.hideFloatingActionBar().catch(() => undefined);
    };
  }, [isNativeIOS]);

  // 实时同步原生液态玻璃悬浮保存栏的标题、副标题、按钮与显隐态
  useEffect(() => {
    if (!isNativeIOS) return;

    if (!shouldUseNativeFloatingBar || !activePage) {
      void NativeIOSKit.hideFloatingActionBar().catch(() => undefined);
      return;
    }

    const totalForTitle =
      pages.length > 1 ? queueStats.unsavedTotalQuestionCount : activePage.questions.length;
    const selectedForTitle =
      pages.length > 1 ? queueStats.unsavedQuestionCount : activePageSelectedCount;

    const title = saving
      ? saveProgress || '正在存入错题本...'
      : activePage.saved && queueStats.unsavedQuestionCount === 0
        ? `已保存 ${activePage.savedIds.length} 道错题`
        : `已选 ${selectedForTitle} / 共 ${totalForTitle} 题`;

    const subtitle = saving ? `目标：${targetFolderName}` : `存入：${targetFolderName}`;

    const buttonTitle = saving
      ? '保存中...'
      : activePage.saved && queueStats.unsavedQuestionCount === 0
        ? '已保存'
        : '存入错题本';

    const disabled = saving || queueStats.unsavedQuestionCount === 0;

    void NativeIOSKit.showFloatingActionBar({
      title,
      subtitle,
      buttonTitle,
      disabled,
      loading: saving,
    }).catch(() => undefined);
  }, [
    isNativeIOS,
    shouldUseNativeFloatingBar,
    activePage,
    pages.length,
    activePageSelectedCount,
    queueStats.unsavedQuestionCount,
    queueStats.unsavedTotalQuestionCount,
    saving,
    saveProgress,
    targetFolderName,
  ]);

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

  return (
    <div className="flex min-h-full flex-col">
      {/* 隐藏文件选择控件：拍照录题支持连续追加，相册选图支持 multiple 多选 */}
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

      {/* 未配置 API Key 时的液态玻璃原生模态弹窗 */}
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
            尚未配置视觉大模型 API Key
          </h2>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
            {apiKeyDialog.reason === 'entry'
              ? '原图已完成归一化处理，但未检测到 API Key，暂时无法自动识别错题。你可以前往设置页配置 OpenAI 或 Gemini API Key，也可以直接手动补画题框并仅裁剪入库。'
              : 'AI 识别需要有效的 OpenAI 或 Gemini API Key，请先前往设置页面完成配置。'}
          </p>
          <form method="dialog" className="mt-5 flex flex-col gap-2">
            <button
              type="submit"
              value="settings"
              autoFocus
              className="lg-primary-pill h-11 w-full text-[14px] font-semibold"
            >
              <Settings className="h-4 w-4" />
              前往设置配置 API Key
            </button>
            <button
              type="submit"
              value="manual"
              className="lg-pill-btn h-10 w-full text-[13px] font-medium"
            >
              {pages.length > 0 ? '稍后配置，先手动框选裁剪' : '我知道了'}
            </button>
          </form>
        </div>
      </dialog>

      {/* 阶段一：空态首页引导 */}
      {!activePage ? (
        <CaptureEmptyState
          configLoaded={configLoaded}
          hasApiKey={hasApiKey}
          vlmConfig={vlmConfig}
          onOpenCamera={() => cameraInputRef.current?.click()}
          onOpenAlbum={() => albumInputRef.current?.click()}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        /* 阶段二：多图队列工作台（顶部补足 iOS 安全区避让灵动岛/状态栏；底部留足安全区避让原生保存栏与底栏） */
        <div className="flex flex-1 flex-col pb-[calc(11.5rem+env(safe-area-inset-bottom))]">
          {/* 顶部液态玻璃快捷操作栏（完整位于系统状态栏/灵动岛下方） */}
          <div
            className="px-3.5 pb-2"
            style={{ paddingTop: 'calc(env(safe-area-inset-top) + 10px)' }}
          >
            <div className="lg-bar flex flex-wrap items-center justify-between gap-2 rounded-full px-2.5 py-2">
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
                  + 拍照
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
                  + 加图
                </button>

                <button
                  type="button"
                  disabled={saving}
                  onClick={resetAllCapturePages}
                  title="清空全部图片重来"
                  className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)] active:bg-[var(--lg-surface-tertiary)] disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {pages.length === 1 ? '重拍' : '清空'}
                </button>
              </div>

              <div className="flex items-center gap-2 pr-0.5">
                <span className="hidden text-[11px] text-[var(--lg-text-secondary)] sm:inline">
                  {pages.length > 1
                    ? `${activePageIndex + 1}/${pages.length} 页${
                        queueStats.processingCount > 0
                          ? ` · ${queueStats.processingCount} 处理中`
                          : ''
                      }`
                    : activePage.normalizedImage
                      ? `${activePage.normalizedImage.width}×${activePage.normalizedImage.height}`
                      : activePage.fileName}
                </span>

                <button
                  type="button"
                  disabled={
                    saving ||
                    activePage.status === 'queued' ||
                    activePage.status === 'normalizing' ||
                    activePage.status === 'recognizing'
                  }
                  onClick={() => void retryCapturePage(activePage.id, true)}
                  className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-3 text-[12px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-50"
                >
                  {activePage.status === 'normalizing' ||
                  activePage.status === 'recognizing' ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      处理中
                    </>
                  ) : activePage.status === 'queued' ? (
                    <>
                      <Clock className="h-3.5 w-3.5" />
                      排队中
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-3.5 w-3.5" />
                      {activePage.status === 'error' ? '重试' : '重识别'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* 多图队列横向缩略图托盘 */}
          {pages.length > 1 && (
            <div className="px-3.5 pb-2">
              <div className="lg-bar rounded-[22px] px-2.5 py-2">
                <div className="no-scrollbar flex items-center gap-2 overflow-x-auto py-0.5">
                  {pages.map((page, idx) => {
                    const isActive = page.id === activePage.id;
                    const isBusy =
                      page.status === 'normalizing' || page.status === 'recognizing';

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
                            {page.status === 'normalizing' && <span>预处理</span>}
                            {page.status === 'recognizing' && <span>识别中</span>}
                            {page.status === 'error' && (
                              <>
                                <AlertCircle className="h-2.5 w-2.5" />
                                <span>重试</span>
                              </>
                            )}
                            {page.status === 'ready' && page.saved && (
                              <>
                                <Check className="h-2.5 w-2.5" />
                                <span>已存</span>
                              </>
                            )}
                            {page.status === 'ready' && !page.saved && (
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
                  本页已入库 {activePage.savedIds.length} 道错题（避免重复保存）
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
                      {activePage.errorMessage || '图片预处理失败'}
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
                      重试解码
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => removeCapturePage(activePage.id)}
                      className="lg-pill-btn h-8 px-3.5 text-[12px] font-medium text-[var(--lg-red)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      移除此页
                    </button>
                  </div>
                </div>
              ) : (
                <div className="lg-card flex flex-col items-center gap-3 px-6 py-8">
                  {activePage.status === 'queued' ? (
                    <Clock className="h-7 w-7 text-[var(--lg-text-tertiary)]" />
                  ) : (
                    <Loader2 className="h-7 w-7 animate-spin text-[var(--lg-accent)]" />
                  )}
                  <div className="space-y-1">
                    <p className="text-[14px] font-semibold text-[var(--lg-text)]">
                      {activePage.status === 'queued'
                        ? '正在排队等待处理...'
                        : '正在解码并归一化图片...'}
                    </p>
                    <p className="max-w-xs truncate text-[12px] text-[var(--lg-text-secondary)]">
                      {activePage.fileName}
                    </p>
                    <p className="text-[11px] text-[var(--lg-text-tertiary)]">
                      {activePage.status === 'queued'
                        ? `为保护内存与接口限流，最多同时处理 ${CAPTURE_CONCURRENCY} 张照片`
                        : 'HEIC 照片首次在桌面端转码可能需要数秒，请稍候'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* 情况 B：已完成归一化，显示选框编辑器与题目核对列表 */
            <>
              {(activePage.status === 'recognizing' || activePage.status === 'queued') && (
                <div className="px-3.5 pb-2">
                  <div className="flex items-center justify-between gap-3 rounded-[20px] border border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] px-3.5 py-3">
                    <div className="flex items-center gap-2.5">
                      {activePage.status === 'queued' ? (
                        <Clock className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />
                      ) : (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--lg-accent)]" />
                      )}
                      <div>
                        <p className="text-[12px] font-semibold text-[var(--lg-text)]">
                          {activePage.status === 'queued'
                            ? '本页已加入识别队列，等待空位开始 AI 识别...'
                            : activePage.pipelineMode === 'two_stage'
                              ? '正在极速定位整页题框与圈画标记...'
                              : '正在识别图中标记的印刷体错题与公式...'}
                        </p>
                        <p className="text-[11px] text-[var(--lg-text-secondary)]">
                          {activePage.pipelineMode === 'two_stage'
                            ? '阶段一通常仅需 2–4 秒，定位完成后将自动并发识字已选错题'
                            : '高清整页识别通常需要 5–15 秒，可先切换顶部缩略图查看其他页'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => cancelCapturePageRecognition(activePage.id)}
                      className="lg-pill-btn h-8 shrink-0 px-3 text-[12px] font-semibold"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              {activePage.status === 'ready' &&
                activePage.questions.length > 0 &&
                typeof activePage.layoutDurationMs === 'number' && (() => {
                  const ocrRunningCount = activePage.questions.filter((q) => q.recognizing).length;
                  const layoutSec = (activePage.layoutDurationMs / 1000).toFixed(1);
                  const ocrSec =
                    typeof activePage.ocrDurationMs === 'number'
                      ? (activePage.ocrDurationMs / 1000).toFixed(1)
                      : null;
                  return (
                    <div className="px-3.5 pb-1.5">
                      <div className="flex items-center justify-between gap-2 rounded-full border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)]/85 px-3.5 py-1.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
                        <span className="inline-flex items-center gap-1.5">
                          {ocrRunningCount > 0 ? (
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--lg-accent)]" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--lg-green)]" />
                          )}
                          <span>
                            {ocrRunningCount > 0
                              ? `已定位 ${activePage.questions.length} 题 (${layoutSec}s) · 并发识别 ${ocrRunningCount} 题中…`
                              : activePage.pipelineMode === 'two_stage'
                                ? ocrSec
                                  ? `完成（定位 ${layoutSec}s + 识字 ${ocrSec}s）`
                                  : `已定位 ${activePage.questions.length} 题（${layoutSec}s）`
                                : `整页识别完成（${layoutSec}s）`}
                          </span>
                        </span>
                        <span className="shrink-0 rounded-full bg-[var(--lg-surface-tertiary)] px-2 py-0.5 text-[10px] font-semibold text-[var(--lg-text-tertiary)]">
                          {activePage.pipelineMode === 'two_stage' ? '两段极速' : '单次整页'}
                        </span>
                      </div>
                    </div>
                  );
                })()}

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
                            重试 AI 识别
                          </button>
                          {!hasApiKey && (
                            <button
                              type="button"
                              onClick={onOpenSettings}
                              className="lg-pill-btn h-8 px-3 text-[12px] font-medium text-[var(--lg-red)]"
                            >
                              <Settings className="h-3.5 w-3.5" />
                              检查 API 设置
                            </button>
                          )}
                        </div>

                        {activePage.rawVlmOutput && (
                          <details className="rounded-2xl border border-[var(--lg-red)]/25 bg-[var(--lg-surface)] text-[12px]">
                            <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 font-medium text-[var(--lg-red)]">
                              <span>展开查看模型原始返回文本</span>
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
                                      复制原文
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
                    <div className="rounded-[20px] border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] px-3.5 py-3 text-[12px] text-[var(--lg-text)]">
                      <p className="font-semibold text-[var(--lg-orange)]">
                        本页未自动检测到完整的印刷体题目
                      </p>
                      <p className="mt-0.5 leading-relaxed text-[var(--lg-text-secondary)]">
                        如果画面倾斜或光线较暗，可直接点击下方「+ 题框」手动框选题目，再点「AI 识别此题」或直接按原图裁剪保存。
                      </p>
                      {activePage.rawVlmOutput && (
                        <details className="mt-2 rounded-xl border border-[var(--lg-orange)]/25 bg-[var(--lg-surface)]">
                          <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-medium text-[var(--lg-orange)]">
                            查看模型原始返回文本
                          </summary>
                          <pre className="no-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all border-t border-[var(--lg-separator)] bg-[#0D111A] p-2 font-mono text-[11px] text-slate-100">
                            {activePage.rawVlmOutput}
                          </pre>
                        </details>
                      )}
                    </div>
                  </div>
                )}

              <BBoxEditor
                key={activePage.id}
                imageUrl={activePage.thumbnailUrl}
                imageWidth={activePage.normalizedImage.width}
                imageHeight={activePage.normalizedImage.height}
                questions={activePage.questions}
                selectedQuestionId={activePage.selectedQuestionId}
                disabled={saving}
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
                onSetRenderMode={(tempId, mode) =>
                  setQuestionRenderModeInPage(activePage.id, tempId, mode)
                }
                onReRecognizeQuestion={(tempId) =>
                  void reRecognizeQuestionInPage(activePage.id, tempId)
                }
              />

              <section aria-label="错题核对预览" className="space-y-3 px-3.5 pt-4">
                <div className="space-y-2 px-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[14px] font-semibold text-[var(--lg-text)]">
                      核对预览（已选 {activePageSelectedCount} / 共 {activePage.questions.length} 题）
                    </h3>
                    {activePage.questions.length > 0 && (
                      <span className="text-[11px] text-[var(--lg-text-secondary)]">
                        点击题框或卡片勾选存入
                      </span>
                    )}
                  </div>

                  {/* 一键快捷筛选按钮组：自动选圈画题 / 全选 / 清空 */}
                  {activePage.questions.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          const res = selectOnlyMarkedQuestionsInPage(activePage.id);
                          if (res.markedCount === 0) {
                            showTempFilterHint(
                              '本页未检测到圈画或错题标记，已保留当前勾选，可手动点选题目',
                            );
                          } else {
                            showTempFilterHint(
                              `已自动勾选本页 ${res.markedCount} 道圈画/标记错题`,
                            );
                          }
                        }}
                        className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold transition-all active:scale-95 disabled:opacity-45 ${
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
                          saving || activePageSelectedCount === activePage.questions.length
                        }
                        onClick={() => setAllQuestionsSelectedInPage(activePage.id, true)}
                        className="inline-flex h-7 items-center rounded-full bg-[var(--lg-accent-soft)] px-2.5 text-[11px] font-semibold text-[var(--lg-accent)] transition-all active:scale-95 disabled:opacity-40"
                      >
                        全选
                      </button>

                      <button
                        type="button"
                        disabled={saving || activePageSelectedCount === 0}
                        onClick={() => setAllQuestionsSelectedInPage(activePage.id, false)}
                        className="inline-flex h-7 items-center rounded-full bg-[var(--lg-surface-secondary)] px-2.5 text-[11px] font-medium text-[var(--lg-text-secondary)] transition-all active:scale-95 disabled:opacity-40"
                      >
                        清空
                      </button>
                    </div>
                  )}

                  {filterHint && (
                    <div className="rounded-xl border border-[var(--lg-accent-border)] bg-[var(--lg-accent-soft)] px-3 py-1.5 text-[11px] font-medium text-[var(--lg-accent)]">
                      {filterHint}
                    </div>
                  )}
                </div>

                {/* 紧凑「存入来源文件夹」胶囊条（记忆上次选择 + 一键新建） */}
                <div
                  ref={folderBarRef}
                  className="lg-card space-y-2 rounded-[20px] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--lg-text)]">
                      <Folder
                        className="h-3.5 w-3.5 shrink-0 text-[var(--lg-accent)]"
                        style={
                          selectedFolder?.color ? { color: selectedFolder.color } : undefined
                        }
                      />
                      存入来源文件夹
                    </span>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        void haptics.impactLight();
                        setFolderError(null);
                        setCreatingFolder((v) => !v);
                      }}
                      className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)] active:scale-95 disabled:opacity-50"
                    >
                      <FolderPlus className="h-3 w-3" />
                      {creatingFolder ? '收起' : '+ 新建来源'}
                    </button>
                  </div>

                  <div className="no-scrollbar -mx-3 -my-2 flex items-center gap-2 overflow-x-auto px-3 py-2.5">
                    <button
                      type="button"
                      disabled={saving}
                      data-active={!selectedFolder}
                      onClick={() => {
                        void haptics.selection();
                        setCaptureTargetFolderId(undefined);
                      }}
                      className={`lg-chip shrink-0 appearance-none px-3 py-1.5 text-[12px] font-semibold outline-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lg-accent)]/40 ${
                        !selectedFolder
                          ? '!border-transparent !shadow-[0_2px_8px_rgba(0,122,255,0.22)]'
                          : '!shadow-none'
                      }`}
                    >
                      未分类
                    </button>
                    {activeFolders.map((folder) => {
                      const active = selectedFolder?.id === folder.id;
                      return (
                        <button
                          key={folder.id}
                          type="button"
                          disabled={saving}
                          data-active={active}
                          onClick={() => {
                            void haptics.selection();
                            setCaptureTargetFolderId(folder.id);
                          }}
                          className={`lg-chip shrink-0 appearance-none px-3 py-1.5 text-[12px] font-semibold outline-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lg-accent)]/40 ${
                            active
                              ? '!border-transparent !shadow-[0_2px_8px_rgba(0,122,255,0.22)]'
                              : '!shadow-none'
                          }`}
                        >
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor: active
                                ? '#ffffff'
                                : folder.color || FOLDER_COLOR_PRESETS[0],
                            }}
                          />
                          <span className="max-w-[140px] truncate">{folder.name}</span>
                        </button>
                      );
                    })}
                  </div>

                  {creatingFolder && (
                    <div className="space-y-2 rounded-2xl border border-[var(--lg-card-border)] bg-[var(--lg-surface-secondary)] p-2.5">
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
                          placeholder="如：高三一模、解三角形讲义"
                          maxLength={32}
                          className="lg-input h-8 min-w-0 flex-1 px-2.5 text-[12px] disabled:opacity-60"
                        />
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleQuickCreateFolder()}
                          className="lg-primary-pill h-8 shrink-0 whitespace-nowrap px-3 text-[12px] font-semibold"
                        >
                          创建
                        </button>
                      </div>
                      <div className="flex items-center gap-2 px-0.5">
                        <span className="text-[11px] text-[var(--lg-text-secondary)]">
                          颜色：
                        </span>
                        <div className="flex items-center gap-1.5">
                          {FOLDER_COLOR_PRESETS.map((color) => (
                            <button
                              key={color}
                              type="button"
                              disabled={saving}
                              aria-label={`选择颜色 ${color}`}
                              onClick={() => {
                                void haptics.selection();
                                setNewFolderColor(color);
                              }}
                              className={`h-4 w-4 rounded-full transition-transform disabled:opacity-40 ${
                                newFolderColor === color
                                  ? 'scale-125 ring-2 ring-[var(--lg-text)]/40 ring-offset-1'
                                  : 'opacity-75'
                              }`}
                              style={{ backgroundColor: color }}
                            />
                          ))}
                        </div>
                      </div>
                      {folderError && (
                        <p className="text-[11px] font-medium text-[var(--lg-red)]">
                          {folderError}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {saveError && (
                  <div className="flex items-start gap-2 rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] p-3 text-[12px] text-[var(--lg-red)]">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span className="min-w-0 flex-1 whitespace-pre-line break-words">
                      {saveError}
                    </span>
                  </div>
                )}

                {activePage.questions.length === 0 ? (
                  <div className="lg-card border-dashed px-4 py-8 text-center">
                    <p className="text-[14px] font-semibold text-[var(--lg-text)]">
                      本页暂无待入库错题
                    </p>
                    <p className="mt-1 text-[12px] text-[var(--lg-text-secondary)]">
                      {activePage.status === 'recognizing' || activePage.status === 'queued'
                        ? '正在等待 AI 返回识别结果...'
                        : '点击上方「+ 题框」手动框选，或点右上角「重识别」'}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3.5">
                    {activePage.questions.map((q, idx) => (
                      <QuestionReviewCard
                        key={q.tempId}
                        index={idx}
                        question={q}
                        sourceBlob={activePage.normalizedImage!.blob}
                        isSelected={q.tempId === activePage.selectedQuestionId}
                        disabled={saving}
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

                    {/* 文档流内全宽保存按钮（滚至底部直接触达） */}
                    <CaptureInlineSaveButton
                      pageCount={pages.length}
                      activePage={activePage}
                      activePageSelectedCount={activePageSelectedCount}
                      activePageCanSave={activePageCanSave}
                      unsavedQuestionCount={queueStats.unsavedQuestionCount}
                      saving={saving}
                      targetFolderName={targetFolderName}
                      onSaveCurrent={() => void saveCapturePages('current', onSaved)}
                      onSaveAll={() => void saveCapturePages('all', onSaved)}
                    />
                  </div>
                )}
              </section>
            </>
          )}

          {/* 底部悬浮保存胶囊：iOS 原生端由真·原生 Liquid Glass 悬浮栏接管，Web / Android 保留通透 HTML 胶囊 */}
          {!shouldUseNativeFloatingBar && (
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
              onOpenFolderPicker={() => {
                void haptics.impactLight();
                folderBarRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }}
              onSaveCurrent={() => void saveCapturePages('current', onSaved)}
              onSaveAll={() => void saveCapturePages('all', onSaved)}
            />
          )}
        </div>
      )}
    </div>
  );
}
