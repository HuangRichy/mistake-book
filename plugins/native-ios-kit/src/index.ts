import { Capacitor, WebPlugin, registerPlugin } from '@capacitor/core';
import type {
  ExportPdfOptions,
  ExportPdfResult,
  NativeIOSKitPlugin,
  PresentAlertOptions,
  PresentAlertResult,
  SetActiveTabOptions,
  SetGlassStyleOptions,
  SetTopBarOptions,
  ShowFloatingActionBarOptions,
  ShowTabBarOptions,
  SystemGlassPreferences,
} from './definitions';

export * from './definitions';

class NativeIOSKitWeb extends WebPlugin implements NativeIOSKitPlugin {
  async showTabBar(_options: ShowTabBarOptions): Promise<void> {
    // Web / 非 iOS 平台安全静默降级，由前端 HTML 胶囊栏接管导航
  }

  async hideTabBar(): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async setActiveTab(_options: SetActiveTabOptions): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async setGlassStyle(_options: SetGlassStyleOptions): Promise<void> {
    // Web / 非 iOS 平台由 CSS data-glass-style 接管
  }

  async getSystemGlassPreferences(): Promise<SystemGlassPreferences> {
    const hasMatchMedia =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function';
    return {
      reduceTransparency: hasMatchMedia
        ? window.matchMedia('(prefers-reduced-transparency: reduce)').matches
        : false,
      increaseContrast: hasMatchMedia
        ? window.matchMedia('(prefers-contrast: more)').matches
        : false,
    };
  }

  async exportPdf(_options: ExportPdfOptions): Promise<ExportPdfResult> {
    throw this.unavailable('原生矢量 PDF 导出仅在 iOS App 内可用');
  }

  async setTopBar(_options: SetTopBarOptions): Promise<void> {
    // Web / Android 平台静默降级，由页面内 HTML 顶栏接管
  }

  async hideTopBar(): Promise<void> {
    // Web / Android 平台静默降级
  }

  async showFloatingActionBar(_options: ShowFloatingActionBarOptions): Promise<void> {
    // Web / Android 平台静默降级，由前端 HTML 悬浮条接管展示
  }

  async hideFloatingActionBar(): Promise<void> {
    // Web / Android 平台静默降级
  }

  async presentAlert(_options: PresentAlertOptions): Promise<PresentAlertResult> {
    return { actionId: null };
  }

  async presentActionSheet(_options: PresentAlertOptions): Promise<PresentAlertResult> {
    return { actionId: null };
  }
}

export const NativeIOSKit = registerPlugin<NativeIOSKitPlugin>('NativeIOSKit', {
  web: () => new NativeIOSKitWeb(),
});

export function isNativeIOSPlatform(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
  } catch {
    return false;
  }
}
