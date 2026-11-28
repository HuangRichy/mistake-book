import { Capacitor, WebPlugin, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export type NativePdfPaperSize = 'a4' | 'b5' | 'thermal80' | 'thermal58';
export type NativeGlassStyle = 'clear' | 'regular';

export interface SystemGlassPreferences {
  reduceTransparency: boolean;
  increaseContrast: boolean;
}

interface ShowTabBarOptions {
  activeIndex: number;
  glassStyle?: NativeGlassStyle;
}

interface SetActiveTabOptions {
  index: number;
}

interface SetGlassStyleOptions {
  style: NativeGlassStyle;
}

interface TabSelectedEvent {
  index: number;
}

interface ExportPdfOptions {
  filename: string;
  paperSize: NativePdfPaperSize;
  contentHeightMm?: number;
}

interface ExportPdfResult {
  fileName: string;
  pageCount: number;
  sizeBytes: number;
}

export interface ShowFloatingActionBarOptions {
  title: string;
  subtitle?: string;
  buttonTitle: string;
  disabled?: boolean;
  loading?: boolean;
}

export interface NativeIOSKitPlugin {
  showTabBar(options: ShowTabBarOptions): Promise<void>;
  hideTabBar(): Promise<void>;
  setActiveTab(options: SetActiveTabOptions): Promise<void>;
  setGlassStyle(options: SetGlassStyleOptions): Promise<void>;
  getSystemGlassPreferences(): Promise<SystemGlassPreferences>;
  exportPdf(options: ExportPdfOptions): Promise<ExportPdfResult>;
  showFloatingActionBar(options: ShowFloatingActionBarOptions): Promise<void>;
  hideFloatingActionBar(): Promise<void>;
  addListener(
    eventName: 'tabSelected',
    listenerFunc: (event: TabSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'systemGlassPreferencesChanged',
    listenerFunc: (event: SystemGlassPreferences) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarPressed',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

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

  async showFloatingActionBar(_options: ShowFloatingActionBarOptions): Promise<void> {
    // Web / Android 平台静默降级，由前端 CaptureSaveBar 接管展示
  }

  async hideFloatingActionBar(): Promise<void> {
    // Web / Android 平台静默降级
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
