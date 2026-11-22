import { Capacitor } from '@capacitor/core';
import { Printer } from '@capgo/capacitor-printer';

/**
 * 判断当前是否运行在 Capacitor 原生容器（iOS / Android）中
 */
export function isNativePrintPlatform(): boolean {
  return Capacitor.isNativePlatform();
}

/**
 * 双端打印适配器：
 * - iOS / Android 原生环境调用 @capgo/capacitor-printer 的 printWebView 唤起系统打印面板
 * - 浏览器 Web 环境临时更新 document.title 后调用 window.print()
 */
export async function executePrint(documentTitle: string): Promise<void> {
  const safeTitle = documentTitle.trim() || '错题巩固练习卷';

  if (Capacitor.isNativePlatform()) {
    await Printer.printWebView({ name: safeTitle });
    return;
  }

  const previousTitle = document.title;
  document.title = safeTitle;

  const restoreTitle = () => {
    document.title = previousTitle;
    window.removeEventListener('afterprint', restoreTitle);
  };

  window.addEventListener('afterprint', restoreTitle);

  // 延迟一帧确保 React 状态（含动态 @page 样式）已完成提交
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      try {
        window.print();
      } finally {
        // 兜底恢复标题（兼容部分不触发 afterprint 的移动端浏览器）
        window.setTimeout(restoreTitle, 1500);
        resolve();
      }
    });
  });
}
