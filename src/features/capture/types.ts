import type { BBox, CapturePipelineMode, CleanMode } from '../../types/schema';
import type {
  OnnxLayoutBlock,
  OnnxLayoutDegradeReason,
} from '../../services/layout/layoutTypes';
import type {
  NativeOcrEngine,
  NativeOcrLine,
} from '../../services/layout/nativeOcrUtils';

/**
 * 归一化后的拍摄原图结构（与 normalizeImageFile 返回一致，不常驻 2-3MB dataUrl）
 */
interface NormalizedImage {
  blob: Blob;
  width: number;
  height: number;
}

/**
 * 编辑态插图草稿
 */
export interface DraftFigure {
  id: string;
  bbox: BBox;
  cleanMode: CleanMode;
  /** 用户使用「擦笔迹」白笔涂抹后的自定义图像（当 bbox 或 cleanMode 变化时自动清除重置） */
  customBlob?: Blob;
  /** 跨页合并时记录的源页图像 Blob（缺省时使用当前所属页的 normalizedImage.blob） */
  sourceImageBlob?: Blob;
  /** 跨页合并时记录的源题框坐标（供防切边裁剪与排除禁区计算使用） */
  sourceClampBBox?: BBox;
  /** 跨页合并时记录的源页端侧 ONNX 版面块 */
  sourceOnnxLayoutBlocks?: OnnxLayoutBlock[];
  /** 跨页合并时记录的源页原生高分 OCR 文本行 */
  sourceNativeOcrLines?: NativeOcrLine[];
  /** 经 smiles-drawer 校验通过的单分子规范 SMILES（仅限单个独立有机分子） */
  smiles?: string;
  /** 插图展示模式：默认原图裁剪，可选 AI 矢量重绘 */
  renderMode?: 'image' | 'vector';
}

/**
 * 两段式流水线中单题 OCR 识字状态
 */
export type DraftQuestionOcrStatus = 'idle' | 'recognizing' | 'done' | 'error';

/**
 * 编辑态错题草稿
 */
export interface DraftQuestion {
  tempId: string;
  /** 阶段一快速定位提取的简短题号标签（如 "第12题"），可选 */
  label?: string;
  questionBBox: BBox;
  renderMode: 'hybrid' | 'crop_only';
  /** 仅裁剪模式及入库原题截图使用的像素净化模式 */
  cropCleanMode: CleanMode;
  subject: string;
  tags: string[];
  markdownContent: string;
  figures: DraftFigure[];
  answerSpaceMm: number;
  /** 该题是否存在人工手写错题标记（画圈、打叉 ×、星号 ★、荧光笔、下划线、红笔批注等） */
  isMarked: boolean;
  /** VLM 给出的标记依据说明 */
  markReason?: string;
  /** 是否勾选存入错题本 */
  selected: boolean;
  /** 兼容历史字段：标记依据说明 */
  markEvidence?: string;
  /** 仅裁剪模式下用户使用「擦笔迹」涂抹后的原题图像（当 questionBBox 或 cropCleanMode 变化时自动清除重置） */
  customCropBlob?: Blob;
  /** 标识是否为手动补画的新题框 */
  isManual?: boolean;
  /** 两段式流水线单题识字状态（idle = 仅定位未识字，recognizing = 正在并发识字，done = 已完成，error = 失败） */
  ocrStatus?: DraftQuestionOcrStatus;
  /** 单题重新识别/并发识字中的加载状态 */
  recognizing?: boolean;
  /** 单题重新识别错误信息 */
  recognizeError?: string | null;
  /** 单题重新识别解析失败时的原始返回文本 */
  recognizeRawOutput?: string;
}

/**
 * 多图批量处理队列中单页任务状态
 */
type PageTaskStatus =
  | 'queued'
  | 'normalizing'
  | 'recognizing'
  | 'ready'
  | 'error';

/**
 * 多图批量队列中的单页任务模型
 */
export interface PageTask {
  id: string;
  file: File;
  fileName: string;
  /** 顶部缩略图预览 ObjectURL（替换、移除或组件卸载时需及时 revokeObjectURL） */
  thumbnailUrl: string;
  status: PageTaskStatus;
  normalizedImage: NormalizedImage | null;
  questions: DraftQuestion[];
  selectedQuestionId: string | null;
  errorStage: 'normalize' | 'recognize' | null;
  errorMessage: string | null;
  rawVlmOutput: string;
  recognizedEmptyHint: boolean;
  /** 本页执行时采用的流水线模式 */
  pipelineMode?: CapturePipelineMode;
  /** 阶段一全页定位耗时（或单次整页总耗时），单位毫秒 */
  layoutDurationMs?: number;
  /** 阶段二并发识字总耗时，单位毫秒 */
  ocrDurationMs?: number;
  /** 阶段一全页定位是否正处于 SSE 流式逐框推送中 */
  streamingLayout?: boolean;
  /** 流式定位期间已实时发现的题框计数 */
  streamedCount?: number;
  /** 端侧 ONNX 文档版面检测结果块（仅当用户开启且推理成功时填充） */
  onnxLayoutBlocks?: OnnxLayoutBlock[];
  /** 端侧 ONNX 推理耗时（毫秒） */
  onnxLayoutDurationMs?: number;
  /** 端侧 ONNX 运行状态（供拍题页透明展示融合耗时或降级原因） */
  onnxLayoutStatus?: 'fused' | 'degraded' | 'disabled';
  /** 端侧 ONNX 降级原因 */
  onnxLayoutDegradeReason?: OnnxLayoutDegradeReason;
  /** 原生高分 OCR 文本行坐标骨架（iOS Vision / Android ML Kit） */
  nativeOcrLines?: NativeOcrLine[];
  /** 原生高分 OCR 引擎标识 */
  nativeOcrEngine?: NativeOcrEngine;
  /** 原生高分 OCR 耗时（毫秒） */
  nativeOcrDurationMs?: number;
  /** 本页是否已入库保存（避免重复入库） */
  saved: boolean;
  /** 本页已入库保存的题目 ID 列表 */
  savedIds: string[];
}

/**
 * 默认答题留白高度（毫米）
 */
export const DEFAULT_ANSWER_SPACE_MM = 40;

/**
 * 常见学科快捷选项
 */
export const COMMON_SUBJECTS = [
  '数学',
  '物理',
  '化学',
  '语文',
  '英语',
  '生物',
  '地理',
  '历史',
  '政治',
  '未分类',
] as const;

/**
 * 像素净化模式显示配置
 */
export const CLEAN_MODE_OPTIONS: ReadonlyArray<{
  value: CleanMode;
  label: string;
  shortLabel: string;
}> = [
  { value: 'remove_red_blue', label: '去红蓝笔迹', shortLabel: '去红蓝' },
  { value: 'bw_enhance', label: '黑白去阴影', shortLabel: '黑白增强' },
  { value: 'original', label: '保留原图', shortLabel: '原图' },
];

/**
 * 生成安全的本地唯一 ID（统一委托 utils/id，兼容非 HTTPS 局域网调试与旧版 WebView）
 */
export { generateLocalId } from '../../utils/id';

/**
 * 将坐标值约束到 0-1000 整数区间
 */
export function clampCoord1000(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1000, Math.max(0, value)));
}

/**
 * 规范化 BBox 坐标，保证 0-1000 范围、ymin < ymax、xmin < xmax 且满足最小尺寸
 */
export function normalizeBBox(bbox: BBox, minSize = 10): BBox {
  let y1 = clampCoord1000(bbox[0]);
  let x1 = clampCoord1000(bbox[1]);
  let y2 = clampCoord1000(bbox[2]);
  let x2 = clampCoord1000(bbox[3]);

  if (y1 > y2) [y1, y2] = [y2, y1];
  if (x1 > x2) [x1, x2] = [x2, x1];

  if (y2 - y1 < minSize) {
    if (y1 + minSize <= 1000) {
      y2 = y1 + minSize;
    } else {
      y1 = Math.max(0, 1000 - minSize);
      y2 = 1000;
    }
  }

  if (x2 - x1 < minSize) {
    if (x1 + minSize <= 1000) {
      x2 = x1 + minSize;
    } else {
      x1 = Math.max(0, 1000 - minSize);
      x2 = 1000;
    }
  }

  return [y1, x1, y2, x2];
}

/**
 * 生成题目内下一个不重复的插图 ID（如 FIG_0, FIG_1）
 */
export function getNextFigureId(figures: ReadonlyArray<{ id: string }>): string {
  const used = new Set(figures.map((fig) => fig.id));
  let idx = 0;
  while (used.has(`FIG_${idx}`)) {
    idx += 1;
  }
  return `FIG_${idx}`;
}
