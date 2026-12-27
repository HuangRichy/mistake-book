import { AlertTriangle, Camera, ChevronRight, Image as ImageIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { haptics } from '../../utils/haptics';
import { useIsAndroidM3 } from '../../utils/platform';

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
  const isAndroidM3 = useIsAndroidM3();

  if (isAndroidM3) {
    return (
      <div className="flex flex-1 flex-col justify-between gap-6 px-4 pb-6 pt-3">
        {configLoaded && !hasApiKey ? (
          <div className="lg-banner items-center" data-tone="warning" role="status">
            <AlertTriangle className="lg-banner-icon h-5 w-5" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate font-medium">
              {t('capture.empty.apiBannerShort')}
            </span>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                onOpenSettings();
              }}
              className="m3-btn-text -my-2 -mr-2 shrink-0 text-[14px] font-semibold"
            >
              {t('capture.empty.goSettings')}
            </button>
          </div>
        ) : (
          <div />
        )}

        <div className="flex flex-col items-center justify-center px-2 py-8 text-center">
          <div className="mb-5 flex h-20 w-20 items-center justify-center rounded-[28px] bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]">
            <Camera className="h-9 w-9" strokeWidth={1.8} aria-hidden="true" />
          </div>
          <h2 className="text-[24px] font-medium leading-8 text-[var(--md-sys-color-on-surface)]">
            {t('capture.empty.title')}
          </h2>
          <p className="mt-2 max-w-[290px] text-[14px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
            {t('capture.empty.desc')}
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={() => {
              void haptics.impactMedium();
              onOpenCamera();
            }}
            data-emphasis="primary"
            className="m3-extended-fab w-full text-[16px]"
          >
            <Camera className="h-5 w-5" aria-hidden="true" />
            <span>{t('capture.toolbar.camera')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              onOpenAlbum();
            }}
            className="m3-btn-tonal min-h-[52px] w-full text-[15px] font-medium"
          >
            <ImageIcon className="h-5 w-5" aria-hidden="true" />
            <span>{t('capture.empty.fromAlbumShort')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="lg-animate-fade-in flex min-h-[calc(100dvh-var(--safe-top)-var(--safe-bottom)-182px)] flex-1 flex-col gap-6 px-4 pb-4 pt-2">
      {/* 未配置 API Key：融入分组列表的一行提示，安静而可点 */}
      {configLoaded && !hasApiKey && (
        <div className="lg-inset-group">
          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              onOpenSettings();
            }}
            className="lg-list-row w-full gap-3 text-left"
          >
            <span
              className="lg-row-icon"
              data-tone="tinted"
              style={{ color: 'var(--lg-orange)' }}
              aria-hidden="true"
            >
              <AlertTriangle className="h-[17px] w-[17px]" strokeWidth={2} />
            </span>
            <span className="min-w-0 flex-1 truncate text-[15px] text-[var(--lg-text)]">
              {t('capture.empty.apiBannerShort')}
            </span>
            <span className="lg-row-value shrink-0 text-[15px]">
              {t('capture.empty.goSettings')}
            </span>
            <ChevronRight
              className="h-4 w-4 shrink-0 text-[var(--lg-text-tertiary)]"
              strokeWidth={2.4}
              aria-hidden="true"
            />
          </button>
        </div>
      )}

      {/* 居中唯一视觉焦点 */}
      <div className="flex flex-1 flex-col items-center justify-center py-6 text-center">
        <span className="lg-hero-glyph mb-7" aria-hidden="true">
          <Camera className="h-9 w-9" strokeWidth={1.6} />
        </span>
        <h2 className="text-[24px] font-semibold leading-tight tracking-[-0.022em] text-[var(--lg-text)]">
          {t('capture.empty.title')}
        </h2>
        <p className="mt-2.5 max-w-[260px] text-[15px] leading-relaxed text-[var(--lg-text-secondary)]">
          {t('capture.empty.desc')}
        </p>
      </div>

      {/* 底部单手操作按钮 */}
      <div className="flex flex-col gap-2.5">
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
          data-variant="plain"
          className="lg-pill-btn h-[54px] w-full text-[17px] font-medium text-[var(--lg-text)]"
        >
          <ImageIcon className="h-[19px] w-[19px] text-[var(--lg-accent)]" aria-hidden="true" />
          {t('capture.empty.fromAlbumShort')}
        </button>
      </div>
    </div>
  );
}
