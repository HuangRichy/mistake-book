import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  role?: 'dialog' | 'alertdialog';
  ariaLabelledBy?: string;
  ariaLabel?: string;
  className?: string;
  backdropClassName?: string;
  usePortal?: boolean;
  closeOnBackdropClick?: boolean;
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => {
      if (el.hasAttribute('disabled')) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      return el.offsetParent !== null || el === document.activeElement;
    },
  );
}

/**
 * 通用无障碍模态容器：
 * - Escape 键关闭（阻止事件冒泡以免与外层嵌套处理器冲突）
 * - Tab / Shift+Tab 焦点陷阱，严格锁定在弹窗内部可聚焦元素间循环
 * - 打开时保存触发元素并自动聚焦首个可交互控件；关闭/卸载时自动还原焦点
 * - 支持可选 Portal 挂载与点击遮罩层关闭
 */
export function ModalShell({
  open,
  onClose,
  role = 'dialog',
  ariaLabelledBy,
  ariaLabel,
  className = '',
  backdropClassName = '',
  usePortal = false,
  closeOnBackdropClick = true,
  children,
}: ModalShellProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;

    // 下一微任务/帧聚焦弹窗内首个可交互元素，若无则聚焦容器自身
    const rafId = window.requestAnimationFrame(() => {
      const target = containerRef.current;
      if (!target) return;
      if (target.contains(document.activeElement)) return;
      const focusables = getFocusableElements(target);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        target.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab') return;
      const target = containerRef.current;
      if (!target) return;

      const focusables = getFocusableElements(target);
      if (focusables.length === 0) {
        event.preventDefault();
        target.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !target.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || !target.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown, true);
      if (previouslyFocused && document.contains(previouslyFocused)) {
        try {
          previouslyFocused.focus({ preventScroll: true });
        } catch {
          // 忽略已失效或不可聚焦节点
        }
      }
      void container;
    };
  }, [open]);

  if (!open) return null;

  const modalNode = (
    <div
      className={backdropClassName}
      onClick={(e) => {
        if (closeOnBackdropClick && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={containerRef}
        role={role}
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-label={ariaLabel}
        tabIndex={-1}
        className={className || 'contents'}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );

  if (usePortal && typeof document !== 'undefined') {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
