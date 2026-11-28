import { Capacitor } from '@capacitor/core';
import { Printer } from '@capgo/capacitor-printer';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type NativePdfPaperSize,
} from 'native-ios-kit';

export interface ExportMistakePdfOptions {
  title: string;
  paperSize: NativePdfPaperSize;
}

export interface ExportMistakePdfResult {
  mode: 'native' | 'web_fallback';
  fileName?: string;
  pageCount?: number;
  message?: string;
}

/**
 * 判断当前是否运行在 Capacitor 原生容器（iOS / Android）中
 */
export function isNativePrintPlatform(): boolean {
  return Capacitor.isNativePlatform();
}

/**
 * 等待 KaTeX 字体与打印区内所有图片完成解码，确保导出矢量 PDF 无缺图或字体回退
 */
async function waitForPrintAssetsReady(): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => undefined);
  }

  if (typeof document !== 'undefined') {
    const imgs = Array.from(
      document.querySelectorAll<HTMLImageElement>('.print-preview-stage img'),
    );
    await Promise.all(
      imgs.map(async (img) => {
        if (img.complete && img.naturalWidth > 0) {
          if (typeof img.decode === 'function') {
            await img.decode().catch(() => undefined);
          }
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 4000);
          const done = () => {
            window.clearTimeout(timer);
            resolve();
          };
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        });
      }),
    );
  }

  // 等待一帧确保布局与长公式缩放提交完成
  await new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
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

/**
 * 一键导出无损多页矢量 PDF：
 * - iOS 原生端：等待字体与图片解码就绪后，调用 NativeIOSKit.exportPdf（UIPrintPageRenderer 渲染矢量 PDF 并弹系统分享面板）
 * - Web / 非 iOS 端：回退调用浏览器打印面板并提示用户选择「另存为 PDF」
 */
export async function exportMistakePdf(
  options: ExportMistakePdfOptions,
): Promise<ExportMistakePdfResult> {
  const safeTitle = options.title.trim() || '错题巩固练习卷';
  await waitForPrintAssetsReady();

  if (isNativeIOSPlatform()) {
    const res = await NativeIOSKit.exportPdf({
      filename: safeTitle,
      paperSize: options.paperSize,
    });
    return {
      mode: 'native',
      fileName: res.fileName,
      pageCount: res.pageCount,
      message: `已生成 ${res.pageCount} 页矢量 PDF（${res.fileName}）`,
    };
  }

  await executePrint(safeTitle);
  return {
    mode: 'web_fallback',
    message: '请在打印面板中选择“另存为 PDF”',
  };
}
