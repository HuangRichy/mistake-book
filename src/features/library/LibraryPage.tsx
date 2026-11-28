import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BookOpen,
  CheckSquare,
  ChevronDown,
  FolderCog,
  FolderInput,
  Printer,
  RotateCcw,
  Search,
  Square,
  X,
} from 'lucide-react';
import { db, FOLDER_COLOR_PRESETS } from '../../db';
import type { FolderItem, MistakeQuestion } from '../../types/schema';
import { haptics } from '../../utils/haptics';
import { BatchMoveFolderSheet, FolderManageSheet } from './FolderManageSheet';
import { QuestionCard } from './QuestionCard';
import { QuestionEditSheet, SUBJECT_OPTIONS } from './QuestionEditSheet';

const FILTER_SUBJECTS = ['全部', ...SUBJECT_OPTIONS] as const;
type SubjectFilter = (typeof FILTER_SUBJECTS)[number];

const FOLDER_FILTER_ALL = '__all__';
const FOLDER_FILTER_UNCATEGORIZED = '__uncategorized__';
type FolderFilter = typeof FOLDER_FILTER_ALL | typeof FOLDER_FILTER_UNCATEGORIZED | string;

const PAGE_SIZE = 25;
const EMPTY_QUESTIONS: MistakeQuestion[] = [];
const EMPTY_FOLDERS: FolderItem[] = [];

export interface LibraryPageProps {
  selectedIds: string[];
  onToggleSelect: (id: string) => void;
  onSetSelectedIds: Dispatch<SetStateAction<string[]>>;
  onGoPrint: (ids: string[]) => void;
}

export function LibraryPage({
  selectedIds,
  onToggleSelect,
  onSetSelectedIds,
  onGoPrint,
}: LibraryPageProps) {
  const [activeFolder, setActiveFolder] = useState<FolderFilter>(FOLDER_FILTER_ALL);
  const [activeSubject, setActiveSubject] = useState<SubjectFilter>('全部');
  const [searchKeyword, setSearchKeyword] = useState('');
  const deferredSearchKeyword = useDeferredValue(searchKeyword);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [folderManageOpen, setFolderManageOpen] = useState(false);
  const [batchMoveOpen, setBatchMoveOpen] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);

  // 使用 useLiveQuery 响应式读取未删除错题，按 createdAt 倒序排列
  const questions = useLiveQuery(
    async () => {
      const list = await db.questions.orderBy('createdAt').reverse().toArray();
      return list.filter((q) => q.deleted !== true);
    },
    [],
    undefined as MistakeQuestion[] | undefined,
  );

  // 响应式读取未删除来源文件夹，按创建时间正序排列
  const folders = useLiveQuery(
    async () => {
      const list = await db.folders.orderBy('createdAt').toArray();
      return list.filter((f) => f.deleted !== true);
    },
    [],
    undefined as FolderItem[] | undefined,
  );

  const allQuestions = questions ?? EMPTY_QUESTIONS;
  const activeFolders = folders ?? EMPTY_FOLDERS;
  const isLoading = questions === undefined;

  const folderMap = useMemo(() => {
    const map = new Map<string, FolderItem>();
    for (const f of activeFolders) {
      map.set(f.id, f);
    }
    return map;
  }, [activeFolders]);

  // 若当前筛选的文件夹被远端同步删除，自动切回「全部」
  useEffect(() => {
    if (
      folders !== undefined &&
      activeFolder !== FOLDER_FILTER_ALL &&
      activeFolder !== FOLDER_FILTER_UNCATEGORIZED &&
      !folderMap.has(activeFolder)
    ) {
      setActiveFolder(FOLDER_FILTER_ALL);
    }
  }, [folders, activeFolder, folderMap]);

  // 自动淡出批量归档轻提示
  useEffect(() => {
    if (!archiveNotice) return;
    const timer = window.setTimeout(() => setArchiveNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [archiveNotice]);

  // 统计各来源文件夹及「未分类」有效题数
  const { folderCounts, uncategorizedCount } = useMemo(() => {
    const counts: Record<string, number> = {};
    let uncategorized = 0;
    for (const q of allQuestions) {
      const fid = q.folderId?.trim();
      if (fid && folderMap.has(fid)) {
        counts[fid] = (counts[fid] ?? 0) + 1;
      } else {
        uncategorized += 1;
      }
    }
    return { folderCounts: counts, uncategorizedCount: uncategorized };
  }, [allQuestions, folderMap]);

  // 先按来源文件夹筛选，再基于该集合统计各学科题数
  const folderFilteredQuestions = useMemo(() => {
    if (activeFolder === FOLDER_FILTER_ALL) {
      return allQuestions;
    }
    if (activeFolder === FOLDER_FILTER_UNCATEGORIZED) {
      return allQuestions.filter((q) => {
        const fid = q.folderId?.trim();
        return !fid || !folderMap.has(fid);
      });
    }
    return allQuestions.filter((q) => q.folderId === activeFolder);
  }, [allQuestions, activeFolder, folderMap]);

  // 各学科题目数量统计（未归类到预设 5 大科目的均归入“其他”）
  const subjectCounts = useMemo(() => {
    const counts: Record<string, number> = { 全部: folderFilteredQuestions.length };
    const coreSubjects = new Set<string>(['数学', '物理', '化学', '英语', '语文']);
    for (const q of folderFilteredQuestions) {
      const normalized = coreSubjects.has(q.subject) ? q.subject : '其他';
      counts[normalized] = (counts[normalized] ?? 0) + 1;
    }
    return counts;
  }, [folderFilteredQuestions]);

  // 文件夹 + 学科 + 延迟防抖关键词复合筛选
  const filteredQuestions = useMemo(() => {
    const keyword = deferredSearchKeyword.trim().toLowerCase();
    const coreSubjects = new Set<string>(['数学', '物理', '化学', '英语', '语文']);

    return folderFilteredQuestions.filter((q) => {
      if (activeSubject !== '全部') {
        const normalized = coreSubjects.has(q.subject) ? q.subject : '其他';
        if (normalized !== activeSubject) {
          return false;
        }
      }

      if (!keyword) {
        return true;
      }

      const folderName = q.folderId ? folderMap.get(q.folderId)?.name ?? '' : '';
      const haystack = [
        q.subject,
        folderName,
        q.markdownContent,
        q.userNote ?? '',
        q.aiAnalysis ?? '',
        ...(q.tags ?? []),
      ]
        .join(' ')
        .toLowerCase();

      return haystack.includes(keyword);
    });
  }, [folderFilteredQuestions, activeSubject, deferredSearchKeyword, folderMap]);

  // 切换文件夹、学科或搜索词时重置分页数量，控制首屏 DOM 与图片解码峰值
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [activeFolder, activeSubject, deferredSearchKeyword]);

  const visibleQuestions = useMemo(
    () => filteredQuestions.slice(0, visibleCount),
    [filteredQuestions, visibleCount],
  );
  const remainingCount = Math.max(0, filteredQuestions.length - visibleQuestions.length);

  // 仅保留当前仍未删除的有效选中 ID
  const activeIdSet = useMemo(
    () => new Set(allQuestions.map((q) => q.id)),
    [allQuestions],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => activeIdSet.has(id)),
    [selectedIds, activeIdSet],
  );

  // 删除或同步删除题目后，自动清理 selectedPrintIds 中的失效 ID
  useEffect(() => {
    if (isLoading || selectedIds.length === 0) return;
    if (validSelectedIds.length !== selectedIds.length) {
      onSetSelectedIds(validSelectedIds);
    }
  }, [isLoading, selectedIds.length, validSelectedIds, onSetSelectedIds]);

  const allFilteredSelected =
    filteredQuestions.length > 0 &&
    filteredQuestions.every((q) => selectedSet.has(q.id));

  // 一键全选 / 取消全选当前筛选结果（单次状态更新 + 震动一次）
  const handleToggleSelectFiltered = () => {
    void haptics.selection();
    const filteredIds = filteredQuestions.map((q) => q.id);
    const filteredIdSet = new Set(filteredIds);
    if (allFilteredSelected) {
      onSetSelectedIds((prev) => prev.filter((id) => !filteredIdSet.has(id)));
    } else {
      onSetSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of filteredIds) {
          next.add(id);
        }
        return Array.from(next);
      });
    }
  };

  // 清空所有勾选（单次状态更新 + 震动一次）
  const handleClearSelection = () => {
    void haptics.impactLight();
    onSetSelectedIds([]);
  };

  const handleEditQuestion = useCallback((q: MistakeQuestion) => {
    void haptics.impactLight();
    setEditingId(q.id);
  }, []);

  const handleDeletedQuestion = useCallback(
    (deletedId: string) => {
      onSetSelectedIds((prev) => prev.filter((id) => id !== deletedId));
    },
    [onSetSelectedIds],
  );

  const editingQuestion = useMemo(
    () => (editingId ? allQuestions.find((q) => q.id === editingId) ?? null : null),
    [editingId, allQuestions],
  );

  const activeFolderLabel =
    activeFolder === FOLDER_FILTER_ALL
      ? null
      : activeFolder === FOLDER_FILTER_UNCATEGORIZED
        ? '未分类'
        : folderMap.get(activeFolder)?.name ?? null;

  const hasFloatingBar = validSelectedIds.length > 0;

  return (
    <div className={`flex min-h-full flex-col ${hasFloatingBar ? 'pb-24' : 'pb-4'}`}>
      {/* 顶部液态玻璃搜索胶囊 + 来源文件夹胶囊条 + 学科药丸 */}
      <div className="space-y-2.5 px-4 pt-1">
        {/* 液态玻璃搜索胶囊 + 右上角极轻量快速打印图标按钮 */}
        <div className="flex items-center gap-2">
          <div className="lg-capsule relative flex h-11 min-w-0 flex-1 items-center px-3.5">
            <Search className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]" />
            <input
              type="search"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              placeholder="搜索题干、公式、来源、标签、笔记..."
              aria-label="搜索错题"
              className="h-full w-full bg-transparent pl-2.5 pr-7 text-[14px] text-[var(--lg-text)] placeholder:text-[var(--lg-text-tertiary)] focus:outline-none"
            />
            {searchKeyword && (
              <button
                type="button"
                onClick={() => {
                  void haptics.impactLight();
                  setSearchKeyword('');
                }}
                aria-label="清空搜索词"
                className="absolute right-2.5 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)] active:scale-90"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => onGoPrint(validSelectedIds)}
            title={
              validSelectedIds.length > 0
                ? `去排版打印已选 ${validSelectedIds.length} 题`
                : '快速打印最近错题'
            }
            aria-label={
              validSelectedIds.length > 0
                ? `去排版打印已选 ${validSelectedIds.length} 题`
                : '快速打印最近错题'
            }
            className="lg-pill-btn relative flex h-11 w-11 shrink-0 items-center justify-center text-[var(--lg-accent)] active:scale-95"
          >
            <Printer className="h-[18px] w-[18px]" />
            {validSelectedIds.length > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--lg-accent)] px-1 text-[9px] font-bold leading-none text-white shadow-sm">
                {validSelectedIds.length > 99 ? '99+' : validSelectedIds.length}
              </span>
            )}
          </button>
        </div>

        {/* 横向来源文件夹胶囊条 */}
        <div
          role="tablist"
          aria-label="按来源文件夹筛选"
          className="no-scrollbar -mx-4 -my-1.5 flex items-center gap-2 overflow-x-auto px-4 py-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeFolder === FOLDER_FILTER_ALL}
            data-active={activeFolder === FOLDER_FILTER_ALL}
            onClick={() => {
              if (activeFolder !== FOLDER_FILTER_ALL) {
                void haptics.selection();
                setActiveFolder(FOLDER_FILTER_ALL);
              }
            }}
            className="lg-chip shrink-0 px-3 py-1.5 text-[12px] font-semibold"
          >
            <span>全部来源</span>
            {allQuestions.length > 0 && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  activeFolder === FOLDER_FILTER_ALL
                    ? 'bg-white/25 text-white'
                    : 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                }`}
              >
                {allQuestions.length}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeFolder === FOLDER_FILTER_UNCATEGORIZED}
            data-active={activeFolder === FOLDER_FILTER_UNCATEGORIZED}
            onClick={() => {
              if (activeFolder !== FOLDER_FILTER_UNCATEGORIZED) {
                void haptics.selection();
                setActiveFolder(FOLDER_FILTER_UNCATEGORIZED);
              }
            }}
            className="lg-chip shrink-0 px-3 py-1.5 text-[12px] font-semibold"
          >
            <span>未分类</span>
            {uncategorizedCount > 0 && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  activeFolder === FOLDER_FILTER_UNCATEGORIZED
                    ? 'bg-white/25 text-white'
                    : 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                }`}
              >
                {uncategorizedCount}
              </span>
            )}
          </button>

          {activeFolders.map((folder) => {
            const isActive = activeFolder === folder.id;
            const count = folderCounts[folder.id] ?? 0;
            return (
              <button
                key={folder.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-active={isActive}
                onClick={() => {
                  if (!isActive) {
                    void haptics.selection();
                    setActiveFolder(folder.id);
                  }
                }}
                className="lg-chip shrink-0 px-3 py-1.5 text-[12px] font-semibold"
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: isActive
                      ? '#ffffff'
                      : folder.color || FOLDER_COLOR_PRESETS[0],
                  }}
                />
                <span className="max-w-[132px] truncate">{folder.name}</span>
                {count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                      isActive
                        ? 'bg-white/25 text-white'
                        : 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              setFolderManageOpen(true);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-[var(--lg-accent)]/50 bg-[var(--lg-accent-soft)]/70 px-3 py-1.5 text-[12px] font-semibold text-[var(--lg-accent)] active:scale-95"
          >
            <FolderCog className="h-3.5 w-3.5" />
            <span>管理 / + 新建</span>
          </button>
        </div>

        {/* 横向滑动液态玻璃学科药丸 */}
        <div
          role="tablist"
          aria-label="按学科筛选"
          className="no-scrollbar -mx-4 -my-1.5 flex gap-2 overflow-x-auto px-4 py-2"
        >
          {FILTER_SUBJECTS.map((subj) => {
            const isActive = activeSubject === subj;
            const count = subjectCounts[subj] ?? 0;
            return (
              <button
                key={subj}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-active={isActive}
                onClick={() => {
                  if (activeSubject !== subj) {
                    void haptics.selection();
                    setActiveSubject(subj);
                  }
                }}
                className="lg-chip shrink-0 px-3.5 py-1.5 text-[12px] font-semibold"
              >
                <span>{subj}</span>
                {count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                      isActive
                        ? 'bg-white/25 text-white'
                        : 'bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {archiveNotice && (
          <div className="flex items-center justify-between rounded-2xl border border-[var(--lg-green)]/30 bg-[var(--lg-green-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-green)]">
            <span>{archiveNotice}</span>
            <button
              type="button"
              onClick={() => setArchiveNotice(null)}
              aria-label="关闭提示"
              className="rounded-full p-0.5"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 统计与批量勾选栏 */}
        {!isLoading && allQuestions.length > 0 && (
          <div className="flex items-center justify-between px-1 pt-0.5 text-[12px] text-[var(--lg-text-secondary)]">
            <span className="min-w-0 truncate">
              共{' '}
              <strong className="font-semibold text-[var(--lg-text)]">
                {filteredQuestions.length}
              </strong>{' '}
              道错题
              {activeFolderLabel ? ` · ${activeFolderLabel}` : ''}
              {activeSubject !== '全部' ? ` · ${activeSubject}` : ''}
            </span>
            {filteredQuestions.length > 0 && (
              <button
                type="button"
                onClick={handleToggleSelectFiltered}
                className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-semibold text-[var(--lg-accent)] active:bg-[var(--lg-accent-soft)]"
              >
                {allFilteredSelected ? (
                  <>
                    <CheckSquare className="h-3.5 w-3.5" />
                    取消全选
                  </>
                ) : (
                  <>
                    <Square className="h-3.5 w-3.5" />
                    全选当前
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 错题列表区域（内容阅读层：高对比度纯洁卡片） */}
      <div className="flex-1 space-y-3 px-4 pt-3">
        {isLoading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((idx) => (
              <div key={idx} className="lg-card h-32 animate-pulse p-4">
                <div className="mb-3 flex gap-2">
                  <div className="h-5 w-12 rounded-full bg-[var(--lg-surface-tertiary)]" />
                  <div className="h-5 w-16 rounded-full bg-[var(--lg-surface-secondary)]" />
                </div>
                <div className="space-y-2">
                  <div className="h-3.5 w-full rounded bg-[var(--lg-surface-secondary)]" />
                  <div className="h-3.5 w-4/5 rounded bg-[var(--lg-surface-secondary)]" />
                </div>
              </div>
            ))}
          </div>
        ) : allQuestions.length === 0 ? (
          <div className="lg-card mt-8 flex flex-col items-center justify-center border-dashed px-6 py-12 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--lg-accent-soft)] text-[var(--lg-accent)]">
              <BookOpen className="h-6 w-6" />
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--lg-text)]">
              错题本还是空的
            </h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--lg-text-secondary)]">
              切换到下方「拍题」标签页，拍照识别试卷错题后将自动归档到这里。
            </p>
          </div>
        ) : filteredQuestions.length === 0 ? (
          <div className="lg-card mt-8 flex flex-col items-center justify-center border-dashed px-6 py-10 text-center">
            <p className="text-[15px] font-semibold text-[var(--lg-text)]">
              没有找到匹配的错题
            </p>
            <p className="mt-1 text-[12px] text-[var(--lg-text-secondary)]">
              试试更换关键词、来源文件夹或切换回「全部」学科查看
            </p>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setActiveFolder(FOLDER_FILTER_ALL);
                setActiveSubject('全部');
                setSearchKeyword('');
              }}
              className="lg-pill-btn mt-4 h-9 px-4 text-[12px] font-semibold"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重置筛选条件
            </button>
          </div>
        ) : (
          <>
            {visibleQuestions.map((question) => (
              <QuestionCard
                key={question.id}
                question={question}
                folder={question.folderId ? folderMap.get(question.folderId) : undefined}
                selected={selectedSet.has(question.id)}
                onToggleSelect={onToggleSelect}
                onEdit={handleEditQuestion}
              />
            ))}

            {remainingCount > 0 && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={() => {
                    void haptics.impactLight();
                    setVisibleCount((prev) => prev + PAGE_SIZE);
                  }}
                  className="lg-pill-btn h-10 px-5 text-[13px] font-semibold text-[var(--lg-accent)]"
                >
                  <ChevronDown className="h-4 w-4" />
                  <span>加载更多（剩余 {remainingCount} 题）</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* 形态变化悬浮液态玻璃操作胶囊（位于悬浮 Tab 胶囊上方，支持批量归档与去打印） */}
      {hasFloatingBar && (
        <div
          className="no-print lg-animate-spring-up fixed left-3 right-3 z-30 mx-auto max-w-md"
          style={{ bottom: 'calc(84px + env(safe-area-inset-bottom))' }}
        >
          <div className="lg-capsule flex items-center justify-between gap-1.5 p-1.5 pl-2.5">
            <button
              type="button"
              onClick={handleClearSelection}
              aria-label="清空已选"
              className="inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--lg-surface-tertiary)]/80 px-2.5 text-[12px] font-medium text-[var(--lg-text-secondary)] transition active:scale-95"
            >
              <X className="h-3.5 w-3.5" />
              <span>清空</span>
            </button>

            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                setBatchMoveOpen(true);
              }}
              className="lg-pill-btn h-9 shrink-0 whitespace-nowrap px-3 text-[12px] font-semibold text-[var(--lg-text)]"
            >
              <FolderInput className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
              <span>移至文件夹</span>
            </button>

            <button
              type="button"
              onClick={() => onGoPrint(validSelectedIds)}
              className="lg-primary-pill h-10 min-w-0 flex-1 whitespace-nowrap px-3 text-[12px] font-semibold"
            >
              <Printer className="h-4 w-4 shrink-0" />
              <span className="truncate">去排版打印 ({validSelectedIds.length})</span>
            </button>
          </div>
        </div>
      )}

      {/* 来源文件夹管理抽屉 */}
      {folderManageOpen && (
        <FolderManageSheet
          folders={activeFolders}
          folderCounts={folderCounts}
          onClose={() => setFolderManageOpen(false)}
          onDeletedFolder={(deletedId) => {
            if (activeFolder === deletedId) {
              setActiveFolder(FOLDER_FILTER_ALL);
            }
          }}
        />
      )}

      {/* 批量移至文件夹抽屉 */}
      {batchMoveOpen && (
        <BatchMoveFolderSheet
          selectedIds={validSelectedIds}
          folders={activeFolders}
          onClose={() => setBatchMoveOpen(false)}
          onMoved={(targetName, movedCount) => {
            onSetSelectedIds([]);
            setArchiveNotice(
              movedCount > 0
                ? `已将 ${movedCount} 道错题移至「${targetName}」`
                : `所选错题已在「${targetName}」中`,
            );
          }}
        />
      )}

      {/* iOS 27 悬浮圆角底部编辑抽屉（条件挂载 + key 隔离，杜绝状态残留） */}
      {editingQuestion && (
        <QuestionEditSheet
          key={editingQuestion.id}
          question={editingQuestion}
          onClose={() => setEditingId(null)}
          onDeleted={handleDeletedQuestion}
        />
      )}
    </div>
  );
}
