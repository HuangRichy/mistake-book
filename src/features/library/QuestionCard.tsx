import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Folder } from 'lucide-react';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { renderMistakeHtml } from '../../utils/markdown';

function formatShortDate(ts: number): string {
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hours}:${minutes}`;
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

  const renderedHtml = useMemo(() => {
    if (question.renderMode !== 'hybrid') return '';
    return renderMistakeHtml(question.markdownContent, figureUrlMap);
  }, [question.renderMode, question.markdownContent, figureUrlMap]);

  const cropUrl =
    question.renderMode === 'crop_only'
      ? blobUrlMap[question.croppedQuestionBlobKey || question.sourceBlobKey]
      : undefined;

  // 仅当图文内容真实超出 max-h-64 时显示底部渐隐遮罩，短题卡片保持清爽
  const contentContainerRef = useRef<HTMLDivElement | null>(null);
  const [isContentOverflowing, setIsContentOverflowing] = useState(false);

  useEffect(() => {
    if (question.renderMode !== 'hybrid') {
      setIsContentOverflowing(false);
      return;
    }
    const el = contentContainerRef.current;
    if (!el) return;

    const checkOverflow = () => {
      setIsContentOverflowing(el.scrollHeight > el.clientHeight + 2);
    };
    checkOverflow();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(checkOverflow);
    observer.observe(el);
    if (el.firstElementChild) {
      observer.observe(el.firstElementChild);
    }
    return () => observer.disconnect();
  }, [question.renderMode, renderedHtml]);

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
      className={`lg-card group relative cursor-pointer p-4 transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--lg-accent)] active:scale-[0.992] ${
        selected ? 'ring-2 ring-[var(--lg-accent)]' : ''
      }`}
    >
      {/* 卡片顶部元信息栏：勾选框 + 中性灰学科微字 + 来源文件夹 + 时间 */}
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            role="checkbox"
            aria-checked={selected}
            aria-label={selected ? '取消勾选此错题' : '勾选此错题用于打印'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(question.id);
            }}
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-all duration-200 active:scale-90 ${
              selected
                ? 'border-[var(--lg-accent)] bg-[var(--lg-accent)] text-white shadow-sm'
                : 'border-[var(--lg-text-tertiary)]/50 bg-transparent text-transparent'
            }`}
          >
            <Check className="h-3 w-3" strokeWidth={2.75} />
          </button>

          <span className="shrink-0 rounded-md bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
            {question.subject || '其他'}
          </span>

          {folder && (
            <span className="inline-flex min-w-0 max-w-[120px] items-center gap-1 text-[11px] text-[var(--lg-text-tertiary)]">
              <Folder
                className="h-3 w-3 shrink-0"
                style={folder.color ? { color: folder.color } : undefined}
              />
              <span className="truncate">{folder.name}</span>
            </span>
          )}
        </div>

        <span className="shrink-0 text-[11px] text-[var(--lg-text-tertiary)]">
          {formatShortDate(question.createdAt)}
        </span>
      </div>

      {/* 题目内容主体 */}
      {question.renderMode === 'crop_only' ? (
        <div className="overflow-hidden rounded-xl bg-white p-1.5">
          {cropUrl ? (
            <img
              src={cropUrl}
              alt="整题裁剪图"
              loading="lazy"
              className="max-h-64 w-full object-contain"
            />
          ) : (
            <div className="flex h-24 items-center justify-center text-[12px] text-slate-400">
              正在加载裁剪图…
            </div>
          )}
        </div>
      ) : (
        <div ref={contentContainerRef} className="relative max-h-64 overflow-hidden">
          <div
            className="no-scrollbar overflow-x-auto text-[15px] leading-[1.6] text-[var(--lg-text)] [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mb-1.5 [&_p:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5"
            dangerouslySetInnerHTML={{
              __html:
                renderedHtml ||
                '<p class="text-xs opacity-50">（空白题干）</p>',
            }}
          />
          {isContentOverflowing && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-6"
              style={{
                background: 'linear-gradient(to top, var(--lg-surface) 10%, transparent 100%)',
              }}
            />
          )}
        </div>
      )}

      {/* 标签与克制 1 行错因笔记摘要 */}
      {(() => {
        const uniqueTags = Array.isArray(question.tags)
          ? Array.from(new Set(question.tags.map((t) => t.trim()).filter(Boolean)))
          : [];
        const note = question.userNote?.trim();
        if (uniqueTags.length === 0 && !note) return null;
        return (
          <div className="mt-3 space-y-2 border-t border-[var(--lg-separator)] pt-2.5">
            {uniqueTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {uniqueTags.slice(0, 5).map((tag) => (
                  <span
                    key={tag}
                    className="text-[11px] text-[var(--lg-text-tertiary)]"
                  >
                    #{tag}
                  </span>
                ))}
                {uniqueTags.length > 5 && (
                  <span className="text-[11px] text-[var(--lg-text-tertiary)]">
                    +{uniqueTags.length - 5}
                  </span>
                )}
              </div>
            )}
            {note && (
              <p className="truncate border-l-2 border-[var(--lg-separator)] pl-2.5 text-[12px] text-[var(--lg-text-secondary)]">
                {note}
              </p>
            )}
          </div>
        );
      })()}
    </article>
  );
});
