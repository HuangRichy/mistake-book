import { useId } from 'react';
import { ChevronRight } from 'lucide-react';
import { useI18n } from '../../i18n';
import { haptics } from '../../utils/haptics';
import { useIsAndroidM3 } from '../../utils/platform';

export interface CaptureEmptyStateProps {
  configLoaded: boolean;
  hasApiKey: boolean;
  draftPageCount?: number;
  onResumeDraft?: () => void;
  onOpenCamera: () => void;
  onOpenAlbum: () => void;
  onOpenSettings: () => void;
}

function WarningTriangleIcon() {
  return (
    <svg
      viewBox="0 0 20 20"
      className="h-[18px] w-[18px] shrink-0"
      aria-hidden="true"
    >
      <path
        d="M8.57 3.22 1.72 15.07A1.65 1.65 0 0 0 3.15 17.5h13.7a1.65 1.65 0 0 0 1.43-2.43L11.43 3.22a1.65 1.65 0 0 0-2.86 0Z"
        fill="var(--capture-amber-icon)"
      />
      <rect x="9.1" y="7.1" width="1.8" height="5.1" rx="0.9" fill="#FFFFFF" />
      <circle cx="10" cy="14.3" r="1.05" fill="#FFFFFF" />
    </svg>
  );
}

function FilledCameraIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-[20px] w-[20px] shrink-0" fill="currentColor" aria-hidden="true">
      <path d="M9.1 4.2A1.8 1.8 0 0 1 10.6 3.5h2.8a1.8 1.8 0 0 1 1.5.7l1.1 1.5H19a2.5 2.5 0 0 1 2.5 2.5v9.3A2.5 2.5 0 0 1 19 20H5a2.5 2.5 0 0 1-2.5-2.5V8.2A2.5 2.5 0 0 1 5 5.7h3l1.1-1.5ZM12 9.1a3.9 3.9 0 1 0 0 7.8 3.9 3.9 0 0 0 0-7.8Zm0 1.9a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6.2-2.2a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9Z" />
    </svg>
  );
}

function FilledAlbumIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-[19px] w-[19px] shrink-0" fill="currentColor" aria-hidden="true">
      <path d="M5.5 4.25h13A2.25 2.25 0 0 1 20.75 6.5v11A2.25 2.25 0 0 1 18.5 19.75h-13A2.25 2.25 0 0 1 3.25 17.5v-11A2.25 2.25 0 0 1 5.5 4.25Zm3.35 3.6a1.55 1.55 0 1 0 0 3.1 1.55 1.55 0 0 0 0-3.1ZM5.7 17.25h12.6a.6.6 0 0 0 .48-.96l-3.65-4.82a.8.8 0 0 0-1.26-.02l-2.6 3.26-1.6-1.7a.8.8 0 0 0-1.2.04l-3.25 3.24a.6.6 0 0 0 .48.96Z" />
    </svg>
  );
}

function ExamScanIllustration() {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const paperGradId = `exam-paper-${uid}`;
  const badgeShadowId = `exam-badge-shadow-${uid}`;
  const glowId = `exam-frame-glow-${uid}`;

  return (
    <svg
      viewBox="0 0 220 216"
      fill="none"
      className="capture-empty-art select-none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={paperGradId} x1="60" y1="30" x2="156" y2="188" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--capture-art-paper-front-start)" />
          <stop offset="100%" stopColor="var(--capture-art-paper-front-end)" />
        </linearGradient>
        <filter id={badgeShadowId} x="-35%" y="-35%" width="170%" height="185%">
          <feDropShadow dx="0" dy="8" stdDeviation="10" floodColor="#0F172A" floodOpacity="0.14" />
        </filter>
        <filter id={glowId} x="-30%" y="-30%" width="160%" height="160%">
          <feDropShadow dx="0" dy="0" stdDeviation="3.5" floodColor="var(--capture-art-frame)" floodOpacity="0.34" />
        </filter>
      </defs>

      {/* Dashed viewfinder boundary */}
      <rect
        x="38"
        y="30"
        width="144"
        height="158"
        rx="18"
        stroke="var(--capture-art-dash)"
        strokeWidth="1.75"
        strokeDasharray="4.5 5.5"
      />

      {/* Back stacked exam sheets */}
      <rect
        x="52"
        y="36"
        width="112"
        height="146"
        rx="10"
        transform="rotate(4.5 108 109)"
        fill="var(--capture-art-paper-back)"
        stroke="var(--capture-art-paper-stroke)"
        strokeWidth="1"
      />
      <rect
        x="51"
        y="35"
        width="112"
        height="146"
        rx="10"
        transform="rotate(-3.5 107 108)"
        fill="var(--capture-art-paper-back)"
        stroke="var(--capture-art-paper-stroke)"
        strokeWidth="1"
      />

      {/* Foreground tilted exam sheet with folded bottom-right corner */}
      <g transform="rotate(-7.2 108 108)">
        <path
          d="M62 34h88a8 8 0 0 1 8 8v122l-18 18H62a8 8 0 0 1-8-8V42a8 8 0 0 1 8-8Z"
          fill={`url(#${paperGradId})`}
          stroke="var(--capture-art-paper-stroke)"
          strokeWidth="1.15"
        />
        {/* Folded corner flap */}
        <path
          d="M158 164h-13a5 5 0 0 0-5 5v13l18-18Z"
          fill="var(--capture-art-paper-fold)"
          stroke="var(--capture-art-paper-stroke)"
          strokeWidth="1"
          strokeLinejoin="round"
        />

        {/* Header bar */}
        <rect x="86" y="45" width="42" height="5" rx="2.5" fill="var(--capture-art-ink-muted)" />

        {/* Question 1 */}
        <text
          x="65"
          y="65"
          fontSize="8.5"
          fontWeight="600"
          fill="var(--capture-art-ink)"
          fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
        >
          1.
        </text>
        <rect x="78" y="59" width="32" height="2.6" rx="1.3" fill="var(--capture-art-ink-muted)" />
        <circle cx="67.5" cy="74.5" r="2.1" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />
        <text
          x="72"
          y="77.2"
          fontSize="7.8"
          fill="var(--capture-art-ink)"
          fontFamily="Georgia, serif"
        >
          x = √x + 2
        </text>
        <circle cx="67.5" cy="84.5" r="2.1" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />
        <rect x="72" y="83.3" width="18" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />

        {/* Mini coordinate curve Q1 */}
        <path d="M123 89V59M120 84h29" stroke="var(--capture-art-axis)" strokeWidth="1.1" strokeLinecap="round" />
        <path
          d="M123 84c4-11 9-19 15-17 4.2 1.4 6 9.5 9.5 14"
          stroke="var(--capture-art-curve)"
          strokeWidth="1.3"
          strokeLinecap="round"
        />

        {/* Divider line */}
        <line x1="65" y1="95" x2="147" y2="95" stroke="var(--capture-art-paper-stroke)" strokeWidth="0.9" />

        {/* Question 2 (circled mistake) */}
        <text
          x="67"
          y="112"
          fontSize="8.5"
          fontWeight="600"
          fill="var(--capture-art-ink)"
          fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
        >
          2.
        </text>
        <rect x="80" y="104" width="54" height="2.8" rx="1.4" fill="var(--capture-art-ink-muted)" />
        <rect x="80" y="110.5" width="42" height="2.5" rx="1.25" fill="var(--capture-art-ink-muted)" />
        {/* Checked blue mark */}
        <circle cx="71.5" cy="121" r="4" fill="var(--capture-art-circle-fill)" stroke="var(--capture-art-circle)" strokeWidth="1.3" />
        <path d="M69.6 121.1l1.3 1.3 2.5-2.7" stroke="var(--capture-art-circle)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        {/* Option stubs */}
        <rect x="81" y="119.7" width="10" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />
        <circle cx="101" cy="121" r="2.2" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />
        <rect x="108" y="119.7" width="11" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />
        <rect x="126" y="118.8" width="4.4" height="4.4" rx="0.9" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />

        {/* Hand-drawn organic blue oval circling Q2 */}
        <path
          d="M55 114c0-12.5 23.5-21.5 54.5-21 31 .5 48.5 8 48.5 18.2 0 10.6-21 19.6-53 19.8-30.5.2-50-6.8-50-17Z"
          fill="var(--capture-art-circle-fill)"
          stroke="var(--capture-art-circle)"
          strokeWidth="2.35"
          strokeLinecap="round"
        />
        <path
          d="M65 103c11.5-6.5 35.5-9.5 56-7.4"
          stroke="var(--capture-art-circle)"
          strokeWidth="1.5"
          strokeLinecap="round"
          opacity="0.55"
        />

        {/* Question 3 */}
        <text
          x="65"
          y="141"
          fontSize="8.5"
          fontWeight="600"
          fill="var(--capture-art-ink)"
          fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
        >
          3.
        </text>
        <text x="72" y="151" fontSize="6.5" fill="var(--capture-art-ink)" fontFamily="-apple-system, sans-serif">A</text>
        <circle cx="74" cy="155" r="2.1" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />
        <text x="92" y="151" fontSize="6.5" fill="var(--capture-art-ink)" fontFamily="-apple-system, sans-serif">B</text>
        <rect x="91.5" y="152.9" width="4.2" height="4.2" rx="0.8" stroke="var(--capture-art-ink-muted)" strokeWidth="1.1" />
        <rect x="78" y="140" width="22" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />
        <rect x="78" y="160" width="30" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />

        {/* Mini geometry plot Q3 */}
        <path d="M123 160V136M120 156h27" stroke="var(--capture-art-axis)" strokeWidth="1.1" strokeLinecap="round" />
        <path d="M123 155l12-12 10 4" stroke="var(--capture-art-curve)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />

        {/* Question 4 */}
        <text
          x="65"
          y="174"
          fontSize="8.5"
          fontWeight="600"
          fill="var(--capture-art-ink)"
          fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
        >
          4.
        </text>
        <rect x="78" y="169" width="34" height="2.4" rx="1.2" fill="var(--capture-art-ink-muted)" />
      </g>

      {/* Blue four-corner viewfinder brackets */}
      <g filter={`url(#${glowId})`} stroke="var(--capture-art-frame)" strokeWidth="4.2" strokeLinecap="round" strokeLinejoin="round">
        {/* Top-left */}
        <path d="M36 60V42a16 16 0 0 1 16-16h16" />
        {/* Bottom-left */}
        <path d="M36 160v16a16 16 0 0 0 16 16h16" />
        {/* Bottom-right */}
        <path d="M184 160v16a16 16 0 0 1-16 16h-16" />
      </g>

      {/* Top-right floating scanner badge */}
      <g transform="translate(142, 16)" filter={`url(#${badgeShadowId})`}>
        <rect
          x="0"
          y="0"
          width="54"
          height="54"
          rx="16"
          fill="var(--capture-art-badge-bg)"
          stroke="var(--capture-art-badge-border)"
          strokeWidth="1"
        />
        <g stroke="var(--capture-art-frame)" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 21v-4a3 3 0 0 1 3-3h4" />
          <path d="M33 14h4a3 3 0 0 1 3 3v4" />
          <path d="M14 33v4a3 3 0 0 0 3 3h4" />
          <path d="M33 40h4a3 3 0 0 0 3-3v-4" />
        </g>
        <circle
          cx="27"
          cy="27"
          r="7.2"
          fill="var(--capture-art-badge-lens-fill)"
          stroke="var(--capture-art-badge-lens-stroke)"
          strokeWidth="2.5"
        />
      </g>
    </svg>
  );
}

export function CaptureEmptyState({
  configLoaded,
  hasApiKey,
  draftPageCount = 0,
  onResumeDraft,
  onOpenCamera,
  onOpenAlbum,
  onOpenSettings,
}: CaptureEmptyStateProps) {
  const { t } = useI18n();
  const isAndroidM3 = useIsAndroidM3();
  const needsApiConfig = configLoaded && !hasApiKey;
  const showDraftRow = draftPageCount > 0 && Boolean(onResumeDraft);

  return (
    <div className="capture-empty-page lg-animate-fade-in">
      {/* 条件显示：未配置 API Key 浅暖琥珀提示条 */}
      {needsApiConfig && (
        <button
          type="button"
          onClick={() => {
            void haptics.impactLight();
            onOpenSettings();
          }}
          className="capture-empty-amber-banner"
          role="status"
        >
          <WarningTriangleIcon />
          <span className="min-w-0 flex-1 truncate text-[14px] font-medium">
            {t('capture.empty.apiBannerShort')}
          </span>
          <span
            className="inline-flex shrink-0 items-center gap-0.5 text-[14px] font-medium"
            style={{ color: 'var(--capture-amber-action)' }}
          >
            <span>{t('capture.empty.goSettings')}</span>
            <ChevronRight
              className="h-4 w-4 shrink-0"
              strokeWidth={2.2}
              style={{ color: 'var(--capture-amber-chevron)' }}
              aria-hidden="true"
            />
          </span>
        </button>
      )}

      {/* 单视觉焦点主卡：插画 + 文案 + 主次按钮收进纯白大圆角卡片内 */}
      <section className="capture-empty-card" aria-label={t('capture.empty.title')}>
        <ExamScanIllustration />

        <h2 className="m-0 text-[22px] font-bold leading-[1.3] tracking-[-0.02em] text-[var(--lg-text)]">
          {t('capture.empty.title')}
        </h2>
        <p className="mt-2 max-w-[260px] text-[14.5px] leading-[1.5] text-[var(--lg-text-secondary)]">
          {t('capture.empty.desc')}
        </p>

        <div className="mt-6 flex w-full flex-col gap-3">
          <button
            type="button"
            onClick={() => {
              void haptics.impactMedium();
              onOpenCamera();
            }}
            data-emphasis={isAndroidM3 ? 'primary' : undefined}
            className={
              isAndroidM3
                ? 'm3-extended-fab min-h-[52px] w-full text-[16px]'
                : 'lg-primary-pill h-[52px] w-full text-[16.5px] font-semibold'
            }
          >
            <FilledCameraIcon />
            <span>{t('capture.toolbar.camera')}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void haptics.impactLight();
              onOpenAlbum();
            }}
            className={
              isAndroidM3
                ? 'm3-btn-tonal min-h-[52px] w-full text-[15.5px] font-medium'
                : 'lg-pill-btn capture-empty-btn-secondary h-[52px] w-full text-[16px] font-semibold'
            }
          >
            <FilledAlbumIcon />
            <span>{t('capture.empty.fromAlbumShort')}</span>
          </button>
        </div>
      </section>

      {/* 条件显示：继续上次未完成的 N 页草稿单行条 */}
      {showDraftRow && (
        <button
          type="button"
          onClick={() => {
            void haptics.impactLight();
            onResumeDraft?.();
          }}
          className="capture-empty-draft-row"
        >
          <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-[var(--lg-text)]">
            {t('capture.empty.resumeDraft', { count: draftPageCount })}
          </span>
          <ChevronRight
            className="h-[18px] w-[18px] shrink-0 text-[var(--lg-text-tertiary)] opacity-75"
            strokeWidth={2.2}
            aria-hidden="true"
          />
        </button>
      )}
    </div>
  );
}
