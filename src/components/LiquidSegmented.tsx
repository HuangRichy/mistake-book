import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { haptics } from '../utils/haptics';
import { useIsAndroidM3, useIsHarmonyDesign } from '../utils/platform';

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  subLabel?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface LiquidSegmentedProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}

/**
 * 多平台分段控制器：
 * - iOS / Web：iOS 26 / 27 滑动滑块式分段控制器（带真实弹性平移滑块）
 * - Android：Material 3 Segmented Button（1px outline 外框 + 分隔线 + secondaryContainer 选中态 + 勾选提示）
 * - HarmonyOS：HarmonyOS Design 胶囊分段按钮（浅灰/深灰胶囊底槽 + 实体浮起胶囊滑块 + 品牌色强调）
 */
export function LiquidSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'md',
  className = '',
}: LiquidSegmentedProps<T>) {
  const isAndroidM3 = useIsAndroidM3();
  const isHarmonyDesign = useIsHarmonyDesign();
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const count = Math.max(1, options.length);
  const activeIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );

  const handleRadioKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    const key = e.key;
    if (
      key !== 'ArrowRight' &&
      key !== 'ArrowDown' &&
      key !== 'ArrowLeft' &&
      key !== 'ArrowUp' &&
      key !== 'Home' &&
      key !== 'End'
    ) {
      return;
    }
    e.preventDefault();
    const total = options.length;
    if (total === 0) return;

    let targetIdx = currentIdx;
    if (key === 'Home') {
      targetIdx = options.findIndex((opt) => !opt.disabled);
    } else if (key === 'End') {
      for (let i = total - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) {
          targetIdx = i;
          break;
        }
      }
    } else {
      const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
      for (let offset = 1; offset <= total; offset += 1) {
        const candidate = (currentIdx + step * offset + total) % total;
        if (!options[candidate]?.disabled) {
          targetIdx = candidate;
          break;
        }
      }
    }

    if (targetIdx < 0 || targetIdx >= total) return;
    const nextOpt = options[targetIdx];
    if (!nextOpt || nextOpt.disabled) return;
    btnRefs.current[targetIdx]?.focus();
    if (nextOpt.value !== value) {
      void haptics.selection();
      onChange(nextOpt.value);
    }
  };

  if (isAndroidM3) {
    return (
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        data-size={size}
        className={`m3-segmented ${className}`}
        style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      >
        {options.map((opt, idx) => {
          const isActive = opt.value === value;
          return (
            <button
              key={opt.value}
              ref={(el) => {
                btnRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isActive}
              tabIndex={isActive ? 0 : -1}
              disabled={opt.disabled}
              onKeyDown={(e) => handleRadioKeyDown(e, idx)}
              onClick={(e) => {
                e.stopPropagation();
                if (opt.disabled || opt.value === value) return;
                void haptics.selection();
                onChange(opt.value);
              }}
              className="m3-segmented-btn"
            >
              <span className="inline-flex max-w-full items-center justify-center gap-1 truncate">
                {isActive && !opt.icon && size !== 'xs' ? (
                  <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} aria-hidden="true" />
                ) : (
                  opt.icon
                )}
                <span className="truncate">{opt.label}</span>
              </span>
              {opt.subLabel && (
                <span className="mt-0.5 max-w-full truncate text-[11px] leading-none opacity-80">
                  {opt.subLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  if (isHarmonyDesign) {
    return (
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        data-size={size}
        className={`hm-segmented ${className}`}
        style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      >
        <span
          aria-hidden="true"
          className="hm-segmented-thumb"
          style={{
            width: `calc((100% - 6px) / ${count})`,
            transform: `translateX(${activeIndex * 100}%)`,
          }}
        />
        {options.map((opt, idx) => {
          const isActive = opt.value === value;
          return (
            <button
              key={opt.value}
              ref={(el) => {
                btnRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isActive}
              tabIndex={isActive ? 0 : -1}
              disabled={opt.disabled}
              onKeyDown={(e) => handleRadioKeyDown(e, idx)}
              onClick={(e) => {
                e.stopPropagation();
                if (opt.disabled || opt.value === value) return;
                void haptics.selection();
                onChange(opt.value);
              }}
              className="hm-segmented-btn"
            >
              <span className="inline-flex max-w-full items-center justify-center gap-1 truncate">
                {opt.icon}
                <span className="truncate">{opt.label}</span>
              </span>
              {opt.subLabel && (
                <span className="mt-0.5 max-w-full truncate text-[11px] leading-none opacity-80">
                  {opt.subLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>
    );
  }

  const paddingClass =
    size === 'xs'
      ? 'min-h-[28px] px-1.5 py-1 text-[11px]'
      : size === 'sm'
        ? 'min-h-[34px] px-2 py-1 text-[13px]'
        : 'min-h-[38px] px-2.5 py-1.5 text-[14px]';

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`lg-segmented ${className}`}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {/* 真实平移的实体滑块（2.5px × 2 = 5px 与轨道内边距像素对齐） */}
      <span
        aria-hidden="true"
        className="lg-segmented-thumb"
        style={{
          width: `calc((100% - 5px) / ${count})`,
          transform: `translateX(${activeIndex * 100}%)`,
        }}
      />

      {options.map((opt, idx) => {
        const isActive = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={isActive}
            tabIndex={isActive ? 0 : -1}
            disabled={opt.disabled}
            onKeyDown={(e) => handleRadioKeyDown(e, idx)}
            onClick={(e) => {
              e.stopPropagation();
              if (opt.disabled || opt.value === value) return;
              void haptics.selection();
              onChange(opt.value);
            }}
            className={`relative z-[1] flex min-w-0 flex-col items-center justify-center rounded-full font-medium leading-tight transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${paddingClass} ${
              isActive
                ? 'font-semibold text-[var(--lg-lens-text)]'
                : 'text-[var(--lg-text-secondary)] active:opacity-70'
            }`}
          >
            <span className="inline-flex max-w-full items-center justify-center gap-1 truncate">
              {opt.icon}
              <span className="truncate">{opt.label}</span>
            </span>
            {opt.subLabel && (
              <span
                className={`mt-0.5 max-w-full truncate text-[11px] leading-none ${
                  isActive
                    ? 'text-[var(--lg-lens-text)] opacity-85'
                    : 'text-[var(--lg-text-secondary)]'
                }`}
              >
                {opt.subLabel}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
