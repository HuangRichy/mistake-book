import { useEffect, useState } from 'react';
import {
  Check,
  Folder,
  FolderInput,
  FolderPlus,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import {
  createFolder,
  createFolderAndMoveQuestions,
  FOLDER_COLOR_PRESETS,
  moveQuestionsToFolder,
  softDeleteFolder,
  updateFolder,
} from '../../db';
import type { FolderItem } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { haptics } from '../../utils/haptics';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';

export interface FolderManageSheetProps {
  folders: FolderItem[];
  folderCounts: Record<string, number>;
  onClose: () => void;
  onDeletedFolder?: (deletedFolderId: string) => void;
}

/**
 * 来源文件夹管理抽屉：新建、重命名、选色与软删除（删文件夹时自动将原属题目归入「未分类」）
 */
export function FolderManageSheet({
  folders,
  folderCounts,
  onClose,
  onDeletedFolder,
}: FolderManageSheetProps) {
  useHideNativeTabBar(true);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<string>(FOLDER_COLOR_PRESETS[0]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<string>(FOLDER_COLOR_PRESETS[0]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useBackHandler(true, () => {
    if (busy) return true;
    if (confirmDeleteId) {
      void haptics.impactLight();
      setConfirmDeleteId(null);
      return true;
    }
    if (editingId) {
      void haptics.impactLight();
      setEditingId(null);
      setError(null);
      return true;
    }
    void haptics.impactLight();
    onClose();
    return true;
  });

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  const handleCreate = async () => {
    if (busy) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setError('请输入来源文件夹名称');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createFolder(trimmed, newColor);
      setNewName('');
      void haptics.notifySuccess();
    } catch (err) {
      void haptics.notifyWarning();
      setError(err instanceof Error ? err.message : '新建文件夹失败');
    } finally {
      setBusy(false);
    }
  };

  const handleStartEdit = (folder: FolderItem) => {
    if (busy) return;
    void haptics.impactLight();
    setConfirmDeleteId(null);
    setError(null);
    setEditingId(folder.id);
    setEditName(folder.name);
    setEditColor(folder.color || FOLDER_COLOR_PRESETS[0]);
  };

  const handleSaveEdit = async (id: string) => {
    if (busy) return;
    const trimmed = editName.trim();
    if (!trimmed) {
      setError('文件夹名称不能为空');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await updateFolder(id, { name: trimmed, color: editColor });
      setEditingId(null);
      void haptics.notifySuccess();
    } catch (err) {
      void haptics.notifyWarning();
      setError(err instanceof Error ? err.message : '保存修改失败');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await softDeleteFolder(id);
      setConfirmDeleteId(null);
      if (editingId === id) setEditingId(null);
      void haptics.notifyWarning();
      onDeletedFolder?.(id);
    } catch (err) {
      void haptics.notifyWarning();
      setError(err instanceof Error ? err.message : '删除文件夹失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="管理来源文件夹"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          void haptics.impactLight();
          onClose();
        }
      }}
    >
      <div className="lg-sheet lg-animate-sheet flex max-h-[84dvh] w-full max-w-md flex-col overflow-hidden">
        <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
          <div className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--lg-text-tertiary)]/40" />
          <div className="flex items-center justify-between">
            <div>
              <h3 className="lg-nav-title">来源文件夹管理</h3>
              <p className="text-[11px] text-[var(--lg-text-secondary)]">
                按试卷、讲义或阶段归类错题 · 删除文件夹不删题目
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              aria-label="关闭"
              className="lg-pill-btn h-8 w-8 p-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="no-scrollbar flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {error && (
            <div className="rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-red)]">
              {error}
            </div>
          )}

          {/* 新建来源文件夹 */}
          <div className="lg-card space-y-2.5 p-3.5">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--lg-text)]">
              <FolderPlus className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
              新建来源文件夹
            </span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                disabled={busy}
                value={newName}
                onChange={(e) => {
                  setNewName(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreate();
                  }
                }}
                placeholder="如：高三一模、解三角形讲义"
                maxLength={32}
                className="lg-input h-9 min-w-0 flex-1 px-3 text-[13px] disabled:opacity-60"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCreate()}
                className="lg-primary-pill h-9 shrink-0 whitespace-nowrap px-4 text-[12px] font-semibold"
              >
                创建
              </button>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--lg-text-secondary)]">颜色标签：</span>
              <div className="flex items-center gap-2">
                {FOLDER_COLOR_PRESETS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    disabled={busy}
                    aria-label={`颜色 ${color}`}
                    onClick={() => {
                      void haptics.selection();
                      setNewColor(color);
                    }}
                    className={`h-5 w-5 rounded-full transition-transform disabled:opacity-40 ${
                      newColor === color
                        ? 'scale-125 ring-2 ring-[var(--lg-text)]/40 ring-offset-1'
                        : 'opacity-75'
                    }`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* 已有文件夹列表 */}
          <div className="space-y-2">
            <span className="lg-section-label px-1">已有文件夹（{folders.length}）</span>
            {folders.length === 0 ? (
              <div className="lg-card border-dashed px-4 py-8 text-center text-[12px] text-[var(--lg-text-secondary)]">
                还没有自定义来源文件夹，在上方创建一个吧。
              </div>
            ) : (
              <div className="space-y-2">
                {folders.map((folder) => {
                  const count = folderCounts[folder.id] ?? 0;
                  const isEditing = editingId === folder.id;
                  const isConfirmingDelete = confirmDeleteId === folder.id;

                  return (
                    <div
                      key={folder.id}
                      className="lg-card space-y-2.5 p-3"
                    >
                      {isEditing ? (
                        <div className="space-y-2.5">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              disabled={busy}
                              value={editName}
                              onChange={(e) => {
                                setEditName(e.target.value);
                                if (error) setError(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSaveEdit(folder.id);
                                }
                              }}
                              maxLength={32}
                              className="lg-input h-8 min-w-0 flex-1 px-2.5 text-[13px] disabled:opacity-60"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveEdit(folder.id)}
                              className="lg-primary-pill h-8 shrink-0 px-3 text-[12px] font-semibold"
                            >
                              <Check className="h-3.5 w-3.5" />
                              保存
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setEditingId(null)}
                              className="lg-pill-btn h-8 shrink-0 px-2.5 text-[12px]"
                            >
                              取消
                            </button>
                          </div>
                          <div className="flex items-center gap-2">
                            {FOLDER_COLOR_PRESETS.map((color) => (
                              <button
                                key={color}
                                type="button"
                                disabled={busy}
                                aria-label={`选择颜色 ${color}`}
                                onClick={() => {
                                  void haptics.selection();
                                  setEditColor(color);
                                }}
                                className={`h-4 w-4 rounded-full transition-transform disabled:opacity-40 ${
                                  editColor === color
                                    ? 'scale-125 ring-2 ring-[var(--lg-text)]/40 ring-offset-1'
                                    : 'opacity-75'
                                }`}
                                style={{ backgroundColor: color }}
                              />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-white"
                              style={{
                                backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0],
                              }}
                            >
                              <Folder className="h-3.5 w-3.5" />
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
                                {folder.name}
                              </p>
                              <p className="text-[11px] text-[var(--lg-text-secondary)]">
                                {count} 道错题
                              </p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleStartEdit(folder)}
                              aria-label={`重命名 ${folder.name}`}
                              className="lg-pill-btn h-8 px-2.5 text-[11px] font-medium"
                            >
                              <Pencil className="h-3 w-3" />
                              编辑
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                void haptics.impactLight();
                                setEditingId(null);
                                setConfirmDeleteId((curr) =>
                                  curr === folder.id ? null : folder.id,
                                );
                              }}
                              aria-label={`删除 ${folder.name}`}
                              className="inline-flex h-8 items-center justify-center rounded-full bg-[var(--lg-red-soft)] px-2.5 text-[11px] font-semibold text-[var(--lg-red)] active:scale-95 disabled:opacity-40"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )}

                      {isConfirmingDelete && (
                        <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3 py-2">
                          <span className="text-[11px] font-medium leading-snug text-[var(--lg-red)]">
                            仅删除文件夹，原有 {count} 题将归入「未分类」，不会删除题目。
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConfirmDelete(folder.id)}
                            className="h-7 shrink-0 whitespace-nowrap rounded-full bg-[var(--lg-red)] px-3 text-[11px] font-semibold text-white active:opacity-85 disabled:opacity-50"
                          >
                            确认删除
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface BatchMoveFolderSheetProps {
  selectedIds: string[];
  folders: FolderItem[];
  onClose: () => void;
  onMoved: (targetName: string, movedCount: number) => void;
}

/**
 * 批量移至文件夹底部抽屉（支持一键移入「未分类」、已有文件夹或现场新建并移入）
 */
export function BatchMoveFolderSheet({
  selectedIds,
  folders,
  onClose,
  onMoved,
}: BatchMoveFolderSheetProps) {
  useHideNativeTabBar(true);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useBackHandler(true, () => {
    if (!busy) {
      void haptics.impactLight();
      onClose();
    }
    return true;
  });

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  // 若后台云同步删除导致已选目标题归零，自动关闭批量移动抽屉避免空操作死锁
  useEffect(() => {
    if (selectedIds.length === 0 && !busy) {
      onClose();
    }
  }, [selectedIds.length, busy, onClose]);

  const handleMove = async (folderId: string | undefined, targetName: string) => {
    if (busy || selectedIds.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const movedCount = await moveQuestionsToFolder(selectedIds, folderId);
      void haptics.notifySuccess();
      onMoved(targetName, movedCount);
      onClose();
    } catch (err) {
      void haptics.notifyWarning();
      setError(err instanceof Error ? err.message : '移动失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAndMove = async () => {
    if (busy || selectedIds.length === 0) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setError('请输入新文件夹名称');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { folder: created, movedCount } = await createFolderAndMoveQuestions(
        trimmed,
        FOLDER_COLOR_PRESETS[0],
        selectedIds,
      );
      void haptics.notifySuccess();
      onMoved(created.name, movedCount);
      onClose();
    } catch (err) {
      void haptics.notifyWarning();
      setError(err instanceof Error ? err.message : '新建并移动失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="批量移至来源文件夹"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          void haptics.impactLight();
          onClose();
        }
      }}
    >
      <div className="lg-sheet lg-animate-sheet flex max-h-[78dvh] w-full max-w-md flex-col overflow-hidden">
        <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
          <div className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--lg-text-tertiary)]/40" />
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <FolderInput className="h-4 w-4 text-[var(--lg-accent)]" />
              <h3 className="lg-nav-title">移至文件夹（已选 {selectedIds.length} 题）</h3>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              aria-label="关闭"
              className="lg-pill-btn h-8 w-8 p-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="no-scrollbar flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {error && (
            <div className="rounded-2xl border border-[var(--lg-red)]/30 bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-red)]">
              {error}
            </div>
          )}

          {/* 快捷新建并移入 */}
          <div className="flex items-center gap-2">
            <input
              type="text"
              disabled={busy}
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleCreateAndMove();
                }
              }}
              placeholder="新建文件夹并移入，如：高三一模"
              maxLength={32}
              className="lg-input h-9 min-w-0 flex-1 px-3 text-[13px] disabled:opacity-60"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCreateAndMove()}
              className="lg-primary-pill h-9 shrink-0 whitespace-nowrap px-3.5 text-[12px] font-semibold"
            >
              新建并移入
            </button>
          </div>

          <div className="space-y-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMove(undefined, '未分类')}
              className="lg-card flex w-full items-center justify-between px-3.5 py-3 text-left transition active:scale-[0.99] disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-2.5 text-[13px] font-semibold text-[var(--lg-text)]">
                <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-[var(--lg-surface-tertiary)] text-[var(--lg-text-secondary)]">
                  <Folder className="h-3.5 w-3.5" />
                </span>
                未分类
              </span>
              <span className="text-[11px] text-[var(--lg-text-tertiary)]">移出文件夹</span>
            </button>

            {folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                disabled={busy}
                onClick={() => void handleMove(folder.id, folder.name)}
                className="lg-card flex w-full items-center justify-between px-3.5 py-3 text-left transition active:scale-[0.99] disabled:opacity-50"
              >
                <span className="inline-flex min-w-0 items-center gap-2.5 text-[13px] font-semibold text-[var(--lg-text)]">
                  <span
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-white"
                    style={{ backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0] }}
                  >
                    <Folder className="h-3.5 w-3.5" />
                  </span>
                  <span className="truncate">{folder.name}</span>
                </span>
                <span className="shrink-0 text-[11px] font-medium text-[var(--lg-accent)]">
                  移入
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
