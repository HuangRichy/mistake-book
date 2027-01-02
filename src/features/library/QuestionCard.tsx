import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check } from 'lucide-react';
import { useI18n } from '../../i18n';
import { db } from '../../db';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { formatFigureDisplayLabel } from '../../utils/figureLabel';
import { haptics } from '../../utils/haptics';
import { isCompactFigureBBox } from '../../utils/inkAwareCrop';
import {
  observeCardOverflowingKatex,
  renderMistakeHtml,
  type FigureRenderMeta,
} from '../../utils/markdown';
import { useSmilesSvgMap } from '../../utils/smilesRenderer';
import { useIsAndroidM3 } from '../../utils/platform';
import { useIsTabActive } from '../../utils/tabActive';

function formatShortDate(ts: number): string {
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day}`;
}

export interface QuestionCardProps {
  question: MistakeQuestion;
  folder?: FolderItem;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onEdit: (question: MistakeQuestion) => void;
}

export const QuestionCard = memo(function QuestionCard({
  question,
  folder,
  selected,
  onToggleSelect,
  onEdit,
}: QuestionCardProps) {
  const { t, locale, getSubjectLabel } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  // 按渲染模式按需收集图片 blobKey
  const neededBlobKeys = useMemo(() => {
    if (question.renderMode === 'crop_only') {
      const key = question.croppedQuestionBlobKey || question.sourceBlobKey;
      return key ? [key] : [];
    }
    return (question.figures ?? []).map((f) => f.blobKey).filter(Boolean);
  }, [
    question.renderMode,
    question.croppedQuestionBlobKey,
    question.sourceBlobKey,
    question.figures,
  ]);

  const blobUrlMap = useBlobUrls(neededBlobKeys);
  const smilesSvgMap = useSmilesSvgMap(question.figures ?? []);
  const hasSmilesFigures = useMemo(
    () => (question.figures ?? []).some((f) => Boolean(f.smiles?.trim())),
    [question.figures],
  );
  const anyVectorMode = useMemo(
    () =>
      (question.figures ?? []).some(
        (f) => Boolean(f.smiles?.trim()) && f.renderMode === 'vector',
      ),
    [question.figures],
  );

  const handleToggleAllVectorMode = (nextMode: 'image' | 'vector') => {
    void haptics.selection();
    const updatedFigs = (question.figures ?? []).map((fig) =>
      fig.smiles?.trim() ? { ...fig, renderMode: nextMode } : fig,
    );
    void db.questions
      .update(question.id, { figures: updatedFigs, updatedAt: Date.now() })
      .catch(() => undefined);
  };

  const figureUrlMap = useMemo(() => {
    if (question.renderMode !== 'hybrid') return {};
    const map: Record<string, string> = {};
    for (const fig of question.figures ?? []) {
      const url = blobUrlMap[fig.blobKey];
      if (url) {
        map[fig.id] = url;
      }
    }
    return map;
  }, [question.renderMode, question.figures, blobUrlMap]);

  const figureMetaMap = useMemo(() => {
    if (question.renderMode !== 'hybrid') return {};
    const map: Record<string, FigureRenderMeta> = {};
    const figs = question.figures ?? [];
    figs.forEach((fig, idx) => {
      const compact = isCompactFigureBBox(fig.bbox);
      const vectorSvg =
        fig.smiles && fig.renderMode === 'vector' ? smilesSvgMap[fig.id] : undefined;
      map[fig.id] = {
        label: formatFigureDisplayLabel(idx, figs.length, t),
        ...(compact ? { compact: true } : {}),
        ...(vectorSvg ? { vectorSvg } : {}),
      };
    });
    return map;
  }, [question.renderMode, question.figures, smilesSvgMap, t]);

  const renderedHtml = useMemo(() => {
    if (question.renderMode !== 'hybrid') return '';
    return renderMistakeHtml(question.markdownContent, figureUrlMap, figureMetaMap);
  }, [question.renderMode, question.markdownContent, figureUrlMap, figureMetaMap, locale]);

  const cropUrl =
    question.renderMode === 'crop_only'
      ? blobUrlMap[question.croppedQuestionBlobKey || question.sourceBlobKey]
      : undefined;

  // 仅当图文内容真实超出 max-h-[180px] 时显示底部渐隐遮罩，并隔离适配超宽 KaTeX 化学方程式
  const isTabActive = useIsTabActive();
  const contentContainerRef = useRef<HTMLDivElement | null>(null);
  const readingRef = useRef<HTMLDivElement | null>(null);
  const [isContentOverflowing, setIsContentOverflowing] = useState(false);

  useEffect(() => {
    if (question.renderMode !== 'hybrid') {
      setIsContentOverflowing(false);
      return;
    }
    if (!isTabActive) return;
    const el = contentContainerRef.current;
    if (!el) return;

    const checkVerticalOverflow = () => {
      if (el.clientWidth === 0 && el.clientHeight === 0) return;
      setIsContentOverflowing(el.scrollHeight > el.clientHeight + 2);
    };

    const cleanupKatex = observeCardOverflowingKatex(readingRef.current, checkVerticalOverflow);
    checkVerticalOverflow();

    if (typeof ResizeObserver === 'undefined') {
      return cleanupKatex;
    }
    const observer = new ResizeObserver(checkVerticalOverflow);
    observer.observe(el);
    if (el.firstElementChild) {
      observer.observe(el.firstElementChild);
    }
    return () => {
      cleanupKatex();
      observer.disconnect();
    };
  }, [question.renderMode, renderedHtml, isTabActive]);

  const userNote = question.userNote?.trim();
  const m3SelectedStyle: CSSProperties | undefined =
    isAndroidM3 && selected
      ? ({
          '--lg-surface':
            'color-mix(in srgb, var(--md-sys-color-primary-container) 34%, var(--md-sys-color-surface-container-low))',
          backgroundColor: 'var(--lg-surface)',
        } as CSSProperties)
      : undefined;

  return (
    <article
      style={m3SelectedStyle}
      data-selected={!isAndroidM3 && selected ? 'true' : undefined}
      className={`${
        isAndroidM3
          ? `${selected ? 'm3-card-elevated ring-2 ring-[var(--md-sys-color-primary)]' : 'lg-card'} m3-state-layer`
          : 'lg-card active:scale-[0.985]'
      } library-question-card group relative min-w-0 w-full cursor-pointer overflow-hidden p-4 transition-all duration-200`}
    >
      <button
        type="button"
        aria-label={getSubjectLabel(question.subject || '其他')}
        onClick={() => onEdit(question)}
        className="absolute inset-0 z-0 cursor-pointer rounded-[inherit] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--lg-accent)]"
      />
      {/* 极简元数据单行：勾选圈 + 学科 · 日期 · 文件夹/标签 */}
      <div className="pointer-events-none relative z-[1] mb-2.5 flex items-center gap-2.5">
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          data-checked={selected}
          aria-label={selected ? t('questionCard.deselectAria') : t('questionCard.selectAria')}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSelect(question.id);
          }}
          className="lg-check pointer-events-auto relative z-10"
        >
          <Check className="h-3.5 w-3.5" strokeWidth={2.75} />
        </button>

        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] tabular-nums text-[var(--lg-text-secondary)]">
          <span className="lg-tag">
            {getSubjectLabel(question.subject || '其他')}
          </span>
          <span aria-hidden="true" className="text-[var(--lg-text-quaternary)]">·</span>
          <span className="shrink-0 text-[var(--lg-text-tertiary)]">
            {formatShortDate(question.createdAt)}
          </span>
          {folder && (
            <>
              <span aria-hidden="true" className="text-[var(--lg-text-quaternary)]">·</span>
              <span className="inline-flex min-w-0 items-center gap-1 truncate text-[var(--lg-text-tertiary)]">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: folder.color || 'var(--lg-text-tertiary)' }}
                />
                <span className="truncate">{folder.name}</span>
              </span>
            </>
          )}
          {Array.isArray(question.tags) && question.tags.length > 0 && (
            <>
              <span aria-hidden="true" className="hidden text-[var(--lg-text-quaternary)] sm:inline">·</span>
              <span className="hidden truncate text-[var(--lg-text-tertiary)] sm:inline">
                {question.tags.slice(0, 2).map((tag) => `#${tag}`).join(' ')}
              </span>
            </>
          )}
        </div>
      </div>

      {/* 题目内容主体（两行摘要截断 + 阅读级公式排版） */}
      {question.renderMode === 'crop_only' ? (
        <div className="pointer-events-none relative z-[1] overflow-hidden rounded-[10px] border border-[var(--lg-separator)] bg-white p-1.5">
          {cropUrl ? (
            <img
              src={cropUrl}
              alt={t('questionCard.cropAlt')}
              loading="lazy"
              className="max-h-36 w-full rounded-[6px] object-contain"
            />
          ) : (
            <div className="flex h-20 items-center justify-center text-[13px] text-slate-500">
              {t('questionCard.cropLoading')}
            </div>
          )}
        </div>
      ) : (
        <div className="pointer-events-none relative z-[1] min-w-0 w-full">
          <div ref={contentContainerRef} className="relative min-w-0 w-full max-h-[180px] overflow-hidden">
            {renderedHtml ? (
              <div
                ref={readingRef}
                data-size="compact"
                className="lg-reading min-w-0 w-full overflow-x-hidden text-[14.5px] leading-[1.6]"
                dangerouslySetInnerHTML={{ __html: renderedHtml }}
              />
            ) : (
              <p className="text-[13px] text-[var(--lg-text-tertiary)]">
                {t('questionCard.emptyContent')}
              </p>
            )}
            {isContentOverflowing && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-5"
                style={{
                  background: 'linear-gradient(to top, var(--lg-surface) 0%, transparent 100%)',
                }}
              />
            )}
          </div>
          {(() => {
            const figs = question.figures ?? [];
            if (figs.length === 0) return null;
            const unembedded = figs.filter(
              (fig) => !question.markdownContent.includes(`{{${fig.id}}}`),
            );
            if (unembedded.length === 0) return null;
            return (
              <div className="mt-2.5 flex flex-wrap gap-2">
                {unembedded.map((fig) => {
                  const figIndex = figs.indexOf(fig);
                  const url = blobUrlMap[fig.blobKey];
                  const vectorSvg =
                    fig.smiles && fig.renderMode === 'vector' ? smilesSvgMap[fig.id] : undefined;
                  const label = formatFigureDisplayLabel(figIndex, figs.length, t);
                  if (!url && !vectorSvg) return null;
                  return (
                    <figure
                      key={fig.id}
                      className="overflow-hidden rounded-lg border border-[var(--lg-separator)] bg-white p-1"
                    >
                      {vectorSvg ? (
                        <div
                          className="max-h-[112px] w-auto max-w-full overflow-hidden [&>svg]:max-h-[112px] [&>svg]:w-auto [&>svg]:max-w-full"
                          aria-label={label}
                          dangerouslySetInnerHTML={{ __html: vectorSvg }}
                        />
                      ) : (
                        <img
                          src={url}
                          alt={label}
                          loading="lazy"
                          className="max-h-[112px] w-auto max-w-full rounded-lg object-contain"
                        />
                      )}
                    </figure>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

      {/* SMILES 单分子原图 / 矢量双视图切换胶囊 */}
      {question.renderMode === 'hybrid' && hasSmilesFigures && (
        <div
          className="pointer-events-auto relative z-10 mt-2.5 flex flex-wrap items-center justify-between gap-2"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="inline-flex items-center rounded-full bg-[var(--lg-surface-secondary)] p-0.5 text-[11px] font-medium">
            <button
              type="button"
              onClick={() => handleToggleAllVectorMode('image')}
              className={`rounded-full px-2.5 py-0.5 transition ${
                !anyVectorMode
                  ? 'bg-[var(--lg-surface)] text-[var(--lg-text)] shadow-sm'
                  : 'text-[var(--lg-text-secondary)]'
              }`}
            >
              {t('reviewCard.figViewOriginal')}
            </button>
            <button
              type="button"
              onClick={() => handleToggleAllVectorMode('vector')}
              className={`rounded-full px-2.5 py-0.5 transition ${
                anyVectorMode
                  ? 'bg-[var(--lg-surface)] text-[var(--lg-accent)] shadow-sm'
                  : 'text-[var(--lg-text-secondary)]'
              }`}
            >
              {t('reviewCard.figViewVector')}
            </button>
          </div>
          {anyVectorMode && (
            <span className="pointer-events-none text-[11px] text-[var(--lg-text-tertiary)]">
              {t('reviewCard.smilesVectorDisclaimer')}
            </span>
          )}
        </div>
      )}

      {/* 用户手记（iOS/Web 为灰底圆角笔记条，Android/鸿蒙保留左侧细竖线） */}
      {userNote && (
        <div className="pointer-events-none relative z-[1] mt-3">
          <p className="lg-note line-clamp-2">{userNote}</p>
        </div>
      )}
    </article>
  );
});
