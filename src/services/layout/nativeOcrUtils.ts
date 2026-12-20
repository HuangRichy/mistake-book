import type { BBox } from '../../types/schema';

/**
 * 归一化左上原点词/子串坐标骨架（[ymin, xmin, ymax, xmax] ∈ [0, 1000]）
 */
export interface NativeOcrToken {
  text: string;
  bbox: BBox;
}

/**
 * 归一化左上原点文本行坐标骨架（[ymin, xmin, ymax, xmax] ∈ [0, 1000]）
 */
export interface NativeOcrLine {
  text: string;
  bbox: BBox;
  confidence?: number;
  tokens?: NativeOcrToken[];
}

export type NativeOcrEngine =
  | 'apple-vision'
  | 'android-mlkit'
  | 'harmony-corevision'
  | 'none';

export interface NativeOcrResult {
  supported: boolean;
  engine: NativeOcrEngine;
  elapsedMs: number;
  lines: NativeOcrLine[];
}

export interface VisionNormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const QUESTION_NUMBER_PREFIX_RE =
  /^(?:\d{1,3}[\.．、\s]|[（(]\s*\d{1,2}\s*[)）]|【[^】]{1,12}】|例\s*\d+)/;
const SUB_QUESTION_CONTINUATION_RE =
  /^(?:[（(]\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|已知\s*[：:]?|回答下列问题|请回答|试回答)/;
const PARENT_QUESTION_HEAD_RE =
  /^(?:\d{1,3}\s*[.．、]|第[一二三四五六七八九十百\d]+题|例\s*\d+|【?\s*(?:变式|训练|考点|典例|真题|练习)|[一二三四五六七八九十]+[、.．])/;
const CJK_RE = /[\u4e00-\u9fa5]/;
const RIGHT_PAREN_CJK_RE = /^[)）]\s*[\u4e00-\u9fa5]/;
const PURE_ASCII_CHEM_RE = /^[A-Za-z0-9+\-−=()\[\]·\s.,:;^_{}]+$/;

function clamp1000(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1000, Math.round(val)));
}

function sanitizeBBox1000(raw: BBox | readonly number[]): BBox {
  let y0 = clamp1000(raw[0] ?? 0);
  let x0 = clamp1000(raw[1] ?? 0);
  let y1 = clamp1000(raw[2] ?? 0);
  let x1 = clamp1000(raw[3] ?? 0);
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  if (y1 <= y0) {
    if (y0 >= 1000) {
      y0 = 999;
      y1 = 1000;
    } else {
      y1 = y0 + 1;
    }
  }
  if (x1 <= x0) {
    if (x0 >= 1000) {
      x0 = 999;
      x1 = 1000;
    } else {
      x1 = x0 + 1;
    }
  }
  return [y0, x0, y1, x1];
}

function computeIntersectionArea(a: BBox, b: BBox): number {
  const ix0 = Math.max(a[1], b[1]);
  const iy0 = Math.max(a[0], b[0]);
  const ix1 = Math.min(a[3], b[3]);
  const iy1 = Math.min(a[2], b[2]);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  return (ix1 - ix0) * (iy1 - iy0);
}

function computeOverlapMetrics(a: BBox, b: BBox): {
  interArea: number;
  iou: number;
  horizOverlapRatio: number;
  vertOverlapRatio: number;
} {
  const ix0 = Math.max(a[1], b[1]);
  const iy0 = Math.max(a[0], b[0]);
  const ix1 = Math.min(a[3], b[3]);
  const iy1 = Math.min(a[2], b[2]);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const interArea = iw * ih;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  const minW = Math.max(1, Math.min(a[3] - a[1], b[3] - b[1]));
  const minH = Math.max(1, Math.min(a[2] - a[0], b[2] - b[0]));
  return {
    interArea,
    iou: interArea > 0 ? interArea / (areaA + areaB - interArea) : 0,
    horizOverlapRatio: iw / minW,
    vertOverlapRatio: ih / minH,
  };
}

function unionBBox(a: BBox, b: BBox): BBox {
  return sanitizeBBox1000([
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ]);
}

function dedupeFigureBBoxes(a: BBox[], b: BBox[]): BBox[] {
  const out = [...a];
  for (const cand of b) {
    const dup = out.some((existing) => {
      const { iou, interArea } = computeOverlapMetrics(existing, cand);
      const areaA = Math.max(1, (existing[2] - existing[0]) * (existing[3] - existing[1]));
      const areaB = Math.max(1, (cand[2] - cand[0]) * (cand[3] - cand[1]));
      const containment = interArea / Math.min(areaA, areaB);
      return iou >= 0.55 || containment >= 0.85;
    });
    if (!dup) out.push(cand);
  }
  return out;
}

/**
 * 将 Apple Vision 左下角原点归一化矩形 ([0, 1]) 精确转换为前端统一的左上角原点 [ymin, xmin, ymax, xmax] ∈ [0, 1000]。
 */
export function convertVisionRectToTopLeft1000(rect: VisionNormalizedRect): BBox {
  const rx = Number.isFinite(rect?.x) ? rect.x : 0;
  const ry = Number.isFinite(rect?.y) ? rect.y : 0;
  const rw = Number.isFinite(rect?.width) && rect.width > 0 ? rect.width : 0;
  const rh = Number.isFinite(rect?.height) && rect.height > 0 ? rect.height : 0;

  const ymin = clamp1000((1 - (ry + rh)) * 1000);
  const xmin = clamp1000(rx * 1000);
  const ymax = clamp1000((1 - ry) * 1000);
  const xmax = clamp1000((rx + rw) * 1000);
  return sanitizeBBox1000([ymin, xmin, ymax, xmax]);
}

/**
 * 利用原生高分 OCR 的行首题号坐标修复左栏/右栏两位题号丢首位 `1`（如 10/11/12/13 被切为 0/1/2/3）：
 * - 严格尊重双栏中缝与左侧邻题右边界护栏，绝不跨栏侵入左栏正文；
 * - 命中匹配后向左吸附到题号 token 左边界并保留 5‰ 呼吸白边。
 */
export function snapQuestionNumbersWithNativeOcr<T extends { bbox: BBox; label?: string }>(
  items: T[],
  ocrLines: readonly NativeOcrLine[] | null | undefined,
): T[] {
  if (!items || items.length === 0 || !ocrLines || ocrLines.length === 0) {
    return items;
  }

  // 预检是否存在明显左栏题（供右栏防跨中缝兜底）
  const leftColRightEdges: number[] = [];
  for (const item of items) {
    const [, x0, , x1] = sanitizeBBox1000(item.bbox);
    if (x1 <= 520 && x1 - x0 >= 120) {
      leftColRightEdges.push(x1);
    }
  }
  const maxLeftColXmax =
    leftColRightEdges.length > 0 ? Math.max(...leftColRightEdges) : -1;

  return items.map((item, idx) => {
    const [ymin, xmin, ymax, xmax] = sanitizeBBox1000(item.bbox);
    const qH = ymax - ymin;

    let leftSeamHardMinX = 0;
    for (let j = 0; j < items.length; j += 1) {
      if (j === idx) continue;
      const other = sanitizeBBox1000(items[j].bbox);
      const vOverlap = Math.max(0, Math.min(ymax, other[2]) - Math.max(ymin, other[0]));
      const minH = Math.max(1, Math.min(qH, other[2] - other[0]));
      if (vOverlap / minH >= 0.2 && other[3] <= xmin + 12) {
        leftSeamHardMinX = Math.max(leftSeamHardMinX, other[3] + 4);
      }
    }
    if (xmin >= 480 && maxLeftColXmax > 0 && maxLeftColXmax <= xmin + 12) {
      leftSeamHardMinX = Math.max(leftSeamHardMinX, maxLeftColXmax + 4);
    }

    const searchLeftMin = Math.max(leftSeamHardMinX, xmin - 65);
    const searchLeftMax = xmin + 25;
    const bandTop = ymin - 18;
    const bandBottom = ymin + Math.min(95, Math.max(36, Math.round(qH * 0.38)));

    let bestCandidate: { x0: number; score: number } | null = null;

    const considerCandidate = (
      rawText: string,
      rawBox: BBox,
      isToken: boolean,
    ) => {
      const text = rawText.trim();
      if (!text || !QUESTION_NUMBER_PREFIX_RE.test(text)) return;
      const box = sanitizeBBox1000(rawBox);
      const cy = (box[0] + box[2]) * 0.5;
      if (cy < bandTop || cy > bandBottom) return;
      if (box[1] < searchLeftMin || box[1] > searchLeftMax) return;
      if (box[1] >= xmin) return;
      if (box[3] < xmin - 12) return;
      if (box[2] - box[0] > Math.max(60, qH * 0.45)) return;

      const dy = Math.abs(box[0] - ymin);
      const score = dy + (isToken ? -10 : 0);
      if (!bestCandidate || score < bestCandidate.score) {
        bestCandidate = { x0: box[1], score };
      }
    };

    for (const line of ocrLines) {
      if (Array.isArray(line.tokens) && line.tokens.length > 0) {
        for (const tok of line.tokens) {
          considerCandidate(tok.text, tok.bbox, true);
        }
      }
      considerCandidate(line.text, line.bbox, false);
    }

    if (!bestCandidate) return item;
    const target = bestCandidate as { x0: number; score: number };
    const nextXmin = Math.max(leftSeamHardMinX, Math.min(xmin, target.x0 - 5));
    if (nextXmin >= xmin) return item;

    return {
      ...item,
      bbox: sanitizeBBox1000([ymin, nextXmin, ymax, xmax]),
    };
  });
}

const SUB_QUESTION_START_RE = /^(?:[（(]\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|回答下列问题)/;

/**
 * 判断 `figBBox` 是否属于宽幅/大型多行插图（如有机合成路线图、多步反应流程图）：
 * - 宽度占题框 >= 45%；或
 * - 已知原图像素尺寸时，物理像素宽 >= 260px 且高 >= 150px；或
 * - 无原图像素尺寸时，归一化宽 >= 320‰ 且高 >= 120‰。
 */
export function isWideOrLargeFigureBBox(
  figBBox: BBox,
  questionBBox: BBox,
  imageSize?: { width: number; height: number },
): boolean {
  const f = sanitizeBBox1000(figBBox);
  const q = sanitizeBBox1000(questionBBox);
  const figW = Math.max(1, f[3] - f[1]);
  const figH = Math.max(1, f[2] - f[0]);
  const qW = Math.max(1, q[3] - q[1]);

  if (figW >= qW * 0.45) return true;
  if (imageSize && imageSize.width > 0 && imageSize.height > 0) {
    const pxW = (figW / 1000) * imageSize.width;
    const pxH = (figH / 1000) * imageSize.height;
    if (pxW >= 260 && pxH >= 150) return true;
    return false;
  }
  return figW >= 320 && figH >= 120;
}

/**
 * 基于原生高分 OCR 查找紧贴宽幅插图底边下方的首行小问（如 `(1)` / `（1）` / `回答下列问题`），
 * 返回留出 3‰ 白边后的底部硬停归一化 Y 坐标，防止向下扩边或渗入小问行手写答案。
 */
export function findSubQuestionBottomHardStopNormY(
  figBBox: BBox,
  questionBBox: BBox,
  ocrLines: readonly NativeOcrLine[] | null | undefined,
): number | undefined {
  if (!ocrLines || ocrLines.length === 0) return undefined;
  const f = sanitizeBBox1000(figBBox);
  const q = sanitizeBBox1000(questionBBox);
  const figH = Math.max(1, f[2] - f[0]);
  const minCandidateY = f[0] + figH * 0.55;
  const maxCandidateY = f[2] + 55;
  const horizMin = Math.min(f[1], q[1]) - 20;
  const horizMax = Math.max(f[3], q[3]) + 20;

  let bestStopY: number | undefined;
  for (const line of ocrLines) {
    const trimmed = line.text.trim();
    if (!trimmed || !SUB_QUESTION_START_RE.test(trimmed)) continue;
    const b = sanitizeBBox1000(line.bbox);
    if (b[3] < horizMin || b[1] > horizMax) continue;
    if (b[0] < minCandidateY || b[0] > maxCandidateY) continue;
    const stopY = Math.max(minCandidateY, b[0] - 3);
    if (bestStopY === undefined || stopY < bestStopY) {
      bestStopY = stopY;
    }
  }
  return bestStopY;
}

/**
 * 基于原生高分 OCR 提取紧贴**行内紧凑小图**边缘的中文 / `)属` 正文硬禁区框（[0, 1000] 页面归一化坐标）：
 * - 对大型/宽幅多行插图（如合成路线图）直接返回 `[]`，严禁将图内 `催化剂`、`一定条件`、`去保护`、`已知：i.` 等标注切掉或抹白；
 * - 绝不误排纯化学字母/下标（Cl、N、HO、CH3、H2C 等）；
 * - 仅针对行内紧凑小图最左/最右 15% 边缘并向框外延伸的中文/右括号+中文 token 生成硬禁区。
 */
export function buildNativeOcrTextExclusionBoxes(
  figBBox: BBox,
  questionBBox: BBox,
  ocrLines: readonly NativeOcrLine[] | null | undefined,
  options?: { imageSize?: { width: number; height: number } },
): BBox[] {
  if (!ocrLines || ocrLines.length === 0) return [];
  const f = sanitizeBBox1000(figBBox);
  const q = sanitizeBBox1000(questionBBox);

  // 按尺寸严格分流：宽幅/大型多行插图内部自带中文反应条件，严禁生成中文 token 硬禁区
  if (isWideOrLargeFigureBBox(f, q, options?.imageSize)) {
    return [];
  }

  const figW = Math.max(1, f[3] - f[1]);
  const figH = Math.max(1, f[2] - f[0]);

  if (options?.imageSize && options.imageSize.width > 0 && options.imageSize.height > 0) {
    const pxH = (figH / 1000) * options.imageSize.height;
    if (pxH >= 180) return [];
  }

  const exclusions: BBox[] = [];

  const isChineseProseToken = (rawText: string): boolean => {
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    if (PURE_ASCII_CHEM_RE.test(trimmed)) return false;
    return RIGHT_PAREN_CJK_RE.test(trimmed) || CJK_RE.test(trimmed);
  };

  const considerUnit = (text: string, rawBox: BBox) => {
    if (!isChineseProseToken(text)) return;
    const b = sanitizeBBox1000(rawBox);
    // 需处于题框附近且与插图纵向接近/重叠、横向处于插图及 ±35‰ 邻域
    if (b[2] < q[0] - 12 || b[0] > q[2] + 12) return;
    if (b[3] < q[1] - 12 || b[1] > q[3] + 12) return;
    if (b[2] < f[0] - 14 || b[0] > f[2] + 14) return;
    if (b[3] < f[1] - 35 || b[1] > f[3] + 35) return;

    // 仅允许极左/极右 15% 边缘并向框外延伸的中文/右括号正文 token
    const isRightEdgeIntruder =
      b[1] >= f[3] - figW * 0.15 && b[1] <= f[3] + 6 && b[3] >= f[3] - 2;
    const isLeftEdgeIntruder =
      b[3] <= f[1] + figW * 0.15 && b[3] >= f[1] - 6 && b[1] <= f[1] + 2;

    if (!isRightEdgeIntruder && !isLeftEdgeIntruder) return;

    exclusions.push(
      sanitizeBBox1000([
        Math.max(0, b[0] - 1),
        b[1],
        Math.min(1000, b[2] + 1),
        b[3],
      ]),
    );
  };

  for (const line of ocrLines) {
    if (Array.isArray(line.tokens) && line.tokens.length > 0) {
      let matchedAnyCjkToken = false;
      for (let tIdx = 0; tIdx < line.tokens.length; tIdx += 1) {
        const tok = line.tokens[tIdx];
        if (isChineseProseToken(tok.text)) {
          matchedAnyCjkToken = true;
          let tokBox = tok.bbox;
          if (tIdx > 0) {
            const prevTok = line.tokens[tIdx - 1];
            const prevTrim = prevTok.text.trim();
            if (/^[)）]+$/.test(prevTrim)) {
              const prevBox = sanitizeBBox1000(prevTok.bbox);
              const curBox = sanitizeBBox1000(tok.bbox);
              const hGap = curBox[1] - prevBox[3];
              const vOverlap =
                Math.min(prevBox[2], curBox[2]) - Math.max(prevBox[0], curBox[0]);
              if (hGap >= -6 && hGap <= 8 && vOverlap > 0) {
                tokBox = [
                  Math.min(prevBox[0], curBox[0]),
                  Math.min(prevBox[1], curBox[1]),
                  Math.max(prevBox[2], curBox[2]),
                  Math.max(prevBox[3], curBox[3]),
                ];
              }
            }
          }
          considerUnit(tok.text, tokBox);
        }
      }
      if (!matchedAnyCjkToken) {
        considerUnit(line.text, line.bbox);
      }
    } else {
      considerUnit(line.text, line.bbox);
    }
  }

  return exclusions;
}

/**
 * 合并同栏内被拆开的「纯合成路线/大图框 + 无父题头 (1)-(6) 小问框」：
 * - 上框主体几乎全为大型插图且不含小问列表；
 * - 下框首行（优先原生 OCR，其次 label）无父题头且以 `(1)` / `（1）` / `①` / `已知` / `回答下列问题` 开头；
 * - 纵距较短（[-15, 75]‰）且同栏水平重合 >= 0.55。
 */
export function mergePureDiagramWithSubQuestions<
  T extends {
    bbox: BBox;
    figureBBoxes: BBox[];
    label?: string;
    isMarked: boolean;
    markReason?: string;
    tempId?: string;
  },
>(items: T[], ocrLines?: readonly NativeOcrLine[] | null): T[] {
  if (!items || items.length < 2) return items;

  const working = items
    .map((item) => ({
      ...item,
      bbox: sanitizeBBox1000(item.bbox),
      figureBBoxes: item.figureBBoxes.map((fb) => sanitizeBBox1000(fb)),
    }))
    .sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);

  const linesInsideBox = (box: BBox): NativeOcrLine[] => {
    if (!ocrLines || ocrLines.length === 0) return [];
    return ocrLines
      .filter((line) => {
        const lb = sanitizeBBox1000(line.bbox);
        const cx = (lb[1] + lb[3]) * 0.5;
        const cy = (lb[0] + lb[2]) * 0.5;
        return cx >= box[1] - 6 && cx <= box[3] + 6 && cy >= box[0] - 6 && cy <= box[2] + 6;
      })
      .sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);
  };

  const isPureDiagramUpper = (upper: T): boolean => {
    if (!upper.figureBBoxes || upper.figureBBoxes.length === 0) return false;
    const ub = upper.bbox;
    const uW = Math.max(1, ub[3] - ub[1]);
    const uH = Math.max(1, ub[2] - ub[0]);
    const uArea = uW * uH;

    let totalFigArea = 0;
    let hasDominantFigure = false;
    for (const fb of upper.figureBBoxes) {
      const fW = Math.max(0, fb[3] - fb[1]);
      const fH = Math.max(0, fb[2] - fb[0]);
      totalFigArea += computeIntersectionArea(ub, fb);
      if (fW >= uW * 0.55 && fH >= uH * 0.45) {
        hasDominantFigure = true;
      }
    }
    const isDiagramHeavy = totalFigArea / uArea >= 0.42 || hasDominantFigure;
    if (!isDiagramHeavy) return false;

    const uLines = linesInsideBox(ub);
    if (uLines.length > 0) {
      const hasSubQuestionLine = uLines.some((l) =>
        /^[（(]\s*\d+\s*[)）]/.test(l.text.trim()),
      );
      if (hasSubQuestionLine) return false;
      const chineseProseLines = uLines.filter(
        (l) => (l.text.match(/[\u4e00-\u9fa5]/g) ?? []).length >= 5,
      );
      if (chineseProseLines.length > 2) return false;
    }
    return true;
  };

  const isHeadlessSubQuestionLower = (lower: T): boolean => {
    const labelText = (lower.label ?? '').trim();
    if (labelText && PARENT_QUESTION_HEAD_RE.test(labelText)) {
      return false;
    }

    const lLines = linesInsideBox(lower.bbox);
    const firstLineText = lLines[0]?.text?.trim() ?? '';
    const headText = firstLineText || labelText;
    if (!headText) return false;
    if (PARENT_QUESTION_HEAD_RE.test(headText)) return false;
    return SUB_QUESTION_CONTINUATION_RE.test(headText);
  };

  let changed = true;
  let current = working;
  while (changed) {
    changed = false;
    const next: T[] = [];
    const consumed = new Uint8Array(current.length);

    for (let i = 0; i < current.length; i += 1) {
      if (consumed[i]) continue;
      const upper = current[i];
      if (!isPureDiagramUpper(upper)) {
        next.push(upper);
        continue;
      }

      let mergedIdx = -1;
      for (let j = i + 1; j < current.length; j += 1) {
        if (consumed[j]) continue;
        const lower = current[j];
        const gapY = lower.bbox[0] - upper.bbox[2];
        if (gapY > 75) break;
        if (gapY < -15) continue;
        const { horizOverlapRatio } = computeOverlapMetrics(upper.bbox, lower.bbox);
        if (horizOverlapRatio < 0.55) continue;
        if (isHeadlessSubQuestionLower(lower)) {
          mergedIdx = j;
          break;
        }
      }

      if (mergedIdx !== -1) {
        const lower = current[mergedIdx];
        consumed[mergedIdx] = 1;
        next.push({
          ...upper,
          bbox: unionBBox(upper.bbox, lower.bbox),
          figureBBoxes: dedupeFigureBBoxes(upper.figureBBoxes, lower.figureBBoxes),
          label: upper.label || lower.label,
          isMarked: Boolean(upper.isMarked || lower.isMarked),
          markReason: upper.markReason || lower.markReason,
        });
        changed = true;
      } else {
        next.push(upper);
      }
    }
    current = next;
  }

  return current;
}

/**
 * 拦截二阶段新造的可疑假 `FIG`（如紧贴题框顶/底边的半截残片“重排”，或与原生 OCR 常规中文小问行高度重合的误框）。
 */
export function isSuspiciousStage2NewFigure(
  figBBoxPage: BBox,
  questionBBox: BBox,
  ocrLines?: readonly NativeOcrLine[] | null,
): boolean {
  const f = sanitizeBBox1000(figBBoxPage);
  const q = sanitizeBBox1000(questionBBox);
  const qW = Math.max(1, q[3] - q[1]);
  const qH = Math.max(1, q[2] - q[0]);

  const relY0 = ((f[0] - q[0]) / qH) * 1000;
  const relY1 = ((f[2] - q[0]) / qH) * 1000;
  const relH = relY1 - relY0;
  const relW = ((f[3] - f[1]) / qW) * 1000;

  // 规则 A：紧贴题框最顶边或最底边的薄残片假图（避免吞入上下题边缘“重排”等半截字）
  if (relW > 0 && ((relY0 <= 55 && relH < 160) || (relY1 >= 945 && relH < 160))) {
    return true;
  }

  // 规则 B：与原生 OCR 识别出的常规中文正文/小问行面积重合度 >= 0.40
  if (ocrLines && ocrLines.length > 0) {
    const figArea = Math.max(1, (f[2] - f[0]) * (f[3] - f[1]));
    let combinedOverlapArea = 0;

    for (const line of ocrLines) {
      const text = (line.text ?? '').trim();
      if (text.length < 4) continue;
      const cjkCount = (text.match(/[\u4e00-\u9fa5]/g) ?? []).length;
      const looksLikeProseLine =
        cjkCount >= 4 ||
        (SUB_QUESTION_CONTINUATION_RE.test(text) && cjkCount >= 1);
      if (!looksLikeProseLine) continue;

      const inter = computeIntersectionArea(f, sanitizeBBox1000(line.bbox));
      if (inter > 0) {
        if (inter / figArea >= 0.4) {
          return true;
        }
        combinedOverlapArea += inter;
      }
    }

    if (combinedOverlapArea / figArea >= 0.4) {
      return true;
    }
  }

  return false;
}
