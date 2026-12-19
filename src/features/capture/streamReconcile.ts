import type { BBox } from '../../types/schema';
import type { DraftFigure } from './types';

export interface MinimalStage1Figure {
  id: string;
  bbox: BBox;
  cleanMode: 'remove_red_blue';
}

function computeIoU(a: BBox, b: BBox): number {
  const interY1 = Math.max(a[0], b[0]);
  const interX1 = Math.max(a[1], b[1]);
  const interY2 = Math.min(a[2], b[2]);
  const interX2 = Math.min(a[3], b[3]);
  const interH = Math.max(0, interY2 - interY1);
  const interW = Math.max(0, interX2 - interX1);
  const interArea = interH * interW;
  if (interArea <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - interArea;
  return union > 0 ? interArea / union : 0;
}

/**
 * 端侧 ONNX / 终态校对与既有插图的安全融合：
 * - 对用户已手动裁剪/替换的插图（存在 customBlob）原样保留；
 * - 未自定义且与精修后 stage1Figures 重叠的插图采用精修后的 stage1 bbox（保留已有 id/cleanMode/customBlob 等元信息）；
 * - 若 preserveExtraStage2 为 true（已完成识字），保留 stage2 额外新增的非重叠插图；
 * - 若既有数组为空，直接使用 stage1Figures。
 */
export function mergeRefinedStage1Figures(
  existingFigures: readonly DraftFigure[],
  stage1Figures: readonly MinimalStage1Figure[],
  preserveExtraStage2: boolean,
): DraftFigure[] {
  if (existingFigures.length === 0) {
    return stage1Figures.map((fig) => ({
      id: fig.id,
      bbox: [...fig.bbox] as BBox,
      cleanMode: fig.cleanMode,
    }));
  }

  const matchedStage1 = new Set<number>();
  const result: DraftFigure[] = [];

  for (const existing of existingFigures) {
    if (existing.customBlob) {
      // 用户手动替换/精修过的图框，绝不覆写
      let bestIdx = -1;
      let bestIoU = 0;
      for (let i = 0; i < stage1Figures.length; i += 1) {
        if (matchedStage1.has(i)) continue;
        const iou = computeIoU(existing.bbox, stage1Figures[i].bbox);
        if (iou > bestIoU) {
          bestIoU = iou;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0 && bestIoU >= 0.3) {
        matchedStage1.add(bestIdx);
      }
      result.push(existing);
      continue;
    }

    let bestIdx = -1;
    let bestIoU = 0;
    for (let i = 0; i < stage1Figures.length; i += 1) {
      if (matchedStage1.has(i)) continue;
      const iou = computeIoU(existing.bbox, stage1Figures[i].bbox);
      if (iou > bestIoU) {
        bestIoU = iou;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0 && bestIoU >= 0.3) {
      matchedStage1.add(bestIdx);
      result.push({
        ...existing,
        bbox: [...stage1Figures[bestIdx].bbox] as BBox,
      });
    } else if (preserveExtraStage2) {
      result.push(existing);
    }
  }

  for (let i = 0; i < stage1Figures.length; i += 1) {
    if (matchedStage1.has(i)) continue;
    const s1 = stage1Figures[i];
    if (result.some((r) => r.id === s1.id)) {
      continue;
    }
    if (!preserveExtraStage2 || existingFigures.length === 0) {
      result.push({
        id: s1.id,
        bbox: [...s1.bbox] as BBox,
        cleanMode: s1.cleanMode,
      });
    }
  }

  // 在 hasDoneText 且 existingFigures 全未与 stage1 匹配时仍确保保留既有结果与未冲突的 stage1Figures
  if (preserveExtraStage2) {
    for (let i = 0; i < stage1Figures.length; i += 1) {
      if (matchedStage1.has(i)) continue;
      const s1 = stage1Figures[i];
      const overlapsAny = result.some((r) => computeIoU(r.bbox, s1.bbox) >= 0.3);
      if (!overlapsAny && !result.some((r) => r.id === s1.id)) {
        result.push({
          id: s1.id,
          bbox: [...s1.bbox] as BBox,
          cleanMode: s1.cleanMode,
        });
      }
    }
  }

  return result;
}
