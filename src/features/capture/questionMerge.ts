import type { BBox } from '../../types/schema';
import type { OnnxLayoutBlock } from '../../services/layout/layoutTypes';
import {
  DEFAULT_ANSWER_SPACE_MM,
  generateLocalId,
  normalizeBBox,
  type DraftFigure,
  type DraftQuestion,
  type PageTask,
} from './types';

const SUB_QUESTION_LABEL_RE = /^[（(]?\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩]/;
const PARENT_QUESTION_HEAD_RE =
  /^(?:\d{1,3}\s*[.、．]|第[一二三四五六七八九十百\d]+题|例\s*\d+|【?\s*(?:变式|训练|考点|典例|真题|练习)|[一二三四五六七八九十]+[、.．]\s)/;
const CONTINUATION_HEAD_RE =
  /^(?:已知\s*[：:]?|回答下列问题|请回答|试回答|据此回答|[（(]\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩])/;
const PREV_LEAD_IN_RE =
  /(?:如下|如下图所示|回答下列问题|合成路线|流程如下|反应如下|转化关系如下|已知)\s*[：:。.]?\s*$/;
const PREV_ENDS_WITH_FIG_RE = /\{\{FIG_\d+\}\}\s*[。：:]?\s*$/;

function unionBBox(a: BBox, b: BBox): BBox {
  const na = normalizeBBox(a, 1);
  const nb = normalizeBBox(b, 1);
  return normalizeBBox([
    Math.min(na[0], nb[0]),
    Math.min(na[1], nb[1]),
    Math.max(na[2], nb[2]),
    Math.max(na[3], nb[3]),
  ]);
}

function areFiguresDuplicate(a: BBox, b: BBox): boolean {
  const na = normalizeBBox(a, 1);
  const nb = normalizeBBox(b, 1);
  const interW = Math.max(0, Math.min(na[3], nb[3]) - Math.max(na[1], nb[1]));
  const interH = Math.max(0, Math.min(na[2], nb[2]) - Math.max(na[0], nb[0]));
  const inter = interW * interH;
  if (inter <= 0) return false;
  const areaA = Math.max(1, (na[2] - na[0]) * (na[3] - na[1]));
  const areaB = Math.max(1, (nb[2] - nb[0]) * (nb[3] - nb[1]));
  const iou = inter / (areaA + areaB - inter);
  const containment = inter / Math.min(areaA, areaB);
  return iou >= 0.55 || containment >= 0.85;
}

function dedupeTags(lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const t = raw.trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}

function pickPreferredSubject(candidates: readonly string[]): string {
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed && trimmed !== '未分类') {
      return trimmed;
    }
  }
  return candidates.find((s) => s.trim())?.trim() || '未分类';
}

function pickPreferredLabel(items: readonly DraftQuestion[]): string | undefined {
  for (const q of items) {
    const l = (q.label ?? '').trim();
    if (l && !SUB_QUESTION_LABEL_RE.test(l)) {
      return l;
    }
  }
  for (const q of items) {
    const l = (q.label ?? '').trim();
    if (l) return l;
  }
  return undefined;
}

export interface MergeSelectedQuestionsResult {
  nextQuestions: DraftQuestion[];
  mergedQuestion: DraftQuestion;
  removedTempIds: string[];
}

/**
 * 将当前页内选中的 >= 2 道碎框题目合并为 1 个联合外接大题框：
 * - 保留首个选中项的阅读顺序槽位，移除其余碎框；
 * - 合并 isMarked / markReason / subject / tags / label；
 * - 按 IoU >= 0.55 或 containment >= 0.85 去重并重编号保留插图（保留 customBlob）；
 * - 置 ocrStatus='idle' 与 markdownContent=''，交由调用方对合并大框发起干净的单题 OCR。
 */
export function mergeSelectedQuestionsOnPagePure(
  questions: readonly DraftQuestion[],
  selectedTempIds?: readonly string[],
): MergeSelectedQuestionsResult | null {
  const targetSet =
    selectedTempIds && selectedTempIds.length > 0
      ? new Set(selectedTempIds)
      : null;

  const targetIndices: number[] = [];
  questions.forEach((q, idx) => {
    if (targetSet ? targetSet.has(q.tempId) : q.selected) {
      targetIndices.push(idx);
    }
  });
  if (targetIndices.length < 2) {
    return null;
  }

  const targets = targetIndices.map((idx) => questions[idx]);
  let mergedBBox = normalizeBBox(targets[0].questionBBox, 1);
  for (let i = 1; i < targets.length; i += 1) {
    mergedBBox = unionBBox(mergedBBox, targets[i].questionBBox);
  }

  const mergedFigures: DraftFigure[] = [];
  for (const q of targets) {
    for (const fig of q.figures) {
      const dupIdx = mergedFigures.findIndex((kept) =>
        areFiguresDuplicate(kept.bbox, fig.bbox),
      );
      if (dupIdx !== -1) {
        if (!mergedFigures[dupIdx].customBlob && fig.customBlob) {
          mergedFigures[dupIdx] = {
            ...mergedFigures[dupIdx],
            customBlob: fig.customBlob,
          };
        }
        continue;
      }
      mergedFigures.push({
        ...fig,
        bbox: normalizeBBox(fig.bbox, 1),
      });
    }
  }
  const reindexedFigures: DraftFigure[] = mergedFigures.map((fig, idx) => ({
    ...fig,
    id: `FIG_${idx}`,
  }));

  const preferredLabel = pickPreferredLabel(targets);
  const firstMarkReason = targets.find((q) => q.markReason?.trim())?.markReason;
  const firstMarkEvidence = targets.find((q) => q.markEvidence?.trim())?.markEvidence;
  const mergedQuestion: DraftQuestion = {
    tempId: generateLocalId('merged'),
    ...(preferredLabel ? { label: preferredLabel } : {}),
    questionBBox: mergedBBox,
    renderMode: 'hybrid',
    cropCleanMode: targets[0].cropCleanMode,
    subject: pickPreferredSubject(targets.map((q) => q.subject)),
    tags: dedupeTags(targets.map((q) => q.tags)),
    markdownContent: '',
    figures: reindexedFigures,
    answerSpaceMm: targets[0].answerSpaceMm || DEFAULT_ANSWER_SPACE_MM,
    isMarked: targets.some((q) => Boolean(q.isMarked)),
    ...(firstMarkReason ? { markReason: firstMarkReason } : {}),
    selected: true,
    ...(firstMarkEvidence ? { markEvidence: firstMarkEvidence } : {}),
    isManual: false,
    ocrStatus: 'idle',
    recognizing: false,
    recognizeError: null,
  };

  const firstIdx = targetIndices[0];
  const removeIdxSet = new Set(targetIndices.slice(1));
  const nextQuestions: DraftQuestion[] = [];
  questions.forEach((q, idx) => {
    if (idx === firstIdx) {
      nextQuestions.push(mergedQuestion);
    } else if (!removeIdxSet.has(idx)) {
      nextQuestions.push(q);
    }
  });

  return {
    nextQuestions,
    mergedQuestion,
    removedTempIds: targets.map((q) => q.tempId),
  };
}

export interface MergeAdjacentOptions {
  /** 跨页合并时传入后一题所属源页的 normalizedImage.blob，使合并后的后半插图独立保留原页裁剪源 */
  nextSourceImageBlob?: Blob;
  /** 跨页合并时传入后一题所属源页的端侧 ONNX 版面块 */
  nextOnnxLayoutBlocks?: OnnxLayoutBlock[];
  /** 跨页合并时传入后一题所属源页的原生高分 OCR 文本行 */
  nextNativeOcrLines?: import('../../services/layout/nativeOcrUtils').NativeOcrLine[];
}

/**
 * 将相邻两题（同页相邻或跨页 P1 尾 + P2 首）安全无冲突地合并为 1 道完整题目：
 * - 使用两阶段临时占位符重映射 `next` 的 `{{FIG_0}}`、`{{FIG_1}}`... 为 `{{FIG_k}}`、`{{FIG_(k+1)}}`...，
 *   彻底杜绝 `FIG_0 -> FIG_1 -> FIG_2` 链式覆盖；
 * - 跨页合并时，为来自 `next` 的每张插图附加 `sourceImageBlob` / `sourceClampBBox` / `sourceOnnxLayoutBlocks` / `sourceNativeOcrLines`，
 *   保证预览、点图擦笔迹、Dexie 入库、离线备份与 PDF 导出均可各自从正确源页裁剪。
 */
export function mergeAdjacentQuestions(
  prev: DraftQuestion,
  next: DraftQuestion,
  options?: MergeAdjacentOptions,
): DraftQuestion {
  const isCrossPage = Boolean(options?.nextSourceImageBlob);
  const usedIds = new Set<string>();
  const prevFigures: DraftFigure[] = prev.figures.map((fig, idx) => {
    let id = fig.id.trim() || `FIG_${idx}`;
    if (usedIds.has(id)) {
      let suffix = idx;
      while (usedIds.has(`FIG_${suffix}`)) suffix += 1;
      id = `FIG_${suffix}`;
    }
    usedIds.add(id);
    return { ...fig, id };
  });

  // 分配无冲突新 ID，并用两阶段唯一哨兵替换 next.markdownContent 内的占位符
  const remapEntries: Array<{ oldId: string; sentinel: string; newId: string }> = [];
  let nextIdxCounter = prevFigures.length;
  const remappedNextFigures: DraftFigure[] = next.figures.map((fig, i) => {
    const oldId = fig.id.trim();
    let newId = `FIG_${nextIdxCounter}`;
    while (usedIds.has(newId)) {
      nextIdxCounter += 1;
      newId = `FIG_${nextIdxCounter}`;
    }
    usedIds.add(newId);
    nextIdxCounter += 1;

    if (oldId) {
      remapEntries.push({
        oldId,
        sentinel: `__MB_FIG_REMAP_${i}_${Date.now().toString(36)}__`,
        newId,
      });
    }

    return {
      ...fig,
      id: newId,
      ...(isCrossPage
        ? {
            sourceImageBlob: fig.sourceImageBlob ?? options!.nextSourceImageBlob,
            sourceClampBBox: fig.sourceClampBBox ?? next.questionBBox,
            sourceOnnxLayoutBlocks:
              fig.sourceOnnxLayoutBlocks ?? options?.nextOnnxLayoutBlocks,
            sourceNativeOcrLines:
              fig.sourceNativeOcrLines ?? options?.nextNativeOcrLines,
          }
        : {}),
    };
  });

  let remappedNextMarkdown = next.markdownContent.trim();
  if (remappedNextMarkdown && remapEntries.length > 0) {
    // 阶段 1：全部替换为唯一临时哨兵，防止链式覆盖
    for (const entry of remapEntries) {
      const escaped = entry.oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      remappedNextMarkdown = remappedNextMarkdown.replace(
        new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'),
        entry.sentinel,
      );
    }
    // 阶段 2：将哨兵替换为最终无冲突占位符
    for (const entry of remapEntries) {
      remappedNextMarkdown = remappedNextMarkdown
        .split(entry.sentinel)
        .join(`{{${entry.newId}}}`);
    }
  }

  const prevMd = prev.markdownContent.trim();
  const mergedMarkdown =
    prevMd && remappedNextMarkdown
      ? `${prevMd}\n\n${remappedNextMarkdown}`
      : prevMd || remappedNextMarkdown;

  const preferredLabel = pickPreferredLabel([prev, next]);
  const mergedBBox = isCrossPage
    ? prev.questionBBox
    : unionBBox(prev.questionBBox, next.questionBBox);

  const nextRenderMode: 'hybrid' | 'crop_only' = mergedMarkdown.trim()
    ? 'hybrid'
    : prev.renderMode;

  return {
    ...prev,
    ...(preferredLabel ? { label: preferredLabel } : {}),
    questionBBox: mergedBBox,
    ...(isCrossPage ? {} : { customCropBlob: undefined }),
    renderMode: nextRenderMode,
    subject: pickPreferredSubject([prev.subject, next.subject]),
    tags: dedupeTags([prev.tags, next.tags]),
    markdownContent: mergedMarkdown,
    figures: [...prevFigures, ...remappedNextFigures],
    isMarked: Boolean(prev.isMarked || next.isMarked),
    markReason: prev.markReason || next.markReason,
    markEvidence: prev.markEvidence || next.markEvidence,
    selected: Boolean(prev.selected || next.selected),
    ocrStatus: mergedMarkdown.trim() ? 'done' : prev.ocrStatus,
    recognizing: false,
    recognizeError: null,
  };
}

/**
 * 一键移除题目内指定索引的插图，干净剥离正文占位符并使用两阶段哨兵安全顺延重编号剩余 `FIG_j`：
 * - 删除 `FIG_0` 时，原 `FIG_1 -> FIG_0`、`FIG_2 -> FIG_1` 不会发生链式覆盖或悬空。
 */
export function removeFigureFromQuestion(
  question: DraftQuestion,
  figIndex: number,
): { nextQuestion: DraftQuestion; removedFigure: DraftFigure } | null {
  if (
    !question ||
    !Array.isArray(question.figures) ||
    !Number.isInteger(figIndex) ||
    figIndex < 0 ||
    figIndex >= question.figures.length
  ) {
    return null;
  }

  const removedFigure = question.figures[figIndex];
  const remainingRaw = question.figures.filter((_, idx) => idx !== figIndex);
  const stamp = Date.now().toString(36);
  const remapEntries: Array<{ oldId: string; sentinel: string; newId: string }> = [];

  const reindexedFigures: DraftFigure[] = remainingRaw.map((fig, idx) => {
    const oldId = fig.id.trim();
    const newId = `FIG_${idx}`;
    if (oldId && oldId !== newId) {
      remapEntries.push({
        oldId,
        sentinel: `__MB_FIG_DEL_${idx}_${stamp}__`,
        newId,
      });
    }
    return {
      ...fig,
      id: newId,
    };
  });

  let nextMd = question.markdownContent ?? '';
  if (removedFigure.id.trim()) {
    const escapedRemoved = removedFigure.id
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    nextMd = nextMd.replace(new RegExp(`\\{\\{\\s*${escapedRemoved}\\s*\\}\\}`, 'g'), '');
  }

  if (nextMd && remapEntries.length > 0) {
    for (const entry of remapEntries) {
      const escaped = entry.oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      nextMd = nextMd.replace(
        new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'),
        entry.sentinel,
      );
    }
    for (const entry of remapEntries) {
      nextMd = nextMd.split(entry.sentinel).join(`{{${entry.newId}}}`);
    }
  }

  const cleanedMd = nextMd
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    removedFigure,
    nextQuestion: {
      ...question,
      markdownContent: cleanedMd,
      figures: reindexedFigures,
    },
  };
}

/**
 * 智能检测跨页大题续接启发式规则：
 * - 上一页尾题包含插图/合成路线，或以「如下：/如下图所示/回答下列问题：」收尾；
 * - 下一页首题无父级大题号，且以 `已知`/`(1)`/`(2)`/`①`/`回答下列问题` 开头。
 */
export function detectCrossPageContinuation(
  prevQuestion: Pick<DraftQuestion, 'markdownContent' | 'figures'>,
  nextQuestion: Pick<DraftQuestion, 'markdownContent' | 'label'>,
): boolean {
  const prevMd = (prevQuestion.markdownContent ?? '').trim();
  const hasPrevSignal =
    (Array.isArray(prevQuestion.figures) && prevQuestion.figures.length > 0) ||
    PREV_LEAD_IN_RE.test(prevMd) ||
    PREV_ENDS_WITH_FIG_RE.test(prevMd);
  if (!hasPrevSignal) {
    return false;
  }

  const nextLabel = (nextQuestion.label ?? '').trim();
  if (nextLabel && PARENT_QUESTION_HEAD_RE.test(nextLabel)) {
    return false;
  }

  const nextFirstLine = (nextQuestion.markdownContent ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\s]+/, '').trim())
    .find((line) => line.length > 0);
  if (!nextFirstLine) {
    return false;
  }

  if (PARENT_QUESTION_HEAD_RE.test(nextFirstLine)) {
    return false;
  }

  return CONTINUATION_HEAD_RE.test(nextFirstLine);
}

export interface CaptureMergeUndoSnapshot {
  kind: 'selected_boxes' | 'adjacent_same_page' | 'adjacent_cross_page' | 'remove_figure';
  summaryCount?: number;
  mergedTargetPageId: string;
  mergedTargetTempId: string;
  previousActivePageId: string | null;
  affectedPages: Array<{
    pageId: string;
    questions: DraftQuestion[];
    selectedQuestionId: string | null;
    recognizedEmptyHint: boolean;
  }>;
}

/**
 * 无损恢复最近一次合并/移除插图前的页面草稿快照（仅还原受影响的 1 或 2 页的题目数组与选中态，保留其他并发页不变）
 */
export function restoreMergeUndoSnapshot(
  pages: readonly PageTask[],
  snapshot: CaptureMergeUndoSnapshot,
): PageTask[] {
  const restoreMap = new Map(snapshot.affectedPages.map((entry) => [entry.pageId, entry]));
  return pages.map((page) => {
    const saved = restoreMap.get(page.id);
    if (!saved) return page;
    return {
      ...page,
      questions: saved.questions,
      selectedQuestionId: saved.selectedQuestionId,
      recognizedEmptyHint: saved.recognizedEmptyHint,
    };
  });
}
