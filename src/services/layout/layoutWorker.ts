/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import type { OnnxLayoutModelId } from '../../types/schema';
import {
  decodePPDocLayoutOutput,
  preprocessRgbaToChwTensor,
} from './layoutPostprocess';
import { ONNX_LAYOUT_MODEL_SPECS, type OnnxLayoutBlock } from './layoutTypes';

export type LayoutWorkerRequest =
  | {
      type: 'init';
      id: number;
      modelId: OnnxLayoutModelId;
      modelBuffer: ArrayBuffer;
      wasmBaseUrl: string;
    }
  | {
      type: 'detect';
      id: number;
      modelId: OnnxLayoutModelId;
      rgbaBuffer: ArrayBuffer;
      targetSize: number;
      origWidth: number;
      origHeight: number;
      scoreThreshold?: number;
    }
  | {
      type: 'release';
      id: number;
    };

export type LayoutWorkerResponse =
  | {
      type: 'init_ok';
      id: number;
      modelId: OnnxLayoutModelId;
    }
  | {
      type: 'detect_ok';
      id: number;
      modelId: OnnxLayoutModelId;
      blocks: OnnxLayoutBlock[];
      durationMs: number;
    }
  | {
      type: 'release_ok';
      id: number;
    }
  | {
      type: 'error';
      id: number;
      message: string;
    };

const IDLE_RELEASE_MS = 60_000;

let activeSession: ort.InferenceSession | null = null;
let activeModelId: OnnxLayoutModelId | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

async function releaseSessionNow(): Promise<void> {
  clearIdleTimer();
  const sess = activeSession;
  activeSession = null;
  activeModelId = null;
  if (sess) {
    try {
      await sess.release();
    } catch {
      // 忽略会话释放异常
    }
  }
}

function scheduleIdleRelease(): void {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    void releaseSessionNow();
  }, IDLE_RELEASE_MS);
}

self.onmessage = async (event: MessageEvent<LayoutWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  try {
    if (msg.type === 'release') {
      await releaseSessionNow();
      const res: LayoutWorkerResponse = { type: 'release_ok', id: msg.id };
      self.postMessage(res);
      return;
    }

    if (msg.type === 'init') {
      await releaseSessionNow();

      // 强制单线程 WASM + 禁用二次代理（兼容无 SharedArrayBuffer 的 iOS/Android Capacitor 与鸿蒙 ArkWeb）
      // wasmPaths 交由 onnxruntime-web/wasm 内置 Vite 资产 URL 解析，确保全包仅保留单份 .wasm
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      if (msg.wasmBaseUrl) {
        ort.env.wasm.wasmPaths = msg.wasmBaseUrl;
      }

      const bytes = new Uint8Array(msg.modelBuffer);
      activeSession = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      activeModelId = msg.modelId;
      scheduleIdleRelease();

      const res: LayoutWorkerResponse = {
        type: 'init_ok',
        id: msg.id,
        modelId: msg.modelId,
      };
      self.postMessage(res);
      return;
    }

    if (msg.type === 'detect') {
      if (!activeSession || activeModelId !== msg.modelId) {
        throw new Error(`ONNX Session 未初始化或模型不匹配（期望 ${msg.modelId}）`);
      }

      clearIdleTimer();
      const t0 = performance.now();
      const spec = ONNX_LAYOUT_MODEL_SPECS[msg.modelId];
      const targetSize = msg.targetSize || spec.inputSize;
      const rgba = new Uint8Array(msg.rgbaBuffer);
      const chw = preprocessRgbaToChwTensor(rgba, targetSize, targetSize);

      const imageTensor = new ort.Tensor('float32', chw, [1, 3, targetSize, targetSize]);
      const scaleFactorTensor = new ort.Tensor(
        'float32',
        new Float32Array([targetSize / msg.origHeight, targetSize / msg.origWidth]),
        [1, 2],
      );
      let imShapeTensor: ort.Tensor | null = null;
      let outputs: Record<string, ort.Tensor> | null = null;

      try {
        const feeds: Record<string, ort.Tensor> = {};
        for (const inputName of activeSession.inputNames) {
          if (inputName === 'image') {
            feeds[inputName] = imageTensor;
          } else if (inputName === 'scale_factor') {
            feeds[inputName] = scaleFactorTensor;
          } else if (inputName === 'im_shape') {
            imShapeTensor = new ort.Tensor(
              'float32',
              new Float32Array([targetSize, targetSize]),
              [1, 2],
            );
            feeds[inputName] = imShapeTensor;
          }
        }
        // 兜底确保双输入节点写入
        if (!feeds.image) feeds.image = imageTensor;
        if (!feeds.scale_factor) feeds.scale_factor = scaleFactorTensor;

        outputs = await activeSession.run(feeds);

        const outNames = activeSession.outputNames;
        const detsTensor = outputs[outNames[0]];
        const numDetsTensor = outNames.length > 1 ? outputs[outNames[1]] : undefined;

        const detsData = detsTensor?.data as Float32Array | undefined;
        let numDets = detsData ? Math.floor(detsData.length / 6) : 0;
        if (numDetsTensor?.data && numDetsTensor.data.length > 0) {
          numDets = Number(numDetsTensor.data[0]);
        }

        const blocks = detsData
          ? decodePPDocLayoutOutput(
              detsData,
              numDets,
              msg.origWidth,
              msg.origHeight,
              {
                scoreThreshold: msg.scoreThreshold ?? 0.32,
              },
            )
          : [];

        const durationMs = Math.max(1, Math.round(performance.now() - t0));
        const res: LayoutWorkerResponse = {
          type: 'detect_ok',
          id: msg.id,
          modelId: msg.modelId,
          blocks,
          durationMs,
        };
        self.postMessage(res);
      } finally {
        // 推理完成立即显式释放全部输入/输出 Tensor，严防移动端 WebView 内存泄漏
        try {
          imageTensor.dispose();
        } catch {
          // ignore
        }
        try {
          scaleFactorTensor.dispose();
        } catch {
          // ignore
        }
        if (imShapeTensor) {
          try {
            imShapeTensor.dispose();
          } catch {
            // ignore
          }
        }
        if (outputs) {
          for (const tensor of Object.values(outputs)) {
            try {
              tensor.dispose();
            } catch {
              // ignore
            }
          }
        }
        scheduleIdleRelease();
      }
    }
  } catch (err) {
    const res: LayoutWorkerResponse = {
      type: 'error',
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
