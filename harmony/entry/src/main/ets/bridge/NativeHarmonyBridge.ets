import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { promptAction, window } from '@kit.ArkUI';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { vibrator } from '@kit.SensorServiceKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import {
  HarmonyActionBarPayload,
  HarmonyAlertAction,
  HarmonyAlertResult,
  HarmonyHideTopBarPayload,
  HarmonyLocaleConfigPayload,
  HarmonyNotificationPayload,
  HarmonyNotificationResult,
  HarmonyPresentAlertPayload,
  HarmonySetTopBarPayload,
  HarmonyShellHost,
  HarmonyToastPayload,
} from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'NativeHarmonyBridge';
const MAX_HTTP_RESPONSE_BYTES = 20 * 1024 * 1024;
const DEFAULT_CAPTURE_NOTIFICATION_ID = 20260330;

export const PENDING_SYSTEM_BAR_DARK_KEY = 'pendingSystemBarDark';

interface ExportPdfRequest {
  filename?: string;
  paperSize?: string;
  contentHeightMm?: number;
}

interface ExportPdfResponse {
  ok: boolean;
  fileName?: string;
  filePath?: string;
  error?: string;
}

interface GenericBridgeResponse {
  ok: boolean;
  fileName?: string;
  deletedCount?: number;
  granted?: boolean;
  error?: string;
}

interface NativeHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64Body?: boolean;
  responseType?: 'text' | 'blob';
  connectTimeout?: number;
  readTimeout?: number;
}

interface NativeHttpResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  data: string;
  isBase64: boolean;
  error?: string;
}

interface PlatformInfoPayload {
  platform: string;
  apiVersion: number;
  osFullName: string;
  nativeShell: boolean;
}

interface PaperDimensionInches {
  width: number;
  height: number;
}

interface ParsedHttpUrl {
  scheme: 'http' | 'https';
  host: string;
}

export function applySystemBarStyle(win: window.Window, isDark: boolean): void {
  const contentColor = isDark ? '#FFFFFF' : '#182431';
  const barProps: window.SystemBarProperties = {
    statusBarColor: '#00000000',
    navigationBarColor: '#00000000',
    statusBarContentColor: contentColor,
    navigationBarContentColor: contentColor,
  };
  win.setWindowSystemBarProperties(barProps).catch((err: BusinessError) => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
  });
}

/**
 * 将错题本纸张规格（a4 / b5 / thermal80 / thermal58）换算为 ArkWeb createPdf 所需的英寸尺寸
 */
function resolvePaperInches(paperSize?: string, contentHeightMm?: number): PaperDimensionInches {
  const mmToIn = (mm: number): number => Number((mm / 25.4).toFixed(3));
  switch ((paperSize ?? 'a4').toLowerCase()) {
    case 'a5':
      return { width: mmToIn(148), height: mmToIn(210) };
    case 'b5':
      return { width: mmToIn(176), height: mmToIn(250) };
    case 'thermal80':
    case 'thermal_80mm':
    case '80mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? Math.min(2000, contentHeightMm + 2) : 240;
      return { width: mmToIn(80), height: mmToIn(hMm) };
    }
    case 'thermal58':
    case 'thermal_58mm':
    case '58mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? Math.min(2000, contentHeightMm + 2) : 240;
      return { width: mmToIn(58), height: mmToIn(hMm) };
    }
    case 'a4':
    default:
      return { width: mmToIn(210), height: mmToIn(297) };
  }
}

function sanitizeFileName(rawName: string, fallback: string): string {
  const cleaned = rawName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

export function sliceUint8ArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function resolveHttpMethod(rawMethod?: string): http.RequestMethod {
  const upper = (rawMethod ?? 'GET').trim().toUpperCase();
  switch (upper) {
    case 'GET':
      return http.RequestMethod.GET;
    case 'HEAD':
      return http.RequestMethod.HEAD;
    case 'POST':
      return http.RequestMethod.POST;
    case 'PUT':
      return http.RequestMethod.PUT;
    case 'DELETE':
      return http.RequestMethod.DELETE;
    case 'OPTIONS':
      return http.RequestMethod.OPTIONS;
    case 'PROPFIND':
    case 'MKCOL':
      // API 23+ 支持 WebDAV 扩展方法；低版本抛错由前端安全降级处理
      return upper as http.RequestMethod;
    default:
      throw new Error(`不允许的 HTTP 请求方法：${upper}`);
  }
}

const MAX_TOP_BAR_ITEMS = 6;
const MAX_MENU_OPTIONS = 24;
const MAX_ALERT_ACTIONS = 6;
const MAX_ACTION_BAR_ACTIONS = 6;
const MAX_TITLE_LEN = 200;
const MAX_MESSAGE_LEN = 2000;

function parseJsonObject<T>(raw: string): T | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed: Object | null = JSON.parse(raw) as Object | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as T;
  } catch (_e) {
    return null;
  }
}

function clampText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampTimeout(raw: number | undefined, fallback: number, minMs: number, maxMs: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  const v = Math.floor(raw);
  if (v < minMs) {
    return minMs;
  }
  if (v > maxMs) {
    return maxMs;
  }
  return v;
}

function isSuspiciousNumericHost(host: string): boolean {
  // 拦截纯十进制整数主机（如 2130706433）、十六进制 IP（0x7f000001 / 0x7f.0.0.1）与八进制/省略段 IPv4（0177.0.0.1 / 127.1）
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4) {
    let allNumericLike = true;
    let hasOctalOrHex = false;
    for (const part of parts) {
      if (/^0x[0-9a-f]+$/i.test(part)) {
        hasOctalOrHex = true;
      } else if (/^0\d+$/.test(part)) {
        hasOctalOrHex = true;
      } else if (!/^\d+$/.test(part)) {
        allNumericLike = false;
        break;
      }
    }
    if (allNumericLike && (hasOctalOrHex || parts.length < 4)) {
      return true;
    }
  }
  return false;
}

function isBlockedIpv6Host(host: string): boolean {
  if (
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host.startsWith('fe80:') ||
    /^fe[89ab][0-9a-f]:/.test(host)
  ) {
    return true;
  }
  // 拦截 IPv4-mapped IPv6（点分十进制与十六进制映射形式，如 ::ffff:127.0.0.1 / ::ffff:7f00:1 / ::ffff:a9fe:a9fe / ::ffff:0:0）
  const mappedIdx = host.indexOf(':ffff:');
  if (mappedIdx >= 0) {
    const tail = host.slice(mappedIdx + ':ffff:'.length);
    if (
      tail === '0.0.0.0' ||
      tail.startsWith('0.') ||
      tail.startsWith('127.') ||
      tail.startsWith('169.254.') ||
      /^0{1,4}:0{1,4}$/.test(tail) ||
      /^0{0,2}[0-9a-f]{1,2}:[0-9a-f]{1,4}$/.test(tail) && tail.startsWith('0') ||
      /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(tail) ||
      /^a9fe:[0-9a-f]{1,4}$/.test(tail)
    ) {
      return true;
    }
  }
  return false;
}

function parseAndValidateHttpUrl(rawUrl: string): ParsedHttpUrl {
  const trimmed = (rawUrl ?? '').trim();
  const match = /^(https?):\/\/([^/?#]+)/i.exec(trimmed);
  if (!match) {
    throw new Error('仅允许 http:// 或 https:// 协议的请求地址');
  }
  const scheme = match[1].toLowerCase() as 'http' | 'https';
  const authority = match[2];
  const atIdx = authority.lastIndexOf('@');
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  let host = '';
  if (hostPort.startsWith('[')) {
    const endBracket = hostPort.indexOf(']');
    if (endBracket < 0) {
      throw new Error('无效的 IPv6 主机地址');
    }
    host = hostPort.slice(1, endBracket).toLowerCase();
  } else {
    const colonIdx = hostPort.indexOf(':');
    host = (colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort).toLowerCase();
  }
  if (!host) {
    throw new Error('请求地址缺少有效主机名');
  }

  // 禁止回环地址、0.0.0.0/8、非标准进制 IPv4 绕过与链路本地 / 云元数据地址
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host.startsWith('0.') ||
    host.startsWith('127.') ||
    host.startsWith('169.254.') ||
    isSuspiciousNumericHost(host) ||
    isBlockedIpv6Host(host)
  ) {
    throw new Error('已拦截访问本机回环或链路本地地址的请求');
  }

  return { scheme, host };
}

function isRfc1918OrPrivateHost(host: string): boolean {
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host)) {
    return true;
  }
  return false;
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      return true;
    }
  }
  return false;
}

type PromptActionButtonTuple = [
  promptAction.Button,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
  promptAction.Button?,
];

function buildPromptButtonsTuple(list: promptAction.Button[]): PromptActionButtonTuple {
  const capped = list.slice(0, 6);
  if (capped.length === 1) {
    return [capped[0]];
  }
  if (capped.length === 2) {
    return [capped[0], capped[1]];
  }
  if (capped.length === 3) {
    return [capped[0], capped[1], capped[2]];
  }
  if (capped.length === 4) {
    return [capped[0], capped[1], capped[2], capped[3]];
  }
  if (capped.length === 5) {
    return [capped[0], capped[1], capped[2], capped[3], capped[4]];
  }
  return [capped[0], capped[1], capped[2], capped[3], capped[4], capped[5]];
}

export class NativeHarmonyBridge {
  private readonly controller: webview.WebviewController;
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private currentLocale: string = 'zh-CN';
  private defaultAlertOkTitle: string = '确定';
  private isDarkTheme: boolean = false;
  private hasExplicitTheme: boolean = false;
  private shellHost: HarmonyShellHost | null = null;
  private notificationPermissionPrompted: boolean = false;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  setShellHost(host: HarmonyShellHost | null): void {
    this.shellHost = host;
  }

  private getContext(): common.UIAbilityContext | null {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    return ctx ?? null;
  }

  private getMainWindow(): window.Window | null {
    const win = AppStorage.get<window.Window>('mainWindow');
    return win ?? null;
  }

  private isDarkActive(): boolean {
    if (this.hasExplicitTheme) {
      return this.isDarkTheme;
    }
    return AppStorage.get<boolean>('isSystemDark') ?? false;
  }

  emitWebEvent(eventName: string, payloadJson: string): void {
    const safeName = JSON.stringify(eventName);
    const safePayloadArg = JSON.stringify(payloadJson);
    const script =
      `(function(){if(typeof window.__MISTAKE_BOOK_HARMONY_EVENT__==='function'){` +
      `try{window.__MISTAKE_BOOK_HARMONY_EVENT__(${safeName},JSON.parse(${safePayloadArg}));}catch(_e){}}})();`;
    this.controller.runJavaScript(script).catch((_e: BusinessError) => undefined);
  }

  getPlatformInfo(): string {
    const payload: PlatformInfoPayload = {
      platform: 'harmonyos',
      apiVersion: deviceInfo.sdkApiVersion,
      osFullName: deviceInfo.osFullName,
      nativeShell: true,
    };
    return JSON.stringify(payload);
  }

  setLocale(locale: string): void {
    const trimmed = clampText(locale, 32);
    if (trimmed.length > 0) {
      this.currentLocale = trimmed;
      const cfg: HarmonyLocaleConfigPayload = {
        locale: trimmed,
      };
      this.shellHost?.onLocaleConfigChanged(cfg);
    }
  }

  setLocaleConfig(configJson: string): void {
    const parsed = parseJsonObject<HarmonyLocaleConfigPayload>(configJson);
    if (parsed === null) {
      return;
    }
    const loc = clampText(parsed.locale, 32);
    if (loc.length > 0) {
      this.currentLocale = loc;
    }
    const okTitle = clampText(parsed.defaultAlertOkTitle, 40);
    if (okTitle.length > 0) {
      this.defaultAlertOkTitle = okTitle;
    }
    this.shellHost?.onLocaleConfigChanged(parsed);
  }

  // ==================== 原生导航壳（顶栏 / 底栏 / 悬浮操作栏） ====================

  setTopBar(optionsJson: string): void {
    const payload = parseJsonObject<HarmonySetTopBarPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    if (Array.isArray(payload.leftItems)) {
      payload.leftItems = payload.leftItems.slice(0, MAX_TOP_BAR_ITEMS);
      for (const item of payload.leftItems) {
        if (item.title !== undefined) {
          item.title = clampText(item.title, MAX_TITLE_LEN);
        }
        if (Array.isArray(item.menu)) {
          item.menu = item.menu.slice(0, MAX_MENU_OPTIONS);
        }
      }
    }
    if (Array.isArray(payload.rightItems)) {
      payload.rightItems = payload.rightItems.slice(0, MAX_TOP_BAR_ITEMS);
      for (const item of payload.rightItems) {
        if (item.title !== undefined) {
          item.title = clampText(item.title, MAX_TITLE_LEN);
        }
        if (Array.isArray(item.menu)) {
          item.menu = item.menu.slice(0, MAX_MENU_OPTIONS);
        }
      }
    }
    if (payload.centerTitle !== undefined) {
      payload.centerTitle = clampText(payload.centerTitle, MAX_TITLE_LEN);
    }
    if (payload.centerBadge !== undefined) {
      payload.centerBadge = clampText(payload.centerBadge, 64);
    }
    this.shellHost?.onSetTopBar(payload);
  }

  hideTopBar(optionsJson: string): void {
    const parsed = parseJsonObject<HarmonyHideTopBarPayload>(optionsJson);
    const payload: HarmonyHideTopBarPayload = parsed ?? {};
    this.shellHost?.onHideTopBar(payload);
  }

  setActiveTab(index: number): void {
    if (!Number.isFinite(index)) {
      return;
    }
    const clamped = Math.max(0, Math.min(2, Math.floor(index)));
    this.shellHost?.onSetActiveTab(clamped);
  }

  setTabBarVisible(visible: boolean): void {
    this.shellHost?.onSetTabBarVisible(Boolean(visible));
  }

  setActionBar(optionsJson: string): void {
    const payload = parseJsonObject<HarmonyActionBarPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    if (payload.title !== undefined) {
      payload.title = clampText(payload.title, MAX_TITLE_LEN);
    }
    if (payload.subtitle !== undefined) {
      payload.subtitle = clampText(payload.subtitle, MAX_TITLE_LEN);
    }
    if (payload.buttonTitle !== undefined) {
      payload.buttonTitle = clampText(payload.buttonTitle, 80);
    }
    if (Array.isArray(payload.actions)) {
      payload.actions = payload.actions.slice(0, MAX_ACTION_BAR_ACTIONS);
    }
    if (Array.isArray(payload.subtitleMenu)) {
      payload.subtitleMenu = payload.subtitleMenu.slice(0, MAX_MENU_OPTIONS);
    }
    this.shellHost?.onSetActionBar(payload);
  }

  // ==================== 原生弹窗 / 操作菜单 / Toast ====================

  showToast(optionsJson: string): void {
    const payload = parseJsonObject<HarmonyToastPayload>(optionsJson);
    if (payload === null) {
      return;
    }
    const msg = clampText(payload.message, MAX_MESSAGE_LEN);
    if (!msg) {
      return;
    }
    const win = this.getMainWindow();
    if (!win) {
      return;
    }
    try {
      const uiContext = win.getUIContext();
      const durationMs = clampTimeout(payload.duration, 2000, 1000, 10000);
      const toastOptions: promptAction.ShowToastOptions = {
        message: msg,
        duration: durationMs,
      };
      uiContext.getPromptAction().showToast(toastOptions);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'showToast failed: %{public}s', e.message ?? String(err));
    }
  }

  private resolveActionColor(style?: string): string {
    const dark = this.isDarkActive();
    if (style === 'destructive') {
      return dark ? '#FF664C' : '#E84026';
    }
    if (style === 'cancel') {
      return dark ? '#A1A6AE' : '#666E78';
    }
    return dark ? '#5291FF' : '#0A59F7';
  }

  async presentAlert(optionsJson: string): Promise<string> {
    const payload = parseJsonObject<HarmonyPresentAlertPayload>(optionsJson);
    if (payload === null) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'Invalid alert JSON' };
      return JSON.stringify(fail);
    }

    const win = this.getMainWindow();
    if (!win) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'MainWindow unavailable' };
      return JSON.stringify(fail);
    }

    const rawActions: HarmonyAlertAction[] =
      Array.isArray(payload.actions) && payload.actions.length > 0
        ? payload.actions.slice(0, MAX_ALERT_ACTIONS)
        : [{ id: 'ok', title: this.defaultAlertOkTitle, style: 'default' }];

    // HarmonyOS showDialog 最佳展示为 1–3 个按钮；超过 3 项自动转交 ActionMenu 防止截断
    if (rawActions.length > 3) {
      return this.presentActionSheet(optionsJson);
    }

    const actions: HarmonyAlertAction[] = rawActions;
    const buttons: promptAction.Button[] = [];
    for (const act of actions) {
      const btn: promptAction.Button = {
        text: clampText(act.title, 80) || this.defaultAlertOkTitle,
        color: this.resolveActionColor(act.style),
      };
      buttons.push(btn);
    }

    let cancelId: string | null = null;
    for (const act of actions) {
      if (act.style === 'cancel') {
        cancelId = act.id;
        break;
      }
    }

    try {
      const uiContext = win.getUIContext();
      const dialogOpts: promptAction.ShowDialogOptions = {
        title: clampText(payload.title, MAX_TITLE_LEN),
        message: clampText(payload.message, MAX_MESSAGE_LEN),
        buttons,
      };
      const res = await uiContext.getPromptAction().showDialog(dialogOpts);
      const picked = actions[res.index];
      const okRes: HarmonyAlertResult = {
        ok: true,
        actionId: picked ? picked.id : cancelId,
      };
      return JSON.stringify(okRes);
    } catch (_e) {
      // 用户点击蒙层或返回手势取消弹窗时按取消项语义返回
      const dismissed: HarmonyAlertResult = {
        ok: true,
        actionId: cancelId,
      };
      return JSON.stringify(dismissed);
    }
  }

  async presentActionSheet(optionsJson: string): Promise<string> {
    const payload = parseJsonObject<HarmonyPresentAlertPayload>(optionsJson);
    if (payload === null) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'Invalid sheet JSON' };
      return JSON.stringify(fail);
    }

    const win = this.getMainWindow();
    if (!win) {
      const fail: HarmonyAlertResult = { ok: false, actionId: null, error: 'MainWindow unavailable' };
      return JSON.stringify(fail);
    }

    const rawActions: HarmonyAlertAction[] = Array.isArray(payload.actions)
      ? payload.actions.slice(0, MAX_ALERT_ACTIONS + 2)
      : [];
    const menuActions: HarmonyAlertAction[] = [];
    let cancelId: string | null = null;

    for (const act of rawActions) {
      if (act.style === 'cancel') {
        cancelId = act.id;
        // HarmonyOS ActionMenu 自带底部取消按钮，仅在没有其他选项时保留
        continue;
      }
      if (menuActions.length < MAX_ALERT_ACTIONS) {
        menuActions.push(act);
      }
    }

    if (menuActions.length === 0) {
      const fallbackAct: HarmonyAlertAction = {
        id: cancelId ?? 'ok',
        title: this.defaultAlertOkTitle,
        style: 'default',
      };
      menuActions.push(fallbackAct);
    }

    const buttons: promptAction.Button[] = [];
    for (const act of menuActions) {
      const btn: promptAction.Button = {
        text: clampText(act.title, 80) || this.defaultAlertOkTitle,
        color: this.resolveActionColor(act.style),
      };
      buttons.push(btn);
    }

    const safeTitle = clampText(payload.title, MAX_TITLE_LEN);
    const safeMsg = clampText(payload.message, MAX_MESSAGE_LEN);
    const headerTitle = safeMsg.length > 0 ? `${safeTitle}\n${safeMsg}` : safeTitle;

    try {
      const uiContext = win.getUIContext();
      const menuOpts: promptAction.ActionMenuOptions = {
        title: headerTitle,
        buttons: buildPromptButtonsTuple(buttons),
      };
      const res = await uiContext.getPromptAction().showActionMenu(menuOpts);
      const picked = menuActions[res.index];
      const okRes: HarmonyAlertResult = {
        ok: true,
        actionId: picked ? picked.id : cancelId,
      };
      return JSON.stringify(okRes);
    } catch (_e) {
      const dismissed: HarmonyAlertResult = {
        ok: true,
        actionId: cancelId,
      };
      return JSON.stringify(dismissed);
    }
  }

  // ==================== 批量识图后台本地通知提醒 ====================

  async requestNotificationPermission(): Promise<string> {
    if (!canIUse('SystemCapability.Notification.Notification')) {
      const unsupported: GenericBridgeResponse = { ok: true, granted: false };
      return JSON.stringify(unsupported);
    }
    try {
      const alreadyEnabled = await notificationManager.isNotificationEnabled();
      if (alreadyEnabled) {
        const granted: GenericBridgeResponse = { ok: true, granted: true };
        return JSON.stringify(granted);
      }
      if (this.notificationPermissionPrompted) {
        const skipped: GenericBridgeResponse = { ok: true, granted: false };
        return JSON.stringify(skipped);
      }
      this.notificationPermissionPrompted = true;
      const ctx = this.getContext();
      if (!ctx) {
        const noCtx: GenericBridgeResponse = { ok: true, granted: false };
        return JSON.stringify(noCtx);
      }
      await notificationManager.requestEnableNotification(ctx);
      const enabledAfter = await notificationManager.isNotificationEnabled();
      const res: GenericBridgeResponse = { ok: true, granted: enabledAfter };
      return JSON.stringify(res);
    } catch (_e) {
      const denied: GenericBridgeResponse = { ok: true, granted: false };
      return JSON.stringify(denied);
    }
  }

  async publishLocalNotification(optionsJson: string): Promise<string> {
    if (!canIUse('SystemCapability.Notification.Notification')) {
      const unsupported: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'unsupported',
      };
      return JSON.stringify(unsupported);
    }

    const payload = parseJsonObject<HarmonyNotificationPayload>(optionsJson);
    if (payload === null) {
      const bad: HarmonyNotificationResult = {
        ok: false,
        delivered: false,
        error: 'Invalid notification JSON',
      };
      return JSON.stringify(bad);
    }

    const title = clampText(payload.title, MAX_TITLE_LEN);
    const text = clampText(payload.text, MAX_MESSAGE_LEN);
    if (!title && !text) {
      const empty: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'empty',
      };
      return JSON.stringify(empty);
    }

    const onlyBg = payload.onlyWhenBackground !== false;
    const isForeground = AppStorage.get<boolean>('isAppForeground') ?? true;
    if (onlyBg && isForeground) {
      const fgSkip: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'foreground',
      };
      return JSON.stringify(fgSkip);
    }

    try {
      const enabled = await notificationManager.isNotificationEnabled();
      if (!enabled) {
        const noPerm: HarmonyNotificationResult = {
          ok: true,
          delivered: false,
          reason: 'permission_denied',
        };
        return JSON.stringify(noPerm);
      }

      const normalContent: notificationManager.NotificationBasicContent = {
        title: title || text,
        text: text || title,
      };
      const content: notificationManager.NotificationContent = {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: normalContent,
      };
      const notifId =
        payload.id && Number.isFinite(payload.id)
          ? Math.floor(payload.id)
          : DEFAULT_CAPTURE_NOTIFICATION_ID;
      const request: notificationManager.NotificationRequest = {
        id: notifId,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content,
      };
      await notificationManager.publish(request);

      const okRes: HarmonyNotificationResult = {
        ok: true,
        delivered: true,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'publishLocalNotification failed: %{public}s',
        e.message ?? String(err),
      );
      const fail: HarmonyNotificationResult = {
        ok: true,
        delivered: false,
        reason: 'publish_failed',
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  private getDefaultPdfName(): string {
    if (this.currentLocale.toLowerCase().startsWith('en')) {
      return 'MistakeBook-Worksheet';
    }
    if (this.currentLocale === 'zh-HK' || this.currentLocale === 'zh-TW') {
      return '錯題鞏固練習卷';
    }
    return '错题巩固练习卷';
  }

  vibrate(style: string): void {
    if (!canIUse('SystemCapability.Sensors.MiscDevice')) {
      return;
    }
    let effectId = 'haptic.effect.soft';
    let intensity = 55;
    switch (style) {
      case 'medium':
        effectId = 'haptic.effect.sharp';
        intensity = 72;
        break;
      case 'selection':
        effectId = 'haptic.effect.soft';
        intensity = 42;
        break;
      case 'success':
        effectId = 'haptic.effect.sharp';
        intensity = 80;
        break;
      case 'warning':
        effectId = 'haptic.effect.hard';
        intensity = 90;
        break;
      case 'light':
      default:
        effectId = 'haptic.effect.soft';
        intensity = 50;
        break;
    }

    try {
      const effect: vibrator.VibratePreset = {
        type: 'preset',
        effectId,
        count: 1,
        intensity,
      };
      const attr: vibrator.VibrateAttribute = {
        usage: 'touch',
      };
      vibrator.startVibration(effect, attr, (err: BusinessError) => {
        if (err) {
          hilog.debug(LOG_DOMAIN, LOG_TAG, 'startVibration skipped: %{public}s', err.message);
        }
      });
    } catch (_e) {
      // 无马达设备或系统限制时静默降级
    }
  }

  setSystemBarStyle(isDark: boolean): void {
    this.isDarkTheme = Boolean(isDark);
    this.hasExplicitTheme = true;
    this.shellHost?.onThemeDarkChanged(this.isDarkTheme);
    const win = this.getMainWindow();
    if (!win) {
      AppStorage.setOrCreate(PENDING_SYSTEM_BAR_DARK_KEY, this.isDarkTheme);
      return;
    }
    AppStorage.delete(PENDING_SYSTEM_BAR_DARK_KEY);
    applySystemBarStyle(win, this.isDarkTheme);
  }

  exitApp(): void {
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    ctx.terminateSelf().catch((err: BusinessError) => {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'terminateSelf failed: %{public}s', err.message);
    });
  }

  async exportPdf(optionsJson: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: ExportPdfResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    const parsedReq = parseJsonObject<ExportPdfRequest>(optionsJson);
    const req: ExportPdfRequest = parsedReq ?? {};

    const fallbackName = this.getDefaultPdfName();
    const baseName = sanitizeFileName(req.filename ?? fallbackName, fallbackName);
    const fileName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
    const dims = resolvePaperInches(req.paperSize, req.contentHeightMm);

    const pdfConfig: webview.PdfConfiguration = {
      width: dims.width,
      height: dims.height,
      marginTop: 0,
      marginBottom: 0,
      marginRight: 0,
      marginLeft: 0,
      shouldPrintBackground: true,
    };

    try {
      const pdfData: webview.PdfData = await this.controller.createPdf(pdfConfig);
      const pdfBytes: Uint8Array = pdfData.pdfArrayBuffer();
      const filePath = `${ctx.cacheDir}/${fileName}`;

      const file = fileIo.openSync(
        filePath,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
      );
      try {
        fileIo.writeSync(file.fd, sliceUint8ArrayBuffer(pdfBytes));
      } finally {
        fileIo.closeSync(file);
      }

      await this.presentShareSheet(ctx, filePath, 'application/pdf', fileName);

      const okRes: ExportPdfResponse = {
        ok: true,
        fileName,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const fail: ExportPdfResponse = {
        ok: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    }
  }

  async writeCacheFileChunk(fileName: string, base64Data: string, append: boolean): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'backup.zip');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      const mode = append
        ? fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.APPEND
        : fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC;

      const file = fileIo.openSync(filePath, mode);
      try {
        if (base64Data.length > 0) {
          const bytes: Uint8Array = this.base64Helper.decodeSync(base64Data);
          fileIo.writeSync(file.fd, sliceUint8ArrayBuffer(bytes));
        }
      } finally {
        fileIo.closeSync(file);
      }

      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async writeCacheTextFile(fileName: string, textContent: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'mistake-book-log.txt');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      const file = fileIo.openSync(
        filePath,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC,
      );
      try {
        fileIo.writeSync(file.fd, textContent);
      } finally {
        fileIo.closeSync(file);
      }

      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async shareCacheFile(fileName: string, mimeType: string, title: string): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    try {
      const safeName = sanitizeFileName(fileName, 'export.bin');
      const filePath = `${ctx.cacheDir}/${safeName}`;
      if (!fileIo.accessSync(filePath)) {
        const missing: GenericBridgeResponse = { ok: false, error: '待分享的缓存文件不存在' };
        return JSON.stringify(missing);
      }
      await this.presentShareSheet(ctx, filePath, mimeType, title || safeName);
      const res: GenericBridgeResponse = { ok: true, fileName: safeName };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async cleanupCacheFiles(prefix: string, maxAgeMs: number): Promise<string> {
    const ctx = this.getContext();
    if (!ctx) {
      const fail: GenericBridgeResponse = { ok: false, error: 'UIAbilityContext 未就绪' };
      return JSON.stringify(fail);
    }

    if (
      !prefix ||
      prefix.length < 4 ||
      prefix.includes('/') ||
      prefix.includes('\\') ||
      prefix.includes('..')
    ) {
      const invalidPrefix: GenericBridgeResponse = { ok: false, error: '非法的缓存清理前缀' };
      return JSON.stringify(invalidPrefix);
    }
    if (!Number.isFinite(maxAgeMs)) {
      const invalidAge: GenericBridgeResponse = { ok: false, error: '非法的缓存清理时长' };
      return JSON.stringify(invalidAge);
    }

    let deletedCount = 0;
    try {
      const files: string[] = fileIo.listFileSync(ctx.cacheDir);
      const nowSec = Math.floor(Date.now() / 1000);
      const maxAgeSec = Math.max(60, Math.floor(maxAgeMs / 1000));
      for (const name of files) {
        if (!name.startsWith(prefix)) {
          continue;
        }
        const fullPath = `${ctx.cacheDir}/${name}`;
        try {
          const stat = fileIo.statSync(fullPath);
          if (stat.isFile() && nowSec - stat.mtime >= maxAgeSec) {
            fileIo.unlinkSync(fullPath);
            deletedCount += 1;
          }
        } catch (_e) {
          // 忽略单个文件清理失败
        }
      }
      const res: GenericBridgeResponse = { ok: true, deletedCount };
      return JSON.stringify(res);
    } catch (err) {
      const e = err as BusinessError;
      const fail: GenericBridgeResponse = { ok: false, error: e.message ?? String(err) };
      return JSON.stringify(fail);
    }
  }

  async httpRequest(optionsJson: string): Promise<string> {
    const req = parseJsonObject<NativeHttpRequest>(optionsJson);
    if (req === null) {
      const bad: NativeHttpResponse = {
        ok: false,
        status: 0,
        headers: {},
        data: '',
        isBase64: false,
        error: '无效的 HTTP 请求 JSON',
      };
      return JSON.stringify(bad);
    }

    const client = http.createHttp();
    try {
      const parsedUrl = parseAndValidateHttpUrl(req.url);
      const requestHeaders: Record<string, string> =
        req.headers && typeof req.headers === 'object' && !Array.isArray(req.headers)
          ? req.headers
          : {};
      if (
        parsedUrl.scheme === 'http' &&
        hasAuthorizationHeader(requestHeaders) &&
        !isRfc1918OrPrivateHost(parsedUrl.host)
      ) {
        throw new Error('禁止通过明文 http:// 向公网主机发送 Authorization 凭据');
      }

      const wantBinary = req.responseType === 'blob';
      let extraData: string | ArrayBuffer | undefined = undefined;
      if (req.body !== undefined) {
        if (req.isBase64Body) {
          extraData = sliceUint8ArrayBuffer(this.base64Helper.decodeSync(req.body));
        } else {
          extraData = req.body;
        }
      }

      const options: http.HttpRequestOptions = {
        method: resolveHttpMethod(req.method),
        header: requestHeaders,
        extraData,
        expectDataType: wantBinary ? http.HttpDataType.ARRAY_BUFFER : http.HttpDataType.STRING,
        connectTimeout: clampTimeout(req.connectTimeout, 20000, 1000, 60000),
        readTimeout: clampTimeout(req.readTimeout, 60000, 1000, 180000),
        maxLimit: MAX_HTTP_RESPONSE_BYTES,
        usingCache: false,
      };

      const resp = await client.request(req.url, options);
      const headerMap: Record<string, string> = {};
      if (resp.header && typeof resp.header === 'object') {
        const entries = Object.entries(resp.header as Record<string, Object>);
        for (const entry of entries) {
          headerMap[entry[0]] = String(entry[1]);
        }
      }

      let dataStr = '';
      if (wantBinary && resp.result instanceof ArrayBuffer) {
        dataStr = this.base64Helper.encodeToStringSync(new Uint8Array(resp.result));
      } else if (typeof resp.result === 'string') {
        dataStr = resp.result;
      } else if (resp.result !== undefined && resp.result !== null) {
        dataStr = JSON.stringify(resp.result);
      }

      const okRes: NativeHttpResponse = {
        ok: true,
        status: resp.responseCode,
        headers: headerMap,
        data: dataStr,
        isBase64: wantBinary,
      };
      return JSON.stringify(okRes);
    } catch (err) {
      const e = err as BusinessError;
      const fail: NativeHttpResponse = {
        ok: false,
        status: 0,
        headers: {},
        data: '',
        isBase64: false,
        error: e.message ?? String(err),
      };
      return JSON.stringify(fail);
    } finally {
      client.destroy();
    }
  }

  private async presentShareSheet(
    ctx: common.UIAbilityContext,
    filePath: string,
    mimeType: string,
    title: string,
  ): Promise<void> {
    const utdType =
      utd.getUniformDataTypeByMIMEType(mimeType) || utd.UniformDataType.FILE;
    const uri = fileUri.getUriFromPath(filePath);
    const sharedRecord: systemShare.SharedRecord = {
      utd: utdType,
      uri,
      title,
    };
    const shareData = new systemShare.SharedData(sharedRecord);
    const shareController = new systemShare.ShareController(shareData);
    const shareOptions: systemShare.ShareControllerOptions = {
      selectionMode: systemShare.SelectionMode.SINGLE,
      previewMode: systemShare.SharePreviewMode.DETAIL,
    };
    await shareController.show(ctx, shareOptions);
  }
}
