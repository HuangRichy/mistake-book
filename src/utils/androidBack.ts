import { useEffect, useRef } from 'react';
import { useIsTabActive } from './tabActive';

export type BackHandler = () => boolean;

// 模块级返回键处理栈（后注册先响应，用于安卓硬件返回键逐层关闭弹窗/抽屉）
const backHandlerStack: BackHandler[] = [];

/**
 * 注册安卓返回键处理回调，返回注销函数；回调返回 true 表示已消费本次返回事件
 */
export function registerBackHandler(handler: BackHandler): () => void {
  backHandlerStack.push(handler);
  return () => {
    const idx = backHandlerStack.lastIndexOf(handler);
    if (idx !== -1) {
      backHandlerStack.splice(idx, 1);
    }
  };
}

/**
 * 自栈顶依次分发返回事件，首个返回 true 的处理函数将截断后续传递
 */
export function dispatchBackPress(): boolean {
  for (let i = backHandlerStack.length - 1; i >= 0; i -= 1) {
    if (backHandlerStack[i]()) {
      return true;
    }
  }
  return false;
}

/**
 * React Hook：在弹窗/抽屉处于打开态时将其关闭逻辑压入返回键栈，关闭或卸载时自动出栈
 */
export function useBackHandler(active: boolean, handler: BackHandler): void {
  const isTabActive = useIsTabActive();
  const effectiveActive = active && isTabActive;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!effectiveActive) return;
    return registerBackHandler(() => handlerRef.current());
  }, [effectiveActive]);
}
