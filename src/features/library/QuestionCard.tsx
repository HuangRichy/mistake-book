import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  FileText,
  Folder,
  Image as ImageIcon,
  NotebookPen,
  PencilLine,
} from 'lucide-react';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { useBlobUrls } from '../../utils/blobUrlPool';
import { renderMistakeHtml } from '../../utils/markdown';

const SUBJECT_BADGE_MAP: Record<string, string> = {
  数学: 'bg-blue-500/12 text-blue-600 dark:text-blue-400',
  物理: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400',
  化学: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  英语: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  语文: 'bg-rose-500/12 text-rose-600 dark:text-rose-400',
  其他: 'bg-slate-500/12 text-slate-600 dark:text-slate-300',
};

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

  const subjectClass =
    SUBJECT_BADGE_MAP[question.subject] ?? SUBJECT_BADGE_MAP['其他'];

  return (
    <article
      onClick={() => onEdit(question)}
      className={`lg-card group relative cursor-pointer p-4 transition-all duration-200 active:scale-[0.992] ${
        selected ? 'ring-2 ring-[var(--lg-accent)]' : ''
      }`}
    >
      {/* 卡片顶部元信息栏 + iOS 圆形勾选框 */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            role="checkbox"
            aria-checked={selected}
            aria-label={selected ? '取消勾选此错题' : '勾选此错题用于打印'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(question.id);
            }}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-all duration-200 active:scale-90 ${
              selected
                ? 'border-[var(--lg-accent)] bg-[var(--lg-accent)] text-white shadow-sm'
                : 'border-[var(--lg-text-tertiary)]/50 bg-[var(--lg-surface-secondary)] text-transparent'
            }`}
          >
            <Check className="h-3.5 w-3.5" strokeWidth={2.75} />
          </button>

          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${subjectClass}`}
          >
            {question.subject || '其他'}
          </span>

          {folder && (
            <span className="inline-flex min-w-0 max-w-[110px] items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
              <Folder
                className="h-3 w-3 shrink-0"
                style={folder.color ? { color: folder.color } : undefined}
              />
              <span className="truncate">{folder.name}</span>
            </span>
          )}

          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]">
            {question.renderMode === 'crop_only' ? (
              <>
                <ImageIcon className="h-3 w-3" />
                整题图
              </>
            ) : (
              <>
                <FileText className="h-3 w-3" />
                图文
              </>
            )}
          </span>

          {question.answerSpaceMm > 0 && (
            <span className="hidden text-[11px] text-[var(--lg-text-tertiary)] sm:inline">
              留白 {question.answerSpaceMm}mm
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--lg-text-tertiary)]">
          <span>{formatShortDate(question.createdAt)}</span>
          <PencilLine className="h-3.5 w-3.5 transition-colors group-hover:text-[var(--lg-accent)]" />
        </div>
      </div>

      {/* 题目内容主体（高对比度纯净阅读区） */}
      {question.renderMode === 'crop_only' ? (
        <div className="overflow-hidden rounded-[18px] border border-[var(--lg-card-border)] bg-white p-2">
          {cropUrl ? (
            <img
              src={cropUrl}
              alt="整题裁剪图"
              loading="lazy"
              className="max-h-64 w-full object-contain"
            />
          ) : (
            <div className="flex h-28 items-center justify-center text-[12px] text-slate-400">
              正在加载裁剪图或暂无原图缓存
            </div>
          )}
          {!question.croppedQuestionBlobKey && (
            <p className="mt-1 text-center text-[11px] text-amber-600">
              尚未生成整题裁剪图，点击卡片可一键裁剪净化
            </p>
          )}
        </div>
      ) : (
        <div ref={contentContainerRef} className="relative max-h-64 overflow-hidden">
          <div
            className="no-scrollbar overflow-x-auto text-[15px] leading-[1.6] text-[var(--lg-text)] [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mb-1.5 [&_p:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5"
            dangerouslySetInnerHTML={{
              __html:
                renderedHtml ||
                '<p class="text-xs opacity-50">（空白题干，点击卡片编辑）</p>',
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

      {/* 标签与错因笔记摘要 */}
      {((question.tags && question.tags.length > 0) || question.userNote) && (
        <div className="mt-3 space-y-2 border-t border-[var(--lg-separator)] pt-2.5">
          {question.tags && question.tags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {question.tags.slice(0, 5).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)]"
                >
                  #{tag}
                </span>
              ))}
              {question.tags.length > 5 && (
                <span className="rounded-full bg-[var(--lg-surface-secondary)] px-2 py-0.5 text-[11px] text-[var(--lg-text-tertiary)]">
                  +{question.tags.length - 5}
                </span>
              )}
            </div>
          )}
          {question.userNote && (
            <div className="flex items-start gap-2 rounded-[16px] bg-[var(--lg-orange-soft)] px-3 py-2 text-[12px] text-[var(--lg-text)]">
              <NotebookPen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--lg-orange)]" />
              <p className="line-clamp-2 leading-snug text-[var(--lg-text-secondary)]">
                {question.userNote}
              </p>
            </div>
          )}
        </div>
      )}
    </article>
  );
});
