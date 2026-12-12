import { Check } from 'lucide-react';
import { useIsAndroidM3, useIsHarmonyDesign } from '../utils/platform';

export interface PlatformSwitchProps {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (next: boolean) => void;
}

/**
 * 多平台自适应开关：
 * - Android 端呈现 Material 3 规范 Switch（52x32dp 轨道 + 16dp→24dp 拇指勾选态 + 48dp 最小触控热区）
 * - HarmonyOS 端呈现 HarmonyOS Design 胶囊开关（#0A59F7 / #317AF7 激活轨道 + 柔和阴影圆球）
 * - iOS / Web 端保持原样 iOS 胶囊开关，零回归
 */
export function PlatformSwitch({
  checked,
  disabled = false,
  ariaLabel,
  onChange,
}: PlatformSwitchProps) {
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();

  if (isAndroidM3) {
    return (
      <button
        type="button"
        role="switch"
        disabled={disabled}
        aria-checked={checked}
        aria-label={ariaLabel}
        onClick={() => onChange(!checked)}
        className="m3-switch"
      >
        <span className="m3-switch-track" aria-hidden="true">
          <span className="m3-switch-thumb">
            {checked && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
          </span>
        </span>
      </button>
    );
  }

  if (isHarmonyDesign) {
    return (
      <button
        type="button"
        role="switch"
        disabled={disabled}
        aria-checked={checked}
        aria-label={ariaLabel}
        onClick={() => onChange(!checked)}
        className="hm-switch"
      >
        <span className="hm-switch-track" aria-hidden="true">
          <span className="hm-switch-thumb" />
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      role="switch"
      disabled={disabled}
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[28px] w-[48px] shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-45 ${
        checked
          ? 'bg-[var(--lg-accent-fill)]'
          : 'bg-[var(--lg-surface-tertiary)]'
      }`}
    >
      <span
        className={`inline-block h-[22px] w-[22px] transform rounded-full bg-white shadow transition-transform duration-200 ${
          checked ? 'translate-x-[23px]' : 'translate-x-[3px]'
        }`}
      />
    </button>
  );
}
