import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Eye,
  FileText,
  Folder,
  Image as ImageIcon,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { ModalShell } from '../../components/ModalShell';
import {
  db,
  FOLDER_COLOR_PRESETS,
  getBlob,
  nextUpdatedAt,
  saveBlob,
  withBlobGcSuspended,
} from '../../db';
import type { CleanMode, FigureItem, FolderItem, MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import { createVersionedBlobKey } from '../../utils/id';
import { cropAndCleanBBox } from '../../utils/imageProcessor';
import {
  observeCardOverflowingKatex,
  renderMistakeHtml,
  type FigureRenderMeta,
} from '../../utils/markdown';
import { useSmilesSvgMap } from '../../utils/smilesRenderer';
import { useI18n } from '../../i18n';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { formatFigureDisplayLabel } from '../../utils/figureLabel';
import { useIsAndroidM3 } from '../../utils/platform';

export const SUBJECT_OPTIONS = ['数学', '物理', '化学', '英语', '语文', '其他'] as const;

const ANSWER_SPACE_PRESETS = [0, 20, 40, 60, 80];
const EMPTY_FOLDERS: FolderItem[] = [];

export interface QuestionEditSheetProps {
  question: MistakeQuestion;
  onClose: () => void;
  onDeleted?: (id: string) => void;
  embedded?: boolean;
}

export function QuestionEditSheet({
  question,
  onClose,
  onDeleted,
  embedded = false,
}: QuestionEditSheetProps) {
  const { t, locale, getSubjectLabel } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const cleanModeOptions = useMemo<ReadonlyArray<{ value: CleanMode; label: string }>>(
    () => [
      { value: 'original', label: t('editSheet.cleanMode.original') },
      { value: 'remove_red_blue', label: t('editSheet.cleanMode.removeRedBlue') },
      { value: 'bw_enhance', label: t('editSheet.cleanMode.bwEnhance') },
    ],
    [t],
  );
  useHideNativeTabBar(!embedded);
  useBodyScrollLock(!embedded);
  const initialAnswerSpaceMm =
    typeof question.answerSpaceMm === 'number'
      ? Math.min(100, Math.max(0, question.answerSpaceMm))
      : 30;
  const initialCropCleanMode: CleanMode = question.cropCleanMode ?? 'remove_red_blue';
  const initialFolderId = question.folderId?.trim() || '';
  const initialTags = Array.isArray(question.tags)
    ? Array.from(new Set(question.tags.map((t) => t.trim()).filter(Boolean)))
    : [];
  const initialFigures = Array.isArray(question.figures)
    ? question.figures.map((f) => ({ ...f }))
    : [];

  // 锁定打开抽屉时的初始快照，防止后台云同步刷新 question prop 导致误判 isDirty 或静默覆盖远端修改
  const initialSnapshotRef = useRef({
    updatedAt: question.updatedAt,
    markdownContent: question.markdownContent ?? '',
    subject: question.subject || '其他',
    folderId: initialFolderId,
    tags: initialTags,
    userNote: question.userNote ?? '',
    aiAnalysis: question.aiAnalysis ?? '',
    answerSpaceMm: initialAnswerSpaceMm,
    renderMode: (question.renderMode ?? 'hybrid') as 'hybrid' | 'crop_only',
    croppedQuestionBlobKey: question.croppedQuestionBlobKey,
    cropCleanMode: initialCropCleanMode,
    figures: initialFigures,
  });

  const [markdownContent, setMarkdownContent] = useState(
    initialSnapshotRef.current.markdownContent,
  );
  const [subject, setSubject] = useState(initialSnapshotRef.current.subject);
  const [folderId, setFolderId] = useState(initialSnapshotRef.current.folderId);
  const [tags, setTags] = useState<string[]>(() => [...initialSnapshotRef.current.tags]);
  const [tagInput, setTagInput] = useState('');
  const [userNote, setUserNote] = useState(initialSnapshotRef.current.userNote);
  const [aiAnalysis, setAiAnalysis] = useState(initialSnapshotRef.current.aiAnalysis);
  const [answerSpaceMm, setAnswerSpaceMm] = useState(
    initialSnapshotRef.current.answerSpaceMm,
  );
  const [renderMode, setRenderMode] = useState<'hybrid' | 'crop_only'>(
    initialSnapshotRef.current.renderMode,
  );
  const [croppedQuestionBlobKey, setCroppedQuestionBlobKey] = useState<string | undefined>(
    initialSnapshotRef.current.croppedQuestionBlobKey,
  );
  const [cropCleanMode, setCropCleanMode] = useState<CleanMode>(
    initialSnapshotRef.current.cropCleanMode,
  );
  const [figures, setFigures] = useState<FigureItem[]>(() =>
    initialSnapshotRef.current.figures.map((f) => ({ ...f })),
  );

  // 读取未删除来源文件夹供草稿切换
  const foldersQuery = useLiveQuery(
    async () => {
      const list = await db.folders.orderBy('createdAt').toArray();
      return list.filter((f) => f.deleted !== true);
    },
    [],
    undefined as FolderItem[] | undefined,
  );
  const activeFolders = foldersQuery ?? EMPTY_FOLDERS;
  const activeFolderIdSet = useMemo(
    () => new Set(activeFolders.map((f) => f.id)),
    [activeFolders],
  );

  // 若题目引用了远端已被软删除的失效 folderId，自动回退显示「未分类」且不写回脏引用
  const snapshotFolderId = initialSnapshotRef.current.folderId;
  const initialEffectiveFolderId =
    foldersQuery !== undefined && snapshotFolderId && !activeFolderIdSet.has(snapshotFolderId)
      ? ''
      : snapshotFolderId;

  useEffect(() => {
    if (foldersQuery !== undefined && folderId && !activeFolderIdSet.has(folderId)) {
      setFolderId('');
    }
  }, [foldersQuery, folderId, activeFolderIdSet]);

  // 挂载态、同步并发锁与异步裁剪/净化序列号，防止抽屉关闭或快速连切净化模式导致内存泄漏与竞态覆盖
  const mountedRef = useRef(true);
  const cropInFlightRef = useRef(false);
  const cropReqSeqRef = useRef(0);
  const figReqSeqRef = useRef<Record<string, number>>({});

  // 草稿图片暂存在内存中（点「保存」才写入 IndexedDB，点「取消」不污染原题也不留孤儿图）
  const draftBlobsRef = useRef<Map<string, { blob: Blob; url: string }>>(new Map());
  const [draftBlobUrls, setDraftBlobUrls] = useState<Record<string, string>>({});

  const markdownTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [previewMarkdown, setPreviewMarkdown] = useState(false);
  const [previewAnalysis, setPreviewAnalysis] = useState(false);
  const [layoutOptionsOpen, setLayoutOptionsOpen] = useState(
    initialSnapshotRef.current.renderMode === 'crop_only',
  );
  const [isGeneratingCrop, setIsGeneratingCrop] = useState(false);
  const [isSwitchingMode, setIsSwitchingMode] = useState(false);
  const [processingFigId, setProcessingFigId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [remoteConflictUpdatedAt, setRemoteConflictUpdatedAt] = useState<number | null>(null);

  const isBusy = isSaving || isGeneratingCrop || isSwitchingMode || Boolean(processingFigId);

  // iOS 27 顶部下拉跟手关闭手势状态
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDraggingSheet, setIsDraggingSheet] = useState(false);
  const sheetDragRef = useRef<{
    pointerId: number;
    startY: number;
    startTime: number;
  } | null>(null);

  // 卸载时标记失效并释放所有未落盘的草稿 ObjectURL
  useEffect(() => {
    mountedRef.current = true;
    const draftMap = draftBlobsRef.current;
    return () => {
      mountedRef.current = false;
      draftMap.forEach((entry) => {
        URL.revokeObjectURL(entry.url);
      });
      draftMap.clear();
    };
  }, []);

  // 立即释放被替换或移除的草稿 ObjectURL，杜绝多次切换净化模式产生 URL 泄漏
  const revokeDraftBlob = (key?: string) => {
    if (!key) return;
    const existing = draftBlobsRef.current.get(key);
    if (!existing) return;
    URL.revokeObjectURL(existing.url);
    draftBlobsRef.current.delete(key);
    setDraftBlobUrls((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  // 注册草稿图片 Blob 及其临时预览 URL（自动撤销被替换的旧草稿 key）
  const registerDraftBlob = (key: string, blob: Blob, replaceOldKey?: string) => {
    if (replaceOldKey && replaceOldKey !== key) {
      revokeDraftBlob(replaceOldKey);
    }
    const prevEntry = draftBlobsRef.current.get(key);
    if (prevEntry) {
      URL.revokeObjectURL(prevEntry.url);
    }
    const url = URL.createObjectURL(blob);
    if (!mountedRef.current) {
      URL.revokeObjectURL(url);
      return;
    }
    draftBlobsRef.current.set(key, { blob, url });
    setDraftBlobUrls((prev) => ({ ...prev, [key]: url }));
  };

  // 收集当前编辑页需要从 IndexedDB 读取的图片 blobKey（排除已在草稿内存池中的 key）
  const persistedPreviewBlobKeys = useMemo(() => {
    const keys: string[] = [];
    if (croppedQuestionBlobKey && !draftBlobUrls[croppedQuestionBlobKey]) {
      keys.push(croppedQuestionBlobKey);
    }
    for (const fig of figures) {
      if (fig.blobKey && !draftBlobUrls[fig.blobKey]) {
        keys.push(fig.blobKey);
      }
    }
    return keys;
  }, [croppedQuestionBlobKey, figures, draftBlobUrls]);

  const persistedBlobUrlMap = useBlobUrls(persistedPreviewBlobKeys);

  // 合并已落盘 URL 与草稿预览 URL
  const resolvedBlobUrlMap = useMemo(
    () => ({ ...persistedBlobUrlMap, ...draftBlobUrls }),
    [persistedBlobUrlMap, draftBlobUrls],
  );

  const figureUrlMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const fig of figures) {
      const url = resolvedBlobUrlMap[fig.blobKey];
      if (url) {
        map[fig.id] = url;
      }
    }
    return map;
  }, [figures, resolvedBlobUrlMap]);

  const smilesSvgMap = useSmilesSvgMap(figures);

  const figureMetaMap = useMemo(() => {
    const map: Record<string, FigureRenderMeta> = {};
    figures.forEach((fig, idx) => {
      const vectorSvg =
        fig.smiles && fig.renderMode === 'vector' ? smilesSvgMap[fig.id] : undefined;
      map[fig.id] = {
        label: formatFigureDisplayLabel(idx, figures.length, t),
        ...(vectorSvg ? { vectorSvg } : {}),
      };
    });
    return map;
  }, [figures, smilesSvgMap, t]);

  const renderedMarkdownHtml = useMemo(
    () =>
      previewMarkdown
        ? renderMistakeHtml(markdownContent, figureUrlMap, figureMetaMap)
        : '',
    [previewMarkdown, markdownContent, figureUrlMap, figureMetaMap, locale],
  );

  const renderedAnalysisHtml = useMemo(
    () =>
      previewAnalysis
        ? renderMistakeHtml(aiAnalysis, figureUrlMap, figureMetaMap)
        : '',
    [previewAnalysis, aiAnalysis, figureUrlMap, figureMetaMap, locale],
  );

  const markdownPreviewRef = useRef<HTMLDivElement | null>(null);
  const analysisPreviewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!previewMarkdown || !renderedMarkdownHtml) return;
    return observeCardOverflowingKatex(markdownPreviewRef.current);
  }, [previewMarkdown, renderedMarkdownHtml]);

  useEffect(() => {
    if (!previewAnalysis || !renderedAnalysisHtml) return;
    return observeCardOverflowingKatex(analysisPreviewRef.current);
  }, [previewAnalysis, renderedAnalysisHtml]);

  // 对比当前草稿与打开抽屉时的初始快照，判断是否有未保存的改动（不受后台云同步刷新 prop 干扰）
  const isDirty = useMemo(() => {
    const snap = initialSnapshotRef.current;
    if (markdownContent !== snap.markdownContent) return true;
    if (subject !== snap.subject) return true;
    if (folderId !== initialEffectiveFolderId) return true;
    if (userNote !== snap.userNote) return true;
    if (aiAnalysis !== snap.aiAnalysis) return true;
    if (answerSpaceMm !== snap.answerSpaceMm) return true;
    if (renderMode !== snap.renderMode) return true;
    if (renderMode === 'crop_only') {
      if (croppedQuestionBlobKey !== snap.croppedQuestionBlobKey) return true;
      if (cropCleanMode !== snap.cropCleanMode) return true;
    }
    if (tagInput.trim().length > 0) return true;

    const origTags = snap.tags;
    if (tags.length !== origTags.length || tags.some((t, i) => t !== origTags[i])) {
      return true;
    }

    const origFigs = snap.figures;
    if (figures.length !== origFigs.length) return true;
    for (let i = 0; i < figures.length; i += 1) {
      const a = figures[i];
      const b = origFigs[i];
      if (
        a.id !== b.id ||
        a.cleanMode !== b.cleanMode ||
        a.blobKey !== b.blobKey ||
        (a.renderMode ?? 'image') !== (b.renderMode ?? 'image') ||
        (a.smiles ?? '') !== (b.smiles ?? '')
      ) {
        return true;
      }
    }

    return false;
  }, [
    markdownContent,
    subject,
    folderId,
    initialEffectiveFolderId,
    userNote,
    aiAnalysis,
    answerSpaceMm,
    renderMode,
    croppedQuestionBlobKey,
    cropCleanMode,
    tagInput,
    tags,
    figures,
  ]);

  // 统一关闭请求：存在繁忙任务时拦截，存在未保存改动时先弹出放弃确认
  const requestClose = () => {
    if (isBusy) return;
    if (isDirty) {
      void haptics.notifyWarning();
      setConfirmDelete(false);
      setConfirmDiscard(true);
      return;
    }
    void haptics.impactLight();
    onClose();
  };

  // Android 硬件返回键：优先收起二次确认条，再走统一关闭逻辑
  useBackHandler(true, () => {
    if (isBusy) return true;
    if (confirmDiscard) {
      setConfirmDiscard(false);
      return true;
    }
    if (confirmDelete) {
      setConfirmDelete(false);
      return true;
    }
    requestClose();
    return true;
  });

  // 顶部手势柄下拉关闭处理
  const handleHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isBusy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    sheetDragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startTime: Date.now(),
    };
    setIsDraggingSheet(true);
  };

  const handleHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const session = sheetDragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    const dy = Math.max(0, e.clientY - session.startY);
    setDragOffsetY(dy);
  };

  const handleHandlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const session = sheetDragRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const dy = Math.max(0, e.clientY - session.startY);
    const elapsed = Math.max(1, Date.now() - session.startTime);
    const velocity = dy / elapsed;

    sheetDragRef.current = null;
    setIsDraggingSheet(false);
    setDragOffsetY(0);

    if (dy > 96 || (dy > 42 && velocity > 0.45)) {
      requestClose();
    }
  };

  // 内部整题裁剪实现（要求调用方已持有 cropInFlightRef 锁）
  const runQuestionCropLocked = async (mode: CleanMode): Promise<string | null> => {
    const seq = ++cropReqSeqRef.current;
    setStatusError(null);
    setIsGeneratingCrop(true);
    try {
      const sourceBlob = await getBlob(question.sourceBlobKey);
      if (!mountedRef.current || seq !== cropReqSeqRef.current) return null;
      if (!sourceBlob) {
        setStatusError(t('editSheet.errNoSourceCrop'));
        return null;
      }

      const croppedBlob = await cropAndCleanBBox(sourceBlob, question.questionBBox, mode);
      if (!mountedRef.current || seq !== cropReqSeqRef.current) return null;
      // 每次重新生成都使用全新 blobKey（时间戳 + 随机后缀），保证增量同步能检测到并上传
      const nextKey = createVersionedBlobKey(`crop_${question.id}_${mode}`);
      const prevDraftKey =
        croppedQuestionBlobKey && draftBlobsRef.current.has(croppedQuestionBlobKey)
          ? croppedQuestionBlobKey
          : undefined;
      registerDraftBlob(nextKey, croppedBlob, prevDraftKey);

      setCroppedQuestionBlobKey(nextKey);
      setCropCleanMode(mode);
      return nextKey;
    } catch (err) {
      if (mountedRef.current && seq === cropReqSeqRef.current) {
        setStatusError(err instanceof Error ? err.message : t('editSheet.errCropFailed'));
      }
      return null;
    } finally {
      if (mountedRef.current && seq === cropReqSeqRef.current) {
        setIsGeneratingCrop(false);
      }
    }
  };

  // 生成整题裁剪图（仅写入草稿态，点击「保存修改」时才落库；带同步并发锁、卸载保护与旧草稿 URL 及时回收）
  const generateQuestionCrop = async (mode: CleanMode): Promise<string | null> => {
    if (cropInFlightRef.current || isSaving) return null;
    cropInFlightRef.current = true;
    try {
      return await runQuestionCropLocked(mode);
    } finally {
      cropInFlightRef.current = false;
    }
  };

  // 一键切换 hybrid / crop_only（草稿态，不直接写库；全程受 cropInFlightRef + isSwitchingMode 保护）
  const handleSwitchRenderMode = async (nextMode: 'hybrid' | 'crop_only') => {
    if (cropInFlightRef.current || isSaving) return;
    if (nextMode === renderMode && (nextMode === 'hybrid' || croppedQuestionBlobKey)) {
      return;
    }
    setStatusError(null);

    if (nextMode === 'hybrid') {
      setRenderMode('hybrid');
      return;
    }

    cropInFlightRef.current = true;
    setIsSwitchingMode(true);
    try {
      // 切换到 crop_only：检查草稿池或本地库是否已有有效的整题裁剪图
      const hasDraftBlob = croppedQuestionBlobKey
        ? draftBlobsRef.current.has(croppedQuestionBlobKey)
        : false;
      const existingBlob =
        !hasDraftBlob && croppedQuestionBlobKey
          ? await getBlob(croppedQuestionBlobKey)
          : undefined;
      if (!mountedRef.current) return;

      if ((hasDraftBlob || existingBlob) && croppedQuestionBlobKey) {
        setRenderMode('crop_only');
        return;
      }

      const generatedKey = await runQuestionCropLocked(cropCleanMode);
      if (generatedKey && mountedRef.current) {
        setRenderMode('crop_only');
      }
    } finally {
      cropInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSwitchingMode(false);
      }
    }
  };

  // 切换单张插图的净化模式（草稿态，点击「保存修改」时才落库；带同步并发锁、卸载保护与旧草稿 URL 及时回收）
  const handleChangeFigureCleanMode = async (fig: FigureItem, nextMode: CleanMode) => {
    if (cropInFlightRef.current || processingFigId || isSaving) return;
    if (fig.cleanMode === nextMode && resolvedBlobUrlMap[fig.blobKey]) return;

    cropInFlightRef.current = true;
    const seq = (figReqSeqRef.current[fig.id] ?? 0) + 1;
    figReqSeqRef.current[fig.id] = seq;
    setStatusError(null);
    setProcessingFigId(fig.id);
    try {
      const sourceBlob = await getBlob(question.sourceBlobKey);
      if (!mountedRef.current || figReqSeqRef.current[fig.id] !== seq) return;
      if (!sourceBlob) {
        setStatusError(t('editSheet.errNoSourceFigure'));
        return;
      }

      const cleanedBlob = await cropAndCleanBBox(sourceBlob, fig.bbox, nextMode, {
        inkAwarePadding: true,
        clampBoundsBBox: question.questionBBox,
      });
      if (!mountedRef.current || figReqSeqRef.current[fig.id] !== seq) return;
      const nextBlobKey = createVersionedBlobKey(`fig_${question.id}_${fig.id}_${nextMode}`);
      const prevDraftKey = draftBlobsRef.current.has(fig.blobKey) ? fig.blobKey : undefined;
      registerDraftBlob(nextBlobKey, cleanedBlob, prevDraftKey);

      setFigures((prev) =>
        prev.map((item) =>
          item.id === fig.id
            ? {
                ...item,
                cleanMode: nextMode,
                blobKey: nextBlobKey,
              }
            : item,
        ),
      );
    } catch (err) {
      if (mountedRef.current && figReqSeqRef.current[fig.id] === seq) {
        setStatusError(err instanceof Error ? err.message : t('editSheet.errFigureCleanFailed'));
      }
    } finally {
      cropInFlightRef.current = false;
      if (mountedRef.current && figReqSeqRef.current[fig.id] === seq) {
        setProcessingFigId(null);
      }
    }
  };

  // 将 {{FIG_X}} 占位符重新插入题干（优先插入到光标处，否则追加到末尾）
  const handleInsertFigurePlaceholder = (figId: string) => {
    void haptics.selection();
    const token = `{{${figId}}}`;
    const textarea = markdownTextareaRef.current;
    if (textarea && !previewMarkdown) {
      const start = textarea.selectionStart ?? markdownContent.length;
      const end = textarea.selectionEnd ?? start;
      const before = markdownContent.slice(0, start);
      const after = markdownContent.slice(end);
      const prefix = before && !before.endsWith('\n') ? '\n' : '';
      const suffix = after && !after.startsWith('\n') ? '\n' : '';
      const nextContent = `${before}${prefix}${token}${suffix}${after}`;
      setMarkdownContent(nextContent);
      const nextCursor = (before + prefix + token).length;
      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(nextCursor, nextCursor);
      });
    } else {
      setMarkdownContent((prev) =>
        prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${token}` : token,
      );
    }
  };

  // 移除单张插图并同步清理题干中对应的 {{FIG_X}} 占位符（草稿态，保存后生效）
  const handleRemoveFigure = (figId: string) => {
    void haptics.impactLight();
    const removed = figures.find((item) => item.id === figId);
    if (removed && draftBlobsRef.current.has(removed.blobKey)) {
      revokeDraftBlob(removed.blobKey);
    }
    setFigures((prev) => prev.filter((item) => item.id !== figId));
    const escaped = figId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const placeholderRegex = new RegExp(`\\n?\\{\\{${escaped}\\}\\}\\n?`, 'g');
    setMarkdownContent((prev) =>
      prev.replace(placeholderRegex, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    );
  };

  // 新增标签（支持中英文逗号、空格分隔）
  const handleAddTags = () => {
    const raw = tagInput.trim();
    if (!raw) return;
    const pieces = raw
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;

    void haptics.selection();
    setTags((prev) => Array.from(new Set([...prev, ...pieces])));
    setTagInput('');
  };

  const handleRemoveTag = (target: string) => {
    void haptics.selection();
    setTags((prev) => prev.filter((item) => item !== target));
  };

  // 遇到远端并发更新冲突时，一键重载数据库最新内容并重置草稿快照
  const handleReloadRemoteLatest = async () => {
    if (isBusy) return;
    try {
      const latest = await db.questions.get(question.id);
      if (!mountedRef.current) return;
      if (!latest || latest.deleted === true) {
        void haptics.notifyWarning();
        setStatusError(t('editSheet.errRemoteDeletedReload'));
        return;
      }

      // 释放所有未落盘草稿图
      draftBlobsRef.current.forEach((entry) => URL.revokeObjectURL(entry.url));
      draftBlobsRef.current.clear();
      setDraftBlobUrls({});

      const nextAnswerSpace =
        typeof latest.answerSpaceMm === 'number'
          ? Math.min(100, Math.max(0, latest.answerSpaceMm))
          : 30;
      const nextCropCleanMode: CleanMode = latest.cropCleanMode ?? 'remove_red_blue';
      const nextFolderId = latest.folderId?.trim() || '';
      const nextTags = Array.isArray(latest.tags)
        ? Array.from(new Set(latest.tags.map((item) => item.trim()).filter(Boolean)))
        : [];
      const nextFigures = Array.isArray(latest.figures)
        ? latest.figures.map((f) => ({ ...f }))
        : [];
      const nextRenderMode = (latest.renderMode ?? 'hybrid') as 'hybrid' | 'crop_only';

      initialSnapshotRef.current = {
        updatedAt: latest.updatedAt,
        markdownContent: latest.markdownContent ?? '',
        subject: latest.subject || '其他',
        folderId: nextFolderId,
        tags: nextTags,
        userNote: latest.userNote ?? '',
        aiAnalysis: latest.aiAnalysis ?? '',
        answerSpaceMm: nextAnswerSpace,
        renderMode: nextRenderMode,
        croppedQuestionBlobKey: latest.croppedQuestionBlobKey,
        cropCleanMode: nextCropCleanMode,
        figures: nextFigures,
      };

      setMarkdownContent(initialSnapshotRef.current.markdownContent);
      setSubject(initialSnapshotRef.current.subject);
      setFolderId(nextFolderId);
      setTags([...nextTags]);
      setTagInput('');
      setUserNote(initialSnapshotRef.current.userNote);
      setAiAnalysis(initialSnapshotRef.current.aiAnalysis);
      setAnswerSpaceMm(nextAnswerSpace);
      setRenderMode(nextRenderMode);
      setCroppedQuestionBlobKey(latest.croppedQuestionBlobKey);
      setCropCleanMode(nextCropCleanMode);
      setFigures(nextFigures.map((f) => ({ ...f })));
      setLayoutOptionsOpen(nextRenderMode === 'crop_only');
      setRemoteConflictUpdatedAt(null);
      setStatusError(null);
      void haptics.notifySuccess();
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setStatusError(err instanceof Error ? err.message : t('editSheet.errRemoteReloadFailed'));
    }
  };

  // 保存全部编辑字段（在单事务内校验是否已被远端删除或并发更新，避免静默覆盖）
  const handleSave = async () => {
    if (isBusy) return;
    setIsSaving(true);
    setStatusError(null);
    try {
      let finalTags = tags;
      const pendingTag = tagInput.trim();
      if (pendingTag) {
        const extra = pendingTag
          .split(/[,，\s]+/)
          .map((item) => item.trim())
          .filter(Boolean);
        finalTags = Array.from(new Set([...tags, ...extra]));
      }

      // 切回 hybrid 模式时跳过持久化废弃的整题裁剪草稿，仅保留原始快照中的 key
      const hasDraftCrop = Boolean(
        croppedQuestionBlobKey && draftBlobsRef.current.has(croppedQuestionBlobKey),
      );
      const effectiveCroppedQuestionBlobKey =
        renderMode === 'hybrid' && hasDraftCrop
          ? initialSnapshotRef.current.croppedQuestionBlobKey
          : croppedQuestionBlobKey;
      const effectiveCropCleanMode =
        renderMode === 'hybrid' && hasDraftCrop
          ? initialSnapshotRef.current.cropCleanMode
          : cropCleanMode;

      // 仅将最终仍被引用的草稿图片持久化到 blobs 表
      const blobsToPersist: Array<{ key: string; blob: Blob }> = [];
      if (renderMode === 'crop_only' && effectiveCroppedQuestionBlobKey) {
        const draftCrop = draftBlobsRef.current.get(effectiveCroppedQuestionBlobKey);
        if (draftCrop) {
          blobsToPersist.push({ key: effectiveCroppedQuestionBlobKey, blob: draftCrop.blob });
        }
      }
      for (const fig of figures) {
        const draftFig = draftBlobsRef.current.get(fig.blobKey);
        if (draftFig) {
          blobsToPersist.push({ key: fig.blobKey, blob: draftFig.blob });
        }
      }

      let detectedConflictTs: number | null = null;
      let missingOrDeleted = false;

      await withBlobGcSuspended(async () => {
        await db.transaction('rw', [db.questions, db.blobs, db.folders], async () => {
          const latest = await db.questions.get(question.id);
          if (!latest || latest.deleted === true) {
            missingOrDeleted = true;
            return;
          }
          if (
            latest.updatedAt > initialSnapshotRef.current.updatedAt &&
            remoteConflictUpdatedAt !== latest.updatedAt
          ) {
            detectedConflictTs = latest.updatedAt;
            return;
          }

          const trimmedFolderId = folderId.trim();
          let resolvedFolderId: string | undefined;
          if (trimmedFolderId) {
            const targetFolder = await db.folders.get(trimmedFolderId);
            if (targetFolder && targetFolder.deleted !== true) {
              resolvedFolderId = targetFolder.id;
            }
          }
          for (const item of blobsToPersist) {
            await saveBlob(item.key, item.blob);
          }
          await db.questions.update(question.id, {
            markdownContent,
            subject: subject.trim() || '其他',
            folderId: resolvedFolderId,
            tags: finalTags,
            userNote: userNote.trim() || undefined,
            aiAnalysis: aiAnalysis.trim() || undefined,
            answerSpaceMm,
            renderMode,
            croppedQuestionBlobKey: effectiveCroppedQuestionBlobKey,
            cropCleanMode: effectiveCropCleanMode,
            figures,
            updatedAt: nextUpdatedAt(latest.updatedAt),
          });
        });
      });

      if (!mountedRef.current) return;

      if (missingOrDeleted) {
        void haptics.notifyWarning();
        setStatusError(t('editSheet.errRemoteDeletedSave'));
        return;
      }

      if (detectedConflictTs !== null) {
        void haptics.notifyWarning();
        setRemoteConflictUpdatedAt(detectedConflictTs);
        setStatusError(t('editSheet.errRemoteConflict'));
        return;
      }

      setRemoteConflictUpdatedAt(null);
      void haptics.notifySuccess();
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setStatusError(
        err instanceof Error
          ? t('editSheet.saveFailed', { error: err.message })
          : t('common.failed'),
      );
    } finally {
      if (mountedRef.current) {
        setIsSaving(false);
      }
    }
  };

  // 软删除错题（在事务内读取最新 updatedAt 保证单调递增，并使用 try...finally 消除 isSaving 锁死）
  const handleSoftDelete = async () => {
    if (isBusy) return;
    setIsSaving(true);
    setStatusError(null);
    try {
      await db.transaction('rw', db.questions, async () => {
        const latest = await db.questions.get(question.id);
        await db.questions.update(question.id, {
          deleted: true,
          updatedAt: nextUpdatedAt(latest?.updatedAt ?? initialSnapshotRef.current.updatedAt),
        });
      });
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      onDeleted?.(question.id);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      void haptics.notifyWarning();
      setStatusError(
        err instanceof Error
          ? t('editSheet.deleteFailed', { error: err.message })
          : t('common.failed'),
      );
    } finally {
      if (mountedRef.current) {
        setIsSaving(false);
      }
    }
  };

  const cropPreviewUrl = croppedQuestionBlobKey
    ? resolvedBlobUrlMap[croppedQuestionBlobKey]
    : undefined;

  const sheetBody = (
      <div
        className={
          embedded
            ? 'lg-card flex max-h-[calc(100dvh-100px)] w-full flex-col overflow-hidden'
            : `lg-sheet lg-animate-sheet flex max-h-[90dvh] w-full flex-col overflow-hidden ${
                isAndroidM3 ? 'm3-sheet-container' : 'max-w-md'
              }`
        }
        style={
          embedded
            ? undefined
            : {
                transform: dragOffsetY > 0 ? `translateY(${dragOffsetY}px)` : undefined,
                transition: isDraggingSheet ? 'none' : 'transform 0.34s var(--lg-spring)',
              }
        }
      >
        {/* 顶部拖拽关闭柄与标题栏 */}
        <div
          onPointerDown={embedded ? undefined : handleHandlePointerDown}
          onPointerMove={embedded ? undefined : handleHandlePointerMove}
          onPointerUp={embedded ? undefined : handleHandlePointerEnd}
          onPointerCancel={embedded ? undefined : handleHandlePointerEnd}
          className={
            embedded
              ? 'shrink-0 border-b border-[var(--lg-separator)] px-4 py-3'
              : 'shrink-0 cursor-grab touch-none select-none border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5 active:cursor-grabbing'
          }
        >
          {!embedded && <span className="lg-sheet-grabber mb-2.5" aria-hidden="true" />}
          <div className="flex items-center justify-between gap-2">
            <h3 className="lg-nav-title">{t('editSheet.title')}</h3>
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={requestClose}
              disabled={isBusy}
              aria-label={t('editSheet.closeAria')}
              className={isAndroidM3 ? 'm3-icon-btn' : 'lg-icon-btn'}
            >
              <X className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
            </button>
          </div>
        </div>

        {/* 中部可滚动表单区域（Grouped Sheet：外层分组画布 + 抬升实体卡） */}
        <div className="no-scrollbar flex-1 space-y-5 overflow-y-auto px-4 py-4">
          {statusError && (
            <div className="lg-banner flex-col gap-2.5" data-tone="error" role="alert">
              <p className="w-full break-words font-medium">{statusError}</p>
              {remoteConflictUpdatedAt !== null && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleReloadRemoteLatest()}
                  className="inline-flex h-9 items-center rounded-full bg-[var(--lg-red-fill)] px-4 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                >
                  {t('editSheet.reloadRemoteBtn')}
                </button>
              )}
            </div>
          )}

          {/* 1. 题干内容 */}
          <section>
            <div className="mb-1.5 flex items-center justify-between px-4">
              <label htmlFor="edit-markdown" className="text-[13px] text-[var(--lg-text-secondary)]">
                {t('editSheet.content')}
              </label>
              <button
                type="button"
                onClick={() => {
                  void haptics.selection();
                  setPreviewMarkdown((v) => !v);
                }}
                className={
                  isAndroidM3
                    ? 'm3-btn-text -mr-2'
                    : 'inline-flex items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[12px] font-semibold text-[var(--lg-accent)] active:opacity-70'
                }
              >
                <Eye className="h-3.5 w-3.5" />
                {previewMarkdown ? t('editSheet.contentEdit') : t('editSheet.contentPreview')}
              </button>
            </div>
            <div className="lg-card min-w-0 w-full overflow-hidden p-3.5">
              {previewMarkdown ? (
                renderedMarkdownHtml ? (
                  <div
                    ref={markdownPreviewRef}
                    data-size="compact"
                    className="lg-reading min-h-[112px] min-w-0 w-full overflow-x-hidden"
                    dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
                  />
                ) : (
                  <div className="min-h-[112px]">
                    <p className="text-[13px] text-[var(--lg-text-tertiary)]">
                      {t('editSheet.contentEmpty')}
                    </p>
                  </div>
                )
              ) : (
                <textarea
                  ref={markdownTextareaRef}
                  id="edit-markdown"
                  rows={9}
                  value={markdownContent}
                  onChange={(e) => setMarkdownContent(e.target.value)}
                  placeholder={t('editSheet.contentPlaceholder')}
                  className="lg-input min-h-[220px] p-3 font-mono text-[13px] leading-relaxed"
                />
              )}
            </div>
          </section>

          {/* 2. 归属（文件夹 + 学科） */}
          <section>
            <div className="lg-group-header">{t('editSheet.belongingHeader')}</div>
            <div className="lg-inset-group">
              <div className="lg-list-row flex-col items-stretch gap-2.5 py-3">
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  <Folder className="h-3.5 w-3.5" />
                  <span>{t('editSheet.folder')}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-active={!folderId}
                    onClick={() => {
                      void haptics.selection();
                      setFolderId('');
                    }}
                    className={
                      isAndroidM3
                        ? 'm3-filter-chip'
                        : 'lg-chip h-8 px-3 text-[13px] font-medium'
                    }
                  >
                    {isAndroidM3 && !folderId && (
                      <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                    )}
                    <span>{t('common.uncategorized')}</span>
                  </button>
                  {activeFolders.map((folder) => {
                    const active = folderId === folder.id;
                    return (
                      <button
                        key={folder.id}
                        type="button"
                        data-active={active}
                        onClick={() => {
                          void haptics.selection();
                          setFolderId(folder.id);
                        }}
                        className={
                          isAndroidM3
                            ? 'm3-filter-chip'
                            : 'lg-chip h-8 px-3 text-[13px] font-medium'
                        }
                      >
                        {isAndroidM3 && active ? (
                          <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                        ) : (
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor:
                                active && !isAndroidM3
                                  ? '#ffffff'
                                  : folder.color || FOLDER_COLOR_PRESETS[0],
                            }}
                          />
                        )}
                        <span className="max-w-[160px] truncate">{folder.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="lg-list-row flex-col items-stretch gap-2.5 py-3">
                <span className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  {t('editSheet.subject')}
                </span>
                <div className="flex flex-wrap gap-2">
                  {SUBJECT_OPTIONS.map((item) => {
                    const active = subject === item;
                    return (
                      <button
                        key={item}
                        type="button"
                        data-active={active}
                        onClick={() => {
                          void haptics.selection();
                          setSubject(item);
                        }}
                        className={
                          isAndroidM3
                            ? 'm3-filter-chip'
                            : 'lg-chip h-8 px-3 text-[13px] font-medium'
                        }
                      >
                        {isAndroidM3 && active && (
                          <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                        )}
                        <span>{getSubjectLabel(item)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* 3. 错因笔记与标签 */}
          <section>
            <div className="lg-group-header">{t('editSheet.notesAndTagsHeader')}</div>
            <div className="lg-inset-group">
              <div className="lg-list-row flex-col items-stretch gap-2 py-3">
                <label htmlFor="edit-user-note" className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  {t('editSheet.userNote')}
                </label>
                <textarea
                  id="edit-user-note"
                  rows={3}
                  value={userNote}
                  onChange={(e) => setUserNote(e.target.value)}
                  placeholder={t('editSheet.userNotePlaceholder')}
                  className="lg-input p-3 text-[14px] leading-relaxed"
                />
              </div>

              <div className="lg-list-row flex-col items-stretch gap-2.5 py-3">
                <label htmlFor="edit-tag-input" className="text-[13px] font-medium text-[var(--lg-text-secondary)]">
                  {t('editSheet.tags')}
                </label>
                <div className="flex gap-2">
                  <input
                    id="edit-tag-input"
                    type="text"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddTags();
                      }
                    }}
                    placeholder={t('editSheet.tagsPlaceholder')}
                    className="lg-input h-9 min-w-0 flex-1 px-3 text-[14px]"
                  />
                  <button
                    type="button"
                    onClick={handleAddTags}
                    className={
                      isAndroidM3
                        ? 'm3-btn-tonal shrink-0 px-4'
                        : 'lg-pill-btn h-9 shrink-0 px-3.5 text-[13px] font-medium'
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('common.add')}
                  </button>
                </div>
                {tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-text-secondary)]"
                      >
                        #{tag}
                        <button
                          type="button"
                          onClick={() => handleRemoveTag(tag)}
                          aria-label={t('editSheet.removeTagAria', { tag })}
                          className="rounded-full p-0.5 active:opacity-65"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 4. 参考解析 */}
          <section>
            <div className="mb-1.5 flex items-center justify-between px-4">
              <label htmlFor="edit-ai-analysis" className="text-[13px] text-[var(--lg-text-secondary)]">
                {t('editSheet.aiAnalysis')}
              </label>
              <button
                type="button"
                onClick={() => {
                  void haptics.selection();
                  setPreviewAnalysis((v) => !v);
                }}
                className={
                  isAndroidM3
                    ? 'm3-btn-text -mr-2'
                    : 'inline-flex items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[12px] font-semibold text-[var(--lg-accent)] active:opacity-70'
                }
              >
                <Eye className="h-3.5 w-3.5" />
                {previewAnalysis ? t('editSheet.analysisEdit') : t('editSheet.analysisPreview')}
              </button>
            </div>
            <div className="lg-card min-w-0 w-full overflow-hidden p-3.5">
              {previewAnalysis ? (
                renderedAnalysisHtml ? (
                  <div
                    ref={analysisPreviewRef}
                    data-size="compact"
                    className="lg-reading min-h-[96px] min-w-0 w-full overflow-x-hidden"
                    dangerouslySetInnerHTML={{ __html: renderedAnalysisHtml }}
                  />
                ) : (
                  <div className="min-h-[96px]">
                    <p className="text-[13px] text-[var(--lg-text-tertiary)]">
                      {t('editSheet.analysisEmpty')}
                    </p>
                  </div>
                )
              ) : (
                <textarea
                  id="edit-ai-analysis"
                  rows={4}
                  value={aiAnalysis}
                  onChange={(e) => setAiAnalysis(e.target.value)}
                  placeholder={t('editSheet.analysisPlaceholder')}
                  className="lg-input p-3 font-mono text-[13px] leading-relaxed"
                />
              )}
            </div>
          </section>

          {/* 5. 折叠收束：更多排版选项（渲染模式 / 插图净化 / 打印留白） */}
          <section className="lg-inset-group">
            <button
              type="button"
              aria-expanded={layoutOptionsOpen}
              onClick={() => {
                void haptics.selection();
                setLayoutOptionsOpen((v) => !v);
              }}
              className="lg-list-row py-3"
            >
              <div className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium text-[var(--lg-text)]">
                  {t('editSheet.moreLayoutOptions')}
                </span>
                {!layoutOptionsOpen && (
                  <span className="mt-0.5 block truncate text-[12px] tabular-nums text-[var(--lg-text-secondary)]">
                    {renderMode === 'crop_only' ? t('editSheet.modeCrop') : t('editSheet.modeHybrid')}
                    {figures.length > 0
                      ? ` · ${t('reviewCard.figuresCount', { count: figures.length })}`
                      : ''}
                    {` · ${t('editSheet.layoutSummarySpace', { mm: answerSpaceMm })}`}
                  </span>
                )}
              </div>
              {layoutOptionsOpen ? (
                <ChevronUp className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
              )}
            </button>

            {layoutOptionsOpen && (
              <div className="space-y-4 border-t border-[var(--lg-separator)] p-4">
                {/* 呈现模式 */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="lg-section-label">{t('editSheet.renderMode')}</label>
                    {isGeneratingCrop && (
                      <span className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--lg-accent)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        {t('editSheet.cropping')}
                      </span>
                    )}
                  </div>
                  <LiquidSegmented<'hybrid' | 'crop_only'>
                    ariaLabel={t('editSheet.renderMode')}
                    size="sm"
                    value={renderMode}
                    onChange={(mode) => void handleSwitchRenderMode(mode)}
                    options={[
                      {
                        value: 'hybrid',
                        label: t('editSheet.modeHybrid'),
                        icon: <FileText className="h-3.5 w-3.5" />,
                        disabled: isGeneratingCrop,
                      },
                      {
                        value: 'crop_only',
                        label: t('editSheet.modeCrop'),
                        icon: <ImageIcon className="h-3.5 w-3.5" />,
                        disabled: isGeneratingCrop,
                      },
                    ]}
                  />

                  {renderMode === 'crop_only' && (
                    <div className="space-y-2.5 pt-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] text-[var(--lg-text-secondary)]">
                          {t('editSheet.cropImage')}
                        </span>
                        <div className="w-52">
                          <LiquidSegmented<CleanMode>
                            ariaLabel={t('editSheet.cropImage')}
                            size="xs"
                            value={cropCleanMode}
                            onChange={(mode) => void generateQuestionCrop(mode)}
                            options={cleanModeOptions.map((opt) => ({
                              ...opt,
                              disabled: isGeneratingCrop,
                            }))}
                          />
                        </div>
                      </div>
                      {cropPreviewUrl ? (
                        <div className="overflow-hidden rounded-[12px] border border-[var(--lg-card-border)] bg-white p-2">
                          <img
                            src={cropPreviewUrl}
                            alt={t('questionCard.cropAlt')}
                            className="max-h-56 w-full object-contain"
                          />
                        </div>
                      ) : (
                        <div className="flex h-20 items-center justify-center rounded-[12px] border border-dashed border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[13px] text-[var(--lg-text-secondary)]">
                          {isGeneratingCrop ? t('editSheet.cropLoading') : t('editSheet.cropEmpty')}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* 插图净化与管理 */}
                {figures.length > 0 && (
                  <div className="space-y-3 border-t border-[var(--lg-separator)] pt-4">
                    <div className="flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--lg-text-secondary)]" />
                      <label className="lg-section-label">
                        {t('editSheet.figureCleanHeader', { count: figures.length })}
                      </label>
                    </div>
                    <div className="space-y-3">
                      {figures.map((fig, figIdx) => {
                        const figUrl = resolvedBlobUrlMap[fig.blobKey];
                        const isBusyFig = processingFigId === fig.id;
                        const placeholder = `{{${fig.id}}}`;
                        const displayLabel = formatFigureDisplayLabel(figIdx, figures.length, t);
                        const isReferencedInText = markdownContent.includes(placeholder);
                        return (
                          <div
                            key={fig.id}
                            className="space-y-2.5 border-t border-[var(--lg-separator)] pt-3 first:border-t-0 first:pt-0"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <span className="lg-tag tabular-nums">{displayLabel}</span>
                                {!isReferencedInText && (
                                  <span className="lg-tag" data-tone="orange">
                                    {t('editSheet.figureUnreferenced')}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={Boolean(processingFigId)}
                                  onClick={() => handleInsertFigurePlaceholder(fig.id)}
                                  className={
                                    isAndroidM3
                                      ? 'm3-assist-chip'
                                      : 'inline-flex h-7 items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 text-[12px] font-medium text-[var(--lg-accent)] active:opacity-70 disabled:opacity-45'
                                  }
                                >
                                  <Code2 className="h-3 w-3" />
                                  <span>
                                    {isReferencedInText
                                      ? t('editSheet.figureInsertAgain')
                                      : t('editSheet.figureInsert')}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  disabled={Boolean(processingFigId)}
                                  onClick={() => handleRemoveFigure(fig.id)}
                                  aria-label={t('editSheet.figureRemoveAria', { id: displayLabel })}
                                  className={
                                    isAndroidM3
                                      ? 'm3-btn-text min-h-[36px] px-2.5 text-[12px]'
                                      : 'inline-flex h-7 items-center gap-1 rounded-full bg-[var(--lg-red-soft)] px-2.5 text-[12px] font-medium text-[var(--lg-red)] active:opacity-70 disabled:opacity-45'
                                  }
                                  data-tone={isAndroidM3 ? 'error' : undefined}
                                >
                                  <Trash2 className="h-3 w-3" />
                                  <span>{t('editSheet.figureRemove')}</span>
                                </button>
                              </div>
                            </div>

                            <div className="flex items-center gap-2.5">
                              <div className="relative flex h-16 w-24 shrink-0 items-center justify-center overflow-hidden rounded-[10px] border border-[var(--lg-card-border)] bg-white p-1">
                                {figUrl ? (
                                  <img
                                    src={figUrl}
                                    alt={displayLabel}
                                    className="max-h-full max-w-full object-contain"
                                  />
                                ) : (
                                  <span className="text-[11px] text-slate-500">
                                    {t('editSheet.figureMissing')}
                                  </span>
                                )}
                                {isBusyFig && (
                                  <div className="absolute inset-0 flex items-center justify-center bg-white/80">
                                    <Loader2 className="h-4 w-4 animate-spin text-[var(--lg-accent)]" />
                                  </div>
                                )}
                              </div>

                              <div className="flex-1">
                                <LiquidSegmented<CleanMode>
                                  ariaLabel={`${displayLabel} ${t('editSheet.cropImage')}`}
                                  size="xs"
                                  value={fig.cleanMode}
                                  onChange={(mode) => void handleChangeFigureCleanMode(fig, mode)}
                                  options={cleanModeOptions.map((opt) => ({
                                    ...opt,
                                    disabled: Boolean(processingFigId),
                                  }))}
                                />
                              </div>
                            </div>
                            {fig.smiles && (
                              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                <div className="inline-flex items-center rounded-full bg-[var(--lg-surface-secondary)] p-0.5 text-[11px] font-medium">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setFigures((prev) =>
                                        prev.map((item) =>
                                          item.id === fig.id
                                            ? { ...item, renderMode: 'image' }
                                            : item,
                                        ),
                                      )
                                    }
                                    className={`rounded-full px-2.5 py-0.5 transition ${
                                      fig.renderMode !== 'vector'
                                        ? 'bg-[var(--lg-surface)] text-[var(--lg-text)] shadow-sm'
                                        : 'text-[var(--lg-text-secondary)]'
                                    }`}
                                  >
                                    {t('reviewCard.figViewOriginal')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setFigures((prev) =>
                                        prev.map((item) =>
                                          item.id === fig.id
                                            ? { ...item, renderMode: 'vector' }
                                            : item,
                                        ),
                                      )
                                    }
                                    className={`rounded-full px-2.5 py-0.5 transition ${
                                      fig.renderMode === 'vector'
                                        ? 'bg-[var(--lg-surface)] text-[var(--lg-accent)] shadow-sm'
                                        : 'text-[var(--lg-text-secondary)]'
                                    }`}
                                  >
                                    {t('reviewCard.figViewVector')}
                                  </button>
                                </div>
                                {fig.renderMode === 'vector' && (
                                  <span className="text-[11px] text-[var(--lg-text-tertiary)]">
                                    {t('reviewCard.smilesVectorDisclaimer')}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 打印留白高度 */}
                <div className="space-y-2.5 border-t border-[var(--lg-separator)] pt-4">
                  <div className="flex items-center justify-between">
                    <label htmlFor="edit-answer-space" className="lg-section-label">
                      {t('editSheet.printSpaceHeight')}
                    </label>
                    <span className="font-mono text-[13px] font-semibold tabular-nums text-[var(--lg-accent)]">
                      {answerSpaceMm} mm
                    </span>
                  </div>
                  <input
                    id="edit-answer-space"
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={answerSpaceMm}
                    onChange={(e) => setAnswerSpaceMm(Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-[var(--lg-accent)]"
                  />
                  <div className="flex items-center justify-between gap-1.5">
                    {ANSWER_SPACE_PRESETS.map((mm) => (
                      <button
                        key={mm}
                        type="button"
                        data-active={answerSpaceMm === mm}
                        onClick={() => {
                          void haptics.selection();
                          setAnswerSpaceMm(mm);
                        }}
                        className={
                          isAndroidM3
                            ? 'm3-filter-chip flex-1 px-2 tabular-nums'
                            : `h-8 flex-1 rounded-full text-[12px] font-medium tabular-nums transition-all ${
                                answerSpaceMm === mm
                                  ? 'bg-[var(--lg-accent-fill)] text-white'
                                  : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)] active:opacity-70'
                              }`
                        }
                      >
                        {mm === 0 ? t('editSheet.noSpace') : `${mm}mm`}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 6. 底部警示红文字删除行（对标 iOS 设置 / 备忘录破坏性操作规范） */}
          <section className="lg-inset-group">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => {
                void haptics.impactLight();
                setConfirmDiscard(false);
                setConfirmDelete((v) => !v);
              }}
              className="lg-list-row justify-center text-[16px] font-medium text-[var(--lg-red)] active:bg-[var(--lg-red-soft)]"
            >
              <Trash2 className="h-4 w-4" />
              <span>{t('editSheet.deleteBtn')}</span>
            </button>
          </section>
        </div>

        {/* 底部固定操作栏与二次确认条 */}
        <div className="shrink-0 space-y-2.5 border-t border-[var(--lg-separator)] px-4 py-3">
          {confirmDelete && (
            <div className="lg-banner items-center" data-tone="error" role="alert">
              <span className="min-w-0 flex-1 text-[13px] font-medium leading-snug">
                {t('editSheet.deleteConfirmMessage')}
              </span>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className={isAndroidM3 ? 'm3-btn-text' : 'lg-pill-btn h-8 px-3 text-[12px] font-medium'}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleSoftDelete}
                  className="h-9 rounded-full bg-[var(--lg-red-fill)] px-3.5 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                >
                  {t('common.confirmDelete')}
                </button>
              </div>
            </div>
          )}

          {confirmDiscard && (
            <div className="lg-banner items-center" data-tone="warning" role="status">
              <span className="min-w-0 flex-1 text-[13px] font-medium leading-snug">
                {t('editSheet.discardConfirm')}
              </span>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmDiscard(false)}
                  className={isAndroidM3 ? 'm3-btn-text' : 'lg-pill-btn h-8 px-3 text-[12px] font-medium'}
                >
                  {t('common.continueEdit')}
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    void haptics.impactLight();
                    onClose();
                  }}
                  className="h-9 rounded-full bg-[var(--lg-icon-orange)] px-3.5 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                >
                  {t('common.discard')}
                </button>
              </div>
            </div>
          )}

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={requestClose}
              className={
                isAndroidM3
                  ? 'm3-btn-outlined flex-1'
                  : 'lg-pill-btn h-11 flex-1 text-[15px] font-medium'
              }
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={handleSave}
              className={
                isAndroidM3
                  ? 'm3-btn-filled flex-[1.6]'
                  : 'lg-primary-pill h-11 flex-[1.6] text-[15px] font-semibold'
              }
            >
              {isSaving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Check className="h-4 w-4" />
              )}
              {remoteConflictUpdatedAt !== null
                ? t('editSheet.overwriteSaveBtn')
                : t('editSheet.saveBtn')}
            </button>
          </div>
        </div>
      </div>
  );

  if (embedded) {
    return (
      <div
        className="no-print flex h-full w-full flex-col"
        role="region"
        aria-label={t('editSheet.title')}
      >
        {sheetBody}
      </div>
    );
  }

  return (
    <ModalShell
      open
      ariaLabel={t('editSheet.title')}
      closeOnBackdropClick={!isBusy}
      onClose={() => {
        if (!isBusy) {
          requestClose();
        }
      }}
      backdropClassName={`no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center ${
        isAndroidM3
          ? 'm3-sheet-backdrop'
          : 'bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]'
      }`}
      className="flex w-full justify-center"
    >
      {sheetBody}
    </ModalShell>
  );
}
