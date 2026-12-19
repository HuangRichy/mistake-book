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
  license: 'Apache-2.0';
  /** 正方形缩放输入边长（S = 480, M = 640），均采用 bilinear 无保持比例缩放 */
  inputSize: number;
  /** 预期模型文件大小（字节，实测核验） */
  expectedBytes: number;
  /** 最低合法字节门限（防误存 HTML / LFS 指针文本） */
  minValidBytes: number;
  /** 官方/镜像源实测 SHA-256（自定义 URL 时不强制校验，仅做魔数与体积校验） */
  sha256: string;
  urls: {
    huggingface: string;
    hf_mirror: string;
  };
}

/**
 * 第 0 步沙盒实测核验的 PP-DocLayout-S / PP-DocLayout-M 23 类标签表
 * （与 PaddlePaddle 官方 inference.yml 完全一致）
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

export const PP_DOCLAYOUT_MEAN: readonly [number, number, number] = [0.485, 0.456, 0.406];
export const PP_DOCLAYOUT_STD: readonly [number, number, number] = [0.229, 0.224, 0.225];

/**
 * 第一期仅集成前后处理完全同构（2-input `image` + `scale_factor` / 2-output `[N,6]` + `[1]`）
 * 的 Apache-2.0 PaddlePaddle PP-DocLayout-S / PP-DocLayout-M 轻量系列。
 */
export const ONNX_LAYOUT_MODEL_SPECS: Record<OnnxLayoutModelId, OnnxLayoutModelSpec> = {
  pp_doclayout_s: {
    id: 'pp_doclayout_s',
    name: 'PP-DocLayout-S',
    license: 'Apache-2.0',
    inputSize: 480,
    expectedBytes: 4_917_852,
    minValidBytes: 1_000_000,
    sha256: '33688dbee1c23e34b81777e97cb428eb40f24b242c02b5f623484959e830aec8',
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
    license: 'Apache-2.0',
    inputSize: 640,
    expectedBytes: 23_484_258,
    minValidBytes: 5_000_000,
    sha256: '7a1b6fe535dbda80c8545b6ce404c5f51cb56a0e9f852f9b3b25311a15224a6b',
    urls: {
      huggingface:
        'https://huggingface.co/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx',
      hf_mirror:
        'https://hf-mirror.com/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx',
    },
  },
};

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
      return 'header_footer';
    case 'text':
    case 'abstract':
    case 'content':
    case 'reference':
    case 'algorithm':
    case 'aside_text':
      return 'text';
    default:
      return 'other';
  }
}
