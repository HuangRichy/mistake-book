import { Check, Folder, Layers, Loader2, Save } from 'lucide-react';
import type { PageTask } from './types';

export interface CaptureSaveBarProps {
  pageCount: number;
  activePage: PageTask;
  activePageSelectedCount: number;
  activePageCanSave: boolean;
  unsavedQuestionCount: number;
  saving: boolean;
  saveProgress: string;
  targetFolderName: string;
  targetFolderColor?: string;
  onOpenFolderPicker?: () => void;
  onSaveCurrent: () => void;
  onSaveAll: () => void;
}

/**
 * 底部悬浮液态玻璃保存栏（Web / Android 端展示，iOS 原生端由 NativeIOSKit 接管）：
 * 降低背景白雾浓度更通透；严格限定 left-3 right-3 mx-auto max-w-md，确保小屏不溢出裁切
 */
export function CaptureSaveBar({
  pageCount,
  activePage,
  activePageSelectedCount,
  activePageCanSave,
  unsavedQuestionCount,
  saving,
  saveProgress,
  targetFolderName,
  targetFolderColor,
  onOpenFolderPicker,
  onSaveCurrent,
  onSaveAll,
}: CaptureSaveBarProps) {
  return (
    <div
      className="no-print lg-animate-spring-up fixed left-3 right-3 z-30 mx-auto max-w-md"
      style={{ bottom: 'calc(84px + env(safe-area-inset-bottom))' }}
    >
      {pageCount === 1 ? (
        <div
          className="lg-capsule flex items-center justify-between gap-2.5 !bg-none bg-white/20 p-1.5 pl-3.5 dark:bg-slate-900/30"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12px] font-semibold text-[var(--lg-text)]">
              {saving
                ? saveProgress || '正在保存...'
                : activePage.saved
                  ? `本页已保存 ${activePage.savedIds.length} 道错题`
                  : `已选 ${activePageSelectedCount} / 共 ${activePage.questions.length} 题`}
            </p>
            <button
              type="button"
              disabled={saving}
              onClick={onOpenFolderPicker}
              className="mt-0.5 inline-flex max-w-full items-center gap-1 text-[10px] font-medium text-[var(--lg-text-secondary)] active:opacity-70 disabled:opacity-50"
            >
              <Folder
                className="h-3 w-3 shrink-0"
                style={targetFolderColor ? { color: targetFolderColor } : undefined}
              />
              <span className="truncate">存入：{targetFolderName}</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!activePageCanSave || saving}
            onClick={onSaveCurrent}
            className="lg-primary-pill h-10 shrink-0 whitespace-nowrap px-4 text-[13px] font-semibold"
          >
            {saving ? (
              <>
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                <span>保存中...</span>
              </>
            ) : activePage.saved ? (
              <>
                <Check className="h-4 w-4 shrink-0" />
                <span>已保存</span>
              </>
            ) : (
              <>
                <Save className="h-4 w-4 shrink-0" />
                <span>存入错题本</span>
              </>
            )}
          </button>
        </div>
      ) : (
        <div
          className="lg-bar rounded-[26px] !bg-none bg-white/20 p-2 dark:bg-slate-900/30"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
            {saving && saveProgress ? (
              <p className="min-w-0 flex-1 truncate text-[11px] font-semibold text-[var(--lg-accent)]">
                {saveProgress}
              </p>
            ) : (
              <button
                type="button"
                disabled={saving}
                onClick={onOpenFolderPicker}
                className="inline-flex min-w-0 items-center gap-1 rounded-full bg-[var(--lg-surface-secondary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-secondary)] active:opacity-75 disabled:opacity-50"
              >
                <Folder
                  className="h-3 w-3 shrink-0"
                  style={targetFolderColor ? { color: targetFolderColor } : undefined}
                />
                <span className="truncate">存入：{targetFolderName}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!activePageCanSave || saving}
              onClick={onSaveCurrent}
              className="lg-pill-btn h-10 min-w-0 flex-1 whitespace-nowrap px-2.5 text-[12px] font-semibold"
            >
              {activePage.saved ? (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--lg-green)]" />
                  <span className="truncate">本页已存</span>
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    存本页 ({activePageSelectedCount}/{activePage.questions.length})
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={unsavedQuestionCount === 0 || saving}
              onClick={onSaveAll}
              className="lg-primary-pill h-10 shrink-0 whitespace-nowrap px-3.5 text-[12px] font-semibold"
            >
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span>批量入库中...</span>
                </>
              ) : (
                <>
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                  <span>保存全部 ({unsavedQuestionCount} 题)</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 卡片列表末尾的文档流内全宽保存按钮（与底部悬浮栏互补，确保滚到页底时可直接点击入库）
 */
export function CaptureInlineSaveButton({
  pageCount,
  activePage,
  activePageSelectedCount,
  activePageCanSave,
  unsavedQuestionCount,
  saving,
  targetFolderName,
  onSaveCurrent,
  onSaveAll,
}: Omit<CaptureSaveBarProps, 'saveProgress' | 'targetFolderColor' | 'onOpenFolderPicker'>) {
  if (activePage.questions.length === 0) {
    return null;
  }

  const useAllMode = pageCount > 1 && unsavedQuestionCount > activePageSelectedCount;
  const disabled = useAllMode
    ? unsavedQuestionCount === 0 || saving
    : !activePageCanSave || saving;

  return (
    <div className="pt-3">
      <button
        type="button"
        disabled={disabled}
        onClick={useAllMode ? onSaveAll : onSaveCurrent}
        className="lg-primary-pill h-12 w-full whitespace-nowrap px-4 text-[14px] font-semibold"
      >
        {saving ? (
          <>
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            <span>正在存入错题本...</span>
          </>
        ) : activePage.saved && !useAllMode ? (
          <>
            <Check className="h-4 w-4 shrink-0" />
            <span>本页已存入「{targetFolderName}」</span>
          </>
        ) : useAllMode ? (
          <>
            <Layers className="h-4 w-4 shrink-0" />
            <span>
              保存全部待入库错题（已选 {unsavedQuestionCount} 题）
            </span>
          </>
        ) : (
          <>
            <Save className="h-4 w-4 shrink-0" />
            <span>
              存入「{targetFolderName}」（已选 {activePageSelectedCount} / 共{' '}
              {activePage.questions.length} 题）
            </span>
          </>
        )}
      </button>
    </div>
  );
}
