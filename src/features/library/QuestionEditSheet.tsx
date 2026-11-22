import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  Check,
  Eye,
  FileText,
  Image as ImageIcon,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { LiquidSegmented } from '../../components/LiquidSegmented';
import { db, getBlob, saveBlob } from '../../db';
import type { CleanMode, FigureItem, MistakeQuestion } from '../../types/schema';
import { haptics } from '../../utils/haptics';
import { createVersionedBlobKey } from '../../utils/id';
import { cropAndCleanBBox } from '../../utils/imageProcessor';
import { renderMistakeHtml } from '../../utils/markdown';
import { useBlobUrls } from './useBlobUrls';

export const SUBJECT_OPTIONS = ['数学', '物理', '化学', '英语', '语文', '其他'] as const;

const CLEAN_MODE_OPTIONS: ReadonlyArray<{ value: CleanMode; label: string }> = [
  { value: 'original', label: '原图' },
  { value: 'remove_red_blue', label: '去红蓝' },
  { value: 'bw_enhance', label: '黑白增强' },
];

const ANSWER_SPACE_PRESETS = [0, 20, 40, 60, 80];

export interface QuestionEditSheetProps {
  question: MistakeQuestion | null;
  onClose: () => void;
  onDeleted?: (id: string) => void;
}

export function QuestionEditSheet({
  question,
  onClose,
  onDeleted,
}: QuestionEditSheetProps) {
  const [markdownContent, setMarkdownContent] = useState('');
  const [subject, setSubject] = useState('数学');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [userNote, setUserNote] = useState('');
  const [aiAnalysis, setAiAnalysis] = useState('');
  const [answerSpaceMm, setAnswerSpaceMm] = useState(30);
  const [renderMode, setRenderMode] = useState<'hybrid' | 'crop_only'>('hybrid');
  const [croppedQuestionBlobKey, setCroppedQuestionBlobKey] = useState<string | undefined>(
    undefined,
  );
  const [cropCleanMode, setCropCleanMode] = useState<CleanMode>('remove_red_blue');
  const [figures, setFigures] = useState<FigureItem[]>([]);

  const [previewMarkdown, setPreviewMarkdown] = useState(false);
  const [previewAnalysis, setPreviewAnalysis] = useState(false);
  const [isGeneratingCrop, setIsGeneratingCrop] = useState(false);
  const [processingFigId, setProcessingFigId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  // iOS 27 顶部下拉跟手关闭手势状态
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDraggingSheet, setIsDraggingSheet] = useState(false);
  const sheetDragRef = useRef<{
    pointerId: number;
    startY: number;
    startTime: number;
  } | null>(null);

  // 打开或切换编辑目标题目时同步初始状态
  useEffect(() => {
    if (!question) return;
    setMarkdownContent(question.markdownContent ?? '');
    setSubject(question.subject || '其他');
    setTags(Array.isArray(question.tags) ? [...question.tags] : []);
    setTagInput('');
    setUserNote(question.userNote ?? '');
    setAiAnalysis(question.aiAnalysis ?? '');
    setAnswerSpaceMm(
      typeof question.answerSpaceMm === 'number'
        ? Math.min(100, Math.max(0, question.answerSpaceMm))
        : 30,
    );
    setRenderMode(question.renderMode ?? 'hybrid');
    setCroppedQuestionBlobKey(question.croppedQuestionBlobKey);
    setCropCleanMode('remove_red_blue');
    setFigures(Array.isArray(question.figures) ? question.figures.map((f) => ({ ...f })) : []);
    setPreviewMarkdown(false);
    setPreviewAnalysis(false);
    setConfirmDelete(false);
    setStatusError(null);
    setDragOffsetY(0);
    setIsDraggingSheet(false);
    sheetDragRef.current = null;
  }, [question?.id]);

  // 打开抽屉时锁定底层页面滚动
  useEffect(() => {
    if (!question) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [question]);

  // 收集当前编辑页需要预览的所有图片 blobKey
  const previewBlobKeys = useMemo(() => {
    const keys: string[] = [];
    if (croppedQuestionBlobKey) {
      keys.push(croppedQuestionBlobKey);
    }
    for (const fig of figures) {
      if (fig.blobKey) {
        keys.push(fig.blobKey);
      }
    }
    return keys;
  }, [croppedQuestionBlobKey, figures]);

  const blobUrlMap = useBlobUrls(previewBlobKeys);

  const figureUrlMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const fig of figures) {
      const url = blobUrlMap[fig.blobKey];
      if (url) {
        map[fig.id] = url;
      }
    }
    return map;
  }, [figures, blobUrlMap]);

  const renderedMarkdownHtml = useMemo(
    () => (previewMarkdown ? renderMistakeHtml(markdownContent, figureUrlMap) : ''),
    [previewMarkdown, markdownContent, figureUrlMap],
  );

  const renderedAnalysisHtml = useMemo(
    () => (previewAnalysis ? renderMistakeHtml(aiAnalysis, figureUrlMap) : ''),
    [previewAnalysis, aiAnalysis, figureUrlMap],
  );

  if (!question) {
    return null;
  }

  // 顶部手势柄下拉关闭处理
  const handleHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isSaving) return;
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

    if (dy > 96 || (dy > 42 && velocity > 0.45)) {
      void haptics.impactLight();
      setDragOffsetY(0);
      onClose();
    } else {
      setDragOffsetY(0);
    }
  };

  // 生成并持久化整题裁剪图
  const generateQuestionCrop = async (mode: CleanMode): Promise<string | null> => {
    setStatusError(null);
    setIsGeneratingCrop(true);
    try {
      const sourceBlob = await getBlob(question.sourceBlobKey);
      if (!sourceBlob) {
        setStatusError('未找到原图数据，无法现场生成整题裁剪图');
        return null;
      }

      const croppedBlob = await cropAndCleanBBox(sourceBlob, question.questionBBox, mode);
      // 每次重新生成都使用全新 blobKey（时间戳 + 随机后缀），禁止覆盖旧 key，保证增量同步能检测到并上传
      const nextKey = createVersionedBlobKey(`crop_${question.id}_${mode}`);
      await saveBlob(nextKey, croppedBlob);

      setCroppedQuestionBlobKey(nextKey);
      setCropCleanMode(mode);

      await db.questions.update(question.id, {
        croppedQuestionBlobKey: nextKey,
        renderMode: 'crop_only',
        updatedAt: Date.now(),
      });
      return nextKey;
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : '生成整题裁剪图失败');
      return null;
    } finally {
      setIsGeneratingCrop(false);
    }
  };

  // 一键切换 hybrid / crop_only
  const handleSwitchRenderMode = async (nextMode: 'hybrid' | 'crop_only') => {
    if (nextMode === renderMode && (nextMode === 'hybrid' || croppedQuestionBlobKey)) {
      return;
    }
    setStatusError(null);

    if (nextMode === 'hybrid') {
      setRenderMode('hybrid');
      await db.questions.update(question.id, {
        renderMode: 'hybrid',
        updatedAt: Date.now(),
      });
      return;
    }

    // 切换到 crop_only：检查是否已有有效的整题裁剪图
    const existingBlob = croppedQuestionBlobKey
      ? await getBlob(croppedQuestionBlobKey)
      : undefined;

    if (existingBlob && croppedQuestionBlobKey) {
      setRenderMode('crop_only');
      await db.questions.update(question.id, {
        renderMode: 'crop_only',
        updatedAt: Date.now(),
      });
      return;
    }

    const generatedKey = await generateQuestionCrop(cropCleanMode);
    if (generatedKey) {
      setRenderMode('crop_only');
    }
  };

  // 切换单张插图的净化模式并实时重新裁剪保存
  const handleChangeFigureCleanMode = async (fig: FigureItem, nextMode: CleanMode) => {
    if (processingFigId) return;
    if (fig.cleanMode === nextMode && blobUrlMap[fig.blobKey]) return;

    setStatusError(null);
    setProcessingFigId(fig.id);
    try {
      const sourceBlob = await getBlob(question.sourceBlobKey);
      if (!sourceBlob) {
        setStatusError('未找到原图数据，无法重新净化插图');
        return;
      }

      const cleanedBlob = await cropAndCleanBBox(sourceBlob, fig.bbox, nextMode);
      // 净化模式变更后生成全新 blobKey（时间戳 + 随机后缀），禁止覆盖旧 key，保证增量同步能检测到并上传
      const nextBlobKey = createVersionedBlobKey(`fig_${question.id}_${fig.id}_${nextMode}`);
      await saveBlob(nextBlobKey, cleanedBlob);

      const nextFigures = figures.map((item) =>
        item.id === fig.id
          ? {
              ...item,
              cleanMode: nextMode,
              blobKey: nextBlobKey,
            }
          : item,
      );
      setFigures(nextFigures);

      await db.questions.update(question.id, {
        figures: nextFigures,
        updatedAt: Date.now(),
      });
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : '插图净化处理失败');
    } finally {
      setProcessingFigId(null);
    }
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

  // 保存全部编辑字段
  const handleSave = async () => {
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

      await db.questions.update(question.id, {
        markdownContent,
        subject: subject.trim() || '其他',
        tags: finalTags,
        userNote: userNote.trim() || undefined,
        aiAnalysis: aiAnalysis.trim() || undefined,
        answerSpaceMm,
        renderMode,
        croppedQuestionBlobKey,
        figures,
        updatedAt: Date.now(),
      });
      void haptics.notifySuccess();
      onClose();
    } catch (err) {
      void haptics.notifyWarning();
      setStatusError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setIsSaving(false);
    }
  };

  // 软删除错题
  const handleSoftDelete = async () => {
    setIsSaving(true);
    setStatusError(null);
    try {
      await db.questions.update(question.id, {
        deleted: true,
        updatedAt: Date.now(),
      });
      void haptics.notifyWarning();
      onDeleted?.(question.id);
      onClose();
    } catch (err) {
      void haptics.notifyWarning();
      setStatusError(err instanceof Error ? err.message : '删除失败，请重试');
      setIsSaving(false);
    }
  };

  const cropPreviewUrl = croppedQuestionBlobKey ? blobUrlMap[croppedQuestionBlobKey] : undefined;

  return (
    <div
      className="no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="编辑错题"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) {
          void haptics.impactLight();
          onClose();
        }
      }}
    >
      <div
        className="lg-sheet lg-animate-sheet flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden"
        style={{
          transform: dragOffsetY > 0 ? `translateY(${dragOffsetY}px)` : undefined,
          transition: isDraggingSheet ? 'none' : 'transform 0.34s var(--lg-spring)',
        }}
      >
        {/* 顶部拖拽关闭柄与标题栏 */}
        <div
          onPointerDown={handleHandlePointerDown}
          onPointerMove={handleHandlePointerMove}
          onPointerUp={handleHandlePointerEnd}
          onPointerCancel={handleHandlePointerEnd}
          className="shrink-0 cursor-grab touch-none select-none border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5 active:cursor-grabbing"
        >
          <div className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--lg-text-tertiary)]/40" />
          <div className="flex items-center justify-between">
            <div>
              <h3 className="lg-nav-title">编辑错题</h3>
              <p className="text-[11px] text-[var(--lg-text-secondary)]">
                下拉顶部可快速收起 · 修改题干、插图净化与留白
              </p>
            </div>
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              disabled={isSaving}
              aria-label="关闭编辑抽屉"
              className="lg-pill-btn h-8 w-8 p-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 中部可滚动表单区域 */}
        <div className="no-scrollbar flex-1 space-y-5 overflow-y-auto px-4 py-4">
          {statusError && (
            <div className="rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3.5 py-2.5 text-[12px] font-medium text-[var(--lg-red)]">
              {statusError}
            </div>
          )}

          {/* 1. 渲染模式一键切换 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="lg-section-label">排版呈现模式</label>
              {isGeneratingCrop && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--lg-accent)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在裁剪原图...
                </span>
              )}
            </div>
            <LiquidSegmented<'hybrid' | 'crop_only'>
              ariaLabel="排版呈现模式"
              size="sm"
              value={renderMode}
              onChange={(mode) => void handleSwitchRenderMode(mode)}
              options={[
                {
                  value: 'hybrid',
                  label: '图文混排',
                  icon: <FileText className="h-3.5 w-3.5" />,
                  disabled: isGeneratingCrop,
                },
                {
                  value: 'crop_only',
                  label: '整题裁剪图',
                  icon: <ImageIcon className="h-3.5 w-3.5" />,
                  disabled: isGeneratingCrop,
                },
              ]}
            />

            {renderMode === 'crop_only' && (
              <div className="space-y-2.5 rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--lg-text-secondary)]">
                    整题图净化
                  </span>
                  <div className="w-52">
                    <LiquidSegmented<CleanMode>
                      ariaLabel="整题图净化方式"
                      size="xs"
                      value={cropCleanMode}
                      onChange={(mode) => void generateQuestionCrop(mode)}
                      options={CLEAN_MODE_OPTIONS.map((opt) => ({
                        ...opt,
                        disabled: isGeneratingCrop,
                      }))}
                    />
                  </div>
                </div>
                {cropPreviewUrl ? (
                  <div className="overflow-hidden rounded-[14px] border border-[var(--lg-card-border)] bg-white p-2">
                    <img
                      src={cropPreviewUrl}
                      alt="整题裁剪图预览"
                      className="max-h-56 w-full object-contain"
                    />
                  </div>
                ) : (
                  <div className="flex h-24 items-center justify-center rounded-[14px] border border-dashed border-[var(--lg-separator)] bg-[var(--lg-surface-secondary)] text-[12px] text-[var(--lg-text-tertiary)]">
                    {isGeneratingCrop ? '正在生成裁剪图...' : '暂无裁剪图预览'}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 2. 学科选择 */}
          <section className="space-y-2">
            <label className="lg-section-label">所属学科</label>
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
                    className="lg-chip px-3.5 py-1.5 text-[12px] font-semibold"
                  >
                    {item}
                  </button>
                );
              })}
            </div>
          </section>

          {/* 3. 题干 Markdown / LaTeX 内容 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-markdown" className="lg-section-label">
                题干内容（Markdown / LaTeX）
              </label>
              <button
                type="button"
                onClick={() => {
                  void haptics.selection();
                  setPreviewMarkdown((v) => !v);
                }}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)] active:opacity-75"
              >
                <Eye className="h-3 w-3" />
                {previewMarkdown ? '返回编辑' : '预览排版'}
              </button>
            </div>
            {previewMarkdown ? (
              <div
                className="min-h-[120px] overflow-x-auto rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] p-3.5 text-[14px] leading-relaxed text-[var(--lg-text)]"
                dangerouslySetInnerHTML={{
                  __html:
                    renderedMarkdownHtml ||
                    '<p class="opacity-50">暂无题干内容</p>',
                }}
              />
            ) : (
              <textarea
                id="edit-markdown"
                rows={5}
                value={markdownContent}
                onChange={(e) => setMarkdownContent(e.target.value)}
                placeholder="输入题干文本，支持 $LaTeX$ 公式及 {{FIG_0}} 插图占位符"
                className="lg-input p-3 font-mono text-[12px] leading-relaxed"
              />
            )}
          </section>

          {/* 4. 插图净化模式切换 */}
          {figures.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                <label className="lg-section-label">
                  插图净化处理（{figures.length} 张）
                </label>
              </div>
              <div className="space-y-2.5">
                {figures.map((fig) => {
                  const figUrl = blobUrlMap[fig.blobKey];
                  const isBusy = processingFigId === fig.id;
                  return (
                    <div
                      key={fig.id}
                      className="rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] p-3"
                    >
                      <div className="mb-2.5 flex items-center justify-between gap-2">
                        <span className="rounded-lg bg-[var(--lg-surface-secondary)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--lg-text-secondary)]">
                          {`{{${fig.id}}}`}
                        </span>
                        <div className="w-52">
                          <LiquidSegmented<CleanMode>
                            ariaLabel={`${fig.id} 净化模式`}
                            size="xs"
                            value={fig.cleanMode}
                            onChange={(mode) => void handleChangeFigureCleanMode(fig, mode)}
                            options={CLEAN_MODE_OPTIONS.map((opt) => ({
                              ...opt,
                              disabled: Boolean(processingFigId),
                            }))}
                          />
                        </div>
                      </div>
                      <div className="relative flex min-h-[72px] items-center justify-center overflow-hidden rounded-[14px] border border-[var(--lg-card-border)] bg-white p-2">
                        {figUrl ? (
                          <img
                            src={figUrl}
                            alt={fig.id}
                            className="max-h-36 max-w-full object-contain"
                          />
                        ) : (
                          <span className="text-[12px] text-slate-400">暂无插图缓存</span>
                        )}
                        {isBusy && (
                          <div className="absolute inset-0 flex items-center justify-center bg-white/80">
                            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--lg-accent)]">
                              <Loader2 className="h-4 w-4 animate-spin" />
                              正在净化...
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 5. 标签编辑 */}
          <section className="space-y-2">
            <label htmlFor="edit-tag-input" className="lg-section-label">
              知识点标签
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
                placeholder="输入标签后回车，如：二次函数、易错点"
                className="lg-input flex-1 px-3 py-2 text-[13px]"
              />
              <button
                type="button"
                onClick={handleAddTags}
                className="lg-pill-btn shrink-0 px-3.5 py-2 text-[12px] font-semibold"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
                添加
              </button>
            </div>
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--lg-accent)]"
                  >
                    #{tag}
                    <button
                      type="button"
                      onClick={() => handleRemoveTag(tag)}
                      aria-label={`移除标签 ${tag}`}
                      className="rounded-full p-0.5 active:bg-white/20"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </section>

          {/* 6. 打印留白高度 0–100mm */}
          <section className="space-y-2.5 rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] p-3.5">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-answer-space" className="lg-section-label">
                打印作答留白高度
              </label>
              <span className="rounded-full bg-[var(--lg-accent-soft)] px-2.5 py-0.5 font-mono text-[12px] font-semibold text-[var(--lg-accent)]">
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
                  onClick={() => {
                    void haptics.selection();
                    setAnswerSpaceMm(mm);
                  }}
                  className={`flex-1 rounded-full py-1.5 text-[11px] font-semibold transition-all ${
                    answerSpaceMm === mm
                      ? 'bg-[var(--lg-accent)] text-white shadow-sm'
                      : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text-secondary)] active:opacity-75'
                  }`}
                >
                  {mm === 0 ? '无留白' : `${mm}mm`}
                </button>
              ))}
            </div>
          </section>

          {/* 7. 错因笔记 */}
          <section className="space-y-2">
            <label htmlFor="edit-user-note" className="lg-section-label">
              错因笔记 / 复盘反思
            </label>
            <textarea
              id="edit-user-note"
              rows={3}
              value={userNote}
              onChange={(e) => setUserNote(e.target.value)}
              placeholder="记录当时为什么做错、关键思路或避坑提醒..."
              className="lg-input p-3 text-[13px] leading-relaxed"
            />
          </section>

          {/* 8. 题目解析 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-ai-analysis" className="lg-section-label">
                参考答案与解析（Markdown / LaTeX）
              </label>
              <button
                type="button"
                onClick={() => {
                  void haptics.selection();
                  setPreviewAnalysis((v) => !v);
                }}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--lg-accent)] active:opacity-75"
              >
                <Eye className="h-3 w-3" />
                {previewAnalysis ? '返回编辑' : '预览解析'}
              </button>
            </div>
            {previewAnalysis ? (
              <div
                className="min-h-[96px] overflow-x-auto rounded-[20px] border border-[var(--lg-card-border)] bg-[var(--lg-surface)] p-3.5 text-[13px] leading-relaxed text-[var(--lg-text)]"
                dangerouslySetInnerHTML={{
                  __html:
                    renderedAnalysisHtml ||
                    '<p class="opacity-50">暂无解析内容</p>',
                }}
              />
            ) : (
              <textarea
                id="edit-ai-analysis"
                rows={4}
                value={aiAnalysis}
                onChange={(e) => setAiAnalysis(e.target.value)}
                placeholder="填写解析步骤与标准答案，打印时可选择紧跟题下或附在卷尾"
                className="lg-input p-3 font-mono text-[12px] leading-relaxed"
              />
            )}
          </section>

          {/* 软删除确认提示条 */}
          {confirmDelete && (
            <div className="flex items-center justify-between gap-2 rounded-[20px] border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] p-3.5">
              <span className="text-[12px] font-semibold text-[var(--lg-red)]">
                确认移出该错题？（软删除，可在同步记录中追溯）
              </span>
              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="lg-pill-btn h-8 px-3 text-[12px] font-medium"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleSoftDelete}
                  className="h-8 rounded-full bg-[var(--lg-red)] px-3 text-[12px] font-semibold text-white active:opacity-85"
                >
                  确认删除
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 底部固定操作栏 */}
        <div className="shrink-0 border-t border-[var(--lg-separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                void haptics.impactLight();
                setConfirmDelete((v) => !v);
              }}
              className="inline-flex h-10 items-center justify-center gap-1 rounded-full bg-[var(--lg-red-soft)] px-3.5 text-[12px] font-semibold text-[var(--lg-red)] transition active:scale-95"
            >
              <Trash2 className="h-4 w-4" />
              删除
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              className="lg-pill-btn h-10 flex-1 text-[13px] font-semibold"
            >
              取消
            </button>
            <button
              type="button"
              disabled={isSaving || isGeneratingCrop || Boolean(processingFigId)}
              onClick={handleSave}
              className="lg-primary-pill h-10 flex-[1.5] text-[13px] font-semibold"
            >
              {isSaving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Check className="h-4 w-4" />
              )}
              保存修改
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
