import type { BBox } from '../types/schema';

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InkAwareCropOptions {
  /** 默认安全外扩比例（相对整图宽高，默认 1.5%） */
  defaultPadRatio?: number;
  /** 单侧连通域最大外扩上限（相对整图宽高，默认 3.8%，防吞入邻行正文） */
  maxExpandRatio?: number;
  /** 连通域扩展完成后额外保留的白边像素（默认 2px） */
  breathingPx?: number;
  /** 允许扩展的边界约束矩形（例如所属题框范围；默认整图） */
  boundsRect?: PixelRect;
}

export interface InkAwareCropResult extends PixelRect {
  expandedEdges: {
    left: boolean;
    right: boolean;
    top: boolean;
    bottom: boolean;
  };
  /** 是否属于紧凑小尺寸插图（如环氧乙烷等矮小有机结构式） */
  isCompactFigure: boolean;
}

/**
 * 判断单个 RGB 像素是否属于黑色/深灰印刷墨迹，自动滤除红/蓝/绿/紫等彩色手写笔迹：
 * - 亮度低于阈值（支持局部 Otsu 自适应阈值，默认 158）
 * - 低饱和度且通道差值小（sat < 0.28 && max - min < 42），避免把红笔/蓝笔批改线当成印刷笔画追踪
 */
export function isPrintedDarkInkPixel(
  r: number,
  g: number,
  b: number,
  lumaThreshold = 158,
): boolean {
  const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
  const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
  const delta = maxC - minC;
  const luma = (77 * r + 150 * g + 29 * b) >> 8;
  if (luma >= lumaThreshold) return false;
  if (delta >= 42) return false;
  const sat = maxC === 0 ? 0 : delta / maxC;
  return sat < 0.28;
}

/**
 * 在局部搜索光晕区域内基于无彩色像素灰度直方图计算自适应墨迹阈值（Otsu 类间方差 + 暗尾回退），
 * 自动兼容暗光拍照与高曝光扫描纸面，并将阈值合理钳制在 [115, 195]
 */
function estimateAdaptiveInkLumaThreshold(
  rgba: Uint8ClampedArray,
  bufferWidth: number,
  searchLeft: number,
  searchTop: number,
  searchW: number,
  searchH: number,
): number {
  const hist = new Uint32Array(256);
  let total = 0;
  // 大区域隔行采样提速，同时保持直方图统计稳定
  const step = searchW * searchH > 120_000 ? 2 : 1;

  for (let sy = 0; sy < searchH; sy += step) {
    const rowOff = (searchTop + sy) * bufferWidth;
    for (let sx = 0; sx < searchW; sx += step) {
      const p = (rowOff + searchLeft + sx) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
      const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
      const delta = maxC - minC;
      if (delta >= 42) continue;
      const sat = maxC === 0 ? 0 : delta / maxC;
      if (sat >= 0.28) continue;
      const luma = (77 * r + 150 * g + 29 * b) >> 8;
      hist[luma] += 1;
      total += 1;
    }
  }

  if (total < 32) return 158;

  // 估算纸面背景主峰（90 分位亮度）与前景暗尾（2 分位亮度）
  const p02Target = Math.max(1, Math.floor(total * 0.02));
  const p90Target = Math.max(1, Math.floor(total * 0.90));
  let cum = 0;
  let p02 = 0;
  let p90 = 255;
  let foundP02 = false;
  for (let i = 0; i < 256; i += 1) {
    cum += hist[i];
    if (!foundP02 && cum >= p02Target) {
      p02 = i;
      foundP02 = true;
    }
    if (cum >= p90Target) {
      p90 = i;
      break;
    }
  }

  // 对比度极低的纯色区域回退至保守阈值，防止把纸面噪点误判为墨迹
  if (p90 - p02 < 28) {
    return Math.min(165, Math.max(115, p90 - 36));
  }

  // 标准 Otsu 类间方差最大化
  let sumAll = 0;
  for (let i = 0; i < 256; i += 1) {
    sumAll += i * hist[i];
  }
  let wB = 0;
  let sumB = 0;
  let bestVar = -1;
  let bestThresh = 158;

  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const betweenVar = wB * wF * diff * diff;
    if (betweenVar > bestVar) {
      bestVar = betweenVar;
      bestThresh = t;
    }
  }

  // 防止纸面略暗时 Otsu 阈值贴近背景导致背景误触发：确保至少低于纸面 90 分位 24 级
  const backgroundSafeCeiling = Math.max(115, p90 - 24);
  const clamped = Math.min(195, Math.max(115, Math.min(bestThresh, backgroundSafeCeiling)));
  return clamped;
}

/**
 * 根据物理尺寸判断是否为矮小紧凑型插图（典型如有机小分子环状结构式）
 */
export function isCompactFigureDimensions(widthPx: number, heightPx: number): boolean {
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx <= 0 || heightPx <= 0) {
    return false;
  }
  if (heightPx <= 150 && widthPx <= 520) return true;
  if (heightPx <= 190 && widthPx / heightPx >= 1.65) return true;
  return false;
}

/**
 * 基于 0–1000 归一化 BBox 判断是否为紧凑小尺寸插图（用于题卡预览与打印限高，避免小结构式被强行撑满整行）
 */
export function isCompactFigureBBox(bbox: BBox): boolean {
  if (!Array.isArray(bbox) || bbox.length < 4) return false;
  const y0 = Number.isFinite(bbox[0]) ? bbox[0] : 0;
  const x0 = Number.isFinite(bbox[1]) ? bbox[1] : 0;
  const y1 = Number.isFinite(bbox[2]) ? bbox[2] : 0;
  const x1 = Number.isFinite(bbox[3]) ? bbox[3] : 0;
  const heightNorm = Math.max(0, y1 - y0);
  const widthNorm = Math.max(0, x1 - x0);
  if (heightNorm <= 0 || widthNorm <= 0) return false;
  if (heightNorm <= 105 && widthNorm <= 480) return true;
  if (heightNorm <= 125 && widthNorm / heightNorm >= 1.8) return true;
  return false;
}

function clampNorm1000(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.min(1000, Math.max(0, val));
}

/**
 * 扩展单题 BBox（0–1000 归一化坐标），为阶段二 OCR 裁剪补充四周安全留白（默认约 1.8%），
 * 防止紧贴右边界的化学方程式短产物（如 `→ Ag`、`H2`）被裁丢，并严格防范 NaN 与越界坐标。
 */
export function expandQuestionBBoxForOcr(
  bbox: BBox,
  padXNorm = 18,
  padYNorm = 14,
): BBox {
  const safePadX = Number.isFinite(padXNorm) && padXNorm >= 0 ? padXNorm : 18;
  const safePadY = Number.isFinite(padYNorm) && padYNorm >= 0 ? padYNorm : 14;
  const rawY0 = clampNorm1000(bbox?.[0] ?? 0);
  const rawX0 = clampNorm1000(bbox?.[1] ?? 0);
  const rawY1 = clampNorm1000(bbox?.[2] ?? 1000);
  const rawX1 = clampNorm1000(bbox?.[3] ?? 1000);

  const normYmin = Math.min(rawY0, rawY1);
  const normYmax = Math.max(rawY0, rawY1);
  const normXmin = Math.min(rawX0, rawX1);
  const normXmax = Math.max(rawX0, rawX1);

  let ymin = Math.max(0, Math.min(999, Math.round(normYmin - safePadY)));
  let xmin = Math.max(0, Math.min(999, Math.round(normXmin - safePadX)));
  let ymax = Math.min(1000, Math.max(ymin + 1, Math.round(normYmax + safePadY)));
  let xmax = Math.min(1000, Math.max(xmin + 1, Math.round(normXmax + safePadX)));

  if (ymax <= ymin) {
    ymin = Math.max(0, ymax - 1);
    ymax = Math.min(1000, ymin + 1);
  }
  if (xmax <= xmin) {
    xmin = Math.max(0, xmax - 1);
    xmax = Math.min(1000, xmin + 1);
  }

  return [ymin, xmin, ymax, xmax];
}

/**
 * 纯 TypeScript 连通域防切边算法（Ink-Aware CCA Auto-Padding）：
 * 1. 严格校验输入尺寸、像素缓冲区长度与 boundsRect 交集，防范 NaN/反转/越界；
 * 2. 先对初始 FIG 裁剪框施加 1.2%–1.8% 默认安全外扩（受限于 boundsRect）；
 * 3. 在 RGBA 像素缓冲区中基于局部 Otsu 自适应阈值过滤彩色手写笔迹，仅保留黑色/深灰印刷墨迹；
 * 4. 从紧贴四条边界的印刷墨迹像素出发做 8 邻域 + 水平短距桥接（覆盖断裂基团如 `HO—` / `—COOH`）BFS 追踪，
 *    自动抑制横线纸长细线条失控扩张，并在安全上限（默认 3.8%）内完整包住末端原子/官能团。
 *
 * 注意：`rgba` 的坐标系与 `bufferWidth × bufferHeight` 对应，所有矩形均位于该缓冲区局部坐标系中。
 */
export function computeInkAwareExpandedCropRect(
  rgba: Uint8ClampedArray,
  bufferWidth: number,
  bufferHeight: number,
  initialRect: PixelRect,
  sourceImageSize: { width: number; height: number },
  options: InkAwareCropOptions = {},
): InkAwareCropResult {
  const noExpansion = { left: false, right: false, top: false, bottom: false };

  const bufW = Number.isFinite(bufferWidth) ? Math.floor(bufferWidth) : 0;
  const bufH = Number.isFinite(bufferHeight) ? Math.floor(bufferHeight) : 0;
  if (bufW <= 0 || bufH <= 0) {
    return {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      expandedEdges: noExpansion,
      isCompactFigure: false,
    };
  }

  const rawX = Number.isFinite(initialRect?.x) ? initialRect.x : 0;
  const rawY = Number.isFinite(initialRect?.y) ? initialRect.y : 0;
  const rawW = Number.isFinite(initialRect?.width) && initialRect.width > 0 ? initialRect.width : 1;
  const rawH = Number.isFinite(initialRect?.height) && initialRect.height > 0 ? initialRect.height : 1;

  const normInitLeft = Math.max(0, Math.min(bufW - 1, Math.floor(rawX)));
  const normInitTop = Math.max(0, Math.min(bufH - 1, Math.floor(rawY)));
  const normInitRight = Math.max(normInitLeft + 1, Math.min(bufW, Math.ceil(rawX + rawW)));
  const normInitBottom = Math.max(normInitTop + 1, Math.min(bufH, Math.ceil(rawY + rawH)));

  if (!rgba || rgba.length < bufW * bufH * 4) {
    const w = Math.max(1, normInitRight - normInitLeft);
    const h = Math.max(1, normInitBottom - normInitTop);
    return {
      x: normInitLeft,
      y: normInitTop,
      width: w,
      height: h,
      expandedEdges: noExpansion,
      isCompactFigure: isCompactFigureDimensions(w, h),
    };
  }

  const defaultPadRatio =
    typeof options.defaultPadRatio === 'number' &&
    Number.isFinite(options.defaultPadRatio) &&
    options.defaultPadRatio >= 0
      ? options.defaultPadRatio
      : 0.015;
  const maxExpandRatio =
    typeof options.maxExpandRatio === 'number' &&
    Number.isFinite(options.maxExpandRatio) &&
    options.maxExpandRatio >= defaultPadRatio
      ? options.maxExpandRatio
      : Math.max(defaultPadRatio, 0.038);
  const breathingPx =
    typeof options.breathingPx === 'number' &&
    Number.isFinite(options.breathingPx) &&
    options.breathingPx >= 0
      ? Math.round(options.breathingPx)
      : 2;

  const srcW =
    Number.isFinite(sourceImageSize?.width) && sourceImageSize.width > 0
      ? sourceImageSize.width
      : bufW;
  const srcH =
    Number.isFinite(sourceImageSize?.height) && sourceImageSize.height > 0
      ? sourceImageSize.height
      : bufH;

  let boundLeft = 0;
  let boundTop = 0;
  let boundRight = bufW;
  let boundBottom = bufH;

  if (options.boundsRect) {
    const bx = options.boundsRect.x;
    const by = options.boundsRect.y;
    const bw = options.boundsRect.width;
    const bh = options.boundsRect.height;
    if (
      Number.isFinite(bx) &&
      Number.isFinite(by) &&
      Number.isFinite(bw) &&
      Number.isFinite(bh) &&
      bw > 0 &&
      bh > 0
    ) {
      const candL = Math.max(0, Math.floor(bx));
      const candT = Math.max(0, Math.floor(by));
      const candR = Math.min(bufW, Math.ceil(bx + bw));
      const candB = Math.min(bufH, Math.ceil(by + bh));
      const interL = Math.max(candL, normInitLeft);
      const interT = Math.max(candT, normInitTop);
      const interR = Math.min(candR, normInitRight);
      const interB = Math.min(candB, normInitBottom);
      // 仅当 boundsRect 与初始框存在有效非空交集时启用钳位，否则回退至缓冲区全范围防止坐标反转
      if (candR > candL + 1 && candB > candT + 1 && interR > interL && interB > interT) {
        boundLeft = candL;
        boundTop = candT;
        boundRight = candR;
        boundBottom = candB;
      }
    }
  }

  const padX = Math.max(2, Math.round(srcW * defaultPadRatio));
  const padY = Math.max(2, Math.round(srcH * defaultPadRatio));
  const maxExtX = Math.max(padX + 4, Math.round(srcW * maxExpandRatio));
  const maxExtY = Math.max(padY + 4, Math.round(srcH * maxExpandRatio));

  const initLeft = Math.max(boundLeft, Math.min(boundRight - 1, normInitLeft));
  const initTop = Math.max(boundTop, Math.min(boundBottom - 1, normInitTop));
  const initRight = Math.max(initLeft + 1, Math.min(boundRight, normInitRight));
  const initBottom = Math.max(initTop + 1, Math.min(boundBottom, normInitBottom));

  // 第一步：默认安全外扩
  let curLeft = Math.max(boundLeft, initLeft - padX);
  let curTop = Math.max(boundTop, initTop - padY);
  let curRight = Math.min(boundRight, initRight + padX);
  let curBottom = Math.min(boundBottom, initBottom + padY);
  if (curRight <= curLeft) curRight = Math.min(boundRight, curLeft + 1);
  if (curBottom <= curTop) curBottom = Math.min(boundBottom, curTop + 1);

  // 搜索光晕范围（硬上限防吞入邻行无关文字）
  const searchLeft = Math.max(boundLeft, initLeft - maxExtX);
  const searchTop = Math.max(boundTop, initTop - maxExtY);
  const searchRight = Math.min(boundRight, initRight + maxExtX);
  const searchBottom = Math.min(boundBottom, initBottom + maxExtY);

  const searchW = Math.max(1, searchRight - searchLeft);
  const searchH = Math.max(1, searchBottom - searchTop);

  // 局部自适应墨迹阈值（替代硬编码 158，兼容暗光/亮纸扫描）
  const adaptiveLumaThreshold = estimateAdaptiveInkLumaThreshold(
    rgba,
    bufW,
    searchLeft,
    searchTop,
    searchW,
    searchH,
  );

  // 预计算搜索光晕内的印刷墨迹二值掩码（1 = 黑色/深灰印刷体，0 = 背景或红/蓝彩笔）
  const inkMask = new Uint8Array(searchW * searchH);
  for (let sy = 0; sy < searchH; sy += 1) {
    const imgY = searchTop + sy;
    const rowOff = imgY * bufW;
    const maskRow = sy * searchW;
    for (let sx = 0; sx < searchW; sx += 1) {
      const p = (rowOff + searchLeft + sx) * 4;
      if (isPrintedDarkInkPixel(rgba[p], rgba[p + 1], rgba[p + 2], adaptiveLumaThreshold)) {
        inkMask[maskRow + sx] = 1;
      }
    }
  }

  const visited = new Uint8Array(searchW * searchH);
  const queue = new Int32Array(searchW * searchH);
  // 单个连通域访问上限：防止误触整页黑边框或大面积阴影导致无限扩张
  const maxComponentPixels = Math.min(24_000, Math.max(1800, Math.round(searchW * searchH * 0.25)));

  const relL = curLeft - searchLeft;
  const relT = curTop - searchTop;
  const relR = curRight - 1 - searchLeft;
  const relB = curBottom - 1 - searchTop;

  let expMinX = relL;
  let expMinY = relT;
  let expMaxX = relR;
  let expMaxY = relB;

  // 仅在窄水平带内做短距桥接（<= 3px 水平间隙、|dy| <= 1），覆盖化学结构式断裂基团（HO— / —COOH）且不跨行跳跃
  const BRIDGE_DX_MAX = 3;

  const traceFromSeed = (seedX: number, seedY: number) => {
    if (seedX < 0 || seedX >= searchW || seedY < 0 || seedY >= searchH) return;
    const startIdx = seedY * searchW + seedX;
    if (!inkMask[startIdx] || visited[startIdx]) return;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    visited[startIdx] = 1;

    let compMinX = seedX;
    let compMaxX = seedX;
    let compMinY = seedY;
    let compMaxY = seedY;
    let count = 0;

    while (head < tail) {
      const idx = queue[head++];
      count += 1;
      if (count > maxComponentPixels) {
        // 疑似大面积边框/阴影，放弃本次异常扩展
        return;
      }

      const cx = idx % searchW;
      const cy = (idx - cx) / searchW;
      if (cx < compMinX) compMinX = cx;
      if (cx > compMaxX) compMaxX = cx;
      if (cy < compMinY) compMinY = cy;
      if (cy > compMaxY) compMaxY = cy;

      // 8 邻域连通追踪 + 水平 2~3px 短距桥接（覆盖断裂化学基团）
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= searchH) continue;
        const nRow = ny * searchW;
        const dxRange = dy === 0 ? BRIDGE_DX_MAX : 2;
        for (let dx = -dxRange; dx <= dxRange; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= searchW) continue;
          // 斜向仅允许紧邻 8 邻域或短距离 2px 水平偏移，避免向邻行扩散
          if (dy !== 0 && Math.abs(dx) > 2) continue;
          const nIdx = nRow + nx;
          if (inkMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    // 抑制横线作业纸长细水平线（高纵横比、极薄且几乎贯通整个搜索区宽度）导致的失控扩边
    const compW = compMaxX - compMinX + 1;
    const compH = compMaxY - compMinY + 1;
    const isRuledNotebookLine =
      compH <= 6 &&
      compW >= Math.max(40, Math.round(searchW * 0.72)) &&
      compW / Math.max(1, compH) >= 12;
    if (isRuledNotebookLine) {
      return;
    }

    if (compMinX < expMinX) expMinX = compMinX;
    if (compMaxX > expMaxX) expMaxX = compMaxX;
    if (compMinY < expMinY) expMinY = compMinY;
    if (compMaxY > expMaxY) expMaxY = compMaxY;
  };

  // 第二步：扫描当前裁剪框四条边界（2px 边缘带 + 外侧 2px 断笔桥接探测）上的印刷墨迹作为连通域种子
  const band = 2;
  for (let x = relL; x <= relR; x += 1) {
    for (let d = 0; d < band; d += 1) {
      traceFromSeed(x, relT + d);
      traceFromSeed(x, relB - d);
    }
  }
  for (let y = relT; y <= relB; y += 1) {
    for (let d = 0; d < band; d += 1) {
      traceFromSeed(relL + d, y);
      traceFromSeed(relR - d, y);
    }
    // 左右边缘外侧 1..2px 存在紧贴的断裂字母（如 `HO—` 与键线间有 1~2px 白隙）时同步触发追踪
    for (let g = 1; g <= 2; g += 1) {
      if (inkMask[y * searchW + Math.min(searchW - 1, relL + 1)] || inkMask[y * searchW + relL]) {
        traceFromSeed(relL - g, y);
      }
      if (inkMask[y * searchW + Math.max(0, relR - 1)] || inkMask[y * searchW + relR]) {
        traceFromSeed(relR + g, y);
      }
    }
  }

  const expandedLeft = expMinX < relL;
  const expandedRight = expMaxX > relR;
  const expandedTop = expMinY < relT;
  const expandedBottom = expMaxY > relB;

  if (expandedLeft) {
    curLeft = Math.max(searchLeft, searchLeft + expMinX - breathingPx);
  }
  if (expandedRight) {
    curRight = Math.min(searchRight, searchLeft + expMaxX + 1 + breathingPx);
  }
  if (expandedTop) {
    curTop = Math.max(searchTop, searchTop + expMinY - breathingPx);
  }
  if (expandedBottom) {
    curBottom = Math.min(searchBottom, searchTop + expMaxY + 1 + breathingPx);
  }

  const finalLeft = Math.max(boundLeft, Math.min(boundRight - 1, curLeft));
  const finalTop = Math.max(boundTop, Math.min(boundBottom - 1, curTop));
  const finalRight = Math.max(finalLeft + 1, Math.min(boundRight, curRight));
  const finalBottom = Math.max(finalTop + 1, Math.min(boundBottom, curBottom));

  const finalWidth = Math.max(1, finalRight - finalLeft);
  const finalHeight = Math.max(1, finalBottom - finalTop);

  return {
    x: finalLeft,
    y: finalTop,
    width: finalWidth,
    height: finalHeight,
    expandedEdges: {
      left: expandedLeft,
      right: expandedRight,
      top: expandedTop,
      bottom: expandedBottom,
    },
    isCompactFigure: isCompactFigureDimensions(finalWidth, finalHeight),
  };
}
