import type { BBox } from '../types/schema';
import {
  sanitizeNormalizedBBox,
  type PageInkMask,
  type QuestionBoxLike,
} from './questionBoxRefiner';

export interface DualPageSeamOptions {
  /** 触发双页切分的原图最小宽度（默认 900px，确保半页仍有充足像素） */
  minSourceWidthPx?: number;
  /** 触发双页切分的原图最小高度（默认 700px） */
  minSourceHeightPx?: number;
  /** 内容主体中轴搜索带起点比例（默认 0.38） */
  seamBandStartRatio?: number;
  /** 内容主体中轴搜索带终点比例（默认 0.62） */
  seamBandEndRatio?: number;
  /** 切分后左右半页重叠带单侧宽度比例（默认 0.03，即整图 3.0%） */
  overlapRatio?: number;
}

export interface DualPageSeamMetrics {
  seamInkRatio: number;
  crossingRowRatio: number;
  gutterWidthRatio: number;
  leftInkShare: number;
  rightInkShare: number;
  leftRowCoverage: number;
  rightRowCoverage: number;
}

export interface DualPageSeamResult {
  shouldSplit: boolean;
  /** 归一化中缝 X 坐标（0..1，未命中时为 0.5） */
  seamXRatio: number;
  /** 重叠带单侧比例（0..1，默认 0.03） */
  overlapRatio: number;
  reason: string;
  metrics?: DualPageSeamMetrics;
}

export interface DualPageCropWindows {
  left: { startRatio: number; endRatio: number };
  right: { startRatio: number; endRatio: number };
  seamXRatio: number;
  overlapRatio: number;
}

export interface DualPageMergeableQuestion extends QuestionBoxLike {
  label?: string;
  figureBBoxes: BBox[];
  isMarked: boolean;
  markReason?: string;
  tempId?: string;
}

export const DUAL_PAGE_SPLIT_DEFAULTS = {
  minSourceWidthPx: 900,
  minSourceHeightPx: 700,
  seamBandStartRatio: 0.38,
  seamBandEndRatio: 0.62,
  overlapRatio: 0.03,
  maxSeamCrossingRowRatio: 0.045,
  maxSeamStripInkRatio: 0.015,
  minGutterWidthRatio: 0.014,
  minSideInkShare: 0.18,
  minSideRowCoverage: 0.18,
  minSideWidthShare: 0.24,
  minValleyContrastRatio: 3.2,
} as const;

/**
 * 双页中缝自动检测算法（同时兼容横屏与手机竖拍摊开的双页教辅/A3 试卷）：
 * 1. 复用降采样共享印刷墨迹掩码（已消除书脊阴影渐变与彩笔干扰）；
 * 2. 定位页面印刷内容主边界；
 * 3. 在内容主区域中轴带（默认 38%–62%）扫描垂直低墨迹密度谷值与极少水平文字跨越；
 * 4. 严格校验中缝两侧均具备充足的印刷正文覆盖率与分辨率门槛，单页试卷绝不误切。
 */
export function detectDualPageSeam(
  mask: PageInkMask | null | undefined,
  options: DualPageSeamOptions = {},
): DualPageSeamResult {
  const overlapRatio = options.overlapRatio ?? DUAL_PAGE_SPLIT_DEFAULTS.overlapRatio;
  if (!mask || mask.width < 64 || mask.height < 64 || mask.ink.length < mask.width * mask.height) {
    return { shouldSplit: false, seamXRatio: 0.5, overlapRatio, reason: 'invalid_mask' };
  }

  const minSrcW = options.minSourceWidthPx ?? DUAL_PAGE_SPLIT_DEFAULTS.minSourceWidthPx;
  const minSrcH = options.minSourceHeightPx ?? DUAL_PAGE_SPLIT_DEFAULTS.minSourceHeightPx;
  if (mask.sourceWidth < minSrcW || mask.sourceHeight < minSrcH) {
    return { shouldSplit: false, seamXRatio: 0.5, overlapRatio, reason: 'low_resolution' };
  }

  const { width: W, height: H, ink } = mask;
  const colCounts = new Uint32Array(W);
  const rowCounts = new Uint32Array(H);
  let totalInk = 0;

  for (let y = 0; y < H; y += 1) {
    const rowOff = y * W;
    let rSum = 0;
    for (let x = 0; x < W; x += 1) {
      if (ink[rowOff + x]) {
        colCounts[x] += 1;
        rSum += 1;
      }
    }
    rowCounts[y] = rSum;
    totalInk += rSum;
  }

  if (totalInk < Math.max(120, Math.floor(W * H * 0.0025))) {
    return { shouldSplit: false, seamXRatio: 0.5, overlapRatio, reason: 'insufficient_ink' };
  }

  // 1. 定位内容主体边界（2%–98% 墨迹分位，避免孤立边缘噪点拉偏主区域）
  const lowTarget = Math.max(1, Math.floor(totalInk * 0.02));
  const highTarget = Math.max(lowTarget, Math.floor(totalInk * 0.98));

  let cumX = 0;
  let contentL = 0;
  let contentR = W - 1;
  let foundL = false;
  for (let x = 0; x < W; x += 1) {
    cumX += colCounts[x];
    if (!foundL && cumX >= lowTarget) {
      contentL = x;
      foundL = true;
    }
    if (cumX >= highTarget) {
      contentR = x;
      break;
    }
  }

  let cumY = 0;
  let contentT = 0;
  let contentB = H - 1;
  let foundT = false;
  for (let y = 0; y < H; y += 1) {
    cumY += rowCounts[y];
    if (!foundT && cumY >= lowTarget) {
      contentT = y;
      foundT = true;
    }
    if (cumY >= highTarget) {
      contentB = y;
      break;
    }
  }

  const contentW = contentR - contentL + 1;
  const contentH = contentB - contentT + 1;
  if (contentW < W * 0.52 || contentH < H * 0.30) {
    return { shouldSplit: false, seamXRatio: 0.5, overlapRatio, reason: 'content_too_small' };
  }

  // 2. 在内容主区域横向中轴带（默认 38%–62%）扫描最佳低墨迹密度与极少跨缝行谷值
  const bandStartRatio = options.seamBandStartRatio ?? DUAL_PAGE_SPLIT_DEFAULTS.seamBandStartRatio;
  const bandEndRatio = options.seamBandEndRatio ?? DUAL_PAGE_SPLIT_DEFAULTS.seamBandEndRatio;
  const bandStart = Math.max(contentL + 8, Math.floor(contentL + contentW * bandStartRatio));
  const bandEnd = Math.min(contentR - 8, Math.ceil(contentL + contentW * bandEndRatio));
  if (bandEnd <= bandStart) {
    return { shouldSplit: false, seamXRatio: 0.5, overlapRatio, reason: 'narrow_band' };
  }

  // 每列在内容高度内的垂直墨迹密度
  const colDensity = new Float32Array(W);
  for (let x = contentL; x <= contentR; x += 1) {
    let c = 0;
    for (let y = contentT; y <= contentB; y += 1) {
      if (ink[y * W + x]) c += 1;
    }
    colDensity[x] = c / contentH;
  }

  const stripHalf = Math.max(1, Math.round(contentW * 0.006));
  const probeSideDist = Math.max(4, Math.round(contentW * 0.012));
  const bandMid = (bandStart + bandEnd) * 0.5;
  const bandHalfSpan = Math.max(1, (bandEnd - bandStart) * 0.5);

  let bestX = Math.round(bandMid);
  let bestScore = Number.POSITIVE_INFINITY;
  let bestStripInkRatio = 1;
  let bestCrossingRowRatio = 1;

  for (let x = bandStart; x <= bandEnd; x += 1) {
    const sx0 = Math.max(contentL, x - stripHalf);
    const sx1 = Math.min(contentR, x + stripHalf);
    let densitySum = 0;
    for (let sx = sx0; sx <= sx1; sx += 1) {
      densitySum += colDensity[sx];
    }
    const stripInkRatio = densitySum / (sx1 - sx0 + 1);

    // 计算水平文字行跨越数：某行在 x 处有墨迹，或紧贴 x 左右两侧同时存在连续文字笔画
    let crossingRows = 0;
    const leftWin0 = Math.max(contentL, x - probeSideDist);
    const leftWin1 = Math.max(contentL, x - stripHalf - 1);
    const rightWin0 = Math.min(contentR, x + stripHalf + 1);
    const rightWin1 = Math.min(contentR, x + probeSideDist);

    for (let y = contentT; y <= contentB; y += 1) {
      const rowOff = y * W;
      let hasCenter = false;
      for (let sx = sx0; sx <= sx1; sx += 1) {
        if (ink[rowOff + sx]) {
          hasCenter = true;
          break;
        }
      }
      if (!hasCenter) continue;

      let hasLeft = false;
      for (let lx = leftWin0; lx <= leftWin1; lx += 1) {
        if (ink[rowOff + lx]) {
          hasLeft = true;
          break;
        }
      }
      let hasRight = false;
      for (let rx = rightWin0; rx <= rightWin1; rx += 1) {
        if (ink[rowOff + rx]) {
          hasRight = true;
          break;
        }
      }
      if (hasLeft && hasRight) {
        crossingRows += 1;
      }
    }

    const crossingRowRatio = crossingRows / contentH;
    // 在宽阔空白中缝内轻微偏好几何中线，避免谷底贴靠某侧正文边缘
    const centerBias = (Math.abs(x - bandMid) / bandHalfSpan) * 0.008;
    const score = crossingRowRatio * 2.2 + stripInkRatio * 1.6 + centerBias;

    if (score < bestScore) {
      bestScore = score;
      bestX = x;
      bestStripInkRatio = stripInkRatio;
      bestCrossingRowRatio = crossingRowRatio;
    }
  }

  // 3. 测算中缝连续低密度空白谷宽度（并以此精准居中定位 seamX）
  const gutterDensityLimit = 0.025;
  let gutterL = bestX;
  while (gutterL > contentL && colDensity[gutterL - 1] <= gutterDensityLimit) {
    gutterL -= 1;
  }
  let gutterR = bestX;
  while (gutterR < contentR && colDensity[gutterR + 1] <= gutterDensityLimit) {
    gutterR += 1;
  }
  const gutterWidthPx = colDensity[bestX] <= gutterDensityLimit ? gutterR - gutterL + 1 : 0;
  const gutterWidthRatio = gutterWidthPx / contentW;
  const centeredSeamX =
    gutterWidthPx > 0 ? Math.round((gutterL + gutterR) * 0.5) : bestX;
  const seamXRatio = Math.max(0.25, Math.min(0.75, centeredSeamX / W));

  // 4. 校验中缝左右两侧的印刷正文覆盖率、墨迹占比与谷值对比度
  const leftEnd = Math.max(contentL, gutterL - 1);
  const rightStart = Math.min(contentR, gutterR + 1);
  const leftWidthShare = Math.max(0, leftEnd - contentL + 1) / contentW;
  const rightWidthShare = Math.max(0, contentR - rightStart + 1) / contentW;

  let leftInk = 0;
  let rightInk = 0;
  let leftActiveRows = 0;
  let rightActiveRows = 0;

  for (let y = contentT; y <= contentB; y += 1) {
    const rowOff = y * W;
    let lRow = 0;
    for (let x = contentL; x <= leftEnd; x += 1) {
      if (ink[rowOff + x]) lRow += 1;
    }
    let rRow = 0;
    for (let x = rightStart; x <= contentR; x += 1) {
      if (ink[rowOff + x]) rRow += 1;
    }
    leftInk += lRow;
    rightInk += rRow;
    if (lRow >= 2) leftActiveRows += 1;
    if (rRow >= 2) rightActiveRows += 1;
  }

  const sideTotalInk = Math.max(1, leftInk + rightInk);
  const leftInkShare = leftInk / sideTotalInk;
  const rightInkShare = rightInk / sideTotalInk;
  const leftRowCoverage = leftActiveRows / contentH;
  const rightRowCoverage = rightActiveRows / contentH;

  const leftArea = Math.max(1, (leftEnd - contentL + 1) * contentH);
  const rightArea = Math.max(1, (contentR - rightStart + 1) * contentH);
  const minSideDensity = Math.min(leftInk / leftArea, rightInk / rightArea);

  const metrics: DualPageSeamMetrics = {
    seamInkRatio: Number(bestStripInkRatio.toFixed(4)),
    crossingRowRatio: Number(bestCrossingRowRatio.toFixed(4)),
    gutterWidthRatio: Number(gutterWidthRatio.toFixed(4)),
    leftInkShare: Number(leftInkShare.toFixed(4)),
    rightInkShare: Number(rightInkShare.toFixed(4)),
    leftRowCoverage: Number(leftRowCoverage.toFixed(4)),
    rightRowCoverage: Number(rightRowCoverage.toFixed(4)),
  };

  if (bestCrossingRowRatio > DUAL_PAGE_SPLIT_DEFAULTS.maxSeamCrossingRowRatio) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'text_lines_cross_center', metrics };
  }
  if (bestStripInkRatio > DUAL_PAGE_SPLIT_DEFAULTS.maxSeamStripInkRatio) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'high_seam_ink_density', metrics };
  }
  if (gutterWidthPx < 4 || gutterWidthRatio < DUAL_PAGE_SPLIT_DEFAULTS.minGutterWidthRatio) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'gutter_too_narrow', metrics };
  }
  if (
    leftWidthShare < DUAL_PAGE_SPLIT_DEFAULTS.minSideWidthShare ||
    rightWidthShare < DUAL_PAGE_SPLIT_DEFAULTS.minSideWidthShare
  ) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'asymmetric_side_width', metrics };
  }
  if (
    leftInkShare < DUAL_PAGE_SPLIT_DEFAULTS.minSideInkShare ||
    rightInkShare < DUAL_PAGE_SPLIT_DEFAULTS.minSideInkShare
  ) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'asymmetric_side_ink', metrics };
  }
  if (
    leftRowCoverage < DUAL_PAGE_SPLIT_DEFAULTS.minSideRowCoverage ||
    rightRowCoverage < DUAL_PAGE_SPLIT_DEFAULTS.minSideRowCoverage
  ) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'insufficient_side_row_coverage', metrics };
  }
  if (bestStripInkRatio > 0 && minSideDensity < bestStripInkRatio * DUAL_PAGE_SPLIT_DEFAULTS.minValleyContrastRatio) {
    return { shouldSplit: false, seamXRatio, overlapRatio, reason: 'weak_valley_contrast', metrics };
  }

  return {
    shouldSplit: true,
    seamXRatio,
    overlapRatio,
    reason: 'dual_page_seam_detected',
    metrics,
  };
}

/**
 * 计算左右半页带重叠裁剪窗口（归一化 X 比例区间）
 */
export function computeDualPageCropWindows(
  seamXRatio: number,
  overlapRatio: number = DUAL_PAGE_SPLIT_DEFAULTS.overlapRatio,
): DualPageCropWindows {
  const safeSeam = Number.isFinite(seamXRatio) ? Math.max(0.25, Math.min(0.75, seamXRatio)) : 0.5;
  const safeOverlap = Number.isFinite(overlapRatio)
    ? Math.max(0.015, Math.min(0.06, overlapRatio))
    : DUAL_PAGE_SPLIT_DEFAULTS.overlapRatio;
  return {
    left: {
      startRatio: 0,
      endRatio: Math.min(1, safeSeam + safeOverlap),
    },
    right: {
      startRatio: Math.max(0, safeSeam - safeOverlap),
      endRatio: 1,
    },
    seamXRatio: safeSeam,
    overlapRatio: safeOverlap,
  };
}

/**
 * 将左/右半页中的归一化 BBox（0–1000）精确映射回整图 0–1000 坐标系
 */
export function mapHalfBBoxToFullPage(
  halfBBox: BBox,
  cropStartRatio: number,
  cropEndRatio: number,
): BBox {
  const [ymin, xmin, ymax, xmax] = sanitizeNormalizedBBox(halfBBox);
  const start = Number.isFinite(cropStartRatio) ? Math.max(0, Math.min(0.99, cropStartRatio)) : 0;
  const end = Number.isFinite(cropEndRatio) ? Math.max(start + 0.01, Math.min(1, cropEndRatio)) : 1;
  const span = end - start;

  const fullXmin = Math.round((start + (xmin / 1000) * span) * 1000);
  const fullXmax = Math.round((start + (xmax / 1000) * span) * 1000);
  return sanitizeNormalizedBBox([ymin, fullXmin, ymax, fullXmax]);
}

function computeOverlapStats(a: BBox, b: BBox): {
  iou: number;
  containment: number;
  yOverlapRatio: number;
  xOverlapRatio: number;
} {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  const minArea = Math.min(areaA, areaB);
  const iou = inter > 0 ? inter / (areaA + areaB - inter) : 0;
  const containment = inter > 0 ? inter / minArea : 0;
  const minH = Math.max(1, Math.min(a[2] - a[0], b[2] - b[0]));
  const minW = Math.max(1, Math.min(a[3] - a[1], b[3] - b[1]));
  return {
    iou,
    containment,
    yOverlapRatio: interH / minH,
    xOverlapRatio: interW / minW,
  };
}

function bboxArea(b: BBox): number {
  return Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
}

/**
 * 将左/右半页检测返回的题框与子插图统一映射回整图 0–1000 坐标系，并执行跨中缝重叠带去重：
 * - 对重叠带内重复候选框，优先保留未贴近切口边缘、面积更完整的一侧题框；
 * - 同步合并 `isMarked`、`markReason` 与不重复的子插图框。
 */
export function mergeDualPageLayoutQuestions<T extends DualPageMergeableQuestion>(
  leftItems: T[],
  rightItems: T[],
  windows: DualPageCropWindows,
): T[] {
  interface TaggedItem {
    item: T;
    side: 'left' | 'right';
    nearCutEdge: boolean;
  }

  const seamMinX = Math.round(windows.right.startRatio * 1000) - 12;
  const seamMaxX = Math.round(windows.left.endRatio * 1000) + 12;

  const mapHalfItem = (item: T, side: 'left' | 'right'): TaggedItem => {
    const win = side === 'left' ? windows.left : windows.right;
    const rawHalf = sanitizeNormalizedBBox(item.bbox);
    const nearCutEdge = side === 'left' ? rawHalf[3] >= 968 : rawHalf[1] <= 32;
    const fullBBox = mapHalfBBoxToFullPage(rawHalf, win.startRatio, win.endRatio);
    const fullFigs = (item.figureBBoxes ?? []).map((fb) =>
      mapHalfBBoxToFullPage(fb, win.startRatio, win.endRatio),
    );
    return {
      item: {
        ...item,
        bbox: fullBBox,
        figureBBoxes: fullFigs,
      },
      side,
      nearCutEdge,
    };
  };

  const mappedLeft = leftItems.map((it) => mapHalfItem(it, 'left'));
  const mappedRight = rightItems.map((it) => mapHalfItem(it, 'right'));
  const consumedRight = new Set<number>();
  const merged: T[] = [];

  const touchesSeamZone = (b: BBox) => b[3] >= seamMinX && b[1] <= seamMaxX;

  for (const leftEntry of mappedLeft) {
    let bestRightIdx = -1;
    let bestScore = 0;

    if (touchesSeamZone(leftEntry.item.bbox)) {
      for (let rIdx = 0; rIdx < mappedRight.length; rIdx += 1) {
        if (consumedRight.has(rIdx)) continue;
        const rightEntry = mappedRight[rIdx];
        if (!touchesSeamZone(rightEntry.item.bbox)) continue;

        const stats = computeOverlapStats(leftEntry.item.bbox, rightEntry.item.bbox);
        const isDuplicate =
          stats.iou >= 0.42 ||
          stats.containment >= 0.70 ||
          (stats.yOverlapRatio >= 0.72 && stats.xOverlapRatio >= 0.38);

        if (isDuplicate) {
          const score = Math.max(stats.iou, stats.containment * 0.9);
          if (score > bestScore) {
            bestScore = score;
            bestRightIdx = rIdx;
          }
        }
      }
    }

    if (bestRightIdx === -1) {
      merged.push(leftEntry.item);
      continue;
    }

    consumedRight.add(bestRightIdx);
    const rightEntry = mappedRight[bestRightIdx];

    // 优先保留未贴近切口边缘的一侧；若两侧均贴边或均未贴边，优先保留面积更完整的一侧
    let keepLeft: boolean;
    if (leftEntry.nearCutEdge !== rightEntry.nearCutEdge) {
      keepLeft = !leftEntry.nearCutEdge;
    } else {
      keepLeft = bboxArea(leftEntry.item.bbox) >= bboxArea(rightEntry.item.bbox);
    }

    const winner = keepLeft ? leftEntry.item : rightEntry.item;
    const loser = keepLeft ? rightEntry.item : leftEntry.item;

    merged.push({
      ...winner,
      label: winner.label || loser.label,
      isMarked: Boolean(winner.isMarked || loser.isMarked),
      markReason: winner.markReason || loser.markReason,
      figureBBoxes:
        winner.figureBBoxes.length > 0 ? winner.figureBBoxes : loser.figureBBoxes,
    });
  }

  for (let rIdx = 0; rIdx < mappedRight.length; rIdx += 1) {
    if (!consumedRight.has(rIdx)) {
      merged.push(mappedRight[rIdx].item);
    }
  }

  return merged;
}
