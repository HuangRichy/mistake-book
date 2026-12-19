import type { BBox } from '../types/schema';

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InkAwareCropOptions {
  /**
   * @deprecated 已升级为「局部 ROI 先洗白 + 种子连通域图聚类（Seeded CC Grouping）」，
   * 不再对干净白隙边盲目施加固定比例外扩；保留该字段仅作调用签名兼容。
   */
  defaultPadRatio?: number;
  /** 单侧最大探测与聚类外扩上限（相对整图宽高，默认 4.0%，且不低于 36px） */
  maxExpandRatio?: number;
  /** 聚类外接框边缘额外保留的纯白留白像素（默认 5px，范围 5–6px，逐行零墨迹校验） */
  breathingPx?: number;
  /** 未发生外扩的干净白隙边最多推进的极小安全留白像素（默认 3px，逐行零墨迹校验） */
  idleWhiteMarginPx?: number;
  /** 允许扩展的边界约束矩形（例如所属题框范围；默认整图） */
  boundsRect?: PixelRect;
  /** 端侧 ONNX 版面模型提供的外部硬禁区矩形（与当前输入缓冲区同像素坐标系，严禁聚类吸收中心落入禁区的连通域） */
  exclusionBoxes?: PixelRect[];
  /** 端侧 ONNX 版面模型提供的 figure 块矩形（同像素坐标系，供宽幅路线图优先对齐） */
  onnxFigureBoxes?: PixelRect[];
  /** 所属题框宽度（同像素坐标系，用于判定宽度占题框 >= 45% 的宽幅路线图） */
  questionWidthPx?: number;
  /** 可选底部硬停 Y 坐标（同像素坐标系，例如宽幅路线图下方首行 `(1)` 小问顶缘留白） */
  bottomHardStopY?: number;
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
  /** 是否命中宽幅多行路线图保护分支 */
  isWideDiagram?: boolean;
}

/**
 * 判断单个 RGB 像素是否属于黑色/深灰印刷墨迹，严格滤除红/粉/棕红/蓝/紫等彩色手写笔迹：
 * - 亮度低于阈值（支持局部自适应阈值，默认 158）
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

function rgbToHsvSimple(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / d) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / d + 2);
    } else {
      h = 60 * ((rn - gn) / d + 4);
    }
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return [h, s, max];
}

function boxBlurGrid(
  src: Float32Array,
  gw: number,
  gh: number,
  radius: number,
): Float32Array<ArrayBuffer> {
  const tmp = new Float32Array(gw * gh);
  const dst = new Float32Array(gw * gh);

  for (let y = 0; y < gh; y += 1) {
    const row = y * gw;
    for (let x = 0; x < gw; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(gw - 1, x + radius);
      let sum = 0;
      for (let k = x0; k <= x1; k += 1) sum += src[row + k];
      tmp[row + x] = sum / (x1 - x0 + 1);
    }
  }

  for (let x = 0; x < gw; x += 1) {
    for (let y = 0; y < gh; y += 1) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(gh - 1, y + radius);
      let sum = 0;
      for (let k = y0; k <= y1; k += 1) sum += tmp[k * gw + x];
      dst[y * gw + x] = sum / (y1 - y0 + 1);
    }
  }
  return dst;
}

/**
 * 局部 ROI 背景归一化与红/蓝彩色手写剥离（Local Background Division + Color Strip）：
 * 在执行连通域标记之前，先将阴影/灰暗纸面展平至 ~255 纯白并剥离红/粉/棕红/蓝/紫彩色手写，
 * 随后以稳定的相对暗度门限提取二值墨迹掩码，确保 1–2px 发灰抗锯齿 `H` 横杠与化学斜键稳定检出。
 */
function buildWhitenedRoiInkMask(
  rgba: Uint8ClampedArray,
  bufferWidth: number,
  searchLeft: number,
  searchTop: number,
  searchW: number,
  searchH: number,
): Uint8Array {
  const total = searchW * searchH;
  const inkMask = new Uint8Array(total);
  if (total <= 0) return inkMask;

  // 1. 降采样网格估算局部纸张底色 B(x,y) 与纸底 RGB 白平衡基准
  const ds = Math.max(6, Math.min(28, Math.round(Math.min(searchW, searchH) / 6)));
  const gw = Math.max(2, Math.min(48, Math.ceil(searchW / ds)));
  const gh = Math.max(2, Math.min(48, Math.ceil(searchH / ds)));

  let bgLuma = new Float32Array(gw * gh);
  let bgR = new Float32Array(gw * gh);
  let bgG = new Float32Array(gw * gh);
  let bgB = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  const blockHalf = Math.max(ds, Math.round(ds * 1.35));

  for (let gy = 0; gy < gh; gy += 1) {
    const cy = Math.min(searchH - 1, Math.round(((gy + 0.5) / gh) * searchH));
    const y0 = Math.max(0, cy - blockHalf);
    const y1 = Math.min(searchH - 1, cy + blockHalf);

    for (let gx = 0; gx < gw; gx += 1) {
      const cx = Math.min(searchW - 1, Math.round(((gx + 0.5) / gw) * searchW));
      const x0 = Math.max(0, cx - blockHalf);
      const x1 = Math.min(searchW - 1, cx + blockHalf);

      hist.fill(0);
      let neutralCount = 0;
      const sampleStep = (x1 - x0 + 1) * (y1 - y0 + 1) > 400 ? 2 : 1;

      for (let sy = y0; sy <= y1; sy += sampleStep) {
        const imgRow = (searchTop + sy) * bufferWidth;
        for (let sx = x0; sx <= x1; sx += sampleStep) {
          const p = (imgRow + searchLeft + sx) * 4;
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
          const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
          const delta = maxC - minC;
          const sat = maxC === 0 ? 0 : delta / maxC;
          if (delta >= 36 && sat >= 0.24) continue;
          const luma = (77 * r + 150 * g + 29 * b) >> 8;
          hist[luma] += 1;
          neutralCount += 1;
        }
      }

      let p85 = 240;
      if (neutralCount >= 4) {
        const target = Math.max(1, Math.floor(neutralCount * 0.85));
        let cum = 0;
        for (let i = 0; i < 256; i += 1) {
          cum += hist[i];
          if (cum >= target) {
            p85 = i;
            break;
          }
        }
      } else {
        hist.fill(0);
        let allCnt = 0;
        for (let sy = y0; sy <= y1; sy += sampleStep) {
          const imgRow = (searchTop + sy) * bufferWidth;
          for (let sx = x0; sx <= x1; sx += sampleStep) {
            const p = (imgRow + searchLeft + sx) * 4;
            const luma = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
            hist[luma] += 1;
            allCnt += 1;
          }
        }
        const target = Math.max(1, Math.floor(allCnt * 0.85));
        let cum = 0;
        for (let i = 0; i < 256; i += 1) {
          cum += hist[i];
          if (cum >= target) {
            p85 = i;
            break;
          }
        }
      }

      const floorLuma = Math.max(40, p85 - 10);
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let sCnt = 0;
      for (let sy = y0; sy <= y1; sy += sampleStep) {
        const imgRow = (searchTop + sy) * bufferWidth;
        for (let sx = x0; sx <= x1; sx += sampleStep) {
          const p = (imgRow + searchLeft + sx) * 4;
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          const luma = (77 * r + 150 * g + 29 * b) >> 8;
          if (luma < floorLuma) continue;
          const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
          const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
          if (maxC - minC > 36) continue;
          sR += r;
          sG += g;
          sB += b;
          sCnt += 1;
        }
      }

      const gIdx = gy * gw + gx;
      bgLuma[gIdx] = Math.max(40, p85);
      if (sCnt >= 2) {
        bgR[gIdx] = Math.max(40, sR / sCnt);
        bgG[gIdx] = Math.max(40, sG / sCnt);
        bgB[gIdx] = Math.max(40, sB / sCnt);
      } else {
        bgR[gIdx] = bgLuma[gIdx];
        bgG[gIdx] = bgLuma[gIdx];
        bgB[gIdx] = bgLuma[gIdx];
      }
    }
  }

  const blurRadius = Math.max(1, Math.min(3, Math.round(Math.min(gw, gh) * 0.14)));
  for (let pass = 0; pass < 2; pass += 1) {
    bgLuma = boxBlurGrid(bgLuma, gw, gh, blurRadius);
    bgR = boxBlurGrid(bgR, gw, gh, blurRadius);
    bgG = boxBlurGrid(bgG, gw, gh, blurRadius);
    bgB = boxBlurGrid(bgB, gw, gh, blurRadius);
  }

  // 2. 双线性插值逐像素执行去彩笔 + 局部背景除法，按宽松稳定阈值提取二值黑墨掩码
  const scaleX = searchW > 1 ? (gw - 1) / (searchW - 1) : 0;
  const scaleY = searchH > 1 ? (gh - 1) / (searchH - 1) : 0;

  for (let sy = 0; sy < searchH; sy += 1) {
    const gyF = sy * scaleY;
    const gy0 = Math.floor(gyF);
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const ty = gyF - gy0;
    const itY = 1 - ty;
    const row0 = gy0 * gw;
    const row1 = gy1 * gw;

    const imgRow = (searchTop + sy) * bufferWidth;
    const maskRow = sy * searchW;

    for (let sx = 0; sx < searchW; sx += 1) {
      const gxF = sx * scaleX;
      const gx0 = Math.floor(gxF);
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const tx = gxF - gx0;
      const itX = 1 - tx;

      const w00 = itX * itY;
      const w10 = tx * itY;
      const w01 = itX * ty;
      const w11 = tx * ty;

      const i00 = row0 + gx0;
      const i10 = row0 + gx1;
      const i01 = row1 + gx0;
      const i11 = row1 + gx1;

      const localB = bgLuma[i00] * w00 + bgLuma[i10] * w10 + bgLuma[i01] * w01 + bgLuma[i11] * w11;
      const localR = bgR[i00] * w00 + bgR[i10] * w10 + bgR[i01] * w01 + bgR[i11] * w11;
      const localG = bgG[i00] * w00 + bgG[i10] * w10 + bgG[i01] * w01 + bgG[i11] * w11;
      const localBl = bgB[i00] * w00 + bgB[i10] * w10 + bgB[i01] * w01 + bgB[i11] * w11;

      const p = (imgRow + searchLeft + sx) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];

      // 彩色手写检测（结合白平衡归一化与低饱和红/棕红/蓝笔定向过滤）
      const nr = Math.min(255, (r * 245) / Math.max(40, localR));
      const ng = Math.min(255, (g * 245) / Math.max(40, localG));
      const nb = Math.min(255, (b * 245) / Math.max(40, localBl));
      const nMax = nr >= ng ? (nr >= nb ? nr : nb) : ng >= nb ? ng : nb;
      const nMin = nr <= ng ? (nr <= nb ? nr : nb) : ng <= nb ? ng : nb;
      const nDelta = nMax - nMin;
      const nSat = nMax === 0 ? 0 : nDelta / nMax;

      const rawRedExcess = r - (g >= b ? g : b);
      const normRedExcess = nr - (ng >= nb ? ng : nb);
      const normBlueExcess = nb - (nr >= ng ? nr : ng);

      if (nDelta >= 32 && nSat >= 0.22) continue;
      if ((rawRedExcess >= 15 || normRedExcess >= 15) && nSat >= 0.13) continue;
      if (normBlueExcess >= 15 && nSat >= 0.13) continue;
      if (nr - ng >= 15 && nb - ng >= 10 && nSat >= 0.13) continue;

      if (nDelta >= 18) {
        const [h, s, v] = rgbToHsvSimple(nr, ng, nb);
        const isRedOrangePink =
          ((rawRedExcess > 18 || normRedExcess > 18) &&
            (h <= 38 || h >= 318) &&
            s >= 0.14 &&
            v >= 0.16) ||
          (normRedExcess >= 28 && s >= 0.16 && v >= 0.14);
        const isBlueCyan =
          (normBlueExcess > 18 && h >= 172 && h <= 268 && s >= 0.16 && v >= 0.16) ||
          (normBlueExcess >= 28 && s >= 0.16 && v >= 0.14);
        const isMagentaPurple =
          h > 268 && h < 318 && s >= 0.18 && v >= 0.18 && nr - ng >= 18 && nb - ng >= 14;
        if (isRedOrangePink || isBlueCyan || isMagentaPurple) continue;
      }

      // 背景归一化除平：1–2px 发灰抗锯齿笔画（如 H 横杠、斜键）只要相对局部纸底暗 >= 18 且 normV <= 216 即稳定检出
      const luma = (77 * r + 150 * g + 29 * b) >> 8;
      if (localB - luma < 18) continue;
      const safeB = localB > 40 ? localB : 40;
      const normV = Math.min(255, Math.max(0, Math.round((luma / safeB) * 255)));
      if (normV <= 216) {
        inkMask[maskRow + sx] = 1;
      }
    }
  }

  return inkMask;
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
 * 一旦跨过连续 ≥ 2px 干净白行隙后遇到新的高密度水平印刷正文行（典型选项如 `A. ...` 或上方题干正文行），
 * 立即返回白隙处硬墙行号，阻断聚类或留白跨隙吞入相邻正文行；同时豁免单个窄杂原子（如 `O`/`N`/`S`）。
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
      const beforeBand = bandStart - direction;
      const safeWall =
        direction === 1
          ? Math.max(startEdgeY, Math.min(gapBoundaryY, beforeBand))
          : Math.min(startEdgeY, Math.max(gapBoundaryY, beforeBand));
      return safeWall;
    }

    consecutiveClean = 0;
    seenCleanGap = false;
    if (bandEnd === y) {
      y += direction;
    }
  }

  return limitY;
}

/**
 * 去彩笔后底部/顶部孤立选项文本行自动内裁（Inward Text-Line Trim）：
 * 针对 VLM 橙框本身已把紧邻化学结构式下方的 `A. ...` 选项正文一并框进来的情况：
 * 严格限定图高 >= 100px 且多字符整行水平跨度 > 120px 时才触发内裁，绝不误伤小结构式顶部单原子 `O`。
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

  const maxBandH = Math.min(40, Math.max(12, Math.round(initH * 0.34)));
  const maxOuterPad = Math.min(18, Math.round(initH * 0.14));

  if (edge === 'bottom') {
    let lowestInkY = relB;
    let skipped = 0;
    while (lowestInkY > relT + 10 && skipped <= maxOuterPad && countRowInk(lowestInkY) <= cleanRowMaxNoise) {
      lowestInkY -= 1;
      skipped += 1;
    }
    if (countRowInk(lowestInkY) <= cleanRowMaxNoise) {
      return { trimmed: false, nextEdgeY: relB };
    }

    let bandTop = lowestInkY;
    let y = lowestInkY;
    let consecutiveClean = 0;
    let gapBottom = -1;
    let gapTop = -1;
    const minScanY = Math.max(relT + 6, lowestInkY - maxBandH - 12);

    while (y >= minScanY) {
      const rInk = countRowInk(y);
      if (rInk <= cleanRowMaxNoise) {
        if (consecutiveClean === 0) gapBottom = y;
        consecutiveClean += 1;
        gapTop = y;
        if (consecutiveClean >= 3) {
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
      horizSpan > 120 && horizSpan >= Math.round(initW * 0.4) && clusters >= 3;
    if (!looksLikeOptionTextLine) {
      return { trimmed: false, nextEdgeY: relB };
    }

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
      if (consecutiveClean === 0) gapTop = y;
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
    horizSpan > 120 && horizSpan >= Math.round(initW * 0.4) && clusters >= 3;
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

interface ConnectedComponent {
  id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  area: number;
  isRuledLine: boolean;
  isReactionArrow: boolean;
}

/**
 * 在已洗白的局部 ROI 二值掩码上执行 8 连通域标记，记录全部有效印刷部件的外接框并过滤极小噪点与大块背景。
 */
function extractConnectedComponents(
  inkMask: Uint8Array,
  searchW: number,
  searchH: number,
): { components: ConnectedComponent[]; labelMap: Int32Array } {
  const total = searchW * searchH;
  const labelMap = new Int32Array(total);
  const queue = new Int32Array(total);
  const components: ConnectedComponent[] = [];
  const maxBgArea = Math.round(total * 0.35);

  let nextId = 1;

  for (let startIdx = 0; startIdx < total; startIdx += 1) {
    if (!inkMask[startIdx] || labelMap[startIdx] !== 0) continue;

    const compId = nextId;
    nextId += 1;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    labelMap[startIdx] = compId;

    const sx = startIdx % searchW;
    const sy = (startIdx - sx) / searchW;
    let x0 = sx;
    let x1 = sx;
    let y0 = sy;
    let y1 = sy;
    let area = 0;

    while (head < tail) {
      const idx = queue[head++];
      area += 1;
      const cx = idx % searchW;
      const cy = (idx - cx) / searchW;
      if (cx < x0) x0 = cx;
      if (cx > x1) x1 = cx;
      if (cy < y0) y0 = cy;
      if (cy > y1) y1 = cy;

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= searchH) continue;
        const nRow = ny * searchW;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= searchW) continue;
          const nIdx = nRow + nx;
          if (inkMask[nIdx] && labelMap[nIdx] === 0) {
            labelMap[nIdx] = compId;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;

    // 过滤极小噪点（area < 3）与大块阴影/页边框背景
    if (area < 3) continue;
    if (area > maxBgArea || (w >= searchW * 0.92 && h >= searchH * 0.92)) continue;

    const isRuledLine =
      h <= 6 &&
      w >= Math.max(40, Math.round(searchW * 0.72)) &&
      w / Math.max(1, h) >= 12;

    // 识别结构式外部的反应箭头 `→` / 长水平标线（细长水平杆，宽高比高、填充低或极扁）
    const isReactionArrow =
      !isRuledLine &&
      ((h <= 5 && w >= 18 && w / Math.max(1, h) >= 4.2) ||
        (h <= 11 && w >= 20 && w / Math.max(1, h) >= 2.6 && area / (w * h) <= 0.45));

    components.push({
      id: compId,
      x0,
      y0,
      x1,
      y1,
      w,
      h,
      area,
      isRuledLine,
      isReactionArrow,
    });
  }

  return { components, labelMap };
}

function estimateTypicalCharHeight(seedComps: ConnectedComponent[]): number {
  const heights: number[] = [];
  for (const c of seedComps) {
    if (c.h >= 6 && c.h <= 42) {
      heights.push(c.h);
    }
  }
  if (heights.length === 0) return 16;
  heights.sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)];
  return Math.max(10, Math.min(28, median));
}

function boxesOverlap(
  ax0: number,
  ay0: number,
  ax1: number,
  ay1: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): boolean {
  return ax0 <= bx1 && ax1 >= bx0 && ay0 <= by1 && ay1 >= by0;
}

/**
 * 纯 TypeScript 局部洗白 + 种子连通域图聚类裁剪算法（Seeded CC Grouping）：
 * 1. 先对 VLM 原始 `fig.bbox` 周围宽松局部 ROI（>= max(36px, 4% 边长)）执行局部背景归一化与红/蓝彩笔剥离，
 *    消除灰暗纸底、阴影与红笔连通桥，稳定检出 1–2px 发灰抗锯齿笔画（如被劈半的 `H` 横杠与化学斜键）；
 * 2. 在洗白 ROI 上提取 8 连通印刷部件，保留底部/顶部高跨度多字符选项行自动内裁与水平正文行墙防护；
 * 3. 以与原始 `fig.bbox` 重叠的有效连通域作为种子集合，估算字符尺标 `charH` 后执行 BFS 图聚类：
 *    - 相交即完整吸收（如被左框劈开的完整 `H`）；
 *    - 左右近距字簇聚合（跨越 `H` 断笔左竖或 `H`–`₂` 窄缝，停在左侧反应箭头 `→` 之前的宽白槽处）；
 *    - 上下杂原子短缝聚合（吸收斜键顶端/底端窄宽度杂原子 `O`/`N`/`S`，严格拒收相邻正文行）；
 * 4. 最终取联合外接框并逐行零墨迹校验补充 5–6px 纯白留白，确保 `x0 < x1 && y0 < y1` 且外缘零压字。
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
      : 0.04;
  const breathingPx =
    typeof options.breathingPx === 'number' &&
    Number.isFinite(options.breathingPx) &&
    options.breathingPx >= 0
      ? Math.round(options.breathingPx)
      : 5;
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
      if (candR > candL + 1 && candB > candT + 1 && interR > interL && interB > interT) {
        boundLeft = Math.min(normInitLeft, candL);
        boundTop = Math.min(normInitTop, candT);
        boundRight = Math.max(normInitRight, candR);
        boundBottom = Math.max(normInitBottom, candB);
      }
    }
  }

  // 宽松局部 ROI 探测窗口：至少 max(36px, 原图对应边 * 0.04)
  const effectiveRatio = Math.max(maxExpandRatio, 0.04);
  const maxExtX = Math.max(36, Math.round(srcW * effectiveRatio));
  const maxExtY = Math.max(36, Math.round(srcH * effectiveRatio));
  // 聚类边外扩留白：微型或扩展边至少保留 5–6px 纯白留白
  const clusterBreathPx = Math.max(5, Math.min(6, Math.max(breathingPx, 5)));

  const initLeft = Math.max(boundLeft, Math.min(boundRight - 1, normInitLeft));
  const initTop = Math.max(boundTop, Math.min(boundBottom - 1, normInitTop));
  const initRight = Math.max(initLeft + 1, Math.min(boundRight, normInitRight));
  const initBottom = Math.max(initTop + 1, Math.min(boundBottom, normInitBottom));

  const searchLeft = Math.max(boundLeft, initLeft - maxExtX);
  const searchTop = Math.max(boundTop, initTop - maxExtY);
  const searchRight = Math.min(boundRight, initRight + maxExtX);
  const searchBottom = Math.min(boundBottom, initBottom + maxExtY);

  const searchW = Math.max(1, searchRight - searchLeft);
  const searchH = Math.max(1, searchBottom - searchTop);

  // 步骤 1：先对局部 ROI 执行「局部背景归一化 + 红/蓝彩笔剥离」并提取稳定黑墨掩码
  const inkMask = buildWhitenedRoiInkMask(
    rgba,
    bufW,
    searchLeft,
    searchTop,
    searchW,
    searchH,
  );

  const origInitLeft = initLeft;
  const origInitTop = initTop;
  const origInitRight = initRight;
  const origInitBottom = initBottom;
  const origInitW = Math.max(1, initRight - initLeft);

  let relL = initLeft - searchLeft;
  let relT = initTop - searchTop;
  let relR = initRight - 1 - searchLeft;
  let relB = initBottom - 1 - searchTop;

  const initBoxW = initRight - initLeft;
  const initBoxH = initBottom - initTop;
  const isWideByPixels = initBoxW >= 260 && initBoxH >= 140;
  const isWideByQuestionRatio =
    typeof options.questionWidthPx === 'number' &&
    Number.isFinite(options.questionWidthPx) &&
    options.questionWidthPx > 0 &&
    initBoxW >= options.questionWidthPx * 0.45 &&
    initBoxH >= 80;
  const isWideDiagram = isWideByPixels || isWideByQuestionRatio;
  const isWideFlatInlineFormula =
    !isWideDiagram &&
    initBoxH < 180 &&
    initBoxW / Math.max(1, initBoxH) >= 2.2;

  const hardBottomRelY =
    typeof options.bottomHardStopY === 'number' && Number.isFinite(options.bottomHardStopY)
      ? Math.min(searchH - 1, Math.max(relT + 8, Math.floor(options.bottomHardStopY) - searchTop))
      : null;
  if (hardBottomRelY !== null) {
    relB = Math.min(relB, hardBottomRelY);
  }

  // 步骤 2：高跨度多字符选项行自动内裁（仅对图高 >= 100px、跨度 > 120px 的插图生效，绝不误伤小结构式顶部单原子 O）
  const bottomTrim = trimInwardIsolatedTextLine(inkMask, searchW, relL, relT, relR, relB, 'bottom');
  if (bottomTrim.trimmed) {
    relB = bottomTrim.nextEdgeY;
  }
  const topTrim = trimInwardIsolatedTextLine(inkMask, searchW, relL, relT, relR, relB, 'top');
  if (topTrim.trimmed) {
    relT = topTrim.nextEdgeY;
  }

  // 检测上下「水平正文行墙」，禁止图聚类跨干净白隙吞入相邻正文行（如青蒿琥酯下方选项 A 或环氧乙烷上方题干）
  let wallTopY = topTrim.trimmed
    ? relT
    : detectHorizontalTextLineWall(inkMask, searchW, searchH, relL - 4, relR + 4, relT, -1);
  let wallBottomY = bottomTrim.trimmed
    ? relB
    : detectHorizontalTextLineWall(inkMask, searchW, searchH, relL - 4, relR + 4, relB, 1);
  if (hardBottomRelY !== null) {
    wallBottomY = Math.min(wallBottomY, hardBottomRelY);
    relB = Math.min(relB, hardBottomRelY);
  }

  // 宽幅多行合成路线图保护分支：若存在高重合且宽度 >= 75% 的端侧 ONNX 大 figure 块，优先对齐并严守单侧 <= 10% 收缩上限与上下正文行墙
  if (isWideDiagram && Array.isArray(options.onnxFigureBoxes) && options.onnxFigureBoxes.length > 0) {
    const curW = Math.max(1, relR - relL + 1);
    const curH = Math.max(1, relB - relT + 1);
    const curArea = curW * curH;
    const maxAnchorShrink = Math.floor(origInitW * 0.1);
    let bestAligned: { x0: number; y0: number; x1: number; y1: number; score: number } | null = null;
    for (const fb of options.onnxFigureBoxes) {
      if (
        !fb ||
        !Number.isFinite(fb.x) ||
        !Number.isFinite(fb.y) ||
        !Number.isFinite(fb.width) ||
        !Number.isFinite(fb.height) ||
        fb.width <= 0 ||
        fb.height <= 0
      ) {
        continue;
      }
      const fx0 = Math.max(0, Math.floor(fb.x) - searchLeft);
      const fy0 = Math.max(wallTopY, Math.floor(fb.y) - searchTop);
      const fx1 = Math.min(searchW - 1, Math.ceil(fb.x + fb.width) - 1 - searchLeft);
      const fy1 = Math.min(wallBottomY, Math.ceil(fb.y + fb.height) - 1 - searchTop);
      if (fx1 <= fx0 || fy1 <= fy0) continue;

      const fW = fx1 - fx0 + 1;
      // 严禁局部窄 ONNX figure 框（宽度 < 75% VLM fig 宽）缩小覆盖宽幅路线图
      if (fW < curW * 0.75) continue;

      const fArea = fW * (fy1 - fy0 + 1);
      const areaRatio = fArea / curArea;
      if (areaRatio < 0.5 || areaRatio > 1.85) continue;

      const ix0 = Math.max(relL, fx0);
      const iy0 = Math.max(relT, fy0);
      const ix1 = Math.min(relR, fx1);
      const iy1 = Math.min(relB, fy1);
      if (ix1 < ix0 || iy1 < iy0) continue;
      const inter = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
      const iou = inter / Math.max(1, curArea + fArea - inter);
      const containment = inter / Math.max(1, Math.min(curArea, fArea));
      if (iou >= 0.45 || containment >= 0.72) {
        const metric = iou * 0.7 + containment * 0.3;
        if (!bestAligned || metric > bestAligned.score) {
          bestAligned = { x0: fx0, y0: fy0, x1: fx1, y1: fy1, score: metric };
        }
      }
    }

    if (bestAligned) {
      relL = Math.min(bestAligned.x0, relL + maxAnchorShrink);
      relR = Math.max(bestAligned.x1, relR - maxAnchorShrink);
      if (!topTrim.trimmed) relT = bestAligned.y0;
      if (!bottomTrim.trimmed) relB = bestAligned.y1;
      wallTopY = topTrim.trimmed
        ? relT
        : detectHorizontalTextLineWall(inkMask, searchW, searchH, relL - 4, relR + 4, relT, -1);
      wallBottomY = bottomTrim.trimmed
        ? relB
        : detectHorizontalTextLineWall(inkMask, searchW, searchH, relL - 4, relR + 4, relB, 1);
      if (hardBottomRelY !== null) {
        wallBottomY = Math.min(wallBottomY, hardBottomRelY);
        relB = Math.min(relB, hardBottomRelY);
      }
    }
  }

  // 将外部硬禁区矩形映射至局部 ROI 相对坐标系（过滤非法或与 ROI 无交集的框）
  const roiExclusions: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  if (Array.isArray(options.exclusionBoxes) && options.exclusionBoxes.length > 0) {
    for (const eb of options.exclusionBoxes) {
      if (
        !eb ||
        !Number.isFinite(eb.x) ||
        !Number.isFinite(eb.y) ||
        !Number.isFinite(eb.width) ||
        !Number.isFinite(eb.height) ||
        eb.width <= 0 ||
        eb.height <= 0
      ) {
        continue;
      }
      const ex0 = Math.max(0, Math.floor(eb.x) - searchLeft);
      const ey0 = Math.max(0, Math.floor(eb.y) - searchTop);
      const ex1 = Math.min(searchW - 1, Math.ceil(eb.x + eb.width) - 1 - searchLeft);
      const ey1 = Math.min(searchH - 1, Math.ceil(eb.y + eb.height) - 1 - searchTop);
      if (ex1 >= ex0 && ey1 >= ey0) {
        roiExclusions.push({ x0: ex0, y0: ey0, x1: ex1, y1: ey1 });
      }
    }
  }

  const isComponentCenterInExclusion = (c: ConnectedComponent): boolean => {
    if (roiExclusions.length === 0) return false;
    const cx = (c.x0 + c.x1) * 0.5;
    const cy = (c.y0 + c.y1) * 0.5;
    for (let k = 0; k < roiExclusions.length; k += 1) {
      const ex = roiExclusions[k];
      if (cx >= ex.x0 && cx <= ex.x1 && cy >= ex.y0 && cy <= ex.y1) {
        return true;
      }
    }
    return false;
  };

  // 步骤 3：在已洗白 ROI 上提取全部 8 连通印刷部件
  const { components } = extractConnectedComponents(inkMask, searchW, searchH);

  // 初始种子集合：与（内裁后）原始 fig.bbox 重叠的非横线有效连通域，且不得跨越上下正文行墙或落入外部硬禁区
  const seedIndices: number[] = [];
  const inCluster = new Uint8Array(components.length);

  for (let i = 0; i < components.length; i += 1) {
    const c = components[i];
    if (c.isRuledLine) continue;
    if (c.y1 < wallTopY || c.y0 > wallBottomY) continue;
    // 若部件主体已落入内裁切掉的选项行区域外侧，绝不作为种子
    if (topTrim.trimmed && c.y0 < relT) continue;
    if (bottomTrim.trimmed && c.y1 > relB) continue;
    // 外部硬禁区守卫：重心落入外部禁区的相邻行/邻块绝不作为种子
    if (isComponentCenterInExclusion(c)) continue;

    if (boxesOverlap(c.x0, c.y0, c.x1, c.y1, relL, relT, relR, relB)) {
      // 若部件跨过了上下正文行墙，则属于误触邻行的大连通块，不作为种子
      if (c.y0 < wallTopY || c.y1 > wallBottomY) continue;
      inCluster[i] = 1;
      seedIndices.push(i);
    }
  }

  // 步骤 4：Seeded CC Grouping —— 基于字符尺标 charH 与几何邻近的 BFS 聚类聚合
  let clX0 = relL;
  let clY0 = relT;
  let clX1 = relR;
  let clY1 = relB;
  let leftHardStopX = 0;
  let rightHardStopX = searchW - 1;

  if (seedIndices.length > 0) {
    const seedComps = seedIndices.map((idx) => components[idx]);
    const charH = estimateTypicalCharHeight(seedComps);

    // 初始化聚类联合外接框（相交即完整吸收：如被左框劈开的完整 H 直接并入）
    let unionX0 = seedComps[0].x0;
    let unionY0 = seedComps[0].y0;
    let unionX1 = seedComps[0].x1;
    let unionY1 = seedComps[0].y1;
    for (const sc of seedComps) {
      if (sc.x0 < unionX0) unionX0 = sc.x0;
      if (sc.y0 < unionY0) unionY0 = sc.y0;
      if (sc.x1 > unionX1) unionX1 = sc.x1;
      if (sc.y1 > unionY1) unionY1 = sc.y1;
    }

    // 收紧同行横向跨缝吸收阈值：近边保留 6–7px 以保护被劈半的 H 左竖与紧邻 H₂，远端收紧至 3–4px 双保险挡住左侧 `Ca(OH)₂ →` 反应条件；
    // 对宽扁型行内长分子式（w/h >= 2.2 且高 < 180px），适度放宽单跳左/右/上补全阈值以救回末端 Cl 与顶部 N
    const maxHorizGap = isWideFlatInlineFormula
      ? Math.max(12, Math.min(18, Math.round(0.68 * charH)))
      : Math.max(6, Math.min(7, Math.round(0.36 * charH)));
    const maxFarOutwardHorizGap = Math.max(3, Math.min(4, Math.round(0.22 * charH)));
    const nearEdgeBandPx = isWideFlatInlineFormula
      ? Math.max(24, Math.round(charH * 1.5))
      : Math.max(12, Math.round(charH * 1.15));
    // 上下杂原子短缝聚合阈值：吸收斜键顶端/底端窄宽度杂原子 O/N/S
    const maxVertGap = isWideFlatInlineFormula
      ? Math.max(14, Math.min(24, Math.round(1.0 * charH)))
      : Math.max(7, Math.min(13, Math.round(0.45 * charH)));
    const maxGlyphDim = Math.max(36, Math.round(charH * 2.4));
    const maxHeteroatomDim = Math.max(28, Math.round(charH * 1.9));

    // 聚类总扩边上限（防止密集版面链式蔓延）
    const limitMinX = Math.max(0, relL - maxExtX);
    const limitMaxX = Math.min(searchW - 1, relR + maxExtX);
    const limitMinY = Math.max(wallTopY, relT - maxExtY);
    const limitMaxY = Math.min(wallBottomY, relB + maxExtY);

    // 规则 2：水平反应箭头与条件簇硬停（Arrow Hard-Stop）
    const bandPadY = Math.round(charH * 0.6);
    const isOutsideReactionArrow = (c: ConnectedComponent): boolean => {
      const strictlyLeft = c.x1 < relL;
      const strictlyRight = c.x0 > relR;
      if (!strictlyLeft && !strictlyRight) return false;
      if (c.y1 < relT - bandPadY || c.y0 > relB + bandPadY) return false;
      if (c.isReactionArrow) return true;
      const aspect = c.w / Math.max(1, c.h);
      // 细长水平箭杆特征（例如 w >= 10px、w/h >= 1.8、h <= 0.75 * charH）
      if (c.w >= 10 && aspect >= 1.8 && c.h <= Math.max(8, Math.round(0.75 * charH))) {
        return true;
      }
      // 水平窄条且垂直正上方/正下方存在紧邻小字块构成「条件+箭头」组合
      if (c.w >= 10 && aspect >= 1.5 && c.h <= Math.max(12, Math.round(0.95 * charH))) {
        const maxCondVGap = Math.max(10, Math.round(charH * 0.85));
        const maxCondH = Math.round(charH * 1.4);
        for (let k = 0; k < components.length; k += 1) {
          const other = components[k];
          if (other === c || other.isRuledLine || other.h > maxCondH) continue;
          if (other.x1 < c.x0 - 4 || other.x0 > c.x1 + 4) continue;
          const vGap =
            other.y1 < c.y0 ? c.y0 - other.y1 - 1 : other.y0 > c.y1 ? other.y0 - c.y1 - 1 : -1;
          if (vGap >= 0 && vGap <= maxCondVGap) {
            return true;
          }
        }
      }
      return false;
    };

    const isBlockedArrow = new Uint8Array(components.length);
    const blockedArrows: ConnectedComponent[] = [];
    leftHardStopX = 0;
    rightHardStopX = searchW - 1;

    for (let i = 0; i < components.length; i += 1) {
      if (inCluster[i]) continue;
      const c = components[i];
      if (c.isRuledLine) continue;
      if (isOutsideReactionArrow(c)) {
        isBlockedArrow[i] = 1;
        blockedArrows.push(c);
        if (c.x1 < relL && c.x1 + 1 > leftHardStopX) {
          leftHardStopX = c.x1 + 1;
        }
        if (c.x0 > relR && c.x0 - 1 < rightHardStopX) {
          rightHardStopX = c.x0 - 1;
        }
      }
    }

    const condHaloVGap = Math.max(14, Math.round(charH * 1.4));
    const isBlockedByArrowHardStop = (c: ConnectedComponent): boolean => {
      if (leftHardStopX > 0 && c.x0 < leftHardStopX) return true;
      if (rightHardStopX < searchW - 1 && c.x1 > rightHardStopX) return true;
      if (blockedArrows.length > 0 && (c.x1 < relL || c.x0 > relR)) {
        for (let k = 0; k < blockedArrows.length; k += 1) {
          const arrow = blockedArrows[k];
          if (c.x1 < arrow.x0 - 4 || c.x0 > arrow.x1 + 4) continue;
          if (c.y1 < arrow.y0) {
            const vGap = arrow.y0 - c.y1 - 1;
            if (vGap <= condHaloVGap) return true;
          } else if (c.y0 > arrow.y1) {
            const vGap = c.y0 - arrow.y1 - 1;
            if (vGap <= condHaloVGap) return true;
          }
        }
      }
      return false;
    };

    // 规则 1：紧凑行内小图（原框高 < 140px）额外给原框左侧外扩设置硬上限；
    // 宽扁型行内长分子式允许稍宽的单跳左扩以包全 Cl 等末端取代基；
    // 宽幅多行合成路线图保护分支：严格限制左右外扩不超过 14px，防止被边缘大片黑笔草稿吸偏
    const leftExpandCap = isWideFlatInlineFormula
      ? Math.max(28, Math.round(1.9 * charH))
      : Math.max(18, Math.round(1.25 * charH));
    const effectiveLimitMinX = isWideDiagram
      ? Math.max(limitMinX, leftHardStopX, relL - 14)
      : initBoxH < 140 || isWideFlatInlineFormula
        ? Math.max(limitMinX, leftHardStopX, relL - leftExpandCap)
        : Math.max(limitMinX, leftHardStopX);
    const effectiveLimitMaxX = isWideDiagram
      ? Math.min(limitMaxX, rightHardStopX, relR + 14)
      : Math.min(limitMaxX, rightHardStopX);

    // 辅助：检测候选部件所在水平行带是否为多字符正文行（若是则拒绝垂直吸收）
    const isPartOfWideTextRow = (cand: ConnectedComponent): boolean => {
      const checkL = Math.max(0, Math.min(relL, unionX0) - 6);
      const checkR = Math.min(searchW - 1, Math.max(relR, unionX1) + 6);
      const checkW = Math.max(1, checkR - checkL + 1);
      const colOcc = new Uint8Array(checkW);
      const ry0 = Math.max(wallTopY, cand.y0);
      const ry1 = Math.min(wallBottomY, cand.y1);
      for (let ry = ry0; ry <= ry1; ry += 1) {
        const off = ry * searchW;
        for (let x = checkL; x <= checkR; x += 1) {
          if (inkMask[off + x]) colOcc[x - checkL] = 1;
        }
      }
      let minOcc = checkW;
      let maxOcc = -1;
      let clusters = 0;
      let inRun = false;
      let gap = 0;
      for (let i = 0; i < checkW; i += 1) {
        if (colOcc[i]) {
          if (i < minOcc) minOcc = i;
          if (i > maxOcc) maxOcc = i;
          if (!inRun) {
            clusters += 1;
            inRun = true;
          }
          gap = 0;
        } else if (inRun) {
          gap += 1;
          if (gap >= 2) inRun = false;
        }
      }
      const span = maxOcc >= minOcc ? maxOcc - minOcc + 1 : 0;
      return span > 44 || clusters >= 3;
    };

    const clusterEntries: Array<{
      comp: ConnectedComponent;
      hopDepth: number;
      isOutsideInitial: boolean;
    }> = seedComps.map((comp) => ({
      comp,
      hopDepth: 0,
      isOutsideInitial: false,
    }));
    let changed = true;
    let passes = 0;
    const MAX_BFS_PASSES = isWideDiagram ? 1 : 6;

    while (changed && passes < MAX_BFS_PASSES) {
      changed = false;
      passes += 1;

      for (let i = 0; i < components.length; i += 1) {
        if (inCluster[i]) continue;
        const c = components[i];
        if (c.isRuledLine || c.isReactionArrow || isBlockedArrow[i]) continue;
        // 硬禁区拦截：严禁吸收中心落入外部硬禁区的连通域
        if (isComponentCenterInExclusion(c)) continue;
        // 反应箭头及条件簇硬停边界拦截
        if (isBlockedByArrowHardStop(c)) continue;
        if (
          c.x0 < effectiveLimitMinX ||
          c.x1 > effectiveLimitMaxX ||
          c.y0 < limitMinY ||
          c.y1 > limitMaxY
        ) {
          continue;
        }
        // 已内裁方向绝不再向外重新吸收
        if (topTrim.trimmed && c.y0 < relT) continue;
        if (bottomTrim.trimmed && c.y1 > relB) continue;

        let absorb = false;
        let nextHopDepth = 1;

        // 规则 A：与原始种子（hopDepth === 0）存在直接交集 -> 完整吸收
        for (let j = 0; j < clusterEntries.length; j += 1) {
          const entry = clusterEntries[j];
          if (entry.hopDepth !== 0 && entry.isOutsideInitial) continue;
          const s = entry.comp;
          if (boxesOverlap(c.x0, c.y0, c.x1, c.y1, s.x0, s.y0, s.x1, s.y1)) {
            absorb = true;
            nextHopDepth = entry.hopDepth + 1;
            break;
          }
        }

        // 规则 B：左右近距字簇聚合（宽幅路线图保护分支跳过此规则，防止边缘黑笔草稿吸偏）
        if (!isWideDiagram && !absorb && c.w <= maxGlyphDim && c.h <= maxGlyphDim) {
          const isFarOutward =
            c.x1 < relL - nearEdgeBandPx || c.x0 > relR + nearEdgeBandPx;
          const allowedHGap = isFarOutward ? maxFarOutwardHorizGap : maxHorizGap;
          for (let j = 0; j < clusterEntries.length; j += 1) {
            const entry = clusterEntries[j];
            if (entry.hopDepth >= 2) continue;
            const s = entry.comp;
            const hGap =
              c.x1 < s.x0 ? s.x0 - c.x1 - 1 : c.x0 > s.x1 ? c.x0 - s.x1 - 1 : 0;

            if (entry.hopDepth === 0 || !entry.isOutsideInitial) {
              if (hGap > allowedHGap) continue;
              const vOverlap = Math.min(c.y1, s.y1) - Math.max(c.y0, s.y0) + 1;
              const minH = Math.min(c.h, s.h);
              const hasVerticalOverlap = vOverlap >= Math.max(2, Math.round(minH * 0.32));
              // 兼容化学下标（如 `H` 与略偏低的下标 `₂`）：允许纵向轻度错位但仍紧邻
              const isSubscriptNeighbor =
                c.h <= charH &&
                s.h <= maxGlyphDim &&
                c.y0 <= s.y1 + 2 &&
                c.y1 >= s.y0 + Math.floor(s.h * 0.25);

              if (hasVerticalOverlap || isSubscriptNeighbor) {
                absorb = true;
                nextHopDepth = entry.hopDepth + 1;
                break;
              }
            } else if (entry.hopDepth === 1 && entry.isOutsideInitial) {
              // 框外 hopDepth=1 部件严禁一般性向外蔓延；仅放行紧贴下标（如 `₂`）左/右 3px 内的大写宿主字母（如 `H`）且置为终结跳 hopDepth=2
              const isTinySubscriptSeed =
                s.h <= Math.round(charH * 0.72) && s.w <= Math.round(charH * 0.65);
              const isHostLetter =
                c.w <= Math.round(charH * 1.15) &&
                c.h <= Math.round(charH * 1.25) &&
                c.h >= Math.round(charH * 0.75) &&
                c.y1 >= s.y0 &&
                c.y0 <= s.y1;
              if (isTinySubscriptSeed && hGap <= 3 && isHostLetter) {
                absorb = true;
                nextHopDepth = 2;
                break;
              }
            }
          }
        }

        // 规则 C：上下窄宽度杂原子短缝聚合（宽幅路线图保护分支跳过此规则，严守上下正文行墙）
        if (
          !isWideDiagram &&
          !absorb &&
          c.w <= maxHeteroatomDim &&
          c.h <= maxHeteroatomDim &&
          c.x0 >= relL - 6 &&
          c.x1 <= relR + 6
        ) {
          let nearBondVertically = false;
          for (let j = 0; j < clusterEntries.length; j += 1) {
            const entry = clusterEntries[j];
            if (entry.hopDepth !== 0 || entry.isOutsideInitial) continue;
            const s = entry.comp;
            // 水平投影需落在邻近键线/骨架附近
            if (c.x1 < s.x0 - 8 || c.x0 > s.x1 + 8) continue;
            const vGap =
              c.y1 < s.y0 ? s.y0 - c.y1 - 1 : c.y0 > s.y1 ? c.y0 - s.y1 - 1 : 0;
            if (vGap <= maxVertGap) {
              nearBondVertically = true;
              break;
            }
          }
          if (nearBondVertically && !isPartOfWideTextRow(c)) {
            absorb = true;
            nextHopDepth = 1;
          }
        }

        if (absorb) {
          inCluster[i] = 1;
          const isOutsideInitial = !boxesOverlap(c.x0, c.y0, c.x1, c.y1, relL, relT, relR, relB);
          clusterEntries.push({ comp: c, hopDepth: nextHopDepth, isOutsideInitial });
          if (c.x0 < unionX0) unionX0 = c.x0;
          if (c.y0 < unionY0) unionY0 = c.y0;
          if (c.x1 > unionX1) unionX1 = c.x1;
          if (c.y1 > unionY1) unionY1 = c.y1;
          changed = true;
        }
      }
    }

    clX0 = Math.min(relL, unionX0);
    clY0 = Math.min(relT, unionY0);
    clX1 = Math.max(relR, unionX1);
    clY1 = Math.max(relB, unionY1);
  }

  // 宽幅路线图硬约束：最终聚类边界不得突破 [relL-14..relR+14] 与上下正文行墙
  if (isWideDiagram) {
    clX0 = Math.max(relL - 14, clX0);
    clX1 = Math.min(relR + 14, clX1);
    clY0 = Math.max(wallTopY, clY0);
    clY1 = Math.min(wallBottomY, clY1);
  }
  if (hardBottomRelY !== null) {
    clY1 = Math.min(clY1, hardBottomRelY);
  }

  // 原生 OCR 中文/右括号边缘硬禁区精确裁边：仅对行内紧凑小图（非宽幅路线图）生效，
  // 严禁在宽幅多行合成路线图内部按中文反应条件 token 向内裁窄。
  if (!isWideDiagram && roiExclusions.length > 0) {
    const clusterH = Math.max(1, clY1 - clY0 + 1);
    for (let k = 0; k < roiExclusions.length; k += 1) {
      const ex = roiExclusions[k];
      const vOverlap = Math.min(ex.y1, clY1) - Math.max(ex.y0, clY0) + 1;
      const exH = Math.max(1, ex.y1 - ex.y0 + 1);
      if (vOverlap < Math.min(exH, clusterH) * 0.25) continue;

      const isRightEdge = ex.x0 >= relR - initBoxW * 0.28 && ex.x1 >= relR - 2;
      const isLeftEdge = ex.x1 <= relL + initBoxW * 0.28 && ex.x0 <= relL + 2;

      if (isRightEdge && ex.x0 <= clX1 + 2 && ex.x0 - 1 > clX0 + 8) {
        clX1 = Math.min(clX1, ex.x0 - 1);
        rightHardStopX = Math.min(rightHardStopX, ex.x0 - 1);
      } else if (isLeftEdge && ex.x1 >= clX0 - 2 && ex.x1 + 1 < clX1 - 8) {
        clX0 = Math.max(clX0, ex.x1 + 1);
        leftHardStopX = Math.max(leftHardStopX, ex.x1 + 1);
      }
    }
  }

  const expandedLeft = clX0 < relL;
  const expandedRight = clX1 > relR;
  const expandedTop = clY0 < relT;
  const expandedBottom = clY1 > relB;

  // 检查原始边界是否紧贴已聚类墨迹（即便未向外越界，也需要 5–6px 纯白呼吸留白防紧贴切字）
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

  const leftTouchesInk = !isColClean(clX0, clY0, clY1);
  const rightTouchesInk = !isColClean(clX1, clY0, clY1);
  const topTouchesInk = !isRowClean(clY0, clX0, clX1);
  const bottomTouchesInk = !isRowClean(clY1, clX0, clX1);

  const needsLeftBreath = expandedLeft || leftTouchesInk;
  const needsRightBreath = expandedRight || rightTouchesInk;
  const needsTopBreath = expandedTop || topTouchesInk;
  const needsBottomBreath = expandedBottom || bottomTouchesInk;

  // 步骤 5：为扩展/贴字边补充 5–6px 纯白留白（带 1px 前瞻避免撞上外部反应箭头或邻行文字）；
  //         干净白隙边最多安全推进 idleWhiteMarginPx（逐行零墨迹校验）
  let finalRelL = clX0;
  let finalRelR = clX1;
  let finalRelT = clY0;
  let finalRelB = clY1;

  if (needsLeftBreath) {
    for (let step = 0; step < clusterBreathPx; step += 1) {
      const cand = finalRelL - 1;
      const lookahead = cand - 1;
      if (cand < leftHardStopX) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (step >= 2 && lookahead >= leftHardStopX && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelL = cand;
    }
  } else {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelL - 1;
      const lookahead = cand - 1;
      if (cand < leftHardStopX) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (lookahead >= leftHardStopX && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelL = cand;
    }
  }

  if (needsRightBreath) {
    for (let step = 0; step < clusterBreathPx; step += 1) {
      const cand = finalRelR + 1;
      const lookahead = cand + 1;
      if (cand > rightHardStopX) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (step >= 2 && lookahead <= rightHardStopX && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelR = cand;
    }
  } else {
    for (let step = 0; step < idleWhiteMarginPx; step += 1) {
      const cand = finalRelR + 1;
      const lookahead = cand + 1;
      if (cand > rightHardStopX) break;
      if (!isColClean(cand, finalRelT, finalRelB)) break;
      if (lookahead <= rightHardStopX && !isColClean(lookahead, finalRelT, finalRelB)) break;
      finalRelR = cand;
    }
  }

  if (needsTopBreath) {
    for (let step = 0; step < clusterBreathPx; step += 1) {
      const cand = finalRelT - 1;
      const lookahead = cand - 1;
      if (cand < wallTopY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      if (step >= 2 && lookahead >= wallTopY && !isRowClean(lookahead, finalRelL, finalRelR)) break;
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
    for (let step = 0; step < clusterBreathPx; step += 1) {
      const cand = finalRelB + 1;
      const lookahead = cand + 1;
      if (cand > wallBottomY) break;
      if (!isRowClean(cand, finalRelL, finalRelR)) break;
      if (step >= 2 && lookahead <= wallBottomY && !isRowClean(lookahead, finalRelL, finalRelR)) break;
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

  if (hardBottomRelY !== null) {
    finalRelB = Math.min(finalRelB, hardBottomRelY);
  }

  const curLeft = searchLeft + finalRelL;
  const curTop = searchTop + finalRelT;
  const curRight = searchLeft + finalRelR + 1;
  const curBottom = searchTop + finalRelB + 1;

  let finalLeft = Math.max(boundLeft, Math.min(boundRight - 1, curLeft));
  let finalTop = Math.max(boundTop, Math.min(boundBottom - 1, curTop));
  let finalRight = Math.max(finalLeft + 1, Math.min(boundRight, curRight));
  let finalBottom = Math.max(finalTop + 1, Math.min(boundBottom, curBottom));

  // 全局硬性防腰斩安全锁（Global Anti-Truncation Guard）：
  // 宽幅插图单侧向内收缩不得超过原 fig.bbox 宽度的 10%（除非被裁掉区域纯白无印刷墨迹）；
  // 若最终宽度仍 < 78% 原框宽，直接回退到基于原始橙框的保守白隙微调。
  if (isWideDiagram) {
    const hasPrintedInkInColSpan = (
      x0Rel: number,
      x1Rel: number,
      y0Rel: number,
      y1Rel: number,
    ): boolean => {
      const cx0 = Math.max(0, Math.min(searchW - 1, x0Rel));
      const cx1 = Math.max(0, Math.min(searchW - 1, x1Rel));
      const cy0 = Math.max(0, Math.min(searchH - 1, y0Rel));
      const cy1 = Math.max(0, Math.min(searchH - 1, y1Rel));
      if (cx1 < cx0 || cy1 < cy0) return false;
      let count = 0;
      for (let y = cy0; y <= cy1; y += 1) {
        const off = y * searchW;
        for (let x = cx0; x <= cx1; x += 1) {
          if (inkMask[off + x]) {
            count += 1;
            if (count >= 3) return true;
          }
        }
      }
      return false;
    };

    const maxSideShrink = Math.floor(origInitW * 0.1);
    const origRelT = origInitTop - searchTop;
    const origRelB = origInitBottom - 1 - searchTop;

    if (
      finalLeft - origInitLeft > maxSideShrink &&
      hasPrintedInkInColSpan(
        origInitLeft - searchLeft,
        finalLeft - 1 - searchLeft,
        origRelT,
        hardBottomRelY !== null ? Math.min(origRelB, hardBottomRelY) : origRelB,
      )
    ) {
      finalLeft = origInitLeft;
    }

    if (
      origInitRight - finalRight > maxSideShrink &&
      hasPrintedInkInColSpan(
        finalRight - searchLeft,
        origInitRight - 1 - searchLeft,
        origRelT,
        hardBottomRelY !== null ? Math.min(origRelB, hardBottomRelY) : origRelB,
      )
    ) {
      finalRight = origInitRight;
    }

    if (finalRight - finalLeft < origInitW * 0.78) {
      let safeL = origInitLeft - searchLeft;
      let safeR = origInitRight - 1 - searchLeft;
      const safeT = Math.max(wallTopY, Math.min(finalTop - searchTop, origRelT));
      const safeB =
        hardBottomRelY !== null
          ? Math.min(hardBottomRelY, origRelB)
          : Math.min(wallBottomY, origRelB);

      for (let step = 0; step < idleWhiteMarginPx; step += 1) {
        const candL = safeL - 1;
        if (candL < 0 || !isColClean(candL, safeT, safeB)) break;
        safeL = candL;
      }
      for (let step = 0; step < idleWhiteMarginPx; step += 1) {
        const candR = safeR + 1;
        if (candR >= searchW || !isColClean(candR, safeT, safeB)) break;
        safeR = candR;
      }

      finalLeft = Math.max(boundLeft, Math.min(boundRight - 1, searchLeft + safeL));
      finalRight = Math.max(finalLeft + 1, Math.min(boundRight, searchLeft + safeR + 1));
      finalTop = Math.max(boundTop, Math.min(boundBottom - 1, searchTop + safeT));
      finalBottom = Math.max(finalTop + 1, Math.min(boundBottom, searchTop + safeB + 1));
    }
  }

  if (hardBottomRelY !== null) {
    const absHardBottom = searchTop + hardBottomRelY + 1;
    finalBottom = Math.max(finalTop + 1, Math.min(finalBottom, absHardBottom));
  }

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
    isWideDiagram,
  };
}

/**
 * 裁剪洗白后残留墨迹定向抹白：
 * - 仅针对与插图主体骨架完全不连通、且重心与主体像素落入外部硬禁区（`exclusionRects`）的残留文字/公式笔画置纯白；
 * - 任何与主插图核心区（`figureCoreRect`）相连通的笔画（哪怕边角擦过禁区边缘）均 100% 保留，杜绝自我抹白。
 * 返回被抹白的像素总数。
 */
export function eraseResidualInkInExclusionBoxes(
  imageData: { width: number; height: number; data: Uint8ClampedArray },
  exclusionRects: readonly PixelRect[],
  figureCoreRect?: PixelRect,
): number {
  const { width, height, data } = imageData;
  if (
    width <= 0 ||
    height <= 0 ||
    !data ||
    data.length < width * height * 4 ||
    !exclusionRects ||
    exclusionRects.length === 0
  ) {
    return 0;
  }

  // 裁剪并规范化落入当前输出画布的禁区矩形
  const clippedEx: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const r of exclusionRects) {
    if (
      !r ||
      !Number.isFinite(r.x) ||
      !Number.isFinite(r.y) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height) ||
      r.width <= 0 ||
      r.height <= 0
    ) {
      continue;
    }
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width - 1, Math.ceil(r.x + r.width) - 1);
    const y1 = Math.min(height - 1, Math.ceil(r.y + r.height) - 1);
    if (x1 >= x0 && y1 >= y0) {
      clippedEx.push({ x0, y0, x1, y1 });
    }
  }
  if (clippedEx.length === 0) return 0;

  const isInAnyExclusion = (px: number, py: number): boolean => {
    for (let k = 0; k < clippedEx.length; k += 1) {
      const e = clippedEx[k];
      if (px >= e.x0 && px <= e.x1 && py >= e.y0 && py <= e.y1) return true;
    }
    return false;
  };

  // 构建当前裁剪图主体安全核心（默认取图中心 60% 区域或传入的原始 FIG 核心）
  const coreX0 = figureCoreRect
    ? Math.max(0, Math.floor(figureCoreRect.x + figureCoreRect.width * 0.15))
    : Math.floor(width * 0.2);
  const coreY0 = figureCoreRect
    ? Math.max(0, Math.floor(figureCoreRect.y + figureCoreRect.height * 0.15))
    : Math.floor(height * 0.2);
  const coreX1 = figureCoreRect
    ? Math.min(width - 1, Math.ceil(figureCoreRect.x + figureCoreRect.width * 0.85) - 1)
    : Math.ceil(width * 0.8) - 1;
  const coreY1 = figureCoreRect
    ? Math.min(height - 1, Math.ceil(figureCoreRect.y + figureCoreRect.height * 0.85) - 1)
    : Math.ceil(height * 0.8) - 1;

  const total = width * height;
  const darkMask = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    const luma = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
    if (luma < 225) {
      darkMask[i] = 1;
    }
  }

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const compPixels: number[] = [];
  let erasedPixels = 0;

  for (let start = 0; start < total; start += 1) {
    if (!darkMask[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    compPixels.length = 0;
    visited[start] = 1;
    queue[tail++] = start;

    let sumX = 0;
    let sumY = 0;
    let inExclusionCount = 0;
    let touchesCoreOutsideExclusion = false;

    while (head < tail) {
      const idx = queue[head++];
      compPixels.push(idx);
      const cx = idx % width;
      const cy = (idx - cx) / width;
      sumX += cx;
      sumY += cy;

      const inEx = isInAnyExclusion(cx, cy);
      if (inEx) {
        inExclusionCount += 1;
      } else if (cx >= coreX0 && cx <= coreX1 && cy >= coreY0 && cy <= coreY1) {
        touchesCoreOutsideExclusion = true;
      }

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = nRow + nx;
          if (darkMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const count = compPixels.length;
    if (count === 0) continue;
    // 只要该连通域触及主骨架核心（非禁区），绝不抹白
    if (touchesCoreOutsideExclusion) continue;

    const meanX = sumX / count;
    const meanY = sumY / count;
    const inExRatio = inExclusionCount / count;
    if (isInAnyExclusion(meanX, meanY) && inExRatio >= 0.6) {
      for (let k = 0; k < count; k += 1) {
        const p = compPixels[k] * 4;
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
        data[p + 3] = 255;
      }
      erasedPixels += count;
    }
  }

  return erasedPixels;
}

