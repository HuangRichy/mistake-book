import Dexie, { type Table } from 'dexie';
import type {
  OnnxLayoutDownloadSource,
  OnnxLayoutModelId,
} from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import {
  ONNX_LAYOUT_MODEL_SPECS,
  resolveModelDownloadUrl,
} from './layoutTypes';

export interface StoredOnnxModelMeta {
  modelId: OnnxLayoutModelId;
  name: string;
  sizeBytes: number;
  sha256: string;
  source: OnnxLayoutDownloadSource;
  sourceUrl: string;
  downloadedAt: number;
}

export const MAX_MODEL_BYTES = 180 * 1024 * 1024;

interface StoredOnnxModelBlobRecord {
  modelId: OnnxLayoutModelId;
  /** 直接以 ArrayBuffer 存入独立表，避免元信息查询时加载大体积权重 */
  buffer: ArrayBuffer;
}

interface LegacyStoredOnnxModelRecord extends StoredOnnxModelMeta {
  buffer?: ArrayBuffer;
}

class OnnxModelStorageDB extends Dexie {
  models!: Table<LegacyStoredOnnxModelRecord, OnnxLayoutModelId>;
  modelMeta!: Table<StoredOnnxModelMeta, OnnxLayoutModelId>;
  modelBlobs!: Table<StoredOnnxModelBlobRecord, OnnxLayoutModelId>;

  constructor() {
    super('MistakeBookOnnxModelsDB');
    this.version(1).stores({
      models: 'modelId, downloadedAt',
    });
    // 升级至 v2 时保留 models 声明供 upgrade() 读取迁移并清空（切勿设 null）
    this.version(2)
      .stores({
        models: 'modelId, downloadedAt',
        modelMeta: 'modelId, downloadedAt',
        modelBlobs: 'modelId',
      })
      .upgrade(async (tx) => {
        const legacyTable = tx.table<LegacyStoredOnnxModelRecord, OnnxLayoutModelId>('models');
        const metaTable = tx.table<StoredOnnxModelMeta, OnnxLayoutModelId>('modelMeta');
        const blobsTable = tx.table<StoredOnnxModelBlobRecord, OnnxLayoutModelId>('modelBlobs');
        const rows = await legacyTable.toArray();
        for (const rec of rows) {
          if (!rec || !rec.modelId || !rec.buffer || rec.buffer.byteLength <= 0) continue;
          const sizeBytes = rec.sizeBytes || rec.buffer.byteLength;
          await metaTable.put({
            modelId: rec.modelId,
            name: rec.name,
            sizeBytes,
            sha256: rec.sha256,
            source: rec.source,
            sourceUrl: rec.sourceUrl,
            downloadedAt: rec.downloadedAt,
          });
          await blobsTable.put({
            modelId: rec.modelId,
            buffer: rec.buffer,
          });
        }
        await legacyTable.clear();
      });
  }
}

const modelDb = new OnnxModelStorageDB();

export interface OnnxModelDownloadProgress {
  modelId: OnnxLayoutModelId;
  phase: 'downloading' | 'verifying' | 'saving';
  loadedBytes: number;
  totalBytes: number;
  /** 0..100 */
  percent: number;
}

export interface OnnxModelStorageStats {
  totalBytes: number;
  models: Partial<Record<OnnxLayoutModelId, StoredOnnxModelMeta>>;
}

export interface OnnxDownloadRuntimeState {
  activeModelId: OnnxLayoutModelId | null;
  progress: OnnxModelDownloadProgress | null;
  lastCompletedAt: number | null;
  lastError: string | null;
}

let downloadRuntimeState: OnnxDownloadRuntimeState = {
  activeModelId: null,
  progress: null,
  lastCompletedAt: null,
  lastError: null,
};
const downloadRuntimeListeners = new Set<() => void>();
let isClearingModels = false;

function updateDownloadRuntimeState(patch: Partial<OnnxDownloadRuntimeState>): void {
  downloadRuntimeState = { ...downloadRuntimeState, ...patch };
  downloadRuntimeListeners.forEach((fn) => fn());
}

export function getOnnxDownloadRuntimeState(): OnnxDownloadRuntimeState {
  return downloadRuntimeState;
}

export function subscribeOnnxDownloadRuntimeState(listener: () => void): () => void {
  downloadRuntimeListeners.add(listener);
  return () => {
    downloadRuntimeListeners.delete(listener);
  };
}

const activeDownloadControllers = new Map<OnnxLayoutModelId, AbortController>();

export function isAnyOnnxModelDownloading(): boolean {
  return activeDownloadControllers.size > 0;
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '0.0.0.0'
  ) {
    return true;
  }
  // IPv6 ULA / link-local / IPv4-mapped IPv6
  if (/^(?:fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe80:|::ffff:)/i.test(host)) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validateModelUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('模型下载地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('模型下载地址格式无效，请输入完整的 https:// URL');
  }
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('模型下载地址仅支持 HTTPS 协议（本地调试允许 http://localhost）');
  }
  if (parsed.username || parsed.password) {
    throw new Error('模型下载地址不得内嵌账号密码');
  }
  return parsed.toString();
}

/**
 * 校验 fetch 重定向后的最终落地 URL（防官方/镜像源被降级或跳板至内网地址）。
 */
export function validateResolvedModelResponseUrl(
  finalUrl: string,
  source: OnnxLayoutDownloadSource,
): void {
  const trimmed = finalUrl.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('模型下载重定向地址无效');
  }
  if (parsed.username || parsed.password) {
    throw new Error('模型下载重定向地址不得内嵌账号密码');
  }
  if (source !== 'custom') {
    if (parsed.protocol !== 'https:') {
      throw new Error('官方或镜像模型下载重定向必须保持 HTTPS 协议');
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new Error('官方或镜像模型下载禁止重定向至内网或本地地址');
    }
  }
}

/**
 * 魔数与体积校验：拦截 HTML 错误页、Git LFS 指针文本、异常截断及超限载荷。
 */
export function validateOnnxBinaryPayload(
  bytes: Uint8Array,
  minValidBytes: number,
  maxValidBytes = MAX_MODEL_BYTES,
): void {
  if (bytes.byteLength < minValidBytes) {
    throw new Error(
      `模型文件体积异常（${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB），可能未下载完整或为无效响应`,
    );
  }
  if (bytes.byteLength > maxValidBytes) {
    throw new Error(
      `模型文件体积超过安全上限（${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB > ${(maxValidBytes / (1024 * 1024)).toFixed(0)} MB）`,
    );
  }
  const headLen = Math.min(96, bytes.byteLength);
  let headAscii = '';
  for (let i = 0; i < headLen; i += 1) {
    const c = bytes[i];
    headAscii += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : ' ';
  }
  const headLower = headAscii.trim().toLowerCase();
  if (
    headLower.startsWith('<!doctype') ||
    headLower.startsWith('<html') ||
    headLower.startsWith('<?xml') ||
    headLower.startsWith('{')
  ) {
    throw new Error('下载内容为网页或 JSON 错误响应，而非合法 ONNX 模型文件');
  }
  if (headLower.includes('git-lfs.github.com/spec')) {
    throw new Error('下载内容为 Git LFS 指针文本，请使用 /resolve/main/ 真实文件地址');
  }
  // ONNX ModelProto 首字节必须为合法 Protobuf 字段 Tag（常见为 0x08 ir_version）
  const firstByte = bytes[0];
  const validProtoTags = new Set([0x08, 0x12, 0x1a, 0x22, 0x2a, 0x32, 0x3a, 0x42]);
  if (!validProtoTags.has(firstByte)) {
    throw new Error(
      `模型文件头魔数校验失败（0x${firstByte.toString(16).padStart(2, '0')}），非合法 ONNX Protobuf 格式`,
    );
  }
}

/**
 * 模型 SHA-256 校验（Fail-Closed）：非自定义源且存在期望哈希时，缺失计算能力或不匹配一律拒绝落盘。
 */
export function verifyModelSha256OrThrow(
  source: OnnxLayoutDownloadSource,
  expectedSha256: string,
  actualSha256: string,
): void {
  if (source !== 'custom' && expectedSha256) {
    if (!actualSha256) {
      throw new Error('当前运行环境不支持 WebCrypto SHA-256 校验，已拒绝保存未验签模型');
    }
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `模型完整性校验失败（SHA-256 不匹配）：期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…`,
      );
    }
  }
}

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return '';
  }
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function getStoredModelMeta(
  modelId: OnnxLayoutModelId,
): Promise<StoredOnnxModelMeta | null> {
  try {
    const rec = await modelDb.modelMeta.get(modelId);
    if (!rec || rec.sizeBytes <= 0) return null;
    return rec;
  } catch {
    return null;
  }
}

export async function getStoredModelBuffer(
  modelId: OnnxLayoutModelId,
): Promise<ArrayBuffer | null> {
  try {
    const rec = await modelDb.modelBlobs.get(modelId);
    if (!rec || !rec.buffer || rec.buffer.byteLength <= 0) return null;
    return rec.buffer;
  } catch {
    return null;
  }
}

export async function getOnnxModelStorageStats(): Promise<OnnxModelStorageStats> {
  const stats: OnnxModelStorageStats = {
    totalBytes: 0,
    models: {},
  };
  try {
    await modelDb.modelMeta.each((rec) => {
      if (!rec || rec.sizeBytes <= 0) return;
      stats.totalBytes += rec.sizeBytes;
      stats.models[rec.modelId] = rec;
    });
  } catch {
    // 忽略读取异常
  }
  return stats;
}

export async function deleteStoredOnnxModel(modelId: OnnxLayoutModelId): Promise<void> {
  cancelOnnxModelDownload(modelId);
  await modelDb.transaction('rw', modelDb.modelMeta, modelDb.modelBlobs, async () => {
    await modelDb.modelMeta.delete(modelId);
    await modelDb.modelBlobs.delete(modelId);
  });
}

export async function clearAllStoredOnnxModels(): Promise<void> {
  if (isClearingModels) return;
  isClearingModels = true;
  try {
    for (const modelId of Array.from(activeDownloadControllers.keys())) {
      cancelOnnxModelDownload(modelId);
    }
    await modelDb.transaction('rw', modelDb.modelMeta, modelDb.modelBlobs, async () => {
      await modelDb.modelMeta.clear();
      await modelDb.modelBlobs.clear();
    });
  } finally {
    isClearingModels = false;
  }
}

export function cancelOnnxModelDownload(modelId: OnnxLayoutModelId): void {
  const controller = activeDownloadControllers.get(modelId);
  if (controller) {
    controller.abort();
    activeDownloadControllers.delete(modelId);
    if (downloadRuntimeState.activeModelId === modelId) {
      updateDownloadRuntimeState({ activeModelId: null, progress: null });
    }
  }
}

export function isOnnxModelDownloading(modelId: OnnxLayoutModelId): boolean {
  return activeDownloadControllers.has(modelId);
}

const MAX_MODEL_MB = Math.round(MAX_MODEL_BYTES / (1024 * 1024));

/**
 * 流式下载 ONNX 版面模型至 IndexedDB：
 * - 支持模块级状态订阅、实时字节/百分比进度回调与 AbortController 随时取消；
 * - 内置重定向安全校验、${MAX_MODEL_MB} MB 硬上限、魔数/体积/非 LFS 校验与 Fail-Closed SHA-256 强校验；
 * - 官方/镜像源返回 CORS 友好头（Access-Control-Allow-Origin: *），跨 iOS/Android/HarmonyOS/Web 统一生效。
 */
export async function downloadOnnxLayoutModel(options: {
  modelId: OnnxLayoutModelId;
  source: OnnxLayoutDownloadSource;
  customUrl?: string;
  onProgress?: (progress: OnnxModelDownloadProgress) => void;
}): Promise<StoredOnnxModelMeta> {
  const { modelId, source, customUrl, onProgress } = options;
  const spec = ONNX_LAYOUT_MODEL_SPECS[modelId];
  if (!spec) {
    throw new Error(`未知的端侧版面模型档位：${modelId}`);
  }
  if (isClearingModels) {
    throw new Error('正在清理模型缓存，请稍后再试');
  }
  if (activeDownloadControllers.size > 0) {
    throw new Error('当前已有模型正在下载，请等待完成或先取消后再试');
  }

  const resolvedUrl = validateModelUrl(
    resolveModelDownloadUrl(modelId, source, customUrl),
  );
  const controller = new AbortController();
  activeDownloadControllers.set(modelId, controller);

  const reportProgress = (prog: OnnxModelDownloadProgress) => {
    updateDownloadRuntimeState({
      activeModelId: modelId,
      progress: prog,
      lastError: null,
    });
    onProgress?.(prog);
  };

  reportProgress({
    modelId,
    phase: 'downloading',
    loadedBytes: 0,
    totalBytes: spec.expectedBytes,
    percent: 0,
  });

  try {
    appLogger.info('system', `开始下载端侧版面模型 ${spec.name}`, {
      modelId,
      source,
      url: resolvedUrl,
    });

    const resp = await fetch(resolvedUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`下载模型失败（HTTP ${resp.status}）`);
    }
    if (resp.url) {
      validateResolvedModelResponseUrl(resp.url, source);
    }

    const headerLen = Number(resp.headers.get('content-length') ?? '0');
    if (Number.isFinite(headerLen) && headerLen > MAX_MODEL_BYTES) {
      throw new Error(
        `模型响应体积超过安全上限（${(headerLen / (1024 * 1024)).toFixed(2)} MB > ${MAX_MODEL_MB} MB）`,
      );
    }
    const totalBytes =
      Number.isFinite(headerLen) && headerLen > 0 ? headerLen : spec.expectedBytes;

    let arrayBuffer: ArrayBuffer;
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks: Array<Uint8Array | null> = [];
      let loadedBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            loadedBytes += value.byteLength;
            if (loadedBytes > MAX_MODEL_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new Error(`模型下载流超过 ${MAX_MODEL_MB} MB 安全上限，已中止下载`);
            }
            chunks.push(value);
            const percent = Math.min(
              99,
              Math.max(0, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100)),
            );
            reportProgress({
              modelId,
              phase: 'downloading',
              loadedBytes,
              totalBytes: Math.max(totalBytes, loadedBytes),
              percent,
            });
          }
        }
      } finally {
        reader.releaseLock();
      }

      const merged = new Uint8Array(loadedBytes);
      let offset = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        chunks[i] = null;
        if (!chunk) continue;
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      arrayBuffer = merged.buffer;
    } else {
      arrayBuffer = await resp.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_MODEL_BYTES) {
        throw new Error(
          `模型下载体积超过安全上限（${(arrayBuffer.byteLength / (1024 * 1024)).toFixed(2)} MB > ${MAX_MODEL_MB} MB）`,
        );
      }
      reportProgress({
        modelId,
        phase: 'downloading',
        loadedBytes: arrayBuffer.byteLength,
        totalBytes: Math.max(totalBytes, arrayBuffer.byteLength),
        percent: 99,
      });
    }

    if (controller.signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    reportProgress({
      modelId,
      phase: 'verifying',
      loadedBytes: arrayBuffer.byteLength,
      totalBytes: arrayBuffer.byteLength,
      percent: 99,
    });

    const bytes = new Uint8Array(arrayBuffer);
    const minBytes = source === 'custom' ? 500_000 : spec.minValidBytes;
    validateOnnxBinaryPayload(bytes, minBytes, MAX_MODEL_BYTES);

    const sha256 = await computeSha256Hex(arrayBuffer);
    verifyModelSha256OrThrow(source, spec.sha256, sha256);

    reportProgress({
      modelId,
      phase: 'saving',
      loadedBytes: arrayBuffer.byteLength,
      totalBytes: arrayBuffer.byteLength,
      percent: 100,
    });

    const meta: StoredOnnxModelMeta = {
      modelId,
      name: spec.name,
      sizeBytes: arrayBuffer.byteLength,
      sha256,
      source,
      sourceUrl: resp.url || resolvedUrl,
      downloadedAt: Date.now(),
    };

    await modelDb.transaction('rw', modelDb.modelMeta, modelDb.modelBlobs, async () => {
      await modelDb.modelMeta.put(meta);
      await modelDb.modelBlobs.put({ modelId, buffer: arrayBuffer });
    });

    updateDownloadRuntimeState({
      activeModelId: null,
      progress: null,
      lastCompletedAt: Date.now(),
      lastError: null,
    });

    appLogger.info('system', `端侧版面模型 ${spec.name} 下载并校验完成`, {
      modelId,
      sizeBytes: meta.sizeBytes,
      sha256Prefix: sha256.slice(0, 12),
    });

    return meta;
  } catch (err) {
    const isAbort =
      err instanceof DOMException
        ? err.name === 'AbortError'
        : err instanceof Error && err.name === 'AbortError';
    updateDownloadRuntimeState({
      activeModelId: null,
      progress: null,
      lastError: isAbort ? null : err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    if (activeDownloadControllers.get(modelId) === controller) {
      activeDownloadControllers.delete(modelId);
    }
    if (downloadRuntimeState.activeModelId === modelId) {
      updateDownloadRuntimeState({ activeModelId: null, progress: null });
    }
  }
}
