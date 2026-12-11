import { Capacitor } from '@capacitor/core';
import { Printer } from '@capgo/capacitor-printer';
import {
  isNativeIOSPlatform,
  NativeIOSKit,
  type NativePdfPaperSize,
} from 'native-ios-kit';
import { t } from '../../i18n';
import {
  harmonyExportPdf,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import { setNativePdfExportSuppressed } from '../../utils/nativeIOSKit';

export interface ExecutePrintOptions {
  title: string;
  onBeforeCapture?: () => void;
}

export interface ExportMistakePdfOptions {
  title: string;
  paperSize: NativePdfPaperSize;
  onBeforeCapture?: () => void;
  measureContentHeightMm?: () => number | undefined;
}

export interface ExportMistakePdfResult {
  mode: 'native' | 'android_print' | 'web_fallback';
  fileName?: string;
  pageCount?: number;
  message?: string;
}

/**
 * 判断当前是否运行在 Capacitor 原生容器（iOS / Android）中
 */
export function isNativePrintPlatform(): boolean {
  return Capacitor.isNativePlatform() || isNativeHarmonyPlatform();
}

/**
 * 判断当前是否运行在 Android 原生容器中
 */
export function isNativeAndroidPlatform(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

function nextAnimationFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

/**
 * 等待 KaTeX 字体与打印区内所有图片加载并完成 decode()，随后执行一次长公式缩放，
 * 确保导出矢量 PDF 或打印时无缺图、无字体回退、无公式溢出
 */
async function waitForPrintAssetsReady(onBeforeCapture?: () => void): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => undefined);
  }

  if (typeof document !== 'undefined') {
    const imgs = Array.from(
      document.querySelectorAll<HTMLImageElement>('.print-preview-stage img'),
    );
    await Promise.all(
      imgs.map(async (img) => {
        if (!img.complete || img.naturalWidth === 0) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 4000);
            const done = () => {
              window.clearTimeout(timer);
              resolve();
            };
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
          });
        }
        if (img.naturalWidth > 0 && typeof img.decode === 'function') {
          await img.decode().catch(() => undefined);
        }
      }),
    );
  }

  onBeforeCapture?.();
  await nextAnimationFrame();
}

/**
 * 双端打印适配器：
 * - 等待字体与图片就绪并重算长公式缩放，打印前归零滚动位置，结束后恢复原滚动位置
 * - iOS / Android 原生环境调用 @capgo/capacitor-printer 的 printWebView 唤起系统打印面板
 * - 浏览器 Web 环境临时更新 document.title 后调用 window.print()
 */
export async function executePrint(
  titleOrOptions: string | ExecutePrintOptions,
): Promise<void> {
  const options: ExecutePrintOptions =
    typeof titleOrOptions === 'string' ? { title: titleOrOptions } : titleOrOptions;
  const safeTitle = options.title.trim() || t('print.defaultDocTitle');

  await waitForPrintAssetsReady(options.onBeforeCapture);

  const savedScrollX = window.scrollX;
  const savedScrollY = window.scrollY;
  window.scrollTo(0, 0);
  await nextAnimationFrame();

  try {
    // 原生鸿蒙端通过 API 14+ ArkWeb createPdf() 导出矢量 PDF 并调起系统分享/打印面板
    if (isNativeHarmonyPlatform()) {
      await exportMistakePdf({
        title: safeTitle,
        paperSize: 'a4',
      });
      return;
    }

    // 原生环境（iOS / Android）一律通过原生打印插件唤起系统打印服务，严禁在 Android WebView 退回 window.print()
    if (Capacitor.isNativePlatform() || Capacitor.getPlatform() === 'android') {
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

    await nextAnimationFrame();
    try {
      window.print();
    } finally {
      // 兜底恢复标题（兼容部分不触发 afterprint 的移动端浏览器）
      window.setTimeout(restoreTitle, 1500);
    }
  } finally {
    window.scrollTo(savedScrollX, savedScrollY);
  }
}

/**
 * 一键导出无损多页矢量 PDF：
 * - iOS 原生端：临时加 .native-pdf-export 与 @page { margin: 0 !important }（由 Swift printableRect 唯一控制边距），
 *   等待字体与图片解码就绪、回滚顶部并重算热敏纸实测高度，导出结束在 finally 中完整还原 DOM 与滚动位置；
 * - Android 原生端：直接通过 @capgo/capacitor-printer 唤起安卓系统原生打印服务（内置「另存为 PDF」），
 *   绝不退回无响应的 window.print()；
 * - Web 浏览器端：回退调用浏览器打印面板并提示用户选择「另存为 PDF」。
 */
export async function exportMistakePdf(
  options: ExportMistakePdfOptions,
): Promise<ExportMistakePdfResult> {
  const safeTitle = options.title.trim() || t('print.defaultDocTitle');

  if (isNativeIOSPlatform()) {
    await waitForPrintAssetsReady(options.onBeforeCapture);

    const savedScrollX = window.scrollX;
    const savedScrollY = window.scrollY;
    const rootEl = document.documentElement;
    const overrideStyle = document.createElement('style');
    overrideStyle.setAttribute('data-native-pdf-page-override', 'true');
    overrideStyle.textContent = '@page { margin: 0 !important; }';

    rootEl.classList.add('native-pdf-export');
    document.head.appendChild(overrideStyle);
    window.scrollTo(0, 0);
    setNativePdfExportSuppressed(true);

    try {
      // 连续两帧确保 WKWebView 提交 .native-pdf-export、@page 边距覆盖与滚动归零后再测量热敏内容高度
      await nextAnimationFrame();
      await nextAnimationFrame();

      const measuredContentHeightMm = options.measureContentHeightMm?.();

      const res = await NativeIOSKit.exportPdf({
        filename: safeTitle,
        paperSize: options.paperSize,
        ...(typeof measuredContentHeightMm === 'number' &&
        Number.isFinite(measuredContentHeightMm) &&
        measuredContentHeightMm > 0
          ? { contentHeightMm: measuredContentHeightMm }
          : {}),
      });
      return {
        mode: 'native',
        fileName: res.fileName,
        pageCount: res.pageCount,
        message: t('print.adapter.iosExported', {
          pages: res.pageCount,
          fileName: res.fileName,
        }),
      };
    } finally {
      setNativePdfExportSuppressed(false);
      rootEl.classList.remove('native-pdf-export');
      overrideStyle.remove();
      window.scrollTo(savedScrollX, savedScrollY);
    }
  }

  if (isNativeHarmonyPlatform()) {
    await waitForPrintAssetsReady(options.onBeforeCapture);

    const savedScrollX = window.scrollX;
    const savedScrollY = window.scrollY;
    const rootEl = document.documentElement;
    const overrideStyle = document.createElement('style');
    overrideStyle.setAttribute('data-native-pdf-page-override', 'true');
    overrideStyle.textContent = '@page { margin: 0 !important; }';

    rootEl.classList.add('native-pdf-export');
    document.head.appendChild(overrideStyle);
    window.scrollTo(0, 0);

    try {
      await nextAnimationFrame();
      await nextAnimationFrame();

      const measuredContentHeightMm = options.measureContentHeightMm?.();
      const res = await harmonyExportPdf({
        filename: safeTitle,
        paperSize: options.paperSize,
        ...(typeof measuredContentHeightMm === 'number' &&
        Number.isFinite(measuredContentHeightMm) &&
        measuredContentHeightMm > 0
          ? { contentHeightMm: measuredContentHeightMm }
          : {}),
      });
      return {
        mode: 'native',
        fileName: res.fileName,
        message: t('print.adapter.harmonyExported', {
          fileName: res.fileName || safeTitle,
        }),
      };
    } finally {
      rootEl.classList.remove('native-pdf-export');
      overrideStyle.remove();
      window.scrollTo(savedScrollX, savedScrollY);
    }
  }

  if (isNativeAndroidPlatform()) {
    await waitForPrintAssetsReady(options.onBeforeCapture);

    const savedScrollX = window.scrollX;
    const savedScrollY = window.scrollY;
    window.scrollTo(0, 0);
    await nextAnimationFrame();

    try {
      await Printer.printWebView({ name: safeTitle });
      return {
        mode: 'android_print',
        message: t('print.adapter.androidHint'),
      };
    } finally {
      window.scrollTo(savedScrollX, savedScrollY);
    }
  }

  await executePrint({
    title: safeTitle,
    onBeforeCapture: options.onBeforeCapture,
  });
  return {
    mode: 'web_fallback',
    message: t('print.adapter.webSavePdfHint'),
  };
}
