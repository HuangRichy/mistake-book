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
 * - 亮度足够深（luma < 158）
 * - 低饱和度且通道差值小（sat < 0.28 && max - min < 42），避免把红笔/蓝笔批改线当成印刷笔画追踪
 */
export function isPrintedDarkInkPixel(r: number, g: number, b: number): boolean {
  const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
  const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
  const delta = maxC - minC;
  const luma = (77 * r + 150 * g + 29 * b) >> 8;
  if (luma >= 158) return false;
  if (delta >= 42) return false;
  const sat = maxC === 0 ? 0 : delta / maxC;
  return sat < 0.28;
}

/**
 * 根据物理尺寸判断是否为矮小紧凑型插图（典型如有机小分子环状结构式）
 */
export function isCompactFigureDimensions(widthPx: number, heightPx: number): boolean {
  if (widthPx <= 0 || heightPx <= 0) return false;
  if (heightPx <= 150 && widthPx <= 520) return true;
  if (heightPx <= 190 && widthPx / heightPx >= 1.65) return true;
  return false;
}

/**
 * 基于 0–1000 归一化 BBox 判断是否为紧凑小尺寸插图（用于题卡预览与打印限高，避免小结构式被强行撑满整行）
 */
export function isCompactFigureBBox(bbox: BBox): boolean {
  const heightNorm = Math.max(0, bbox[2] - bbox[0]);
  const widthNorm = Math.max(0, bbox[3] - bbox[1]);
  if (heightNorm <= 0 || widthNorm <= 0) return false;
  if (heightNorm <= 105 && widthNorm <= 480) return true;
  if (heightNorm <= 125 && widthNorm / heightNorm >= 1.8) return true;
  return false;
}

/**
 * 扩展单题 BBox（0–1000 归一化坐标），为阶段二 OCR 裁剪补充四周安全留白（默认约 1.8%），
 * 防止紧贴右边界的化学方程式短产物（如 `→ Ag`、`H2`）被裁丢。
 */
export function expandQuestionBBoxForOcr(
  bbox: BBox,
  padXNorm = 18,
  padYNorm = 14,
): BBox {
  const ymin = Math.max(0, Math.round(bbox[0] - padYNorm));
  const xmin = Math.max(0, Math.round(bbox[1] - padXNorm));
  const ymax = Math.min(1000, Math.round(bbox[2] + padYNorm));
  const xmax = Math.min(1000, Math.round(bbox[3] + padXNorm));
  return [
    ymin,
    xmin,
    Math.max(ymin + 1, ymax),
    Math.max(xmin + 1, xmax),
  ];
}

/**
 * 纯 TypeScript 连通域防切边算法（Ink-Aware CCA Auto-Padding）：
 * 1. 先对初始 FIG 裁剪框施加 1.2%–1.8% 默认安全外扩（受限于 boundsRect）；
 * 2. 在 RGBA 像素缓冲区中过滤彩色手写笔迹，仅保留黑色/深灰印刷墨迹；
 * 3. 从紧贴四条边界的印刷墨迹像素出发做 8 邻域 BFS 连通域追踪，将压在边界上的末端原子/官能团
 *    （如 `HO-`、`H2C—CH2`、`-COOH`）完整包全，同时设安全上限（默认 3.8%）防吞入邻行正文。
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
  const defaultPadRatio = options.defaultPadRatio ?? 0.015;
  const maxExpandRatio = options.maxExpandRatio ?? 0.038;
  const breathingPx = options.breathingPx ?? 2;

  const bounds: PixelRect = options.boundsRect ?? {
    x: 0,
    y: 0,
    width: bufferWidth,
    height: bufferHeight,
  };
  const boundLeft = Math.max(0, Math.floor(bounds.x));
  const boundTop = Math.max(0, Math.floor(bounds.y));
  const boundRight = Math.min(bufferWidth, Math.ceil(bounds.x + bounds.width));
  const boundBottom = Math.min(bufferHeight, Math.ceil(bounds.y + bounds.height));

  const padX = Math.max(2, Math.round(sourceImageSize.width * defaultPadRatio));
  const padY = Math.max(2, Math.round(sourceImageSize.height * defaultPadRatio));
  const maxExtX = Math.max(padX + 4, Math.round(sourceImageSize.width * maxExpandRatio));
  const maxExtY = Math.max(padY + 4, Math.round(sourceImageSize.height * maxExpandRatio));

  const initLeft = Math.max(boundLeft, Math.floor(initialRect.x));
  const initTop = Math.max(boundTop, Math.floor(initialRect.y));
  const initRight = Math.min(boundRight, Math.ceil(initialRect.x + initialRect.width));
  const initBottom = Math.min(boundBottom, Math.ceil(initialRect.y + initialRect.height));

  // 第一步：默认安全外扩
  let curLeft = Math.max(boundLeft, initLeft - padX);
  let curTop = Math.max(boundTop, initTop - padY);
  let curRight = Math.min(boundRight, initRight + padX);
  let curBottom = Math.min(boundBottom, initBottom + padY);

  // 搜索光晕范围（硬上限防吞入邻行无关文字）
  const searchLeft = Math.max(boundLeft, initLeft - maxExtX);
  const searchTop = Math.max(boundTop, initTop - maxExtY);
  const searchRight = Math.min(boundRight, initRight + maxExtX);
  const searchBottom = Math.min(boundBottom, initBottom + maxExtY);

  const searchW = Math.max(1, searchRight - searchLeft);
  const searchH = Math.max(1, searchBottom - searchTop);

  // 预计算搜索光晕内的印刷墨迹二值掩码（1 = 黑色/深灰印刷体，0 = 背景或红/蓝彩笔）
  const inkMask = new Uint8Array(searchW * searchH);
  for (let sy = 0; sy < searchH; sy += 1) {
    const imgY = searchTop + sy;
    const rowOff = imgY * bufferWidth;
    const maskRow = sy * searchW;
    for (let sx = 0; sx < searchW; sx += 1) {
      const p = (rowOff + searchLeft + sx) * 4;
      if (isPrintedDarkInkPixel(rgba[p], rgba[p + 1], rgba[p + 2])) {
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

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= searchH) continue;
        const nRow = ny * searchW;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= searchW) continue;
          const nIdx = nRow + nx;
          if (inkMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (compMinX < expMinX) expMinX = compMinX;
    if (compMaxX > expMaxX) expMaxX = compMaxX;
    if (compMinY < expMinY) expMinY = compMinY;
    if (compMaxY > expMaxY) expMaxY = compMaxY;
  };

  // 第二步：扫描当前裁剪框四条边界（2px 边缘带）上的印刷墨迹作为连通域种子
  const band = 2;
  // 上边界与下边界
  for (let x = relL; x <= relR; x += 1) {
    for (let d = 0; d < band; d += 1) {
      traceFromSeed(x, relT + d);
      traceFromSeed(x, relB - d);
    }
  }
  // 左边界与右边界
  for (let y = relT; y <= relB; y += 1) {
    for (let d = 0; d < band; d += 1) {
      traceFromSeed(relL + d, y);
      traceFromSeed(relR - d, y);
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

  const finalWidth = Math.max(1, curRight - curLeft);
  const finalHeight = Math.max(1, curBottom - curTop);

  return {
    x: curLeft,
    y: curTop,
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
