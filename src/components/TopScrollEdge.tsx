import { forwardRef, type CSSProperties } from 'react';

export interface TopScrollEdgeProps {
  position?: 'fixed' | 'absolute';
  zIndexClass?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * Apple ScrollEdgeEffectStyle.soft 风格顶部滚动边缘柔化层（三档阶梯浅模糊 + 六停靠点宽羽化渐变）。
 * - 模糊层在胶囊底部（calc(var(--safe-top) + 56px)）干净收束，消除单框大半径 blur + mask 的硬切线
 * - 顶层渐变平滑延伸至胶囊下方 ~40px，自然融入背景画布
 */
export const TopScrollEdge = forwardRef<HTMLDivElement, TopScrollEdgeProps>(
  function TopScrollEdge(
    { position = 'fixed', zIndexClass = 'z-[25]', className = '', style },
    ref,
  ) {
    const positionClass = position === 'absolute' ? 'absolute' : 'fixed';
    return (
      <div
        ref={ref}
        aria-hidden="true"
        className={`lg-scroll-edge-top pointer-events-none inset-x-0 top-0 ${positionClass} ${zIndexClass} ${className}`}
        style={style}
      >
        <div className="lg-scroll-edge-blur-1" />
        <div className="lg-scroll-edge-blur-2" />
        <div className="lg-scroll-edge-blur-3" />
        <div className="lg-scroll-edge-feather" />
      </div>
    );
  },
);
