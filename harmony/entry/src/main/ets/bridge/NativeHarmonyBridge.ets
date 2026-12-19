import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { promptAction, window } from '@kit.ArkUI';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { rcp } from '@kit.RemoteCommunicationKit';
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
  HarmonyFloatingBarAction,
  HarmonyHideTopBarPayload,
  HarmonyLocaleConfigPayload,
  HarmonyNotificationPayload,
  HarmonyNotificationResult,
  HarmonyPresentAlertPayload,
  HarmonySetTopBarPayload,
  HarmonyShellHost,
  HarmonyToastPayload,
  HarmonyTopBarItem,
  HarmonyTopBarMenuOption,
} from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'NativeHarmonyBridge';
const MAX_HTTP_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_HTTP_REDIRECTS = 5;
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
  finalUrl?: string;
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
  port: number;
  origin: string;
  normalizedUrl: string;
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

function utf8ByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) return '';
  let used = 0;
  let out = '';
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i);
    if (cp === undefined) break;
    const charLen = cp > 0xffff ? 2 : 1;
    const byteLen = utf8ByteLength(cp);
    if (used + byteLen > maxBytes) break;
    out += input.slice(i, i + charLen);
    used += byteLen;
    i += charLen;
  }
  return out;
}

function sanitizeFileName(rawName: string, fallback: string): string {
  const MAX_UTF8_BYTES = 200;
  const cleaned = rawName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const ext = cleaned.slice(dotIdx);
    const extBytes = truncateUtf8Bytes(ext, 32);
    const maxStemBytes = Math.max(1, MAX_UTF8_BYTES - utf8ByteLengthTotal(extBytes));
    const stem = truncateUtf8Bytes(cleaned.slice(0, dotIdx), maxStemBytes).trim();
    const combined = stem ? `${stem}${extBytes}` : fallback;
    return combined === '.' || combined === '..' ? fallback : combined;
  }
  const truncated = truncateUtf8Bytes(cleaned, MAX_UTF8_BYTES).trim();
  return !truncated || truncated === '.' || truncated === '..' ? fallback : truncated;
}

function utf8ByteLengthTotal(input: string): number {
  let used = 0;
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i);
    if (cp === undefined) break;
    used += utf8ByteLength(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return used;
}

export function sliceUint8ArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function resolveHttpMethod(rawMethod?: string): rcp.HttpMethod {
  const upper = (rawMethod ?? 'GET').trim().toUpperCase();
  switch (upper) {
    case 'GET':
    case 'HEAD':
    case 'POST':
    case 'PUT':
    case 'DELETE':
    case 'OPTIONS':
      return upper as rcp.HttpMethod;
    case 'PROPFIND':
    case 'MKCOL':
      // WebDAV 扩展方法（受服务端与运行时能力支持约束）
      return upper as rcp.HttpMethod;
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
  const parts: string[] = host.split('.');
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

/**
 * 严格解析标准点分十进制 IPv4（4 段 0..255，拒绝前导零八进制、十六进制或省略段）
 */
function parseStrictIpv4Bytes(host: string): Uint8Array | null {
  const parts: string[] = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const seg = parts[i];
    if (!/^(?:0|[1-9]\d{0,2})$/.test(seg)) {
      return null;
    }
    const val = Number.parseInt(seg, 10);
    if (Number.isNaN(val) || val < 0 || val > 255) {
      return null;
    }
    out[i] = val;
  }
  return out;
}

function isBlockedIpv4Bytes(bytes: Uint8Array): boolean {
  const o0 = bytes[0];
  const o1 = bytes[1];
  // 0.0.0.0/8（未指定/本机）、127.0.0.0/8（回环）、169.254.0.0/16（链路本地/云元数据）、224.0.0.0/4+（组播/保留）
  if (o0 === 0 || o0 === 127 || o0 >= 224) {
    return true;
  }
  if (o0 === 169 && o1 === 254) {
    return true;
  }
  return false;
}

function isRfc1918Ipv4Bytes(bytes: Uint8Array): boolean {
  const o0 = bytes[0];
  const o1 = bytes[1];
  if (o0 === 10) {
    return true;
  }
  if (o0 === 172 && o1 >= 16 && o1 <= 31) {
    return true;
  }
  if (o0 === 192 && o1 === 168) {
    return true;
  }
  return false;
}

function parseIpv6GroupList(section: string): number[] | null {
  if (section.length === 0) {
    return [];
  }
  const parts: string[] = section.split(':');
  const groups: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.includes('.')) {
      // 仅允许末尾段嵌入点分 IPv4（如 ::127.0.0.1 / ::ffff:127.0.0.1），且严格拒绝八进制/十六进制绕过
      if (i !== parts.length - 1) {
        return null;
      }
      if (isSuspiciousNumericHost(part)) {
        return null;
      }
      const v4 = parseStrictIpv4Bytes(part);
      if (v4 === null) {
        return null;
      }
      groups.push((v4[0] << 8) | v4[1]);
      groups.push((v4[2] << 8) | v4[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(part)) {
        return null;
      }
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

/**
 * 将任意合法 IPv6 字面量（含 :: 零压缩与末尾嵌入 IPv4）规范展开为 16 字节数组
 */
function parseIpv6ToBytes(host: string): Uint8Array | null {
  if (!host || host.includes('%') || host.includes('\\')) {
    return null;
  }
  const lower = host.toLowerCase();
  const doubleColonParts: string[] = lower.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  let fullGroups: number[] = [];
  if (doubleColonParts.length === 2) {
    const leftGroups = parseIpv6GroupList(doubleColonParts[0]);
    const rightGroups = parseIpv6GroupList(doubleColonParts[1]);
    if (leftGroups === null || rightGroups === null) {
      return null;
    }
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 1) {
      return null;
    }
    for (const g of leftGroups) {
      fullGroups.push(g);
    }
    for (let z = 0; z < missing; z += 1) {
      fullGroups.push(0);
    }
    for (const g of rightGroups) {
      fullGroups.push(g);
    }
  } else {
    const parsed = parseIpv6GroupList(lower);
    if (parsed === null || parsed.length !== 8) {
      return null;
    }
    fullGroups = parsed;
  }

  if (fullGroups.length !== 8) {
    return null;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (fullGroups[i] >> 8) & 0xff;
    bytes[i * 2 + 1] = fullGroups[i] & 0xff;
  }
  return bytes;
}

function extractEmbeddedIpv4FromIpv6(bytes: Uint8Array): Uint8Array | null {
  let first8Zero = true;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== 0) {
      first8Zero = false;
      break;
    }
  }
  // ::ffff:0:0/96 (IPv4-mapped)
  if (
    first8Zero &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return bytes.slice(12, 16);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (
    first8Zero &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    return bytes.slice(12, 16);
  }
  // ::0:0/96 (IPv4-compatible, 排除 :: 与 ::1)
  if (
    first8Zero &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    const isZero = bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0;
    const isOne = bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1;
    if (!isZero && !isOne) {
      return bytes.slice(12, 16);
    }
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0 &&
    bytes[8] === 0 &&
    bytes[9] === 0 &&
    bytes[10] === 0 &&
    bytes[11] === 0
  ) {
    return bytes.slice(12, 16);
  }
  return null;
}

function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  let allZeroFirst15 = true;
  for (let i = 0; i < 15; i += 1) {
    if (bytes[i] !== 0) {
      allZeroFirst15 = false;
      break;
    }
  }
  // :: (未指定) 或 ::1 (回环)
  if (allZeroFirst15 && (bytes[15] === 0 || bytes[15] === 1)) {
    return true;
  }
  // fe80::/10 (链路本地) 与 fec0::/10 (已废弃站点本地)
  if (bytes[0] === 0xfe && ((bytes[1] & 0xc0) === 0x80 || (bytes[1] & 0xc0) === 0xc0)) {
    return true;
  }
  // ff00::/8 (组播)
  if (bytes[0] === 0xff) {
    return true;
  }
  // 任意 IPv4 映射/兼容/翻译/NAT64 地址均复跑 IPv4 CIDR 拦截
  const embeddedV4 = extractEmbeddedIpv4FromIpv6(bytes);
  if (embeddedV4 !== null && isBlockedIpv4Bytes(embeddedV4)) {
    return true;
  }
  return false;
}

function parseAndValidateHttpUrl(rawUrl: string): ParsedHttpUrl {
  if (typeof rawUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error('请求地址包含非法 ASCII 控制字符');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.includes('\\')) {
    throw new Error('请求地址包含非法反斜杠字符');
  }
  const match = /^(https?):\/\/([^/?#]+)([\s\S]*)$/i.exec(trimmed);
  if (!match) {
    throw new Error('仅允许 http:// 或 https:// 协议的请求地址');
  }
  const scheme = match[1].toLowerCase() as 'http' | 'https';
  const authority = match[2];
  const rest = match[3] ?? '';
  if (authority.includes('@')) {
    throw new Error('请求地址不得内嵌账号密码');
  }

  let host = '';
  let parsedPort: number | null = null;
  let isBracketedIpv6 = false;
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    if (endBracket < 0) {
      throw new Error('无效的 IPv6 主机地址');
    }
    host = authority.slice(1, endBracket).toLowerCase();
    const afterBracket = authority.slice(endBracket + 1);
    if (afterBracket.length > 0) {
      if (!/^:\d+$/.test(afterBracket)) {
        throw new Error('请求地址端口号无效');
      }
      const portVal = Number.parseInt(afterBracket.slice(1), 10);
      if (!Number.isFinite(portVal) || portVal < 1 || portVal > 65535) {
        throw new Error('请求地址端口号超出合法范围');
      }
      parsedPort = portVal;
    }
    isBracketedIpv6 = true;
  } else {
    const colonIdx = authority.indexOf(':');
    if (colonIdx >= 0) {
      host = authority.slice(0, colonIdx).toLowerCase();
      const portStr = authority.slice(colonIdx + 1);
      if (!/^\d+$/.test(portStr)) {
        throw new Error('请求地址端口号无效');
      }
      const portVal = Number.parseInt(portStr, 10);
      if (!Number.isFinite(portVal) || portVal < 1 || portVal > 65535) {
        throw new Error('请求地址端口号超出合法范围');
      }
      parsedPort = portVal;
    } else {
      host = authority.toLowerCase();
    }
  }
  // 去除末尾 FQDN 点号（防 localhost. / 127.0.0.1. 绕过）
  host = host.replace(/\.+$/, '');
  if (!host || host.includes('\\')) {
    throw new Error('请求地址缺少有效主机名');
  }

  const defaultPort = scheme === 'https' ? 443 : 80;
  const effectivePort = parsedPort ?? defaultPort;
  const hostLiteral = isBracketedIpv6 ? `[${host}]` : host;
  const portSuffix = effectivePort === defaultPort ? '' : `:${effectivePort}`;
  const origin = `${scheme}://${hostLiteral}${portSuffix}`;
  const normalizedUrl = `${origin}${rest}`;

  if (isBracketedIpv6 || host.includes(':')) {
    const v6Bytes = parseIpv6ToBytes(host);
    if (v6Bytes === null || isBlockedIpv6Bytes(v6Bytes)) {
      throw new Error('已拦截访问非法或本机/链路本地 IPv6 地址的请求');
    }
    return { scheme, host, port: effectivePort, origin, normalizedUrl };
  }

  // 禁止回环域名、非标准进制 IPv4 绕过与回环/未指定/链路本地/云元数据 IPv4
  if (host === 'localhost' || host.endsWith('.localhost') || isSuspiciousNumericHost(host)) {
    throw new Error('已拦截访问本机回环或非标准数字主机地址的请求');
  }
  const v4Bytes = parseStrictIpv4Bytes(host);
  if (v4Bytes !== null && isBlockedIpv4Bytes(v4Bytes)) {
    throw new Error('已拦截访问本机回环、链路本地或保留网段地址的请求');
  }

  return { scheme, host, port: effectivePort, origin, normalizedUrl };
}

function resolveRedirectUrl(base: ParsedHttpUrl, location: string): string {
  if (typeof location !== 'string' || /[\u0000-\u001f\u007f]/.test(location)) {
    throw new Error('重定向响应包含非法 ASCII 控制字符');
  }
  const loc = location.trim();
  if (!loc) {
    throw new Error('重定向响应缺少目标地址');
  }
  if (/^https?:\/\//i.test(loc)) {
    return loc;
  }
  if (loc.startsWith('//')) {
    return `${base.scheme}:${loc}`;
  }
  const tail = base.normalizedUrl.slice(base.origin.length);
  const hashIdx = tail.indexOf('#');
  const tailNoHash = hashIdx >= 0 ? tail.slice(0, hashIdx) : tail;
  const queryIdx = tailNoHash.indexOf('?');
  const basePath = queryIdx >= 0 ? tailNoHash.slice(0, queryIdx) : tailNoHash;
  if (loc.startsWith('/')) {
    return `${base.origin}${loc}`;
  }
  if (loc.startsWith('?')) {
    return `${base.origin}${basePath || '/'}${loc}`;
  }
  if (loc.startsWith('#')) {
    return `${base.origin}${tailNoHash || '/'}${loc}`;
  }
  const normalizedPath = basePath || '/';
  const lastSlash = normalizedPath.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash + 1) : '/';
  return `${base.origin}${dir}${loc}`;
}

function sanitizeStringHeaders(rawHeaders?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return out;
  }
  const keys = Object.keys(rawHeaders);
  for (const key of keys) {
    const val = rawHeaders[key];
    if (typeof key === 'string' && typeof val === 'string') {
      out[key] = val;
    }
  }
  return out;
}

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie') {
      continue;
    }
    out[key] = headers[key];
  }
  return out;
}

function stripBodyRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === 'content-length' || lower === 'content-type') {
      continue;
    }
    out[key] = headers[key];
  }
  return out;
}

function getHeaderCaseInsensitive(headers: Record<string, string>, targetKey: string): string | null {
  const targetLower = targetKey.toLowerCase();
  const keys = Object.keys(headers);
  for (const key of keys) {
    if (key.toLowerCase() === targetLower) {
      return headers[key];
    }
  }
  return null;
}

function toRcpRequestHeaders(headers: Record<string, string>): rcp.RequestHeaders {
  const out: Record<string, string | string[] | undefined> = {};
  const keys = Object.keys(headers);
  for (const key of keys) {
    out[key] = headers[key];
  }
  return out as rcp.RequestHeaders;
}

function isRfc1918OrPrivateHost(host: string): boolean {
  const v4Bytes = parseStrictIpv4Bytes(host);
  if (v4Bytes !== null) {
    return isRfc1918Ipv4Bytes(v4Bytes);
  }
  if (host.includes(':')) {
    const v6Bytes = parseIpv6ToBytes(host);
    if (v6Bytes === null) {
      return false;
    }
    // fc00::/7 (IPv6 ULA 私有地址)
    if ((v6Bytes[0] & 0xfe) === 0xfc) {
      return true;
    }
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(v6Bytes);
    if (embeddedV4 !== null) {
      return isRfc1918Ipv4Bytes(embeddedV4);
    }
  }
  return false;
}

function sanitizeMenuOptions(raw: HarmonyTopBarMenuOption[] | undefined): HarmonyTopBarMenuOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyTopBarMenuOption[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_MENU_OPTIONS; i += 1) {
    const opt = raw[i];
    if (!opt || typeof opt !== 'object') {
      continue;
    }
    const id = clampText(opt.id, 80);
    const title = clampText(opt.title, MAX_TITLE_LEN);
    if (!id || !title) {
      continue;
    }
    const clean: HarmonyTopBarMenuOption = {
      id,
      title,
      icon: opt.icon !== undefined ? clampText(opt.icon, 64) : undefined,
      checked: opt.checked === true,
      destructive: opt.destructive === true,
      dividerBefore: opt.dividerBefore === true,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeTopBarItems(raw: HarmonyTopBarItem[] | undefined): HarmonyTopBarItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyTopBarItem[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_TOP_BAR_ITEMS; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    const id = clampText(item.id, 80);
    if (!id) {
      continue;
    }
    const clean: HarmonyTopBarItem = {
      id,
      title: item.title !== undefined ? clampText(item.title, MAX_TITLE_LEN) : undefined,
      icon: item.icon !== undefined ? clampText(item.icon, 64) : undefined,
      role: item.role,
      disabled: item.disabled === true,
      loading: item.loading === true,
      menu: Array.isArray(item.menu) ? sanitizeMenuOptions(item.menu) : undefined,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeFloatingActions(raw: HarmonyFloatingBarAction[] | undefined): HarmonyFloatingBarAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyFloatingBarAction[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_ACTION_BAR_ACTIONS; i += 1) {
    const act = raw[i];
    if (!act || typeof act !== 'object') {
      continue;
    }
    const id = clampText(act.id, 80);
    const title = clampText(act.title, 80);
    if (!id || !title) {
      continue;
    }
    const clean: HarmonyFloatingBarAction = {
      id,
      title,
      icon: act.icon !== undefined ? clampText(act.icon, 64) : undefined,
      role: act.role,
      disabled: act.disabled === true,
      loading: act.loading === true,
    };
    out.push(clean);
  }
  return out;
}

function sanitizeAlertActions(raw: HarmonyAlertAction[] | undefined, maxCount: number): HarmonyAlertAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: HarmonyAlertAction[] = [];
  for (let i = 0; i < raw.length && out.length < maxCount; i += 1) {
    const act = raw[i];
    if (!act || typeof act !== 'object') {
      continue;
    }
    const id = clampText(act.id, 80);
    if (!id) {
      continue;
    }
    const clean: HarmonyAlertAction = {
      id,
      title: clampText(act.title, 80),
      style: act.style,
    };
    out.push(clean);
  }
  return out;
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
      payload.leftItems = sanitizeTopBarItems(payload.leftItems);
    }
    if (Array.isArray(payload.rightItems)) {
      payload.rightItems = sanitizeTopBarItems(payload.rightItems);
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
      payload.actions = sanitizeFloatingActions(payload.actions);
    }
    if (Array.isArray(payload.subtitleMenu)) {
      payload.subtitleMenu = sanitizeMenuOptions(payload.subtitleMenu);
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

    const sanitizedActions = sanitizeAlertActions(payload.actions, MAX_ALERT_ACTIONS);
    const rawActions: HarmonyAlertAction[] =
      sanitizedActions.length > 0
        ? sanitizedActions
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

    const rawActions: HarmonyAlertAction[] = sanitizeAlertActions(
      payload.actions,
      MAX_ALERT_ACTIONS + 2,
    );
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

    let session: rcp.Session | null = null;
    try {
      session = rcp.createSession();
      let currentUrl = req.url;
      let currentMethod: rcp.HttpMethod = resolveHttpMethod(req.method);
      let currentHeaders = sanitizeStringHeaders(req.headers);

      const wantBinary = req.responseType === 'blob';
      let currentBody: string | ArrayBuffer | undefined = undefined;
      if (req.body !== undefined) {
        if (req.isBase64Body) {
          currentBody = sliceUint8ArrayBuffer(this.base64Helper.decodeSync(req.body));
        } else {
          currentBody = req.body;
        }
      }

      const connectTimeoutMs = clampTimeout(req.connectTimeout, 20000, 1000, 60000);
      const readTimeoutMs = clampTimeout(req.readTimeout, 60000, 1000, 180000);

      for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
        const parsedUrl = parseAndValidateHttpUrl(currentUrl);
        if (
          parsedUrl.scheme === 'http' &&
          hasAuthorizationHeader(currentHeaders) &&
          !isRfc1918OrPrivateHost(parsedUrl.host)
        ) {
          throw new Error('禁止通过明文 http:// 向公网主机发送 Authorization 凭据');
        }

        const transferCfg: rcp.TransferConfiguration = {
          autoRedirect: false,
          timeout: {
            connectMs: connectTimeoutMs,
            transferMs: readTimeoutMs,
          },
        };
        const reqCfg: rcp.Configuration = {
          transfer: transferCfg,
        };
        const rcpReq = new rcp.Request(
          parsedUrl.normalizedUrl,
          currentMethod,
          toRcpRequestHeaders(currentHeaders),
          currentBody,
          undefined,
          undefined,
          reqCfg,
        );

        const resp = await session.fetch(rcpReq);
        const headerMap: Record<string, string> = {};
        if (resp.headers && typeof resp.headers === 'object') {
          const respHeaders = resp.headers as Record<string, string | string[] | undefined>;
          const headerKeys = Object.keys(respHeaders);
          for (const key of headerKeys) {
            const val = respHeaders[key];
            if (Array.isArray(val)) {
              headerMap[key] = val.join(', ');
            } else if (val !== undefined) {
              headerMap[key] = String(val);
            }
          }
        }

        const statusCode = resp.statusCode;
        const isRedirect =
          statusCode === 301 ||
          statusCode === 302 ||
          statusCode === 303 ||
          statusCode === 307 ||
          statusCode === 308;
        const locationHeader = isRedirect
          ? getHeaderCaseInsensitive(headerMap, 'location')
          : null;

        if (isRedirect && locationHeader !== null && locationHeader.trim().length > 0) {
          if (hop >= MAX_HTTP_REDIRECTS) {
            throw new Error('HTTP 重定向次数超过上限');
          }
          const nextRawUrl = resolveRedirectUrl(parsedUrl, locationHeader);
          const nextParsed = parseAndValidateHttpUrl(nextRawUrl);
          if (
            nextParsed.origin !== parsedUrl.origin ||
            (parsedUrl.scheme === 'https' && nextParsed.scheme === 'http')
          ) {
            currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
          }
          if (
            (statusCode === 303 && currentMethod !== 'HEAD') ||
            ((statusCode === 301 || statusCode === 302) && currentMethod === 'POST')
          ) {
            currentMethod = 'GET';
            currentBody = undefined;
            currentHeaders = stripBodyRedirectHeaders(currentHeaders);
          }
          currentUrl = nextParsed.normalizedUrl;
          continue;
        }

        if (resp.body && resp.body.byteLength > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error('HTTP 响应体积超过 20 MB 安全上限');
        }

        let dataStr = '';
        if (wantBinary) {
          if (resp.body && resp.body.byteLength > 0) {
            dataStr = this.base64Helper.encodeToStringSync(new Uint8Array(resp.body));
          }
        } else {
          const textVal = resp.toString();
          dataStr = textVal !== null ? textVal : '';
        }

        const okRes: NativeHttpResponse = {
          ok: true,
          status: statusCode,
          headers: headerMap,
          data: dataStr,
          isBase64: wantBinary,
          finalUrl: parsedUrl.normalizedUrl,
        };
        return JSON.stringify(okRes);
      }

      throw new Error('HTTP 重定向次数超过上限');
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
      if (session !== null) {
        try {
          session.close();
        } catch (_e) {
          // 忽略会话关闭异常
        }
      }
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

  /**
   * 鸿蒙端高分 OCR 坐标骨架入口：
   * 当前 CI 使用的 HarmonyOS API 14 SDK 未稳定暴露带逐行/逐词 boundingBox 的 @kit.CoreVisionKit 类型声明，
   * 故返回标准降级对象以避免引入 ArkTS 编译错误。
   */
  public recognizeTextLayout(_payloadJson?: string): string {
    return JSON.stringify({
      supported: false,
      engine: 'none',
      elapsedMs: 0,
      lines: [],
    });
  }
}
