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
import { useI18n } from '../../i18n';
import type { FolderItem } from '../../types/schema';
import { useBackHandler } from '../../utils/androidBack';
import { useBodyScrollLock } from '../../utils/bodyScrollLock';
import { haptics } from '../../utils/haptics';
import { useHideNativeTabBar } from '../../utils/nativeTabBar';
import { useIsAndroidM3 } from '../../utils/platform';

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
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  useHideNativeTabBar(true);
  useBodyScrollLock(true);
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

  const handleCreate = async () => {
    if (busy) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setError(t('folderSheet.nameEmpty'));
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
      setError(err instanceof Error ? err.message : t('folderSheet.opFailed'));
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
      setError(t('folderSheet.nameEmpty'));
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
      setError(err instanceof Error ? err.message : t('folderSheet.opFailed'));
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
      setError(err instanceof Error ? err.message : t('folderSheet.opFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center ${
        isAndroidM3
          ? 'm3-sheet-backdrop'
          : 'bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]'
      }`}
      role="dialog"
      aria-modal="true"
      aria-label={t('folderSheet.manageTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          void haptics.impactLight();
          onClose();
        }
      }}
    >
      <div
        className={`lg-sheet lg-animate-sheet flex max-h-[84dvh] w-full flex-col overflow-hidden ${
          isAndroidM3 ? 'm3-sheet-container' : 'max-w-md'
        }`}
      >
        <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
          <span className="lg-sheet-grabber mb-2.5" aria-hidden="true" />
          <div className="flex items-center justify-between gap-2">
            <h3 className="lg-nav-title">{t('folderSheet.manageTitle')}</h3>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              aria-label={t('common.close')}
              className={isAndroidM3 ? 'm3-icon-btn' : 'lg-icon-btn'}
            >
              <X className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
            </button>
          </div>
        </div>

        <div className="no-scrollbar flex-1 space-y-5 overflow-y-auto px-4 py-4">
          {error && (
            <div className="lg-banner" data-tone="error" role="alert">
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          )}

          {/* 新建来源文件夹 */}
          <section>
            <div className="lg-group-header flex items-center gap-1.5">
              <FolderPlus className="h-3.5 w-3.5 text-[var(--lg-accent)]" />
              <span>{t('folderSheet.newSectionTitle')}</span>
            </div>
            <div className="lg-card space-y-3 p-4">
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
                  placeholder={t('folderSheet.newPlaceholder')}
                  maxLength={32}
                  className="lg-input h-10 min-w-0 flex-1 px-3 text-[15px] disabled:opacity-55"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCreate()}
                  className={
                    isAndroidM3
                      ? 'm3-btn-filled shrink-0 whitespace-nowrap'
                      : 'lg-primary-pill h-10 shrink-0 whitespace-nowrap px-4 text-[14px] font-semibold'
                  }
                >
                  {t('folderSheet.createBtn')}
                </button>
              </div>
              <div className="flex items-center gap-2.5 pt-0.5">
                <span className="text-[12px] text-[var(--lg-text-secondary)]">{t('folderSheet.colorLabel')}</span>
                <div className="flex items-center gap-2.5">
                  {FOLDER_COLOR_PRESETS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      disabled={busy}
                      aria-label={`${t('folderSheet.colorAria')} ${color}`}
                      onClick={() => {
                        void haptics.selection();
                        setNewColor(color);
                      }}
                      className={`h-6 w-6 rounded-full transition-transform disabled:opacity-40 ${
                        newColor === color
                          ? 'scale-110 ring-2 ring-[var(--lg-text)]/45 ring-offset-2 ring-offset-[var(--lg-surface)]'
                          : 'opacity-80'
                      }`}
                      style={{ backgroundColor: color }}
                    />
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* 已有文件夹列表 */}
          <section>
            <div className="lg-group-header tabular-nums">
              {t('folderSheet.existingHeader', { count: folders.length })}
            </div>
            {folders.length === 0 ? (
              <div className="lg-card px-4 py-8 text-center text-[14px] text-[var(--lg-text-secondary)]">
                {t('folderSheet.empty')}
              </div>
            ) : (
              <div className="lg-inset-group">
                {folders.map((folder) => {
                  const count = folderCounts[folder.id] ?? 0;
                  const isEditing = editingId === folder.id;
                  const isConfirmingDelete = confirmDeleteId === folder.id;

                  return (
                    <div
                      key={folder.id}
                      className="lg-list-row flex-col items-stretch gap-2.5 py-3"
                    >
                      {isEditing ? (
                        <div className="space-y-3">
                          <div className="flex items-center gap-2">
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
                              className="lg-input h-9 min-w-0 flex-1 px-3 text-[14px] disabled:opacity-55"
                            />
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleSaveEdit(folder.id)}
                              className={
                                isAndroidM3
                                  ? 'm3-btn-filled shrink-0 px-4'
                                  : 'lg-primary-pill h-9 shrink-0 px-3.5 text-[13px] font-semibold'
                              }
                            >
                              <Check className="h-3.5 w-3.5" />
                              {t('common.save')}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setEditingId(null)}
                              className={
                                isAndroidM3
                                  ? 'm3-btn-text shrink-0'
                                  : 'lg-pill-btn h-9 shrink-0 px-3 text-[13px]'
                              }
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                          <div className="flex items-center gap-2.5">
                            {FOLDER_COLOR_PRESETS.map((color) => (
                              <button
                                key={color}
                                type="button"
                                disabled={busy}
                                aria-label={`${t('folderSheet.colorAria')} ${color}`}
                                onClick={() => {
                                  void haptics.selection();
                                  setEditColor(color);
                                }}
                                className={`h-6 w-6 rounded-full transition-transform disabled:opacity-40 ${
                                  editColor === color
                                    ? 'scale-110 ring-2 ring-[var(--lg-text)]/45 ring-offset-2 ring-offset-[var(--lg-surface)]'
                                    : 'opacity-80'
                                }`}
                                style={{ backgroundColor: color }}
                              />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-3">
                            <span
                              className="lg-row-icon"
                              style={{
                                backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0],
                              }}
                            >
                              <Folder className="h-4 w-4" />
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-[15px] font-medium text-[var(--lg-text)]">
                                {folder.name}
                              </p>
                              <p className="lg-meta">{t('folderSheet.countMeta', { count })}</p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleStartEdit(folder)}
                              aria-label={t('folderSheet.renameAria', { name: folder.name })}
                              className={isAndroidM3 ? 'm3-icon-btn' : 'lg-icon-btn h-8 w-8'}
                            >
                              <Pencil className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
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
                              aria-label={t('folderSheet.deleteAria', { name: folder.name })}
                              data-tone={isAndroidM3 ? 'error' : undefined}
                              className={
                                isAndroidM3
                                  ? 'm3-icon-btn'
                                  : 'inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--lg-red-soft)] text-[var(--lg-red)] transition active:scale-90 disabled:opacity-40'
                              }
                            >
                              <Trash2 className={isAndroidM3 ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
                            </button>
                          </div>
                        </div>
                      )}

                      {isConfirmingDelete && (
                        <div className="lg-banner items-center" data-tone="error" role="alert">
                          <span className="min-w-0 flex-1 text-[12px] leading-snug">
                            {t('folderSheet.deleteConfirmInline', { count })}
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConfirmDelete(folder.id)}
                            className="h-9 shrink-0 whitespace-nowrap rounded-full bg-[var(--lg-red-fill)] px-3.5 text-[12px] font-semibold text-white active:opacity-85 disabled:opacity-45"
                          >
                            {t('common.confirmDelete')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <p className="lg-group-footer">
              {t('folderSheet.footerHint')}
            </p>
          </section>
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
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  useHideNativeTabBar(true);
  useBodyScrollLock(true);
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
      setError(err instanceof Error ? err.message : t('folderSheet.opFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAndMove = async () => {
    if (busy || selectedIds.length === 0) return;
    const trimmed = newName.trim();
    if (!trimmed) {
      setError(t('folderSheet.nameEmpty'));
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
      setError(err instanceof Error ? err.message : t('folderSheet.opFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`no-print lg-animate-backdrop fixed inset-0 z-50 flex items-end justify-center ${
        isAndroidM3
          ? 'm3-sheet-backdrop'
          : 'bg-black/45 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur-[3px]'
      }`}
      role="dialog"
      aria-modal="true"
      aria-label={t('folderSheet.batchMoveTitle', { count: selectedIds.length })}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          void haptics.impactLight();
          onClose();
        }
      }}
    >
      <div
        className={`lg-sheet lg-animate-sheet flex max-h-[78dvh] w-full flex-col overflow-hidden ${
          isAndroidM3 ? 'm3-sheet-container' : 'max-w-md'
        }`}
      >
        <div className="shrink-0 border-b border-[var(--lg-separator)] px-4 pb-3 pt-2.5">
          <span className="lg-sheet-grabber mb-2.5" aria-hidden="true" />
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <FolderInput className="h-4 w-4 shrink-0 text-[var(--lg-accent)]" />
              <h3 className="lg-nav-title truncate tabular-nums">
                {t('folderSheet.batchMoveTitle', { count: selectedIds.length })}
              </h3>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void haptics.impactLight();
                onClose();
              }}
              aria-label={t('common.close')}
              className={isAndroidM3 ? 'm3-icon-btn' : 'lg-icon-btn'}
            >
              <X className={isAndroidM3 ? 'h-5 w-5' : 'h-4 w-4'} />
            </button>
          </div>
        </div>

        <div className="no-scrollbar flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {error && (
            <div className="lg-banner" data-tone="error" role="alert">
              <span className="min-w-0 flex-1 break-words">{error}</span>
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
              placeholder={t('folderSheet.createAndMovePlaceholder')}
              maxLength={32}
              className="lg-input h-10 min-w-0 flex-1 px-3 text-[15px] disabled:opacity-55"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCreateAndMove()}
              className={
                isAndroidM3
                  ? 'm3-btn-filled shrink-0 whitespace-nowrap'
                  : 'lg-primary-pill h-10 shrink-0 whitespace-nowrap px-4 text-[13px] font-semibold'
              }
            >
              {t('folderSheet.createAndMoveBtn')}
            </button>
          </div>

          <div className="lg-inset-group">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMove(undefined, t('common.uncategorized'))}
              data-has-icon="true"
              className="lg-list-row"
            >
              <span className="lg-row-icon" style={{ background: 'var(--lg-icon-gray)' }}>
                <Folder className="h-4 w-4" />
              </span>
              <span className="lg-row-title truncate">{t('common.uncategorized')}</span>
              <span className="lg-row-value text-[13px]">{t('folderSheet.moveOut')}</span>
            </button>

            {folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                disabled={busy}
                onClick={() => void handleMove(folder.id, folder.name)}
                data-has-icon="true"
                className="lg-list-row"
              >
                <span
                  className="lg-row-icon"
                  style={{ backgroundColor: folder.color || FOLDER_COLOR_PRESETS[0] }}
                >
                  <Folder className="h-4 w-4" />
                </span>
                <span className="lg-row-title truncate">{folder.name}</span>
                <span className="shrink-0 text-[14px] font-medium text-[var(--lg-accent)]">
                  {t('folderSheet.moveIn')}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
