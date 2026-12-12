import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { isNativeIOSPlatform } from 'native-ios-kit';
import { t as translateCurrent, useI18n } from '../i18n';
import { selfSigningService } from '../services/update/selfSigningService';
import { useBodyScrollLock } from '../utils/bodyScrollLock';
import { haptics } from '../utils/haptics';
import {
  presentNativeAlert,
  subscribeSelfSigningPairingImported,
  subscribeSelfSigningTwoFactor,
  type SelfSigningTwoFactorEvent,
} from '../utils/nativeIOSKit';
import { useHideNativeTabBar } from '../utils/nativeTabBar';

export const SIGNING_STATUS_CHANGED_EVENT = 'mistake-book:signing-status-changed';

export interface SigningStatusChangedDetail {
  notice?: {
    type: 'success' | 'error' | 'info';
    text: string;
  };
}

function notifySigningStatusChanged(detail?: SigningStatusChangedDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<SigningStatusChangedDetail>(SIGNING_STATUS_CHANGED_EVENT, { detail }));
}

/**
 * 根级自签名全局交互浮层（挂载在 App.tsx 根部）：
 * 1. 全局订阅 2FA 双重认证事件并用 createPortal(..., document.body) + z-[95] + useHideNativeTabBar 渲染，
 *    避免离开设置子页后丢失 2FA 弹窗导致后端挂起 300s 或被原生顶栏/底栏遮挡；
 * 2. 全局订阅 mistakebook://pairing DeepLink 二次确认事件（使用原生 UUID pendingToken，私钥不入 JS 队列）。
 */
export function SelfSigningGlobalOverlays() {
  const { t } = useI18n();
  const isNativeIOS = isNativeIOSPlatform();
  const mountedRef = useRef(true);

  const [twofaEvent, setTwofaEvent] = useState<SelfSigningTwoFactorEvent | null>(null);
  const [twofaCode, setTwofaCode] = useState('');
  const [selectedSmsNumberId, setSelectedSmsNumberId] = useState<number>(1);
  const [twofaSubmitting, setTwofaSubmitting] = useState(false);
  const [twofaResending, setTwofaResending] = useState(false);
  const [twofaError, setTwofaError] = useState<string | null>(null);
  const twofaNonceRef = useRef<number | null>(null);
  twofaNonceRef.current = twofaEvent?.nonce ?? null;

  const isTwofaOpen = twofaEvent !== null;
  useHideNativeTabBar(isTwofaOpen);
  useBodyScrollLock(isTwofaOpen);

  useEffect(() => {
    mountedRef.current = true;
    if (!isNativeIOS) return;

    const unTwofa = subscribeSelfSigningTwoFactor((ev) => {
      if (!mountedRef.current) return;
      setTwofaEvent(ev);
      setTwofaCode('');
      setTwofaError(null);
      setTwofaSubmitting(false);
      setTwofaResending(false);
      if (ev.numbers && ev.numbers.length > 0) {
        setSelectedSmsNumberId(ev.numbers[0].id);
      }
    });

    const unPairing = subscribeSelfSigningPairingImported((ev) => {
      if (!mountedRef.current) return;
      if (ev.requiresConfirmation && ev.pendingToken) {
        const pendingToken = ev.pendingToken;
        const hasExisting = Boolean(ev.hasExistingPairing);
        void (async () => {
          const udidSuffix = ev.udid
            ? `\n${translateCurrent('signingOverlay.pairingDeviceUdid', { udid: `${ev.udid.slice(0, 8)}…` })}`
            : '';
          const choice = await presentNativeAlert({
            title: hasExisting
              ? translateCurrent('signingOverlay.pairingTitleReplace')
              : translateCurrent('signingOverlay.pairingTitleImport'),
            message: `${
              hasExisting
                ? translateCurrent('signingOverlay.pairingDescReplace')
                : translateCurrent('signingOverlay.pairingDescImport')
            }${udidSuffix}`,
            actions: [
              {
                id: 'cancel',
                title: translateCurrent('signingOverlay.pairingReject'),
                style: 'cancel',
              },
              {
                id: 'confirm',
                title: hasExisting
                  ? translateCurrent('signingOverlay.pairingConfirmReplace')
                  : translateCurrent('signingOverlay.pairingConfirmImport'),
                style: hasExisting ? 'destructive' : 'default',
              },
            ],
          });
          if (choice !== 'confirm') {
            void selfSigningService
              .importPairingFile({ pendingToken, discard: true })
              .catch(() => undefined);
            return;
          }
          try {
            const res = await selfSigningService.importPairingFile({ pendingToken });
            if (res.imported) {
              const msg = translateCurrent('signing.notice.pairingImported');
              notifySigningStatusChanged({ notice: { type: 'success', text: msg } });
              await presentNativeAlert({
                title: translateCurrent('signing.pairingTitle'),
                message: msg,
                actions: [{ id: 'ok', title: translateCurrent('common.ok'), style: 'default' }],
              });
            }
          } catch (err) {
            const msg =
              err instanceof Error
                ? err.message
                : translateCurrent('signingOverlay.pairingImportFailed');
            notifySigningStatusChanged({ notice: { type: 'error', text: msg } });
            await presentNativeAlert({
              title: translateCurrent('signingOverlay.pairingImportFailed'),
              message: msg,
              actions: [{ id: 'ok', title: translateCurrent('common.ok'), style: 'default' }],
            });
          }
        })();
        return;
      }

      if (ev.imported) {
        notifySigningStatusChanged({
          notice: { type: 'success', text: translateCurrent('signing.notice.pairingImported') },
        });
      } else if (ev.error) {
        notifySigningStatusChanged({
          notice: { type: 'error', text: ev.error },
        });
      }
    });

    return () => {
      mountedRef.current = false;
      unTwofa();
      unPairing();
      const pendingNonce = twofaNonceRef.current;
      if (pendingNonce !== null) {
        void selfSigningService
          .submit2FA({ nonce: pendingNonce, action: 'cancel' })
          .catch(() => undefined);
      }
    };
  }, [isNativeIOS]);

  const handleSubmit2FA = async (
    action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel',
    numberId?: number,
  ) => {
    if (!twofaEvent || twofaSubmitting || twofaResending) return;
    const isResendAction = action === 'resend' || action === 'sms' || action === 'devices';
    if (isResendAction) {
      setTwofaResending(true);
    } else {
      setTwofaSubmitting(true);
    }
    setTwofaError(null);
    try {
      await selfSigningService.submit2FA({
        nonce: twofaEvent.nonce,
        action,
        code: action === 'submit' ? twofaCode.trim() : undefined,
        numberId,
      });
      if (mountedRef.current && (action === 'submit' || action === 'cancel')) {
        setTwofaEvent(null);
        setTwofaCode('');
        setTwofaError(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setTwofaError(
          err instanceof Error
            ? err.message
            : isResendAction
              ? t('signingOverlay.twofaResendFailed')
              : t('signingOverlay.twofaSubmitFailed'),
        );
      }
    } finally {
      if (mountedRef.current) {
        setTwofaSubmitting(false);
        setTwofaResending(false);
      }
    }
  };

  if (!twofaEvent || typeof document === 'undefined') {
    return null;
  }

  const anyTwofaBusy = twofaSubmitting || twofaResending;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('signingOverlay.twofaTitle')}
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/50 px-5 backdrop-blur-sm"
    >
      <div className="lg-popover w-full max-w-sm space-y-3.5 p-5">
        <div className="space-y-1">
          <div className="text-[16px] font-semibold text-[var(--lg-text)]">
            {t('signingOverlay.twofaTitle')}
          </div>
          <p className="text-[13px] leading-relaxed text-[var(--lg-text-secondary)]">
            {twofaEvent.hint || t('signingOverlay.twofaHintDefault')}
          </p>
          {twofaEvent.lastError && (
            <p className="text-[13px] font-medium text-[var(--lg-red)]">
              {twofaEvent.lastError}
            </p>
          )}
        </div>

        {twofaError && (
          <div
            role="alert"
            className="rounded-[var(--lg-radius-control)] bg-[var(--lg-red-soft)] px-3 py-2 text-[13px] font-medium text-[var(--lg-red)]"
          >
            {twofaError}
          </div>
        )}

        <input
          type="text"
          inputMode="numeric"
          autoFocus
          maxLength={6}
          disabled={anyTwofaBusy}
          value={twofaCode}
          onChange={(e) => {
            setTwofaCode(e.target.value.replace(/\D/g, '').slice(0, 6));
            if (twofaError) setTwofaError(null);
          }}
          placeholder={t('signingOverlay.twofaPlaceholder')}
          className="lg-input h-12 px-3 text-center font-mono text-[20px] tracking-[0.28em]"
        />

        {twofaEvent.numbers && twofaEvent.numbers.length > 0 && (
          <div className="space-y-1.5">
            <div className="space-y-1.5">
              {twofaEvent.numbers.map((num) => {
                const selected = selectedSmsNumberId === num.id;
                return (
                  <button
                    key={num.id}
                    type="button"
                    disabled={anyTwofaBusy}
                    onClick={() => {
                      void haptics.selection();
                      setSelectedSmsNumberId(num.id);
                    }}
                    className={`flex w-full items-center justify-between rounded-[var(--lg-radius-control)] px-3 py-2 text-[13px] transition-colors ${
                      selected
                        ? 'bg-[var(--lg-accent-soft)] font-semibold text-[var(--lg-accent)]'
                        : 'bg-[var(--lg-surface-secondary)] text-[var(--lg-text)]'
                    }`}
                  >
                    <span className="font-mono">{num.numberWithDialCode}</span>
                    {selected && <CheckCircle2 className="h-4 w-4 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="space-y-2 pt-1">
          <button
            type="button"
            disabled={anyTwofaBusy || twofaCode.trim().length < 6}
            onClick={() => void handleSubmit2FA('submit')}
            className="lg-primary-pill min-h-[44px] w-full px-4 text-[15px] font-semibold"
          >
            {twofaSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{twofaSubmitting ? t('signingOverlay.twofaSubmitting') : t('signingOverlay.twofaSubmit')}</span>
          </button>
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              disabled={anyTwofaBusy}
              onClick={() => void handleSubmit2FA('resend')}
              className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium"
            >
              {twofaResending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('signingOverlay.twofaResend')}
            </button>
            <button
              type="button"
              disabled={anyTwofaBusy}
              onClick={() =>
                void handleSubmit2FA(
                  'sms',
                  selectedSmsNumberId || twofaEvent.numbers?.[0]?.id || 1,
                )
              }
              className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium"
            >
              {t('signingOverlay.twofaSmsBtn')}
            </button>
            <button
              type="button"
              disabled={anyTwofaBusy}
              onClick={() => void handleSubmit2FA('cancel')}
              className="lg-pill-btn min-h-[38px] px-2 text-[13px] font-medium text-[var(--lg-red)]"
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
