import type { BBox } from '../types/schema';

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InkAwareCropOptions {
  /**
   * @deprecated 已改为「压字才扩边」策略，不再对干净白隙边盲目施加固定比例外扩；
   * 保留该字段仅作调用签名兼容。
   */
  defaultPadRatio?: number;
  /** 单侧连通域最大外扩上限（相对整图宽高，默认 3.8%，防吞入邻行正文） */
  maxExpandRatio?: number;
  /** 连通域扩展完成后额外保留的白边像素（默认 2px） */
  breathingPx?: number;
  /** 已落在干净白隙中的边最多推进的极小安全留白像素（默认 3px，且逐行校验绝不碰触新墨迹） */
  idleWhiteMarginPx?: number;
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
 * 判断单个 RGB 像素是否属于黑色/深灰印刷墨迹，严格滤除红/粉/棕红/蓝/紫等彩色手写笔迹：
 * - 亮度低于阈值（支持局部 Otsu 自适应阈值，默认 158）
 * - 收紧通道差与饱和度门限（delta < 32, sat < 0.22），并针对叠画变暗或偏棕红的低饱和红笔/蓝笔/玫红笔增加定向排除，
 *   防止红笔充当连通桥将化学结构式与下方选项正文连在一起。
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
  if (delta >= 32) return false;
  const sat = maxC === 0 ? 0 : delta / maxC;
  if (sat >= 0.22) return false;

  // 定向过滤叠画变暗的红笔/棕红笔/粉笔（即使低饱和度也存在明显红通道优势）
  const maxGB = g >= b ? g : b;
  if (r - maxGB >= 15 && sat >= 0.13) return false;

  // 定向过滤蓝/青色手写笔迹
  const maxRG = r >= g ? r : g;
  if (b - maxRG >= 15 && sat >= 0.13) return false;

  // 定向过滤洋红/紫红笔迹
  if (r - g >= 15 && b - g >= 10 && sat >= 0.13) return false;

  return true;
}

function isNeutralAchromaticPixel(r: number, g: number, b: number): boolean {
  const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
  const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
  const delta = maxC - minC;
  if (delta >= 32) return false;
  const sat = maxC === 0 ? 0 : delta / maxC;
  if (sat >= 0.22) return false;
  const maxGB = g >= b ? g : b;
  if (r - maxGB >= 15 && sat >= 0.13) return false;
  const maxRG = r >= g ? r : g;
  if (b - maxRG >= 15 && sat >= 0.13) return false;
  if (r - g >= 15 && b - g >= 10 && sat >= 0.13) return false;
  return true;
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
      if (!isNeutralAchromaticPixel(r, g, b)) continue;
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
 * 水平正文行墙检测：
 * 沿垂直方向（向上或向下）扫描原始插图边界之外的行墨迹投影；
 * 一旦跨过连续 ≥ 2px 干净白行隙后遇到新的高密度水平印刷正文行（典型选项如 `A. ...`），
 * 立即返回白隙处硬墙行号，阻断连通域或留白推进跨隙吞入相邻正文行。
 */
function detectHorizontalTextLineWall(
  inkMask: Uint8Array,
  searchW: number,
  searchH: number,
  scanX0: number,
  scanX1: number,
  startEdgeY: number,
  direction: -1 | 1,
): number {
  const x0 = Math.max(0, scanX0);
  const x1 = Math.min(searchW - 1, scanX1);
  const spanW = Math.max(1, x1 - x0 + 1);
  const cleanRowMaxNoise = spanW >= 90 ? 1 : 0;

  const countRowInk = (y: number): number => {
    const off = y * searchW;
    let cnt = 0;
    for (let x = x0; x <= x1; x += 1) {
      if (inkMask[off + x]) cnt += 1;
    }
    return cnt;
  };

  let consecutiveClean = countRowInk(startEdgeY) <= cleanRowMaxNoise ? 1 : 0;
  let seenCleanGap = consecutiveClean >= 2;
  let gapBoundaryY = startEdgeY;

  const limitY = direction === 1 ? searchH - 1 : 0;
  let y = startEdgeY + direction;

  while (direction === 1 ? y <= limitY : y >= limitY) {
    const rowInk = countRowInk(y);
    if (rowInk <= cleanRowMaxNoise) {
      consecutiveClean += 1;
      gapBoundaryY = y;
      if (consecutiveClean >= 2) {
        seenCleanGap = true;
      }
      y += direction;
      continue;
    }

    if (!seenCleanGap) {
      consecutiveClean = 0;
      y += direction;
      continue;
    }

    // 跨过 ≥ 2px 干净白隙后遇到新的印刷墨迹带：统计该墨迹带的水平覆盖特征以识别正文行墙
    const bandStart = y;
    let bandEnd = y;
    let bandRows = 0;
    const colOccupied = new Uint8Array(spanW);
    let bandInkTotal = 0;

    while (direction === 1 ? y <= limitY : y >= limitY) {
      const rInk = countRowInk(y);
      if (rInk <= cleanRowMaxNoise) break;
      bandEnd = y;
      bandRows += 1;
      bandInkTotal += rInk;
      const off = y * searchW;
      for (let x = x0; x <= x1; x += 1) {
        if (inkMask[off + x]) colOccupied[x - x0] = 1;
      }
      y += direction;
      // 单行正文不会超过 48px，提前截断避免扫完整张图
      if (bandRows >= 48) break;
    }

    let occupiedCols = 0;
    let minOccX = spanW;
    let maxOccX = -1;
    let clusters = 0;
    let inCluster = false;
    let gapRun = 0;
    for (let i = 0; i < spanW; i += 1) {
      if (colOccupied[i]) {
        occupiedCols += 1;
        if (i < minOccX) minOccX = i;
        if (i > maxOccX) maxOccX = i;
        if (!inCluster) {
          clusters += 1;
          inCluster = true;
        }
        gapRun = 0;
      } else if (inCluster) {
        gapRun += 1;
        if (gapRun >= 2) {
          inCluster = false;
        }
      }
    }

    const horizSpan = maxOccX >= minOccX ? maxOccX - minOccX + 1 : 0;
    const colCoverage = occupiedCols / spanW;
    // 单个窄杂原子（如环氧乙烷顶部孤立 'O' / 'N' / 'S'，单簇且宽度 <= 28px）绝不是水平正文行墙
    const isSingleNarrowAtom =
      clusters <= 1 && horizSpan <= 28 && colCoverage < 0.28;
    const isTextLineWall =
      !isSingleNarrowAtom &&
      bandRows >= 3 &&
      (colCoverage >= 0.14 ||
        (horizSpan >= Math.max(24, Math.round(spanW * 0.28)) && clusters >= 2) ||
        bandInkTotal >= Math.max(24, Math.round(spanW * 0.35)));

    if (isTextLineWall) {
      // 将硬墙设在白隙紧靠正文行内侧 1px 之前，确保绝不触及该正文行
      const beforeBand = bandStart - direction;
      const safeWall =
        direction === 1
          ? Math.max(startEdgeY, Math.min(gapBoundaryY, beforeBand))
          : Math.min(startEdgeY, Math.max(gapBoundaryY, beforeBand));
      return safeWall;
    }

    // 非正文行的小块孤立像素（如噪点）则重置计数继续扫描
    consecutiveClean = 0;
    seenCleanGap = false;
    // 防止 y 未前进
    if (bandEnd === y) {
      y += direction;
    }
  }

  return limitY;
}

/**
 * 去彩笔后底部/顶部孤立选项文本行自动内裁（Inward Text-Line Trim）：
 * 针对 VLM 橙框本身已把紧邻化学结构式下方的 `A. ...` 选项正文一并框进来的情况：
 * 在已过滤红/蓝彩笔的黑墨掩码中，严格限定图高 >= 100px 且多字符整行水平跨度 > 120px 时才触发内裁，
 * 绝不误伤微型化学结构式（如 ~117×46 环氧乙烷）顶部的单个杂原子 O/N/S：
 * 1. 该带上方（底部场景）存在贯穿整宽的 ≥ 3px 干净水平白隙；
 * 2. 带高符合单行正文特征（6–40px）且具备较大水平跨度（> 120px）与多字符簇特征（clusters >= 3）；
 * 3. 白隙另一侧存在充足的结构式主体墨迹。
 * 命中后将对应边向内收紧至白隙中线，彻底切除误框选项行。
 */
function trimInwardIsolatedTextLine(
  inkMask: Uint8Array,
  searchW: number,
  relL: number,
  relT: number,
  relR: number,
  relB: number,
  edge: 'bottom' | 'top',
): { trimmed: boolean; nextEdgeY: number } {
  const initW = relR - relL + 1;
  const initH = relB - relT + 1;
  // 严格限制在图高 >= 100px 且宽度足够承载整行多字符选项文本的插图上，绝不误裁小结构式顶部单原子 O
  if (initW < 120 || initH < 100) {
    return { trimmed: false, nextEdgeY: edge === 'bottom' ? relB : relT };
  }

  const cleanRowMaxNoise = initW >= 90 ? 1 : 0;
  const countRowInk = (y: number): number => {
    const off = y * searchW;
    let cnt = 0;
    for (let x = relL; x <= relR; x += 1) {
      if (inkMask[off + x]) cnt += 1;
    }
    return cnt;
  };

  // 最大内裁探索高度：底部/顶部约 34% 范围（覆盖 22%–32% 常见单行选项带 + 少量底边留白）
  const maxBandH = Math.min(40, Math.max(12, Math.round(initH * 0.34)));
  const maxOuterPad = Math.min(18, Math.round(initH * 0.14));

  if (edge === 'bottom') {
    // 1. 跳过极底端纯空白行，找到最底部的印刷墨迹行 lowestInkY
    let lowestInkY = relB;
    let skipped = 0;
    while (lowestInkY > relT + 10 && skipped <= maxOuterPad && countRowInk(lowestInkY) <= cleanRowMaxNoise) {
      lowestInkY -= 1;
      skipped += 1;
    }
    if (countRowInk(lowestInkY) <= cleanRowMaxNoise) {
      return { trimmed: false, nextEdgeY: relB };
    }

    // 2. 向上扫描该底部墨迹带，允许字内 1px 间断，遇到连续 ≥ 3px 干净白隙时截断
    let bandTop = lowestInkY;
    let y = lowestInkY;
    let consecutiveClean = 0;
    let gapBottom = -1;
    let gapTop = -1;
    const minScanY = Math.max(relT + 6, lowestInkY - maxBandH - 12);

    while (y >= minScanY) {
      const rInk = countRowInk(y);
      if (rInk <= cleanRowMaxNoise) {
        if (consecutiveClean === 0) {
          gapBottom = y;
        }
        consecutiveClean += 1;
        gapTop = y;
        if (consecutiveClean >= 3) {
          // 继续向上扫完完整白隙，取白隙中线
          let g = y - 1;
          while (g >= relT && countRowInk(g) <= cleanRowMaxNoise) {
            gapTop = g;
            g -= 1;
          }
          break;
        }
      } else {
        consecutiveClean = 0;
        bandTop = y;
        if (lowestInkY - bandTop + 1 > maxBandH) {
          return { trimmed: false, nextEdgeY: relB };
        }
      }
      y -= 1;
    }

    if (consecutiveClean < 3 || gapBottom < 0 || gapTop < 0) {
      return { trimmed: false, nextEdgeY: relB };
    }

    const bandH = lowestInkY - bandTop + 1;
    if (bandH < 6 || bandH > 40) {
      return { trimmed: false, nextEdgeY: relB };
    }

    // 3. 验证底部墨迹带具备水平单行多字符正文特征（水平跨度 > 120px 且至少 3 个字符簇），绝不误裁单原子标签
    const colOccupied = new Uint8Array(initW);
    let bandInkTotal = 0;
    for (let by = bandTop; by <= lowestInkY; by += 1) {
      const off = by * searchW;
      for (let x = relL; x <= relR; x += 1) {
        if (inkMask[off + x]) {
          colOccupied[x - relL] = 1;
          bandInkTotal += 1;
        }
      }
    }

    let minOcc = initW;
    let maxOcc = -1;
    let clusters = 0;
    let inCluster = false;
    let colGap = 0;
    for (let i = 0; i < initW; i += 1) {
      if (colOccupied[i]) {
        if (i < minOcc) minOcc = i;
        if (i > maxOcc) maxOcc = i;
        if (!inCluster) {
          clusters += 1;
          inCluster = true;
        }
        colGap = 0;
      } else if (inCluster) {
        colGap += 1;
        if (colGap >= 2) inCluster = false;
      }
    }

    const horizSpan = maxOcc >= minOcc ? maxOcc - minOcc + 1 : 0;
    const looksLikeOptionTextLine =
      horizSpan > 120 &&
      horizSpan >= Math.round(initW * 0.4) &&
      clusters >= 3;
    if (!looksLikeOptionTextLine) {
      return { trimmed: false, nextEdgeY: relB };
    }

    // 4. 确认白隙上方确实有结构式主体墨迹
    let aboveInkTotal = 0;
    for (let ay = relT; ay < gapTop; ay += 1) {
      aboveInkTotal += countRowInk(ay);
    }
    if (aboveInkTotal < Math.max(20, Math.round(bandInkTotal * 0.3))) {
      return { trimmed: false, nextEdgeY: relB };
    }

    const gapMidY = Math.max(relT + 6, Math.floor((gapTop + gapBottom) / 2));
    return { trimmed: true, nextEdgeY: gapMidY };
  }

  // 对称处理顶部孤立单行正文
  let highestInkY = relT;
  let skipped = 0;
  while (highestInkY < relB - 10 && skipped <= maxOuterPad && countRowInk(highestInkY) <= cleanRowMaxNoise) {
    highestInkY += 1;
    skipped += 1;
  }
  if (countRowInk(highestInkY) <= cleanRowMaxNoise) {
    return { trimmed: false, nextEdgeY: relT };
  }

  let bandBottom = highestInkY;
  let y = highestInkY;
  let consecutiveClean = 0;
  let gapTop = -1;
  let gapBottom = -1;
  const maxScanY = Math.min(relB - 6, highestInkY + maxBandH + 12);

  while (y <= maxScanY) {
    const rInk = countRowInk(y);
    if (rInk <= cleanRowMaxNoise) {
      if (consecutiveClean === 0) {
        gapTop = y;
      }
      consecutiveClean += 1;
      gapBottom = y;
      if (consecutiveClean >= 3) {
        let g = y + 1;
        while (g <= relB && countRowInk(g) <= cleanRowMaxNoise) {
          gapBottom = g;
          g += 1;
        }
        break;
      }
    } else {
      consecutiveClean = 0;
      bandBottom = y;
      if (bandBottom - highestInkY + 1 > maxBandH) {
        return { trimmed: false, nextEdgeY: relT };
      }
    }
    y += 1;
  }

  if (consecutiveClean < 3 || gapTop < 0 || gapBottom < 0) {
    return { trimmed: false, nextEdgeY: relT };
  }

  const bandH = bandBottom - highestInkY + 1;
  if (bandH < 6 || bandH > 40) {
    return { trimmed: false, nextEdgeY: relT };
  }

  const colOccupied = new Uint8Array(initW);
  let bandInkTotal = 0;
  for (let by = highestInkY; by <= bandBottom; by += 1) {
    const off = by * searchW;
    for (let x = relL; x <= relR; x += 1) {
      if (inkMask[off + x]) {
        colOccupied[x - relL] = 1;
        bandInkTotal += 1;
      }
    }
  }

  let minOcc = initW;
  let maxOcc = -1;
  let clusters = 0;
  let inCluster = false;
  let colGap = 0;
  for (let i = 0; i < initW; i += 1) {
    if (colOccupied[i]) {
      if (i < minOcc) minOcc = i;
      if (i > maxOcc) maxOcc = i;
      if (!inCluster) {
        clusters += 1;
        inCluster = true;
      }
      colGap = 0;
    } else if (inCluster) {
      colGap += 1;
      if (colGap >= 2) inCluster = false;
    }
  }

  const horizSpan = maxOcc >= minOcc ? maxOcc - minOcc + 1 : 0;
  const looksLikeTextLine =
    horizSpan > 120 &&
    horizSpan >= Math.round(initW * 0.4) &&
    clusters >= 3;
  if (!looksLikeTextLine) {
    return { trimmed: false, nextEdgeY: relT };
  }

  let belowInkTotal = 0;
  for (let ay = gapBottom + 1; ay <= relB; ay += 1) {
    belowInkTotal += countRowInk(ay);
  }
  if (belowInkTotal < Math.max(20, Math.round(bandInkTotal * 0.3))) {
    return { trimmed: false, nextEdgeY: relT };
  }

  const gapMidY = Math.min(relB - 6, Math.ceil((gapTop + gapBottom) / 2));
  return { trimmed: true, nextEdgeY: gapMidY };
}

/**
 * 纯 TypeScript 连通域防切边算法（Ink-Aware CCA Auto-Padding）：
 * 1. 严格校验输入尺寸、像素缓冲区长度与 boundsRect 交集，防范 NaN/反转/越界；
 * 2. 去彩笔后先执行「底部/顶部孤立选项行自动内裁（Inward Text-Line Trim）」，切除被 VLM 误框进来的 `A. ...` 选项文字；
 * 3. 采用「压字才扩边」+「左右小字符间隙探测（Atomic Symbol Gap Bridge）」：
 *    - 压到印刷笔画的边直接触发 8 邻域 + 水平短距桥接 BFS 外扩（上限默认 3.8%）；
 *    - 左右边界即便落在 2–14px 字间白隙（如环氧乙烷 `H₂` 与 `C—CH₂` 间白隙），亦在主体垂直核心带内探测紧邻小尺寸原子符号并自动纳入，遇大白隙或反应箭头即停；
 *    - 干净白隙的上下边绝不盲目外扩，最多仅逐行零墨迹校验推进 2–4px 极小留白，并受「水平正文行墙」硬阻断。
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

  const maxExpandRatio =
    typeof options.maxExpandRatio === 'number' &&
    Number.isFinite(options.maxExpandRatio) &&
    options.maxExpandRatio > 0
      ? options.maxExpandRatio
      : 0.038;
  const breathingPx =
    typeof options.breathingPx === 'number' &&
    Number.isFinite(options.breathingPx) &&
    options.breathingPx >= 0
      ? Math.round(options.breathingPx)
      : 4;
  const idleWhiteMarginPx =
    typeof options.idleWhiteMarginPx === 'number' &&
    Number.isFinite(options.idleWhiteMarginPx) &&
    options.idleWhiteMarginPx >= 0
      ? Math.min(4, Math.round(options.idleWhiteMarginPx))
      : 3;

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
      // 仅当 boundsRect 与初始框存在有效非空交集时启用外扩钳位，且绝不裁切原始初始框内部
      if (candR > candL + 1 && candB > candT + 1 && interR > interL && interB > interT) {
        boundLeft = Math.min(normInitLeft, candL);
        boundTop = Math.min(normInitTop, candT);
        boundRight = Math.max(normInitRight, candR);
        boundBottom = Math.max(normInitBottom, candB);
      }
    }
  }

  // 微型结构式（宽 < 300px 或高 < 150px，如 ~117×46 环氧乙烷）启用绝对像素扩边下限与至少 4px 压字纯白留白
  const rawInitW = Math.max(1, normInitRight - normInitLeft);
  const rawInitH = Math.max(1, normInitBottom - normInitTop);
  const isSmallFigure = rawInitW < 300 || rawInitH < 150;
  const effectiveBreathingPx = isSmallFigure ? Math.max(4, breathingPx) : breathingPx;
  const maxExtX = isSmallFigure
    ? Math.max(28, Math.round(srcW * Math.max(maxExpandRatio, 0.03)))
    : Math.max(8, Math.round(srcW * maxExpandRatio));
  const maxExtY = isSmallFigure
    ? Math.max(24, Math.round(srcH * Math.max(maxExpandRatio, 0.03)))
    : Math.max(8, Math.round(srcH * maxExpandRatio));

  const initLeft = Math.max(boundLeft, Math.min(boundRight - 1, normInitLeft));
  const initTop = Math.max(boundTop, Math.min(boundBottom - 1, normInitTop));
  const initRight = Math.max(initLeft + 1, Math.min(boundRight, normInitRight));
  const initBottom = Math.max(initTop + 1, Math.min(boundBottom, normInitBottom));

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

  // 预计算搜索光晕内的印刷墨迹二值掩码（1 = 黑色/深灰印刷体，0 = 背景或红/粉/棕红/蓝彩笔）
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

  // 初始 FIG 框在搜索掩码坐标系内的精确边界（不做盲目默认外扩）
  const relL = initLeft - searchLeft;
  let relT = initTop - searchTop;
  const relR = initRight - 1 - searchLeft;
  let relB = initBottom - 1 - searchTop;

  // 步骤 0：去彩笔后自动内裁被 VLM 误框进来的底部/顶部孤立选项正文行（如青蒿琥酯底部的 `A. ...`）
  const bottomTrim = trimInwardIsolatedTextLine(inkMask, searchW, relL, relT, relR, relB, 'bottom');
  if (bottomTrim.trimmed) {
    relB = bottomTrim.nextEdgeY;
  }
  const topTrim = trimInwardIsolatedTextLine(inkMask, searchW, relL, relT, relR, relB, 'top');
  if (topTrim.trimmed) {
    relT = topTrim.nextEdgeY;
  }

  // 检测上下「水平正文行墙」，禁止垂直扩展跨越干净白隙进入相邻正文行（如选项 A）
  const wallTopY = topTrim.trimmed
    ? relT
    : detectHorizontalTextLineWall(
        inkMask,
        searchW,
        searchH,
        relL - 4,
        relR + 4,
        relT,
        -1,
      );
  const wallBottomY = bottomTrim.trimmed
    ? relB
    : detectHorizontalTextLineWall(
        inkMask,
        searchW,
        searchH,
        relL - 4,
        relR + 4,
        relB,
        1,
      );

  const hasInkAt = (x: number, y: number): boolean => {
    if (x < 0 || x >= searchW || y < 0 || y >= searchH) return false;
    return inkMask[y * searchW + x] === 1;
  };

  // 第一步：「压字才扩边」——逐边检查原始 fig.bbox 边界内外窄带是否真的压到印刷墨迹
  let leftCut = false;
  let rightCut = false;
  let topCut = false;
  let bottomCut = false;

  for (let y = relT; y <= relB; y += 1) {
    const leftInside = hasInkAt(relL, y) || hasInkAt(relL + 1, y);
    const leftOutside = hasInkAt(relL - 1, y) || hasInkAt(relL - 2, y);
    if ((leftInside && leftOutside) || (hasInkAt(relL, y) && (hasInkAt(relL, y - 1) || hasInkAt(relL, y + 1)))) {
      leftCut = true;
    }

    const rightInside = hasInkAt(relR, y) || hasInkAt(relR - 1, y);
    const rightOutside = hasInkAt(relR + 1, y) || hasInkAt(relR + 2, y);
    if ((rightInside && rightOutside) || (hasInkAt(relR, y) && (hasInkAt(relR, y - 1) || hasInkAt(relR, y + 1)))) {
      rightCut = true;
    }
  }

  for (let x = relL; x <= relR; x += 1) {
    if (!topTrim.trimmed && relT > wallTopY) {
      const topInside = hasInkAt(x, relT) || hasInkAt(x, relT + 1);
      const topOutside =
        (relT - 1 >= wallTopY && hasInkAt(x, relT - 1)) ||
        (relT - 2 >= wallTopY && hasInkAt(x, relT - 2));
      if (
        (topInside && topOutside) ||
        (hasInkAt(x, relT) && (hasInkAt(x - 1, relT) || hasInkAt(x + 1, relT)))
      ) {
        topCut = true;
      }
    }

    if (!bottomTrim.trimmed && relB < wallBottomY) {
      const botInside = hasInkAt(x, relB) || hasInkAt(x, relB - 1);
      const botOutside =
        (relB + 1 <= wallBottomY && hasInkAt(x, relB + 1)) ||
        (relB + 2 <= wallBottomY && hasInkAt(x, relB + 2));
      if (
        (botInside && botOutside) ||
        (hasInkAt(x, relB) && (hasInkAt(x - 1, relB) || hasInkAt(x + 1, relB)))
      ) {
        bottomCut = true;
      }
    }
  }

  const visited = new Uint8Array(searchW * searchH);
  const queue = new Int32Array(searchW * searchH);
  // 单个连通域访问上限：防止误触整页黑边框或大面积阴影导致无限扩张
  const maxComponentPixels = Math.min(24_000, Math.max(1800, Math.round(searchW * searchH * 0.25)));

  let expMinX = relL;
  let expMinY = relT;
  let expMaxX = relR;
  let expMaxY = relB;

  // 仅在窄水平带内做短距桥接（<= 3px 水平间隙、|dy| <= 1），覆盖化学结构式断裂基团（HO— / —COOH）且不跨行跳跃
  const BRIDGE_DX_MAX = 3;

  const traceFromSeed = (
    seedX: number,
    seedY: number,
    edge: 'left' | 'right' | 'top' | 'bottom',
    optionsTrace?: { atomicOnly?: boolean; maxAtomicW?: number; maxAtomicH?: number; minY?: number; maxY?: number },
  ): boolean => {
    const minY = optionsTrace?.minY ?? wallTopY;
    const maxY = optionsTrace?.maxY ?? wallBottomY;
    if (seedX < 0 || seedX >= searchW || seedY < minY || seedY > maxY) return false;
    const startIdx = seedY * searchW + seedX;
    if (!inkMask[startIdx] || visited[startIdx]) return false;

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
        return false;
      }

      const cx = idx % searchW;
      const cy = (idx - cx) / searchW;
      if (cx < compMinX) compMinX = cx;
      if (cx > compMaxX) compMaxX = cx;
      if (cy < compMinY) compMinY = cy;
      if (cy > compMaxY) compMaxY = cy;

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < minY || ny > maxY) continue;
        const nRow = ny * searchW;
        const dxRange = dy === 0 ? BRIDGE_DX_MAX : 2;
        for (let dx = -dxRange; dx <= dxRange; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= searchW) continue;
          if (dy !== 0 && Math.abs(dx) > 2) continue;
          const nIdx = nRow + nx;
          if (inkMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const compW = compMaxX - compMinX + 1;
    const compH = compMaxY - compMinY + 1;
    const isRuledNotebookLine =
      compH <= 6 &&
      compW >= Math.max(40, Math.round(searchW * 0.72)) &&
      compW / Math.max(1, compH) >= 12;
    if (isRuledNotebookLine) {
      return false;
    }

    if (optionsTrace?.atomicOnly) {
      const maxAtomicW = optionsTrace.maxAtomicW ?? Math.max(38, Math.round(srcW * 0.032));
      const maxAtomicH = optionsTrace.maxAtomicH ?? Math.max(36, Math.round((relB - relT + 1) * 0.85));
      // 排除反应箭头、长横线或整行正文段落，仅纳入孤立原子/官能团小字符（如 H₂、HO、O、CH₃）
      const isReactionArrowOrRule = compH <= 5 && compW >= 20 && compW / Math.max(1, compH) >= 4.5;
      if (isReactionArrowOrRule || compW > maxAtomicW || compH > maxAtomicH) {
        return false;
      }
    }

    let updated = false;
    if (edge === 'left' && compMinX < expMinX) {
      expMinX = compMinX;
      updated = true;
    }
    if (edge === 'right' && compMaxX > expMaxX) {
      expMaxX = compMaxX;
      updated = true;
    }
    if (edge === 'top' && compMinY < expMinY) {
      expMinY = compMinY;
      updated = true;
      if (optionsTrace?.atomicOnly) {
        if (compMinX < expMinX) expMinX = compMinX;
        if (compMaxX > expMaxX) expMaxX = compMaxX;
      }
    }
    if (edge === 'bottom' && compMaxY > expMaxY) {
      expMaxY = compMaxY;
      updated = true;
      if (optionsTrace?.atomicOnly) {
        if (compMinX < expMinX) expMinX = compMinX;
        if (compMaxX > expMaxX) expMaxX = compMaxX;
      }
    }
    return updated;
  };

  // 第二步：仅对确实压字的边发起连通域外扩追踪
  const band = 2;
  if (topCut) {
    for (let x = relL; x <= relR; x += 1) {
      for (let d = 0; d < band; d += 1) {
        traceFromSeed(x, relT + d, 'top');
        traceFromSeed(x, relT - 1 - d, 'top');
      }
    }
  }
  if (bottomCut) {
    for (let x = relL; x <= relR; x += 1) {
      for (let d = 0; d < band; d += 1) {
        traceFromSeed(x, relB - d, 'bottom');
        traceFromSeed(x, relB + 1 + d, 'bottom');
      }
    }
  }
  if (leftCut) {
    for (let y = relT; y <= relB; y += 1) {
      for (let d = 0; d < band; d += 1) {
        traceFromSeed(relL + d, y, 'left');
      }
      for (let g = 1; g <= 2; g += 1) {
        if (hasInkAt(relL, y) || hasInkAt(relL + 1, y) || hasInkAt(relL - 1, y)) {
          traceFromSeed(relL - g, y, 'left');
        }
      }
    }
  }
  if (rightCut) {
    for (let y = relT; y <= relB; y += 1) {
      for (let d = 0; d < band; d += 1) {
        traceFromSeed(relR - d, y, 'right');
      }
      for (let g = 1; g <= 2; g += 1) {
        if (hasInkAt(relR, y) || hasInkAt(relR - 1, y) || hasInkAt(relR + 1, y)) {
          traceFromSeed(relR + g, y, 'right');
        }
      }
    }
  }

  // 第三步：左右边界小字符间隙探测 + 上下键线-杂原子短缝桥接（Atomic / Heteroatom Gap Bridge）
  // 1) 左右方向：针对边界刚好落在字间白隙（如 `H₂` 与 `C—CH₂` 之间 2–4px 间隙）导致未压字漏切的情况；
  // 2) 上下方向：针对斜键顶端隔 2–6px 白隙的孤立杂原子（如环氧乙烷顶部 `O`、`N`、`S`），向外探测 3–14px 窄窗口并自动收入，同时严格拒收多字符正文行。
  let coreTopY = relB;
  let coreBottomY = relT;
  let coreLeftX = relR;
  let coreRightX = relL;
  let hasInteriorInk = false;
  for (let y = relT; y <= relB; y += 1) {
    const off = y * searchW;
    for (let x = relL; x <= relR; x += 1) {
      if (inkMask[off + x]) {
        if (y < coreTopY) coreTopY = y;
        if (y > coreBottomY) coreBottomY = y;
        if (x < coreLeftX) coreLeftX = x;
        if (x > coreRightX) coreRightX = x;
        hasInteriorInk = true;
      }
    }
  }

  if (hasInteriorInk && coreBottomY >= coreTopY) {
    const probeTop = Math.max(wallTopY, Math.max(relT, coreTopY - 4));
    const probeBottom = Math.min(wallBottomY, Math.min(relB, coreBottomY + 4));
    const initW = relR - relL + 1;
    const initH = relB - relT + 1;
    const innerAnchorDepth = Math.max(8, Math.min(24, Math.round(initW * 0.25)));
    const gapWindowPx = Math.max(6, Math.min(14, Math.round(srcW * 0.012)));

    const probeAtomicSide = (side: 'left' | 'right') => {
      const dir = side === 'left' ? -1 : 1;
      const anchorEdge = side === 'left' ? relL : relR;
      // 确认框内临近该侧边界确实存在主骨架墨迹
      let hasNearEdgeSkeleton = false;
      for (let y = probeTop; y <= probeBottom && !hasNearEdgeSkeleton; y += 1) {
        for (let d = 0; d < innerAnchorDepth; d += 1) {
          const ax = anchorEdge - dir * d;
          if (ax < relL || ax > relR) break;
          if (hasInkAt(ax, y)) {
            hasNearEdgeSkeleton = true;
            break;
          }
        }
      }
      if (!hasNearEdgeSkeleton) return;

      // 最多做两跳短距字间桥接（例如 `C` <-3px-> `2` <-2px-> `H`），遇到大白隙立即停止
      let searchOrigin = side === 'left' ? expMinX : expMaxX;
      for (let hop = 0; hop < 2; hop += 1) {
        const hopMaxGap = hop === 0 ? gapWindowPx : 4;
        let foundCol = -1;
        for (let step = 1; step <= hopMaxGap; step += 1) {
          const px = searchOrigin + dir * step;
          if (px < 0 || px >= searchW) break;
          for (let y = probeTop; y <= probeBottom; y += 1) {
            if (hasInkAt(px, y) && !visited[y * searchW + px]) {
              foundCol = px;
              break;
            }
          }
          if (foundCol !== -1) break;
        }
        if (foundCol === -1) break;

        let absorbed = false;
        for (let y = probeTop; y <= probeBottom; y += 1) {
          if (hasInkAt(foundCol, y) && !visited[y * searchW + foundCol]) {
            if (
              traceFromSeed(foundCol, y, side, {
                atomicOnly: true,
                minY: probeTop,
                maxY: probeBottom,
              })
            ) {
              absorbed = true;
            }
          }
        }
        if (!absorbed) break;
        searchOrigin = side === 'left' ? expMinX : expMaxX;
      }
    };

    const probeVerticalHeteroatomSide = (side: 'top' | 'bottom') => {
      if (side === 'top' && topTrim.trimmed) return;
      if (side === 'bottom' && bottomTrim.trimmed) return;

      const dir = side === 'top' ? -1 : 1;
      const anchorEdgeY = side === 'top' ? relT : relB;
      const innerAnchorDepthY = Math.max(8, Math.min(24, Math.round(initH * 0.45)));
      const probeLeft = Math.max(0, coreLeftX - 6);
      const probeRight = Math.min(searchW - 1, coreRightX + 6);

      // 确认框内临近上/下边界存在骨架/斜键墨迹（锚定杂原子对应列区）
      let hasNearEdgeBond = false;
      for (let d = 0; d < innerAnchorDepthY && !hasNearEdgeBond; d += 1) {
        const ay = anchorEdgeY - dir * d;
        if (ay < relT || ay > relB) break;
        for (let x = probeLeft; x <= probeRight; x += 1) {
          if (hasInkAt(x, ay)) {
            hasNearEdgeBond = true;
            break;
          }
        }
      }
      if (!hasNearEdgeBond) return;

      const verticalGapWindowPx = 14;
      const searchOriginY = side === 'top' ? expMinY : expMaxY;
      let foundRow = -1;
      for (let step = 1; step <= verticalGapWindowPx; step += 1) {
        const py = searchOriginY + dir * step;
        if (py < wallTopY || py > wallBottomY) break;
        for (let x = probeLeft; x <= probeRight; x += 1) {
          if (hasInkAt(x, py) && !visited[py * searchW + x]) {
            foundRow = py;
            break;
          }
        }
        if (foundRow !== -1) break;
      }
      if (foundRow === -1) return;

      // 拒收多字符水平正文行：仅允许窄单原子/小杂原子基团（水平跨度 <= 44px 且字符簇 <= 2）
      const checkL = Math.max(0, relL - 6);
      const checkR = Math.min(searchW - 1, relR + 6);
      const checkW = Math.max(1, checkR - checkL + 1);
      const colOcc = new Uint8Array(checkW);
      for (let dy = 0; dy <= 10; dy += 1) {
        const ry = foundRow + dir * dy;
        if (ry < wallTopY || ry > wallBottomY) break;
        const off = ry * searchW;
        for (let x = checkL; x <= checkR; x += 1) {
          if (inkMask[off + x]) colOcc[x - checkL] = 1;
        }
      }
      let minOcc = checkW;
      let maxOcc = -1;
      let clusters = 0;
      let inCluster = false;
      let colGap = 0;
      for (let i = 0; i < checkW; i += 1) {
        if (colOcc[i]) {
          if (i < minOcc) minOcc = i;
          if (i > maxOcc) maxOcc = i;
          if (!inCluster) {
            clusters += 1;
            inCluster = true;
          }
          colGap = 0;
        } else if (inCluster) {
          colGap += 1;
          if (colGap >= 2) inCluster = false;
        }
      }
      const bandHorizSpan = maxOcc >= minOcc ? maxOcc - minOcc + 1 : 0;
      if (bandHorizSpan > 44 || clusters >= 3) {
        return;
      }

      for (let x = probeLeft; x <= probeRight; x += 1) {
        if (hasInkAt(x, foundRow) && !visited[foundRow * searchW + x]) {
          traceFromSeed(x, foundRow, side, {
            atomicOnly: true,
            maxAtomicW: 36,
            maxAtomicH: 30,
            minY: wallTopY,
            maxY: wallBottomY,
          });
        }
      }
    };

    probeAtomicSide('left');
    probeAtomicSide('right');
    probeVerticalHeteroatomSide('top');
    probeVerticalHeteroatomSide('bottom');
  }

  const expandedLeft = expMinX < relL;
  const expandedRight = expMaxX > relR;
  const expandedTop = expMinY < relT;
  const expandedBottom = expMaxY > relB;
  const needsLeftBreath = expandedLeft || leftCut;
  const needsRightBreath = expandedRight || rightCut;
  const needsTopBreath = expandedTop || topCut;
  const needsBottomBreath = expandedBottom || bottomCut;

  const isColClean = (colX: number, y0: number, y1: number): boolean => {
    if (colX < 0 || colX >= searchW) return false;
    const cy0 = Math.max(0, y0);
    const cy1 = Math.min(searchH - 1, y1);
    for (let y = cy0; y <= cy1; y += 1) {
      if (inkMask[y * searchW + colX]) return false;
    }
    return true;
  };

  const isRowClean = (rowY: number, x0: number, x1: number): boolean => {
    if (rowY < wallTopY || rowY > wallBottomY) return false;
    const cx0 = Math.max(0, x0);
    const cx1 = Math.min(searchW - 1, x1);
    const off = rowY * searchW;
    for (let x = cx0; x <= cx1; x += 1) {
      if (inkMask[off + x]) return false;
    }
    return true;
  };

  // 第四步：压字/原子桥扩展边补 effectiveBreathingPx（微型结构式至少 4px 纯白留白）；干净白隙边最多安全推进 idleWhiteMarginPx（逐行零墨迹校验）
  let finalRelL = expandedLeft ? expMinX : relL;
  let finalRelR = expandedRight ? expMaxX : relR;
  let finalRelT = expandedTop ? expMinY : relT;
  let finalRelB = expandedBottom ? expMaxY : relB;

  if (needsLeftBreath) {
    for (let step = 0; step < effectiveBreathingPx; step += 1) {
      const cand = finalRelL - 1;
      if (cand < 0) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      finalRelL = cand;
    }
  } else {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelL - 1;
      const lookahead = cand - 1;
      if (cand < 0) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (lookahead >= 0 && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelL = cand;
    }
  }

  if (needsRightBreath) {
    for (let step = 0; step < effectiveBreathingPx; step += 1) {
      const cand = finalRelR + 1;
      if (cand >= searchW) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      finalRelR = cand;
    }
  } else {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelR + 1;
      const lookahead = cand + 1;
      if (cand >= searchW) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (lookahead < searchW && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelR = cand;
    }
  }

  if (needsTopBreath) {
    for (let step = 0; step < effectiveBreathingPx; step += 1) {
      const cand = finalRelT - 1;
      if (cand < wallTopY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      finalRelT = cand;
    }
  } else if (!topTrim.trimmed) {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelT - 1;
      const lookahead = cand - 1;
      if (cand < wallTopY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      if (lookahead >= 0 && !isRowClean(lookahead, finalRelL, finalRelR)) break;
      finalRelT = cand;
    }
  }

  if (needsBottomBreath) {
    for (let step = 0; step < effectiveBreathingPx; step += 1) {
      const cand = finalRelB + 1;
      if (cand > wallBottomY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      finalRelB = cand;
    }
  } else if (!bottomTrim.trimmed) {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelB + 1;
      const lookahead = cand + 1;
      if (cand > wallBottomY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      if (lookahead < searchH && !isRowClean(lookahead, finalRelL, finalRelR)) break;
      finalRelB = cand;
    }
  }

  const curLeft = searchLeft + finalRelL;
  const curTop = searchTop + finalRelT;
  const curRight = searchLeft + finalRelR + 1;
  const curBottom = searchTop + finalRelB + 1;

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
