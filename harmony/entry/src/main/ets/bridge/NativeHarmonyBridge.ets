import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { vibrator } from '@kit.SensorServiceKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { util } from '@kit.ArkTS';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'NativeHarmonyBridge';
const MAX_HTTP_RESPONSE_BYTES = 20 * 1024 * 1024;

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
  const contentColor = isDark ? '#FFFFFF' : '#111827';
  win.setWindowSystemBarProperties({
    statusBarColor: '#00000000',
    navigationBarColor: '#00000000',
    statusBarContentColor: contentColor,
    navigationBarContentColor: contentColor,
  }).catch((err: BusinessError) => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
  });
}

/**
 * 将错题本纸张规格（a4 / b5 / thermal80 / thermal58）换算为 ArkWeb createPdf 所需的英寸尺寸
 */
function resolvePaperInches(paperSize?: string, contentHeightMm?: number): PaperDimensionInches {
  const mmToIn = (mm: number): number => Number((mm / 25.4).toFixed(2));
  switch ((paperSize ?? 'a4').toLowerCase()) {
    case 'a5':
      return { width: mmToIn(148), height: mmToIn(210) };
    case 'b5':
      return { width: mmToIn(182), height: mmToIn(257) };
    case 'thermal80':
    case 'thermal_80mm':
    case '80mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? contentHeightMm + 12 : 240;
      return { width: mmToIn(80), height: mmToIn(hMm) };
    }
    case 'thermal58':
    case 'thermal_58mm':
    case '58mm': {
      const hMm = contentHeightMm && contentHeightMm > 60 ? contentHeightMm + 12 : 240;
      return { width: mmToIn(58), height: mmToIn(hMm) };
    }
    case 'a4':
    default:
      return { width: 8.27, height: 11.69 };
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

  // 禁止回环地址与链路本地 / 云元数据地址
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host.startsWith('::ffff:127.') ||
    host.startsWith('::ffff:169.254.') ||
    host === '::ffff:0.0.0.0' ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:') ||
    /^fe[89ab][0-9a-f]:/.test(host)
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

export class NativeHarmonyBridge {
  private readonly controller: webview.WebviewController;
  private readonly base64Helper: util.Base64Helper = new util.Base64Helper();
  private currentLocale: string = 'zh-CN';

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  private getContext(): common.UIAbilityContext | null {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    return ctx ?? null;
  }

  private getMainWindow(): window.Window | null {
    const win = AppStorage.get<window.Window>('mainWindow');
    return win ?? null;
  }

  getPlatformInfo(): string {
    const payload: PlatformInfoPayload = {
      platform: 'harmonyos',
      apiVersion: deviceInfo.sdkApiVersion,
      osFullName: deviceInfo.osFullName,
    };
    return JSON.stringify(payload);
  }

  setLocale(locale: string): void {
    const trimmed = (locale ?? '').trim();
    if (trimmed.length > 0) {
      this.currentLocale = trimmed;
    }
  }

  private getDefaultPdfName(): string {
    if (this.currentLocale.toLowerCase().startsWith('en')) {
      return 'MistakeBook-Worksheet';
    }
    if (
      this.currentLocale === 'zh-HK' ||
      this.currentLocale === 'zh-TW'
    ) {
      return '錯題鞏固練習卷';
    }
    return '错题巩固练习卷';
  }

  vibrate(style: string): void {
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
      vibrator.startVibration(
        {
          type: 'preset',
          effectId,
          count: 1,
          intensity,
        },
        {
          usage: 'touch',
        },
        (err: BusinessError) => {
          if (err) {
            hilog.debug(LOG_DOMAIN, LOG_TAG, 'startVibration skipped: %{public}s', err.message);
          }
        },
      );
    } catch {
      // 无马达设备或系统限制时静默降级
    }
  }

  setSystemBarStyle(isDark: boolean): void {
    const win = this.getMainWindow();
    if (!win) {
      AppStorage.setOrCreate(PENDING_SYSTEM_BAR_DARK_KEY, isDark);
      return;
    }
    AppStorage.delete(PENDING_SYSTEM_BAR_DARK_KEY);
    applySystemBarStyle(win, isDark);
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

    let req: ExportPdfRequest = {};
    try {
      req = JSON.parse(optionsJson) as ExportPdfRequest;
    } catch {
      req = {};
    }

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
        } catch {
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
    let req: NativeHttpRequest;
    try {
      req = JSON.parse(optionsJson) as NativeHttpRequest;
    } catch {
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
      const requestHeaders: Record<string, string> = req.headers ?? {};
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
        connectTimeout: req.connectTimeout ?? 20000,
        readTimeout: req.readTimeout ?? 60000,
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
    const shareData = new systemShare.SharedData({
      utd: utdType,
      uri,
      title,
    });
    const shareController = new systemShare.ShareController(shareData);
    await shareController.show(ctx, {
      selectionMode: systemShare.SelectionMode.SINGLE,
      previewMode: systemShare.SharePreviewMode.DETAIL,
    });
  }
}
