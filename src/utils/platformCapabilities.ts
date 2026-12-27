import { useMemo } from 'react';
import { isNativeHarmonyPlatform } from './harmonyBridge';
import { isNativeIOSPlatform } from './nativeIOSKit';
import { detectNativePlatform, type DesignPlatform } from './platform';

export type NativeOcrDisplayMode = 'apple-vision' | 'local-offline' | 'none';

export interface PlatformCapabilities {
  /** 真实的原生宿主运行平台（不受 ?platform= 调试覆写影响） */
  platform: DesignPlatform;
  /** iOS 原生端或 Apple 浏览器 UA（用于区分 Apple Pencil 与通用「手写笔」文案） */
  isApplePlatform: boolean;
  /** 仅 iOS 原生端支持端内自签名续期与更新 */
  supportsIosSelfSigning: boolean;
  /** 仅 iOS（Apple Vision）与 Android（离线 ML Kit）支持原生高分 OCR 坐标骨架 */
  supportsNativeOcr: boolean;
  /** OCR 引擎展示模式：避免非 iOS/Android 或 Web 暴露无意义的引擎名称 */
  nativeOcrDisplayMode: NativeOcrDisplayMode;
  /** 仅 iOS 原生端支持灵动岛 / 锁屏实时活动（ActivityKit） */
  supportsLiveActivity: boolean;
  /** 原生 PDF 导出能力（iOS / Android / HarmonyOS） */
  supportsNativePdfExport: boolean;
  /** 浏览器是否支持 Web Share File API（运行时能力检测） */
  supportsWebFileShare: boolean;
}

const APPLE_UA_REGEX = /iPhone|iPad|iPod|Macintosh/i;

function isAppleBrowserUserAgent(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return APPLE_UA_REGEX.test(ua);
}

function detectSupportsWebFileShare(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  );
}

/**
 * 统一解析当前运行环境的真实平台能力矩阵，用于替代散落的平台硬编码判断。
 */
export function getPlatformCapabilities(): PlatformCapabilities {
  const nativePlatform = detectNativePlatform();
  const isIOS = isNativeIOSPlatform();
  const isHarmony = !isIOS && isNativeHarmonyPlatform();
  const isAndroid = !isIOS && !isHarmony && nativePlatform === 'android';

  const platform: DesignPlatform = isIOS
    ? 'ios'
    : isHarmony
      ? 'harmony'
      : isAndroid
        ? 'android'
        : 'web';

  const isApplePlatform = isIOS || (platform === 'web' && isAppleBrowserUserAgent());
  const supportsNativeOcr = isIOS || isAndroid || isHarmony;
  const nativeOcrDisplayMode: NativeOcrDisplayMode = isIOS
    ? 'apple-vision'
    : isAndroid || isHarmony
      ? 'local-offline'
      : 'none';

  return {
    platform,
    isApplePlatform,
    supportsIosSelfSigning: isIOS,
    supportsNativeOcr,
    nativeOcrDisplayMode,
    supportsLiveActivity: isIOS,
    supportsNativePdfExport: isIOS || isAndroid || isHarmony,
    supportsWebFileShare: detectSupportsWebFileShare(),
  };
}

/**
 * React hook 封装：在组件生命周期内稳定读取真实平台能力。
 */
export function usePlatformCapabilities(): PlatformCapabilities {
  return useMemo(() => getPlatformCapabilities(), []);
}
