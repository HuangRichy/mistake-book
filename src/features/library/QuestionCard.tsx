import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { isCompactFigureBBox } from '../../utils/inkAwareCrop';
import { observeCardOverflowingKatex, renderMistakeHtml } from '../../utils/markdown';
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
    const map: Record<string, { compact?: boolean }> = {};
    for (const fig of question.figures ?? []) {
      if (isCompactFigureBBox(fig.bbox)) {
        map[fig.id] = { compact: true };
      }
    }
    return map;
  }, [question.renderMode, question.figures]);

  const renderedHtml = useMemo(() => {
    if (question.renderMode !== 'hybrid') return '';
    return renderMistakeHtml(question.markdownContent, figureUrlMap, figureMetaMap);
  }, [question.renderMode, question.markdownContent, figureUrlMap, figureMetaMap, locale]);

  const cropUrl =
    question.renderMode === 'crop_only'
      ? blobUrlMap[question.croppedQuestionBlobKey || question.sourceBlobKey]
      : undefined;

  // 仅当图文内容真实超出 max-h-64 时显示底部渐隐遮罩，并隔离适配超宽 KaTeX 化学方程式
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
      role="button"
      tabIndex={0}
      onClick={() => onEdit(question)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onEdit(question);
        }
      }}
      style={m3SelectedStyle}
      className={`${
        isAndroidM3
          ? `${selected ? 'm3-card-elevated ring-2 ring-[var(--md-sys-color-primary)]' : 'lg-card'} m3-state-layer`
          : `lg-card active:scale-[0.992] ${selected ? 'ring-[1.5px] ring-[var(--lg-accent)]' : ''}`
      } group relative min-w-0 w-full cursor-pointer overflow-hidden p-4 transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lg-accent)]`}
    >
      {/* 极简顶行：勾选圈 + 微字学科/来源 + 日期 */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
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
            className="lg-check"
          >
            <Check className="h-3.5 w-3.5" strokeWidth={2.75} />
          </button>

          <span className="lg-tag">{getSubjectLabel(question.subject || '其他')}</span>

          {folder && (
            <span className="lg-meta inline-flex min-w-0 max-w-[140px] items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: folder.color || 'var(--lg-text-tertiary)' }}
              />
              <span className="truncate">{folder.name}</span>
            </span>
          )}
        </div>

        <span className="lg-meta shrink-0 text-[var(--lg-text-tertiary)]">
          {formatShortDate(question.createdAt)}
        </span>
      </div>

      {/* 题目内容主体（阅读级排版） */}
      {question.renderMode === 'crop_only' ? (
        <div className="overflow-hidden rounded-[12px] bg-white p-2">
          {cropUrl ? (
            <img
              src={cropUrl}
              alt={t('questionCard.cropAlt')}
              loading="lazy"
              className="max-h-64 w-full rounded-[6px] object-contain"
            />
          ) : (
            <div className="flex h-24 items-center justify-center text-[13px] text-slate-500">
              {t('questionCard.cropLoading')}
            </div>
          )}
        </div>
      ) : (
        <div ref={contentContainerRef} className="relative min-w-0 w-full max-h-64 overflow-hidden">
          {renderedHtml ? (
            <div
              ref={readingRef}
              data-size="compact"
              className="lg-reading min-w-0 w-full overflow-x-hidden"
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
              className="pointer-events-none absolute inset-x-0 bottom-0 h-7"
              style={{
                background: 'linear-gradient(to top, var(--lg-surface) 14%, transparent 100%)',
              }}
            />
          )}
        </div>
      )}

      {/* 左侧细竖线用户手记（Apple Notes 极简留白） */}
      {userNote && (
        <div className="mt-3.5 border-t border-[var(--lg-separator)] pt-3">
          <p className="lg-note line-clamp-2">{userNote}</p>
        </div>
      )}
    </article>
  );
});
