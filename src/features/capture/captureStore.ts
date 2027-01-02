import { useRef, useSyncExternalStore } from 'react';
import {
  db,
  DEFAULT_ADVANCED_CAPTURE_CONFIG,
  getAdvancedCaptureConfig,
  getVlmConfig,
  saveBlob,
  withBlobGcSuspended,
} from '../../db';
import { t } from '../../i18n';
import type {
  AdvancedCaptureConfig,
  BBox,
  FigureItem,
  MistakeQuestion,
  VlmConfig,
} from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import { redactSensitiveErrorText } from '../../utils/friendlyError';
import { haptics } from '../../utils/haptics';
import { validateAndRenderSmilesSvg } from '../../utils/smilesRenderer';
import {
  clearNativeTabTopBarCache,
  endNativeCaptureLiveActivity,
  startNativeBackgroundKeepAlive,
  startNativeCaptureLiveActivity,
  stopNativeBackgroundKeepAlive,
  updateNativeCaptureLiveActivity,
} from '../../utils/nativeIOSKit';
import {
  cropAndCleanBBox,
  describeImageFile,
  evictDecodedSource,
  extractPagePrintedInkMask,
  normalizeImageFile,
  prepareDualPageHalfVlmImages,
  prepareVlmImageDataUrl,
} from '../../utils/imageProcessor';
import {
  computeDualPageCropWindows,
  detectDualPageSeam,
  mergeDualPageLayoutQuestions,
} from '../../utils/dualPageSplit';
import { expandQuestionBBoxForOcr } from '../../utils/inkAwareCrop';
import {
  refineDetectedQuestions,
  type PageInkMask,
} from '../../utils/questionBoxRefiner';
import {
  buildFigureExclusionBoxes,
  buildNativeOcrTextExclusionBoxes,
  detectDocumentLayoutOnDeviceDetailed,
  findSubQuestionBottomHardStopNormY,
  fuseQuestionsWithOnnxLayout,
  mergePureDiagramWithSubQuestions,
  recognizeTextLayoutOnDevice,
  snapQuestionNumbersWithNativeOcr,
  type NativeOcrResult,
  type OnnxLayoutDegradeReason,
  type OnnxLayoutDetailedOutcome,
} from '../../services/layout';
import {
  DEFAULT_ANSWER_SPACE_MM,
  generateLocalId,
  getNextFigureId,
  type DraftQuestion,
  type PageTask,
} from './types';
import { mergeRefinedStage1Figures } from './streamReconcile';
import {
  mergeAdjacentQuestions,
  mergeSelectedQuestionsOnPagePure,
  removeFigureFromQuestion,
  restoreMergeUndoSnapshot,
  type CaptureMergeUndoSnapshot,
} from './questionMerge';
import {
  detectPageLayoutFastStream,
  ensureFigurePlaceholdersInMarkdown,
  isSummaryBoxLabel,
  mergeStage2OcrFiguresAndMarkdown,
  postProcessLayoutQuestions,
  recognizeMistakesFromImage,
  recognizeSingleQuestionCrop,
  type VlmLayoutParseResult,
  type VlmLayoutQuestion,
  type VlmRecognizedQuestion,
} from './vlmService';

/**
 * 页面级受控并发上限：最多同时处理 2 张图片（防止触发 API 限流或撑爆移动端内存）
 */
export const CAPTURE_CONCURRENCY = 2;

/**
 * 两段式流水线阶段二：单题裁剪 OCR 并发上限（同时并发识别 3 道已选错题）
 */
export const OCR_CONCURRENCY = 3;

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
  advancedConfig: AdvancedCaptureConfig;
  configLoaded: boolean;
  apiKeyDialog: {
    open: boolean;
    reason: 'entry' | 'recognize';
  };
  saving: boolean;
  saveProgress: string;
  saveError: string | null;
  saveNotice: string | null;
  lastMergeUndo: CaptureMergeUndoSnapshot | null;
}

let state: CaptureStoreSnapshot = {
  pages: [],
  activePageId: null,
  targetFolderId: loadStoredCaptureFolderId(),
  vlmConfig: null,
  advancedConfig: { ...DEFAULT_ADVANCED_CAPTURE_CONFIG },
  configLoaded: false,
  apiKeyDialog: { open: false, reason: 'entry' },
  saving: false,
  saveProgress: '',
  saveError: null,
  saveNotice: null,
  lastMergeUndo: null,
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
// 单题重识别 / 阶段二 OCR 并发锁（key = `${pageId}:${tempId}`），防重复触发并发覆盖，删页/删题时自动 abort
const singleRecControllers = new Map<string, AbortController>();
// 阶段二 3 并发 OCR 队列
const pendingOcrQueue: Array<{ pageId: string; tempId: string }> = [];
const inFlightOcrKeys = new Set<string>();
const pageOcrBatchStartedAt = new Map<string, number>();
let apiKeyPromptedOnce = false;

const LIVE_ACTIVITY_THROTTLE_MS = 800;

interface NativeCaptureSessionState {
  active: boolean;
  trackedPageIds: Set<string>;
  lastCompletedPages: number;
  lastUpdateAt: number;
  lastSignature: string | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  suppressAlert: boolean;
}

const nativeCaptureSession: NativeCaptureSessionState = {
  active: false,
  trackedPageIds: new Set<string>(),
  lastCompletedPages: -1,
  lastUpdateAt: 0,
  lastSignature: null,
  pendingTimer: null,
  suppressAlert: false,
};

function isPageOcrBusy(pageId: string, page?: PageTask): boolean {
  if (pendingOcrQueue.some((t) => t.pageId === pageId)) return true;
  const prefix = `${pageId}:`;
  for (const key of inFlightOcrKeys) {
    if (key.startsWith(prefix)) return true;
  }
  for (const key of singleRecControllers.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  if (page && page.questions.some((q) => q.recognizing || q.ocrStatus === 'recognizing')) {
    return true;
  }
  return false;
}

function isPageActivelyProcessing(page: PageTask): boolean {
  return (
    page.status === 'queued' ||
    page.status === 'normalizing' ||
    page.status === 'recognizing' ||
    Boolean(page.streamingLayout) ||
    inFlightPageIds.has(page.id) ||
    isPageOcrBusy(page.id, page)
  );
}

function hasAnyActiveCaptureWork(): boolean {
  if (
    inFlightPageIds.size > 0 ||
    pendingOcrQueue.length > 0 ||
    inFlightOcrKeys.size > 0 ||
    singleRecControllers.size > 0
  ) {
    return true;
  }
  return state.pages.some((p) => isPageActivelyProcessing(p));
}

function computeNativeCaptureProgress(): {
  completedPages: number;
  totalPages: number;
  recognizedCount: number;
  errorPages: number;
  summaryText: string;
} {
  const trackedPages = state.pages.filter((p) => nativeCaptureSession.trackedPageIds.has(p.id));
  const totalPages = Math.max(1, trackedPages.length);
  let completedPages = 0;
  let errorPages = 0;
  let recognizedCount = 0;

  for (const page of trackedPages) {
    recognizedCount += page.questions.length;
    if (page.status === 'error') {
      errorPages += 1;
    }
    const settled =
      (page.status === 'ready' || page.status === 'error') &&
      !isPageActivelyProcessing(page);
    if (settled) {
      completedPages += 1;
    }
  }

  let summaryText: string;
  if (totalPages > 1) {
    if (completedPages >= totalPages) {
      summaryText = t('captureStore.liveActivity.multiCompleted', { count: recognizedCount });
    } else if (recognizedCount > 0) {
      summaryText = t('captureStore.liveActivity.multiProgressCount', {
        count: recognizedCount,
        completed: completedPages,
        total: totalPages,
      });
    } else {
      summaryText = t('captureStore.liveActivity.multiProgressPage', {
        page: Math.min(completedPages + 1, totalPages),
        total: totalPages,
      });
    }
  } else if (recognizedCount > 0) {
    summaryText = t('captureStore.liveActivity.singleLocated', { count: recognizedCount });
  } else {
    summaryText = t('captureStore.liveActivity.runningSingle');
  }

  return {
    completedPages,
    totalPages,
    recognizedCount,
    errorPages,
    summaryText,
  };
}

function flushThrottledLiveActivityUpdate(force = false): void {
  if (!nativeCaptureSession.active) return;

  const progress = computeNativeCaptureProgress();
  const signature = `${progress.completedPages}|${progress.totalPages}|${progress.recognizedCount}|${progress.summaryText}`;
  if (!force && signature === nativeCaptureSession.lastSignature) {
    return;
  }

  const now = Date.now();
  const elapsed = now - nativeCaptureSession.lastUpdateAt;
  const pageCompletedAdvanced = progress.completedPages !== nativeCaptureSession.lastCompletedPages;

  if (!force && !pageCompletedAdvanced && elapsed < LIVE_ACTIVITY_THROTTLE_MS) {
    if (nativeCaptureSession.pendingTimer === null) {
      nativeCaptureSession.pendingTimer = setTimeout(() => {
        nativeCaptureSession.pendingTimer = null;
        flushThrottledLiveActivityUpdate(true);
      }, LIVE_ACTIVITY_THROTTLE_MS - elapsed);
    }
    return;
  }

  if (nativeCaptureSession.pendingTimer !== null) {
    clearTimeout(nativeCaptureSession.pendingTimer);
    nativeCaptureSession.pendingTimer = null;
  }
  nativeCaptureSession.lastUpdateAt = now;
  nativeCaptureSession.lastCompletedPages = progress.completedPages;
  nativeCaptureSession.lastSignature = signature;

  void updateNativeCaptureLiveActivity({
    completedPages: progress.completedPages,
    totalPages: progress.totalPages,
    recognizedCount: progress.recognizedCount,
    status: 'running',
    summaryText: progress.summaryText,
  });
}

function endNativeCaptureSessionNow(options?: { suppressAlert?: boolean }): void {
  if (!nativeCaptureSession.active) return;

  if (nativeCaptureSession.pendingTimer !== null) {
    clearTimeout(nativeCaptureSession.pendingTimer);
    nativeCaptureSession.pendingTimer = null;
  }

  const suppressAlert = Boolean(options?.suppressAlert || nativeCaptureSession.suppressAlert);
  const trackedPages = state.pages.filter((p) => nativeCaptureSession.trackedPageIds.has(p.id));
  const progress = computeNativeCaptureProgress();

  // 先重置会话态，确保即使原生调用异常也不重入或泄漏保活状态
  nativeCaptureSession.active = false;
  nativeCaptureSession.trackedPageIds.clear();
  nativeCaptureSession.lastCompletedPages = -1;
  nativeCaptureSession.lastUpdateAt = 0;
  nativeCaptureSession.lastSignature = null;
  nativeCaptureSession.suppressAlert = false;

  try {
    if (suppressAlert || trackedPages.length === 0) {
      void endNativeCaptureLiveActivity({
        completedPages: progress.completedPages,
        totalPages: progress.totalPages,
        recognizedCount: progress.recognizedCount,
        status: 'failed',
      });
    } else if (progress.errorPages > 0 && progress.errorPages >= trackedPages.length) {
      void endNativeCaptureLiveActivity({
        completedPages: progress.completedPages,
        totalPages: progress.totalPages,
        recognizedCount: progress.recognizedCount,
        status: 'failed',
        alertTitle: t('captureStore.liveActivity.failedAlertTitle'),
        alertBody:
          progress.totalPages > 1
            ? t('captureStore.liveActivity.failedAlertBodyMulti', {
                failed: progress.errorPages,
                total: progress.totalPages,
              })
            : t('captureStore.liveActivity.failedAlertBodySingle'),
      });
    } else {
      const successPages = Math.max(0, trackedPages.length - progress.errorPages);
      const alertTitle =
        progress.totalPages > 1
          ? t('captureStore.liveActivity.doneAlertTitleMulti')
          : t('captureStore.liveActivity.doneAlertTitle');
      const alertBody =
        progress.errorPages > 0
          ? t('captureStore.liveActivity.doneAlertBodyPartial', {
              success: successPages,
              total: progress.totalPages,
              count: progress.recognizedCount,
              failed: progress.errorPages,
            })
          : progress.totalPages > 1
            ? t('captureStore.liveActivity.doneAlertBodyMulti', {
                total: progress.totalPages,
                count: progress.recognizedCount,
              })
            : t('captureStore.liveActivity.doneAlertBodySingle', {
                count: progress.recognizedCount,
              });
      void endNativeCaptureLiveActivity({
        completedPages: progress.totalPages,
        totalPages: progress.totalPages,
        recognizedCount: progress.recognizedCount,
        status: 'completed',
        alertTitle,
        alertBody,
      });
    }
  } finally {
    // 无论 Live Activity 是否成功结束，始终同步释放静默后台音频保活，杜绝耗电泄漏
    void stopNativeBackgroundKeepAlive();
  }
}

function syncCaptureNativeSession(options?: {
  suppressAlertIfEnded?: boolean;
  markMissingApiKey?: boolean;
}): void {
  const activePages = state.pages.filter((p) => isPageActivelyProcessing(p));
  const hasWork = activePages.length > 0 || hasAnyActiveCaptureWork();

  if (options?.markMissingApiKey) {
    nativeCaptureSession.suppressAlert = true;
  }

  if (hasWork) {
    for (const page of activePages) {
      nativeCaptureSession.trackedPageIds.add(page.id);
    }

    if (!nativeCaptureSession.active) {
      if (nativeCaptureSession.trackedPageIds.size === 0) {
        for (const page of state.pages) {
          nativeCaptureSession.trackedPageIds.add(page.id);
        }
      }
      const totalPages = Math.max(1, nativeCaptureSession.trackedPageIds.size);
      nativeCaptureSession.active = true;
      nativeCaptureSession.suppressAlert = false;
      nativeCaptureSession.lastCompletedPages = 0;
      nativeCaptureSession.lastUpdateAt = Date.now();
      nativeCaptureSession.lastSignature = null;

      void startNativeBackgroundKeepAlive({
        reason: 'capture_recognition',
        maxDurationSec: 600,
      });
      void startNativeCaptureLiveActivity({
        totalPages,
        title:
          totalPages > 1
            ? t('captureStore.liveActivity.batchTitle')
            : t('captureStore.liveActivity.singleTitle'),
      });
      return;
    }

    flushThrottledLiveActivityUpdate(false);
    return;
  }

  if (nativeCaptureSession.active) {
    endNativeCaptureSessionNow({ suppressAlert: options?.suppressAlertIfEnded });
  }
}

const CAPTURE_DRAFT_META_KEY = 'capture_draft_metadata_v1';
const CAPTURE_DRAFT_PERSIST_DEBOUNCE_MS = 1200;

export interface PersistedCaptureDraftPageMeta {
  id: string;
  fileName: string;
  status: PageTask['status'];
  errorMessage?: string | null;
  questions: Array<
    Pick<
      DraftQuestion,
      | 'tempId'
      | 'questionBBox'
      | 'renderMode'
      | 'cropCleanMode'
      | 'subject'
      | 'tags'
      | 'markdownContent'
      | 'figures'
      | 'answerSpaceMm'
      | 'selected'
      | 'isMarked'
      | 'markReason'
    >
  >;
}

export interface PersistedCaptureDraftMetadata {
  version: 1;
  updatedAt: number;
  activePageId: string | null;
  targetFolderId?: string;
  pages: PersistedCaptureDraftPageMeta[];
}

let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;
let draftPersistEpoch = 0;

function stripDraftFigureForMeta(
  fig: DraftQuestion['figures'][number],
): DraftQuestion['figures'][number] {
  const lite: DraftQuestion['figures'][number] = {
    id: fig.id,
    bbox: fig.bbox,
    cleanMode: fig.cleanMode,
  };
  if (fig.smiles) lite.smiles = fig.smiles;
  if (fig.renderMode) lite.renderMode = fig.renderMode;
  return lite;
}

function buildCaptureDraftMetadataSnapshot(): PersistedCaptureDraftMetadata {
  return {
    version: 1,
    updatedAt: Date.now(),
    activePageId: state.activePageId,
    targetFolderId: state.targetFolderId,
    pages: state.pages.map((page) => ({
      id: page.id,
      fileName: page.fileName,
      status: page.status,
      ...(page.errorMessage
        ? { errorMessage: redactSensitiveErrorText(page.errorMessage).slice(0, 300) }
        : {}),
      questions: page.questions.map((q) => ({
        tempId: q.tempId,
        questionBBox: q.questionBBox,
        renderMode: q.renderMode,
        cropCleanMode: q.cropCleanMode,
        subject: q.subject,
        tags: q.tags,
        markdownContent: q.markdownContent,
        figures: q.figures.map(stripDraftFigureForMeta),
        answerSpaceMm: q.answerSpaceMm,
        selected: q.selected,
        isMarked: q.isMarked,
        ...(q.markReason ? { markReason: q.markReason } : {}),
      })),
    })),
  };
}

/**
 * 立即将当前多页拍题草稿元数据持久化至 IndexedDB（供进程被回收后恢复元数据）
 */
export async function persistCaptureDraftMetadata(
  expectedEpoch: number = draftPersistEpoch,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (expectedEpoch !== draftPersistEpoch) return;
  try {
    if (state.pages.length === 0) {
      await db.meta.delete(CAPTURE_DRAFT_META_KEY);
      return;
    }
    const snapshot = buildCaptureDraftMetadataSnapshot();
    if (expectedEpoch !== draftPersistEpoch) return;
    await db.meta.put({
      key: CAPTURE_DRAFT_META_KEY,
      value: snapshot,
      updatedAt: Date.now(),
    });
  } catch {
    // 忽略存储受限或事务异常，绝不阻塞主流程
  }
}

function scheduleCaptureDraftMetadataPersist(): void {
  if (draftPersistTimer !== null) {
    clearTimeout(draftPersistTimer);
  }
  const epoch = draftPersistEpoch;
  draftPersistTimer = setTimeout(() => {
    draftPersistTimer = null;
    if (epoch !== draftPersistEpoch) return;
    void persistCaptureDraftMetadata(epoch);
  }, CAPTURE_DRAFT_PERSIST_DEBOUNCE_MS);
}

/**
 * 读取进程被系统回收前持久化的多页拍题草稿元数据
 */
export async function loadCaptureDraftMetadata(): Promise<PersistedCaptureDraftMetadata | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const record = await db.meta.get(CAPTURE_DRAFT_META_KEY);
    const val = record?.value as Partial<PersistedCaptureDraftMetadata> | undefined;
    if (!val || val.version !== 1 || !Array.isArray(val.pages)) {
      return null;
    }
    return {
      version: 1,
      updatedAt: typeof val.updatedAt === 'number' ? val.updatedAt : 0,
      activePageId: typeof val.activePageId === 'string' ? val.activePageId : null,
      targetFolderId: typeof val.targetFolderId === 'string' ? val.targetFolderId : undefined,
      pages: val.pages,
    };
  } catch {
    return null;
  }
}

/**
 * 清除已持久化的多页拍题草稿元数据
 */
export async function clearCaptureDraftMetadata(): Promise<void> {
  draftPersistEpoch += 1;
  if (draftPersistTimer !== null) {
    clearTimeout(draftPersistTimer);
    draftPersistTimer = null;
  }
  if (typeof indexedDB === 'undefined') return;
  try {
    await db.meta.delete(CAPTURE_DRAFT_META_KEY);
  } catch {
    // ignore
  }
}

function emitChange(): void {
  listeners.forEach((listener) => listener());
  if (nativeCaptureSession.active && hasAnyActiveCaptureWork()) {
    flushThrottledLiveActivityUpdate(false);
  }
}

function setState(patch: Partial<CaptureStoreSnapshot>): void {
  state = { ...state, ...patch };
  if ('pages' in patch || 'activePageId' in patch || 'targetFolderId' in patch) {
    scheduleCaptureDraftMetadataPersist();
  }
  emitChange();
}

function updatePages(updater: (prev: PageTask[]) => PageTask[]): PageTask[] {
  const next = updater(state.pages);
  state = { ...state, pages: next };
  scheduleCaptureDraftMetadataPersist();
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

/**
 * 细粒度选择器：仅在 activePageId 变化时重渲染
 */
export function useCaptureActivePageId(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => state.activePageId,
    () => null,
  );
}

/**
 * 细粒度选择器：仅在页面数量变化时重渲染
 */
export function useCapturePageCount(): number {
  return useSyncExternalStore(
    subscribe,
    () => state.pages.length,
    () => 0,
  );
}

/**
 * 细粒度选择器：仅在目标文件夹变化时重渲染
 */
export function useCaptureTargetFolderId(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => state.targetFolderId,
    () => undefined,
  );
}

/**
 * 细粒度选择器：仅在指定 pageId 的页面对象引用变化时重渲染
 */
export function useCapturePageById(pageId: string | null): PageTask | null {
  return useSyncExternalStore(
    subscribe,
    () => (pageId ? state.pages.find((p) => p.id === pageId) ?? null : null),
    () => null,
  );
}

/**
 * 细粒度选择器：仅在 API Key 弹窗状态变化时重渲染
 */
export function useCaptureApiKeyDialog(): CaptureStoreSnapshot['apiKeyDialog'] {
  return useSyncExternalStore(
    subscribe,
    () => state.apiKeyDialog,
    () => state.apiKeyDialog,
  );
}

/**
 * 细粒度选择器：仅在保存进度/错误/提示变化时重渲染
 */
export function useCaptureSavingStatus(): {
  saving: boolean;
  saveProgress: string;
  saveError: string | null;
  saveNotice: string | null;
} {
  const lastRef = useRef({
    saving: state.saving,
    saveProgress: state.saveProgress,
    saveError: state.saveError,
    saveNotice: state.saveNotice,
  });
  const getSavingSnapshot = () => {
    const prev = lastRef.current;
    if (
      prev.saving !== state.saving ||
      prev.saveProgress !== state.saveProgress ||
      prev.saveError !== state.saveError ||
      prev.saveNotice !== state.saveNotice
    ) {
      lastRef.current = {
        saving: state.saving,
        saveProgress: state.saveProgress,
        saveError: state.saveError,
        saveNotice: state.saveNotice,
      };
    }
    return lastRef.current;
  };
  return useSyncExternalStore(subscribe, getSavingSnapshot, getSavingSnapshot);
}

/**
 * 细粒度选择器：仅在合并撤销快照变化时重渲染
 */
export function useCaptureMergeUndo(): CaptureMergeUndoSnapshot | null {
  return useSyncExternalStore(
    subscribe,
    () => state.lastMergeUndo,
    () => null,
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

function toDraftQuestion(item: VlmRecognizedQuestion, autoSelected: boolean): DraftQuestion {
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
    selected: autoSelected,
    markEvidence: reason,
    isManual: false,
    ocrStatus: 'done',
    recognizing: false,
    recognizeError: null,
  };
}

function toLayoutDraftQuestion(item: VlmLayoutQuestion, autoSelected: boolean): DraftQuestion {
  return {
    tempId: item.tempId ?? generateLocalId('draft'),
    ...(item.label ? { label: item.label } : {}),
    questionBBox: item.bbox,
    renderMode: 'hybrid',
    cropCleanMode: 'remove_red_blue',
    subject: '未分类',
    tags: [],
    markdownContent: '',
    figures: item.figureBBoxes.map((bbox, idx) => ({
      id: `FIG_${idx}`,
      bbox,
      cleanMode: 'remove_red_blue',
    })),
    answerSpaceMm: DEFAULT_ANSWER_SPACE_MM,
    isMarked: Boolean(item.isMarked),
    markReason: item.markReason,
    selected: autoSelected,
    markEvidence: item.markReason,
    isManual: false,
    ocrStatus: 'idle',
    recognizing: false,
    recognizeError: null,
  };
}

function removePendingOcrForPage(pageId: string): void {
  for (let i = pendingOcrQueue.length - 1; i >= 0; i -= 1) {
    if (pendingOcrQueue[i].pageId === pageId) {
      pendingOcrQueue.splice(i, 1);
    }
  }
  pageOcrBatchStartedAt.delete(pageId);
}

function removePendingOcrForQuestion(pageId: string, tempId: string): void {
  for (let i = pendingOcrQueue.length - 1; i >= 0; i -= 1) {
    if (pendingOcrQueue[i].pageId === pageId && pendingOcrQueue[i].tempId === tempId) {
      pendingOcrQueue.splice(i, 1);
    }
  }
}

function abortSingleRecForPage(pageId: string): void {
  removePendingOcrForPage(pageId);
  const prefix = `${pageId}:`;
  for (const [key, controller] of singleRecControllers.entries()) {
    if (key.startsWith(prefix)) {
      controller.abort();
      singleRecControllers.delete(key);
    }
  }
  let freedSlot = false;
  for (const key of Array.from(inFlightOcrKeys)) {
    if (key.startsWith(prefix)) {
      inFlightOcrKeys.delete(key);
      freedSlot = true;
    }
  }
  if (freedSlot) {
    pumpOcrQueue();
  }
}

const RECONCILE_IOU_THRESHOLD = 0.65;

function computeBBoxIoU(a: BBox, b: BBox): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

/**
 * 阶段一流结束校对：按稳定 tempId 或高 IoU (>= 0.65) 复用已提前启动或已完成的阶段二 OCR 状态，
 * 杜绝重复发起第二遍 OCR，并收集需中止的孤儿/取消勾选在途 OCR 任务。
 */
function reconcileStreamedDraftsWithOcrState(
  pageId: string,
  prevQuestions: DraftQuestion[],
  finalItems: VlmLayoutQuestion[],
  hasAnyMarked: boolean,
): { drafts: DraftQuestion[]; cancelTempIds: string[] } {
  const usedPrevIndices = new Set<number>();
  const prevIdxByTempId = new Map<string, number>();
  prevQuestions.forEach((q, idx) => {
    prevIdxByTempId.set(q.tempId, idx);
  });

  // 两轮匹配：第一轮精确匹配稳定 tempId，第二轮对剩余项按最高 IoU (>= 0.65) 匹配
  const matchedPrevIdx: Array<number | null> = finalItems.map(() => null);
  finalItems.forEach((item, idx) => {
    if (!item.tempId) return;
    const prevIdx = prevIdxByTempId.get(item.tempId);
    if (prevIdx !== undefined && !usedPrevIndices.has(prevIdx)) {
      usedPrevIndices.add(prevIdx);
      matchedPrevIdx[idx] = prevIdx;
    }
  });

  finalItems.forEach((item, idx) => {
    if (matchedPrevIdx[idx] !== null) return;
    let bestIdx = -1;
    let bestIoU = 0;
    for (let pIdx = 0; pIdx < prevQuestions.length; pIdx += 1) {
      if (usedPrevIndices.has(pIdx)) continue;
      const iou = computeBBoxIoU(prevQuestions[pIdx].questionBBox, item.bbox);
      if (iou > bestIoU) {
        bestIoU = iou;
        bestIdx = pIdx;
      }
    }
    if (bestIdx !== -1 && bestIoU >= RECONCILE_IOU_THRESHOLD) {
      usedPrevIndices.add(bestIdx);
      matchedPrevIdx[idx] = bestIdx;
    }
  });

  const cancelTempIds: string[] = [];
  const drafts: DraftQuestion[] = finalItems.map((item, idx) => {
    const shouldSelect = hasAnyMarked ? Boolean(item.isMarked) : true;
    const prevIdx = matchedPrevIdx[idx];
    if (prevIdx === null) {
      return toLayoutDraftQuestion(item, shouldSelect);
    }

    const existing = prevQuestions[prevIdx];
    const lockKey = `${pageId}:${existing.tempId}`;
    const isQueuedOrInFlight =
      inFlightOcrKeys.has(lockKey) ||
      singleRecControllers.has(lockKey) ||
      pendingOcrQueue.some((t) => t.pageId === pageId && t.tempId === existing.tempId);
    const hasDoneText = existing.ocrStatus === 'done' || Boolean(existing.markdownContent.trim());
    const isOcrActive =
      isQueuedOrInFlight || Boolean(existing.recognizing) || existing.ocrStatus === 'recognizing';
    const isOcrError = existing.ocrStatus === 'error';
    const bboxIoU = computeBBoxIoU(existing.questionBBox, item.bbox);
    const bboxShifted = bboxIoU < 0.92;

    const stage1Figures = item.figureBBoxes.map((bbox, figIdx) => ({
      id: `FIG_${figIdx}`,
      bbox,
      cleanMode: 'remove_red_blue' as const,
    }));

    // 1) 已完成识字：若校对后题框显著偏移（IoU < 0.92），替换为准确新框并重置为 idle 交由阶段二补齐重识；否则采纳精修题框与未自定义插图框并保留额外阶段二插图
    if (hasDoneText) {
      if (bboxShifted) {
        return {
          ...toLayoutDraftQuestion({ ...item, tempId: existing.tempId }, shouldSelect),
          renderMode: existing.renderMode,
        };
      }
      const mergedFigures = mergeRefinedStage1Figures(
        existing.figures,
        stage1Figures,
        true,
      );
      const mergedMarkdown =
        existing.figures.length === 0 && stage1Figures.length > 0
          ? ensureFigurePlaceholdersInMarkdown(
              existing.markdownContent,
              mergedFigures.map((fig) => fig.id),
            ).markdownContent
          : existing.markdownContent;
      return {
        ...existing,
        questionBBox: item.bbox,
        label: item.label ?? existing.label,
        isMarked: Boolean(item.isMarked),
        markReason: item.markReason ?? existing.markReason,
        markEvidence: item.markReason ?? existing.markEvidence,
        selected: shouldSelect,
        markdownContent: mergedMarkdown,
        figures: mergedFigures,
        ocrStatus: 'done',
        recognizing: false,
      };
    }

    // 2) 仍在途/排队识字：若校对后变为未选中、或题框显著偏移（IoU < 0.92），立即中止旧在途 OCR 并替换为准确新框；
    //    若仍选中且 IoU >= 0.92，采纳 ONNX 精修后的 questionBBox 与未自定义 stage1Figures（runSingleQuestionOcr 已放宽 IoU >= 0.92 校验）
    if (isOcrActive) {
      if (!shouldSelect || bboxShifted) {
        cancelTempIds.push(existing.tempId);
        return {
          ...toLayoutDraftQuestion({ ...item, tempId: existing.tempId }, shouldSelect),
          customCropBlob: bboxShifted ? undefined : existing.customCropBlob,
          renderMode: existing.renderMode,
        };
      }
      const mergedFigures = mergeRefinedStage1Figures(
        existing.figures,
        stage1Figures,
        false,
      );
      return {
        ...existing,
        questionBBox: item.bbox,
        label: item.label ?? existing.label,
        isMarked: Boolean(item.isMarked),
        markReason: item.markReason ?? existing.markReason,
        markEvidence: item.markReason ?? existing.markEvidence,
        selected: true,
        figures: mergedFigures,
        ocrStatus: 'recognizing',
        recognizing: true,
      };
    }

    // 3) 提前识字已报错：直接替换为最终校对新框；若题框显著偏移则清错交由阶段二补齐自动重试，否则保留报错交由用户按需单题重试
    if (isOcrError) {
      if (bboxShifted) {
        return {
          ...toLayoutDraftQuestion({ ...item, tempId: existing.tempId }, shouldSelect),
          renderMode: existing.renderMode,
        };
      }
      return {
        ...existing,
        questionBBox: item.bbox,
        customCropBlob: undefined,
        label: item.label ?? existing.label,
        isMarked: Boolean(item.isMarked),
        markReason: item.markReason ?? existing.markReason,
        markEvidence: item.markReason ?? existing.markEvidence,
        selected: shouldSelect,
        figures: existing.figures.length > 0 ? existing.figures : stage1Figures,
      };
    }

    // 4) 流式期间未触发 OCR 的空闲草稿：按最终校对框更新并保留稳定 tempId
    return {
      ...toLayoutDraftQuestion({ ...item, tempId: existing.tempId }, shouldSelect),
      customCropBlob: bboxShifted ? undefined : existing.customCropBlob,
      renderMode: existing.renderMode,
    };
  });

  // 清理阶段一最终校对中已被剔除的孤儿流式题框，同步中止其可能已启动的在途 OCR
  prevQuestions.forEach((prevQ, pIdx) => {
    if (!usedPrevIndices.has(pIdx)) {
      cancelTempIds.push(prevQ.tempId);
    }
  });

  return { drafts, cancelTempIds };
}

export async function refreshCaptureVlmConfig(): Promise<VlmConfig> {
  const [cfg, adv] = await Promise.all([getVlmConfig(), getAdvancedCaptureConfig()]);
  setState({ vlmConfig: cfg, advancedConfig: adv, configLoaded: true });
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
  syncCaptureNativeSession();
}

/**
 * 将本页中需要识字的题目批量压入阶段二 3 并发 OCR 队列
 */
function enqueueOcrTasksForPage(pageId: string, tempIds: string[]): void {
  if (tempIds.length === 0) return;
  const page = state.pages.find((p) => p.id === pageId);
  if (!page?.normalizedImage) return;

  const addedIds: string[] = [];
  for (const tempId of tempIds) {
    const q = page.questions.find((item) => item.tempId === tempId);
    if (!q) continue;
    if (q.renderMode === 'crop_only') continue;
    if (q.ocrStatus === 'done' && q.markdownContent.trim()) continue;

    const lockKey = `${pageId}:${tempId}`;
    if (inFlightOcrKeys.has(lockKey) || singleRecControllers.has(lockKey)) continue;
    if (pendingOcrQueue.some((t) => t.pageId === pageId && t.tempId === tempId)) continue;

    pendingOcrQueue.push({ pageId, tempId });
    addedIds.push(tempId);
  }

  if (addedIds.length === 0) return;

  const addedSet = new Set(addedIds);
  if (!pageOcrBatchStartedAt.has(pageId)) {
    pageOcrBatchStartedAt.set(pageId, performance.now());
  }

  updatePageById(pageId, (curr) => ({
    ...curr,
    questions: curr.questions.map((q) =>
      addedSet.has(q.tempId)
        ? {
            ...q,
            ocrStatus: 'recognizing',
            recognizing: true,
            recognizeError: null,
            recognizeRawOutput: undefined,
          }
        : q,
    ),
  }));

  pumpOcrQueue();
}

function checkPageOcrBatchSettled(pageId: string): void {
  const hasQueued = pendingOcrQueue.some((t) => t.pageId === pageId);
  const prefix = `${pageId}:`;
  let hasInFlight = false;
  for (const key of inFlightOcrKeys) {
    if (key.startsWith(prefix)) {
      hasInFlight = true;
      break;
    }
  }
  if (!hasQueued && !hasInFlight) {
    const startedAt = pageOcrBatchStartedAt.get(pageId);
    if (startedAt !== undefined) {
      pageOcrBatchStartedAt.delete(pageId);
      const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
      updatePageById(pageId, (curr) => ({
        ...curr,
        ocrDurationMs: elapsed,
      }));
    }
  }
}

function pumpOcrQueue(): void {
  while (inFlightOcrKeys.size < OCR_CONCURRENCY && pendingOcrQueue.length > 0) {
    const task = pendingOcrQueue.shift();
    if (!task) break;
    const { pageId, tempId } = task;
    const lockKey = `${pageId}:${tempId}`;
    if (inFlightOcrKeys.has(lockKey) || singleRecControllers.has(lockKey)) {
      continue;
    }

    const page = state.pages.find((p) => p.id === pageId);
    const q = page?.questions.find((item) => item.tempId === tempId);
    if (!page?.normalizedImage || !q || q.renderMode === 'crop_only') {
      if (q && q.recognizing) {
        applyQuestionPatch(pageId, tempId, (prev) => ({
          ...prev,
          recognizing: false,
          ocrStatus: prev.markdownContent.trim() ? 'done' : 'idle',
        }));
      }
      checkPageOcrBatchSettled(pageId);
      continue;
    }

    inFlightOcrKeys.add(lockKey);
    void runSingleQuestionOcr(pageId, tempId, true);
  }
  syncCaptureNativeSession();
}

async function executePageTask(pageId: string): Promise<void> {
  const controller = new AbortController();
  const onnxController = new AbortController();
  const nativeOcrController = new AbortController();
  const onParentAbortForOnnx = () => onnxController.abort();
  const onParentAbortForNativeOcr = () => nativeOcrController.abort();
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
            : t('captureStore.decodeFailed', { file: fileDesc, error: rawMsg });
        } else {
          msg = t('captureStore.decodeFailed', {
            file: fileDesc,
            error: err ? String(err) : t('captureStore.decodeUnknownError'),
          });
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

    // 阶段 B：同步最新 VLM 与高级识图配置
    const latestCfg = await refreshCaptureVlmConfig();
    const latestAdv = state.advancedConfig;
    if (!pageStillExists()) return;

    if (!latestCfg.apiKey?.trim()) {
      updatePageById(pageId, (page) => ({
        ...page,
        status: 'ready',
        errorStage: null,
        errorMessage: null,
      }));
      syncCaptureNativeSession({ markMissingApiKey: true });
      if (!apiKeyPromptedOnce) {
        apiKeyPromptedOnce = true;
        setState({ apiKeyDialog: { open: true, reason: 'entry' } });
      }
      return;
    }

    const isTwoStage = latestAdv.capturePipelineMode === 'two_stage';
    updatePageById(pageId, (page) => ({
      ...page,
      status: 'recognizing',
      pipelineMode: latestAdv.capturePipelineMode,
      streamingLayout: isTwoStage,
      streamedCount: 0,
      questions: isTwoStage ? [] : page.questions,
      selectedQuestionId: isTwoStage ? null : page.selectedQuestionId,
      layoutDurationMs: undefined,
      ocrDurationMs: undefined,
      onnxLayoutBlocks: undefined,
      onnxLayoutDurationMs: undefined,
      onnxLayoutStatus: latestAdv.enableOnnxLayout ? undefined : 'disabled',
      onnxLayoutDegradeReason: undefined,
      errorStage: null,
      errorMessage: null,
      rawVlmOutput: '',
      recognizedEmptyHint: false,
    }));

    // 并行预热：独立 onnxController 与 nativeOcrController 关联主任务取消信号；
    // VLM 返回后分别仅给予 1500ms / 1200ms 宽限竞速（VLM 失败则 0ms 立即放弃并中止）
    if (controller.signal.aborted) {
      onnxController.abort();
      nativeOcrController.abort();
    } else {
      controller.signal.addEventListener('abort', onParentAbortForOnnx, { once: true });
      controller.signal.addEventListener('abort', onParentAbortForNativeOcr, { once: true });
    }
    const onnxLayoutPromise: Promise<OnnxLayoutDetailedOutcome> =
      latestAdv.enableOnnxLayout
        ? detectDocumentLayoutOnDeviceDetailed(normalized.blob, latestAdv.onnxLayoutModelId, {
            signal: onnxController.signal,
          }).catch((): OnnxLayoutDetailedOutcome => ({ status: 'degraded', reason: 'error' }))
        : Promise.resolve<OnnxLayoutDetailedOutcome>({ status: 'disabled' });

    const nativeOcrPromise: Promise<NativeOcrResult> = recognizeTextLayoutOnDevice(
      normalized.blob,
      { timeoutMs: 2500, signal: nativeOcrController.signal },
    ).catch((): NativeOcrResult => ({
      supported: false,
      engine: 'none',
      elapsedMs: 0,
      lines: [],
    }));

    const resolveNativeOcrWithGrace = async (
      graceMs: number,
    ): Promise<NativeOcrResult> => {
      const emptyOcr: NativeOcrResult = {
        supported: false,
        engine: 'none',
        elapsedMs: 0,
        lines: [],
      };
      if (graceMs <= 0) {
        nativeOcrController.abort();
        return emptyOcr;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          nativeOcrPromise,
          new Promise<NativeOcrResult>((resolve) => {
            timer = setTimeout(() => {
              nativeOcrController.abort();
              resolve(emptyOcr);
            }, graceMs);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    const toNativeOcrPageFields = (ocr: NativeOcrResult) =>
      ocr.supported
        ? {
            nativeOcrLines: ocr.lines,
            nativeOcrEngine: ocr.engine,
            nativeOcrDurationMs: ocr.elapsedMs,
          }
        : {
            nativeOcrLines: undefined,
            nativeOcrEngine: undefined,
            nativeOcrDurationMs: undefined,
          };

    const resolveOnnxWithGrace = async (
      graceMs: number,
    ): Promise<OnnxLayoutDetailedOutcome> => {
      if (!latestAdv.enableOnnxLayout) return { status: 'disabled' };
      if (graceMs <= 0) {
        onnxController.abort();
        return { status: 'degraded', reason: 'timeout' };
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          onnxLayoutPromise,
          new Promise<OnnxLayoutDetailedOutcome>((resolve) => {
            timer = setTimeout(() => {
              onnxController.abort();
              resolve({ status: 'degraded', reason: 'timeout' });
            }, graceMs);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    const toOnnxPageFields = (
      outcome: OnnxLayoutDetailedOutcome,
    ): {
      onnxLayoutBlocks: PageTask['onnxLayoutBlocks'];
      onnxLayoutDurationMs: number | undefined;
      onnxLayoutStatus: PageTask['onnxLayoutStatus'];
      onnxLayoutDegradeReason: OnnxLayoutDegradeReason | undefined;
    } => {
      if (outcome.status === 'fused') {
        return {
          onnxLayoutBlocks: outcome.result.blocks,
          onnxLayoutDurationMs: outcome.result.durationMs,
          onnxLayoutStatus: 'fused',
          onnxLayoutDegradeReason: undefined,
        };
      }
      if (outcome.status === 'degraded') {
        return {
          onnxLayoutBlocks: undefined,
          onnxLayoutDurationMs: undefined,
          onnxLayoutStatus: 'degraded',
          onnxLayoutDegradeReason: outcome.reason,
        };
      }
      return {
        onnxLayoutBlocks: undefined,
        onnxLayoutDurationMs: undefined,
        onnxLayoutStatus: 'disabled',
        onnxLayoutDegradeReason: undefined,
      };
    };

    // 单次降采样构建整页共享印刷墨迹掩码（读取 ImageData 后立即释放临时 Canvas GPU 纹理），
    // 同时复用给双页中缝自动检测与题框四边印刷墨迹吸附
    let pageInkMask: PageInkMask | null = null;
    try {
      pageInkMask = await extractPagePrintedInkMask(normalized.blob);
    } catch (maskErr) {
      appLogger.warn('vlm', '提取整页印刷墨迹掩码失败，降级跳过墨迹吸附与双页切分', {
        error: maskErr instanceof Error ? maskErr.message : String(maskErr),
      });
    }
    if (!pageStillExists() || pageAbortControllers.get(pageId) !== controller) return;

    if (isTwoStage) {
      // ===== 模式一（默认）：两段极速流水线（支持双页自动切分并发定位 + 端侧 ONNX 融合 + 墨迹吸附 + XY-Cut 确定性分栏排序） =====
      let layoutRes: VlmLayoutParseResult | null = null;
      let onnxOutcome: OnnxLayoutDetailedOutcome = latestAdv.enableOnnxLayout
        ? { status: 'degraded', reason: 'error' }
        : { status: 'disabled' };

      const seamDecision =
        latestAdv.dualPageSplitMode !== 'off' && pageInkMask
          ? detectDualPageSeam(pageInkMask)
          : null;

      let nativeOcrOutcome: NativeOcrResult = {
        supported: false,
        engine: 'none',
        elapsedMs: 0,
        lines: [],
      };

      if (seamDecision?.shouldSplit) {
        const windows = computeDualPageCropWindows(
          seamDecision.seamXRatio,
          seamDecision.overlapRatio,
        );
        appLogger.info('vlm', '命中双页中缝特征，启动左右半页并发一阶段定位', {
          seamXRatio: Number(windows.seamXRatio.toFixed(3)),
          overlapRatio: Number(windows.overlapRatio.toFixed(3)),
          sourceWidth: normalized.width,
          sourceHeight: normalized.height,
          ...(seamDecision.metrics ? { metrics: seamDecision.metrics } : {}),
        });

        const dualController = new AbortController();
        const onOuterAbortForDual = () => dualController.abort();
        if (controller.signal.aborted) {
          dualController.abort();
        } else {
          controller.signal.addEventListener('abort', onOuterAbortForDual, { once: true });
        }
        try {
          const halves = await prepareDualPageHalfVlmImages(
            normalized.blob,
            windows,
            latestAdv.vlmImageQuality,
            { enhanceMarks: true },
          );
          if (!pageStillExists() || pageAbortControllers.get(pageId) !== controller) return;

          const noopStreamItem = () => undefined;
          const runHalf = (half: typeof halves.left) =>
            detectPageLayoutFastStream(
              half.dataUrl,
              latestCfg,
              dualController.signal,
              { width: half.width, height: half.height },
              {
                thinkingMode: latestAdv.vlmThinkingMode,
                imageSizeKb: half.sizeKb,
              },
              noopStreamItem,
            ).then(
              (res) => {
                if (!res.ok) dualController.abort();
                return res;
              },
              (err) => {
                dualController.abort();
                throw err;
              },
            );
          const [leftRes, rightRes] = await Promise.all([
            runHalf(halves.left),
            runHalf(halves.right),
          ]);

          if (pageAbortControllers.get(pageId) !== controller || !pageStillExists()) return;

          if (leftRes.ok && rightRes.ok) {
            [onnxOutcome, nativeOcrOutcome] = await Promise.all([
              resolveOnnxWithGrace(1500),
              resolveNativeOcrWithGrace(1200),
            ]);
            if (pageAbortControllers.get(pageId) !== controller || !pageStillExists()) return;
            const mergedAcrossSeam = mergeDualPageLayoutQuestions(
              leftRes.items,
              rightRes.items,
              windows,
            );
            const postProcessed = postProcessLayoutQuestions(mergedAcrossSeam);
            const fusedItems =
              onnxOutcome.status === 'fused' && onnxOutcome.result.blocks.length
                ? fuseQuestionsWithOnnxLayout(postProcessed, onnxOutcome.result.blocks)
                : postProcessed;
            const ocrMerged = mergePureDiagramWithSubQuestions(
              fusedItems,
              nativeOcrOutcome.supported ? nativeOcrOutcome.lines : undefined,
            );
            const refinedItems = refineDetectedQuestions(ocrMerged, pageInkMask);
            const snappedItems = nativeOcrOutcome.supported
              ? snapQuestionNumbersWithNativeOcr(refinedItems, nativeOcrOutcome.lines)
              : refinedItems;
            layoutRes = {
              ok: true,
              items: snappedItems,
              rawText: `--- LEFT HALF ---\n${leftRes.rawText}\n--- RIGHT HALF ---\n${rightRes.rawText}`,
              durationMs: Math.max(leftRes.durationMs, rightRes.durationMs),
            };
          } else if (!controller.signal.aborted) {
            appLogger.warn('vlm', '双页并发切分定位部分失败，自动安全降级为整页单次定位', {
              leftOk: leftRes.ok,
              rightOk: rightRes.ok,
              leftError: leftRes.ok ? undefined : leftRes.error,
              rightError: rightRes.ok ? undefined : rightRes.error,
            });
          }
        } catch (dualErr) {
          if (controller.signal.aborted) {
            throw dualErr;
          }
          appLogger.warn('vlm', '双页切分并发定位异常，自动安全降级为整页单次定位', {
            error: dualErr instanceof Error ? dualErr.message : String(dualErr),
          });
        } finally {
          dualController.abort();
          controller.signal.removeEventListener('abort', onOuterAbortForDual);
        }
      }

      if (!layoutRes) {
        // 普通单页（零额外 Token 消耗）或双页异常安全降级：走既有整页流式定位
        const prepared = await prepareVlmImageDataUrl(normalized.blob, latestAdv.vlmImageQuality, {
          enhanceMarks: true,
        });
        if (!pageStillExists() || pageAbortControllers.get(pageId) !== controller) return;

        const singleLayoutRes = await detectPageLayoutFastStream(
            prepared.dataUrl,
            latestCfg,
            controller.signal,
            { width: prepared.width, height: prepared.height },
            {
              thinkingMode: latestAdv.vlmThinkingMode,
              imageSizeKb: prepared.sizeKb,
            },
            (streamItem) => {
              // 严格校验任务所有权，杜绝重识别或删页后旧流向画布注入幽灵框或误启阶段二 OCR
              if (pageAbortControllers.get(pageId) !== controller || controller.signal.aborted) {
                return;
              }
              // 轻量前置门控：拦截明显属于教辅总结框/提示栏的流式误检，避免无谓派发阶段二 OCR
              if (isSummaryBoxLabel(streamItem.label)) {
                return;
              }
              const isMarked = Boolean(streamItem.isMarked);
              const draft = toLayoutDraftQuestion(streamItem, isMarked);
              let inserted = false;
              updatePageById(pageId, (curr) => {
                if (curr.questions.some((q) => q.tempId === draft.tempId)) {
                  return curr;
                }
                inserted = true;
                const nextQuestions = [...curr.questions, draft];
                return {
                  ...curr,
                  status: 'ready',
                  pipelineMode: 'two_stage',
                  streamingLayout: true,
                  streamedCount: nextQuestions.length,
                  questions: nextQuestions,
                  // 流式定位期间暂不自动聚焦弹角点，避免闪烁干扰
                  selectedQuestionId: null,
                  recognizedEmptyHint: false,
                };
              });

              // 流水线重叠：命中标记的图文题立刻投入 3 并发阶段二 OCR 队列；未标记题暂保持 idle 不浪费算力
              if (
                inserted &&
                isMarked &&
                draft.renderMode !== 'crop_only' &&
                pageAbortControllers.get(pageId) === controller &&
                !controller.signal.aborted
              ) {
                enqueueOcrTasksForPage(pageId, [draft.tempId]);
              }
            },
          );
        [onnxOutcome, nativeOcrOutcome] = await Promise.all([
          resolveOnnxWithGrace(singleLayoutRes.ok ? 1500 : 0),
          resolveNativeOcrWithGrace(singleLayoutRes.ok ? 1200 : 0),
        ]);

        if (singleLayoutRes.ok) {
          const fusedItems =
            onnxOutcome.status === 'fused' && onnxOutcome.result.blocks.length
              ? fuseQuestionsWithOnnxLayout(singleLayoutRes.items, onnxOutcome.result.blocks)
              : singleLayoutRes.items;
          const ocrMerged = mergePureDiagramWithSubQuestions(
            fusedItems,
            nativeOcrOutcome.supported ? nativeOcrOutcome.lines : undefined,
          );
          const refinedItems = refineDetectedQuestions(ocrMerged, pageInkMask);
          const snappedItems = nativeOcrOutcome.supported
            ? snapQuestionNumbersWithNativeOcr(refinedItems, nativeOcrOutcome.lines)
            : refinedItems;
          layoutRes = {
            ...singleLayoutRes,
            items: snappedItems,
          };
        } else {
          layoutRes = singleLayoutRes;
        }
      }

      if (pageAbortControllers.get(pageId) !== controller || !pageStillExists()) return;

      const onnxFields = toOnnxPageFields(onnxOutcome);
      const nativeOcrFields = toNativeOcrPageFields(nativeOcrOutcome);

      if (!layoutRes.ok) {
        abortSingleRecForPage(pageId);
        updatePageById(pageId, (page) => ({
          ...page,
          status: 'error',
          streamingLayout: false,
          streamedCount: 0,
          ...onnxFields,
          ...nativeOcrFields,
          errorStage: 'recognize',
          errorMessage: layoutRes.error,
          rawVlmOutput: layoutRes.rawText,
          questions: page.questions.map((q) =>
            q.recognizing || q.ocrStatus === 'recognizing'
              ? {
                  ...q,
                  recognizing: false,
                  ocrStatus: q.markdownContent.trim()
                    ? 'done'
                    : q.ocrStatus === 'error'
                      ? 'error'
                      : 'idle',
                }
              : q,
          ),
        }));
        return;
      }

      const hasAnyMarked = layoutRes.items.some((item) => item.isMarked);
      let reconciledDrafts: DraftQuestion[] = [];
      let cancelTempIds: string[] = [];

      updatePageById(pageId, (page) => {
        const reconciled = reconcileStreamedDraftsWithOcrState(
          pageId,
          page.questions,
          layoutRes.items,
          hasAnyMarked,
        );
        reconciledDrafts = reconciled.drafts;
        cancelTempIds = reconciled.cancelTempIds;
        const firstSelected =
          reconciledDrafts.find((d) => d.selected) ?? reconciledDrafts[0] ?? null;

        return {
          ...page,
          status: 'ready',
          pipelineMode: 'two_stage',
          streamingLayout: false,
          streamedCount: reconciledDrafts.length,
          layoutDurationMs: layoutRes.durationMs,
          ocrDurationMs: page.ocrDurationMs,
          ...onnxFields,
          ...nativeOcrFields,
          questions: reconciledDrafts,
          selectedQuestionId: firstSelected?.tempId ?? null,
          errorStage: null,
          errorMessage: null,
          recognizedEmptyHint: reconciledDrafts.length === 0,
          rawVlmOutput: reconciledDrafts.length === 0 ? layoutRes.rawText : '',
          saved: false,
          savedIds: [],
        };
      });

      for (const tempId of cancelTempIds) {
        cancelQuestionOcr(pageId, tempId);
      }

      // 阶段二补齐：对漏掉尚未入队的已选图文题（或 0 标记题自动全选后的全部图文题）发起 3 并发识字，绝不重复跑已启动/已完成的题
      const remainingOcrIds = reconciledDrafts
        .filter((d) => {
          if (!d.selected || d.renderMode === 'crop_only') return false;
          if (d.ocrStatus === 'done' || d.ocrStatus === 'recognizing' || d.ocrStatus === 'error') {
            return false;
          }
          if (d.recognizing || d.markdownContent.trim()) return false;
          const lockKey = `${pageId}:${d.tempId}`;
          if (inFlightOcrKeys.has(lockKey) || singleRecControllers.has(lockKey)) return false;
          if (pendingOcrQueue.some((t) => t.pageId === pageId && t.tempId === d.tempId)) {
            return false;
          }
          return true;
        })
        .map((d) => d.tempId);
      if (remainingOcrIds.length > 0) {
        enqueueOcrTasksForPage(pageId, remainingOcrIds);
      }
      return;
    }

    // ===== 模式二（可切换）：单次整页直出（同样接入端侧 ONNX 融合、原生 OCR、残页过滤、墨迹吸附与 XY-Cut 分栏排序） =====
    const prepared = await prepareVlmImageDataUrl(normalized.blob, latestAdv.vlmImageQuality, {
      enhanceMarks: false,
    });
    if (!pageStillExists() || pageAbortControllers.get(pageId) !== controller) return;

    const result = await recognizeMistakesFromImage(
      prepared.dataUrl,
      latestCfg,
      controller.signal,
      { width: prepared.width, height: prepared.height },
      {
        thinkingMode: latestAdv.vlmThinkingMode,
        imageSizeKb: prepared.sizeKb,
      },
    );
    const [singlePassOnnxOutcome, singlePassNativeOcrOutcome] = await Promise.all([
      resolveOnnxWithGrace(result.ok ? 1500 : 0),
      resolveNativeOcrWithGrace(result.ok ? 1200 : 0),
    ]);
    const singlePassOnnxFields = toOnnxPageFields(singlePassOnnxOutcome);
    const singlePassNativeOcrFields = toNativeOcrPageFields(singlePassNativeOcrOutcome);

    if (!pageStillExists()) return;

    if (!result.ok) {
      updatePageById(pageId, (page) => ({
        ...page,
        status: 'error',
        streamingLayout: false,
        ...singlePassOnnxFields,
        ...singlePassNativeOcrFields,
        errorStage: 'recognize',
        errorMessage: result.error,
        rawVlmOutput: result.rawText,
      }));
      return;
    }

    const wrappedSinglePass = result.questions.map((q) => ({
      raw: q,
      bbox: q.question_bbox,
      figureBBoxes: q.figures.map((f) => f.bbox),
      isMarked: Boolean(q.is_marked),
    }));
    const fusedSinglePass =
      singlePassOnnxOutcome.status === 'fused' && singlePassOnnxOutcome.result.blocks.length
        ? fuseQuestionsWithOnnxLayout(wrappedSinglePass, singlePassOnnxOutcome.result.blocks)
        : wrappedSinglePass;
    const ocrMergedSinglePass = mergePureDiagramWithSubQuestions(
      fusedSinglePass,
      singlePassNativeOcrOutcome.supported ? singlePassNativeOcrOutcome.lines : undefined,
    );
    const refinedSinglePassRaw = refineDetectedQuestions(ocrMergedSinglePass, pageInkMask);
    const snappedSinglePass = singlePassNativeOcrOutcome.supported
      ? snapQuestionNumbersWithNativeOcr(refinedSinglePassRaw, singlePassNativeOcrOutcome.lines)
      : refinedSinglePassRaw;
    const refinedSinglePass = snappedSinglePass.map((wrapped) => ({
      ...wrapped.raw,
      question_bbox: wrapped.bbox,
      figures: wrapped.raw.figures.map((fig, figIdx) => ({
        ...fig,
        bbox: wrapped.figureBBoxes?.[figIdx] ?? fig.bbox,
      })),
    }));

    const hasAnyMarked = refinedSinglePass.some((q) => Boolean(q.is_marked));
    const drafts = refinedSinglePass.map((item) =>
      toDraftQuestion(item, hasAnyMarked ? Boolean(item.is_marked) : true),
    );
    const firstSelected = drafts.find((d) => d.selected) ?? drafts[0] ?? null;

    updatePageById(pageId, (page) => ({
      ...page,
      status: 'ready',
      pipelineMode: 'single_pass',
      streamingLayout: false,
      streamedCount: drafts.length,
      layoutDurationMs: result.durationMs,
      ocrDurationMs: undefined,
      ...singlePassOnnxFields,
      ...singlePassNativeOcrFields,
      questions: drafts,
      selectedQuestionId: firstSelected?.tempId ?? null,
      errorStage: null,
      errorMessage: null,
      recognizedEmptyHint: drafts.length === 0,
      rawVlmOutput: drafts.length === 0 ? result.rawText : '',
      saved: false,
      savedIds: [],
    }));
  } catch (err) {
    if (!pageStillExists()) return;
    if (pageAbortControllers.get(pageId) === controller) {
      abortSingleRecForPage(pageId);
    }
    const message =
      err instanceof Error ? err.message : t('captureStore.recognizeFailed');
    updatePageById(pageId, (page) => ({
      ...page,
      status: 'error',
      streamingLayout: false,
      errorStage: page.normalizedImage ? 'recognize' : 'normalize',
      errorMessage: message,
      questions: page.questions.map((q) =>
        q.recognizing || q.ocrStatus === 'recognizing'
          ? {
              ...q,
              recognizing: false,
              ocrStatus: q.markdownContent.trim()
                ? 'done'
                : q.ocrStatus === 'error'
                  ? 'error'
                  : 'idle',
            }
          : q,
      ),
    }));
  } finally {
    controller.signal.removeEventListener('abort', onParentAbortForOnnx);
    controller.signal.removeEventListener('abort', onParentAbortForNativeOcr);
    onnxController.abort();
    nativeOcrController.abort();
    const isOwner = pageAbortControllers.get(pageId) === controller;
    if (isOwner) {
      pageAbortControllers.delete(pageId);
      inFlightPageIds.delete(pageId);
    }
    pumpQueue();
  }
}

export function clearCaptureSaveError(): void {
  if (state.saveError === null) return;
  setState({ saveError: null });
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
    fileName: file.name || t('captureStore.clipboardImage'),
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
    streamingLayout: false,
    streamedCount: 0,
    saved: false,
    savedIds: [],
    layoutDurationMs: undefined,
    ocrDurationMs: undefined,
    nativeOcrLines: undefined,
    nativeOcrEngine: undefined,
    nativeOcrDurationMs: undefined,
    errorStage: null,
    errorMessage: null,
    rawVlmOutput: '',
    recognizedEmptyHint: false,
    questions: page.questions.map((q) =>
      q.recognizing || q.ocrStatus === 'recognizing'
        ? {
            ...q,
            recognizing: false,
            ocrStatus: q.markdownContent.trim() ? 'done' : 'idle',
          }
        : q,
    ),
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
  abortSingleRecForPage(pageId);
  inFlightPageIds.delete(pageId);

  updatePageById(pageId, (page) => {
    const nextQuestions = page.questions.map((q) => {
      const hasText = Boolean(q.markdownContent.trim());
      if (!hasText && q.renderMode !== 'crop_only') {
        return {
          ...q,
          renderMode: 'crop_only' as const,
          recognizing: false,
          ocrStatus: 'idle' as const,
        };
      }
      if (q.recognizing) {
        return {
          ...q,
          recognizing: false,
          ocrStatus: hasText ? ('done' as const) : ('idle' as const),
        };
      }
      return q;
    });

    return {
      ...page,
      status: page.normalizedImage ? 'ready' : 'error',
      streamingLayout: false,
      errorStage: page.normalizedImage ? null : 'normalize',
      errorMessage: page.normalizedImage ? null : t('captureStore.cancelledNormalize'),
      selectedQuestionId:
        page.selectedQuestionId ?? nextQuestions[0]?.tempId ?? null,
      questions: nextQuestions,
    };
  });
  syncCaptureNativeSession({ suppressAlertIfEnded: true });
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
  nativeCaptureSession.trackedPageIds.delete(pageId);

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
    clearNativeTabTopBarCache(0);
    void clearCaptureDraftMetadata();
  }

  const nextUndo =
    state.lastMergeUndo &&
    state.lastMergeUndo.affectedPages.some((p) => p.pageId === pageId)
      ? null
      : state.lastMergeUndo;

  setState({
    pages: nextPages,
    activePageId: nextActiveId,
    lastMergeUndo: nextUndo,
    ...(nextPages.length === 0 ? { saveError: null, saveNotice: null } : {}),
  });

  syncCaptureNativeSession({ suppressAlertIfEnded: true });
  pumpQueue();
}

export function resetAllCapturePages(): void {
  if (state.saving) return;
  void haptics.impactLight();
  pageAbortControllers.forEach((controller) => controller.abort());
  pageAbortControllers.clear();
  singleRecControllers.forEach((controller) => controller.abort());
  singleRecControllers.clear();
  pendingOcrQueue.length = 0;
  inFlightOcrKeys.clear();
  pageOcrBatchStartedAt.clear();
  inFlightPageIds.clear();
  state.pages.forEach((page) => safeRevokeUrl(page.thumbnailUrl));
  evictDecodedSource();
  apiKeyPromptedOnce = false;
  clearNativeTabTopBarCache(0);
  void clearCaptureDraftMetadata();

  setState({
    pages: [],
    activePageId: null,
    saveError: null,
    saveNotice: null,
    lastMergeUndo: null,
  });
  syncCaptureNativeSession({ suppressAlertIfEnded: true });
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

function isPageEditLocked(pageId: string): boolean {
  if (state.saving) return true;
  const page = state.pages.find((p) => p.id === pageId);
  return Boolean(page?.saved || page?.streamingLayout);
}

function sameBBox(a: BBox, b: BBox): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export function addManualQuestionToPage(pageId: string, bbox: BBox): void {
  if (isPageEditLocked(pageId)) return;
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
    markReason: t('captureStore.manualSelection'),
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

/**
 * 定位页「手拉直出」快捷模式：拖出新题框松手即只选中该框并立即触发二阶段单题 OCR。
 */
export function addDirectOcrQuestionToPage(pageId: string, bbox: BBox): void {
  if (isPageEditLocked(pageId)) return;
  const page = state.pages.find((p) => p.id === pageId);
  if (!page) return;
  const nextDraft: DraftQuestion = {
    tempId: generateLocalId('direct'),
    questionBBox: bbox,
    renderMode: 'hybrid',
    cropCleanMode: 'remove_red_blue',
    subject: '未分类',
    tags: [],
    markdownContent: '',
    figures: [],
    answerSpaceMm: DEFAULT_ANSWER_SPACE_MM,
    isMarked: true,
    markReason: t('captureStore.manualSelection'),
    selected: true,
    isManual: false,
    ocrStatus: 'idle',
    recognizing: false,
    recognizeError: null,
  };
  void haptics.impactLight();
  updatePageQuestions(pageId, (prev) => ({
    questions: [...prev, nextDraft],
    selectedQuestionId: nextDraft.tempId,
    recognizedEmptyHint: false,
  }));
  if (page.normalizedImage) {
    if (page.pipelineMode === 'two_stage') {
      enqueueOcrTasksForPage(pageId, [nextDraft.tempId]);
    } else {
      void reRecognizeQuestionInPage(pageId, nextDraft.tempId);
    }
  }
}

function isFigureInsideQuestionBBox(figBBox: BBox, qBBox: BBox): boolean {
  const fy1 = Math.min(figBBox[0], figBBox[2]);
  const fx1 = Math.min(figBBox[1], figBBox[3]);
  const fy2 = Math.max(figBBox[0], figBBox[2]);
  const fx2 = Math.max(figBBox[1], figBBox[3]);

  const qy1 = Math.min(qBBox[0], qBBox[2]);
  const qx1 = Math.min(qBBox[1], qBBox[3]);
  const qy2 = Math.max(qBBox[0], qBBox[2]);
  const qx2 = Math.max(qBBox[1], qBBox[3]);

  const interW = Math.max(0, Math.min(fx2, qx2) - Math.max(fx1, qx1));
  const interH = Math.max(0, Math.min(fy2, qy2) - Math.max(fy1, qy1));
  const interArea = interW * interH;
  if (interArea <= 0) return false;

  const figArea = Math.max(1, (fy2 - fy1) * (fx2 - fx1));
  return interArea / figArea >= 0.5;
}

function stripPrunedFigurePlaceholders(
  markdownContent: string,
  removedIds: readonly string[],
): string {
  if (!markdownContent || removedIds.length === 0) return markdownContent;
  let next = markdownContent;
  for (const rawId of removedIds) {
    const cleanId = rawId.trim();
    if (!cleanId) continue;
    const escaped = cleanId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    next = next.replace(new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'), '');
  }
  return next.replace(/\n{3,}/g, '\n\n').trim();
}

export function updateQuestionBBoxInPage(pageId: string, tempId: string, bbox: BBox): void {
  if (isPageEditLocked(pageId)) return;
  const pageBefore = state.pages.find((p) => p.id === pageId);
  const qBefore = pageBefore?.questions.find((q) => q.tempId === tempId);
  if (!qBefore || sameBBox(qBefore.questionBBox, bbox)) return;

  const lockKey = `${pageId}:${tempId}`;
  const wasOcrActive =
    Boolean(qBefore.recognizing) ||
    qBefore.ocrStatus === 'recognizing' ||
    inFlightOcrKeys.has(lockKey) ||
    singleRecControllers.has(lockKey) ||
    pendingOcrQueue.some((t) => t.pageId === pageId && t.tempId === tempId);

  const shouldRequeueOcr =
    Boolean(pageBefore?.normalizedImage) &&
    qBefore.renderMode !== 'crop_only' &&
    qBefore.selected &&
    (wasOcrActive ||
      (pageBefore?.pipelineMode === 'two_stage' &&
        !qBefore.isManual &&
        !qBefore.markdownContent.trim()));

  if (wasOcrActive) {
    cancelQuestionOcr(pageId, tempId, { deferSessionSync: shouldRequeueOcr });
  }

  updatePageQuestions(pageId, (prev) => ({
    questions: prev.map((q) => {
      if (q.tempId !== tempId) return q;
      const keptFigures = q.figures.filter((fig) =>
        isFigureInsideQuestionBBox(fig.bbox, bbox),
      );
      const keptSet = new Set(keptFigures.map((fig) => fig.id));
      const removedIds = q.figures
        .filter((fig) => !keptSet.has(fig.id))
        .map((fig) => fig.id);
      const nextMarkdown =
        removedIds.length > 0
          ? stripPrunedFigurePlaceholders(q.markdownContent, removedIds)
          : q.markdownContent;

      return {
        ...q,
        questionBBox: bbox,
        customCropBlob: undefined,
        figures: keptFigures,
        markdownContent: nextMarkdown,
        ...(wasOcrActive
          ? {
              recognizing: false,
              ocrStatus: nextMarkdown.trim() ? 'done' : 'idle',
              recognizeError: null,
            }
          : {}),
      };
    }),
  }));

  if (shouldRequeueOcr) {
    enqueueOcrTasksForPage(pageId, [tempId]);
  }
}

function cancelQuestionOcr(
  pageId: string,
  tempId: string,
  options?: { deferSessionSync?: boolean },
): void {
  removePendingOcrForQuestion(pageId, tempId);
  const lockKey = `${pageId}:${tempId}`;
  const existingController = singleRecControllers.get(lockKey);
  if (existingController) {
    existingController.abort();
    singleRecControllers.delete(lockKey);
  }
  const wasInFlight = inFlightOcrKeys.delete(lockKey);
  checkPageOcrBatchSettled(pageId);
  if (!options?.deferSessionSync) {
    syncCaptureNativeSession({ suppressAlertIfEnded: true });
  }
  if (wasInFlight) {
    pumpOcrQueue();
  }
}

export function deleteQuestionFromPage(pageId: string, tempId: string): void {
  if (isPageEditLocked(pageId)) return;
  cancelQuestionOcr(pageId, tempId);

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

/**
 * 定位页一键合并同页已勾选的碎框（>= 2 道题），合并后自动对联合大框发起一次干净的阶段二单题 OCR，并记录可逆快照。
 */
export function mergeSelectedQuestionsInPage(pageId: string): boolean {
  if (isPageEditLocked(pageId)) return false;
  const page = state.pages.find((p) => p.id === pageId);
  if (!page) return false;

  const result = mergeSelectedQuestionsOnPagePure(page.questions);
  if (!result) return false;

  const undoSnapshot: CaptureMergeUndoSnapshot = {
    kind: 'selected_boxes',
    summaryCount: result.removedTempIds.length,
    mergedTargetPageId: pageId,
    mergedTargetTempId: result.mergedQuestion.tempId,
    previousActivePageId: state.activePageId,
    affectedPages: [
      {
        pageId: page.id,
        questions: page.questions,
        selectedQuestionId: page.selectedQuestionId,
        recognizedEmptyHint: page.recognizedEmptyHint,
      },
    ],
  };

  for (const tempId of result.removedTempIds) {
    cancelQuestionOcr(pageId, tempId, { deferSessionSync: true });
  }

  void haptics.notifySuccess();
  setState({
    lastMergeUndo: undoSnapshot,
    pages: state.pages.map((p) =>
      p.id === pageId
        ? {
            ...p,
            questions: result.nextQuestions,
            selectedQuestionId: result.mergedQuestion.tempId,
            recognizedEmptyHint: false,
          }
        : p,
    ),
  });

  if (page.normalizedImage) {
    if (page.pipelineMode === 'two_stage') {
      enqueueOcrTasksForPage(pageId, [result.mergedQuestion.tempId]);
    } else {
      void reRecognizeQuestionInPage(pageId, result.mergedQuestion.tempId);
    }
  } else {
    syncCaptureNativeSession();
  }
  return true;
}

/**
 * 将当前题并入上一题（同页上一题；若为当前页首题，则跨页并入前一个未保存就绪页的最后一题），并记录可逆快照。
 */
export function mergeQuestionIntoPrevious(pageId: string, tempId: string): boolean {
  if (isPageEditLocked(pageId)) return false;
  const pageIdx = state.pages.findIndex((p) => p.id === pageId);
  if (pageIdx === -1) return false;
  const sourcePage = state.pages[pageIdx];
  const qIdx = sourcePage.questions.findIndex((q) => q.tempId === tempId);
  if (qIdx === -1) return false;

  const nextQ = sourcePage.questions[qIdx];
  if (nextQ.recognizing) return false;

  let targetPageIdx = pageIdx;
  let targetQIdx = qIdx - 1;
  let isCrossPage = false;

  if (qIdx === 0) {
    targetPageIdx = -1;
    for (let i = pageIdx - 1; i >= 0; i -= 1) {
      const candidate = state.pages[i];
      if (
        candidate.status === 'ready' &&
        !candidate.saved &&
        !candidate.streamingLayout &&
        candidate.questions.length > 0
      ) {
        targetPageIdx = i;
        targetQIdx = candidate.questions.length - 1;
        isCrossPage = true;
        break;
      }
    }
  }

  if (targetPageIdx === -1 || targetQIdx < 0) return false;
  const targetPage = state.pages[targetPageIdx];
  if (isCrossPage && isPageEditLocked(targetPage.id)) return false;
  const prevQ = targetPage.questions[targetQIdx];
  if (!prevQ || prevQ.recognizing) return false;

  cancelQuestionOcr(sourcePage.id, nextQ.tempId, { deferSessionSync: true });

  const undoSnapshot: CaptureMergeUndoSnapshot = {
    kind: isCrossPage ? 'adjacent_cross_page' : 'adjacent_same_page',
    mergedTargetPageId: targetPage.id,
    mergedTargetTempId: prevQ.tempId,
    previousActivePageId: state.activePageId,
    affectedPages: isCrossPage
      ? [
          {
            pageId: targetPage.id,
            questions: targetPage.questions,
            selectedQuestionId: targetPage.selectedQuestionId,
            recognizedEmptyHint: targetPage.recognizedEmptyHint,
          },
          {
            pageId: sourcePage.id,
            questions: sourcePage.questions,
            selectedQuestionId: sourcePage.selectedQuestionId,
            recognizedEmptyHint: sourcePage.recognizedEmptyHint,
          },
        ]
      : [
          {
            pageId: sourcePage.id,
            questions: sourcePage.questions,
            selectedQuestionId: sourcePage.selectedQuestionId,
            recognizedEmptyHint: sourcePage.recognizedEmptyHint,
          },
        ],
  };

  const mergedQ = mergeAdjacentQuestions(
    prevQ,
    nextQ,
    isCrossPage
      ? {
          nextSourceImageBlob: sourcePage.normalizedImage?.blob,
          nextOnnxLayoutBlocks: sourcePage.onnxLayoutBlocks,
          nextNativeOcrLines: sourcePage.nativeOcrLines,
        }
      : undefined,
  );

  void haptics.notifySuccess();
  const nextPages = state.pages.map((p) => {
    if (!isCrossPage && p.id === sourcePage.id) {
      const nextQuestions = p.questions
        .filter((item) => item.tempId !== nextQ.tempId)
        .map((item) => (item.tempId === prevQ.tempId ? mergedQ : item));
      return {
        ...p,
        questions: nextQuestions,
        selectedQuestionId: mergedQ.tempId,
      };
    }
    if (isCrossPage && p.id === targetPage.id) {
      return {
        ...p,
        questions: p.questions.map((item) =>
          item.tempId === prevQ.tempId ? mergedQ : item,
        ),
        selectedQuestionId: mergedQ.tempId,
      };
    }
    if (isCrossPage && p.id === sourcePage.id) {
      const remaining = p.questions.filter((item) => item.tempId !== nextQ.tempId);
      return {
        ...p,
        questions: remaining,
        selectedQuestionId: remaining[0]?.tempId ?? null,
      };
    }
    return p;
  });

  setState({
    pages: nextPages,
    activePageId: targetPage.id,
    lastMergeUndo: undoSnapshot,
  });
  syncCaptureNativeSession();
  return true;
}

export function undoLastQuestionMerge(): boolean {
  const snapshot = state.lastMergeUndo;
  if (!snapshot || state.saving) return false;
  const affectedIds = snapshot.affectedPages.map((p) => p.pageId);
  const allAffectedValid = affectedIds.every((id) => {
    const target = state.pages.find((p) => p.id === id);
    return Boolean(target && !target.saved && !isPageEditLocked(id));
  });
  if (!allAffectedValid) {
    setState({ lastMergeUndo: null });
    return false;
  }
  cancelQuestionOcr(snapshot.mergedTargetPageId, snapshot.mergedTargetTempId, {
    deferSessionSync: true,
  });
  void haptics.impactLight();
  const rawRestoredPages = restoreMergeUndoSnapshot(state.pages, snapshot);
  const restoredPages = rawRestoredPages.map((page) => {
    if (!affectedIds.includes(page.id)) return page;
    return {
      ...page,
      questions: page.questions.map((q) => {
        const key = `${page.id}:${q.tempId}`;
        const isActive =
          singleRecControllers.has(key) ||
          inFlightOcrKeys.has(key) ||
          pendingOcrQueue.some((item) => item.pageId === page.id && item.tempId === q.tempId);
        if (q.recognizing && !isActive) {
          return {
            ...q,
            recognizing: false,
            ocrStatus: q.markdownContent.trim()
              ? ('done' as const)
              : q.renderMode === 'hybrid'
                ? ('idle' as const)
                : ('done' as const),
          };
        }
        return q;
      }),
    };
  });
  const nextActiveId =
    snapshot.previousActivePageId &&
    restoredPages.some((p) => p.id === snapshot.previousActivePageId)
      ? snapshot.previousActivePageId
      : state.activePageId;
  setState({
    pages: restoredPages,
    activePageId: nextActiveId,
    lastMergeUndo: null,
  });
  for (const page of restoredPages) {
    if (!affectedIds.includes(page.id)) continue;
    for (const q of page.questions) {
      if (q.selected && q.renderMode === 'hybrid' && q.ocrStatus === 'idle' && !q.recognizing) {
        enqueueOcrTasksForPage(page.id, [q.tempId]);
      }
    }
  }
  syncCaptureNativeSession();
  return true;
}

export function dismissLastMergeUndo(): void {
  if (!state.lastMergeUndo) return;
  setState({ lastMergeUndo: null });
}

export function addFigureToQuestion(
  pageId: string,
  questionTempId: string,
  bbox: BBox,
): void {
  if (isPageEditLocked(pageId)) return;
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
  if (isPageEditLocked(pageId)) return;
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
  if (isPageEditLocked(pageId)) return;
  const page = state.pages.find((p) => p.id === pageId);
  if (!page) return;
  const target = page.questions.find((q) => q.tempId === questionTempId);
  if (!target) return;
  const figIndex = target.figures.findIndex((fig) => fig.id === figureId);
  if (figIndex < 0) return;

  const removed = removeFigureFromQuestion(target, figIndex);
  if (!removed) return;

  const undoSnapshot: CaptureMergeUndoSnapshot = {
    kind: 'remove_figure',
    mergedTargetPageId: pageId,
    mergedTargetTempId: questionTempId,
    previousActivePageId: state.activePageId,
    affectedPages: [
      {
        pageId,
        questions: page.questions,
        selectedQuestionId: page.selectedQuestionId,
        recognizedEmptyHint: page.recognizedEmptyHint,
      },
    ],
  };

  void haptics.impactLight();
  setState({
    lastMergeUndo: undoSnapshot,
    pages: state.pages.map((p) =>
      p.id === pageId
        ? {
            ...p,
            questions: p.questions.map((q) =>
              q.tempId === questionTempId ? removed.nextQuestion : q,
            ),
          }
        : p,
    ),
  });
}

export function setQuestionRenderModeInPage(
  pageId: string,
  tempId: string,
  renderMode: 'hybrid' | 'crop_only',
): void {
  if (isPageEditLocked(pageId)) return;
  if (renderMode === 'crop_only') {
    cancelQuestionOcr(pageId, tempId);
    updatePageQuestions(pageId, (prev) => ({
      questions: prev.map((q) =>
        q.tempId === tempId
          ? {
              ...q,
              renderMode: 'crop_only',
              recognizing: false,
              ocrStatus: q.markdownContent.trim() ? 'done' : 'idle',
            }
          : q,
      ),
    }));
    return;
  }

  updatePageQuestions(pageId, (prev) => ({
    questions: prev.map((q) => (q.tempId === tempId ? { ...q, renderMode: 'hybrid' } : q)),
  }));

  const page = state.pages.find((p) => p.id === pageId);
  const q = page?.questions.find((item) => item.tempId === tempId);
  if (
    page?.pipelineMode === 'two_stage' &&
    q &&
    q.selected &&
    !q.isManual &&
    !q.markdownContent.trim() &&
    (q.ocrStatus === 'idle' || q.ocrStatus === undefined)
  ) {
    enqueueOcrTasksForPage(pageId, [tempId]);
  }
}

export function selectQuestionInPage(pageId: string, tempId: string): void {
  const page = state.pages.find((p) => p.id === pageId);
  if (!page || page.streamingLayout) return;
  updatePageById(pageId, (curr) => ({
    ...curr,
    selectedQuestionId: tempId,
  }));
}

/**
 * 切换单道题的存入勾选状态（并支持联动聚焦；两段式下勾选未识字题目自动静默补做阶段二识字，取消勾选尚无正文的在途识字题立即中止止损）
 */
export function toggleQuestionSelectedInPage(pageId: string, tempId: string): void {
  if (isPageEditLocked(pageId)) return;
  void haptics.selection();

  let shouldTriggerOcr = false;
  let shouldCancelOcr = false;
  updatePageById(pageId, (page) => ({
    ...page,
    selectedQuestionId: tempId,
    questions: page.questions.map((q) => {
      if (q.tempId !== tempId) return q;
      const nextSelected = !q.selected;
      if (
        nextSelected &&
        page.pipelineMode === 'two_stage' &&
        q.renderMode !== 'crop_only' &&
        !q.isManual &&
        !q.markdownContent.trim() &&
        (q.ocrStatus === 'idle' || q.ocrStatus === undefined)
      ) {
        shouldTriggerOcr = true;
      } else if (
        !nextSelected &&
        !q.markdownContent.trim() &&
        (q.recognizing || q.ocrStatus === 'recognizing')
      ) {
        shouldCancelOcr = true;
        return {
          ...q,
          selected: false,
          recognizing: false,
          ocrStatus: 'idle',
        };
      }
      return { ...q, selected: nextSelected };
    }),
  }));

  if (shouldCancelOcr) {
    cancelQuestionOcr(pageId, tempId);
  } else if (shouldTriggerOcr) {
    enqueueOcrTasksForPage(pageId, [tempId]);
  }
}

/**
 * 一键仅选中本页检测到的手写圈画/错题标记题目（若无标记题则返回 markedCount=0 且不清空当前选择）
 */
export function selectOnlyMarkedQuestionsInPage(
  pageId: string,
): { markedCount: number; totalCount: number } {
  const page = state.pages.find((p) => p.id === pageId);
  if (!page || isPageEditLocked(pageId)) {
    return { markedCount: 0, totalCount: 0 };
  }
  const markedQuestions = page.questions.filter((q) => q.isMarked);
  if (markedQuestions.length === 0) {
    void haptics.notifyWarning();
    return { markedCount: 0, totalCount: page.questions.length };
  }

  void haptics.selection();
  const toCancelIds: string[] = [];
  updatePageById(pageId, (curr) => ({
    ...curr,
    selectedQuestionId: markedQuestions[0]?.tempId ?? curr.selectedQuestionId,
    questions: curr.questions.map((q) => {
      if (!q.isMarked && !q.markdownContent.trim() && (q.recognizing || q.ocrStatus === 'recognizing')) {
        toCancelIds.push(q.tempId);
        return {
          ...q,
          selected: false,
          recognizing: false,
          ocrStatus: 'idle',
        };
      }
      return {
        ...q,
        selected: q.isMarked,
      };
    }),
  }));

  for (const tempId of toCancelIds) {
    cancelQuestionOcr(pageId, tempId);
  }

  if (page.pipelineMode === 'two_stage') {
    const needOcrIds = markedQuestions
      .filter(
        (q) =>
          q.renderMode !== 'crop_only' &&
          !q.isManual &&
          !q.markdownContent.trim() &&
          (q.ocrStatus === 'idle' || q.ocrStatus === undefined),
      )
      .map((q) => q.tempId);
    if (needOcrIds.length > 0) {
      enqueueOcrTasksForPage(pageId, needOcrIds);
    }
  }

  return { markedCount: markedQuestions.length, totalCount: page.questions.length };
}

/**
 * 一键全选或清空本页全部题目的存入勾选状态（全选时触发阶段二并发识字；清空时立即取消尚无正文的在途 OCR 停止烧 Token）
 */
export function setAllQuestionsSelectedInPage(pageId: string, selected: boolean): void {
  if (isPageEditLocked(pageId)) return;
  void haptics.selection();

  const toCancelIds: string[] = [];
  updatePageById(pageId, (page) => ({
    ...page,
    questions: page.questions.map((q) => {
      if (!selected && !q.markdownContent.trim() && (q.recognizing || q.ocrStatus === 'recognizing')) {
        toCancelIds.push(q.tempId);
        return {
          ...q,
          selected: false,
          recognizing: false,
          ocrStatus: 'idle',
        };
      }
      return q.selected === selected ? q : { ...q, selected };
    }),
  }));

  for (const tempId of toCancelIds) {
    cancelQuestionOcr(pageId, tempId);
  }

  if (selected) {
    const page = state.pages.find((p) => p.id === pageId);
    if (page?.pipelineMode === 'two_stage') {
      const needOcrIds = page.questions
        .filter(
          (q) =>
            q.selected &&
            q.renderMode !== 'crop_only' &&
            !q.isManual &&
            !q.markdownContent.trim() &&
            (q.ocrStatus === 'idle' || q.ocrStatus === undefined),
        )
        .map((q) => q.tempId);
      if (needOcrIds.length > 0) {
        enqueueOcrTasksForPage(pageId, needOcrIds);
      }
    }
  }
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
  if (isPageEditLocked(pageId)) return;
  const beforePage = state.pages.find((p) => p.id === pageId);
  const beforeQ = beforePage?.questions.find((q) => q.tempId === tempId);

  applyQuestionPatch(pageId, tempId, updater);

  const afterPage = state.pages.find((p) => p.id === pageId);
  const afterQ = afterPage?.questions.find((q) => q.tempId === tempId);
  if (!beforeQ || !afterQ || beforeQ.renderMode === afterQ.renderMode) return;

  if (afterQ.renderMode === 'crop_only') {
    cancelQuestionOcr(pageId, tempId);
    applyQuestionPatch(pageId, tempId, (q) => ({
      ...q,
      recognizing: false,
      ocrStatus: q.markdownContent.trim() ? 'done' : 'idle',
    }));
  } else if (
    afterPage?.pipelineMode === 'two_stage' &&
    afterQ.selected &&
    !afterQ.isManual &&
    !afterQ.markdownContent.trim() &&
    (afterQ.ocrStatus === 'idle' || afterQ.ocrStatus === undefined)
  ) {
    enqueueOcrTasksForPage(pageId, [tempId]);
  }
}

/**
 * 单题裁剪高精度 OCR 核心执行器（同时服务阶段二 3 并发队列与手动「AI 识别此题」）
 */
async function runSingleQuestionOcr(
  pageId: string,
  tempId: string,
  isStage2Batch: boolean,
): Promise<void> {
  const lockKey = `${pageId}:${tempId}`;
  if (singleRecControllers.has(lockKey)) {
    if (isStage2Batch) {
      inFlightOcrKeys.delete(lockKey);
      checkPageOcrBatchSettled(pageId);
      pumpOcrQueue();
    }
    return;
  }

  const pageSnapshot = state.pages.find((p) => p.id === pageId);
  const target = pageSnapshot?.questions.find((q) => q.tempId === tempId);
  if (!pageSnapshot?.normalizedImage || !target || pageSnapshot.saved) {
    if (isStage2Batch) {
      inFlightOcrKeys.delete(lockKey);
      checkPageOcrBatchSettled(pageId);
      pumpOcrQueue();
    }
    return;
  }

  const startBBox: BBox = [...target.questionBBox] as BBox;
  const controller = new AbortController();
  singleRecControllers.set(lockKey, controller);

  const stillAlive = () => {
    if (controller.signal.aborted) return false;
    if (singleRecControllers.get(lockKey) !== controller) return false;
    const currPage = state.pages.find((p) => p.id === pageId);
    if (!currPage || currPage.saved) return false;
    const currQ = currPage.questions.find((q) => q.tempId === tempId);
    if (!currQ) return false;
    // 校验题框未被用户拖动修改；阶段二自动流式批处理允许端侧 ONNX 微调（IoU >= 0.92）而不丢弃结果
    return (
      sameBBox(currQ.questionBBox, startBBox) ||
      (isStage2Batch && computeBBoxIoU(currQ.questionBBox, startBBox) >= 0.92)
    );
  };

  applyQuestionPatch(pageId, tempId, (q) => ({
    ...q,
    ocrStatus: 'recognizing',
    recognizing: true,
    recognizeError: null,
    recognizeRawOutput: undefined,
  }));
  syncCaptureNativeSession();

  try {
    const cfg = isStage2Batch && state.vlmConfig?.apiKey?.trim()
      ? state.vlmConfig
      : await refreshCaptureVlmConfig();
    const adv = state.advancedConfig;
    if (!stillAlive()) return;

    if (!cfg.apiKey?.trim()) {
      applyQuestionPatch(pageId, tempId, (q) => ({
        ...q,
        ocrStatus: q.markdownContent.trim() ? 'done' : 'idle',
        recognizing: false,
      }));
      syncCaptureNativeSession({ markMissingApiKey: true });
      if (!isStage2Batch) {
        setState({ apiKeyDialog: { open: true, reason: 'recognize' } });
      }
      return;
    }

    // 从本地 2048 高清原图裁剪单题并补充约 1.8% 四周安全留白，防止紧贴右边界的短化学产物（如 → Ag）被裁丢
    const ocrCropBBox = expandQuestionBBoxForOcr(startBBox, 18, 14);
    const croppedBlob = await cropAndCleanBBox(
      pageSnapshot.normalizedImage.blob,
      ocrCropBBox,
      'original',
    );
    if (!stillAlive()) return;

    const preparedCrop = await prepareVlmImageDataUrl(croppedBlob, adv.vlmImageQuality);
    if (!stillAlive()) return;

    const latestPageForPrompt = state.pages.find((p) => p.id === pageId);
    const latestQuestionForPrompt = latestPageForPrompt?.questions.find((q) => q.tempId === tempId);
    const existingFiguresForPrompt = isStage2Batch
      ? (latestQuestionForPrompt?.figures ?? target.figures).map((fig) => ({
          id: fig.id,
          bbox: [...fig.bbox] as BBox,
        }))
      : undefined;

    const result = await recognizeSingleQuestionCrop(
      preparedCrop.dataUrl,
      ocrCropBBox,
      cfg,
      controller.signal,
      { width: preparedCrop.width, height: preparedCrop.height },
      {
        thinkingMode: adv.vlmThinkingMode,
        imageSizeKb: preparedCrop.sizeKb,
        ...(existingFiguresForPrompt && existingFiguresForPrompt.length > 0
          ? { existingFigures: existingFiguresForPrompt }
          : {}),
      },
    );

    if (!stillAlive()) return;

    if (!result.ok) {
      if (!isStage2Batch) {
        void haptics.notifyWarning();
      }
      applyQuestionPatch(pageId, tempId, (q) => ({
        ...q,
        ocrStatus: 'error',
        recognizing: false,
        recognizeError: result.error,
        recognizeRawOutput: result.rawText,
      }));
      return;
    }

    const recognized = result.questions[0];
    if (!isStage2Batch) {
      void haptics.notifySuccess();
    }
    applyQuestionPatch(pageId, tempId, (q) => {
      if (
        !sameBBox(q.questionBBox, startBBox) &&
        !(isStage2Batch && computeBBoxIoU(q.questionBBox, startBBox) >= 0.92)
      ) {
        return q;
      }
      const latestPageForMerge = state.pages.find((p) => p.id === pageId);
      const onnxFigureBlocks = latestPageForMerge?.onnxLayoutBlocks?.filter(
        (b) => b.category === 'figure',
      );
      const nativeOcrLinesForMerge = latestPageForMerge?.nativeOcrLines;
      // 阶段二自动批处理：保留阶段一精准插图（仅允许受控剔除符合双重守卫的填空手写假图）并追加经假图过滤的非重叠新图；
      // 手动单题重识别（!isStage2Batch）：允许阶段二结果完整覆盖旧 q.figures（仍过滤边沿残片假图）
      const merged = mergeStage2OcrFiguresAndMarkdown(
        isStage2Batch ? q.figures : [],
        recognized.figures,
        recognized.markdown_content,
        (fig) => ({
          id: fig.id,
          bbox: fig.bbox,
          cleanMode: 'remove_red_blue' as const,
        }),
        {
          ...(isStage2Batch ? { dropFigureIds: recognized.drop_figure_ids } : {}),
          questionBBox: q.questionBBox,
          onnxFigureBlocks,
          nativeOcrLines: nativeOcrLinesForMerge,
        },
      );

      return {
        ...q,
        renderMode: isStage2Batch
          ? q.renderMode
          : merged.markdownContent.trim()
            ? 'hybrid'
            : q.renderMode,
        subject: recognized.subject || q.subject || '未分类',
        tags: recognized.tags.length > 0 ? recognized.tags : q.tags,
        markdownContent: merged.markdownContent,
        figures: merged.figures,
        ocrStatus: 'done',
        recognizing: false,
        recognizeError: null,
        recognizeRawOutput: undefined,
      };
    });

    // 若阶段二返回了单分子候选 SMILES，异步经 smiles-drawer 校验通过后才写入 figure.smiles（默认保持 'image' 原图）
    if (recognized.figure_smiles && Object.keys(recognized.figure_smiles).length > 0) {
      const candidateEntries = Object.entries(recognized.figure_smiles);
      void (async () => {
        const verified = Object.create(null) as Record<string, string>;
        for (const [figId, rawSmiles] of candidateEntries) {
          if (figId === '__proto__' || figId === 'constructor' || figId === 'prototype') continue;
          const rendered = await validateAndRenderSmilesSvg(rawSmiles);
          if (!stillAlive()) return;
          if (rendered) {
            verified[figId] = rawSmiles.trim();
          }
        }
        if (Object.keys(verified).length === 0) return;
        if (state.saving || !stillAlive()) return;
        const currPage = state.pages.find((p) => p.id === pageId);
        if (!currPage || currPage.saved) return;
        applyQuestionPatch(pageId, tempId, (q) => {
          if (
            !sameBBox(q.questionBBox, startBBox) &&
            !(isStage2Batch && computeBBoxIoU(q.questionBBox, startBBox) >= 0.92)
          ) {
            return q;
          }
          return {
            ...q,
            figures: q.figures.map((fig) =>
              Object.prototype.hasOwnProperty.call(verified, fig.id) && !fig.smiles
                ? { ...fig, smiles: verified[fig.id], renderMode: fig.renderMode ?? 'image' }
                : fig,
            ),
          };
        });
      })();
    }
  } catch (err) {
    if (!stillAlive()) return;
    if (!isStage2Batch) {
      void haptics.notifyWarning();
    }
    const msg = err instanceof Error ? err.message : t('captureStore.ocrFailed');
    applyQuestionPatch(pageId, tempId, (q) => ({
      ...q,
      ocrStatus: 'error',
      recognizing: false,
      recognizeError: msg,
    }));
  } finally {
    // 严格校验并发锁所有权，避免已被新任务取代的旧请求在 finally 中误删新任务的锁与运行态
    const isOwner = singleRecControllers.get(lockKey) === controller;
    if (isOwner) {
      singleRecControllers.delete(lockKey);
      if (
        state.pages.some(
          (p) => p.id === pageId && p.questions.some((q) => q.tempId === tempId && q.recognizing),
        )
      ) {
        applyQuestionPatch(pageId, tempId, (q) =>
          q.recognizing
            ? {
                ...q,
                recognizing: false,
                ocrStatus: q.markdownContent.trim()
                  ? 'done'
                  : q.ocrStatus === 'error'
                    ? 'error'
                    : 'idle',
              }
            : q,
        );
      }
      if (isStage2Batch) {
        inFlightOcrKeys.delete(lockKey);
      }
      checkPageOcrBatchSettled(pageId);
    }
    if (isStage2Batch) {
      pumpOcrQueue();
    } else {
      syncCaptureNativeSession();
    }
  }
}

/**
 * 单题 AI 重新识别（同步登记 AbortController 并发锁后再读配置，防双击并发重入与删题后的陈旧写回）
 */
export async function reRecognizeQuestionInPage(
  pageId: string,
  tempId: string,
): Promise<void> {
  if (isPageEditLocked(pageId)) return;
  removePendingOcrForQuestion(pageId, tempId);
  await runSingleQuestionOcr(pageId, tempId, false);
  checkPageOcrBatchSettled(pageId);
}

/**
 * 将单个页面内已勾选（selected === true）的题目裁剪净化后写入 Dexie；若中途失败自动回滚已写入的孤儿 Blob
 */
async function persistSinglePage(
  page: PageTask,
  pageLabelPrefix: string,
): Promise<string[]> {
  const selectedQuestions = page.questions.filter((q) => q.selected);
  const normalizedImage = page.normalizedImage;
  if (!normalizedImage || selectedQuestions.length === 0) {
    return [];
  }

  const now = Date.now();
  const sourceBlobKey = generateLocalId('src');
  const writtenBlobKeys: string[] = [];

  return withBlobGcSuspended(async () => {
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

    setState({
      saveProgress: t('captureStore.savingSourceImage', { prefix: pageLabelPrefix }),
    });
    await saveBlob(sourceBlobKey, normalizedImage.blob);
    writtenBlobKeys.push(sourceBlobKey);

    const questionsToSave: MistakeQuestion[] = [];
    const savedIds: string[] = [];

    for (let i = 0; i < selectedQuestions.length; i++) {
      const draft = selectedQuestions[i];
      const questionId = generateLocalId('q');
      setState({
        saveProgress: t('captureStore.savingQuestionStep', {
          prefix: pageLabelPrefix,
          current: i + 1,
          total: selectedQuestions.length,
        }),
      });

      const croppedQuestionBlob =
        draft.customCropBlob ??
        (await cropAndCleanBBox(
          normalizedImage.blob,
          draft.questionBBox,
          draft.cropCleanMode,
        ));
      const croppedQuestionBlobKey = `crop_${questionId}`;
      await saveBlob(croppedQuestionBlobKey, croppedQuestionBlob);
      writtenBlobKeys.push(croppedQuestionBlobKey);

      const savedFigures: FigureItem[] = [];
      for (const fig of draft.figures) {
        const figSourceBlob = fig.sourceImageBlob ?? normalizedImage.blob;
        const figClampBBox = fig.sourceClampBBox ?? draft.questionBBox;
        const figOnnxBlocks = fig.sourceOnnxLayoutBlocks ?? page.onnxLayoutBlocks;
        const figOcrLines = fig.sourceNativeOcrLines ?? page.nativeOcrLines;
        const onnxExclusions = figOnnxBlocks?.length
          ? buildFigureExclusionBoxes(fig.bbox, figClampBBox, figOnnxBlocks)
          : [];
        const figImageSize =
          !fig.sourceImageBlob
            ? { width: normalizedImage.width, height: normalizedImage.height }
            : undefined;
        const ocrExclusions = figOcrLines?.length
          ? buildNativeOcrTextExclusionBoxes(
              fig.bbox,
              figClampBBox,
              figOcrLines,
              figImageSize ? { imageSize: figImageSize } : undefined,
            )
          : [];
        const bottomHardStopNormY = figOcrLines?.length
          ? findSubQuestionBottomHardStopNormY(fig.bbox, figClampBBox, figOcrLines)
          : undefined;
        const exclusionBBoxes =
          onnxExclusions.length > 0 || ocrExclusions.length > 0
            ? [...onnxExclusions, ...ocrExclusions]
            : undefined;
        const onnxFigureBBoxes = figOnnxBlocks
          ?.filter((b) => b.category === 'figure')
          .map((b) => b.bbox);
        const figBlob =
          fig.customBlob ??
          (await cropAndCleanBBox(figSourceBlob, fig.bbox, fig.cleanMode, {
            inkAwarePadding: true,
            clampBoundsBBox: figClampBBox,
            ...(exclusionBBoxes && exclusionBBoxes.length > 0 ? { exclusionBBoxes } : {}),
            ...(onnxFigureBBoxes && onnxFigureBBoxes.length > 0 ? { onnxFigureBBoxes } : {}),
            ...(bottomHardStopNormY !== undefined ? { bottomHardStopNormY } : {}),
          }));
        const figBlobKey = `fig_${questionId}_${fig.id}`;
        await saveBlob(figBlobKey, figBlob);
        writtenBlobKeys.push(figBlobKey);
        savedFigures.push({
          id: fig.id,
          bbox: fig.bbox,
          cleanMode: fig.cleanMode,
          blobKey: figBlobKey,
          ...(fig.smiles ? { smiles: fig.smiles } : {}),
          ...(fig.smiles && fig.renderMode ? { renderMode: fig.renderMode } : {}),
        });
      }

      const trimmedContent = draft.markdownContent.trim();
      const effectiveRenderMode =
        draft.renderMode !== 'crop_only' && !trimmedContent
          ? 'crop_only'
          : draft.renderMode;

      questionsToSave.push({
        id: questionId,
        sourceBlobKey,
        renderMode: effectiveRenderMode,
        questionBBox: draft.questionBBox,
        croppedQuestionBlobKey,
        cropCleanMode: draft.cropCleanMode,
        markdownContent: trimmedContent,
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

    setState({
      saveProgress: t('captureStore.savingDatabase', { prefix: pageLabelPrefix }),
    });
    await db.questions.bulkPut(questionsToSave);
    return savedIds;
  } catch (err) {
    // 任一环节失败时回滚本次已写入但未关联题目的孤儿 Blob
    if (writtenBlobKeys.length > 0) {
      await db.blobs.bulkDelete(writtenBlobKeys).catch(() => undefined);
    }
    throw err;
  }
  });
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
        !activePage.streamingLayout &&
        activePage.normalizedImage &&
        hasSelectedQuestions(activePage) &&
        !activePage.saved
        ? [activePage]
        : []
      : state.pages.filter(
          (p) =>
            p.status === 'ready' &&
            !p.streamingLayout &&
            p.normalizedImage &&
            hasSelectedQuestions(p) &&
            !p.saved,
        );

  if (candidates.length === 0) return;

  // 若待保存页面中仍有已勾选的图文题正在阶段二并发识字，提示稍候（仅裁剪题不受阻塞、可秒存）
  const busyHybridCount = candidates.reduce(
    (sum, p) =>
      sum +
      p.questions.filter(
        (q) => q.selected && q.renderMode !== 'crop_only' && Boolean(q.recognizing),
      ).length,
    0,
  );
  if (busyHybridCount > 0) {
    void haptics.notifyWarning();
    setState({
      saveError: t('captureStore.saveBusyHybridError', { count: busyHybridCount }),
    });
    return;
  }

  // 兜底守卫：绝不把题干空白且未切「仅裁剪」的图文题静默写入错题本
  const emptyHybridCount = candidates.reduce(
    (sum, p) =>
      sum +
      p.questions.filter(
        (q) =>
          q.selected &&
          q.renderMode !== 'crop_only' &&
          !q.recognizing &&
          !q.markdownContent.trim(),
      ).length,
    0,
  );
  if (emptyHybridCount > 0) {
    void haptics.notifyWarning();
    setState({
      saveError: t('captureStore.saveEmptyHybridError', { count: emptyHybridCount }),
    });
    return;
  }

  void haptics.impactMedium();
  setState({ saving: true, saveError: null, saveNotice: null, saveProgress: '' });

  const newlySavedIds: string[] = [];

  try {
    for (let idx = 0; idx < candidates.length; idx++) {
      const page = candidates[idx];
      const prefix =
        candidates.length > 1
          ? t('captureStore.savingPagePrefix', {
              current: idx + 1,
              total: candidates.length,
            })
          : '';
      const ids = await persistSinglePage(page, prefix);
      newlySavedIds.push(...ids);

      updatePageById(page.id, (curr) => ({
        ...curr,
        saved: true,
        savedIds: ids,
      }));
      if (
        state.lastMergeUndo &&
        state.lastMergeUndo.affectedPages.some((p) => p.pageId === page.id)
      ) {
        setState({ lastMergeUndo: null });
      }
    }

    setState({ saving: false, saveProgress: '' });
    void haptics.notifySuccess();

    const allSessionSavedIds = state.pages.flatMap((p) => p.savedIds);
    const remainingUnsavedOrBusy = state.pages.some(
      (p) =>
        p.status === 'queued' ||
        p.status === 'normalizing' ||
        p.status === 'recognizing' ||
        Boolean(p.streamingLayout) ||
        p.status === 'error' ||
        (p.status === 'ready' && !p.saved && (hasSelectedQuestions(p) || mode === 'current')),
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
            ? t('captureStore.saveAllPartialNotice', { count: newlySavedIds.length })
            : t('captureStore.saveCurrentPartialNotice', { count: newlySavedIds.length }),
      });
    }
  } catch (err) {
    void haptics.notifyWarning();
    setState({
      saving: false,
      saveProgress: '',
      saveError:
        err instanceof Error
          ? t('captureStore.saveFailed', { error: err.message })
          : t('captureStore.saveFailedGeneric'),
    });
  }
}
