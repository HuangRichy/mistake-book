import type { BBox } from '../types/schema';

/**
 * 整页降采样共享印刷墨迹二值掩码（长边约 1200–1400px，由单次离屏 Canvas 提取并立即释放 GPU 纹理）。
 * 同时服务于：1) 题框四边印刷墨迹吸附；2) 双页中缝自动检测。
 */
export interface PageInkMask {
  width: number;
  height: number;
  /** 1 = 深色印刷墨迹，0 = 纸面背景 / 彩色手写笔迹 / 浅色铅笔草稿 / 纸面阴影渐变 */
  ink: Uint8Array;
  /** 原始归一化图像物理尺寸（用于双页切分分辨率门槛判定） */
  sourceWidth: number;
  sourceHeight: number;
}

export interface QuestionBoxLike {
  bbox: BBox;
  figureBBoxes?: BBox[];
  isMarked?: boolean;
}

export interface InkSnapOptions {
  /** 上下边最大外扩比例（0–1000 坐标系，默认 32 即 3.2%） */
  maxExpandYNorm?: number;
  /** 左右边最大外扩比例（0–1000 坐标系，默认 25 即 2.5%） */
  maxExpandXNorm?: number;
  /** 边沿已处于空白行隙时补充的极小呼吸留白（0–1000 坐标系，默认 4 即 0.4%） */
  idleBreatheNorm?: number;
  /** 判定离开印刷笔画所需的连续干净白带像素数（默认 3px） */
  cleanGapPx?: number;
  /** 与同栏邻题中点之间保留的安全缝隙（0–1000 坐标系，默认 4 即 0.4%） */
  neighborGapNorm?: number;
}

export interface EdgeStubFilterOptions {
  /** 最左侧贴边残页最大右边界（默认 85 / 1000） */
  leftEdgeMaxX?: number;
  /** 最右侧贴边残页最小左边界（默认 915 / 1000） */
  rightEdgeMinX?: number;
  /** 残页碎框最大宽度（默认 85 / 1000） */
  maxStubWidth?: number;
  /** 残页碎框最大面积（0–1000 坐标系平方，默认 28000 即整图 2.8%） */
  maxStubArea?: number;
}

export interface XYCutSortOptions {
  /** 同一水平行并列小题的 Y 容差桶（默认 18 / 1000） */
  rowBucketToleranceY?: number;
  /** 允许的极小分栏 X 重叠容差（默认 12 / 1000） */
  columnOverlapToleranceX?: number;
}

export const QUESTION_BOX_REFINER_DEFAULTS = {
  maskMaxEdgePx: 1280,
  maxExpandYNorm: 32,
  maxExpandXNorm: 25,
  idleBreatheNorm: 4,
  cleanGapPx: 3,
  neighborGapNorm: 4,
  leftEdgeMaxX: 85,
  rightEdgeMinX: 915,
  maxStubWidth: 85,
  maxStubArea: 28_000,
  rowBucketToleranceY: 18,
  columnOverlapToleranceX: 12,
} as const;

/**
 * 严格校验并归一化 0–1000 题框坐标，保证全部有限且满足 0 <= ymin < ymax <= 1000、0 <= xmin < xmax <= 1000
 */
export function sanitizeNormalizedBBox(raw: BBox | readonly number[] | null | undefined): BBox {
  const c0 = Array.isArray(raw) && Number.isFinite(raw[0]) ? Number(raw[0]) : 0;
  const c1 = Array.isArray(raw) && Number.isFinite(raw[1]) ? Number(raw[1]) : 0;
  const c2 = Array.isArray(raw) && Number.isFinite(raw[2]) ? Number(raw[2]) : 1000;
  const c3 = Array.isArray(raw) && Number.isFinite(raw[3]) ? Number(raw[3]) : 1000;

  const y0 = Math.min(1000, Math.max(0, Math.round(c0)));
  const x0 = Math.min(1000, Math.max(0, Math.round(c1)));
  const y1 = Math.min(1000, Math.max(0, Math.round(c2)));
  const x1 = Math.min(1000, Math.max(0, Math.round(c3)));

  let ymin = Math.min(y0, y1);
  let ymax = Math.max(y0, y1);
  let xmin = Math.min(x0, x1);
  let xmax = Math.max(x0, x1);

  if (ymax <= ymin) {
    if (ymin >= 1000) {
      ymin = 999;
      ymax = 1000;
    } else {
      ymax = ymin + 1;
    }
  }
  if (xmax <= xmin) {
    if (xmin >= 1000) {
      xmin = 999;
      xmax = 1000;
    } else {
      xmax = xmin + 1;
    }
  }

  return [ymin, xmin, ymax, xmax];
}

/**
 * 基于整页 RGBA 像素缓冲区一次性构建局部自适应印刷墨迹二值掩码：
 * - 8×8 网格局部 85 分位背景亮度估计（抗书脊阴影渐变与拍摄光照不均）
 * - 低饱和度 + 通道差过滤（主动排除红/蓝/绿/紫等彩色手写笔迹）
 * - 局部对比度 + 绝对深灰阈值双门控（排除浅色铅笔草稿与纸面噪点）
 */
export function buildPagePrintedInkMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  sourceWidth = width,
  sourceHeight = height,
): PageInkMask {
  const safeW = Number.isFinite(width) && width > 0 ? Math.floor(width) : 1;
  const safeH = Number.isFinite(height) && height > 0 ? Math.floor(height) : 1;
  const safeSrcW =
    Number.isFinite(sourceWidth) && sourceWidth > 0 ? Math.floor(sourceWidth) : safeW;
  const safeSrcH =
    Number.isFinite(sourceHeight) && sourceHeight > 0 ? Math.floor(sourceHeight) : safeH;
  const ink = new Uint8Array(safeW * safeH);

  if (!rgba || rgba.length < safeW * safeH * 4) {
    return {
      width: safeW,
      height: safeH,
      ink,
      sourceWidth: safeSrcW,
      sourceHeight: safeSrcH,
    };
  }

  // 第一步：构建 8×8 网格的局部纸面背景亮度估计（85 分位无彩色亮度，抗书脊暗影渐变）
  const GRID = 8;
  const bgGrid = new Uint8Array(GRID * GRID);
  const hist = new Uint32Array(256);

  for (let gy = 0; gy < GRID; gy += 1) {
    const y0 = Math.floor((gy * safeH) / GRID);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * safeH) / GRID));
    for (let gx = 0; gx < GRID; gx += 1) {
      const x0 = Math.floor((gx * safeW) / GRID);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * safeW) / GRID));
      hist.fill(0);
      let count = 0;
      const step = (x1 - x0) * (y1 - y0) > 4096 ? 2 : 1;

      for (let y = y0; y < y1; y += step) {
        const rowOff = y * safeW;
        for (let x = x0; x < x1; x += step) {
          const p = (rowOff + x) * 4;
          const r = rgba[p];
          const g = rgba[p + 1];
          const b = rgba[p + 2];
          const luma = (77 * r + 150 * g + 29 * b) >> 8;
          hist[luma] += 1;
          count += 1;
        }
      }

      let bgLuma = 235;
      if (count > 0) {
        const target = Math.max(1, Math.floor(count * 0.85));
        let cum = 0;
        for (let l = 0; l < 256; l += 1) {
          cum += hist[l];
          if (cum >= target) {
            bgLuma = l;
            break;
          }
        }
      }
      bgGrid[gy * GRID + gx] = Math.max(96, Math.min(255, bgLuma));
    }
  }

  // 第二步：逐像素双线性插值背景亮度并判定深色无彩色印刷墨迹
  for (let y = 0; y < safeH; y += 1) {
    const fy = ((y + 0.5) * GRID) / safeH - 0.5;
    const gy0 = Math.max(0, Math.min(GRID - 1, Math.floor(fy)));
    const gy1 = Math.max(0, Math.min(GRID - 1, gy0 + 1));
    const ty = Math.max(0, Math.min(1, fy - gy0));
    const rowOff = y * safeW;

    for (let x = 0; x < safeW; x += 1) {
      const p = (rowOff + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];

      const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
      const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
      const delta = maxC - minC;
      // 主动过滤红/蓝/绿/紫等彩色手写笔迹
      if (delta >= 38) continue;
      if (maxC > 0 && delta / maxC >= 0.25) continue;

      const luma = (77 * r + 150 * g + 29 * b) >> 8;
      // 过滤浅色铅笔草稿与亮灰背景
      if (luma >= 176) continue;

      const fx = ((x + 0.5) * GRID) / safeW - 0.5;
      const gx0 = Math.max(0, Math.min(GRID - 1, Math.floor(fx)));
      const gx1 = Math.max(0, Math.min(GRID - 1, gx0 + 1));
      const tx = Math.max(0, Math.min(1, fx - gx0));

      const b00 = bgGrid[gy0 * GRID + gx0];
      const b10 = bgGrid[gy0 * GRID + gx1];
      const b01 = bgGrid[gy1 * GRID + gx0];
      const b11 = bgGrid[gy1 * GRID + gx1];
      const topBg = b00 + (b10 - b00) * tx;
      const botBg = b01 + (b11 - b01) * tx;
      const localBg = topBg + (botBg - topBg) * ty;

      // 相对局部纸面背景至少暗 22%（最低 30 级），避免书脊阴影平滑过渡被误判为墨迹
      const contrastDrop = Math.max(30, localBg * 0.22);
      if (luma <= localBg - contrastDrop) {
        ink[rowOff + x] = 1;
      }
    }
  }

  return {
    width: safeW,
    height: safeH,
    ink,
    sourceWidth: safeSrcW,
    sourceHeight: safeSrcH,
  };
}

/**
 * 过滤紧贴画面最左/最右极窄边缘的邻页残缺题条：
 * - 仅过滤同时满足「极贴边缘 + 极窄宽度 + 极小面积 + 未被手写标记」的残页碎框；
 * - 正常宽度的单栏贴边完整题目（或全页仅 1 道题时）绝不误删。
 */
export function filterEdgeStubQuestions<T extends { bbox: BBox; isMarked?: boolean }>(
  items: T[],
  options: EdgeStubFilterOptions = {},
): T[] {
  if (items.length <= 1) return items;

  const leftEdgeMaxX = options.leftEdgeMaxX ?? QUESTION_BOX_REFINER_DEFAULTS.leftEdgeMaxX;
  const rightEdgeMinX = options.rightEdgeMinX ?? QUESTION_BOX_REFINER_DEFAULTS.rightEdgeMinX;
  const maxStubWidth = options.maxStubWidth ?? QUESTION_BOX_REFINER_DEFAULTS.maxStubWidth;
  const maxStubArea = options.maxStubArea ?? QUESTION_BOX_REFINER_DEFAULTS.maxStubArea;

  const kept = items.filter((item) => {
    if (item.isMarked) return true;
    const [ymin, xmin, ymax, xmax] = sanitizeNormalizedBBox(item.bbox);
    const width = xmax - xmin;
    const height = ymax - ymin;
    const area = width * height;

    const isExtremeLeftStub = xmax <= leftEdgeMaxX && width <= maxStubWidth && area <= maxStubArea;
    const isExtremeRightStub =
      xmin >= rightEdgeMinX && width <= maxStubWidth && area <= maxStubArea;

    return !(isExtremeLeftStub || isExtremeRightStub);
  });

  // 安全兜底：若极端情况下全部被过滤，保留原集合防止空白画布
  return kept.length > 0 ? kept : items;
}

interface RowInkStats {
  count: number;
  maxRun: number;
  span: number;
}

function measureHorizontalLineInk(
  mask: PageInkMask,
  y: number,
  xStart: number,
  xEnd: number,
): RowInkStats {
  if (y < 0 || y >= mask.height) {
    return { count: 0, maxRun: 0, span: 1 };
  }
  const lx = Math.max(0, Math.min(mask.width - 1, xStart));
  const rx = Math.max(lx, Math.min(mask.width - 1, xEnd));
  const span = Math.max(1, rx - lx + 1);
  const rowOff = y * mask.width;

  let count = 0;
  let run = 0;
  let maxRun = 0;
  for (let x = lx; x <= rx; x += 1) {
    if (mask.ink[rowOff + x]) {
      count += 1;
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  return { count, maxRun, span };
}

function measureVerticalLineInk(
  mask: PageInkMask,
  x: number,
  yStart: number,
  yEnd: number,
): RowInkStats {
  if (x < 0 || x >= mask.width) {
    return { count: 0, maxRun: 0, span: 1 };
  }
  const ty = Math.max(0, Math.min(mask.height - 1, yStart));
  const by = Math.max(ty, Math.min(mask.height - 1, yEnd));
  const span = Math.max(1, by - ty + 1);

  let count = 0;
  let run = 0;
  let maxRun = 0;
  for (let y = ty; y <= by; y += 1) {
    if (mask.ink[y * mask.width + x]) {
      count += 1;
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  return { count, maxRun, span };
}

/**
 * 检测某条水平边沿（上边或下边）是否压在印刷文字笔画上，并在安全护栏内向外微扩至连续白带
 */
function snapHorizontalEdge(
  mask: PageInkMask,
  edgeY: number,
  xStart: number,
  xEnd: number,
  direction: -1 | 1,
  maxStepPx: number,
  idleBreathePx: number,
  cleanGapPx: number,
): number {
  const span = Math.max(1, xEnd - xStart + 1);
  // 边缘略内缩 2px 避免邻边垂直分隔线干扰
  const innerX0 = span > 8 ? xStart + 2 : xStart;
  const innerX1 = span > 8 ? xEnd - 2 : xEnd;
  const innerSpan = Math.max(1, innerX1 - innerX0 + 1);

  // 检查跨过边界的 3px 窄带（边界内 1px、边界本身、边界外 1px）
  const sIn = measureHorizontalLineInk(mask, edgeY - direction, innerX0, innerX1);
  const sOn = measureHorizontalLineInk(mask, edgeY, innerX0, innerX1);
  const sOut = measureHorizontalLineInk(mask, edgeY + direction, innerX0, innerX1);

  // 抑制长横线/横线纸分割线/黑边框阴影（单行连续印刷像素覆盖率 >= 72% 且长于 30px）
  const isLongHorizontalRule = (st: RowInkStats) =>
    (st.maxRun >= Math.max(30, innerSpan * 0.65) || st.count >= Math.max(36, innerSpan * 0.72));

  if (isLongHorizontalRule(sOn) || isLongHorizontalRule(sOut)) {
    return edgeY;
  }

  // 判定压字条件：边界线上或其紧邻外侧 1px 存在有效印刷墨迹（>= 2px 或连续 2px 笔画），且边界线内侧也有墨迹连接或外侧紧贴笔画
  const cleanNoiseThreshold = Math.max(1, Math.floor(innerSpan * 0.004));
  const edgeCut =
    (sOn.count > cleanNoiseThreshold && (sOn.maxRun >= 2 || sOut.count > cleanNoiseThreshold || sIn.count > cleanNoiseThreshold)) ||
    (sOut.count > cleanNoiseThreshold && sIn.count > cleanNoiseThreshold);

  if (!edgeCut) {
    // 边沿本身已落在空白行隙中：仅补充极小呼吸留白（不越过 maxStepPx，且确认不撞入邻行墨迹）
    const breathe = Math.min(idleBreathePx, maxStepPx);
    if (breathe <= 0) return edgeY;
    for (let step = 1; step <= breathe; step += 1) {
      const probeY = edgeY + direction * step;
      if (probeY < 0 || probeY >= mask.height) break;
      const st = measureHorizontalLineInk(mask, probeY, innerX0, innerX1);
      if (st.count > cleanNoiseThreshold) {
        return edgeY + direction * (step - 1);
      }
    }
    return Math.max(0, Math.min(mask.height - 1, edgeY + direction * breathe));
  }

  if (maxStepPx <= 0) {
    return edgeY;
  }

  // 压字状态：沿 direction 小步进向外追踪，直到遇到连续 cleanGapPx 行干净白带或触及安全上限
  let consecutiveClean = 0;
  let lastInkStep = 0;
  let heavyContinuousRows = 0;

  for (let step = 1; step <= maxStepPx; step += 1) {
    const probeY = edgeY + direction * step;
    if (probeY < 0 || probeY >= mask.height) {
      break;
    }
    const st = measureHorizontalLineInk(mask, probeY, innerX0, innerX1);

    // 遇到页面外黑边阴影或贯穿长横线，立即停止并保持原边界，避免把边框/长横线吸进题框
    if (isLongHorizontalRule(st)) {
      return edgeY;
    }

    // 大块手写/深色草稿块护栏：若连续 10 行以上墨迹密度持续超过 45% 宽，放弃异常扩边
    if (st.count >= Math.max(24, innerSpan * 0.45)) {
      heavyContinuousRows += 1;
      if (heavyContinuousRows >= 10) {
        return edgeY;
      }
    } else {
      heavyContinuousRows = 0;
    }

    if (st.count <= cleanNoiseThreshold) {
      consecutiveClean += 1;
      if (consecutiveClean >= cleanGapPx) {
        // 找到清晰白带：在最后一根印刷笔画外留 2px 舒适呼吸距
        const targetStep = Math.min(maxStepPx, lastInkStep + Math.min(2, cleanGapPx));
        return Math.max(0, Math.min(mask.height - 1, edgeY + direction * targetStep));
      }
    } else {
      consecutiveClean = 0;
      lastInkStep = step;
    }
  }

  // 到达最大步进上限仍未出现干净白带：
  // 若边缘外侧全是密集大块手写/阴影（末尾行密度仍 > 20% 宽），保守不扩；否则保留有限安全微扩包住截断行
  const endStats = measureHorizontalLineInk(
    mask,
    Math.max(0, Math.min(mask.height - 1, edgeY + direction * maxStepPx)),
    innerX0,
    innerX1,
  );
  if (endStats.count >= Math.max(20, innerSpan * 0.22)) {
    return edgeY;
  }

  const finalStep = lastInkStep > 0 ? Math.min(maxStepPx, lastInkStep + 1) : 0;
  return Math.max(0, Math.min(mask.height - 1, edgeY + direction * finalStep));
}

/**
 * 检测某条垂直边沿（左边或右边）是否压在印刷文字笔画（如左侧题号 `例 2` 或右侧分式末尾）上，并在安全护栏内向外微扩
 */
function snapVerticalEdge(
  mask: PageInkMask,
  edgeX: number,
  yStart: number,
  yEnd: number,
  direction: -1 | 1,
  maxStepPx: number,
  idleBreathePx: number,
  cleanGapPx: number,
): number {
  const span = Math.max(1, yEnd - yStart + 1);
  const innerY0 = span > 8 ? yStart + 2 : yStart;
  const innerY1 = span > 8 ? yEnd - 2 : yEnd;
  const innerSpan = Math.max(1, innerY1 - innerY0 + 1);

  const sIn = measureVerticalLineInk(mask, edgeX - direction, innerY0, innerY1);
  const sOn = measureVerticalLineInk(mask, edgeX, innerY0, innerY1);
  const sOut = measureVerticalLineInk(mask, edgeX + direction, innerY0, innerY1);

  // 抑制竖直装订线/分栏线/页面暗边框（单列连续墨迹覆盖 >= 55% 高度）
  const isLongVerticalRule = (st: RowInkStats) =>
    (st.maxRun >= Math.max(28, innerSpan * 0.50) || st.count >= Math.max(32, innerSpan * 0.55));

  if (isLongVerticalRule(sOn) || isLongVerticalRule(sOut)) {
    return edgeX;
  }

  const cleanNoiseThreshold = Math.max(1, Math.floor(innerSpan * 0.005));
  const edgeCut =
    (sOn.count > cleanNoiseThreshold && (sOn.maxRun >= 2 || sOut.count > cleanNoiseThreshold || sIn.count > cleanNoiseThreshold)) ||
    (sOut.count > cleanNoiseThreshold && sIn.count > cleanNoiseThreshold);

  if (!edgeCut) {
    const breathe = Math.min(idleBreathePx, maxStepPx);
    if (breathe <= 0) return edgeX;
    for (let step = 1; step <= breathe; step += 1) {
      const probeX = edgeX + direction * step;
      if (probeX < 0 || probeX >= mask.width) break;
      const st = measureVerticalLineInk(mask, probeX, innerY0, innerY1);
      if (st.count > cleanNoiseThreshold) {
        return edgeX + direction * (step - 1);
      }
    }
    return Math.max(0, Math.min(mask.width - 1, edgeX + direction * breathe));
  }

  if (maxStepPx <= 0) {
    return edgeX;
  }

  let consecutiveClean = 0;
  let lastInkStep = 0;
  let heavyContinuousCols = 0;

  for (let step = 1; step <= maxStepPx; step += 1) {
    const probeX = edgeX + direction * step;
    if (probeX < 0 || probeX >= mask.width) {
      break;
    }
    const st = measureVerticalLineInk(mask, probeX, innerY0, innerY1);

    if (isLongVerticalRule(st)) {
      return edgeX;
    }

    if (st.count >= Math.max(24, innerSpan * 0.45)) {
      heavyContinuousCols += 1;
      if (heavyContinuousCols >= 10) {
        return edgeX;
      }
    } else {
      heavyContinuousCols = 0;
    }

    if (st.count <= cleanNoiseThreshold) {
      consecutiveClean += 1;
      if (consecutiveClean >= cleanGapPx) {
        const targetStep = Math.min(maxStepPx, lastInkStep + Math.min(2, cleanGapPx));
        return Math.max(0, Math.min(mask.width - 1, edgeX + direction * targetStep));
      }
    } else {
      consecutiveClean = 0;
      lastInkStep = step;
    }
  }

  const endStats = measureVerticalLineInk(
    mask,
    Math.max(0, Math.min(mask.width - 1, edgeX + direction * maxStepPx)),
    innerY0,
    innerY1,
  );
  if (endStats.count >= Math.max(20, innerSpan * 0.25)) {
    return edgeX;
  }

  const finalStep = lastInkStep > 0 ? Math.min(maxStepPx, lastInkStep + 1) : 0;
  return Math.max(0, Math.min(mask.width - 1, edgeX + direction * finalStep));
}

/**
 * Web 端无原生 OCR 兜底：探测题框首行左侧极窄空白缝（1..maxGapPx）外的孤立细窄印刷数字（如 `10.`/`11.` 丢失的十位 `1`），
 * 严格限定单簇细窄宽度（<= 14px）、非竖直分隔长线且再往左具备干净白带，绝不跨双栏侵入邻题。
 */
function rescueTopLeftDanglingDigit(
  mask: PageInkMask,
  px0: number,
  py0: number,
  py1: number,
  hardLeftPx: number,
): number {
  const safeHardLeft = Math.max(0, hardLeftPx);
  if (px0 <= safeHardLeft + 2) return px0;

  const bandTop = Math.max(0, py0);
  const bandBot = Math.min(
    mask.height - 1,
    py0 + Math.min(42, Math.max(18, Math.round((py1 - py0) * 0.28))),
  );
  const bandH = bandBot - bandTop + 1;
  if (bandH < 8) return px0;

  const maxGapPx = Math.max(7, Math.round(mask.width * 0.009));
  const maxGlyphW = Math.max(10, Math.min(16, Math.round(mask.width * 0.014)));
  const minCleanLeftPx = 4;

  const countCol = (x: number): number => {
    if (x < 0 || x >= mask.width) return 0;
    let cnt = 0;
    for (let y = bandTop; y <= bandBot; y += 1) {
      if (mask.ink[y * mask.width + x]) cnt += 1;
    }
    return cnt;
  };

  // 从 px0 向左跳过窄字缝找到第一个有墨迹的列
  let x = px0 - 1;
  let gap = 0;
  while (x >= safeHardLeft && countCol(x) === 0) {
    gap += 1;
    if (gap > maxGapPx) return px0;
    x -= 1;
  }
  if (x < safeHardLeft || gap < 1 || countCol(x) === 0) return px0;

  const glyphRight = x;
  let glyphLeft = x;
  let maxColInk = 0;
  while (x >= safeHardLeft && countCol(x) > 0) {
    const c = countCol(x);
    if (c > maxColInk) maxColInk = c;
    glyphLeft = x;
    x -= 1;
    if (glyphRight - glyphLeft + 1 > maxGlyphW) {
      return px0;
    }
  }

  const glyphW = glyphRight - glyphLeft + 1;
  if (glyphW < 1 || glyphW > maxGlyphW || maxColInk < 6) return px0;
  // 排除竖直装订线/分栏线（几乎贯穿整个探测高度）
  if (maxColInk >= Math.max(24, Math.round(bandH * 0.88))) {
    // 检查整列高度是否远超单行字高
    const fullCol = measureVerticalLineInk(
      mask,
      glyphLeft,
      Math.max(0, bandTop - 12),
      Math.min(mask.height - 1, bandBot + 12),
    );
    if (fullCol.maxRun >= Math.round(bandH * 0.95)) return px0;
  }

  // 验证该孤立字左侧至少有 minCleanLeftPx 干净白带（或触达页边）
  let cleanLeft = 0;
  for (let cx = glyphLeft - 1; cx >= 0 && cleanLeft < minCleanLeftPx; cx -= 1) {
    if (countCol(cx) > 0) return px0;
    cleanLeft += 1;
  }

  return Math.max(safeHardLeft, glyphLeft - 2);
}

/**
 * 题框印刷墨迹吸附（Ink-Aware Question BBox Snap）：
 * 1. 基于整页共享印刷墨迹掩码，检测每个题框四边是否压字并小步进向外吸附至干净白带；
 * 2. 同栏/同行相邻题框中点互斥护栏，杜绝把邻题题号吸进来；
 * 3. 抑制长横线/大块手写草稿/页面黑边阴影导致的异常扩张；
 * 4. 校验内部 figureBBoxes 仍安全处于题框（及 1.8% 安全外扩）内且保持绝对归一化坐标一致。
 */
export function snapQuestionBBoxesToInk<T extends QuestionBoxLike>(
  items: T[],
  mask: PageInkMask | null | undefined,
  options: InkSnapOptions = {},
): T[] {
  if (items.length === 0) return items;

  const normalizedBoxes = items.map((item) => sanitizeNormalizedBBox(item.bbox));
  if (!mask || mask.width < 16 || mask.height < 16 || mask.ink.length < mask.width * mask.height) {
    return items.map((item, idx) => ({
      ...item,
      bbox: normalizedBoxes[idx],
      ...(item.figureBBoxes
        ? { figureBBoxes: item.figureBBoxes.map((fb) => sanitizeNormalizedBBox(fb)) }
        : {}),
    }));
  }

  const maxExpandYNorm = options.maxExpandYNorm ?? QUESTION_BOX_REFINER_DEFAULTS.maxExpandYNorm;
  const maxExpandXNorm = options.maxExpandXNorm ?? QUESTION_BOX_REFINER_DEFAULTS.maxExpandXNorm;
  const idleBreatheNorm = options.idleBreatheNorm ?? QUESTION_BOX_REFINER_DEFAULTS.idleBreatheNorm;
  const cleanGapPx = options.cleanGapPx ?? QUESTION_BOX_REFINER_DEFAULTS.cleanGapPx;
  const neighborGapNorm = options.neighborGapNorm ?? QUESTION_BOX_REFINER_DEFAULTS.neighborGapNorm;

  const idleBreatheYPx = Math.max(1, Math.round((idleBreatheNorm / 1000) * mask.height));
  const idleBreatheXPx = Math.max(1, Math.round((idleBreatheNorm / 1000) * mask.width));

  return items.map((item, idx) => {
    const [ymin, xmin, ymax, xmax] = normalizedBoxes[idx];

    // 计算邻题互斥硬边界（同栏上下题 / 同行左右题的中点退让 neighborGapNorm）
    let hardTopNorm = Math.max(0, ymin - maxExpandYNorm);
    let hardBottomNorm = Math.min(1000, ymax + maxExpandYNorm);
    let hardLeftNorm = Math.max(0, xmin - maxExpandXNorm);
    let hardRightNorm = Math.min(1000, xmax + maxExpandXNorm);

    const wA = Math.max(1, xmax - xmin);
    const hA = Math.max(1, ymax - ymin);

    for (let j = 0; j < normalizedBoxes.length; j += 1) {
      if (j === idx) continue;
      const [oy0, ox0, oy1, ox1] = normalizedBoxes[j];
      const wB = Math.max(1, ox1 - ox0);
      const hB = Math.max(1, oy1 - oy0);

      const hOverlap = Math.max(0, Math.min(xmax, ox1) - Math.max(xmin, ox0));
      const hOverlapRatio = hOverlap / Math.min(wA, wB);
      if (hOverlapRatio >= 0.25) {
        if (oy1 <= ymin + 10) {
          const midY = Math.floor((oy1 + ymin) / 2);
          const safeTop = Math.min(ymin, midY + neighborGapNorm);
          if (safeTop > hardTopNorm) hardTopNorm = safeTop;
        } else if (oy0 >= ymax - 10) {
          const midY = Math.ceil((ymax + oy0) / 2);
          const safeBot = Math.max(ymax, midY - neighborGapNorm);
          if (safeBot < hardBottomNorm) hardBottomNorm = safeBot;
        }
      }

      const vOverlap = Math.max(0, Math.min(ymax, oy1) - Math.max(ymin, oy0));
      const vOverlapRatio = vOverlap / Math.min(hA, hB);
      if (vOverlapRatio >= 0.25) {
        if (ox1 <= xmin + 10) {
          const midX = Math.floor((ox1 + xmin) / 2);
          const safeLeft = Math.min(xmin, midX + neighborGapNorm);
          if (safeLeft > hardLeftNorm) hardLeftNorm = safeLeft;
        } else if (ox0 >= xmax - 10) {
          const midX = Math.ceil((xmax + ox0) / 2);
          const safeRight = Math.max(xmax, midX - neighborGapNorm);
          if (safeRight < hardRightNorm) hardRightNorm = safeRight;
        }
      }
    }

    const px0 = Math.max(0, Math.min(mask.width - 1, Math.round((xmin / 1000) * (mask.width - 1))));
    const py0 = Math.max(0, Math.min(mask.height - 1, Math.round((ymin / 1000) * (mask.height - 1))));
    const px1 = Math.max(px0, Math.min(mask.width - 1, Math.round((xmax / 1000) * (mask.width - 1))));
    const py1 = Math.max(py0, Math.min(mask.height - 1, Math.round((ymax / 1000) * (mask.height - 1))));

    const maxTopPx = Math.max(0, py0 - Math.round((hardTopNorm / 1000) * (mask.height - 1)));
    const maxBotPx = Math.max(0, Math.round((hardBottomNorm / 1000) * (mask.height - 1)) - py1);
    const maxLeftPx = Math.max(0, px0 - Math.round((hardLeftNorm / 1000) * (mask.width - 1)));
    const maxRightPx = Math.max(0, Math.round((hardRightNorm / 1000) * (mask.width - 1)) - px1);

    const nextPy0 = snapHorizontalEdge(mask, py0, px0, px1, -1, maxTopPx, idleBreatheYPx, cleanGapPx);
    const nextPy1 = snapHorizontalEdge(mask, py1, px0, px1, 1, maxBotPx, idleBreatheYPx, cleanGapPx);
    let nextPx0 = snapVerticalEdge(mask, px0, nextPy0, nextPy1, -1, maxLeftPx, idleBreatheXPx, cleanGapPx);
    const nextPx1 = snapVerticalEdge(mask, px1, nextPy0, nextPy1, 1, maxRightPx, idleBreatheXPx, cleanGapPx);

    // Web 端兜底：若左边未大幅扩展，跨 1 个窄字缝救回悬挂十位数字 `1`（如 10/11/12/13）
    if (px0 - nextPx0 <= Math.max(3, idleBreatheXPx)) {
      const hardLeftPx = Math.max(0, Math.round((hardLeftNorm / 1000) * (mask.width - 1)));
      const rescuedPx0 = rescueTopLeftDanglingDigit(mask, nextPx0, nextPy0, nextPy1, hardLeftPx);
      if (rescuedPx0 < nextPx0) {
        nextPx0 = rescuedPx0;
      }
    }

    let nextYmin = Math.max(hardTopNorm, Math.min(ymin, Math.round((nextPy0 / (mask.height - 1)) * 1000)));
    let nextYmax = Math.min(hardBottomNorm, Math.max(ymax, Math.round((nextPy1 / (mask.height - 1)) * 1000)));
    let nextXmin = Math.max(hardLeftNorm, Math.min(xmin, Math.round((nextPx0 / (mask.width - 1)) * 1000)));
    let nextXmax = Math.min(hardRightNorm, Math.max(xmax, Math.round((nextPx1 / (mask.width - 1)) * 1000)));

    // 子插图边界安全校验：确保原题内有效插图依然落在题框（及 1.8% 安全外扩）内
    const safeFigures = item.figureBBoxes?.map((fb) => sanitizeNormalizedBBox(fb));
    if (safeFigures && safeFigures.length > 0) {
      const figPadX = 18;
      const figPadY = 14;
      for (const fb of safeFigures) {
        const overlapsQuestion =
          Math.min(fb[3], xmax + figPadX) > Math.max(fb[1], xmin - figPadX) &&
          Math.min(fb[2], ymax + figPadY) > Math.max(fb[0], ymin - figPadY);
        if (overlapsQuestion) {
          if (fb[0] < nextYmin - figPadY) nextYmin = Math.max(hardTopNorm, fb[0]);
          if (fb[1] < nextXmin - figPadX) nextXmin = Math.max(hardLeftNorm, fb[1]);
          if (fb[2] > nextYmax + figPadY) nextYmax = Math.min(hardBottomNorm, fb[2]);
          if (fb[3] > nextXmax + figPadX) nextXmax = Math.min(hardRightNorm, fb[3]);
        }
      }
    }

    const refinedBBox = sanitizeNormalizedBBox([nextYmin, nextXmin, nextYmax, nextXmax]);
    return {
      ...item,
      bbox: refinedBBox,
      ...(safeFigures ? { figureBBoxes: safeFigures } : {}),
    };
  });
}

interface IndexedBox<T> {
  item: T;
  bbox: BBox;
  origIdx: number;
}

function compareReadingFallback<T>(a: IndexedBox<T>, b: IndexedBox<T>): number {
  const dy = a.bbox[0] - b.bbox[0];
  if (dy !== 0) return dy;
  const dx = a.bbox[1] - b.bbox[1];
  if (dx !== 0) return dx;
  const dy2 = a.bbox[2] - b.bbox[2];
  if (dy2 !== 0) return dy2;
  const dx2 = a.bbox[3] - b.bbox[3];
  if (dx2 !== 0) return dx2;
  return a.origIdx - b.origIdx;
}

/**
 * 尝试沿 X 轴寻找明显的垂直分栏谷值（左右两侧区间无重叠或极小重叠，且各自非空）
 */
function trySplitColumnsX<T>(
  nodes: IndexedBox<T>[],
  overlapTolX: number,
): IndexedBox<T>[][] | null {
  if (nodes.length < 2) return null;
  const byX = [...nodes].sort((a, b) => {
    const dx = a.bbox[1] - b.bbox[1];
    if (dx !== 0) return dx;
    return compareReadingFallback(a, b);
  });

  // 按 X 区间投影切分所有垂直互不重叠（或重叠 <= overlapTolX）的列簇
  const groups: IndexedBox<T>[][] = [];
  let currentGroup: IndexedBox<T>[] = [byX[0]];
  let currentMaxX = byX[0].bbox[3];
  let currentMinX = byX[0].bbox[1];

  for (let i = 1; i < byX.length; i += 1) {
    const node = byX[i];
    const overlap = currentMaxX - node.bbox[1];
    const currentWidth = Math.max(1, currentMaxX - currentMinX);
    const nodeWidth = Math.max(1, node.bbox[3] - node.bbox[1]);
    const minW = Math.min(currentWidth, nodeWidth);
    const isCleanColumnGap = overlap <= 0 || (overlap <= overlapTolX && overlap / minW < 0.12);

    if (isCleanColumnGap) {
      groups.push(currentGroup);
      currentGroup = [node];
      currentMinX = node.bbox[1];
      currentMaxX = node.bbox[3];
    } else {
      currentGroup.push(node);
      if (node.bbox[3] > currentMaxX) currentMaxX = node.bbox[3];
    }
  }
  groups.push(currentGroup);

  return groups.length > 1 ? groups : null;
}

/**
 * 尝试沿 Y 轴寻找水平分带谷值（用于分离横跨全宽的通栏标题/阅读题与其上下方的双栏区域）
 */
function trySplitBandsY<T>(nodes: IndexedBox<T>[]): IndexedBox<T>[][] | null {
  if (nodes.length < 2) return null;
  const byY = [...nodes].sort((a, b) => {
    const dy = a.bbox[0] - b.bbox[0];
    if (dy !== 0) return dy;
    return compareReadingFallback(a, b);
  });

  const bands: IndexedBox<T>[][] = [];
  let currentBand: IndexedBox<T>[] = [byY[0]];
  let currentMaxY = byY[0].bbox[2];
  let currentMinY = byY[0].bbox[0];

  for (let i = 1; i < byY.length; i += 1) {
    const node = byY[i];
    const overlap = currentMaxY - node.bbox[0];
    const curH = Math.max(1, currentMaxY - currentMinY);
    const nodeH = Math.max(1, node.bbox[2] - node.bbox[0]);
    const minH = Math.min(curH, nodeH);
    const isCleanRowGap = overlap <= 0 || (overlap <= 10 && overlap / minH < 0.12);

    if (isCleanRowGap) {
      bands.push(currentBand);
      currentBand = [node];
      currentMinY = node.bbox[0];
      currentMaxY = node.bbox[2];
    } else {
      currentBand.push(node);
      if (node.bbox[2] > currentMaxY) currentMaxY = node.bbox[2];
    }
  }
  bands.push(currentBand);

  return bands.length > 1 ? bands : null;
}

/**
 * 单栏/不可再切分块内的确定性行桶排序：按 ymin 升序分桶（容差 18/1000），同桶内按 xmin 从左到右稳定排序
 */
function sortRowBucketed<T>(nodes: IndexedBox<T>[], rowTolY: number): IndexedBox<T>[] {
  if (nodes.length <= 1) return nodes;
  const sortedByY = [...nodes].sort(compareReadingFallback);
  const buckets: IndexedBox<T>[][] = [];

  for (const node of sortedByY) {
    const lastBucket = buckets[buckets.length - 1];
    if (!lastBucket) {
      buckets.push([node]);
      continue;
    }
    const anchor = lastBucket[0];
    const dy = Math.abs(node.bbox[0] - anchor.bbox[0]);
    // 必须处于同一水平容差带且存在一定纵向重叠（防止把上下紧挨的小题误并同行）
    const vOverlap = Math.max(0, Math.min(anchor.bbox[2], node.bbox[2]) - Math.max(anchor.bbox[0], node.bbox[0]));
    if (dy <= rowTolY && vOverlap > 0) {
      lastBucket.push(node);
    } else {
      buckets.push([node]);
    }
  }

  const out: IndexedBox<T>[] = [];
  for (const bucket of buckets) {
    bucket.sort((a, b) => {
      const dx = a.bbox[1] - b.bbox[1];
      if (dx !== 0) return dx;
      return compareReadingFallback(a, b);
    });
    for (const node of bucket) {
      out.push(node);
    }
  }
  return out;
}

function xyCutRecursive<T>(
  nodes: IndexedBox<T>[],
  rowTolY: number,
  overlapTolX: number,
  depth = 0,
): IndexedBox<T>[] {
  if (nodes.length <= 1 || depth > 24) {
    return sortRowBucketed(nodes, rowTolY);
  }

  // 优先沿 X 轴垂直切分多栏（先左栏后右栏）
  const colGroups = trySplitColumnsX(nodes, overlapTolX);
  if (colGroups) {
    const out: IndexedBox<T>[] = [];
    for (const group of colGroups) {
      out.push(...xyCutRecursive(group, rowTolY, overlapTolX, depth + 1));
    }
    return out;
  }

  // 若存在横跨双栏的通栏题阻塞直接列切分，先沿 Y 轴水平切分出通栏区域，再对其上下子区域分别递归列切分
  const yBands = trySplitBandsY(nodes);
  if (yBands) {
    const out: IndexedBox<T>[] = [];
    for (const band of yBands) {
      out.push(...xyCutRecursive(band, rowTolY, overlapTolX, depth + 1));
    }
    return out;
  }

  return sortRowBucketed(nodes, rowTolY);
}

/**
 * 递归 XY-Cut 确定性阅读顺序排序：
 * - 双栏/双页严格「先左栏从上到下，再右栏从上到下」；
 * - 含通栏题混合排版自动先按 Y 切出通栏带，再对上下栏分别按列排布；
 * - 同水平行并列小题按 Y 容差桶（默认 18/1000）内左到右稳定排序；
 * - 同一组坐标重复运行 100% 确定性一致。
 */
export function sortQuestionsByXYCut<T extends { bbox: BBox }>(
  items: T[],
  options: XYCutSortOptions = {},
): T[] {
  if (items.length <= 1) return [...items];

  const rowTolY = options.rowBucketToleranceY ?? QUESTION_BOX_REFINER_DEFAULTS.rowBucketToleranceY;
  const overlapTolX =
    options.columnOverlapToleranceX ?? QUESTION_BOX_REFINER_DEFAULTS.columnOverlapToleranceX;

  const indexed: IndexedBox<T>[] = items.map((item, origIdx) => ({
    item,
    bbox: sanitizeNormalizedBBox(item.bbox),
    origIdx,
  }));

  return xyCutRecursive(indexed, rowTolY, overlapTolX, 0).map((n) => n.item);
}

/**
 * 一阶段检测后统一规整管线：贴边残页过滤 → 印刷墨迹四边吸附 → XY-Cut 确定性分栏排序
 */
export function refineDetectedQuestions<T extends QuestionBoxLike>(
  items: T[],
  mask: PageInkMask | null | undefined,
  options?: {
    edgeStub?: EdgeStubFilterOptions;
    inkSnap?: InkSnapOptions;
    xyCut?: XYCutSortOptions;
  },
): T[] {
  if (items.length === 0) return [];
  const withoutStubs = filterEdgeStubQuestions(items, options?.edgeStub);
  const snapped = snapQuestionBBoxesToInk(withoutStubs, mask, options?.inkSnap);
  return sortQuestionsByXYCut(snapped, options?.xyCut);
}
