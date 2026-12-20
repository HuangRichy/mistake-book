/**
 * 可扩展的端侧去手写模型抽象接口（DehandwritingProvider）。
 *
 * 注（v0.4.0-snapshot.3 沙盒核查结论）：
 * 当前公开可直链下载的开源去手写权重中，暂无同时满足以下 4 项硬准入门槛的 ONNX 模型：
 * 1) Apache-2.0 / MIT 商业友好协议；
 * 2) 体积 <= 25 MB；
 * 3) 单线程 onnxruntime-web WASM 推理；
 * 4) 去除 3–5px 粗黑手写干扰线同时清晰保留 1–2px 细黑化学键线与函数曲线。
 * （已核查的 guoguo27/handwriting-segmenter 虽为 Apache-2.0，但 finetuned_e.onnx 为 168.01 MB
 * 且官方 README 明确提示平滑印刷曲线易被误判为手写；Dragjon/Oscanner 为 GPL-3.0 协议不符合红线。）
 * 因此本版本不内置任何低画质或协议不明权重，仅保留此抽象接口供后续接入合格模型。
 */

export interface DehandwritingModelSpec {
  id: string;
  name: string;
  license: 'Apache-2.0' | 'MIT';
  inputSize: number;
  expectedBytes: number;
  sha256: string;
  downloadUrl: string;
}

export interface DehandwritingInferenceOptions {
  signal?: AbortSignal;
  /** 可选掩码阈值（0–1），具体含义由 Provider 实现决定 */
  threshold?: number;
  /** 单张裁剪图推理硬超时（毫秒） */
  timeoutMs?: number;
}

export interface DehandwritingResult {
  /** 处理后的单张插图图像 Blob（通常为 PNG） */
  cleanedBlob: Blob;
  /** 推理耗时（毫秒） */
  durationMs: number;
  /** 实际使用的 Provider ID */
  providerId: string;
}

export interface DehandwritingProvider {
  readonly id: string;
  readonly spec: DehandwritingModelSpec;
  /** 检查模型是否已就绪（例如权重已通过 SHA-256 校验落盘至 IndexedDB） */
  isReady(): Promise<boolean>;
  /** 仅对单张插图裁剪图执行局部去黑笔推理（严禁直接输入整页大图） */
  eraseHandwriting(
    figureBlob: Blob,
    options?: DehandwritingInferenceOptions,
  ): Promise<DehandwritingResult>;
  /** 主动释放会话与 Worker 内存 */
  release(): Promise<void>;
}

let activeProvider: DehandwritingProvider | null = null;

export function registerDehandwritingProvider(
  provider: DehandwritingProvider | null,
): void {
  activeProvider = provider;
}

export function getActiveDehandwritingProvider(): DehandwritingProvider | null {
  return activeProvider;
}
