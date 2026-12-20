import type { BBox } from '../../types/schema';
import {
  sanitizeNormalizedBBox,
  type QuestionBoxLike,
} from '../../utils/questionBoxRefiner';
import {
  mapRawLabelToCategory,
  PP_DOCLAYOUT_LABELS,
  PP_DOCLAYOUT_MEAN,
  PP_DOCLAYOUT_STD,
  type OnnxLayoutBlock,
} from './layoutTypes';

export interface DecodeLayoutOptions {
  /** 最低置信度过滤阈值（默认 0.32） */
  scoreThreshold?: number;
  /** 同类 NMS IoU 阈值（默认 0.48） */
  nmsIoUThreshold?: number;
  /** 跨类高度重叠去重 IoU 阈值（默认 0.82，例如 image 与 chart 重叠在同一块时保留高分项） */
  crossClassIoUThreshold?: number;
  /** 最大保留检测框数量（默认 100） */
  maxDetections?: number;
  /** 可选：模型专属 class_id -> rawLabel 映射表（默认使用 PP_DOCLAYOUT_LABELS） */
  labels?: readonly string[];
}

/**
 * 将已缩放至目标尺寸（480 / 640 / 800）的 RGBA 像素缓冲转为 NCHW float32 张量：
 * RGB 归一化至 [0, 1] 后执行 (x - mean) / std。
 */
export function preprocessRgbaToChwTensor(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  mean: readonly [number, number, number] = PP_DOCLAYOUT_MEAN,
  std: readonly [number, number, number] = PP_DOCLAYOUT_STD,
): Float32Array {
  const area = width * height;
  const out = new Float32Array(3 * area);
  const [m0, m1, m2] = mean;
  const [s0, s1, s2] = std;
  const inv255 = 1 / 255;

  const offG = area;
  const offB = area * 2;
  for (let i = 0; i < area; i += 1) {
    const p = i * 4;
    out[i] = (rgba[p] * inv255 - m0) / s0;
    out[offG + i] = (rgba[p + 1] * inv255 - m1) / s1;
    out[offB + i] = (rgba[p + 2] * inv255 - m2) / s2;
  }
  return out;
}

export function computeNormalizedIoU(a: BBox, b: BBox): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

export function computeIntersectionArea(a: BBox, b: BBox): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

export function computeBBoxArea(b: BBox): number {
  return Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
}

/**
 * 解码 PP-DocLayout-S / PP-DocLayout-M 实测输出张量：
 * - `detsData`: float32 [M, 6]，每行 [class_id, score, x1, y1, x2, y2]（原图像素坐标系）
 * - `numDets`: int32 标量，有效行数
 * 输出归一化至 [0, 1000] 的 [ymin, xmin, ymax, xmax] 列表，并执行类内 NMS 与跨类重复抑制。
 */
export function decodePPDocLayoutOutput(
  detsData: Float32Array | readonly number[],
  numDets: number,
  origWidth: number,
  origHeight: number,
  options: DecodeLayoutOptions = {},
): OnnxLayoutBlock[] {
  if (
    !detsData ||
    detsData.length < 6 ||
    !Number.isFinite(origWidth) ||
    !Number.isFinite(origHeight) ||
    origWidth <= 0 ||
    origHeight <= 0
  ) {
    return [];
  }

  const scoreThreshold = options.scoreThreshold ?? 0.32;
  const nmsIoUThreshold = options.nmsIoUThreshold ?? 0.48;
  const crossClassIoUThreshold = options.crossClassIoUThreshold ?? 0.82;
  const maxDetections = options.maxDetections ?? 100;

  const maxRowsByLen = Math.floor(detsData.length / 6);
  const validRows = Number.isFinite(numDets)
    ? Math.max(0, Math.min(maxRowsByLen, Math.floor(numDets)))
    : maxRowsByLen;

  const candidates: OnnxLayoutBlock[] = [];
  for (let i = 0; i < validRows; i += 1) {
    const base = i * 6;
    const rawCls = Number(detsData[base]);
    const score = Number(detsData[base + 1]);
    const rx1 = Number(detsData[base + 2]);
    const ry1 = Number(detsData[base + 3]);
    const rx2 = Number(detsData[base + 4]);
    const ry2 = Number(detsData[base + 5]);

    if (
      !Number.isFinite(rawCls) ||
      !Number.isFinite(score) ||
      !Number.isFinite(rx1) ||
      !Number.isFinite(ry1) ||
      !Number.isFinite(rx2) ||
      !Number.isFinite(ry2)
    ) {
      continue;
    }
    if (score < scoreThreshold) continue;

    const x1 = Math.max(0, Math.min(origWidth, Math.min(rx1, rx2)));
    const x2 = Math.max(0, Math.min(origWidth, Math.max(rx1, rx2)));
    const y1 = Math.max(0, Math.min(origHeight, Math.min(ry1, ry2)));
    const y2 = Math.max(0, Math.min(origHeight, Math.max(ry1, ry2)));

    if (x2 - x1 < 2 || y2 - y1 < 2) continue;

    const ymin = Math.round((y1 / origHeight) * 1000);
    const xmin = Math.round((x1 / origWidth) * 1000);
    const ymax = Math.round((y2 / origHeight) * 1000);
    const xmax = Math.round((x2 / origWidth) * 1000);
    const bbox = sanitizeNormalizedBBox([ymin, xmin, ymax, xmax]);
    if (bbox[2] - bbox[0] < 3 || bbox[3] - bbox[1] < 3) continue;

    const classId = Math.round(rawCls);
    const labels = options.labels ?? PP_DOCLAYOUT_LABELS;
    const rawLabel =
      classId >= 0 && classId < labels.length
        ? labels[classId]
        : `class_${classId}`;

    candidates.push({
      category: mapRawLabelToCategory(rawLabel),
      rawLabel,
      classId,
      bbox,
      score: Math.min(1, Math.max(0, Number(score.toFixed(4)))),
    });
  }

  if (candidates.length <= 1) {
    return candidates;
  }

  // 按置信度降序，先执行同类 NMS，再对近重合的跨类重复框（如 image + chart 重叠）去重
  candidates.sort((a, b) => b.score - a.score);
  const kept: OnnxLayoutBlock[] = [];

  for (const cand of candidates) {
    let suppressed = false;
    for (const prev of kept) {
      const iou = computeNormalizedIoU(cand.bbox, prev.bbox);
      if (cand.classId === prev.classId && iou >= nmsIoUThreshold) {
        suppressed = true;
        break;
      }
      if (iou >= crossClassIoUThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(cand);
      if (kept.length >= maxDetections) break;
    }
  }

  return kept;
}

export interface OnnxFusionOptions {
  /** 题框单侧最大 Y 方向微调幅度（0–1000，默认 42） */
  maxQuestionExpandY?: number;
  /** 题框单侧最大 X 方向微调幅度（0–1000，默认 32） */
  maxQuestionExpandX?: number;
  /** 与邻题中点保留的安全间隔（0–1000，默认 5） */
  neighborGapNorm?: number;
  /** 插图对齐最低 IoU（默认 0.45） */
  figureAlignMinIoU?: number;
}

/**
 * 端云融合：利用端侧 ONNX 版面块对云端 VLM 题框与插图框做像素级微调。
 * 1. 题框微调：以高重合的 text/formula/figure/table/title 块补全被切半公式与底行文字，
 *    绝不吞入 header_footer 与邻题；
 * 2. 插图对齐：优先将 VLM FIG_i 与题框内高重合的端侧 figure 块对齐。
 */
export function fuseQuestionsWithOnnxLayout<T extends QuestionBoxLike>(
  items: T[],
  layoutBlocks: readonly OnnxLayoutBlock[] | null | undefined,
  options: OnnxFusionOptions = {},
): T[] {
  if (items.length === 0 || !layoutBlocks || layoutBlocks.length === 0) {
    return items;
  }

  const maxExpandY = options.maxQuestionExpandY ?? 42;
  const maxExpandX = options.maxQuestionExpandX ?? 32;
  const neighborGap = options.neighborGapNorm ?? 5;
  const figAlignMinIoU = options.figureAlignMinIoU ?? 0.45;

  const contentBlocks = layoutBlocks.filter(
    (b) =>
      b.category === 'text' ||
      b.category === 'formula' ||
      b.category === 'figure' ||
      b.category === 'table' ||
      b.category === 'title',
  );
  const headerFooterBlocks = layoutBlocks.filter((b) => b.category === 'header_footer');
  const figureBlocks = layoutBlocks.filter((b) => b.category === 'figure');

  const normalizedBoxes = items.map((it) => sanitizeNormalizedBBox(it.bbox));

  return items.map((item, idx) => {
    const qBox = normalizedBoxes[idx];
    const [ymin, xmin, ymax, xmax] = qBox;
    const wA = Math.max(1, xmax - xmin);
    const hA = Math.max(1, ymax - ymin);

    // 计算邻题互斥硬边界与页眉/页脚禁区边界
    let hardTop = Math.max(0, ymin - maxExpandY);
    let hardBottom = Math.min(1000, ymax + maxExpandY);
    let hardLeft = Math.max(0, xmin - maxExpandX);
    let hardRight = Math.min(1000, xmax + maxExpandX);

    for (let j = 0; j < normalizedBoxes.length; j += 1) {
      if (j === idx) continue;
      const [oy0, ox0, oy1, ox1] = normalizedBoxes[j];
      const wB = Math.max(1, ox1 - ox0);
      const hB = Math.max(1, oy1 - oy0);

      const hOverlap = Math.max(0, Math.min(xmax, ox1) - Math.max(xmin, ox0));
      if (hOverlap / Math.min(wA, wB) >= 0.25) {
        if (oy1 <= ymin + 10) {
          const safeTop = Math.min(ymin, Math.floor((oy1 + ymin) / 2) + neighborGap);
          if (safeTop > hardTop) hardTop = safeTop;
        } else if (oy0 >= ymax - 10) {
          const safeBot = Math.max(ymax, Math.ceil((ymax + oy0) / 2) - neighborGap);
          if (safeBot < hardBottom) hardBottom = safeBot;
        }
      }

      const vOverlap = Math.max(0, Math.min(ymax, oy1) - Math.max(ymin, oy0));
      if (vOverlap / Math.min(hA, hB) >= 0.25) {
        if (ox1 <= xmin + 10) {
          const safeLeft = Math.min(xmin, Math.floor((ox1 + xmin) / 2) + neighborGap);
          if (safeLeft > hardLeft) hardLeft = safeLeft;
        } else if (ox0 >= xmax - 10) {
          const safeRight = Math.max(xmax, Math.ceil((xmax + ox0) / 2) - neighborGap);
          if (safeRight < hardRight) hardRight = safeRight;
        }
      }
    }

    // 严禁吞入 header_footer
    for (const hf of headerFooterBlocks) {
      const [hy0, hx0, hy1, hx1] = hf.bbox;
      const hOverlap = Math.max(0, Math.min(xmax, hx1) - Math.max(xmin, hx0));
      if (hOverlap <= 0) continue;
      if (hy1 <= ymin + 8) {
        const safeTop = Math.min(ymin, hy1 + 2);
        if (safeTop > hardTop) hardTop = safeTop;
      } else if (hy0 >= ymax - 8) {
        const safeBot = Math.max(ymax, hy0 - 2);
        if (safeBot < hardBottom) hardBottom = safeBot;
      }
    }

    let nextYmin = ymin;
    let nextXmin = xmin;
    let nextYmax = ymax;
    let nextXmax = xmax;

    for (const blk of contentBlocks) {
      const b = blk.bbox;
      const inter = computeIntersectionArea(qBox, b);
      if (inter <= 0) continue;
      const blkArea = computeBBoxArea(b);
      const blkInsideRatio = inter / blkArea;
      const blkCy = (b[0] + b[2]) * 0.5;
      const blkCx = (b[1] + b[3]) * 0.5;
      const centerInside = blkCy >= ymin && blkCy <= ymax && blkCx >= xmin && blkCx <= xmax;

      // 仅对明确归属于本题的块（>=45% 面积在题框内，或块重心落于题框内且不被邻题主导）执行边沿补全
      if (!centerInside && blkInsideRatio < 0.45) continue;

      // 确认该块不会显著越界落入另一道题
      let belongsToNeighbor = false;
      for (let j = 0; j < normalizedBoxes.length; j += 1) {
        if (j === idx) continue;
        const otherInter = computeIntersectionArea(normalizedBoxes[j], b);
        if (otherInter > inter * 0.85 && otherInter / blkArea >= 0.35) {
          belongsToNeighbor = true;
          break;
        }
      }
      if (belongsToNeighbor) continue;

      if (b[0] < nextYmin && ymin - b[0] <= maxExpandY) {
        nextYmin = Math.max(hardTop, Math.min(nextYmin, b[0] - 2));
      }
      if (b[2] > nextYmax && b[2] - ymax <= maxExpandY) {
        nextYmax = Math.min(hardBottom, Math.max(nextYmax, b[2] + 2));
      }
      if (b[1] < nextXmin && xmin - b[1] <= maxExpandX) {
        nextXmin = Math.max(hardLeft, Math.min(nextXmin, b[1] - 2));
      }
      if (b[3] > nextXmax && b[3] - xmax <= maxExpandX) {
        nextXmax = Math.min(hardRight, Math.max(nextXmax, b[3] + 2));
      }
    }

    const refinedQBox = sanitizeNormalizedBBox([nextYmin, nextXmin, nextYmax, nextXmax]);

    // 2. 插图对齐：优先将 VLM FIG_i 与题框内高重合的端侧 figure 块对齐
    let alignedFigures = item.figureBBoxes;
    if (Array.isArray(item.figureBBoxes) && item.figureBBoxes.length > 0 && figureBlocks.length > 0) {
      alignedFigures = item.figureBBoxes.map((rawFig) => {
        const fig = sanitizeNormalizedBBox(rawFig);
        const figArea = computeBBoxArea(fig);
        let bestBlock: OnnxLayoutBlock | null = null;
        let bestMetric = 0;

        for (const fb of figureBlocks) {
          // 候选 figure 块需主要位于当前题框内
          const inQ = computeIntersectionArea(refinedQBox, fb.bbox) / computeBBoxArea(fb.bbox);
          if (inQ < 0.65) continue;

          const iou = computeNormalizedIoU(fig, fb.bbox);
          const inter = computeIntersectionArea(fig, fb.bbox);
          const containment = inter / Math.min(figArea, computeBBoxArea(fb.bbox));
          const areaRatio = computeBBoxArea(fb.bbox) / figArea;

          // 仅在面积比例合理（防把整栏大图误匹配给小结构式）且高度重合时对齐
          if (areaRatio < 0.45 || areaRatio > 2.2) continue;
          if (iou >= figAlignMinIoU || (containment >= 0.78 && iou >= 0.35)) {
            const metric = iou * 0.7 + fb.score * 0.3;
            if (metric > bestMetric) {
              bestMetric = metric;
              bestBlock = fb;
            }
          }
        }

        if (!bestBlock) return fig;
        // 与端侧 figure 块做受控融合对齐（不越出题框）
        const b = bestBlock.bbox;
        return sanitizeNormalizedBBox([
          Math.max(refinedQBox[0], Math.min(fig[0], b[0])),
          Math.max(refinedQBox[1], Math.min(fig[1], b[1])),
          Math.min(refinedQBox[2], Math.max(fig[2], b[2])),
          Math.min(refinedQBox[3], Math.max(fig[3], b[3])),
        ]);
      });
    }

    return {
      ...item,
      bbox: refinedQBox,
      ...(alignedFigures ? { figureBBoxes: alignedFigures } : {}),
    };
  });
}

export interface ExclusionGuardOptions {
  /** 候选块与 FIG_i 交集占 FIG_i 面积达到该阈值时触发防自我抹白豁免（默认 0.45） */
  selfCoverAreaRatioThreshold?: number;
  /** 邻近检索外扩窗口（0–1000，默认 90） */
  neighborhoodPadNorm?: number;
}

/**
 * 为 VLM 插图 FIG_i 构建带「防自我抹白守卫」的外部文本/公式硬禁区（0–1000 归一化 BBox 数组）：
 * - 仅考虑周边 text / title / formula / header_footer 块；
 * - 【防自我抹白守卫】：
 *   1) 若候选块覆盖了 FIG_i 的核心中心区域（中心点落在候选块内），必须移出禁区；
 *   2) 若候选块与 FIG_i 的交集占 FIG_i 面积 >= 0.45（例如版面模型把包含行内环氧乙烷的整条选项 D 标成一个大 formula 块），必须移出禁区；
 * - 仅保留重心严格位于 FIG_i 外部且邻近 FIG_i 的相邻行/相邻块（如上方 `OH(aq) → Ag`、下方 `A. 青蒿琥酯...`）。
 */
export function buildFigureExclusionBoxes(
  figureBBox: BBox,
  questionBBox: BBox | null | undefined,
  layoutBlocks: readonly OnnxLayoutBlock[] | null | undefined,
  options: ExclusionGuardOptions = {},
): BBox[] {
  if (!layoutBlocks || layoutBlocks.length === 0) return [];

  const fig = sanitizeNormalizedBBox(figureBBox);
  const figArea = computeBBoxArea(fig);
  const figCy = (fig[0] + fig[2]) * 0.5;
  const figCx = (fig[1] + fig[3]) * 0.5;
  const figH = Math.max(1, fig[2] - fig[0]);
  const figW = Math.max(1, fig[3] - fig[1]);

  // FIG_i 核心中心区域（中心 50% 宽 × 50% 高）
  const coreY0 = fig[0] + figH * 0.25;
  const coreY1 = fig[2] - figH * 0.25;
  const coreX0 = fig[1] + figW * 0.25;
  const coreX1 = fig[3] - figW * 0.25;

  const selfCoverThreshold = options.selfCoverAreaRatioThreshold ?? 0.45;
  const pad = options.neighborhoodPadNorm ?? 90;
  const searchBox: BBox = sanitizeNormalizedBBox([
    fig[0] - pad,
    fig[1] - pad,
    fig[2] + pad,
    fig[3] + pad,
  ]);
  const qBox = questionBBox ? sanitizeNormalizedBBox(questionBBox) : null;
  const isWideFig = qBox
    ? figW >= Math.max(1, qBox[3] - qBox[1]) * 0.45
    : figW >= 320 && figH >= 120;

  const exclusions: BBox[] = [];

  for (const blk of layoutBlocks) {
    if (
      blk.category !== 'text' &&
      blk.category !== 'title' &&
      blk.category !== 'formula' &&
      blk.category !== 'header_footer'
    ) {
      continue;
    }

    const b = sanitizeNormalizedBBox(blk.bbox);

    // 仅收集位于插图邻近搜索带内（或同题范围内相邻）的块，过滤远端无关区域
    if (computeIntersectionArea(searchBox, b) <= 0) continue;
    if (qBox && blk.category !== 'header_footer') {
      const expandedQ: BBox = sanitizeNormalizedBBox([
        qBox[0] - 40,
        qBox[1] - 40,
        qBox[2] + 40,
        qBox[3] + 40,
      ]);
      if (computeIntersectionArea(expandedQ, b) <= 0) continue;
    }

    // 宽幅多行合成路线图保护：跳过任何与插图横向相交且纵向重合 >= 30% 块高的内部碎片块
    if (isWideFig) {
      const hInter = Math.min(fig[3], b[3]) - Math.max(fig[1], b[1]);
      const vInter = Math.min(fig[2], b[2]) - Math.max(fig[0], b[0]);
      const blkH = Math.max(1, b[2] - b[0]);
      if (hInter > 0 && vInter >= blkH * 0.3) continue;
    }

    // 守卫 1：若候选块覆盖了 FIG_i 的中心点或核心中心区域，严禁列入禁区（防自我抹白）
    const coversCenterPoint =
      figCy >= b[0] && figCy <= b[2] && figCx >= b[1] && figCx <= b[3];
    if (coversCenterPoint) continue;

    const coreInterH = Math.max(0, Math.min(coreY1, b[2]) - Math.max(coreY0, b[0]));
    const coreInterW = Math.max(0, Math.min(coreX1, b[3]) - Math.max(coreX0, b[1]));
    const coreArea = Math.max(1, (coreY1 - coreY0) * (coreX1 - coreX0));
    if ((coreInterH * coreInterW) / coreArea >= 0.45) continue;

    // 守卫 2：若交集占 FIG_i 面积 >= 0.45（如整条选项/大公式块包住了小结构式），必须移出禁区
    const interWithFig = computeIntersectionArea(fig, b);
    if (interWithFig / figArea >= selfCoverThreshold) continue;

    // 仅保留重心严格落在 FIG_i 外部的相邻行/相邻块
    const blkCy = (b[0] + b[2]) * 0.5;
    const blkCx = (b[1] + b[3]) * 0.5;
    const centroidInsideFig =
      blkCy >= fig[0] && blkCy <= fig[2] && blkCx >= fig[1] && blkCx <= fig[3];
    if (centroidInsideFig) continue;

    exclusions.push(b);
  }

  return exclusions;
}
