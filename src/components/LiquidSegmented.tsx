import type { ReactNode } from 'react';
import { haptics } from '../utils/haptics';

export interface SegmentedOption<T extends string> {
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
 * iOS 26 / 27 滑动滑块式分段控制器（带真实弹性平移滑块与触感反馈）
 */
export function LiquidSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'md',
  className = '',
}: LiquidSegmentedProps<T>) {
  const count = Math.max(1, options.length);
  const activeIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );

  const paddingClass =
    size === 'xs'
      ? 'min-h-[28px] px-2 py-1 text-[11px]'
      : size === 'sm'
        ? 'min-h-[34px] px-2 py-1 text-[12px]'
        : 'min-h-[38px] px-2.5 py-1.5 text-[13px]';

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={`lg-segmented ${className}`}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {/* 真实平移的液态玻璃滑块 */}
      <span
        aria-hidden="true"
        className="lg-segmented-thumb"
        style={{
          width: `calc((100% - 6px) / ${count})`,
          transform: `translateX(${activeIndex * 100}%)`,
        }}
      />

      {options.map((opt) => {
        const isActive = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            disabled={opt.disabled}
            onClick={(e) => {
              e.stopPropagation();
              if (opt.disabled || opt.value === value) return;
              void haptics.selection();
              onChange(opt.value);
            }}
            className={`relative z-10 flex flex-col items-center justify-center rounded-full font-medium leading-tight transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-40 ${paddingClass} ${
              isActive
                ? 'text-[var(--lg-accent)] font-semibold'
                : 'text-[var(--lg-text-secondary)] active:opacity-75'
            }`}
          >
            <span className="inline-flex items-center justify-center gap-1 truncate">
              {opt.icon}
              <span className="truncate">{opt.label}</span>
            </span>
            {opt.subLabel && (
              <span
                className={`mt-0.5 text-[10px] leading-none ${
                  isActive ? 'text-[var(--lg-accent)] opacity-80' : 'text-[var(--lg-text-tertiary)]'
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

export default LiquidSegmented;
