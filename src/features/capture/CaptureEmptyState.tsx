import { AlertTriangle, Camera, Image as ImageIcon, Settings } from 'lucide-react';
import { haptics } from '../../utils/haptics';

export interface CaptureEmptyStateProps {
  configLoaded: boolean;
  hasApiKey: boolean;
  onOpenCamera: () => void;
  onOpenAlbum: () => void;
  onOpenSettings: () => void;
}

export function CaptureEmptyState({
  configLoaded,
  hasApiKey,
  onOpenCamera,
  onOpenAlbum,
  onOpenSettings,
}: CaptureEmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col justify-between gap-8 px-5 pb-6 pt-3">
      {/* 未配置 API Key 顶部精简提示 */}
      {configLoaded && !hasApiKey ? (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--lg-orange)]/25 bg-[var(--lg-orange-soft)] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-[12px] font-medium text-[var(--lg-text)]">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--lg-orange)]" />
            <span className="truncate">请先配置模型 API Key</span>
          </div>
          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              onOpenSettings();
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[var(--lg-orange)] px-3 text-[11px] font-semibold text-white active:scale-95"
          >
            <Settings className="h-3 w-3" />
            去设置
          </button>
        </div>
      ) : (
        <div />
      )}

      {/* 居中极简视觉主体 */}
      <div className="flex flex-col items-center justify-center py-10 text-center">
        <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-[22px] bg-[var(--lg-surface-secondary)] text-[var(--lg-accent)] shadow-sm">
          <Camera className="h-7 w-7" strokeWidth={1.75} />
        </div>
        <h2 className="text-[20px] font-semibold tracking-tight text-[var(--lg-text)]">
          拍下试卷，自动提取错题
        </h2>
        <p className="mt-2 text-[12px] text-[var(--lg-text-secondary)]">
          圈出或标记的错题会自动选中
        </p>
      </div>

      {/* 底部单手操作按钮 */}
      <div className="space-y-2.5">
        <button
          type="button"
          onClick={() => {
            void haptics.impactMedium();
            onOpenCamera();
          }}
          className="lg-primary-pill h-[52px] w-full text-[15px] font-semibold"
        >
          <Camera className="h-[18px] w-[18px]" />
          拍照
        </button>

        <button
          type="button"
          onClick={() => {
            void haptics.impactLight();
            onOpenAlbum();
          }}
          className="lg-pill-btn h-12 w-full text-[14px] font-medium text-[var(--lg-text)]"
        >
          <ImageIcon className="h-4 w-4 text-[var(--lg-text-secondary)]" />
          从相册选取
        </button>
      </div>
    </div>
  );
}
