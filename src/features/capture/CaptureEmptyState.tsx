import { AlertTriangle, Camera, Image as ImageIcon, ScanLine, Settings } from 'lucide-react';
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
  const needsApiConfig = configLoaded && !hasApiKey;

  return (
    <div className="capture-welcome flex flex-1 flex-col px-4 pb-6 pt-2">
      {needsApiConfig && (
        <div className="lg-banner capture-welcome-notice items-center" data-tone="warning" role="status">
          <AlertTriangle className="lg-banner-icon h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t('capture.empty.apiBannerShort')}</span>
        </div>
      )}

      <div className="capture-welcome-hero">
        <div className="capture-welcome-art" aria-hidden="true">
          <div className="capture-welcome-paper">
            <span className="capture-welcome-paper-heading" />
            <span className="capture-welcome-paper-line" />
            <span className="capture-welcome-paper-line is-short" />
            <span className="capture-welcome-paper-question">
              <span />
              <span />
            </span>
            <span className="capture-welcome-paper-line is-medium" />
          </div>
          <span className="capture-welcome-scan"><ScanLine size={23} strokeWidth={1.8} /></span>
        </div>
        <h2 className="capture-welcome-title">{t('capture.empty.title')}</h2>
        <p className="capture-welcome-description">{t('capture.empty.desc')}</p>
      </div>

      <div className="capture-welcome-actions">
        {needsApiConfig ? (
          <>
            <button
              type="button"
              onClick={() => {
                void haptics.impactMedium();
                onOpenSettings();
              }}
              data-emphasis={isAndroidM3 ? 'primary' : undefined}
              className={isAndroidM3
                ? 'm3-extended-fab min-h-[52px] w-full text-[16px]'
                : 'lg-primary-pill min-h-[52px] w-full text-[16px] font-semibold'}
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              <span>{t('capture.empty.configureAiPrimary')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                onOpenCamera();
              }}
              className={isAndroidM3
                ? 'm3-btn-tonal min-h-[48px] w-full text-[15px] font-medium text-[var(--md-sys-color-on-surface-variant)]'
                : 'lg-pill-btn min-h-[48px] w-full text-[15px] font-medium text-[var(--lg-text-secondary)]'}
            >
              <Camera className="h-[18px] w-[18px]" aria-hidden="true" />
              <span>{t('capture.toolbar.camera')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                void haptics.impactLight();
                onOpenAlbum();
              }}
              className={isAndroidM3
                ? 'm3-btn-text min-h-[48px] w-full text-[15px] font-medium text-[var(--md-sys-color-on-surface-variant)]'
                : 'lg-pill-btn min-h-[48px] w-full text-[15px] font-medium text-[var(--lg-text-secondary)]'}
            >
              <ImageIcon className="h-[18px] w-[18px]" aria-hidden="true" />
              <span>{t('capture.empty.fromAlbumShort')}</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => {
                void haptics.impactMedium();
                onOpenCamera();
              }}
              data-emphasis={isAndroidM3 ? 'primary' : undefined}
              className={isAndroidM3
                ? 'm3-extended-fab w-full text-[16px]'
                : 'lg-primary-pill h-[54px] w-full text-[16px] font-semibold'}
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
              className={isAndroidM3
                ? 'm3-btn-tonal min-h-[52px] w-full text-[15px] font-medium'
                : 'lg-pill-btn h-[52px] w-full text-[15px] font-medium text-[var(--lg-accent)]'}
            >
              <ImageIcon className="h-[18px] w-[18px]" aria-hidden="true" />
              <span>{t('capture.empty.fromAlbumShort')}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
