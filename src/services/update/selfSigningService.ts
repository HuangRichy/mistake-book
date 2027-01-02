import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { isNativeIOSPlatform } from 'native-ios-kit';
import {
  harmonyHttpRequest,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';
import {
  clearInstalledThirdPartyAppCacheRecord,
  DEFAULT_SELF_SIGNING_CONFIG,
  getInstalledThirdPartyApps,
  getSelfSigningConfig,
  getUpdateChannel,
  removeInstalledThirdPartyAppRecord,
  saveSelfSigningConfig,
  saveUpdateChannel,
  upsertInstalledThirdPartyApp,
} from '../../db';
import type {
  InstalledThirdPartyAppRecord,
  SelfSigningConfig,
  UpdateChannel,
} from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import { t } from '../../i18n';
import {
  compareSemVer,
  getCurrentAppVersion,
  isNewerVersion as isNewerSemVer,
  isPrereleaseVersion,
  normalizeVersionTag,
  parseSemVer,
  resolveEffectiveInstalledVersion,
  selectBestReleaseForChannel,
} from './versionCompare';
import {
  checkNativeLoopbackAndPairing,
  clearNativePreparedPackage,
  deleteNativeCachedThirdPartyIpa,
  discardNativeStagedIpa,
  getNativeSigningStatus,
  importNativePairingFile,
  installNativeLocalIpa,
  installNativePreparedPackage,
  pickNativeLocalIpa,
  prepareNativeRenewalOrUpdate,
  renewNativeCachedThirdPartyApp,
  resetNativeAnisetteCache,
  scheduleNativeExpiryReminder,
  signInNativeAppleAccount,
  signOutNativeAppleAccount,
  submitNative2FA,
  subscribeSelfSigningProgress,
  type AppleAccountResult,
  type AppleSignInOptions,
  type ImportPairingFileOptions,
  type ImportPairingFileResult,
  type InstallLocalIpaResult,
  type LoopbackCheckResult,
  type PickLocalIpaResult,
  type PreparedPackageInfo,
  type SelfSigningProgressEvent,
  type SigningStatusResult,
  type Submit2FAOptions,
  type ThirdPartyInstalledOutcome,
} from '../../utils/nativeIOSKit';
import {
  GITHUB_REPO,
  isOfficialGitHubReleasePageUrl,
  isOfficialGitHubUrl,
  isSafePathSegment,
} from './githubUrlGuards';

export {
  GITHUB_REPO,
  isOfficialGitHubReleasePageUrl,
  isOfficialGitHubUrl,
};
export const DEFAULT_IPA_ASSET_NAME = 'MistakeBook-unsigned.ipa';
export const AUTO_RENEW_LEAD_SECONDS = 3 * 24 * 3600; // 到期前 3 天自动准备续签
export const EXPIRY_URGENT_SECONDS = 24 * 3600; // 不足 24 小时标红提示

const RELEASE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分钟缓存
const RELEASE_CACHE_STORAGE_KEY = 'mistake_book_release_cache_v2';
const AUTO_PREPARE_COOLDOWN_MS = 15 * 60 * 1000; // 后台静默失败退避 15 分钟，避免高频打苹果接口

export type UpdatePlatform = 'ios' | 'android' | 'harmonyos' | 'web';

export interface FetchReleaseOptions {
  channel?: UpdateChannel;
  platform?: UpdatePlatform;
}

export type SigningActiveTask =
  | 'none'
  | 'prepare_update'
  | 'prepare_renew'
  | 'install'
  | 'local_ipa'
  | 'renew_third_party';

export interface SigningRuntimeSnapshot {
  activeTask: SigningActiveTask;
  renewingAppId: string | null;
  progress: SelfSigningProgressEvent | null;
}

export interface AppReleaseInfo {
  tag: string;
  version: string;
  name: string;
  assetName: string;
  downloadUrl: string;
  releaseUrl: string;
  size: number;
  publishedAt: string;
  sha256: string | null;
  sha256Official: boolean;
  sha256SumsUrl: string | null;
  checkedAt: number;
  isPrerelease: boolean;
  channel: UpdateChannel;
  notes?: string;
}

interface ReleaseCacheEntry {
  cacheKey: string;
  fetchedAt: number;
  info: AppReleaseInfo;
}

interface GhAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}

interface GhRelease {
  tag_name?: string;
  name?: string | null;
  body?: string | null;
  published_at?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GhAsset[];
}

let memoryReleaseCache: ReleaseCacheEntry | null = null;
let autoPrepareInFlight: Promise<PreparedPackageInfo | null> | null = null;
let lastAutoPrepareAttemptAt = 0;

// 模块级共享运行态：退出并重进设置子页时保留进度与互斥态，且静默预签不会污染前景进度条
let signingRuntime: SigningRuntimeSnapshot = {
  activeTask: 'none',
  renewingAppId: null,
  progress: null,
};
const signingRuntimeListeners = new Set<() => void>();
let progressBridgeBound = false;

function emitSigningRuntime(): void {
  signingRuntimeListeners.forEach((listener) => listener());
}

function ensureProgressBridgeBound(): void {
  if (progressBridgeBound || !isNativeIOSPlatform()) return;
  progressBridgeBound = true;
  subscribeSelfSigningProgress((ev) => {
    // 仅在存在前台显式任务时接收进度，防止后台静默预签残留进度条
    if (signingRuntime.activeTask === 'none') return;
    signingRuntime = {
      ...signingRuntime,
      progress: ev,
    };
    emitSigningRuntime();
  });
}

export function getSigningRuntimeSnapshot(): SigningRuntimeSnapshot {
  return signingRuntime;
}

export function subscribeSigningRuntime(listener: () => void): () => void {
  ensureProgressBridgeBound();
  signingRuntimeListeners.add(listener);
  return () => {
    signingRuntimeListeners.delete(listener);
  };
}

export function setSigningRuntime(
  patch: Partial<SigningRuntimeSnapshot>,
): void {
  ensureProgressBridgeBound();
  signingRuntime = {
    ...signingRuntime,
    ...patch,
  };
  emitSigningRuntime();
}

export {
  compareSemVer,
  getCurrentAppVersion,
  isPrereleaseVersion,
  normalizeVersionTag,
  resolveEffectiveInstalledVersion,
};

/**
 * 比较两个语义化版本号（完整 SemVer 2.0，含预发布版本排序）：a > b 返回正数，a < b 返回负数，相等返回 0
 */
export function compareVersions(a: string, b: string): number {
  return compareSemVer(a, b);
}

export function isNewerVersion(currentVersion: string, latestTagOrVersion: string): boolean {
  const cur = normalizeVersionTag(currentVersion);
  const lat = normalizeVersionTag(latestTagOrVersion);
  if (!lat || !cur || cur === 'web' || cur === '0.0.0') {
    return Boolean(lat && cur !== lat);
  }
  return isNewerSemVer(cur, lat);
}

export function validateHttpsMirrorUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: t('signingService.mirrorHttpsOnly') };
    }
    if (!parsed.hostname) {
      return { ok: false, error: t('signingService.mirrorNoHost') };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: t('signingService.mirrorNoAuth') };
    }
    if (parsed.search || parsed.hash) {
      return { ok: false, error: t('signingService.mirrorNoQuery') };
    }
    return { ok: true, value: trimmed };
  } catch {
    return { ok: false, error: t('signingService.mirrorInvalid') };
  }
}

export function validateAnisetteUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: DEFAULT_SELF_SIGNING_CONFIG.anisetteUrl };
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return { ok: false, error: t('signingService.anisetteNoHost') };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: t('signingService.anisetteNoAuth') };
    }
    const isLocal =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
      return { ok: true, value: trimmed.replace(/\/+$/, '') };
    }
    return {
      ok: false,
      error: t('signingService.anisetteHttpsOnly'),
    };
  } catch {
    return { ok: false, error: t('signingService.anisetteInvalid') };
  }
}

export function validateLoopbackIp(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: DEFAULT_SELF_SIGNING_CONFIG.loopbackIp };
  }
  const ipv4Re = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  if (ipv4Re.test(trimmed)) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: t('signingService.loopbackInvalid') };
}

function applyMirrorPrefix(url: string, mirror: string): string {
  const trimmed = mirror.trim();
  if (!trimmed) return url;
  return trimmed.endsWith('/') ? `${trimmed}${url}` : `${trimmed}/${url}`;
}

function parseSha256Hex(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^sha256:/i, '').trim();
  return /^[0-9a-f]{64}$/i.test(cleaned) ? cleaned.toLowerCase() : null;
}

function parseSha256Sums(body: string, targetAsset: string): string | null {
  const lowerTarget = targetAsset.toLowerCase();
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const hash = parseSha256Hex(parts[0]);
    if (!hash) continue;
    const rawFile = parts[1].replace(/^\*/, '');
    const baseName = rawFile.split(/[\\/]/).pop() ?? rawFile;
    if (baseName.toLowerCase() === lowerTarget) {
      return hash;
    }
  }
  return null;
}

interface HttpTextResult {
  ok: boolean;
  status: number;
  text: string;
  data?: unknown;
  finalUrl?: string;
}

async function httpGetText(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15000,
): Promise<HttpTextResult> {
  // 原生鸿蒙端通过 @kit.NetworkKit 绕过 WebView 跨域限制
  if (isNativeHarmonyPlatform()) {
    const res = await harmonyHttpRequest({
      method: 'GET',
      url,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: res.data ?? '',
      finalUrl: typeof res.finalUrl === 'string' && res.finalUrl ? res.finalUrl : url,
    };
  }

  // 原生端显式使用 CapacitorHttp 绕过 WKWebView 跨域限制并正确跟随 302 重定向
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.request({
      method: 'GET',
      url,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
    });
    let text = '';
    if (typeof res.data === 'string') {
      text = res.data;
    } else if (res.data !== null && res.data !== undefined) {
      try {
        text = JSON.stringify(res.data);
      } catch {
        text = '';
      }
    }
    const status = typeof res.status === 'number' ? res.status : 0;
    return {
      ok: status >= 200 && status < 300,
      status,
      text,
      data: res.data,
      finalUrl: typeof res.url === 'string' && res.url ? res.url : url,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers,
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await resp.text();
    return {
      ok: resp.ok,
      status: resp.status,
      text,
      finalUrl: resp.url || url,
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonFromHttpResult(resp: HttpTextResult): unknown {
  if (resp.data !== undefined && resp.data !== null && typeof resp.data === 'object') {
    return resp.data;
  }
  return JSON.parse(resp.text) as unknown;
}

function summarizeReleaseFetchError(err: unknown): string {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const lower = msg.toLowerCase();
  if (lower.includes('403') || lower.includes('429') || lower.includes('限流')) {
    return t('signingService.errRateLimit', { status: lower.includes('429') ? 429 : 403 });
  }
  if (
    lower.includes('abort') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('超时')
  ) {
    return t('signingService.errTimeout');
  }
  if (lower.includes('json') || lower.includes('syntax') || lower.includes('解析')) {
    return t('signingService.errParse');
  }
  const httpMatch = msg.match(/HTTP\s*(\d{3})/i);
  if (httpMatch) {
    return `HTTP ${httpMatch[1]}`;
  }
  return t('signingService.errNetwork');
}

function isAllowedOfficialShaSumsFinalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.port !== '') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host.endsWith('.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

/**
 * 严格仅从 GitHub 官方域拉取 SHA256SUMS.txt，绝不信任第三方镜像提供的哈希值；
 * 原生端经 CapacitorHttp 自动跟随 302 重定向到 objects.githubusercontent.com。
 */
async function fetchOfficialSha256FromSums(sumsUrl: string, assetName: string): Promise<string | null> {
  if (!isOfficialGitHubUrl(sumsUrl)) return null;
  try {
    const resp = await httpGetText(sumsUrl, {}, 12000);
    if (!resp.ok) return null;
    if (resp.finalUrl && !isAllowedOfficialShaSumsFinalUrl(resp.finalUrl)) {
      return null;
    }
    return parseSha256Sums(resp.text, assetName);
  } catch {
    return null;
  }
}

function extractTagFromReleaseUrl(raw: string): string | null {
  const marker = '/releases/tag/';
  const idx = raw.indexOf(marker);
  if (idx < 0) return null;
  const tail = raw.slice(idx + marker.length);
  const tag = tail.split(/[?#/'"<>]/)[0]?.trim() ?? '';
  if (!tag || tag.length > 64 || tag.startsWith('setup-v') || !isSafePathSegment(tag)) {
    return null;
  }
  return tag;
}

function extractAllAppTagsFromAtom(xml: string): string[] {
  const marker = '/releases/tag/';
  const tags: string[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (true) {
    const pos = xml.indexOf(marker, offset);
    if (pos < 0) break;
    const tag = extractTagFromReleaseUrl(xml.slice(pos));
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
    offset = pos + marker.length;
  }
  return tags;
}

export function isCapacitorAndroidApkAssetName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower.endsWith('.apk')) return false;
  if (/(^|[-_])android[-_]native([-_.]|$)/i.test(lower)) return false;
  if (/(^|[-_])native([-_.]|$)/i.test(lower)) return false;
  return true;
}

export function selectPlatformAssetFromList(
  assets: readonly GhAsset[],
  platform: UpdatePlatform,
): GhAsset | null {
  const validAssets = assets.filter(
    (a): a is GhAsset & { name: string } =>
      typeof a?.name === 'string' && isSafePathSegment(a.name),
  );
  if (platform === 'ios') {
    return (
      validAssets.find((a) => a.name.toLowerCase() === DEFAULT_IPA_ASSET_NAME.toLowerCase()) ??
      validAssets.find((a) => a.name.toLowerCase().endsWith('.ipa')) ??
      null
    );
  }
  if (platform === 'android') {
    const capApks = validAssets.filter((a) => isCapacitorAndroidApkAssetName(a.name));
    return (
      capApks.find((a) => /^mistakebook-.*-android\.apk$/i.test(a.name)) ??
      capApks.find((a) => /-android\.apk$/i.test(a.name)) ??
      capApks[0] ??
      null
    );
  }
  if (platform === 'harmonyos') {
    return validAssets.find((a) => a.name.toLowerCase().endsWith('.hap')) ?? null;
  }
  // Web：匹配任意主流安装包资产即可
  return (
    validAssets.find((a) => /\.(ipa|apk|hap|dmg|exe)$/i.test(a.name)) ??
    validAssets[0] ??
    null
  );
}

function extractPlatformAssetFromExpandedHtml(
  html: string,
  tag: string,
  platform: UpdatePlatform,
): string | null {
  const prefix = `/releases/download/${tag}/`;
  let offset = 0;
  const candidates: string[] = [];
  while (true) {
    const pos = html.indexOf(prefix, offset);
    if (pos < 0) break;
    const start = pos + prefix.length;
    const tail = html.slice(start);
    const name = tail.split(/["'?#<>\s]/)[0]?.trim() ?? '';
    if (name && isSafePathSegment(name)) {
      candidates.push(name);
    }
    offset = start;
  }
  const matched = selectPlatformAssetFromList(
    candidates.map((name) => ({ name })),
    platform,
  );
  return matched?.name ?? null;
}

function isValidCachedReleaseInfo(
  info: unknown,
  expectedChannel?: UpdateChannel,
): info is AppReleaseInfo {
  if (!info || typeof info !== 'object') return false;
  const rec = info as Partial<AppReleaseInfo>;
  if (
    typeof rec.tag !== 'string' ||
    !isSafePathSegment(rec.tag) ||
    rec.tag.startsWith('setup-v')
  ) {
    return false;
  }
  if (typeof rec.assetName !== 'string' || !isSafePathSegment(rec.assetName)) {
    return false;
  }
  if (typeof rec.downloadUrl !== 'string' || !isOfficialGitHubUrl(rec.downloadUrl)) {
    return false;
  }
  if (typeof rec.releaseUrl !== 'string' || !isOfficialGitHubReleasePageUrl(rec.releaseUrl)) {
    return false;
  }
  if (typeof rec.isPrerelease !== 'boolean') {
    return false;
  }
  if (rec.channel !== 'stable' && rec.channel !== 'snapshot') {
    return false;
  }
  if (
    (expectedChannel === 'stable' || rec.channel === 'stable') &&
    (rec.isPrerelease || isPrereleaseVersion(rec.tag))
  ) {
    return false;
  }
  if (expectedChannel && rec.channel !== expectedChannel) {
    return false;
  }
  if (rec.sha256SumsUrl !== null && rec.sha256SumsUrl !== undefined) {
    if (typeof rec.sha256SumsUrl !== 'string' || !isOfficialGitHubUrl(rec.sha256SumsUrl)) {
      return false;
    }
  }
  if (rec.sha256 !== null && rec.sha256 !== undefined) {
    if (typeof rec.sha256 !== 'string' || !parseSha256Hex(rec.sha256)) {
      return false;
    }
  }
  if (rec.sha256Official && !rec.sha256) {
    return false;
  }
  return true;
}

function readCachedRelease(cacheKey: string, expectedChannel?: UpdateChannel): AppReleaseInfo | null {
  const now = Date.now();
  if (
    memoryReleaseCache &&
    memoryReleaseCache.cacheKey === cacheKey &&
    now - memoryReleaseCache.fetchedAt < RELEASE_CACHE_TTL_MS &&
    isValidCachedReleaseInfo(memoryReleaseCache.info, expectedChannel)
  ) {
    return memoryReleaseCache.info;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(RELEASE_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ReleaseCacheEntry>;
        if (
          parsed.cacheKey === cacheKey &&
          typeof parsed.fetchedAt === 'number' &&
          now - parsed.fetchedAt < RELEASE_CACHE_TTL_MS &&
          isValidCachedReleaseInfo(parsed.info, expectedChannel)
        ) {
          memoryReleaseCache = parsed as ReleaseCacheEntry;
          return parsed.info;
        }
        if (parsed.info && !isValidCachedReleaseInfo(parsed.info, expectedChannel)) {
          window.localStorage.removeItem(RELEASE_CACHE_STORAGE_KEY);
        }
      }
    }
  } catch {
    // 忽略缓存读取异常
  }
  return null;
}

function writeCachedRelease(cacheKey: string, info: AppReleaseInfo): void {
  const entry: ReleaseCacheEntry = {
    cacheKey,
    fetchedAt: Date.now(),
    info,
  };
  memoryReleaseCache = entry;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(RELEASE_CACHE_STORAGE_KEY, JSON.stringify(entry));
    }
  } catch {
    // 忽略存储配额受限
  }
}

export function invalidateReleaseCache(): void {
  memoryReleaseCache = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(RELEASE_CACHE_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

async function buildReleaseInfoFromTag(
  tag: string,
  mirrorKey: string,
  channel: UpdateChannel,
  platform: UpdatePlatform,
): Promise<AppReleaseInfo | null> {
  let assetName: string | null = null;
  const expandedDirectUrl = `https://github.com/${GITHUB_REPO}/releases/expanded_assets/${tag}`;
  const expandedCandidates = mirrorKey
    ? [applyMirrorPrefix(expandedDirectUrl, mirrorKey), expandedDirectUrl]
    : [expandedDirectUrl];

  for (const expUrl of expandedCandidates) {
    try {
      const expResp = await httpGetText(expUrl, {}, 10000);
      if (expResp.ok) {
        const found = extractPlatformAssetFromExpandedHtml(expResp.text, tag, platform);
        if (found) {
          assetName = found;
          break;
        }
      }
    } catch {
      // 忽略并尝试下一个候选
    }
  }
  // 严禁对非 iOS 或缺失产物的 Release 盲目回退到 .ipa
  if (!assetName) {
    return null;
  }

  const downloadUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${assetName}`;
  const releaseUrl = `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`;
  const sumsUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/SHA256SUMS.txt`;
  // 即使版本发现走镜像或网页降级，SHA-256 仍严格只从 GitHub 官方源直连拉取
  const officialSha = await fetchOfficialSha256FromSums(sumsUrl, assetName);

  return {
    tag,
    version: normalizeVersionTag(tag),
    name: `MistakeBook ${tag}`,
    assetName,
    downloadUrl,
    releaseUrl,
    size: 0,
    publishedAt: '',
    sha256: officialSha,
    sha256Official: officialSha !== null,
    sha256SumsUrl: sumsUrl,
    checkedAt: Date.now(),
    isPrerelease: isPrereleaseVersion(tag),
    channel,
  };
}

async function discoverReleaseViaAtom(
  mirrorKey: string,
  channel: UpdateChannel,
  platform: UpdatePlatform,
): Promise<AppReleaseInfo | null> {
  const directAtomUrl = `https://github.com/${GITHUB_REPO}/releases.atom`;
  const candidates = mirrorKey
    ? [directAtomUrl, applyMirrorPrefix(directAtomUrl, mirrorKey)]
    : [directAtomUrl];

  for (const atomUrl of candidates) {
    try {
      const resp = await httpGetText(
        atomUrl,
        { Accept: 'application/atom+xml,application/xml,text/xml' },
        12000,
      );
      if (!resp.ok) continue;
      const validTags = extractAllAppTagsFromAtom(resp.text)
        .filter((tag) => parseSemVer(tag) !== null)
        .filter((tag) => (channel === 'stable' ? !isPrereleaseVersion(tag) : true))
        .sort((a, b) => compareSemVer(b, a));
      const seen = new Set<string>();
      let tried = 0;
      for (const tag of validTags) {
        if (seen.has(tag)) continue;
        seen.add(tag);
        if (tried >= 8) break;
        tried += 1;
        const built = await buildReleaseInfoFromTag(tag, mirrorKey, channel, platform);
        if (built) return built;
      }
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

async function discoverReleaseViaLatestRedirect(
  mirrorKey: string,
  channel: UpdateChannel,
  platform: UpdatePlatform,
): Promise<AppReleaseInfo | null> {
  const directLatestUrl = `https://github.com/${GITHUB_REPO}/releases/latest`;
  const candidates = mirrorKey
    ? [directLatestUrl, applyMirrorPrefix(directLatestUrl, mirrorKey)]
    : [directLatestUrl];

  for (const latestUrl of candidates) {
    try {
      const resp = await httpGetText(latestUrl, { Accept: 'text/html' }, 12000);
      if (!resp.ok) continue;
      const tag =
        (resp.finalUrl ? extractTagFromReleaseUrl(resp.finalUrl) : null) ??
        extractAllAppTagsFromAtom(resp.text).find((tItem) =>
          channel === 'stable' ? !isPrereleaseVersion(tItem) : true,
        ) ??
        null;
      if (!tag) continue;
      if (channel === 'stable' && isPrereleaseVersion(tag)) continue;
      const built = await buildReleaseInfoFromTag(tag, mirrorKey, channel, platform);
      if (built) return built;
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

/**
 * 按当前/指定更新通道检查 GitHub Releases 最新版本：
 * - `stable` 通道：仅检索非 draft 且非 prerelease 的正式版，完全忽略快照/预发布版；列表未命中时回退查询 `/releases/latest`；
 * - `snapshot` 通道：拉取 `/releases?per_page=100`（过滤 draft），按完整 SemVer 2.0 规则统一比较正式版与快照版，
 *   选出版本号最高且包含当前平台有效安装包资产（iOS `.ipa` / Android `.apk` / HarmonyOS `.hap`）的 Release；
 * - 当 api.github.com 限流 (403/429) 或超时时，自动无缝降级到 releases.atom 与 releases/latest 重定向解析；
 * - 强制仅采信官方 API digest 或直连 GitHub 官方 SHA256SUMS.txt；
 * - 内置 10 分钟缓存（按 channel|platform|mirror 分桶）并在读取时重校验官方域、通道一致性与哈希格式。
 */
export async function fetchLatestAppRelease(
  mirrorUrl?: string,
  forceRefresh = false,
  options?: FetchReleaseOptions,
): Promise<AppReleaseInfo> {
  const mirrorCheck = validateHttpsMirrorUrl(mirrorUrl ?? '');
  const mirrorKey = mirrorCheck.ok ? mirrorCheck.value : '';
  const channel: UpdateChannel = options?.channel ?? (await getUpdateChannel());
  const platform: UpdatePlatform = options?.platform ?? 'ios';
  const cacheKey = `${channel}|${platform}|${mirrorKey}`;

  if (!forceRefresh) {
    const cached = readCachedRelease(cacheKey, channel);
    if (cached) return cached;
  }

  const officialApiUrl = `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100`;
  const candidates: Array<{ url: string; official: boolean }> = [
    { url: officialApiUrl, official: true },
  ];
  if (mirrorKey) {
    const mirroredApi = applyMirrorPrefix(officialApiUrl, mirrorKey);
    if (mirroredApi !== officialApiUrl) {
      candidates.push({ url: mirroredApi, official: false });
    }
  }

  let releases: GhRelease[] | null = null;
  let fromOfficialApi = false;
  let lastError = '';
  let shortReason = '';

  for (const candidate of candidates) {
    try {
      const resp = await httpGetText(
        candidate.url,
        { Accept: 'application/vnd.github+json' },
        15000,
      );
      if (resp.status === 403 || resp.status === 429) {
        shortReason = `API 限流 (${resp.status})`;
        lastError = `GitHub 匿名查询达到限流上限（HTTP ${resp.status}）`;
        appLogger.warn('system', 'GitHub Releases API 限流，准备尝试降级源', {
          status: resp.status,
          official: candidate.official,
          channel,
        });
        continue;
      }
      if (!resp.ok) {
        shortReason = `HTTP ${resp.status}`;
        lastError = `查询 GitHub Releases 失败（HTTP ${resp.status}）`;
        appLogger.warn('system', 'GitHub Releases API 返回非 2xx 状态码', {
          status: resp.status,
          official: candidate.official,
          channel,
        });
        continue;
      }
      const list = parseJsonFromHttpResult(resp);
      if (Array.isArray(list)) {
        releases = list as GhRelease[];
        fromOfficialApi = candidate.official;
        break;
      }
      shortReason = '解析异常';
      lastError = 'GitHub Releases 响应格式异常';
      appLogger.warn('system', 'GitHub Releases API 返回非数组 JSON', {
        official: candidate.official,
        dataType: typeof resp.data,
      });
    } catch (err) {
      shortReason = summarizeReleaseFetchError(err);
      lastError =
        err instanceof Error
          ? `无法连接 GitHub（${shortReason}）：${err.message}`
          : `无法连接 GitHub（${shortReason}）`;
      appLogger.warn('system', 'GitHub Releases API 请求失败，尝试降级', {
        reason: shortReason,
        official: candidate.official,
        channel,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // API 限流、超时或解析异常时，按所选通道降级到 releases/latest 或 releases.atom
  if (!releases) {
    if (channel === 'stable') {
      const latestFallback = await discoverReleaseViaLatestRedirect(mirrorKey, channel, platform);
      if (latestFallback) {
        appLogger.info('system', '已通过 releases/latest 重定向降级获取最新正式版', {
          tag: latestFallback.tag,
          sha256Official: latestFallback.sha256Official,
        });
        writeCachedRelease(cacheKey, latestFallback);
        return latestFallback;
      }
    }
    const atomFallback = await discoverReleaseViaAtom(mirrorKey, channel, platform);
    if (atomFallback) {
      appLogger.info('system', '已通过 releases.atom 降级获取最新版本', {
        tag: atomFallback.tag,
        channel,
        isPrerelease: atomFallback.isPrerelease,
        sha256Official: atomFallback.sha256Official,
      });
      writeCachedRelease(cacheKey, atomFallback);
      return atomFallback;
    }
    if (channel === 'snapshot') {
      const latestFallback = await discoverReleaseViaLatestRedirect(mirrorKey, channel, platform);
      if (latestFallback) {
        writeCachedRelease(cacheKey, latestFallback);
        return latestFallback;
      }
    }

    const reasonLabel = shortReason || t('signingService.errNetwork');
    appLogger.error('system', '检测最新版本失败（API 与降级源均不可用）', {
      reason: reasonLabel,
      detail: lastError,
      channel,
    });
    throw new Error(`${reasonLabel}: ${lastError || t('signingService.errCheckHint')}`);
  }

  const eligibleReleases = releases.filter((rel) => {
    if (!rel || rel.draft) return false;
    const tag = (rel.tag_name ?? '').trim();
    if (!tag || tag.startsWith('setup-v') || !isSafePathSegment(tag)) return false;
    return true;
  });

  let bestRel = selectBestReleaseForChannel(eligibleReleases, channel, (rel) => {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    return Boolean(selectPlatformAssetFromList(assets, platform));
  });

  // 当正式版列表被大量预发布挤出或暂未命中时，回退查询 /releases/latest 接口
  if (!bestRel && channel === 'stable') {
    const latestApiUrl = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
    const latestCandidates: Array<{ url: string; official: boolean }> = [
      { url: latestApiUrl, official: true },
    ];
    if (mirrorKey) {
      const mirroredLatest = applyMirrorPrefix(latestApiUrl, mirrorKey);
      if (mirroredLatest !== latestApiUrl) {
        latestCandidates.push({ url: mirroredLatest, official: false });
      }
    }
    for (const candidate of latestCandidates) {
      try {
        const resp = await httpGetText(
          candidate.url,
          { Accept: 'application/vnd.github+json' },
          12000,
        );
        if (!resp.ok) continue;
        const raw = parseJsonFromHttpResult(resp) as GhRelease | null;
        if (!raw || raw.draft || raw.prerelease) continue;
        const tag = (raw.tag_name ?? '').trim();
        if (!tag || tag.startsWith('setup-v') || !isSafePathSegment(tag) || isPrereleaseVersion(tag)) {
          continue;
        }
        const assets = Array.isArray(raw.assets) ? raw.assets : [];
        if (!selectPlatformAssetFromList(assets, platform)) continue;
        bestRel = raw;
        fromOfficialApi = candidate.official;
        break;
      } catch {
        // 继续尝试下一个候选
      }
    }
  }

  if (!bestRel) {
    throw new Error(t('signingService.errNoIpaAsset'));
  }

  const tag = (bestRel.tag_name ?? '').trim();
  const assets = Array.isArray(bestRel.assets) ? bestRel.assets : [];
  const targetAsset = selectPlatformAssetFromList(assets, platform)!;
  const assetName = targetAsset.name!;

  const canonicalDownloadUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${assetName}`;
  const canonicalSumsUrl = `https://github.com/${GITHUB_REPO}/releases/download/${tag}/SHA256SUMS.txt`;
  const sumsAsset = assets.find((a) => (a.name ?? '').toLowerCase() === 'sha256sums.txt');

  // 非官方 API 响应时绝不采信其返回 URL，按官方模板重构
  const downloadUrl =
    fromOfficialApi &&
    targetAsset.browser_download_url &&
    isOfficialGitHubUrl(targetAsset.browser_download_url)
      ? targetAsset.browser_download_url
      : canonicalDownloadUrl;
  const sumsUrl =
    fromOfficialApi &&
    sumsAsset?.browser_download_url &&
    isOfficialGitHubUrl(sumsAsset.browser_download_url)
      ? sumsAsset.browser_download_url
      : canonicalSumsUrl;

  let officialSha = fromOfficialApi ? parseSha256Hex(targetAsset.digest) : null;
  if (
    !officialSha &&
    sumsUrl &&
    (platform === 'ios' || platform === 'android' || platform === 'harmonyos')
  ) {
    officialSha = await fetchOfficialSha256FromSums(sumsUrl, assetName);
  }

  const rawNotes = typeof bestRel.body === 'string' ? bestRel.body.trim() : '';
  const notes = rawNotes.length > 2000 ? `${rawNotes.slice(0, 2000)}…` : rawNotes;

  const info: AppReleaseInfo = {
    tag,
    version: normalizeVersionTag(tag),
    name: (bestRel.name ?? '').trim() || `MistakeBook ${tag}`,
    assetName,
    downloadUrl,
    releaseUrl: `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(tag)}`,
    size: typeof targetAsset.size === 'number' ? targetAsset.size : 0,
    publishedAt: bestRel.published_at ?? '',
    sha256: officialSha,
    sha256Official: officialSha !== null,
    sha256SumsUrl: sumsUrl,
    checkedAt: Date.now(),
    isPrerelease: Boolean(bestRel.prerelease) || isPrereleaseVersion(tag),
    channel,
    ...(notes ? { notes } : {}),
  };
  writeCachedRelease(cacheKey, info);
  return info;
}

export interface AutoPrepareDecision {
  shouldPrepare: boolean;
  reason: 'none' | 'update' | 'expiring_soon';
  targetRelease: AppReleaseInfo | null;
}

/**
 * 判断当前是否满足「到期前 3 天自动准备续期，或有可用更新时提前准备」条件。
 * 注意：仅决定是否静默离线重签名准备，绝不自动覆盖安装。
 */
export function evaluateAutoPrepareNeed(
  status: SigningStatusResult,
  latestRelease: AppReleaseInfo | null,
): AutoPrepareDecision {
  if (!isNativeIOSPlatform() || !status.rustSignerLinked) {
    return { shouldPrepare: false, reason: 'none', targetRelease: null };
  }
  if (!status.signedIn || !status.hasPairingFile) {
    return { shouldPrepare: false, reason: 'none', targetRelease: null };
  }

  const effectiveVersion = resolveEffectiveInstalledVersion(status.appVersion);
  const preparedVersion = normalizeVersionTag(status.preparedPackage?.version);
  const preparedExpiresAt = status.preparedPackage?.expiresAt ?? null;
  const nowSec = Math.floor(Date.now() / 1000);
  // 若已预签包临近过期（<= 3 天）或已过期，则视为不再新鲜，允许重新预签刷新
  const preparedStillFresh =
    Boolean(status.hasPreparedPackage && status.preparedPackage) &&
    preparedExpiresAt !== null &&
    preparedExpiresAt - nowSec > AUTO_RENEW_LEAD_SECONDS;

  // 1. 优先判断是否有可用的官方新版本（且官方 SHA-256 就绪，且尚未为该版本准备好新鲜预签包）
  if (
    latestRelease &&
    isNewerVersion(effectiveVersion, latestRelease.tag) &&
    latestRelease.sha256Official &&
    !(preparedVersion === normalizeVersionTag(latestRelease.tag) && preparedStillFresh)
  ) {
    return { shouldPrepare: true, reason: 'update', targetRelease: latestRelease };
  }

  // 2. 判断当前签名是否距离到期 <= 3 天（且尚未准备好新鲜的续签包）
  if (
    status.isProvisioned &&
    typeof status.remainingSeconds === 'number' &&
    status.remainingSeconds <= AUTO_RENEW_LEAD_SECONDS &&
    !preparedStillFresh
  ) {
    return { shouldPrepare: true, reason: 'expiring_soon', targetRelease: null };
  }

  return { shouldPrepare: false, reason: 'none', targetRelease: null };
}

/**
 * 启动或回到前台时触发：
 * 1) 排程去重 48h / 12h 本地到期提醒；
 * 2) 若满足到期前 3 天或存在新版本条件，静默离线准备已签名更新/续签包（绝不强杀覆盖安装）。
 */
export async function maybeRunAutoPrepareOnForeground(options?: {
  force?: boolean;
  latestRelease?: AppReleaseInfo | null;
}): Promise<PreparedPackageInfo | null> {
  if (!isNativeIOSPlatform()) return null;
  if (autoPrepareInFlight) return autoPrepareInFlight;
  if (signingRuntime.activeTask !== 'none') return null;

  const now = Date.now();
  if (!options?.force && now - lastAutoPrepareAttemptAt < AUTO_PREPARE_COOLDOWN_MS) {
    return null;
  }

  const task = (async (): Promise<PreparedPackageInfo | null> => {
    try {
      const [config, status] = await Promise.all([
        getSelfSigningConfig(),
        getNativeSigningStatus(),
      ]);

      if (config.expiryReminderEnabled && status.expiresAtUnix) {
        void scheduleNativeExpiryReminder({ expiresAtUnix: status.expiresAtUnix }).catch(
          () => undefined,
        );
      }

      // 未开启自动准备、未登录或未导入配对文件时直接返回，不消耗 15 分钟冷却期
      if (!config.autoPrepareEnabled || !status.signedIn || !status.hasPairingFile) {
        return null;
      }

      let latest = options?.latestRelease ?? null;
      if (!latest) {
        try {
          latest = await fetchLatestAppRelease(config.githubMirror, false);
        } catch {
          latest = null;
        }
      }

      const decision = evaluateAutoPrepareNeed(status, latest);
      if (!decision.shouldPrepare) return null;

      // 仅在真正发起后台离线预签请求时才写入冷却时间戳
      lastAutoPrepareAttemptAt = Date.now();

      if (decision.reason === 'update' && decision.targetRelease) {
        const rel = decision.targetRelease;
        if (!isOfficialGitHubUrl(rel.downloadUrl)) {
          return null;
        }
        const officialSha =
          rel.sha256Official && rel.sha256 ? parseSha256Hex(rel.sha256) : null;
        const mirrorCheck = validateHttpsMirrorUrl(config.githubMirror);
        const anisetteCheck = validateAnisetteUrl(config.anisetteUrl);
        const loopbackCheck = validateLoopbackIp(config.loopbackIp);
        return await prepareNativeRenewalOrUpdate({
          ipaUrl: rel.downloadUrl,
          expectedSha256: officialSha ?? undefined,
          targetVersion: rel.tag,
          mirrorUrl: officialSha && mirrorCheck.ok && mirrorCheck.value ? mirrorCheck.value : undefined,
          anisetteUrl: anisetteCheck.ok ? anisetteCheck.value : undefined,
          loopbackIp: loopbackCheck.ok ? loopbackCheck.value : undefined,
          removeExtensions: config.removeExtensionsOnSelfRenew,
          silent: true,
        });
      }

      return await prepareNativeRenewalOrUpdate({
        targetVersion: resolveEffectiveInstalledVersion(status.appVersion),
        anisetteUrl: config.anisetteUrl || undefined,
        loopbackIp: config.loopbackIp || undefined,
        removeExtensions: config.removeExtensionsOnSelfRenew,
        silent: true,
      });
    } catch {
      return null;
    } finally {
      autoPrepareInFlight = null;
    }
  })();

  autoPrepareInFlight = task;
  return task;
}

/**
 * 保留向后兼容导出：iOS 原生端由 App.tsx 的 CapacitorApp appStateChange 单一触发源驱动，不再重复绑定 visibilitychange。
 */
export function ensureForegroundAutoPrepareListener(): void {
  ensureProgressBridgeBound();
}

/**
 * 判断签名报错是否属于免费 Apple ID 每 7 天 10 个 App ID 限额问题（可通过移除扩展降级重试）
 */
export function isAppIdLimitError(err: unknown): boolean {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!raw) return false;
  const lower = raw.toLowerCase();
  const localized = t('signingService.errAppIdLimit').toLowerCase();
  return (
    lower.includes('maximum number of registered app ids') ||
    lower.includes('10 app ids') ||
    lower.includes('maximum of 10 app id') ||
    lower.includes('limit of 10') ||
    (lower.includes('9401') && lower.includes('app id')) ||
    lower.includes('最多注册 10 个 app id') ||
    lower.includes('最多註冊 10 個 app id') ||
    (localized.length > 0 && lower.includes(localized))
  );
}

/**
 * 清理 Rust `error-stack` 附带的文件路径行（如 `/Users/runner/.cargo/...`）与树形符号（`●`/`├`/`╰`/`│`），
 * 并将常见 Apple GSA 错误码翻译为清晰提示。
 */
export function formatSelfSigningError(err: unknown, fallback = t('signingService.errGeneric')): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : fallback;
  const parts: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^[●├╰│─▶•\s]+/, '')
      .trim();
    if (!cleaned) continue;
    if (
      /^at\s+/i.test(cleaned) ||
      cleaned.includes('/.cargo/') ||
      cleaned.includes('/Users/runner/') ||
      cleaned.includes('\\.cargo\\') ||
      (/\.rs:\d+/.test(cleaned) && cleaned.includes('/'))
    ) {
      continue;
    }
    if (!parts.includes(cleaned)) {
      parts.push(cleaned);
    }
  }
  const summary = parts.length > 0 ? parts.join('；') : raw.trim() || fallback;
  const lower = summary.toLowerCase();

  if (isAppIdLimitError(summary)) {
    return t('signingService.errAppIdLimit');
  }
  if (lower.includes('7460') || lower.includes('maximum number of certificates')) {
    return t('signingService.errCertLimit');
  }
  if (lower.includes('-20209') || lower.includes('account has been locked')) {
    return t('signingService.errAccountLocked');
  }
  if (
    lower.includes('-20970') ||
    lower.includes('-22406') ||
    lower.includes('bad credentials') ||
    lower.includes('your apple id or password was incorrect')
  ) {
    return t('signingService.errBadCredentials');
  }
  if (lower.includes('-22421') || lower.includes('-20101')) {
    return t('signingService.errAnisette');
  }
  return summary;
}

async function wrapNativeError<T>(fn: () => Promise<T>, fallback: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(formatSelfSigningError(err, fallback));
  }
}

// 统一导出面向 UI 层的业务方法，隔离底层桥接与持久化细节
export const selfSigningService = {
  getConfig: getSelfSigningConfig,
  saveConfig: async (cfg: SelfSigningConfig): Promise<void> => {
    const prev = await getSelfSigningConfig().catch(() => null);
    await saveSelfSigningConfig(cfg);
    invalidateReleaseCache();
    const prevAni = (prev?.anisetteUrl ?? '').trim().replace(/\/+$/, '').toLowerCase();
    const nextAni = (cfg.anisetteUrl ?? '').trim().replace(/\/+$/, '').toLowerCase();
    if (prev && prevAni !== nextAni) {
      await resetNativeAnisetteCache().catch(() => undefined);
    }
  },
  getUpdateChannel,
  saveUpdateChannel: async (channel: UpdateChannel): Promise<void> => {
    await saveUpdateChannel(channel);
    invalidateReleaseCache();
  },
  getStatus: (): Promise<SigningStatusResult> =>
    wrapNativeError(() => getNativeSigningStatus(), '读取签名状态失败'),
  checkLoopback: (loopbackIp?: string): Promise<LoopbackCheckResult> =>
    wrapNativeError(
      () => checkNativeLoopbackAndPairing(loopbackIp ? { loopbackIp } : undefined),
      '回环通道检测失败',
    ),
  signIn: (options: AppleSignInOptions): Promise<AppleAccountResult> =>
    wrapNativeError(
      () =>
        signInNativeAppleAccount({
          ...options,
          appleId: options.appleId.trim(),
        }),
      'Apple 账号登录失败',
    ),
  submit2FA: (options: Submit2FAOptions): Promise<{ submitted: boolean }> =>
    wrapNativeError(() => submitNative2FA(options), '提交双重认证失败'),
  signOut: (): Promise<{ signedOut: boolean }> =>
    wrapNativeError(() => signOutNativeAppleAccount(), '退出 Apple 账号失败'),
  resetAnisetteCache: (): Promise<{ cleared: boolean; removedCount?: number }> =>
    wrapNativeError(() => resetNativeAnisetteCache(), t('signingService.errResetAnisette')),
  fetchLatestRelease: fetchLatestAppRelease,
  prepareUpdate: (
    release: AppReleaseInfo,
    config: SelfSigningConfig,
    options?: { removeExtensions?: boolean },
  ): Promise<PreparedPackageInfo> =>
    wrapNativeError(
      () => {
        if (!isOfficialGitHubUrl(release.downloadUrl)) {
          throw new Error(t('signingService.errInvalidUrl'));
        }
        const officialSha =
          release.sha256Official && release.sha256 ? parseSha256Hex(release.sha256) : null;
        const mirrorCheck = validateHttpsMirrorUrl(config.githubMirror);
        const anisetteCheck = validateAnisetteUrl(config.anisetteUrl);
        const loopbackCheck = validateLoopbackIp(config.loopbackIp);
        if (!anisetteCheck.ok) {
          throw new Error(anisetteCheck.error);
        }
        if (!loopbackCheck.ok) {
          throw new Error(loopbackCheck.error);
        }
        return prepareNativeRenewalOrUpdate({
          ipaUrl: release.downloadUrl,
          expectedSha256: officialSha ?? undefined,
          targetVersion: release.tag,
          mirrorUrl:
            officialSha && mirrorCheck.ok && mirrorCheck.value ? mirrorCheck.value : undefined,
          anisetteUrl: anisetteCheck.value,
          loopbackIp: loopbackCheck.value,
          removeExtensions: options?.removeExtensions ?? config.removeExtensionsOnSelfRenew,
          silent: false,
        });
      },
      '下载或离线重签名更新失败',
    ),
  prepareRenewal: (
    currentVersion: string,
    config: SelfSigningConfig,
    options?: { removeExtensions?: boolean },
  ): Promise<PreparedPackageInfo> =>
    wrapNativeError(
      () =>
        prepareNativeRenewalOrUpdate({
          targetVersion: currentVersion,
          anisetteUrl: config.anisetteUrl || undefined,
          loopbackIp: config.loopbackIp || undefined,
          removeExtensions: options?.removeExtensions ?? config.removeExtensionsOnSelfRenew,
          silent: false,
        }),
      '准备离线续签包失败',
    ),
  installPrepared: (loopbackIp?: string): Promise<PreparedPackageInfo> =>
    wrapNativeError(
      () => installNativePreparedPackage(loopbackIp ? { loopbackIp } : undefined),
      '本机覆盖安装失败',
    ),
  clearPrepared: (): Promise<{ cleared: boolean }> =>
    wrapNativeError(() => clearNativePreparedPackage(), '清理暂存包缓存失败'),
  importPairingFile: (options?: ImportPairingFileOptions): Promise<ImportPairingFileResult> =>
    wrapNativeError(() => importNativePairingFile(options), '导入设备配对文件失败'),
  scheduleExpiryReminder: (expiresAtUnix?: number) =>
    scheduleNativeExpiryReminder(expiresAtUnix ? { expiresAtUnix } : undefined),
  getInstalledThirdPartyApps: (): Promise<InstalledThirdPartyAppRecord[]> =>
    getInstalledThirdPartyApps(),
  pickLocalIpa: (): Promise<PickLocalIpaResult> =>
    wrapNativeError(() => pickNativeLocalIpa(), '读取本地 IPA 文件失败'),
  discardStagedIpa: (stagedPath: string): Promise<{ discarded: boolean }> =>
    discardNativeStagedIpa({ stagedPath }),
  installLocalIpa: async (params: {
    stagedPath: string;
    removeExtensions: boolean;
    cacheForRenewal: boolean;
    config: SelfSigningConfig;
  }): Promise<{
    outcome: InstallLocalIpaResult;
    installedApps: InstalledThirdPartyAppRecord[];
  }> => {
    const outcome = await wrapNativeError(
      () =>
        installNativeLocalIpa({
          stagedPath: params.stagedPath,
          removeExtensions: params.removeExtensions,
          cacheForRenewal: params.cacheForRenewal,
          anisetteUrl: params.config.anisetteUrl || undefined,
          loopbackIp: params.config.loopbackIp || undefined,
        }),
      '本地 IPA 签名安装失败',
    );
    if (outcome.mode === 'third_party_installed') {
      const installedApps = await upsertInstalledThirdPartyApp({
        appName: outcome.appName,
        originalBundleId: outcome.originalBundleId,
        signedBundleId: outcome.signedBundleId,
        version: outcome.version,
        buildNumber: outcome.buildNumber,
        installedAt: outcome.installedAt,
        expiresAt: outcome.expiresAt,
        removeExtensions: outcome.removedExtensions,
        cachedIpaPath: outcome.cachedIpaPath ?? undefined,
        cachedSizeBytes: outcome.cachedSizeBytes ?? 0,
      });
      return { outcome, installedApps };
    }
    const installedApps = await getInstalledThirdPartyApps();
    return { outcome, installedApps };
  },
  renewThirdPartyApp: async (
    record: InstalledThirdPartyAppRecord,
    config: SelfSigningConfig,
  ): Promise<{
    outcome: ThirdPartyInstalledOutcome;
    installedApps: InstalledThirdPartyAppRecord[];
  }> => {
    if (!record.cachedIpaPath) {
      throw new Error(t('signingService.errNoCachedIpa'));
    }
    const outcome = await wrapNativeError(
      () =>
        renewNativeCachedThirdPartyApp({
          cachedIpaPath: record.cachedIpaPath!,
          removeExtensions: record.removeExtensions,
          anisetteUrl: config.anisetteUrl || undefined,
          loopbackIp: config.loopbackIp || undefined,
        }),
      `续签「${record.appName}」失败`,
    );
    const installedApps = await upsertInstalledThirdPartyApp({
      id: record.id,
      appName: outcome.appName || record.appName,
      originalBundleId: outcome.originalBundleId || record.originalBundleId,
      signedBundleId: outcome.signedBundleId || record.signedBundleId,
      version: outcome.version || record.version,
      buildNumber: outcome.buildNumber || record.buildNumber,
      installedAt: outcome.installedAt,
      expiresAt: outcome.expiresAt,
      removeExtensions: outcome.removedExtensions,
      cachedIpaPath: outcome.cachedIpaPath ?? record.cachedIpaPath,
      cachedSizeBytes: outcome.cachedSizeBytes || record.cachedSizeBytes,
    });
    return { outcome, installedApps };
  },
  clearThirdPartyAppCache: async (
    record: InstalledThirdPartyAppRecord,
  ): Promise<InstalledThirdPartyAppRecord[]> => {
    if (record.cachedIpaPath) {
      await wrapNativeError(
        () => deleteNativeCachedThirdPartyIpa({ cachedIpaPath: record.cachedIpaPath! }),
        '清理本地 IPA 缓存失败',
      );
    }
    return clearInstalledThirdPartyAppCacheRecord(record.id);
  },
  removeThirdPartyAppRecord: async (
    record: InstalledThirdPartyAppRecord,
  ): Promise<InstalledThirdPartyAppRecord[]> => {
    if (record.cachedIpaPath) {
      await deleteNativeCachedThirdPartyIpa({ cachedIpaPath: record.cachedIpaPath }).catch(
        () => undefined,
      );
    }
    return removeInstalledThirdPartyAppRecord(record.id);
  },
  maybeRunAutoPrepareOnForeground,
  ensureForegroundAutoPrepareListener,
};
