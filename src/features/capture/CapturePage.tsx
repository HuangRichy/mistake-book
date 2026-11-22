import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Image as ImageIcon,
  ImagePlus,
  KeyRound,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { db, getVlmConfig, saveBlob } from '../../db';
import type { BBox, FigureItem, MistakeQuestion, VlmConfig } from '../../types/schema';
import { haptics } from '../../utils/haptics';
import {
  cropAndCleanBBox,
  describeImageFile,
  normalizeImageFile,
} from '../../utils/imageProcessor';
import { BBoxEditor } from './BBoxEditor';
import { QuestionReviewCard } from './QuestionReviewCard';
import {
  DEFAULT_ANSWER_SPACE_MM,
  generateLocalId,
  getNextFigureId,
  type DraftQuestion,
  type PageTask,
} from './types';
import {
  recognizeMistakesFromImage,
  recognizeSingleQuestionCrop,
  type VlmRecognizedQuestion,
} from './vlmService';

export interface CapturePageProps {
  onSaved: (ids: string[]) => void;
  onOpenSettings: () => void;
}

/**
 * 受控并发上限：最多同时处理 2 张图片（防止触发 API 限流或撑爆移动端内存）
 */
const CONCURRENCY = 2;

/**
 * 将 Blob 转为 DataURL，供单题裁剪图重新识别时发送给 VLM
 */
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取裁剪图片数据'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取裁剪图片失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 判断事件源是否处于可输入控件中，避免拦截用户编辑文本时的 Ctrl+V
 */
function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

/**
 * 判断文件是否为常见图片或 HEIC/HEIF 照片（兼容 Windows 下 MIME 为空的 HEIC 文件）
 */
function isLikelyImageFile(file: File): boolean {
  if (file.type && file.type.toLowerCase().startsWith('image/')) {
    return true;
  }
  return /\.(heic|heif|jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name.trim());
}

/**
 * 判断文件是否为 HEIC/HEIF（这类文件在桌面 Chrome 下不能直接用原 File ObjectURL 渲染缩略图）
 */
function isHeicFilenameOrMime(file: File): boolean {
  if (file.type && /heic|heif/i.test(file.type)) return true;
  return /\.(heic|heif)$/i.test(file.name.trim());
}

/**
 * 从剪贴板数据中提取全部图片文件（支持单张截图与多张文件连续粘贴）
 */
function extractImageFilesFromClipboard(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];

  const result: File[] = [];
  const seen = new Set<string>();

  const pushUnique = (file: File | null) => {
    if (!file) return;
    const key = `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(file);
  };

  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && (item.type.toLowerCase().startsWith('image/') || isLikelyImageFile(file))) {
        pushUnique(file);
      }
    }
  }

  if (result.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const file = clipboardData.files[i];
      if (isLikelyImageFile(file)) {
        pushUnique(file);
      }
    }
  }

  return result;
}

/**
 * 将 VLM 返回的识别题目结构转为本地编辑草稿
 */
function toDraftQuestion(item: VlmRecognizedQuestion): DraftQuestion {
  return {
    tempId: generateLocalId('draft'),
    questionBBox: item.question_bbox,
    renderMode: item.markdown_content.trim() ? 'hybrid' : 'crop_only',
    cropCleanMode: 'remove_red_blue',
    subject: item.subject || '未分类',
    tags: item.tags,
    markdownContent: item.markdown_content,
    figures: item.figures.map((fig) => ({
      id: fig.id,
      bbox: fig.bbox,
      cleanMode: 'remove_red_blue',
    })),
    answerSpaceMm: DEFAULT_ANSWER_SPACE_MM,
    markEvidence: item.mark_evidence,
    isManual: false,
    recognizing: false,
    recognizeError: null,
  };
}

/**
 * 安全释放单个 ObjectURL
 */
function safeRevokeUrl(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
}

export function CapturePage({ onSaved, onOpenSettings }: CapturePageProps) {
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const apiKeyDialogRef = useRef<HTMLDialogElement | null>(null);
  const dialogPressedOutsideRef = useRef(false);
  const apiKeyPromptedOnceRef = useRef(false);
  const dialogTitleId = useId();

  // 多页队列及其同步引用（供异步并发调度与卸载释放使用，避免 React 闭包读取陈旧状态）
  const [pages, setPages] = useState<PageTask[]>([]);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const pagesRef = useRef<PageTask[]>([]);
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);

  const [vlmConfig, setVlmConfig] = useState<VlmConfig | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [showApiKeyDialog, setShowApiKeyDialog] = useState(false);
  const [apiKeyDialogReason, setApiKeyDialogReason] = useState<'entry' | 'recognize'>('entry');

  const [copiedRaw, setCopiedRaw] = useState(false);

  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveProgress, setSaveProgress] = useState<string>('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // 同步更新 pagesRef 与 React state
  const applyPagesUpdate = useCallback((updater: (prev: PageTask[]) => PageTask[]) => {
    const next = updater(pagesRef.current);
    pagesRef.current = next;
    setPages(next);
    return next;
  }, []);

  // 更新单页状态（若页面已移除则静默忽略）
  const updatePageById = useCallback(
    (pageId: string, updater: (page: PageTask) => PageTask) => {
      applyPagesUpdate((prev) =>
        prev.map((page) => (page.id === pageId ? updater(page) : page)),
      );
    },
    [applyPagesUpdate],
  );

  // 初始化读取 VLM 配置
  const refreshVlmConfig = useCallback(async (): Promise<VlmConfig> => {
    const cfg = await getVlmConfig();
    if (mountedRef.current) {
      setVlmConfig(cfg);
      setConfigLoaded(true);
    }
    return cfg;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshVlmConfig();

    return () => {
      mountedRef.current = false;
      abortControllersRef.current.forEach((controller) => controller.abort());
      abortControllersRef.current.clear();
      inFlightIdsRef.current.clear();
      pagesRef.current.forEach((page) => safeRevokeUrl(page.thumbnailUrl));
    };
  }, [refreshVlmConfig]);

  useEffect(() => {
    savingRef.current = saving;
  }, [saving]);

  // 控制原生 <dialog> 模态弹窗打开与关闭
  useEffect(() => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;

    if (showApiKeyDialog) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [showApiKeyDialog]);

  // 监听原生 dialog close 事件并重置 returnValue
  useEffect(() => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      const action = dialog.returnValue;
      dialog.returnValue = '';
      setShowApiKeyDialog(false);
      if (action === 'settings') {
        onOpenSettings();
      }
    };

    dialog.addEventListener('close', handleClose);
    return () => {
      dialog.removeEventListener('close', handleClose);
    };
  }, [onOpenSettings]);

  const isPointerOutsideDialog = (
    e: ReactPointerEvent<HTMLDialogElement>,
    dialog: HTMLDialogElement,
  ): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

  const handleDialogPointerDown = (e: ReactPointerEvent<HTMLDialogElement>) => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;
    dialogPressedOutsideRef.current = isPointerOutsideDialog(e, dialog);
  };

  const handleDialogPointerUp = (e: ReactPointerEvent<HTMLDialogElement>) => {
    const dialog = apiKeyDialogRef.current;
    if (!dialog) return;
    if (
      !('closedBy' in HTMLDialogElement.prototype) &&
      dialogPressedOutsideRef.current &&
      isPointerOutsideDialog(e, dialog)
    ) {
      dialog.close('dismiss');
    }
    dialogPressedOutsideRef.current = false;
  };

  const hasApiKey = Boolean(vlmConfig?.apiKey?.trim());

  const pumpQueueRef = useRef<() => void>(() => undefined);

  // 执行单页任务：预处理归一化 -> VLM 识别（单页失败绝不中断队列中其他页）
  const executePageTask = useCallback(
    async (pageId: string) => {
      const controller = new AbortController();
      abortControllersRef.current.set(pageId, controller);

      const pageStillExists = () =>
        mountedRef.current &&
        !controller.signal.aborted &&
        pagesRef.current.some((p) => p.id === pageId);

      try {
        const snapshot = pagesRef.current.find((p) => p.id === pageId);
        if (!snapshot) return;

        let normalized = snapshot.normalizedImage;

        // 阶段 A：尚未归一化时先做预处理（修正 EXIF、缩放与按需 HEIC 解码）
        if (!normalized) {
          updatePageById(pageId, (page) => ({
            ...page,
            status: 'normalizing',
            errorStage: null,
            errorMessage: null,
          }));

          try {
            normalized = await normalizeImageFile(snapshot.file);
          } catch (err) {
            if (!pageStillExists()) return;
            const fileDesc = describeImageFile(snapshot.file);
            let msg: string;
            if (err instanceof Error && err.message.trim()) {
              const rawMsg = err.message.trim();
              msg = rawMsg.includes('文件「')
                ? rawMsg
                : `图片解码失败（${fileDesc}）：${rawMsg}`;
            } else {
              msg = `图片解码失败（${fileDesc}）：${err ? String(err) : '未知异常，请重试或更换图片'}`;
            }

            updatePageById(pageId, (page) => ({
              ...page,
              status: 'error',
              errorStage: 'normalize',
              errorMessage: msg,
            }));
            return;
          }

          if (!pageStillExists()) return;

          const nextThumbUrl = URL.createObjectURL(normalized.blob);
          const currentBeforeSwap = pagesRef.current.find((p) => p.id === pageId);
          const oldThumbUrl = currentBeforeSwap?.thumbnailUrl;

          updatePageById(pageId, (page) => ({
            ...page,
            normalizedImage: normalized,
            thumbnailUrl: nextThumbUrl,
          }));
          if (oldThumbUrl && oldThumbUrl !== nextThumbUrl) {
            safeRevokeUrl(oldThumbUrl);
          }
        }

        if (!pageStillExists() || !normalized) return;

        // 阶段 B：检查 API Key 并发起整页 VLM 错题识别
        const latestCfg = await refreshVlmConfig();
        if (!pageStillExists()) return;

        if (!latestCfg.apiKey?.trim()) {
          updatePageById(pageId, (page) => ({
            ...page,
            status: 'ready',
            errorStage: null,
            errorMessage: null,
          }));
          if (!apiKeyPromptedOnceRef.current) {
            apiKeyPromptedOnceRef.current = true;
            setApiKeyDialogReason('entry');
            setShowApiKeyDialog(true);
          }
          return;
        }

        updatePageById(pageId, (page) => ({
          ...page,
          status: 'recognizing',
          errorStage: null,
          errorMessage: null,
          rawVlmOutput: '',
          recognizedEmptyHint: false,
        }));

        const result = await recognizeMistakesFromImage(
          normalized.dataUrl,
          latestCfg,
          controller.signal,
        );

        if (!pageStillExists()) return;

        if (!result.ok) {
          updatePageById(pageId, (page) => ({
            ...page,
            status: 'error',
            errorStage: 'recognize',
            errorMessage: result.error,
            rawVlmOutput: result.rawText,
          }));
          return;
        }

        const drafts = result.questions.map(toDraftQuestion);
        updatePageById(pageId, (page) => ({
          ...page,
          status: 'ready',
          questions: drafts,
          selectedQuestionId: drafts[0]?.tempId ?? null,
          errorStage: null,
          errorMessage: null,
          recognizedEmptyHint: drafts.length === 0,
          rawVlmOutput: drafts.length === 0 ? result.rawText : '',
          saved: false,
          savedIds: [],
        }));
      } catch (err) {
        if (!pageStillExists()) return;
        const message =
          err instanceof Error ? err.message : '识别请求失败，请检查网络或模型配置';
        updatePageById(pageId, (page) => ({
          ...page,
          status: 'error',
          errorStage: page.normalizedImage ? 'recognize' : 'normalize',
          errorMessage: message,
        }));
      } finally {
        if (abortControllersRef.current.get(pageId) === controller) {
          abortControllersRef.current.delete(pageId);
        }
        inFlightIdsRef.current.delete(pageId);
        if (mountedRef.current) {
          pumpQueueRef.current();
        }
      }
    },
    [refreshVlmConfig, updatePageById],
  );

  // 受控并发调度器：始终保持最多 CONCURRENCY (2) 个页面同时在跑
  const pumpQueue = useCallback(() => {
    while (inFlightIdsRef.current.size < CONCURRENCY) {
      const nextPage = pagesRef.current.find(
        (page) => page.status === 'queued' && !inFlightIdsRef.current.has(page.id),
      );
      if (!nextPage) break;
      inFlightIdsRef.current.add(nextPage.id);
      void executePageTask(nextPage.id);
    }
  }, [executePageTask]);

  pumpQueueRef.current = pumpQueue;

  // 批量将新上传/拍照/粘贴的图片加入队列并立即调度
  const enqueueFiles = useCallback(
    (incomingFiles: File[]) => {
      if (incomingFiles.length === 0 || savingRef.current) return;

      const createdTasks: PageTask[] = incomingFiles.map((file) => ({
        id: generateLocalId('page'),
        file,
        fileName: file.name || '剪贴板图片',
        thumbnailUrl: isHeicFilenameOrMime(file) ? '' : URL.createObjectURL(file),
        status: 'queued',
        normalizedImage: null,
        questions: [],
        selectedQuestionId: null,
        errorStage: null,
        errorMessage: null,
        rawVlmOutput: '',
        recognizedEmptyHint: false,
        saved: false,
        savedIds: [],
      }));

      setSaveError(null);
      setSaveNotice(null);

      const prevCount = pagesRef.current.length;
      applyPagesUpdate((prev) => [...prev, ...createdTasks]);

      if (prevCount === 0 || createdTasks.length > 0) {
        setActivePageId(createdTasks[0].id);
      }

      pumpQueue();
    },
    [applyPagesUpdate, pumpQueue],
  );

  const handleFilesSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    const files = fileList ? Array.from(fileList) : [];
    e.target.value = '';
    if (files.length === 0) return;
    enqueueFiles(files);
  };

  // 桌面端支持 Ctrl+V 连续粘贴单张或多张图片进入队列
  useEffect(() => {
    const handleWindowPaste = (e: ClipboardEvent) => {
      if (isEditableEventTarget(e.target)) return;
      if (savingRef.current) return;

      const pastedFiles = extractImageFilesFromClipboard(e.clipboardData);
      if (pastedFiles.length === 0) return;

      e.preventDefault();
      enqueueFiles(pastedFiles);
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [enqueueFiles]);

  // 单页重试
  const handleRetryPage = useCallback(
    async (pageId: string, requireApiKeyPrompt = false) => {
      const target = pagesRef.current.find((p) => p.id === pageId);
      if (!target) return;

      if (target.normalizedImage && requireApiKeyPrompt) {
        const cfg = await refreshVlmConfig();
        if (!cfg.apiKey?.trim()) {
          setApiKeyDialogReason('recognize');
          setShowApiKeyDialog(true);
          return;
        }
      }

      void haptics.impactLight();
      const prevController = abortControllersRef.current.get(pageId);
      if (prevController) {
        prevController.abort();
        abortControllersRef.current.delete(pageId);
      }
      inFlightIdsRef.current.delete(pageId);

      updatePageById(pageId, (page) => ({
        ...page,
        status: 'queued',
        errorStage: null,
        errorMessage: null,
        rawVlmOutput: '',
        recognizedEmptyHint: false,
      }));
      pumpQueue();
    },
    [pumpQueue, refreshVlmConfig, updatePageById],
  );

  // 取消单页正在进行的 AI 识别
  const handleCancelPageRecognition = useCallback(
    (pageId: string) => {
      void haptics.impactLight();
      const controller = abortControllersRef.current.get(pageId);
      if (controller) {
        controller.abort();
        abortControllersRef.current.delete(pageId);
      }
      inFlightIdsRef.current.delete(pageId);

      updatePageById(pageId, (page) => ({
        ...page,
        status: page.normalizedImage ? 'ready' : 'error',
        errorStage: page.normalizedImage ? null : 'normalize',
        errorMessage: page.normalizedImage ? null : '已取消预处理，可点击重试',
      }));
      pumpQueue();
    },
    [pumpQueue, updatePageById],
  );

  // 移除单页并及时释放对应 ObjectURL
  const handleRemovePage = useCallback(
    (pageId: string) => {
      void haptics.impactLight();
      const controller = abortControllersRef.current.get(pageId);
      if (controller) {
        controller.abort();
        abortControllersRef.current.delete(pageId);
      }
      inFlightIdsRef.current.delete(pageId);

      const prevPages = pagesRef.current;
      const idx = prevPages.findIndex((p) => p.id === pageId);
      if (idx === -1) return;

      safeRevokeUrl(prevPages[idx].thumbnailUrl);

      const nextPages = prevPages.filter((p) => p.id !== pageId);
      pagesRef.current = nextPages;
      setPages(nextPages);

      setActivePageId((curr) => {
        if (curr !== pageId) return curr;
        if (nextPages.length === 0) return null;
        return nextPages[Math.min(idx, nextPages.length - 1)].id;
      });

      if (nextPages.length === 0) {
        apiKeyPromptedOnceRef.current = false;
        setSaveError(null);
        setSaveNotice(null);
      }

      pumpQueue();
    },
    [pumpQueue],
  );

  // 清空全部队列并回到拍题入口
  const handleResetAll = useCallback(() => {
    void haptics.impactLight();
    abortControllersRef.current.forEach((controller) => controller.abort());
    abortControllersRef.current.clear();
    inFlightIdsRef.current.clear();
    pagesRef.current.forEach((page) => safeRevokeUrl(page.thumbnailUrl));

    pagesRef.current = [];
    setPages([]);
    setActivePageId(null);
    apiKeyPromptedOnceRef.current = false;
    setSaveError(null);
    setSaveNotice(null);
  }, []);

  // 当前激活页面
  const activePage = useMemo(() => {
    if (pages.length === 0) return null;
    return pages.find((p) => p.id === activePageId) ?? pages[0];
  }, [pages, activePageId]);

  // 汇总队列进度与待保存题数统计
  const queueStats = useMemo(() => {
    let processingCount = 0;
    let errorCount = 0;
    let unsavedReadyPageCount = 0;
    let unsavedQuestionCount = 0;
    let savedPageCount = 0;

    for (const page of pages) {
      if (
        page.status === 'queued' ||
        page.status === 'normalizing' ||
        page.status === 'recognizing'
      ) {
        processingCount += 1;
      } else if (page.status === 'error') {
        errorCount += 1;
      }
      if (page.saved) {
        savedPageCount += 1;
      } else if (
        page.status === 'ready' &&
        page.normalizedImage &&
        page.questions.length > 0
      ) {
        unsavedReadyPageCount += 1;
        unsavedQuestionCount += page.questions.length;
      }
    }

    return {
      processingCount,
      errorCount,
      unsavedReadyPageCount,
      unsavedQuestionCount,
      savedPageCount,
    };
  }, [pages]);

  // ===== 当前页题目与选框编辑回调 =====

  const updateActivePageQuestions = useCallback(
    (updater: (questions: DraftQuestion[], page: PageTask) => {
      questions: DraftQuestion[];
      selectedQuestionId?: string | null;
      recognizedEmptyHint?: boolean;
    }) => {
      if (!activePage) return;
      const targetId = activePage.id;
      updatePageById(targetId, (page) => {
        const patch = updater(page.questions, page);
        return {
          ...page,
          questions: patch.questions,
          selectedQuestionId:
            patch.selectedQuestionId !== undefined
              ? patch.selectedQuestionId
              : page.selectedQuestionId,
          recognizedEmptyHint:
            patch.recognizedEmptyHint !== undefined
              ? patch.recognizedEmptyHint
              : page.recognizedEmptyHint,
        };
      });
    },
    [activePage, updatePageById],
  );

  // 手动补画新题框：默认设为 crop_only
  const handleAddManualQuestion = (bbox: BBox) => {
    const nextDraft: DraftQuestion = {
      tempId: generateLocalId('manual'),
      questionBBox: bbox,
      renderMode: 'crop_only',
      cropCleanMode: 'remove_red_blue',
      subject: '未分类',
      tags: [],
      markdownContent: '',
      figures: [],
      answerSpaceMm: DEFAULT_ANSWER_SPACE_MM,
      isManual: true,
      recognizing: false,
      recognizeError: null,
    };
    updateActivePageQuestions((prev) => ({
      questions: [...prev, nextDraft],
      selectedQuestionId: nextDraft.tempId,
      recognizedEmptyHint: false,
    }));
  };

  // 拖动题框改变坐标时，自动清空之前手动擦除的原题自定义 Blob
  const handleUpdateQuestionBBox = (tempId: string, bbox: BBox) => {
    updateActivePageQuestions((prev) => ({
      questions: prev.map((q) =>
        q.tempId === tempId ? { ...q, questionBBox: bbox, customCropBlob: undefined } : q,
      ),
    }));
  };

  const handleDeleteQuestion = (tempId: string) => {
    updateActivePageQuestions((prev, page) => {
      const next = prev.filter((q) => q.tempId !== tempId);
      const nextSelected =
        page.selectedQuestionId === tempId ? next[0]?.tempId ?? null : page.selectedQuestionId;
      return {
        questions: next,
        selectedQuestionId: nextSelected,
      };
    });
  };

  const handleAddFigure = (questionTempId: string, bbox: BBox) => {
    updateActivePageQuestions((prev) => ({
      questions: prev.map((q) => {
        if (q.tempId !== questionTempId) return q;
        const nextFigId = getNextFigureId(q.figures);
        const token = `{{${nextFigId}}}`;
        const nextMd =
          q.renderMode === 'hybrid' &&
          q.markdownContent.trim() &&
          !q.markdownContent.includes(token)
            ? `${q.markdownContent.trim()}\n\n${token}`
            : q.markdownContent;
        return {
          ...q,
          markdownContent: nextMd,
          figures: [
            ...q.figures,
            {
              id: nextFigId,
              bbox,
              cleanMode: 'remove_red_blue',
            },
          ],
        };
      }),
    }));
  };

  // 拖动插图框改变坐标时，自动清空该插图之前手动擦除的自定义 Blob
  const handleUpdateFigureBBox = (
    questionTempId: string,
    figureId: string,
    bbox: BBox,
  ) => {
    updateActivePageQuestions((prev) => ({
      questions: prev.map((q) => {
        if (q.tempId !== questionTempId) return q;
        return {
          ...q,
          figures: q.figures.map((fig) =>
            fig.id === figureId ? { ...fig, bbox, customBlob: undefined } : fig,
          ),
        };
      }),
    }));
  };

  const handleDeleteFigure = (questionTempId: string, figureId: string) => {
    updateActivePageQuestions((prev) => ({
      questions: prev.map((q) => {
        if (q.tempId !== questionTempId) return q;
        return {
          ...q,
          figures: q.figures.filter((fig) => fig.id !== figureId),
        };
      }),
    }));
  };

  const handleSetRenderMode = (tempId: string, renderMode: 'hybrid' | 'crop_only') => {
    updateActivePageQuestions((prev) => ({
      questions: prev.map((q) => (q.tempId === tempId ? { ...q, renderMode } : q)),
    }));
  };

  const handleSelectQuestion = (tempId: string) => {
    if (!activePage) return;
    updatePageById(activePage.id, (page) => ({
      ...page,
      selectedQuestionId: tempId,
    }));
  };

  // 对手动补画或微调后的单道题执行单独 AI 重新识别
  const handleReRecognizeQuestion = async (pageId: string, tempId: string) => {
    const pageSnapshot = pagesRef.current.find((p) => p.id === pageId);
    if (!pageSnapshot?.normalizedImage) return;
    const target = pageSnapshot.questions.find((q) => q.tempId === tempId);
    if (!target) return;

    const cfg = await refreshVlmConfig();
    if (!cfg.apiKey?.trim()) {
      setApiKeyDialogReason('recognize');
      setShowApiKeyDialog(true);
      return;
    }

    updatePageById(pageId, (page) => ({
      ...page,
      questions: page.questions.map((q) =>
        q.tempId === tempId
          ? { ...q, recognizing: true, recognizeError: null, recognizeRawOutput: undefined }
          : q,
      ),
    }));

    try {
      const croppedBlob = await cropAndCleanBBox(
        pageSnapshot.normalizedImage.blob,
        target.questionBBox,
        'original',
      );
      const croppedDataUrl = await blobToDataUrl(croppedBlob);
      const result = await recognizeSingleQuestionCrop(
        croppedDataUrl,
        target.questionBBox,
        cfg,
      );

      if (!mountedRef.current) return;

      if (!result.ok) {
        void haptics.notifyWarning();
        updatePageById(pageId, (page) => ({
          ...page,
          questions: page.questions.map((q) =>
            q.tempId === tempId
              ? {
                  ...q,
                  recognizing: false,
                  recognizeError: result.error,
                  recognizeRawOutput: result.rawText,
                }
              : q,
          ),
        }));
        return;
      }

      const recognized = result.questions[0];
      void haptics.notifySuccess();
      updatePageById(pageId, (page) => ({
        ...page,
        questions: page.questions.map((q) => {
          if (q.tempId !== tempId) return q;
          return {
            ...q,
            renderMode: recognized.markdown_content.trim() ? 'hybrid' : q.renderMode,
            subject: recognized.subject || q.subject || '未分类',
            tags: recognized.tags.length > 0 ? recognized.tags : q.tags,
            markdownContent: recognized.markdown_content,
            figures: recognized.figures.map((fig) => ({
              id: fig.id,
              bbox: fig.bbox,
              cleanMode: 'remove_red_blue',
            })),
            recognizing: false,
            recognizeError: null,
            recognizeRawOutput: undefined,
          };
        }),
      }));
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      const msg = err instanceof Error ? err.message : '单题识别失败，请稍后重试';
      updatePageById(pageId, (page) => ({
        ...page,
        questions: page.questions.map((q) =>
          q.tempId === tempId ? { ...q, recognizing: false, recognizeError: msg } : q,
        ),
      }));
    }
  };

  // 复制原始模型返回文本便于排查
  const handleCopyRawOutput = async (rawText: string) => {
    if (!rawText) return;
    try {
      await navigator.clipboard.writeText(rawText);
      void haptics.selection();
      setCopiedRaw(true);
      window.setTimeout(() => setCopiedRaw(false), 1800);
    } catch {
      // 忽略剪贴板权限受限
    }
  };

  // 将单个页面内的所有题目裁剪、净化（优先使用手动擦笔迹结果）并写入 Dexie
  const persistSinglePage = async (
    page: PageTask,
    pageLabelPrefix: string,
  ): Promise<string[]> => {
    if (!page.normalizedImage || page.questions.length === 0) {
      return [];
    }

    const now = Date.now();
    const sourceBlobKey = generateLocalId('src');

    setSaveProgress(`${pageLabelPrefix}正在保存归一化原图...`);
    await saveBlob(sourceBlobKey, page.normalizedImage.blob);

    const questionsToSave: MistakeQuestion[] = [];
    const savedIds: string[] = [];

    for (let i = 0; i < page.questions.length; i++) {
      const draft = page.questions[i];
      const questionId = generateLocalId('q');
      setSaveProgress(
        `${pageLabelPrefix}正在处理第 ${i + 1} / ${page.questions.length} 题...`,
      );

      const croppedQuestionBlob =
        draft.customCropBlob ??
        (await cropAndCleanBBox(
          page.normalizedImage.blob,
          draft.questionBBox,
          draft.cropCleanMode,
        ));
      const croppedQuestionBlobKey = `crop_${questionId}`;
      await saveBlob(croppedQuestionBlobKey, croppedQuestionBlob);

      const savedFigures: FigureItem[] = [];
      for (const fig of draft.figures) {
        const figBlob =
          fig.customBlob ??
          (await cropAndCleanBBox(page.normalizedImage.blob, fig.bbox, fig.cleanMode));
        const figBlobKey = `fig_${questionId}_${fig.id}`;
        await saveBlob(figBlobKey, figBlob);
        savedFigures.push({
          id: fig.id,
          bbox: fig.bbox,
          cleanMode: fig.cleanMode,
          blobKey: figBlobKey,
        });
      }

      questionsToSave.push({
        id: questionId,
        sourceBlobKey,
        renderMode: draft.renderMode,
        questionBBox: draft.questionBBox,
        croppedQuestionBlobKey,
        markdownContent: draft.markdownContent.trim(),
        figures: savedFigures,
        subject: draft.subject.trim() || '未分类',
        tags: draft.tags,
        answerSpaceMm: draft.answerSpaceMm || DEFAULT_ANSWER_SPACE_MM,
        createdAt: now + i,
        updatedAt: now + i,
      });
      savedIds.push(questionId);
    }

    setSaveProgress(`${pageLabelPrefix}正在写入错题本数据库...`);
    await db.questions.bulkPut(questionsToSave);
    return savedIds;
  };

  // 保存指定页面集合（支持「保存当前页」与「一键保存全部已识别页面」）
  const handleSavePages = async (mode: 'current' | 'all') => {
    if (saving) return;

    const candidates =
      mode === 'current'
        ? activePage &&
          activePage.status === 'ready' &&
          activePage.normalizedImage &&
          activePage.questions.length > 0 &&
          !activePage.saved
          ? [activePage]
          : []
        : pagesRef.current.filter(
            (p) =>
              p.status === 'ready' &&
              p.normalizedImage &&
              p.questions.length > 0 &&
              !p.saved,
          );

    if (candidates.length === 0) return;

    void haptics.impactMedium();
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);

    const newlySavedIds: string[] = [];

    try {
      for (let idx = 0; idx < candidates.length; idx++) {
        const page = candidates[idx];
        const prefix =
          candidates.length > 1 ? `[第 ${idx + 1}/${candidates.length} 页] ` : '';
        const ids = await persistSinglePage(page, prefix);
        newlySavedIds.push(...ids);

        updatePageById(page.id, (curr) => ({
          ...curr,
          saved: true,
          savedIds: ids,
        }));
      }

      setSaving(false);
      setSaveProgress('');
      void haptics.notifySuccess();

      const allSessionSavedIds = pagesRef.current.flatMap((p) => p.savedIds);
      const remainingUnsavedOrBusy = pagesRef.current.some(
        (p) =>
          p.status === 'queued' ||
          p.status === 'normalizing' ||
          p.status === 'recognizing' ||
          (p.status === 'ready' && p.questions.length > 0 && !p.saved),
      );

      if (mode === 'all' || !remainingUnsavedOrBusy) {
        onSaved(allSessionSavedIds.length > 0 ? allSessionSavedIds : newlySavedIds);
      } else {
        setSaveNotice(
          `当前页已保存 ${newlySavedIds.length} 道错题，可切换顶部缩略图继续核对或一键保存全部`,
        );
      }
    } catch (err) {
      setSaving(false);
      setSaveProgress('');
      void haptics.notifyWarning();
      setSaveError(
        err instanceof Error ? `保存失败：${err.message}` : '保存到错题本失败，请重试',
      );
    }
  };

  const activePageIndex = activePage
    ? pages.findIndex((p) => p.id === activePage.id)
    : -1;
  const activePageCanSave = Boolean(
    activePage &&
      activePage.status === 'ready' &&
      activePage.normalizedImage &&
      activePage.questions.length > 0 &&
      !activePage.saved,
  );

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
            {apiKeyDialogReason === 'entry'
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

      {/* 阶段一：尚未选图时的移动端单手友好拍题入口 */}
      {!activePage ? (
        <div className="flex flex-1 flex-col justify-between gap-6 px-4 pb-6 pt-2">
          <div className="space-y-4">
            {/* 未配置 API Key 顶部显眼提醒条 */}
            {configLoaded && !hasApiKey && (
              <div className="flex items-start gap-3 rounded-[24px] border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] p-4">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--lg-orange)]" />
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-semibold text-[var(--lg-text)]">
                    未配置 AI 视觉模型 API Key
                  </p>
                  <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
                    配置 OpenAI 或 Gemini API Key 后，拍照即可自动圈出标记错题并识别公式与插图。
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.impactLight();
                      onOpenSettings();
                    }}
                    className="mt-2.5 inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--lg-orange)] px-3.5 text-[12px] font-semibold text-white shadow-sm active:scale-95"
                  >
                    <Settings className="h-3.5 w-3.5" />
                    去设置页配置
                  </button>
                </div>
              </div>
            )}

            {/* 拍题指引卡片（高对比度纯净内容层） */}
            <div className="lg-card p-5">
              <div className="flex items-center gap-3.5">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[18px] bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
                  <Camera className="h-6 w-6" />
                </div>
                <div>
                  <h2 className="text-[16px] font-semibold tracking-tight text-[var(--lg-text)]">
                    一拍整页，多图并行提错题
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[var(--lg-text-secondary)]">
                    自动剥离手写步骤，支持插图净化与手指白笔擦除
                  </p>
                </div>
              </div>

              <ol className="mt-4 space-y-2.5 rounded-[20px] bg-[var(--lg-surface-secondary)] p-3.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                    1
                  </span>
                  <span>
                    在试卷或作业上用红笔/铅笔标记错题（画圈、打叉 ×、星号 ★、半勾或高亮），AI 自动回溯整道印刷原题。
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                    2
                  </span>
                  <span>
                    可一次从相册多选多张试卷，或拍完后继续追加，队列后台自动并行识别。
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--lg-accent)] text-[10px] font-bold text-white">
                    3
                  </span>
                  <span>
                    插图残留黑笔字可点「擦笔迹」用手指涂白抹除，核对无误后一键批量入库。
                  </span>
                </li>
              </ol>

              {configLoaded && hasApiKey && vlmConfig && (
                <div className="mt-3.5 flex items-center justify-between rounded-[16px] border border-[var(--lg-green)]/25 bg-[var(--lg-green-soft)] px-3.5 py-2 text-[12px] text-[var(--lg-green)]">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    已就绪：{vlmConfig.provider === 'gemini' ? 'Gemini' : 'OpenAI'} ·{' '}
                    {vlmConfig.model || '默认模型'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void haptics.impactLight();
                      onOpenSettings();
                    }}
                    className="font-semibold underline underline-offset-2 active:opacity-75"
                  >
                    切换
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 底部单手大拇指易触达液态胶囊操作区 */}
          <div className="space-y-3 pt-1">
            <button
              type="button"
              onClick={() => {
                void haptics.impactMedium();
                cameraInputRef.current?.click();
              }}
              className="lg-primary-pill h-14 w-full text-[16px] font-semibold"
            >
              <Camera className="h-5 w-5" />
              拍照录题
            </button>

            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                albumInputRef.current?.click();
              }}
              className="lg-pill-btn h-12 w-full text-[14px] font-semibold"
            >
              <ImageIcon className="h-4 w-4 text-[var(--lg-accent)]" />
              从相册选图（支持多选）
            </button>

            <p className="hidden text-center text-[11px] text-[var(--lg-text-tertiary)] sm:block">
              桌面端支持直接按{' '}
              <kbd className="rounded-md border border-[var(--lg-card-border)] bg-[var(--lg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--lg-text-secondary)]">
                Ctrl
              </kbd>{' '}
              +{' '}
              <kbd className="rounded-md border border-[var(--lg-card-border)] bg-[var(--lg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--lg-text-secondary)]">
                V
              </kbd>{' '}
              连续粘贴截图或图片进入批量队列（兼容 JPG / PNG / WebP / HEIC）
            </p>
          </div>
        </div>
      ) : (
        /* 阶段二：多图队列缩略图托盘 + 当前页选框校准 + 核对预览 + 悬浮入库胶囊 */
        <div className="flex flex-1 flex-col pb-28">
          {/* 顶部液态玻璃快捷操作栏 */}
          <div className="px-3.5 pb-2 pt-1">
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
                  onClick={handleResetAll}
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
                  onClick={() => void handleRetryPage(activePage.id, true)}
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

          {/* 多图队列横向缩略图液态玻璃托盘（超过 1 张图时展示） */}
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
                            setActivePageId(page.id);
                            setSaveNotice(null);
                          }}
                          className={`relative flex h-[4.85rem] w-16 flex-col overflow-hidden rounded-[16px] border-2 bg-[var(--lg-surface)] transition-all duration-200 ${
                            isActive
                              ? 'border-[var(--lg-accent)] shadow-md ring-2 ring-[var(--lg-accent-soft)]'
                              : 'border-[var(--lg-card-border)] opacity-85 hover:opacity-100'
                          }`}
                        >
                          {/* 缩略图主体 */}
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

                          {/* 底部状态角标条 */}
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
                              <span>{page.questions.length} 题</span>
                            )}
                          </div>
                        </button>

                        {!saving && (
                          <button
                            type="button"
                            aria-label={`移除第 ${idx + 1} 页`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemovePage(page.id);
                            }}
                            className="absolute -right-1 -top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900/85 text-white shadow active:bg-[var(--lg-red)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    );
                  })}

                  {/* 末尾快捷追加卡片 */}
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
                  onClick={() => setSaveNotice(null)}
                  aria-label="关闭提示"
                  className="rounded-full p-0.5"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* 情况 A：当前页尚未完成归一化 */}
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
                      onClick={() => void handleRetryPage(activePage.id, false)}
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-red)] px-3.5 text-[12px] font-semibold text-white active:opacity-85"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      重试解码
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemovePage(activePage.id)}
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
                        ? `为保护内存与接口限流，最多同时处理 ${CONCURRENCY} 张照片`
                        : 'HEIC 照片首次在桌面端转码可能需要数秒，请稍候'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* 情况 B：当前页已归一化，显示 BBoxEditor 与题目核对列表 */
            <>
              {/* 当前页整页 AI 识别进行中 / 排队等待识别状态条 */}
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
                            : '正在识别图中标记的印刷体错题与公式...'}
                        </p>
                        <p className="text-[11px] text-[var(--lg-text-secondary)]">
                          高清整页识别通常需要 5–15 秒，可先切换顶部缩略图查看其他页
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCancelPageRecognition(activePage.id)}
                      className="lg-pill-btn h-8 shrink-0 px-3 text-[12px] font-semibold"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              {/* 识别错误 / JSON 解析失败提示 */}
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
                            onClick={() => void handleRetryPage(activePage.id, true)}
                            className="inline-flex h-8 items-center gap-1 rounded-full bg-[var(--lg-red)] px-3 text-[12px] font-semibold text-white active:opacity-85"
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

              {/* 未检测到人工标记错题的友好引导 */}
              {activePage.recognizedEmptyHint &&
                activePage.status === 'ready' &&
                !activePage.errorMessage && (
                  <div className="px-3.5 pb-2">
                    <div className="rounded-[20px] border border-[var(--lg-orange)]/30 bg-[var(--lg-orange-soft)] px-3.5 py-3 text-[12px] text-[var(--lg-text)]">
                      <p className="font-semibold text-[var(--lg-orange)]">
                        本页未自动检测到被人工标记的错题
                      </p>
                      <p className="mt-0.5 leading-relaxed text-[var(--lg-text-secondary)]">
                        如果图中错题标记较浅，可直接点击下方「+ 题框」手动框选题目，再点「AI 识别此题」或直接按原图裁剪保存。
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

              {/* 移动端触控选框编辑器 */}
              <BBoxEditor
                key={activePage.id}
                imageUrl={activePage.normalizedImage.dataUrl}
                imageWidth={activePage.normalizedImage.width}
                imageHeight={activePage.normalizedImage.height}
                questions={activePage.questions}
                selectedQuestionId={activePage.selectedQuestionId}
                onSelectQuestion={handleSelectQuestion}
                onUpdateQuestionBBox={handleUpdateQuestionBBox}
                onDeleteQuestion={handleDeleteQuestion}
                onAddManualQuestion={handleAddManualQuestion}
                onAddFigure={handleAddFigure}
                onUpdateFigureBBox={handleUpdateFigureBBox}
                onDeleteFigure={handleDeleteFigure}
                onSetRenderMode={handleSetRenderMode}
                onReRecognizeQuestion={(tempId) =>
                  void handleReRecognizeQuestion(activePage.id, tempId)
                }
              />

              {/* 核对预览列表 */}
              <section aria-label="错题核对预览" className="space-y-3 px-3.5 pt-4">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-[14px] font-semibold text-[var(--lg-text)]">
                    核对预览（本页 {activePage.questions.length} 题）
                  </h3>
                  {activePage.questions.length > 0 && (
                    <span className="text-[11px] text-[var(--lg-text-secondary)]">
                      支持擦笔迹与单题切换图文/裁剪
                    </span>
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
                        onSelect={() => handleSelectQuestion(q.tempId)}
                        onChange={(updater) =>
                          updatePageById(activePage.id, (page) => ({
                            ...page,
                            questions: page.questions.map((item) =>
                              item.tempId === q.tempId ? updater(item) : item,
                            ),
                          }))
                        }
                        onDelete={() => handleDeleteQuestion(q.tempId)}
                        onDeleteFigure={(figId) => handleDeleteFigure(q.tempId, figId)}
                        onReRecognize={() =>
                          void handleReRecognizeQuestion(activePage.id, q.tempId)
                        }
                      />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {/* 底部悬浮液态玻璃保存胶囊（位于悬浮 Tab 胶囊上方） */}
          <div
            className="no-print lg-animate-spring-up fixed left-1/2 z-30 w-[calc(100%-24px)] max-w-[424px] -translate-x-1/2"
            style={{ bottom: 'calc(84px + env(safe-area-inset-bottom))' }}
          >
            {pages.length === 1 ? (
              <div className="lg-capsule flex items-center justify-between gap-3 p-1.5 pl-4">
                <div className="min-w-0">
                  <p className="truncate text-[12px] font-semibold text-[var(--lg-text)]">
                    {saving
                      ? saveProgress || '正在保存...'
                      : activePage.saved
                        ? `本页已保存 ${activePage.savedIds.length} 道错题`
                        : `已准备 ${activePage.questions.length} 道错题`}
                  </p>
                  <p className="truncate text-[10px] text-[var(--lg-text-secondary)]">
                    自动保存已擦除/净化的插图与原题图
                  </p>
                </div>

                <button
                  type="button"
                  disabled={!activePageCanSave || saving}
                  onClick={() => void handleSavePages('current')}
                  className="lg-primary-pill h-10 shrink-0 px-4 text-[13px] font-semibold"
                >
                  {saving ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      保存中...
                    </>
                  ) : activePage.saved ? (
                    <>
                      <Check className="h-4 w-4" />
                      已保存
                    </>
                  ) : (
                    <>
                      <Save className="h-4 w-4" />
                      存入错题本
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="lg-bar rounded-[26px] p-2">
                {saving && saveProgress && (
                  <p className="mb-1.5 truncate px-2 text-[11px] font-semibold text-[var(--lg-accent)]">
                    {saveProgress}
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!activePageCanSave || saving}
                    onClick={() => void handleSavePages('current')}
                    className="lg-pill-btn h-10 flex-1 px-2.5 text-[12px] font-semibold"
                  >
                    {activePage.saved ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--lg-green)]" />
                        本页已存
                      </>
                    ) : (
                      <>
                        <Save className="h-3.5 w-3.5" />
                        存本页 ({activePage.questions.length})
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={queueStats.unsavedQuestionCount === 0 || saving}
                    onClick={() => void handleSavePages('all')}
                    className="lg-primary-pill h-10 flex-[1.35] px-3 text-[12px] font-semibold"
                  >
                    {saving ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        批量入库中...
                      </>
                    ) : (
                      <>
                        <Layers className="h-3.5 w-3.5" />
                        保存全部 ({queueStats.unsavedQuestionCount} 题)
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default CapturePage;
