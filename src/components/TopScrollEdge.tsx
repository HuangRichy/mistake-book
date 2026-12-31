import { forwardRef, type CSSProperties } from 'react';

export interface TopScrollEdgeProps {
  position?: 'fixed' | 'absolute';
  zIndexClass?: string;
  className?: string;
  style?: CSSProperties;
  'data-hidden'?: 'true' | 'false';
}

/**
 * Apple ScrollEdgeEffectStyle.soft 风格顶部滚动边缘柔化层（三档阶梯浅模糊 + 六停靠点宽羽化渐变）。
 * - 模糊层在胶囊底部（calc(var(--safe-top) + 56px)）干净收束，消除单框大半径 blur + mask 的硬切线
 * - 顶层渐变按 var(--safe-top) 像素停靠点延伸至 calc(var(--safe-top) + 108px)，兼容灵动岛与刘海屏浅/深色
 */
export const TopScrollEdge = forwardRef<HTMLDivElement, TopScrollEdgeProps>(
  function TopScrollEdge(
    { position = 'fixed', zIndexClass = 'z-[25]', className = '', style, 'data-hidden': dataHidden },
    ref,
  ) {
    const positionClass = position === 'absolute' ? 'absolute' : 'fixed';
    return (
      <div
        ref={ref}
        aria-hidden="true"
        data-hidden={dataHidden}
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
