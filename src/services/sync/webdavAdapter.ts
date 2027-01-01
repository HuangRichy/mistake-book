import { Capacitor, CapacitorHttp, type HttpOptions } from '@capacitor/core';
import type {
  SyncConfig,
  SyncManifest,
  SyncManifestWithMeta,
  SyncProvider,
  SyncPushManifestOptions,
  SyncPushManifestResult,
} from '../../types/schema';
import {
  harmonyHttpRequest,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import { t } from '../../i18n';
import { isValidBlobKey } from '../../utils/id';
import { computeManifestHash, SyncConflictError } from './syncErrors';

export type WebDavConfig = NonNullable<SyncConfig['webdav']>;

const PROPFIND_XML_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';

// 扩展同步提供方能力（可选的远端 Blob 列表与存在性探测，用于精确增量同步）
export interface ExtendedSyncProvider extends SyncProvider {
  listRemoteBlobs?: () => Promise<Set<string> | null>;
  hasBlob?: (key: string) => Promise<boolean>;
}

interface UnifiedHttpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  bodyText?: string;
  bodyBlob?: Blob;
  responseType: 'text' | 'blob';
}

interface UnifiedHttpResponse {
  status: number;
  headers: Record<string, string>;
  text?: string;
  blob?: Blob;
}

/**
 * 将 UTF-8 字符串编码为 Base64（避免用户名或密码含非 ASCII 字符时 btoa 抛错）
 */
function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * 将 Blob 转换为纯 Base64 字符串（不含 data:*;base64, 前缀）
 */
async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * 将原生层返回的数据（纯 Base64 / DataURL / Blob / ArrayBuffer）安全还原为 Blob
 */
function dataToBlob(raw: unknown, fallbackMimeType: string): Blob {
  if (raw instanceof Blob) {
    return raw.type ? raw : new Blob([raw], { type: fallbackMimeType });
  }
  if (raw instanceof ArrayBuffer) {
    return new Blob([raw], { type: fallbackMimeType });
  }
  if (raw instanceof Uint8Array) {
    return new Blob([new Uint8Array(raw)], { type: fallbackMimeType });
  }
  if (typeof raw === 'string') {
    let mimeType = fallbackMimeType;
    let base64 = raw.trim();

    // 兼容可能携带 data:xxx;base64, 前缀的情况
    const dataUrlMatch = base64.match(/^data:([^;]+);base64,(.*)$/s);
    if (dataUrlMatch) {
      mimeType = dataUrlMatch[1] || fallbackMimeType;
      base64 = dataUrlMatch[2];
    }

    // 清理原生层可能夹带的换行或空白符
    const cleanBase64 = base64.replace(/\s+/g, '');
    if (!cleanBase64) {
      return new Blob([], { type: mimeType });
    }

    let binary: string;
    try {
      binary = atob(cleanBase64);
    } catch {
      throw new Error(t('syncAdapter.webdav.base64DecodeFailed'));
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }

  // iOS buildResponse 在响应头含 application/json 时会无视 responseType 直接 JSON 解析为对象，此处序列化兜底
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    try {
      return new Blob([JSON.stringify(raw)], { type: 'application/json' });
    } catch {
      // 忽略无法序列化的异常数据
    }
  }

  return new Blob([], { type: fallbackMimeType });
}

/**
 * 大小写不敏感地提取响应头中的指定字段
 */
function getHeaderIgnoreCase(
  headers: Record<string, string>,
  targetKey: string,
): string | undefined {
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * 根据 key 后缀推断常见图片 MIME 类型
 */
function guessMimeType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

/**
 * 规范化远端目录路径为各段数组（不含空段）
 */
function parseDirSegments(remoteDir: string): string[] {
  return remoteDir
    .trim()
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
}

/**
 * 判断错误是否为 Android 原生 HttpURLConnection 不支持 WebDAV 扩展方法（PROPFIND / MKCOL）所致
 */
function isAndroidUnsupportedMethodError(err: unknown): boolean {
  const isAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  const isHarmony = isNativeHarmonyPlatform();
  if (!isAndroid && !isHarmony) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /ProtocolException|Invalid method|Unsupported|not support|MKCOL|PROPFIND|405|501/i.test(msg);
}

/**
 * 适配坚果云等 WebDAV 服务的同步提供方
 * - 原生环境（iOS / Android）显式走 CapacitorHttp.request 绕过 WebView CORS
 * - 浏览器环境降级使用原生 fetch
 */
function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isPrivateLanHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.endsWith('.local')) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  const a = Number(ipv4Match[1]);
  const b = Number(ipv4Match[2]);
  const c = Number(ipv4Match[3]);
  const d = Number(ipv4Match[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export interface SyncUrlValidationOptions {
  allowLanHttp?: boolean;
}

export function isAllowedSyncUrl(
  rawUrl: string,
  options?: SyncUrlValidationOptions,
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  if (parsed.protocol === 'http:') {
    if (isLoopbackHost(parsed.hostname)) {
      return true;
    }
    if (options?.allowLanHttp === true && isPrivateLanHost(parsed.hostname)) {
      return true;
    }
    return false;
  }
  return false;
}

export const isAllowedWebDavUrl = isAllowedSyncUrl;

export class WebDavSyncProvider implements ExtendedSyncProvider {
  readonly id = 'webdav';

  private readonly baseUrl: string;
  private readonly dirSegments: string[];
  private readonly authHeader: string;
  private dirsEnsured = false;

  constructor(private readonly config: WebDavConfig) {
    this.baseUrl = config.url.trim().replace(/\/+$/, '');
    this.dirSegments = parseDirSegments(config.remoteDir || '');
    const credentials = `${config.username}:${config.password}`;
    this.authHeader = `Basic ${utf8ToBase64(credentials)}`;
  }

  private getUrlPolicyMessage(): string {
    return this.config.allowLanHttp
      ? '为保护 WebDAV 账密安全，仅允许使用 https://、本机回环（localhost / 127.0.0.1 / [::1]）或局域网私有地址（10.x / 172.16-31.x / 192.168.x / *.local）。'
      : '为保护 WebDAV 账密安全，默认仅允许使用 https:// 地址（本地调试支持 localhost / 127.0.0.1 / [::1]）；如需连接局域网自建明文 HTTP 服务，请先在同步设置中开启「允许局域网 HTTP」。';
  }

  private assertSecureBaseUrl(): void {
    if (
      !this.baseUrl ||
      !isAllowedWebDavUrl(this.baseUrl, {
        allowLanHttp: Boolean(this.config.allowLanHttp),
      })
    ) {
      throw new Error(this.getUrlPolicyMessage());
    }
  }

  /**
   * 拼接带前缀目录的完整 URL
   */
  private buildUrl(extraSegments: string[] = [], trailingSlash = false): string {
    const allSegments = [...this.dirSegments, ...extraSegments].map((seg) =>
      encodeURIComponent(seg),
    );
    const suffix = allSegments.length > 0 ? `/${allSegments.join('/')}` : '';
    return `${this.baseUrl}${suffix}${trailingSlash ? '/' : ''}`;
  }

  /**
   * 统一封装底层 HTTP 请求：原生端用 CapacitorHttp.request，Web 端降级为 fetch
   */
  private async sendRequest(req: UnifiedHttpRequest): Promise<UnifiedHttpResponse> {
    this.assertSecureBaseUrl();
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      ...(req.headers ?? {}),
    };

    if (isNativeHarmonyPlatform()) {
      const isBinaryTransfer = Boolean(req.bodyBlob) || req.responseType === 'blob';
      let body: string | undefined;
      let isBase64Body = false;

      if (req.bodyBlob) {
        body = await blobToBase64(req.bodyBlob);
        isBase64Body = true;
        if (!getHeaderIgnoreCase(headers, 'Content-Type')) {
          headers['Content-Type'] = req.bodyBlob.type || 'application/octet-stream';
        }
      } else if (req.bodyText !== undefined) {
        body = req.bodyText;
        if (!getHeaderIgnoreCase(headers, 'Content-Type')) {
          headers['Content-Type'] = 'text/plain; charset=utf-8';
        }
      }

      const res = await harmonyHttpRequest({
        url: req.url,
        method: req.method,
        headers,
        body,
        isBase64Body,
        responseType: req.responseType,
        connectTimeout: isBinaryTransfer ? 60000 : 20000,
        readTimeout: 60000,
      });
      const resHeaders = res.headers ?? {};

      if (req.responseType === 'blob') {
        const rawMime = getHeaderIgnoreCase(resHeaders, 'content-type') || '';
        const mimeType = rawMime.split(';')[0].trim() || 'application/octet-stream';
        return {
          status: res.status,
          headers: resHeaders,
          blob: dataToBlob(res.data, mimeType),
        };
      }

      return {
        status: res.status,
        headers: resHeaders,
        text: res.data ?? '',
      };
    }

    if (Capacitor.isNativePlatform()) {
      /*
       * 以下行为已逐行核对 @capacitor/ios 8.x 与 @capacitor/android 8.x 源码：
       * - iOS CapacitorUrlRequest.setRequestBody / Android CapacitorHttpUrlConnection.setRequestBody：
       *   仅当请求头存在 Content-Type 时才会写入请求体，缺失时将静默发送空 Body → 必须在发起请求前确定 Content-Type。
       * - 二进制上传（dataType === 'file'）：
       *   iOS 执行 Data(base64Encoded:)，Android (API 26+) 执行 java.util.Base64.getDecoder().decode()，
       *   两端均将纯无换行 Base64 解码为真实二进制字节写入请求流，而非发送 Base64 文本。
       * - 二进制下载（responseType === 'blob'）：
       *   iOS 返回无换行 Base64，Android HttpRequestHandler.readStreamAsBase64 使用 Base64.DEFAULT（含 \n 换行），
       *   均由 dataToBlob() 清理空白后还原为真实图片 Blob。
       * - 平台差异：Android 底层 HttpURLConnection 仅允许标准 HTTP 方法，PROPFIND / MKCOL 可能抛出 ProtocolException，
       *   已在 mkcol / testConnection / listRemoteBlobs 中做 Android 专属安全降级。
       */
      const isBinaryTransfer = Boolean(req.bodyBlob) || req.responseType === 'blob';
      let bodyData: string | undefined;
      let dataType: HttpOptions['dataType'];

      if (req.bodyBlob) {
        // 原生层发送二进制数据必须转为纯 Base64 并标记 dataType: 'file'
        bodyData = await blobToBase64(req.bodyBlob);
        dataType = 'file';
        if (!getHeaderIgnoreCase(headers, 'Content-Type')) {
          headers['Content-Type'] = req.bodyBlob.type || 'application/octet-stream';
        }
      } else if (req.bodyText !== undefined) {
        bodyData = req.bodyText;
        if (!getHeaderIgnoreCase(headers, 'Content-Type')) {
          headers['Content-Type'] = 'text/plain; charset=utf-8';
        }
      }

      const options: HttpOptions = {
        url: req.url,
        method: req.method,
        headers,
        responseType: req.responseType === 'blob' ? 'blob' : 'text',
        // 二进制传输放宽空闲超时，避免弱网下大图上传 / 下载被提前中断
        connectTimeout: isBinaryTransfer ? 60000 : 20000,
        readTimeout: 60000,
      };
      if (bodyData !== undefined) {
        options.data = bodyData;
      }
      if (dataType) {
        options.dataType = dataType;
      }

      const res = await CapacitorHttp.request(options);
      const resHeaders = res.headers ?? {};

      if (req.responseType === 'blob') {
        // 去除 "image/jpeg; charset=xxx" 之类的参数，仅保留纯 MIME
        const rawMime = getHeaderIgnoreCase(resHeaders, 'content-type') || '';
        const mimeType = rawMime.split(';')[0].trim() || 'application/octet-stream';
        return {
          status: res.status,
          headers: resHeaders,
          blob: dataToBlob(res.data, mimeType),
        };
      }

      const text =
        typeof res.data === 'string'
          ? res.data
          : res.data == null
            ? ''
            : JSON.stringify(res.data);

      return {
        status: res.status,
        headers: resHeaders,
        text,
      };
    }

    // Web 端降级为标准 fetch（附带 AbortController 超时保护）
    const isBinaryTransfer = Boolean(req.bodyBlob) || req.responseType === 'blob';
    const timeoutMs = isBinaryTransfer ? 60_000 : 20_000;
    const controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutTimer = controller
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : null;

    const init: RequestInit = {
      method: req.method,
      headers,
      mode: 'cors',
      ...(controller ? { signal: controller.signal } : {}),
    };

    if (req.bodyBlob) {
      init.body = req.bodyBlob;
      if (!getHeaderIgnoreCase(headers, 'Content-Type')) {
        headers['Content-Type'] = req.bodyBlob.type || 'application/octet-stream';
      }
    } else if (req.bodyText !== undefined) {
      init.body = req.bodyText;
    }

    let response: Response;
    try {
      response = await fetch(req.url, init);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(
          t('syncAdapter.webdav.networkCorsFailed', {
            error: `request timeout (${timeoutMs}ms)`,
          }),
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(t('syncAdapter.webdav.networkCorsFailed', { error: msg }));
    } finally {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
    }

    const resHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });

    if (req.responseType === 'blob') {
      const blob = await response.blob();
      return {
        status: response.status,
        headers: resHeaders,
        blob,
      };
    }

    const text = await response.text();
    return {
      status: response.status,
      headers: resHeaders,
      text,
    };
  }

  /**
   * 剥离 URL 内嵌账密与查询参数，避免异常消息或日志泄露凭证
   */
  private sanitizeUrlForError(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return rawUrl
        .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***REDACTED***@')
        .split('?')[0];
    }
  }

  /**
   * 创建单个远端目录，已存在（405 / 301 / 302）视作成功；
   * Android 原生 HttpURLConnection 不支持 MKCOL 时安全跳过，由后续 PUT 校验远端目录是否存在
   */
  private async mkcol(url: string): Promise<boolean> {
    let res: UnifiedHttpResponse;
    try {
      res = await this.sendRequest({
        url,
        method: 'MKCOL',
        responseType: 'text',
      });
    } catch (err) {
      if (isAndroidUnsupportedMethodError(err)) {
        return false;
      }
      throw err;
    }

    // WebDAV 规范：201 表示新建成功；405/301/302/200/204 通常表示目录已存在
    if ([200, 201, 204, 301, 302, 405].includes(res.status)) {
      return true;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(t('syncAdapter.webdav.authFailed', { status: res.status }));
    }
    throw new Error(
      t('syncAdapter.webdav.mkcolFailed', {
        url: this.sanitizeUrlForError(url),
        status: res.status,
      }),
    );
  }

  /**
   * 逐级确保远端根目录及 blobs/ 子目录存在，返回是否由客户端自动确认/创建成功
   */
  private async ensureRemoteDirectories(force = false): Promise<boolean> {
    if (this.dirsEnsured && !force) {
      return true;
    }

    // 逐级创建 remoteDir 的每一层目录
    let currentUrl = this.baseUrl;
    for (const seg of this.dirSegments) {
      currentUrl = `${currentUrl}/${encodeURIComponent(seg)}`;
      const supported = await this.mkcol(`${currentUrl}/`);
      if (!supported) {
        this.dirsEnsured = true;
        return false;
      }
    }

    // 创建 blobs 子目录
    const blobsDirUrl = this.buildUrl(['blobs'], true);
    const blobsSupported = await this.mkcol(blobsDirUrl);

    this.dirsEnsured = true;
    return blobsSupported;
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    if (!this.baseUrl) {
      return { ok: false, message: t('syncAdapter.webdav.missingUrl') };
    }
    if (
      !isAllowedWebDavUrl(this.baseUrl, {
        allowLanHttp: Boolean(this.config.allowLanHttp),
      })
    ) {
      return {
        ok: false,
        message: this.getUrlPolicyMessage(),
      };
    }
    if (!this.config.username.trim() || !this.config.password) {
      return { ok: false, message: t('syncAdapter.webdav.missingCredentials') };
    }

    try {
      // 先探测认证是否有效（Android HttpURLConnection 不支持 PROPFIND 时降级为 GET/HEAD 探测 manifest.json）
      let probeRes: UnifiedHttpResponse;
      let usedFallbackProbe = false;
      try {
        probeRes = await this.sendRequest({
          url: `${this.baseUrl}/`,
          method: 'PROPFIND',
          headers: {
            Depth: '0',
            'Content-Type': 'application/xml; charset=utf-8',
          },
          bodyText: PROPFIND_XML_BODY,
          responseType: 'text',
        });
      } catch (err) {
        if (!isAndroidUnsupportedMethodError(err)) {
          throw err;
        }
        usedFallbackProbe = true;
        const probeTarget = this.buildUrl(['manifest.json']);
        probeRes = await this.sendRequest({
          url: probeTarget,
          method: 'HEAD',
          responseType: 'text',
        });
        // 若服务端不允许 HEAD，降级用 GET 探测 manifest.json（严禁将 405 误判为认证成功）
        if (probeRes.status === 405) {
          probeRes = await this.sendRequest({
            url: probeTarget,
            method: 'GET',
            headers: { 'Cache-Control': 'no-cache' },
            responseType: 'text',
          });
        }
      }

      if (probeRes.status === 401 || probeRes.status === 403) {
        return {
          ok: false,
          message: t('syncAdapter.webdav.testAuthFailed', { status: probeRes.status }),
        };
      }

      if (usedFallbackProbe) {
        // Android 降级 GET/HEAD 探测：仅 2xx（存在）或 404（鉴权通过但尚未首次同步）视为认证成功
        const fallbackOk =
          (probeRes.status >= 200 && probeRes.status < 300) || probeRes.status === 404;
        if (!fallbackOk) {
          return {
            ok: false,
            message: t('syncAdapter.webdav.testStatusPermError', { status: probeRes.status }),
          };
        }
      } else if (probeRes.status >= 400) {
        return {
          ok: false,
          message: t('syncAdapter.webdav.testStatusError', { status: probeRes.status }),
        };
      }

      // 自动验证并创建目标同步目录及 blobs/ 子目录
      const dirsCreatedOrVerified = await this.ensureRemoteDirectories(true);

      const dirLabel =
        this.dirSegments.length > 0 ? `/${this.dirSegments.join('/')}` : '/';
      if (!dirsCreatedOrVerified) {
        return {
          ok: true,
          message: t('syncAdapter.webdav.testSuccessManualDirs', { dir: dirLabel }),
        };
      }
      return {
        ok: true,
        message: t('syncAdapter.webdav.testSuccessReady', { dir: dirLabel }),
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : t('syncAdapter.webdav.testFailedGeneric'),
      };
    }
  }

  private getHeaderCaseInsensitive(
    headers: Record<string, string>,
    targetName: string,
  ): string | null {
    const lowerTarget = targetName.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lowerTarget && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    return null;
  }

  async pullManifestWithMeta(): Promise<SyncManifestWithMeta | null> {
    const manifestUrl = this.buildUrl(['manifest.json']);
    const res = await this.sendRequest({
      url: manifestUrl,
      method: 'GET',
      headers: {
        'Cache-Control': 'no-cache',
      },
      responseType: 'text',
    });

    if (res.status === 404) {
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(t('syncAdapter.webdav.pullManifestAuthFailed', { status: res.status }));
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(t('syncAdapter.webdav.pullManifestFailed', { status: res.status }));
    }

    const rawText = (res.text ?? '').trim();
    if (!rawText) {
      return null;
    }

    const parsed = JSON.parse(rawText) as Partial<SyncManifest>;
    if (!parsed || !Array.isArray(parsed.questions)) {
      throw new Error(t('syncAdapter.common.invalidManifestFormat'));
    }

    const revision =
      typeof parsed.revision === 'number' && Number.isFinite(parsed.revision)
        ? Math.max(0, Math.floor(parsed.revision))
        : 0;
    const etag =
      this.getHeaderCaseInsensitive(res.headers, 'etag') ?? computeManifestHash(rawText);
    const lastModified = this.getHeaderCaseInsensitive(res.headers, 'last-modified');

    return {
      manifest: {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        revision,
        questions: parsed.questions,
        ...(Array.isArray(parsed.folders) ? { folders: parsed.folders } : {}),
        ...(parsed.blobSha256 && typeof parsed.blobSha256 === 'object' && !Array.isArray(parsed.blobSha256)
          ? { blobSha256: parsed.blobSha256 as Record<string, string> }
          : {}),
      },
      etag,
      lastModified,
      revision,
    };
  }

  async pullManifest(): Promise<SyncManifest | null> {
    const meta = await this.pullManifestWithMeta();
    return meta ? meta.manifest : null;
  }

  async pushManifest(
    manifest: SyncManifest,
    options?: SyncPushManifestOptions,
  ): Promise<SyncPushManifestResult> {
    await this.ensureRemoteDirectories();
    const manifestUrl = this.buildUrl(['manifest.json']);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    const isStrongOrWeakEtag =
      typeof options?.expectedEtag === 'string' &&
      options.expectedEtag.trim().length > 0 &&
      !options.expectedEtag.startsWith('fnv1a-');
    if (isStrongOrWeakEtag) {
      headers['If-Match'] = options!.expectedEtag!.trim();
    } else if (options?.createOnly) {
      headers['If-None-Match'] = '*';
    }

    const bodyText = JSON.stringify(manifest);
    const res = await this.sendRequest({
      url: manifestUrl,
      method: 'PUT',
      headers,
      bodyText,
      responseType: 'text',
    });

    if (res.status === 412) {
      throw new SyncConflictError(
        `WebDAV 清单写入冲突（HTTP 412 Precondition Failed）`,
      );
    }
    if (res.status === 404 || res.status === 409) {
      throw new Error(t('syncAdapter.webdav.pushManifestDirMissing', { status: res.status }));
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(t('syncAdapter.webdav.pushManifestFailed', { status: res.status }));
    }

    const nextEtag =
      this.getHeaderCaseInsensitive(res.headers, 'etag') ?? computeManifestHash(bodyText);
    return { etag: nextEtag };
  }

  async uploadBlob(key: string, blob: Blob): Promise<void> {
    if (!isValidBlobKey(key)) {
      throw new Error(t('syncAdapter.common.invalidBlobKey', { key }));
    }
    await this.ensureRemoteDirectories();
    const blobUrl = this.buildUrl(['blobs', key]);
    const res = await this.sendRequest({
      url: blobUrl,
      method: 'PUT',
      headers: {
        'Content-Type': blob.type || guessMimeType(key),
      },
      bodyBlob: blob,
      responseType: 'text',
    });

    if (res.status === 404 || res.status === 409) {
      throw new Error(
        t('syncAdapter.webdav.uploadBlobDirMissing', { key, status: res.status }),
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(t('syncAdapter.webdav.uploadBlobFailed', { key, status: res.status }));
    }
  }

  async downloadBlob(key: string): Promise<Blob | null> {
    if (!isValidBlobKey(key)) {
      throw new Error(t('syncAdapter.common.invalidBlobKey', { key }));
    }
    const blobUrl = this.buildUrl(['blobs', key]);
    const res = await this.sendRequest({
      url: blobUrl,
      method: 'GET',
      responseType: 'blob',
    });

    if (res.status === 404) {
      return null;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(t('syncAdapter.webdav.downloadBlobFailed', { key, status: res.status }));
    }

    const fallbackMime = guessMimeType(key);
    const blob = res.blob;
    // 强制校验下载体大小，避免将 0 字节损坏响应写入本地缓存导致永久裂图
    if (!blob || blob.size === 0) {
      throw new Error(t('syncAdapter.common.emptyBlobDownload', { key }));
    }
    if (!blob.type || blob.type === 'application/octet-stream') {
      return new Blob([blob], { type: fallbackMime });
    }
    return blob;
  }

  /**
   * 通过标准 WebDAV PROPFIND (Depth: 1) + DOMParser 列举远端 blobs/ 目录已有文件名，支持严格增量上传
   */
  async listRemoteBlobs(): Promise<Set<string> | null> {
    const blobsDirUrl = this.buildUrl(['blobs'], true);
    let res: UnifiedHttpResponse;
    try {
      res = await this.sendRequest({
        url: blobsDirUrl,
        method: 'PROPFIND',
        headers: {
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8',
        },
        bodyText: PROPFIND_XML_BODY,
        responseType: 'text',
      });
    } catch (err) {
      if (isAndroidUnsupportedMethodError(err)) {
        return null;
      }
      throw err;
    }

    if (res.status === 404) {
      return new Set<string>();
    }
    if (res.status === 405 || res.status === 501) {
      return null;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        t('syncAdapter.webdav.testStatusError', { status: res.status }),
      );
    }

    const xmlText = res.text ?? '';
    if (!xmlText.trim()) {
      return new Set<string>();
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error(t('syncAdapter.common.invalidManifestFormat'));
    }

    const keys = new Set<string>();
    const hrefElements = doc.getElementsByTagNameNS('*', 'href');

    for (let i = 0; i < hrefElements.length; i += 1) {
      const rawHref = (hrefElements[i].textContent ?? '').trim();
      // 忽略以斜杠结尾的目录本身
      if (!rawHref || rawHref.endsWith('/')) {
        continue;
      }
      const cleanPath = rawHref.split('?')[0];
      const lastSlash = cleanPath.lastIndexOf('/');
      const encodedName = lastSlash >= 0 ? cleanPath.slice(lastSlash + 1) : cleanPath;
      if (!encodedName || encodedName === 'blobs') {
        continue;
      }
      let decodedName = encodedName;
      try {
        decodedName = decodeURIComponent(encodedName);
      } catch {
        // 保留原始名称
      }
      if (isValidBlobKey(decodedName)) {
        keys.add(decodedName);
      }
    }

    return keys;
  }

  /**
   * 探测远端指定 blob 是否已存在（当目录列表不可用时作为增量兜底）
   */
  async hasBlob(key: string): Promise<boolean> {
    if (!isValidBlobKey(key)) {
      return false;
    }
    try {
      const blobUrl = this.buildUrl(['blobs', key]);
      const res = await this.sendRequest({
        url: blobUrl,
        method: 'HEAD',
        responseType: 'text',
      });
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }
}
