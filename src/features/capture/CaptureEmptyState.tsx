import { AlertTriangle, Camera, Image as ImageIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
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
  const { t } = useI18n();

  return (
    <div className="flex flex-1 flex-col justify-between gap-6 px-4 pb-6 pt-2">
      {/* 未配置 API Key：克制提示条 + 文字按钮 */}
      {configLoaded && !hasApiKey ? (
        <div className="lg-banner items-center" data-tone="warning" role="status">
          <AlertTriangle className="lg-banner-icon h-4 w-4" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t('capture.empty.apiBannerShort')}</span>
          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              onOpenSettings();
            }}
            className="-my-2 -mr-2 inline-flex min-h-[36px] shrink-0 items-center px-2 text-[13px] font-semibold text-[var(--lg-accent)] active:opacity-60"
          >
            {t('capture.empty.goSettings')}
          </button>
        </div>
      ) : (
        <div />
      )}

      {/* 居中唯一视觉焦点 */}
      <div className="flex flex-col items-center justify-center py-8 text-center">
        <Camera
          className="mb-5 h-12 w-12 text-[var(--lg-text-tertiary)]"
          strokeWidth={1.25}
          aria-hidden="true"
        />
        <h2 className="text-[22px] font-semibold leading-tight tracking-[-0.02em] text-[var(--lg-text)]">
          {t('capture.empty.title')}
        </h2>
        <p className="mt-2 max-w-[260px] text-[15px] leading-snug text-[var(--lg-text-secondary)]">
          {t('capture.empty.desc')}
        </p>
      </div>

      {/* 底部单手操作按钮 */}
      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={() => {
            void haptics.impactMedium();
            onOpenCamera();
          }}
          className="lg-primary-pill h-[54px] w-full text-[17px] font-semibold"
        >
          <Camera className="h-5 w-5" aria-hidden="true" />
          {t('capture.toolbar.camera')}
        </button>

        <button
          type="button"
          onClick={() => {
            void haptics.impactLight();
            onOpenAlbum();
          }}
          className="lg-pill-btn h-[50px] w-full text-[16px] font-medium text-[var(--lg-accent)]"
        >
          <ImageIcon className="h-[18px] w-[18px]" aria-hidden="true" />
          {t('capture.empty.fromAlbumShort')}
        </button>
      </div>
    </div>
  );
}
