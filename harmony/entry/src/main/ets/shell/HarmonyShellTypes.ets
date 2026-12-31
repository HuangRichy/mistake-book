/**
 * HarmonyOS NEXT 原生导航壳与系统能力严格类型定义（严格遵循 ArkTS 静态类型规范）
 */

export type HarmonyBarItemRole = 'default' | 'primary' | 'destructive';
export type HarmonyActionBarMode = 'save' | 'actions';
export type HarmonyAlertActionStyle = 'default' | 'cancel' | 'destructive';
export type HarmonyWidthBreakpoint = 'xs' | 'sm' | 'md' | 'lg';

export interface HarmonyTopBarMenuOption {
  id: string;
  title: string;
  icon?: string;
  checked?: boolean;
  destructive?: boolean;
  dividerBefore?: boolean;
}

export interface HarmonyTopBarItem {
  id: string;
  title?: string;
  icon?: string;
  role?: HarmonyBarItemRole;
  disabled?: boolean;
  loading?: boolean;
  menu?: HarmonyTopBarMenuOption[];
}

export interface HarmonySetTopBarPayload {
  leftItems?: HarmonyTopBarItem[];
  centerTitle?: string;
  centerBadge?: string;
  rightItems?: HarmonyTopBarItem[];
  tabIndex?: number;
  animated?: boolean;
  cacheOnly?: boolean;
}

export interface HarmonyHideTopBarPayload {
  clearTabIndex?: number;
  animated?: boolean;
  force?: boolean;
}

export interface HarmonyFloatingBarAction {
  id: string;
  title: string;
  icon?: string;
  role?: HarmonyBarItemRole;
  disabled?: boolean;
  loading?: boolean;
}

export interface HarmonyActionBarPayload {
  visible: boolean;
  mode?: HarmonyActionBarMode;
  title?: string;
  subtitle?: string;
  subtitleMenu?: HarmonyTopBarMenuOption[];
  buttonTitle?: string;
  disabled?: boolean;
  loading?: boolean;
  actions?: HarmonyFloatingBarAction[];
}

export interface HarmonyAlertAction {
  id: string;
  title: string;
  style?: HarmonyAlertActionStyle;
}

export interface HarmonyPresentAlertPayload {
  title: string;
  message?: string;
  actions: HarmonyAlertAction[];
}

export interface HarmonyAlertResult {
  ok: boolean;
  actionId: string | null;
  error?: string;
}

export interface HarmonyToastPayload {
  message: string;
  duration?: number;
}

export interface HarmonyNotificationPayload {
  title: string;
  text: string;
  id?: number;
  onlyWhenBackground?: boolean;
}

export interface HarmonyNotificationResult {
  ok: boolean;
  delivered: boolean;
  reason?: string;
  error?: string;
}

export interface HarmonyLocaleConfigPayload {
  locale: string;
  tabTitles?: string[];
  defaultAlertOkTitle?: string;
  defaultSaveButtonTitle?: string;
  tabTopBarCaches?: Record<string, HarmonySetTopBarPayload | null>;
}

export interface HarmonyWindowMetrics {
  widthVp: number;
  heightVp: number;
  breakpoint: HarmonyWidthBreakpoint;
  isWide: boolean;
}

export interface HarmonyShellHost {
  onSetTopBar(payload: HarmonySetTopBarPayload): void;
  onHideTopBar(payload: HarmonyHideTopBarPayload): void;
  onSetActiveTab(index: number): void;
  onSetTabBarVisible(visible: boolean): void;
  onSetActionBar(payload: HarmonyActionBarPayload): void;
  onLocaleConfigChanged(payload: HarmonyLocaleConfigPayload): void;
  onThemeDarkChanged(isDark: boolean): void;
}

export const PICKED_PHOTOS_SUBDIR = 'picked-photos';
export const SHARED_INCOMING_SUBDIR = 'shared-incoming';
export const VIRTUAL_CACHE_PREFIX = '/__hm_cache__/';
export const APP_STORAGE_FOLD_CREASE_JSON = 'foldCreaseInfoJson';
export const APP_STORAGE_PENDING_SHARED_JSON = 'pendingSharedImagesJson';
export const APP_STORAGE_PENDING_SHARED_SEQ = 'pendingSharedImagesSeq';

export interface HarmonySecretResponse {
  supported: boolean;
  ok: boolean;
  value?: string;
  found?: boolean;
  errorCode?: number;
  error?: string;
}

export interface HarmonyPickPhotosRequest {
  multiple?: boolean;
  maxCount?: number;
}

export interface HarmonyPickedPhotoItem {
  filePath: string;
  mimeType: string;
  fileName: string;
}

export interface HarmonyPickPhotosResponse {
  cancelled: boolean;
  images: HarmonyPickedPhotoItem[];
  supported?: boolean;
  error?: string;
}

export interface HarmonyOcrRequest {
  dataUrl?: string;
  base64?: string;
  filePath?: string;
  maxLongEdge?: number;
}

export interface HarmonyOcrToken {
  text: string;
  bbox: number[];
}

export interface HarmonyOcrLine {
  text: string;
  bbox: number[];
  confidence?: number;
  tokens?: HarmonyOcrToken[];
}

export interface HarmonyOcrResponse {
  supported: boolean;
  engine: 'harmony-corevision' | 'none';
  elapsedMs: number;
  lines: HarmonyOcrLine[];
  error?: string;
}

export interface HarmonyFoldCreaseRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HarmonyFoldCreaseInfo {
  isFoldable: boolean;
  foldStatus: string;
  displayId: number;
  creaseRects: HarmonyFoldCreaseRect[];
  foldCreaseRect: HarmonyFoldCreaseRect | null;
}

export interface HarmonySharedImageItem {
  filePath: string;
  mimeType: string;
  fileName: string;
  receivedAt: number;
}

export interface HarmonyPendingSharedResponse {
  ok: boolean;
  images: HarmonySharedImageItem[];
}

export interface HarmonyBackgroundTaskResponse {
  supported: boolean;
  ok: boolean;
  requestId?: number;
  actualDelayTime?: number;
  cancelled?: boolean;
  error?: string;
}

export interface HarmonyProgressNotificationPayload {
  title: string;
  text: string;
  progress: number;
  maxProgress?: number;
  id?: number;
  isCompleted?: boolean;
}

export function createEmptyFoldCreaseInfo(): HarmonyFoldCreaseInfo {
  const empty: HarmonyFoldCreaseInfo = {
    isFoldable: false,
    foldStatus: 'unknown',
    displayId: 0,
    creaseRects: [],
    foldCreaseRect: null,
  };
  return empty;
}

export function resolveWidthBreakpoint(widthVp: number): HarmonyWidthBreakpoint {
  if (widthVp < 320) {
    return 'xs';
  }
  if (widthVp < 600) {
    return 'sm';
  }
  if (widthVp < 840) {
    return 'md';
  }
  return 'lg';
}

export function isTopBarPayloadEmpty(payload: HarmonySetTopBarPayload | null): boolean {
  if (!payload) {
    return true;
  }
  const hasLeft = payload.leftItems !== undefined && payload.leftItems.length > 0;
  const hasRight = payload.rightItems !== undefined && payload.rightItems.length > 0;
  const hasTitle =
    payload.centerTitle !== undefined && payload.centerTitle.trim().length > 0;
  return !hasLeft && !hasRight && !hasTitle;
}

export function getDefaultTabTitles(locale: string): string[] {
  const normalized = (locale ?? 'zh-CN').trim().toLowerCase();
  if (normalized.startsWith('en')) {
    return ['Capture', 'Library', 'Settings'];
  }
  if (normalized === 'zh-hk' || normalized === 'zh-tw') {
    return ['拍題', '錯題本', '設定'];
  }
  return ['拍题', '错题本', '设置'];
}

export function resolveHarmonyIconResource(iconName?: string): Resource | null {
  switch (iconName ?? '') {
    case 'chevron.left':
      return $r('app.media.ic_hm_back');
    case 'folder':
      return $r('app.media.ic_hm_folder');
    case 'printer':
      return $r('app.media.ic_hm_printer');
    case 'slider.horizontal.3':
      return $r('app.media.ic_hm_sliders');
    case 'trash':
      return $r('app.media.ic_hm_trash');
    case 'camera':
      return $r('app.media.ic_hm_camera');
    case 'photo.badge.plus':
      return $r('app.media.ic_hm_photo_plus');
    case 'arrow.clockwise':
      return $r('app.media.ic_hm_refresh');
    case 'arrow.counterclockwise':
      return $r('app.media.ic_hm_undo');
    case 'square.and.arrow.up':
      return $r('app.media.ic_hm_share');
    default:
      return null;
  }
}

export function groupMenuOptions(
  options: HarmonyTopBarMenuOption[],
): HarmonyTopBarMenuOption[][] {
  const groups: HarmonyTopBarMenuOption[][] = [];
  let current: HarmonyTopBarMenuOption[] = [];
  for (const opt of options) {
    if (opt.dividerBefore === true && current.length > 0) {
      groups.push(current);
      current = [];
    }
    current.push(opt);
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}
