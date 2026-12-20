import type { OnnxLayoutModelId } from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import { getStoredModelBuffer, getStoredModelMeta } from './layoutModelManager';
import {
  ONNX_LAYOUT_MODEL_SPECS,
  type OnnxLayoutDetailedOutcome,
  type OnnxLayoutDetectionResult,
} from './layoutTypes';
import type {
  LayoutWorkerRequest,
  LayoutWorkerResponse,
} from './layoutWorker';

const INFERENCE_HARD_TIMEOUT_MS = 10_000;
const WORKER_IDLE_TERMINATE_MS = 65_000;

export interface OnnxLayoutRuntimeStats {
  loadedModelId: OnnxLayoutModelId | null;
  lastDurationMs: number | null;
  lastBlockCount: number | null;
  lastError: string | null;
  lastRunAt: number | null;
}

let worker: Worker | null = null;
let loadedModelId: OnnxLayoutModelId | null = null;
let nextReqId = 1;
let serialQueue: Promise<void> = Promise.resolve();
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
const pendingRejectors = new Set<(err: Error) => void>();

let runtimeStats: OnnxLayoutRuntimeStats = {
  loadedModelId: null,
  lastDurationMs: null,
  lastBlockCount: null,
  lastError: null,
  lastRunAt: null,
};
const statsListeners = new Set<() => void>();

function emitStats(): void {
  statsListeners.forEach((fn) => fn());
}

function updateStats(patch: Partial<OnnxLayoutRuntimeStats>): void {
  runtimeStats = { ...runtimeStats, ...patch };
  emitStats();
}

export function getOnnxLayoutRuntimeStats(): OnnxLayoutRuntimeStats {
  return runtimeStats;
}

export function subscribeOnnxLayoutRuntimeStats(listener: () => void): () => void {
  statsListeners.add(listener);
  return () => {
    statsListeners.delete(listener);
  };
}

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

function terminateWorkerNow(expectedWorker?: Worker): void {
  // 防止旧 Worker 的过期超时回调误杀已重建的新 Worker
  if (expectedWorker && worker !== expectedWorker) {
    return;
  }
  clearWorkerIdleTimer();
  const rejectors = Array.from(pendingRejectors);
  pendingRejectors.clear();
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
  loadedModelId = null;
  updateStats({ loadedModelId: null });
  const abortErr = new Error('ONNX Worker 已终止');
  for (const rejectPending of rejectors) {
    rejectPending(abortErr);
  }
}

function scheduleWorkerIdleTerminate(expectedWorker?: Worker): void {
  clearWorkerIdleTimer();
  const targetWorker = expectedWorker ?? worker;
  if (!targetWorker || worker !== targetWorker) return;
  workerIdleTimer = setTimeout(() => {
    if (worker === targetWorker && targetWorker) {
      void releaseOnnxLayoutEngine();
    }
  }, WORKER_IDLE_TERMINATE_MS);
}

function resolveOrtWasmBaseUrl(): string {
  // 留空以直接复用 Vite 为 onnxruntime-web/wasm 生成的单份哈希 .wasm 资产，避免额外复制一份 15 MB WASM
  return '';
}

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./layoutWorker.ts', import.meta.url), {
    type: 'module',
  });
  return worker;
}

function postWorkerRequest<T extends LayoutWorkerResponse>(
  req: LayoutWorkerRequest,
  transfer: Transferable[] = [],
  timeoutMs = INFERENCE_HARD_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const targetWorker = ensureWorker();
    let settled = false;

    const onTerminated = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateWorkerNow(targetWorker);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const cleanup = () => {
      pendingRejectors.delete(onTerminated);
      targetWorker.removeEventListener('message', onMessage);
      targetWorker.removeEventListener('error', onError);
      targetWorker.removeEventListener('messageerror', onMessageError);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      // 硬超时：仅销毁当前卡死 Worker，避免误杀后续重建实例
      terminateWorkerNow(targetWorker);
      reject(new Error(`ONNX 版面检测超过 ${timeoutMs}ms 硬超时`));
    }, timeoutMs);

    const onMessage = (ev: MessageEvent<LayoutWorkerResponse>) => {
      const data = ev.data;
      if (!data || data.id !== req.id) return;
      if (settled) return;
      settled = true;
      cleanup();
      if (data.type === 'error') {
        reject(new Error(data.message || 'ONNX Worker 推理失败'));
      } else {
        resolve(data as T);
      }
    };

    const onError = (ev: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateWorkerNow(targetWorker);
      reject(new Error(ev.message || 'ONNX Worker 运行时异常'));
    };

    const onMessageError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateWorkerNow(targetWorker);
      reject(new Error('ONNX Worker 消息反序列化异常'));
    };

    pendingRejectors.add(onTerminated);
    targetWorker.addEventListener('message', onMessage);
    targetWorker.addEventListener('error', onError);
    targetWorker.addEventListener('messageerror', onMessageError);
    signal?.addEventListener('abort', onAbort, { once: true });
    targetWorker.postMessage(req, transfer);
  });
}

/**
 * 将图片 Blob 缩放到模型输入尺寸（480×480 或 640×640，bilinear 无保持比例）并提取 RGBA 缓冲，
 * 读取完立即归零临时 Canvas 与关闭 ImageBitmap，避免移动端 GPU 纹理泄漏。
 */
async function extractResizedRgbaForLayout(
  sourceBlob: Blob,
  targetSize: number,
): Promise<{ rgbaBuffer: ArrayBuffer; origWidth: number; origHeight: number }> {
  let bitmap: ImageBitmap | null = null;
  let htmlImg: HTMLImageElement | null = null;
  let objectUrl: string | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    let source: CanvasImageSource;
    let origWidth = 0;
    let origHeight = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(sourceBlob, {
          imageOrientation: 'from-image',
        });
        source = bitmap;
        origWidth = bitmap.width;
        origHeight = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (!bitmap) {
      objectUrl = URL.createObjectURL(sourceBlob);
      htmlImg = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('无法解码待检测图像'));
        el.src = objectUrl!;
      });
      source = htmlImg;
      origWidth = htmlImg.naturalWidth || htmlImg.width;
      origHeight = htmlImg.naturalHeight || htmlImg.height;
    }

    if (origWidth <= 0 || origHeight <= 0) {
      throw new Error(`图像尺寸无效 (${origWidth}x${origHeight})`);
    }

    canvas = document.createElement('canvas');
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('无法获取 Canvas 2D 上下文');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetSize, targetSize);
    ctx.drawImage(source!, 0, 0, targetSize, targetSize);

    const imgData = ctx.getImageData(0, 0, targetSize, targetSize);
    // 拷贝独立 ArrayBuffer 供 Transferable 零拷贝送入 Worker
    const copy = new Uint8Array(imgData.data.byteLength);
    copy.set(imgData.data);
    return {
      rgbaBuffer: copy.buffer,
      origWidth,
      origHeight,
    };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
    if (htmlImg) {
      htmlImg.src = '';
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

/**
 * 主动释放端侧 ONNX Session 并回收 Worker 内存（例如切换模型或清理缓存时调用）。
 */
export async function releaseOnnxLayoutEngine(): Promise<void> {
  const runRelease = async (): Promise<void> => {
    clearWorkerIdleTimer();
    const targetWorker = worker;
    if (!targetWorker) {
      loadedModelId = null;
      updateStats({ loadedModelId: null });
      return;
    }
    try {
      await postWorkerRequest({ type: 'release', id: nextReqId++ }, [], 2000);
    } catch {
      // ignore
    } finally {
      terminateWorkerNow(targetWorker);
    }
  };

  const chained = serialQueue.then(runRelease);
  serialQueue = chained.catch(() => undefined);
  await chained;
}

/**
 * 执行一次串行端侧 ONNX 文档版面检测并返回结构化状态（fused / degraded+reason）。
 * - 供拍题页透明展示端侧模型实际运行状态与降级原因；
 * - 串行队列保证同一时刻仅跑一帧，严防移动端 WebView 峰值内存飙升；
 * - 闲置 65 秒后自动释放 Worker。
 */
export async function detectDocumentLayoutOnDeviceDetailed(
  imageBlob: Blob,
  modelId: OnnxLayoutModelId,
  options?: {
    signal?: AbortSignal;
    scoreThreshold?: number;
    timeoutMs?: number;
  },
): Promise<OnnxLayoutDetailedOutcome> {
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
    return { status: 'degraded', reason: 'unsupported' };
  }
  if (options?.signal?.aborted) {
    return { status: 'degraded', reason: 'timeout' };
  }

  // 快速检查模型是否已下载（避免未下载时启动 Worker）
  let meta: Awaited<ReturnType<typeof getStoredModelMeta>>;
  try {
    meta = await getStoredModelMeta(modelId);
  } catch {
    return { status: 'degraded', reason: 'error' };
  }
  if (!meta) {
    return { status: 'degraded', reason: 'model_not_downloaded' };
  }

  const runTask = async (): Promise<OnnxLayoutDetailedOutcome> => {
    if (options?.signal?.aborted) {
      return { status: 'degraded', reason: 'timeout' };
    }
    clearWorkerIdleTimer();

    const spec = ONNX_LAYOUT_MODEL_SPECS[modelId];
    const isLargeModel =
      modelId === 'pp_doclayout_l_int8' || modelId === 'pp_doclayout_plus_l';
    const defaultTimeoutMs = isLargeModel ? 25_000 : INFERENCE_HARD_TIMEOUT_MS;
    const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
    const initTimeoutMs = Math.max(timeoutMs, isLargeModel ? 30_000 : 15_000);
    const totalStart = performance.now();

    try {
      // 1. 如尚未加载或模型已切换，先从 IndexedDB 加载权重初始化单线程 WASM Session
      if (!worker || loadedModelId !== modelId) {
        const storedBuf = await getStoredModelBuffer(modelId);
        if (!storedBuf) {
          return { status: 'degraded', reason: 'model_not_downloaded' };
        }
        if (options?.signal?.aborted) {
          return { status: 'degraded', reason: 'timeout' };
        }
        // 直接 Transferable 移交独立的 IndexedDB 返回缓冲，消除冗余 .slice(0) 峰值拷贝
        await postWorkerRequest(
          {
            type: 'init',
            id: nextReqId++,
            modelId,
            modelBuffer: storedBuf,
            wasmBaseUrl: resolveOrtWasmBaseUrl(),
          },
          [storedBuf],
          initTimeoutMs,
          options?.signal,
        );
        loadedModelId = modelId;
        updateStats({ loadedModelId: modelId });
      }

      if (options?.signal?.aborted) {
        return { status: 'degraded', reason: 'timeout' };
      }

      // 2. 在主线程离屏 Canvas 缩放至 480×480 / 640×640 并立即释放 Canvas
      const { rgbaBuffer, origWidth, origHeight } = await extractResizedRgbaForLayout(
        imageBlob,
        spec.inputSize,
      );
      if (options?.signal?.aborted) {
        return { status: 'degraded', reason: 'timeout' };
      }

      // 3. Transferable 送入独立 Worker 执行推理与解码
      const activeWorker = ensureWorker();
      const resp = await postWorkerRequest<
        Extract<LayoutWorkerResponse, { type: 'detect_ok' }>
      >(
        {
          type: 'detect',
          id: nextReqId++,
          modelId,
          rgbaBuffer,
          targetSize: spec.inputSize,
          origWidth,
          origHeight,
          scoreThreshold: options?.scoreThreshold ?? 0.32,
        },
        [rgbaBuffer],
        timeoutMs,
        options?.signal,
      );

      const totalMs = Math.max(1, Math.round(performance.now() - totalStart));
      updateStats({
        loadedModelId: modelId,
        lastDurationMs: totalMs,
        lastBlockCount: resp.blocks.length,
        lastError: null,
        lastRunAt: Date.now(),
      });
      scheduleWorkerIdleTerminate(activeWorker);

      appLogger.info('vlm', `端侧 ONNX 版面检测完成 (${spec.name}, ${resp.blocks.length} 块, ${totalMs}ms)`, {
        modelId,
        blocksCount: resp.blocks.length,
        workerMs: resp.durationMs,
        totalMs,
      });

      if (resp.blocks.length === 0) {
        return { status: 'degraded', reason: 'empty' };
      }

      return {
        status: 'fused',
        result: {
          blocks: resp.blocks,
          modelId,
          durationMs: totalMs,
          imageWidth: origWidth,
          imageHeight: origHeight,
        },
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTimeoutOrAbort =
        Boolean(options?.signal?.aborted) ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        /超时|timeout|aborted/i.test(errMsg);
      // 异常后重置会话状态并回收 Worker，避免后续推理复用失效 Session 永久失败
      terminateWorkerNow();
      updateStats({
        lastError: errMsg,
        lastRunAt: Date.now(),
      });
      appLogger.warn('vlm', '端侧 ONNX 版面检测异常或超时，已无感降级回纯 VLM + CV 管线', {
        modelId,
        error: errMsg,
      });
      return { status: 'degraded', reason: isTimeoutOrAbort ? 'timeout' : 'error' };
    }
  };

  // 严格串行调度，防止并发推理导致移动端内存峰值翻倍
  let outcome: OnnxLayoutDetailedOutcome = { status: 'degraded', reason: 'error' };
  const chained = serialQueue.then(async () => {
    outcome = await runTask();
  });
  serialQueue = chained.catch(() => undefined);
  await chained;
  return outcome;
}

/**
 * 执行一次串行端侧 ONNX 文档版面检测（兼容旧签名，仅返回结果或 null）。
 */
export async function detectDocumentLayoutOnDevice(
  imageBlob: Blob,
  modelId: OnnxLayoutModelId,
  options?: {
    signal?: AbortSignal;
    scoreThreshold?: number;
    timeoutMs?: number;
  },
): Promise<OnnxLayoutDetectionResult | null> {
  const outcome = await detectDocumentLayoutOnDeviceDetailed(imageBlob, modelId, options);
  return outcome.status === 'fused' ? outcome.result : null;
}
