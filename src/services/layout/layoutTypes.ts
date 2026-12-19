import type {
  BBox,
  OnnxLayoutDownloadSource,
  OnnxLayoutModelId,
} from '../../types/schema';

export type OnnxLayoutCategory =
  | 'text'
  | 'title'
  | 'figure'
  | 'formula'
  | 'table'
  | 'header_footer'
  | 'other';

export type OnnxLayoutTier = 'lite' | 'balanced' | 'advanced' | 'flagship';

export interface OnnxLayoutBlock {
  category: OnnxLayoutCategory;
  rawLabel: string;
  classId: number;
  /** 归一化坐标 [ymin, xmin, ymax, xmax] ∈ [0, 1000] */
  bbox: BBox;
  score: number;
}

export interface OnnxLayoutDetectionResult {
  blocks: OnnxLayoutBlock[];
  modelId: OnnxLayoutModelId;
  durationMs: number;
  imageWidth: number;
  imageHeight: number;
}

export type OnnxLayoutDegradeReason =
  | 'model_not_downloaded'
  | 'timeout'
  | 'unsupported'
  | 'empty'
  | 'error';

export type OnnxLayoutDetailedOutcome =
  | { status: 'fused'; result: OnnxLayoutDetectionResult }
  | { status: 'degraded'; reason: OnnxLayoutDegradeReason }
  | { status: 'disabled' };

export interface OnnxLayoutModelSpec {
  id: OnnxLayoutModelId;
  name: string;
  tier: OnnxLayoutTier;
  license: 'Apache-2.0';
  /** 正方形缩放输入边长（S = 480, M = 640, L-INT8 = 640, plus-L = 800） */
  inputSize: number;
  /** 预期模型文件大小（字节，实测核验） */
  expectedBytes: number;
  /** 最低合法字节门限（防误存 HTML / LFS 指针文本） */
  minValidBytes: number;
  /** 官方/镜像源实测 SHA-256（自定义 URL 时不强制校验，仅做魔数与体积校验） */
  sha256: string;
  /** 模型输出 class_id -> 原始标签映射表 */
  labels: readonly string[];
  /** 输入归一化均值/标准差（RGB [0, 1] 之后执行 (x - mean) / std） */
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
  urls: {
    huggingface: string;
    hf_mirror: string;
  };
}

/**
 * 沙盒实测核验的 PP-DocLayout-S / PP-DocLayout-M / PP-DocLayout-L-INT8 23 类标签表
 * （与 PaddlePaddle 官方 inference.yml / Ralutet labels.json 完全一致）
 */
export const PP_DOCLAYOUT_LABELS: readonly string[] = [
  'paragraph_title', // 0
  'image', // 1
  'text', // 2
  'number', // 3
  'abstract', // 4
  'content', // 5
  'figure_title', // 6
  'formula', // 7
  'table', // 8
  'table_title', // 9
  'reference', // 10
  'doc_title', // 11
  'footnote', // 12
  'header', // 13
  'algorithm', // 14
  'footer', // 15
  'seal', // 16
  'chart_title', // 17
  'chart', // 18
  'formula_number', // 19
  'header_image', // 20
  'footer_image', // 21
  'aside_text', // 22
] as const;

/**
 * 沙盒实测核验的 PaddlePaddle/PP-DocLayout_plus-L_onnx 20 类官方标签表
 */
export const PP_DOCLAYOUT_PLUS_L_LABELS: readonly string[] = [
  'paragraph_title', // 0
  'image', // 1
  'text', // 2
  'number', // 3
  'abstract', // 4
  'content', // 5
  'figure_title', // 6
  'formula', // 7
  'table', // 8
  'reference', // 9
  'doc_title', // 10
  'footnote', // 11
  'header', // 12
  'algorithm', // 13
  'footer', // 14
  'seal', // 15
  'chart', // 16
  'formula_number', // 17
  'aside_text', // 18
  'reference_content', // 19
] as const;

export const PP_DOCLAYOUT_MEAN: readonly [number, number, number] = [0.485, 0.456, 0.406];
export const PP_DOCLAYOUT_STD: readonly [number, number, number] = [0.229, 0.224, 0.225];

/** 官方 PaddlePaddle PP-DocLayout-L / plus-L inference.yml: mean=0, std=1 (仅归一化至 [0, 1]) */
export const PP_DOCLAYOUT_ZERO_MEAN: readonly [number, number, number] = [0, 0, 0];
export const PP_DOCLAYOUT_UNIT_STD: readonly [number, number, number] = [1, 1, 1];

export const ONNX_LAYOUT_MODEL_ORDER: readonly OnnxLayoutModelId[] = [
  'pp_doclayout_s',
  'pp_doclayout_m',
  'pp_doclayout_l_int8',
  'pp_doclayout_plus_l',
];

/**
 * 四档全 Apache-2.0 端侧文档版面检测模型（均按需下载存 IndexedDB，绝不打入产物或 Git）：
 * - pp_doclayout_s: 极速轻量档（4.7 MB, 480x480）
 * - pp_doclayout_m: 均衡标准档（22.4 MB, 640x640）
 * - pp_doclayout_l_int8: 高精度进阶档（32.0 MB, 640x640，推荐 iPhone 16e 等 8GB 手机）
 * - pp_doclayout_plus_l: 旗舰满血档（123.7 MB, 800x800，推荐 iPad M2 及桌面端）
 */
export const ONNX_LAYOUT_MODEL_SPECS: Record<OnnxLayoutModelId, OnnxLayoutModelSpec> = {
  pp_doclayout_s: {
    id: 'pp_doclayout_s',
    name: 'PP-DocLayout-S',
    tier: 'lite',
    license: 'Apache-2.0',
    inputSize: 480,
    expectedBytes: 4_917_852,
    minValidBytes: 1_000_000,
    sha256: '33688dbee1c23e34b81777e97cb428eb40f24b242c02b5f623484959e830aec8',
    labels: PP_DOCLAYOUT_LABELS,
    mean: PP_DOCLAYOUT_MEAN,
    std: PP_DOCLAYOUT_STD,
    urls: {
      huggingface:
        'https://huggingface.co/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx',
      hf_mirror:
        'https://hf-mirror.com/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx',
    },
  },
  pp_doclayout_m: {
    id: 'pp_doclayout_m',
    name: 'PP-DocLayout-M',
    tier: 'balanced',
    license: 'Apache-2.0',
    inputSize: 640,
    expectedBytes: 23_484_258,
    minValidBytes: 5_000_000,
    sha256: '7a1b6fe535dbda80c8545b6ce404c5f51cb56a0e9f852f9b3b25311a15224a6b',
    labels: PP_DOCLAYOUT_LABELS,
    mean: PP_DOCLAYOUT_MEAN,
    std: PP_DOCLAYOUT_STD,
    urls: {
      huggingface:
        'https://huggingface.co/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx',
      hf_mirror:
        'https://hf-mirror.com/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx',
    },
  },
  pp_doclayout_l_int8: {
    id: 'pp_doclayout_l_int8',
    name: 'PP-DocLayout-L (INT8)',
    tier: 'advanced',
    license: 'Apache-2.0',
    inputSize: 640,
    expectedBytes: 33_581_278,
    minValidBytes: 10_000_000,
    sha256: '9ce1ea78167419015fc8880e0e7baca9016131b1f456f6f0210ad517474dfbeb',
    labels: PP_DOCLAYOUT_LABELS,
    mean: PP_DOCLAYOUT_ZERO_MEAN,
    std: PP_DOCLAYOUT_UNIT_STD,
    urls: {
      huggingface:
        'https://huggingface.co/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx',
      hf_mirror:
        'https://hf-mirror.com/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx',
    },
  },
  pp_doclayout_plus_l: {
    id: 'pp_doclayout_plus_l',
    name: 'PP-DocLayout_plus-L',
    tier: 'flagship',
    license: 'Apache-2.0',
    inputSize: 800,
    expectedBytes: 129_736_329,
    minValidBytes: 40_000_000,
    sha256: '77afb2caa74dd13240d087d2eced91d7fcd2caebd16006a0a66162fc8707ff0e',
    labels: PP_DOCLAYOUT_PLUS_L_LABELS,
    mean: PP_DOCLAYOUT_ZERO_MEAN,
    std: PP_DOCLAYOUT_UNIT_STD,
    urls: {
      huggingface:
        'https://huggingface.co/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx',
      hf_mirror:
        'https://hf-mirror.com/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx',
    },
  },
};

export interface DeviceLayoutHint {
  viewportWidth: number;
  viewportHeight?: number;
  deviceMemoryGb?: number;
  userAgent?: string;
  maxTouchPoints?: number;
}

export function isNarrowPhoneViewport(viewportWidth: number): boolean {
  return Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth < 600;
}

/**
 * 基于运行设备特征自动推荐最合适的端侧版面模型档位：
 * - iPad / 大屏桌面（宽 >= 900px 或 iPadOS UA）推荐旗舰满血档 pp_doclayout_plus_l；
 * - 现代手机（如 iPhone 16e / 8GB 内存设备）推荐高精度进阶档 pp_doclayout_l_int8；
 * - 极低内存旧设备（明确上报 <= 3GB）回退推荐轻量档 pp_doclayout_s。
 */
export function recommendOnnxLayoutModel(hint: DeviceLayoutHint): OnnxLayoutModelId {
  const width = Number.isFinite(hint.viewportWidth) ? hint.viewportWidth : 0;
  const ua = (hint.userAgent ?? '').toLowerCase();
  const isIpad =
    ua.includes('ipad') ||
    (ua.includes('macintosh') && (hint.maxTouchPoints ?? 0) > 1);
  if (
    typeof hint.deviceMemoryGb === 'number' &&
    Number.isFinite(hint.deviceMemoryGb) &&
    hint.deviceMemoryGb > 0 &&
    hint.deviceMemoryGb <= 3
  ) {
    return 'pp_doclayout_s';
  }
  if (isIpad || width >= 900) {
    return 'pp_doclayout_plus_l';
  }
  return 'pp_doclayout_l_int8';
}

export function resolveModelDownloadUrl(
  modelId: OnnxLayoutModelId,
  source: OnnxLayoutDownloadSource,
  customUrl?: string,
): string {
  if (source === 'custom') {
    return (customUrl ?? '').trim();
  }
  const spec = ONNX_LAYOUT_MODEL_SPECS[modelId] ?? ONNX_LAYOUT_MODEL_SPECS.pp_doclayout_s;
  return source === 'hf_mirror' ? spec.urls.hf_mirror : spec.urls.huggingface;
}

export function mapRawLabelToCategory(rawLabel: string): OnnxLayoutCategory {
  switch (rawLabel) {
    case 'image':
    case 'chart':
    case 'seal':
      return 'figure';
    case 'formula':
    case 'formula_number':
    case 'display_formula':
    case 'inline_formula':
      return 'formula';
    case 'table':
      return 'table';
    case 'paragraph_title':
    case 'doc_title':
    case 'figure_title':
    case 'table_title':
    case 'chart_title':
      return 'title';
    case 'header':
    case 'footer':
    case 'header_image':
    case 'footer_image':
    case 'number':
    case 'footnote':
    case 'vision_footnote':
      return 'header_footer';
    case 'text':
    case 'abstract':
    case 'content':
    case 'reference':
    case 'reference_content':
    case 'algorithm':
    case 'aside_text':
    case 'vertical_text':
      return 'text';
    default:
      return 'other';
  }
}
