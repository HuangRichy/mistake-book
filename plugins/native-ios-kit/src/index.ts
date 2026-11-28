import { Capacitor, WebPlugin, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export type NativePdfPaperSize = 'a4' | 'b5' | 'thermal80' | 'thermal58';

interface ShowTabBarOptions {
  activeIndex: number;
}

interface SetActiveTabOptions {
  index: number;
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

export interface NativeIOSKitPlugin {
  showTabBar(options: ShowTabBarOptions): Promise<void>;
  hideTabBar(): Promise<void>;
  setActiveTab(options: SetActiveTabOptions): Promise<void>;
  exportPdf(options: ExportPdfOptions): Promise<ExportPdfResult>;
  addListener(
    eventName: 'tabSelected',
    listenerFunc: (event: TabSelectedEvent) => void,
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

  async exportPdf(_options: ExportPdfOptions): Promise<ExportPdfResult> {
    throw this.unavailable('原生矢量 PDF 导出仅在 iOS App 内可用');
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
