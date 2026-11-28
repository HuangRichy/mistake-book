import { useSyncExternalStore } from 'react';
import { db, getVlmConfig, saveBlob } from '../../db';
import type { BBox, FigureItem, MistakeQuestion, VlmConfig } from '../../types/schema';
import { haptics } from '../../utils/haptics';
import {
  blobToDataUrl,
  cropAndCleanBBox,
  describeImageFile,
  evictDecodedSource,
  normalizeImageFile,
} from '../../utils/imageProcessor';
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

/**
 * 受控并发上限：最多同时处理 2 张图片（防止触发 API 限流或撑爆移动端内存）
 */
export const CAPTURE_CONCURRENCY = 2;

const LAST_CAPTURE_FOLDER_KEY = 'mistake_book_capture_target_folder_id';

function loadStoredCaptureFolderId(): string | undefined {
  try {
    const raw = window.localStorage.getItem(LAST_CAPTURE_FOLDER_KEY)?.trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

export interface CaptureStoreSnapshot {
  pages: PageTask[];
  activePageId: string | null;
  targetFolderId: string | undefined;
  vlmConfig: VlmConfig | null;
  configLoaded: boolean;
  apiKeyDialog: {
    open: boolean;
    reason: 'entry' | 'recognize';
  };
  saving: boolean;
  saveProgress: string;
  saveError: string | null;
  saveNotice: string | null;
}

let state: CaptureStoreSnapshot = {
  pages: [],
  activePageId: null,
  targetFolderId: loadStoredCaptureFolderId(),
  vlmConfig: null,
  configLoaded: false,
  apiKeyDialog: { open: false, reason: 'entry' },
  saving: false,
  saveProgress: '',
  saveError: null,
  saveNotice: null,
};

function applyTargetFolderId(folderId: string | undefined): void {
  const normalized = folderId?.trim() || undefined;
  try {
    if (normalized) {
      window.localStorage.setItem(LAST_CAPTURE_FOLDER_KEY, normalized);
    } else {
      window.localStorage.removeItem(LAST_CAPTURE_FOLDER_KEY);
    }
  } catch {
    // 忽略存储受限
  }
  if (state.targetFolderId === normalized) {
    return;
  }
  setState({ targetFolderId: normalized });
}

export function setCaptureTargetFolderId(folderId: string | undefined): void {
  if (state.saving) return;
  applyTargetFolderId(folderId);
}

const listeners = new Set<() => void>();
const inFlightPageIds = new Set<string>();
const pageAbortControllers = new Map<string, AbortController>();
// 单题重识别并发锁（key = `${pageId}:${tempId}`），防重复点击并发覆盖，删页/删题时自动 abort
const singleRecControllers = new Map<string, AbortController>();
let apiKeyPromptedOnce = false;

function emitChange(): void {
  listeners.forEach((listener) => listener());
}

function setState(patch: Partial<CaptureStoreSnapshot>): void {
  state = { ...state, ...patch };
  emitChange();
}

function updatePages(updater: (prev: PageTask[]) => PageTask[]): PageTask[] {
  const next = updater(state.pages);
  state = { ...state, pages: next };
  emitChange();
  return next;
}

function updatePageById(pageId: string, updater: (page: PageTask) => PageTask): void {
  updatePages((prev) => prev.map((page) => (page.id === pageId ? updater(page) : page)));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): CaptureStoreSnapshot {
  return state;
}

function getHasCapturePagesSnapshot(): boolean {
  return state.pages.length > 0;
}

function getServerHasCapturePagesSnapshot(): boolean {
  return false;
}

/**
 * 订阅拍题队列模块级状态（切换底部 Tab 返回后不丢队列与识别进度）
 */
export function useCaptureStore(): CaptureStoreSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 轻量选择器：判断拍题页当前是否处于多图/选框工作台态（供 App 顶栏隐藏冲突浮标）
 */
export function useHasCapturePages(): boolean {
  return useSyncExternalStore(
    subscribe,
    getHasCapturePagesSnapshot,
    getServerHasCapturePagesSnapshot,
  );
}

function safeRevokeUrl(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
}

function isHeicFilenameOrMime(file: File): boolean {
  if (file.type && /heic|heif/i.test(file.type)) return true;
  return /\.(heic|heif)$/i.test(file.name.trim());
}

function toDraftQuestion(item: VlmRecognizedQuestion): DraftQuestion {
  const reason = item.mark_reason ?? item.mark_evidence;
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
    isMarked: Boolean(item.is_marked),
    markReason: reason,
    selected: true, // 识图完成后默认全部勾选展示
    markEvidence: reason,
    isManual: false,
    recognizing: false,
    recognizeError: null,
  };
}

function abortSingleRecForPage(pageId: string): void {
  const prefix = `${pageId}:`;
  for (const [key, controller] of singleRecControllers.entries()) {
    if (key.startsWith(prefix)) {
      controller.abort();
      singleRecControllers.delete(key);
    }
  }
}

export async function refreshCaptureVlmConfig(): Promise<VlmConfig> {
  const cfg = await getVlmConfig();
  setState({ vlmConfig: cfg, configLoaded: true });
  return cfg;
}

export function closeApiKeyDialog(): void {
  if (state.apiKeyDialog.open) {
    setState({ apiKeyDialog: { ...state.apiKeyDialog, open: false } });
  }
}

export function setActiveCapturePage(pageId: string | null): void {
  if (state.activePageId === pageId && state.saveNotice === null) return;
  setState({ activePageId: pageId, saveNotice: null });
}

export function clearCaptureSaveNotice(): void {
  if (state.saveNotice === null) return;
  setState({ saveNotice: null });
}

function pumpQueue(): void {
  while (inFlightPageIds.size < CAPTURE_CONCURRENCY) {
    const nextPage = state.pages.find(
      (page) => page.status === 'queued' && !inFlightPageIds.has(page.id),
    );
    if (!nextPage) break;
    inFlightPageIds.add(nextPage.id);
    void executePageTask(nextPage.id);
  }
}

async function executePageTask(pageId: string): Promise<void> {
  const controller = new AbortController();
  pageAbortControllers.set(pageId, controller);

  const pageStillExists = () =>
    !controller.signal.aborted && state.pages.some((p) => p.id === pageId);

  try {
    const snapshot = state.pages.find((p) => p.id === pageId);
    if (!snapshot) return;

    let normalized = snapshot.normalizedImage;

    // 阶段 A：尚未归一化时先做预处理（修正 EXIF、缩放与按需 HEIC 解码，不常驻 2–3MB dataUrl）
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

      // 归一化后的 blob 生成 ObjectURL，同时供缩略图托盘与 BBoxEditor 展示，零额外 Base64 常驻内存
      const nextThumbUrl = URL.createObjectURL(normalized.blob);
      const currentBeforeSwap = state.pages.find((p) => p.id === pageId);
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
    const latestCfg = await refreshCaptureVlmConfig();
    if (!pageStillExists()) return;

    if (!latestCfg.apiKey?.trim()) {
      updatePageById(pageId, (page) => ({
        ...page,
        status: 'ready',
        errorStage: null,
        errorMessage: null,
      }));
      if (!apiKeyPromptedOnce) {
        apiKeyPromptedOnce = true;
        setState({ apiKeyDialog: { open: true, reason: 'entry' } });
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

    // 瞬时将 blob 转为 dataUrl 发往 VLM，请求结束即由 GC 回收，避免多图常驻内存
    const transientDataUrl = await blobToDataUrl(normalized.blob);
    if (!pageStillExists()) return;

    const result = await recognizeMistakesFromImage(
      transientDataUrl,
      latestCfg,
      controller.signal,
      { width: normalized.width, height: normalized.height },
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
    if (pageAbortControllers.get(pageId) === controller) {
      pageAbortControllers.delete(pageId);
    }
    inFlightPageIds.delete(pageId);
    pumpQueue();
  }
}

/**
 * 批量将新上传/拍照/粘贴的图片加入队列并立即调度；
 * 追加图片仅在原队列为空时自动切换 activePageId，避免打断当前页核对
 */
export function enqueueCaptureFiles(incomingFiles: File[]): void {
  if (incomingFiles.length === 0 || state.saving) return;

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

  const prevCount = state.pages.length;
  const nextPages = [...state.pages, ...createdTasks];

  setState({
    pages: nextPages,
    activePageId: prevCount === 0 ? createdTasks[0].id : state.activePageId,
    saveError: null,
    saveNotice: null,
  });

  pumpQueue();
}

export async function retryCapturePage(
  pageId: string,
  requireApiKeyPrompt = false,
): Promise<void> {
  if (state.saving) return;
  const target = state.pages.find((p) => p.id === pageId);
  if (!target) return;

  if (target.normalizedImage && requireApiKeyPrompt) {
    const cfg = await refreshCaptureVlmConfig();
    if (state.saving || !state.pages.some((p) => p.id === pageId)) return;
    if (!cfg.apiKey?.trim()) {
      setState({ apiKeyDialog: { open: true, reason: 'recognize' } });
      return;
    }
  }

  void haptics.impactLight();
  const prevController = pageAbortControllers.get(pageId);
  if (prevController) {
    prevController.abort();
    pageAbortControllers.delete(pageId);
  }
  abortSingleRecForPage(pageId);
  inFlightPageIds.delete(pageId);

  updatePageById(pageId, (page) => ({
    ...page,
    status: 'queued',
    errorStage: null,
    errorMessage: null,
    rawVlmOutput: '',
    recognizedEmptyHint: false,
    questions: page.questions.map((q) => (q.recognizing ? { ...q, recognizing: false } : q)),
  }));
  pumpQueue();
}

export function cancelCapturePageRecognition(pageId: string): void {
  if (state.saving) return;
  void haptics.impactLight();
  const controller = pageAbortControllers.get(pageId);
  if (controller) {
    controller.abort();
    pageAbortControllers.delete(pageId);
  }
  inFlightPageIds.delete(pageId);

  updatePageById(pageId, (page) => ({
    ...page,
    status: page.normalizedImage ? 'ready' : 'error',
    errorStage: page.normalizedImage ? null : 'normalize',
    errorMessage: page.normalizedImage ? null : '已取消预处理，可点击重试',
  }));
  pumpQueue();
}

export function removeCapturePage(pageId: string): void {
  if (state.saving) return;
  void haptics.impactLight();
  const controller = pageAbortControllers.get(pageId);
  if (controller) {
    controller.abort();
    pageAbortControllers.delete(pageId);
  }
  abortSingleRecForPage(pageId);
  inFlightPageIds.delete(pageId);

  const prevPages = state.pages;
  const idx = prevPages.findIndex((p) => p.id === pageId);
  if (idx === -1) return;

  const removedPage = prevPages[idx];
  safeRevokeUrl(removedPage.thumbnailUrl);
  if (removedPage.normalizedImage?.blob) {
    evictDecodedSource(removedPage.normalizedImage.blob);
  }

  const nextPages = prevPages.filter((p) => p.id !== pageId);
  let nextActiveId = state.activePageId;
  if (nextActiveId === pageId) {
    nextActiveId =
      nextPages.length === 0 ? null : nextPages[Math.min(idx, nextPages.length - 1)].id;
  }

  if (nextPages.length === 0) {
    apiKeyPromptedOnce = false;
  }

  setState({
    pages: nextPages,
    activePageId: nextActiveId,
    ...(nextPages.length === 0 ? { saveError: null, saveNotice: null } : {}),
  });

  pumpQueue();
}

export function resetAllCapturePages(): void {
  if (state.saving) return;
  void haptics.impactLight();
  pageAbortControllers.forEach((controller) => controller.abort());
  pageAbortControllers.clear();
  singleRecControllers.forEach((controller) => controller.abort());
  singleRecControllers.clear();
  inFlightPageIds.clear();
  state.pages.forEach((page) => safeRevokeUrl(page.thumbnailUrl));
  evictDecodedSource();
  apiKeyPromptedOnce = false;

  setState({
    pages: [],
    activePageId: null,
    saveError: null,
    saveNotice: null,
  });
}

// ===== 单页题目与选框编辑动作 =====

function updatePageQuestions(
  pageId: string,
  updater: (
    questions: DraftQuestion[],
    page: PageTask,
  ) => {
    questions: DraftQuestion[];
    selectedQuestionId?: string | null;
    recognizedEmptyHint?: boolean;
  },
): void {
  updatePageById(pageId, (page) => {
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
}

export function addManualQuestionToPage(pageId: string, bbox: BBox): void {
  if (state.saving) return;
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
    isMarked: true,
    markReason: '手动框选',
    selected: true,
    isManual: true,
    recognizing: false,
    recognizeError: null,
  };
  updatePageQuestions(pageId, (prev) => ({
    questions: [...prev, nextDraft],
    selectedQuestionId: nextDraft.tempId,
    recognizedEmptyHint: false,
  }));
}

export function updateQuestionBBoxInPage(pageId: string, tempId: string, bbox: BBox): void {
  if (state.saving) return;
  updatePageQuestions(pageId, (prev) => ({
    questions: prev.map((q) =>
      q.tempId === tempId ? { ...q, questionBBox: bbox, customCropBlob: undefined } : q,
    ),
  }));
}

export function deleteQuestionFromPage(pageId: string, tempId: string): void {
  if (state.saving) return;
  const lockKey = `${pageId}:${tempId}`;
  const existingController = singleRecControllers.get(lockKey);
  if (existingController) {
    existingController.abort();
    singleRecControllers.delete(lockKey);
  }

  updatePageQuestions(pageId, (prev, page) => {
    const next = prev.filter((q) => q.tempId !== tempId);
    const nextSelected =
      page.selectedQuestionId === tempId ? next[0]?.tempId ?? null : page.selectedQuestionId;
    return {
      questions: next,
      selectedQuestionId: nextSelected,
    };
  });
}

export function addFigureToQuestion(
  pageId: string,
  questionTempId: string,
  bbox: BBox,
): void {
  if (state.saving) return;
  updatePageQuestions(pageId, (prev) => ({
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
}

export function updateFigureBBoxInPage(
  pageId: string,
  questionTempId: string,
  figureId: string,
  bbox: BBox,
): void {
  if (state.saving) return;
  updatePageQuestions(pageId, (prev) => ({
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
}

export function deleteFigureFromQuestion(
  pageId: string,
  questionTempId: string,
  figureId: string,
): void {
  if (state.saving) return;
  updatePageQuestions(pageId, (prev) => ({
    questions: prev.map((q) => {
      if (q.tempId !== questionTempId) return q;
      return {
        ...q,
        figures: q.figures.filter((fig) => fig.id !== figureId),
      };
    }),
  }));
}

export function setQuestionRenderModeInPage(
  pageId: string,
  tempId: string,
  renderMode: 'hybrid' | 'crop_only',
): void {
  if (state.saving) return;
  updatePageQuestions(pageId, (prev) => ({
    questions: prev.map((q) => (q.tempId === tempId ? { ...q, renderMode } : q)),
  }));
}

export function selectQuestionInPage(pageId: string, tempId: string): void {
  updatePageById(pageId, (page) => ({
    ...page,
    selectedQuestionId: tempId,
  }));
}

/**
 * 切换单道题的存入勾选状态（并支持联动聚焦）
 */
export function toggleQuestionSelectedInPage(pageId: string, tempId: string): void {
  if (state.saving) return;
  void haptics.selection();
  updatePageById(pageId, (page) => ({
    ...page,
    selectedQuestionId: tempId,
    questions: page.questions.map((q) =>
      q.tempId === tempId ? { ...q, selected: !q.selected } : q,
    ),
  }));
}

/**
 * 一键仅选中本页检测到的手写圈画/错题标记题目（若无标记题则返回 markedCount=0 且不清空当前选择）
 */
export function selectOnlyMarkedQuestionsInPage(
  pageId: string,
): { markedCount: number; totalCount: number } {
  const page = state.pages.find((p) => p.id === pageId);
  if (!page || state.saving) {
    return { markedCount: 0, totalCount: 0 };
  }
  const markedQuestions = page.questions.filter((q) => q.isMarked);
  if (markedQuestions.length === 0) {
    void haptics.notifyWarning();
    return { markedCount: 0, totalCount: page.questions.length };
  }

  void haptics.selection();
  updatePageById(pageId, (curr) => ({
    ...curr,
    selectedQuestionId: markedQuestions[0]?.tempId ?? curr.selectedQuestionId,
    questions: curr.questions.map((q) => ({
      ...q,
      selected: q.isMarked,
    })),
  }));
  return { markedCount: markedQuestions.length, totalCount: page.questions.length };
}

/**
 * 一键全选或清空本页全部题目的存入勾选状态
 */
export function setAllQuestionsSelectedInPage(pageId: string, selected: boolean): void {
  if (state.saving) return;
  void haptics.selection();
  updatePageById(pageId, (page) => ({
    ...page,
    questions: page.questions.map((q) =>
      q.selected === selected ? q : { ...q, selected },
    ),
  }));
}

function applyQuestionPatch(
  pageId: string,
  tempId: string,
  updater: (prev: DraftQuestion) => DraftQuestion,
): void {
  updatePageById(pageId, (page) => ({
    ...page,
    questions: page.questions.map((item) =>
      item.tempId === tempId ? updater(item) : item,
    ),
  }));
}

export function patchQuestionInPage(
  pageId: string,
  tempId: string,
  updater: (prev: DraftQuestion) => DraftQuestion,
): void {
  if (state.saving) return;
  applyQuestionPatch(pageId, tempId, updater);
}

/**
 * 单题 AI 重新识别（同步登记 AbortController 并发锁后再读配置，防双击并发重入与删题后的陈旧写回）
 */
export async function reRecognizeQuestionInPage(
  pageId: string,
  tempId: string,
): Promise<void> {
  if (state.saving) return;
  const lockKey = `${pageId}:${tempId}`;
  if (singleRecControllers.has(lockKey)) {
    return;
  }

  const pageSnapshot = state.pages.find((p) => p.id === pageId);
  if (!pageSnapshot?.normalizedImage) return;
  const target = pageSnapshot.questions.find((q) => q.tempId === tempId);
  if (!target) return;

  // 同步注册并发锁并立即置 recognizing: true，彻底消除 await 窗口期双击并发重入
  const controller = new AbortController();
  singleRecControllers.set(lockKey, controller);

  const stillAlive = () =>
    !controller.signal.aborted &&
    state.pages.some(
      (p) => p.id === pageId && p.questions.some((q) => q.tempId === tempId),
    );

  applyQuestionPatch(pageId, tempId, (q) => ({
    ...q,
    recognizing: true,
    recognizeError: null,
    recognizeRawOutput: undefined,
  }));

  try {
    const cfg = await refreshCaptureVlmConfig();
    if (!stillAlive()) return;
    if (!cfg.apiKey?.trim()) {
      applyQuestionPatch(pageId, tempId, (q) => ({
        ...q,
        recognizing: false,
      }));
      setState({ apiKeyDialog: { open: true, reason: 'recognize' } });
      return;
    }

    const croppedBlob = await cropAndCleanBBox(
      pageSnapshot.normalizedImage.blob,
      target.questionBBox,
      'original',
    );
    if (!stillAlive()) return;

    const croppedDataUrl = await blobToDataUrl(croppedBlob);
    if (!stillAlive()) return;

    // 与 cropAndCleanBBox 保持完全一致的像素裁剪宽高，确保送给 VLM 的图片尺寸 100% 同源
    const [ymin, xmin, ymax, xmax] = target.questionBBox;
    const normW = pageSnapshot.normalizedImage.width;
    const normH = pageSnapshot.normalizedImage.height;
    const sx = Math.min(normW - 1, Math.round((xmin / 1000) * normW));
    const sy = Math.min(normH - 1, Math.round((ymin / 1000) * normH));
    const ex = Math.min(normW, Math.round((xmax / 1000) * normW));
    const ey = Math.min(normH, Math.round((ymax / 1000) * normH));
    const cropSize = {
      width: Math.max(1, ex - sx),
      height: Math.max(1, ey - sy),
    };

    const result = await recognizeSingleQuestionCrop(
      croppedDataUrl,
      target.questionBBox,
      cfg,
      controller.signal,
      cropSize,
    );

    if (!stillAlive()) return;

    if (!result.ok) {
      void haptics.notifyWarning();
      applyQuestionPatch(pageId, tempId, (q) => ({
        ...q,
        recognizing: false,
        recognizeError: result.error,
        recognizeRawOutput: result.rawText,
      }));
      return;
    }

    const recognized = result.questions[0];
    void haptics.notifySuccess();
    applyQuestionPatch(pageId, tempId, (q) => ({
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
    }));
  } catch (err) {
    if (!stillAlive()) return;
    void haptics.notifyWarning();
    const msg = err instanceof Error ? err.message : '单题识别失败，请稍后重试';
    applyQuestionPatch(pageId, tempId, (q) => ({
      ...q,
      recognizing: false,
      recognizeError: msg,
    }));
  } finally {
    if (singleRecControllers.get(lockKey) === controller) {
      singleRecControllers.delete(lockKey);
    }
    if (
      state.pages.some(
        (p) => p.id === pageId && p.questions.some((q) => q.tempId === tempId && q.recognizing),
      )
    ) {
      applyQuestionPatch(pageId, tempId, (q) => (q.recognizing ? { ...q, recognizing: false } : q));
    }
  }
}

/**
 * 将单个页面内已勾选（selected === true）的题目裁剪净化后写入 Dexie；若中途失败自动回滚已写入的孤儿 Blob
 */
async function persistSinglePage(
  page: PageTask,
  pageLabelPrefix: string,
): Promise<string[]> {
  const selectedQuestions = page.questions.filter((q) => q.selected);
  if (!page.normalizedImage || selectedQuestions.length === 0) {
    return [];
  }

  const now = Date.now();
  const sourceBlobKey = generateLocalId('src');
  const writtenBlobKeys: string[] = [];

  try {
    let resolvedFolderId: string | undefined;
    if (state.targetFolderId) {
      const folder = await db.folders.get(state.targetFolderId);
      if (folder && folder.deleted !== true) {
        resolvedFolderId = folder.id;
      } else {
        applyTargetFolderId(undefined);
      }
    }

    setState({ saveProgress: `${pageLabelPrefix}正在保存归一化原图...` });
    await saveBlob(sourceBlobKey, page.normalizedImage.blob);
    writtenBlobKeys.push(sourceBlobKey);

    const questionsToSave: MistakeQuestion[] = [];
    const savedIds: string[] = [];

    for (let i = 0; i < selectedQuestions.length; i++) {
      const draft = selectedQuestions[i];
      const questionId = generateLocalId('q');
      setState({
        saveProgress: `${pageLabelPrefix}正在处理第 ${i + 1} / ${selectedQuestions.length} 题...`,
      });

      const croppedQuestionBlob =
        draft.customCropBlob ??
        (await cropAndCleanBBox(
          page.normalizedImage.blob,
          draft.questionBBox,
          draft.cropCleanMode,
        ));
      const croppedQuestionBlobKey = `crop_${questionId}`;
      await saveBlob(croppedQuestionBlobKey, croppedQuestionBlob);
      writtenBlobKeys.push(croppedQuestionBlobKey);

      const savedFigures: FigureItem[] = [];
      for (const fig of draft.figures) {
        const figBlob =
          fig.customBlob ??
          (await cropAndCleanBBox(page.normalizedImage.blob, fig.bbox, fig.cleanMode));
        const figBlobKey = `fig_${questionId}_${fig.id}`;
        await saveBlob(figBlobKey, figBlob);
        writtenBlobKeys.push(figBlobKey);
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
        cropCleanMode: draft.cropCleanMode,
        markdownContent: draft.markdownContent.trim(),
        figures: savedFigures,
        subject: draft.subject.trim() || '未分类',
        ...(resolvedFolderId ? { folderId: resolvedFolderId } : {}),
        tags: draft.tags,
        answerSpaceMm: draft.answerSpaceMm || DEFAULT_ANSWER_SPACE_MM,
        createdAt: now + i,
        updatedAt: now + i,
      });
      savedIds.push(questionId);
    }

    setState({ saveProgress: `${pageLabelPrefix}正在写入错题本数据库...` });
    await db.questions.bulkPut(questionsToSave);
    return savedIds;
  } catch (err) {
    // 任一环节失败时回滚本次已写入但未关联题目的孤儿 Blob
    if (writtenBlobKeys.length > 0) {
      await db.blobs.bulkDelete(writtenBlobKeys).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * 保存指定页面集合（支持「保存当前页」与「保存全部已识别页面」，仅入库已勾选 selected === true 的题目）
 */
export async function saveCapturePages(
  mode: 'current' | 'all',
  onSaved: (ids: string[]) => void,
): Promise<void> {
  if (state.saving) return;

  const activePage =
    state.pages.find((p) => p.id === state.activePageId) ?? state.pages[0] ?? null;

  const hasSelectedQuestions = (p: PageTask) =>
    p.questions.some((q) => q.selected);

  const candidates =
    mode === 'current'
      ? activePage &&
        activePage.status === 'ready' &&
        activePage.normalizedImage &&
        hasSelectedQuestions(activePage) &&
        !activePage.saved
        ? [activePage]
        : []
      : state.pages.filter(
          (p) =>
            p.status === 'ready' &&
            p.normalizedImage &&
            hasSelectedQuestions(p) &&
            !p.saved,
        );

  if (candidates.length === 0) return;

  void haptics.impactMedium();
  setState({ saving: true, saveError: null, saveNotice: null, saveProgress: '' });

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

    setState({ saving: false, saveProgress: '' });
    void haptics.notifySuccess();

    const allSessionSavedIds = state.pages.flatMap((p) => p.savedIds);
    const remainingUnsavedOrBusy = state.pages.some(
      (p) =>
        p.status === 'queued' ||
        p.status === 'normalizing' ||
        p.status === 'recognizing' ||
        p.status === 'error' ||
        (p.status === 'ready' && hasSelectedQuestions(p) && !p.saved),
    );

    if (!remainingUnsavedOrBusy) {
      const idsToNotify =
        allSessionSavedIds.length > 0 ? allSessionSavedIds : newlySavedIds;
      // 全部页面均已处理且无排队/识别中/错误页时才清空队列并跳转错题本
      resetAllCapturePages();
      onSaved(idsToNotify);
    } else {
      setState({
        saveNotice:
          mode === 'all'
            ? `已保存 ${newlySavedIds.length} 道错题；队列中仍有处理中或失败页面已保留，请继续查看或重试`
            : `当前页已保存 ${newlySavedIds.length} 道错题，可切换顶部缩略图继续核对或一键保存全部`,
      });
    }
  } catch (err) {
    void haptics.notifyWarning();
    setState({
      saving: false,
      saveProgress: '',
      saveError:
        err instanceof Error ? `保存失败：${err.message}` : '保存到错题本失败，请重试',
    });
  }
}
