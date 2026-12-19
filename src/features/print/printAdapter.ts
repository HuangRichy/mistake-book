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
import {
  sliceExportPageRect,
  type ExportPageRect,
} from './printLayout';

export { sliceExportPageRect, type ExportPageRect };

export interface ExecutePrintOptions {
  title: string;
  paperSize?: NativePdfPaperSize;
  measureContentHeightMm?: () => number | undefined;
  onBeforeCapture?: () => void;
  /** 导出前自检：期望渲染在打印卷面中的题目卡片总数，防止塌缩残卷 */
  expectedQuestionCount?: number;
}

export interface ExportMistakePdfOptions {
  title: string;
  paperSize: NativePdfPaperSize;
  onBeforeCapture?: () => void;
  measureContentHeightMm?: () => number | undefined;
  /** 导出前自检：期望渲染在打印卷面中的题目卡片总数，防止塌缩残卷 */
  expectedQuestionCount?: number;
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
 * 导出前轻量完整性自检：确认实际渲染在打印舞台中的题卡总数与选中题数一致，避免输出残卷
 */
function assertRenderedPrintQuestionCount(expectedQuestionCount?: number): void {
  if (
    typeof document === 'undefined' ||
    typeof expectedQuestionCount !== 'number' ||
    expectedQuestionCount <= 0
  ) {
    return;
  }
  const renderedCount = document.querySelectorAll(
    '.print-preview-stage .print-question-item',
  ).length;
  if (renderedCount !== expectedQuestionCount) {
    console.warn(
      `[printAdapter] rendered question count mismatch: expected=${expectedQuestionCount}, actual=${renderedCount}`,
    );
    throw new Error(
      `Print layout verification failed (${renderedCount}/${expectedQuestionCount})`,
    );
  }
}

async function waitAndDecodeImage(
  img: HTMLImageElement,
  timeoutMs: number,
): Promise<{ ok: boolean; timedOut: boolean }> {
  let timedOut = false;
  if (!img.complete || img.naturalWidth === 0) {
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        timedOut = true;
        img.removeEventListener('load', done);
        img.removeEventListener('error', done);
        resolve();
      }, timeoutMs);
      const done = () => {
        window.clearTimeout(timer);
        resolve();
      };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    });
  }
  if (!img.complete || img.naturalWidth === 0) {
    return { ok: false, timedOut };
  }
  if (typeof img.decode === 'function') {
    try {
      await img.decode();
    } catch {
      return { ok: false, timedOut };
    }
  }
  return { ok: true, timedOut };
}

/**
 * 等待 KaTeX 字体与打印区（含离屏测量沙箱）内所有图片加载并完成 decode()，随后执行一次长公式缩放；
 * 对超时或解码异常图片自动重试一次，若关键打印图仍未就绪则中断导出并给出明确提示，防止静默生成缺图试卷。
 */
async function waitForPrintAssetsReady(onBeforeCapture?: () => void): Promise<void> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => undefined);
  }

  if (typeof document !== 'undefined') {
    const imgs = Array.from(
      document.querySelectorAll<HTMLImageElement>(
        '.print-preview-stage img, .print-measure-sandbox img',
      ),
    );
    await Promise.all(
      imgs.map(async (img) => {
        const first = await waitAndDecodeImage(img, 4000);
        if (first.ok) return;

        // 自动重试一次加载/解码，应对 Blob URL 或大图首帧解码偶发超时
        if (!img.complete || img.naturalWidth === 0) {
          const srcAttr = img.getAttribute('src') || img.src;
          if (srcAttr) {
            img.src = '';
            img.src = srcAttr;
            await waitAndDecodeImage(img, 3000);
          }
        } else if (typeof img.decode === 'function') {
          await nextAnimationFrame();
          await img.decode().catch(() => undefined);
        }
      }),
    );

    const brokenCriticalImgs = Array.from(
      document.querySelectorAll<HTMLImageElement>('.print-preview-stage img'),
    ).filter((img) => {
      const hasSrc = Boolean((img.getAttribute('src') || img.src || '').trim());
      return hasSrc && (!img.complete || img.naturalWidth === 0);
    });
    if (brokenCriticalImgs.length > 0) {
      console.warn(
        `[printAdapter] ${brokenCriticalImgs.length} critical figure image(s) failed to load before PDF export`,
      );
      throw new Error(
        t('print.adapter.imagesNotReady', { count: brokenCriticalImgs.length }),
      );
    }
  }

  onBeforeCapture?.();
  await nextAnimationFrame();
}

/**
 * 测量当前打印舞台内所有 `.print-page`（或热敏卷纸容器）在文档坐标系中的精确矩形，
 * 供 iOS 原生侧通过 WKWebView.createPDF(configuration:) 逐页确定性矢量导出/打印。
 */
function measureExportPageRects(paperSize: NativePdfPaperSize): ExportPageRect[] {
  if (typeof document === 'undefined') return [];
  let pages = Array.from(
    document.querySelectorAll<HTMLElement>('.print-preview-stage .print-page'),
  );
  if (pages.length === 0) {
    pages = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.print-preview-stage .print-sheet-page, .print-preview-stage .print-sheet',
      ),
    );
  }
  const scrollX = window.scrollX || window.pageXOffset || 0;
  const scrollY = window.scrollY || window.pageYOffset || 0;

  const rects: ExportPageRect[] = [];
  for (const el of pages) {
    const rect = el.getBoundingClientRect();
    const baseRect: ExportPageRect = {
      x: Math.max(0, Number((rect.left + scrollX).toFixed(2))),
      y: Math.max(0, Number((rect.top + scrollY).toFixed(2))),
      width: Number(rect.width.toFixed(2)),
      height: Number(rect.height.toFixed(2)),
    };
    if (baseRect.width <= 1 || baseRect.height <= 1) continue;
    const isOversized = el.classList.contains('is-oversized');
    rects.push(...sliceExportPageRect(baseRect, paperSize, isOversized));
  }
  return rects;
}

/**
 * 在 iOS 原生容器内临时展开 `.native-pdf-export` 1:1 物理尺寸纸张、抑制原生 TopBar、测量精确分页矩形，
 * 并在导出分享面板或 AirPrint 打印面板关闭后再恢复页面布局与原生 TopBar。
 */
async function withNativeIosPdfLayout<T>(
  options: {
    title: string;
    paperSize: NativePdfPaperSize;
    onBeforeCapture?: () => void;
    measureContentHeightMm?: () => number | undefined;
    expectedQuestionCount?: number;
  },
  invokeNative: (payload: {
    filename: string;
    paperSize: NativePdfPaperSize;
    pageRects?: ExportPageRect[];
    expectedPageCount?: number;
    contentHeightMm?: number;
  }) => Promise<T>,
): Promise<T> {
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
    // 连续两帧确保 WKWebView 提交 .native-pdf-export 的 1:1 物理尺寸展开与滚动归零
    await nextAnimationFrame();
    await nextAnimationFrame();

    // 1:1 物理展开后再执行一次公式贴合、题卡总数完整性自检与页面矩形测量
    options.onBeforeCapture?.();
    await nextAnimationFrame();

    assertRenderedPrintQuestionCount(options.expectedQuestionCount);
    const pageRects = measureExportPageRects(options.paperSize);
    const measuredContentHeightMm = options.measureContentHeightMm?.();

    return await invokeNative({
      filename: options.title,
      paperSize: options.paperSize,
      ...(pageRects.length > 0
        ? { pageRects, expectedPageCount: pageRects.length }
        : {}),
      ...(typeof measuredContentHeightMm === 'number' &&
      Number.isFinite(measuredContentHeightMm) &&
      measuredContentHeightMm > 0
        ? { contentHeightMm: measuredContentHeightMm }
        : {}),
    });
  } finally {
    setNativePdfExportSuppressed(false);
    rootEl.classList.remove('native-pdf-export');
    overrideStyle.remove();
    window.scrollTo(savedScrollX, savedScrollY);
  }
}

/**
 * 双端打印适配器：
 * - iOS 原生端：复用与 exportPdf 同一套逐页矢量 PDF 生成管线产出严格 N 页的临时 PDF，
 *   再经 UIPrintInteractionController.shared.printingItem 拉起系统 AirPrint（彻底弃用 viewPrintFormatter，消除翻倍空白页）；
 * - HarmonyOS 原生端：通过 API 14+ ArkWeb createPdf() 导出矢量 PDF 并调起系统分享/打印面板；
 * - Android 原生端：通过 @capgo/capacitor-printer 的 printWebView 唤起系统打印服务；
 * - 浏览器 Web 环境：临时更新 document.title 后调用 window.print()。
 */
export async function executePrint(
  titleOrOptions: string | ExecutePrintOptions,
): Promise<void> {
  const options: ExecutePrintOptions =
    typeof titleOrOptions === 'string' ? { title: titleOrOptions } : titleOrOptions;
  const safeTitle = options.title.trim() || t('print.defaultDocTitle');

  // iOS 原生端：先逐页流式生成严格 N 页矢量 PDF，再直接交由 UIPrintInteractionController.printingItem 打印，面板关闭后恢复 TopBar
  if (isNativeIOSPlatform()) {
    await withNativeIosPdfLayout(
      {
        title: safeTitle,
        paperSize: options.paperSize ?? 'a4',
        onBeforeCapture: options.onBeforeCapture,
        measureContentHeightMm: options.measureContentHeightMm,
        expectedQuestionCount: options.expectedQuestionCount,
      },
      (payload) => NativeIOSKit.printPdf(payload),
    );
    return;
  }

  // 原生鸿蒙端通过 API 14+ ArkWeb createPdf() 导出矢量 PDF 并调起系统分享/打印面板（透传实际纸张规格）
  if (isNativeHarmonyPlatform()) {
    await exportMistakePdf({
      title: safeTitle,
      paperSize: options.paperSize ?? 'a4',
      onBeforeCapture: options.onBeforeCapture,
      measureContentHeightMm: options.measureContentHeightMm,
      expectedQuestionCount: options.expectedQuestionCount,
    });
    return;
  }

  await waitForPrintAssetsReady(options.onBeforeCapture);

  const savedScrollX = window.scrollX;
  const savedScrollY = window.scrollY;
  window.scrollTo(0, 0);
  await nextAnimationFrame();

  try {
    // Android 原生环境一律通过原生打印插件唤起系统打印服务，严禁退回 window.print()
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
 * - iOS 原生端：临时加 .native-pdf-export 展开 1:1 物理尺寸纸张、等待字体/KaTeX/图片就绪后精确测量每张 `.print-page` 边界，
 *   交由原生 WKWebView.createPDF + 磁盘流式 CGContext 逐页矢量写盘并经后台 CGPDFDocument 校验总页数 == N，待系统分享面板关闭后再恢复原生 TopBar；
 * - HarmonyOS 原生端：外部边距 0，导出期间同步抑制鸿蒙原生 TopBar，由 `.print-page` 内部 padding 唯一控制留白；
 * - Android 原生端：通过 @capgo/capacitor-printer 唤起安卓系统原生打印服务（内置「另存为 PDF」）；
 * - Web 浏览器端：回退调用浏览器打印面板并提示用户选择「另存为 PDF」。
 */
export async function exportMistakePdf(
  options: ExportMistakePdfOptions,
): Promise<ExportMistakePdfResult> {
  const safeTitle = options.title.trim() || t('print.defaultDocTitle');

  if (isNativeIOSPlatform()) {
    const res = await withNativeIosPdfLayout(
      {
        title: safeTitle,
        paperSize: options.paperSize,
        onBeforeCapture: options.onBeforeCapture,
        measureContentHeightMm: options.measureContentHeightMm,
        expectedQuestionCount: options.expectedQuestionCount,
      },
      (payload) => NativeIOSKit.exportPdf(payload),
    );
    return {
      mode: 'native',
      fileName: res.fileName,
      pageCount: res.pageCount,
      message: t('print.adapter.iosExported', {
        pages: res.pageCount,
        fileName: res.fileName,
      }),
    };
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
    setNativePdfExportSuppressed(true);

    try {
      await nextAnimationFrame();
      await nextAnimationFrame();

      options.onBeforeCapture?.();
      await nextAnimationFrame();

      assertRenderedPrintQuestionCount(options.expectedQuestionCount);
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
      setNativePdfExportSuppressed(false);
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
      assertRenderedPrintQuestionCount(options.expectedQuestionCount);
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
    expectedQuestionCount: options.expectedQuestionCount,
  });
  return {
    mode: 'web_fallback',
    message: t('print.adapter.webSavePdfHint'),
  };
}
