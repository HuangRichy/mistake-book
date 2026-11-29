import type { PluginListenerHandle } from '@capacitor/core';

export type NativePdfPaperSize = 'a4' | 'b5' | 'thermal80' | 'thermal58';
export type NativeGlassStyle = 'clear' | 'regular';
export type NativeBarItemRole = 'default' | 'primary' | 'destructive';
export type NativeFloatingActionBarMode = 'save' | 'actions';
export type NativeAlertActionStyle = 'default' | 'cancel' | 'destructive';

export interface SystemGlassPreferences {
  reduceTransparency: boolean;
  increaseContrast: boolean;
}

export interface ShowTabBarOptions {
  activeIndex: number;
  glassStyle?: NativeGlassStyle;
}

export interface SetActiveTabOptions {
  index: number;
}

export interface SetGlassStyleOptions {
  style: NativeGlassStyle;
}

export interface TabSelectedEvent {
  index: number;
}

export interface ExportPdfOptions {
  filename: string;
  paperSize: NativePdfPaperSize;
  contentHeightMm?: number;
}

export interface ExportPdfResult {
  fileName: string;
  pageCount: number;
  sizeBytes: number;
}

export interface NativeTopBarMenuOption {
  id: string;
  title: string;
  icon?: string;
  checked?: boolean;
  destructive?: boolean;
  dividerBefore?: boolean;
}

export interface NativeTopBarItem {
  id: string;
  title?: string;
  icon?: string;
  role?: NativeBarItemRole;
  disabled?: boolean;
  loading?: boolean;
  menu?: NativeTopBarMenuOption[];
}

export interface SetTopBarOptions {
  leftItems?: NativeTopBarItem[];
  centerTitle?: string;
  centerBadge?: string;
  rightItems?: NativeTopBarItem[];
}

export interface TopBarItemPressedEvent {
  itemId: string;
}

export interface TopBarMenuSelectedEvent {
  itemId: string;
  optionId: string;
}

export interface NativeFloatingBarAction {
  id: string;
  title: string;
  icon?: string;
  role?: NativeBarItemRole;
  disabled?: boolean;
  loading?: boolean;
}

export interface ShowFloatingActionBarOptions {
  mode?: NativeFloatingActionBarMode;
  title: string;
  subtitle?: string;
  subtitleMenu?: NativeTopBarMenuOption[];
  buttonTitle?: string;
  disabled?: boolean;
  loading?: boolean;
  actions?: NativeFloatingBarAction[];
}

export interface FloatingActionBarActionPressedEvent {
  actionId: string;
}

export interface FloatingActionBarMenuSelectedEvent {
  optionId: string;
}

export interface NativeAlertAction {
  id: string;
  title: string;
  style?: NativeAlertActionStyle;
}

export interface PresentAlertOptions {
  title: string;
  message?: string;
  actions: NativeAlertAction[];
}

export interface PresentAlertResult {
  actionId: string | null;
}

export interface NativeIOSKitPlugin {
  showTabBar(options: ShowTabBarOptions): Promise<void>;
  hideTabBar(): Promise<void>;
  setActiveTab(options: SetActiveTabOptions): Promise<void>;
  setGlassStyle(options: SetGlassStyleOptions): Promise<void>;
  getSystemGlassPreferences(): Promise<SystemGlassPreferences>;
  exportPdf(options: ExportPdfOptions): Promise<ExportPdfResult>;
  setTopBar(options: SetTopBarOptions): Promise<void>;
  hideTopBar(): Promise<void>;
  showFloatingActionBar(options: ShowFloatingActionBarOptions): Promise<void>;
  hideFloatingActionBar(): Promise<void>;
  presentAlert(options: PresentAlertOptions): Promise<PresentAlertResult>;
  presentActionSheet(options: PresentAlertOptions): Promise<PresentAlertResult>;
  addListener(
    eventName: 'tabSelected',
    listenerFunc: (event: TabSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'systemGlassPreferencesChanged',
    listenerFunc: (event: SystemGlassPreferences) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'topBarItemPressed',
    listenerFunc: (event: TopBarItemPressedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'topBarMenuSelected',
    listenerFunc: (event: TopBarMenuSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarPressed',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarActionPressed',
    listenerFunc: (event: FloatingActionBarActionPressedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarMenuSelected',
    listenerFunc: (event: FloatingActionBarMenuSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}
