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

interface StoredOnnxModelRecord extends StoredOnnxModelMeta {
  /** 直接以 ArrayBuffer 存入独立 IndexedDB，兼容 iOS WKWebView 且与错题库同步/GC 完全隔离 */
  buffer: ArrayBuffer;
}

class OnnxModelStorageDB extends Dexie {
  models!: Table<StoredOnnxModelRecord, OnnxLayoutModelId>;

  constructor() {
    super('MistakeBookOnnxModelsDB');
    this.version(1).stores({
      models: 'modelId, downloadedAt',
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

const activeDownloadControllers = new Map<OnnxLayoutModelId, AbortController>();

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
 * 魔数与体积校验：拦截 HTML 错误页、Git LFS 指针文本及异常截断文件。
 */
export function validateOnnxBinaryPayload(
  bytes: Uint8Array,
  minValidBytes: number,
): void {
  if (bytes.byteLength < minValidBytes) {
    throw new Error(
      `模型文件体积异常（${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB），可能未下载完整或为无效响应`,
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
    const rec = await modelDb.models.get(modelId);
    if (!rec || !rec.buffer || rec.buffer.byteLength <= 0) return null;
    return {
      modelId: rec.modelId,
      name: rec.name,
      sizeBytes: rec.sizeBytes || rec.buffer.byteLength,
      sha256: rec.sha256,
      source: rec.source,
      sourceUrl: rec.sourceUrl,
      downloadedAt: rec.downloadedAt,
    };
  } catch {
    return null;
  }
}

export async function getStoredModelBuffer(
  modelId: OnnxLayoutModelId,
): Promise<ArrayBuffer | null> {
  try {
    const rec = await modelDb.models.get(modelId);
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
    await modelDb.models.each((rec) => {
      const sizeBytes = rec.sizeBytes || rec.buffer?.byteLength || 0;
      if (sizeBytes <= 0) return;
      stats.totalBytes += sizeBytes;
      stats.models[rec.modelId] = {
        modelId: rec.modelId,
        name: rec.name,
        sizeBytes,
        sha256: rec.sha256,
        source: rec.source,
        sourceUrl: rec.sourceUrl,
        downloadedAt: rec.downloadedAt,
      };
    });
  } catch {
    // 忽略读取异常
  }
  return stats;
}

export async function deleteStoredOnnxModel(modelId: OnnxLayoutModelId): Promise<void> {
  cancelOnnxModelDownload(modelId);
  await modelDb.models.delete(modelId);
}

export async function clearAllStoredOnnxModels(): Promise<void> {
  for (const modelId of Array.from(activeDownloadControllers.keys())) {
    cancelOnnxModelDownload(modelId);
  }
  await modelDb.models.clear();
}

export function cancelOnnxModelDownload(modelId: OnnxLayoutModelId): void {
  const controller = activeDownloadControllers.get(modelId);
  if (controller) {
    controller.abort();
    activeDownloadControllers.delete(modelId);
  }
}

export function isOnnxModelDownloading(modelId: OnnxLayoutModelId): boolean {
  return activeDownloadControllers.has(modelId);
}

/**
 * 流式下载 ONNX 版面模型至 IndexedDB：
 * - 支持实时字节/百分比进度回调与 AbortController 随时取消；
 * - 内置魔数/体积/非 LFS 校验与官方/镜像源 SHA-256 强校验；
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

  // 若已有同一模型在途下载，先中止旧请求
  cancelOnnxModelDownload(modelId);

  const resolvedUrl = validateModelUrl(
    resolveModelDownloadUrl(modelId, source, customUrl),
  );
  const controller = new AbortController();
  activeDownloadControllers.set(modelId, controller);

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

    const headerLen = Number(resp.headers.get('content-length') ?? '0');
    const totalBytes =
      Number.isFinite(headerLen) && headerLen > 0 ? headerLen : spec.expectedBytes;

    let arrayBuffer: ArrayBuffer;
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let loadedBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            loadedBytes += value.byteLength;
            const percent = Math.min(
              99,
              Math.max(0, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100)),
            );
            onProgress?.({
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
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      arrayBuffer = merged.buffer;
    } else {
      arrayBuffer = await resp.arrayBuffer();
      onProgress?.({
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

    onProgress?.({
      modelId,
      phase: 'verifying',
      loadedBytes: arrayBuffer.byteLength,
      totalBytes: arrayBuffer.byteLength,
      percent: 99,
    });

    const bytes = new Uint8Array(arrayBuffer);
    const minBytes = source === 'custom' ? 500_000 : spec.minValidBytes;
    validateOnnxBinaryPayload(bytes, minBytes);

    const sha256 = await computeSha256Hex(arrayBuffer);
    if (source !== 'custom' && sha256 && spec.sha256 && sha256 !== spec.sha256) {
      throw new Error(
        `模型完整性校验失败（SHA-256 不匹配）：期望 ${spec.sha256.slice(0, 12)}…，实际 ${sha256.slice(0, 12)}…`,
      );
    }

    onProgress?.({
      modelId,
      phase: 'saving',
      loadedBytes: arrayBuffer.byteLength,
      totalBytes: arrayBuffer.byteLength,
      percent: 100,
    });

    const record: StoredOnnxModelRecord = {
      modelId,
      name: spec.name,
      sizeBytes: arrayBuffer.byteLength,
      sha256,
      source,
      sourceUrl: resolvedUrl,
      downloadedAt: Date.now(),
      buffer: arrayBuffer,
    };

    await modelDb.models.put(record);
    appLogger.info('system', `端侧版面模型 ${spec.name} 下载并校验完成`, {
      modelId,
      sizeBytes: record.sizeBytes,
      sha256Prefix: sha256.slice(0, 12),
    });

    return {
      modelId: record.modelId,
      name: record.name,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      source: record.source,
      sourceUrl: record.sourceUrl,
      downloadedAt: record.downloadedAt,
    };
  } finally {
    if (activeDownloadControllers.get(modelId) === controller) {
      activeDownloadControllers.delete(modelId);
    }
  }
}
