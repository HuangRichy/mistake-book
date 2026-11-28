import type { BBox, VlmConfig } from '../../types/schema';
import { clampCoord1000, normalizeBBox } from './types';

/**
 * VLM 返回的单张插图结构
 */
interface VlmRecognizedFigure {
  id: string;
  bbox: BBox;
}

/**
 * VLM 返回的单道错题结构（与提示词 JSON 协议对齐）
 */
export interface VlmRecognizedQuestion {
  mark_evidence?: string;
  question_bbox: BBox;
  subject: string;
  tags: string[];
  markdown_content: string;
  figures: VlmRecognizedFigure[];
}

/**
 * VLM JSON 容错解析结果
 */
export type VlmParseResult =
  | {
      ok: true;
      questions: VlmRecognizedQuestion[];
      rawText: string;
    }
  | {
      ok: false;
      error: string;
      rawText: string;
    };

/**
 * 整页试卷/作业错题识别系统提示词
 */
const PAGE_RECOGNITION_SYSTEM_PROMPT = `你是一位极其严谨的中小学理科与全科错题整理 OCR 专家。你的任务是从用户拍摄的试卷、作业或练习册图片中，**仅识别被人工标记的印刷体原始错题**。

【一、明确对象边界（严禁误抓手写区）】
1. **只识别印刷体原始题目**：你的目标仅限于试卷/教材上印刷的原始题目（题号、题干、选项、各小问及印刷配图）。
2. **严禁把手写区域单独当成一道题**：绝对禁止将学生手写的解题步骤、计算草稿、验算过程、答案填写区、老师批改评语/扣分栏单独识别并输出为一道错题。

【二、人工标记识别与回溯归属规则（防止漏题与错框）】
1. 有效的人工错题标记包括但不限于：画圈、矩形框选、打叉（×）、红笔/蓝笔批改错号、半勾/半对、星号（★/*）、括号括起、问号（?）、题号旁重点记号、荧光笔高亮、下划线重点标记等。
2. **标记回溯原则**：如果人工标记画在题号外侧、某个选项旁、填空处、或**画在该题下方的手写解答区/草稿区**，对应的 \`question_bbox\` 和 \`markdown_content\` 必须**向上/完整回溯并归属到该题的完整印刷体题干**（包含题号、全部题干文本、所有选项及所属小问），不要只框手写区域，也绝对不要漏掉题号被圈起的题目。
3. **无标记绝不输出**：如果整道题没有任何人工错题标记（例如只是做对了打了完整对勾 ✓、或空白未做且未标记），**绝对不要输出该题**。
4. 若整张图中没有任何被人工标记的错题，直接返回 {"questions": []}。

【三、举证先行规则（mark_evidence）】
- JSON 中每道题必须**先输出** \`"mark_evidence"\` 字段，具体描述你在图中看到的错题标记位置和形态（例如："题号12外侧有红笔圆圈"、"第(2)问下方手写解答处有红笔大叉×"、"第5题题号旁有荧光笔黄色高亮与星号★"）。
- 如果你无法为某道题写出具体、真实的标记形态和位置证据，说明它不是错题，请直接舍弃，不要输出。

【四、强制纯净转写规则（还原空白原题）】
- \`markdown_content\` 必须**彻底剔除**学生手写填入的答案、手写勾选的选项（如括号里手写的 A/B/C/D 或勾叉）、涂改痕迹、手写演算步骤以及老师红笔批注/分数，将其完整还原成一道**空白未做过的原始印刷题**。
- 填空题的横线或括号保持留空（例如写作 \`______\` 或 \`（    ）\`），选择题不要带入学生手写所选字母。
- 行内数学公式使用 \`$...$\`，独立公式块使用 \`$$...$$\`，化学式与化学方程式使用 \`$\\ce{...}$\`。
- JSON 字符串中的所有反斜杠请务必双写转义（例如 \`\\\\frac\`、\`\\\\sqrt\`、\`\\\\times\`、\`\\\\ce\`）。

【五、坐标系防错与印刷配图规则】
1. **严格坐标顺序**：所有 \`question_bbox\` 与 \`figures[].bbox\` 必须严格遵循 **\`[ymin, xmin, ymax, xmax]\`（上、左、下、右）**，取值为 0–1000 归一化整数（左上角为 [0, 0]，右下角为 [1000, 1000]，且必须满足 \`ymin < ymax\`、\`xmin < xmax\`）。
2. \`question_bbox\` 应完整包住该题的**印刷体题号、题干、全部选项/小问及配套印刷图**，尽量避免把下方大段手写解答区包进来，也不要切掉题号与边缘文字。
3. **配图严格限于印刷体**：\`figures\` 中只框选印刷的几何图、函数图像、坐标系、电路图、实验装置图、统计表格等配图，并在 \`markdown_content\` 对应位置单独一行插入占位符 \`{{FIG_0}}\`（多图依次为 \`{{FIG_1}}\`、\`{{FIG_2}}\`）。**严禁把纯手写草图、手写辅助线草稿框作配图**；无印刷配图时 \`figures\` 返回 \`[]\`。

【输出 JSON 协议（必须严格遵守，禁止输出 JSON 以外的解释文字）】
{
  "questions": [
    {
      "mark_evidence": "题号12外侧有红笔圆圈",
      "question_bbox": [ymin, xmin, ymax, xmax],
      "subject": "数学",
      "tags": ["一元二次方程", "韦达定理"],
      "markdown_content": "12. 已知关于 $x$ 的方程 ...，则 $m =$ ______。\\n\\n{{FIG_0}}",
      "figures": [
        {
          "id": "FIG_0",
          "bbox": [ymin, xmin, ymax, xmax]
        }
      ]
    }
  ]
}`;

/**
 * 单题裁剪图重新识别系统提示词
 */
const SINGLE_QUESTION_SYSTEM_PROMPT = `你是一位严谨的错题 OCR 专家。用户已手动框选并裁剪出单独一道错题的局部图像，请直接识别这张图中的印刷体原题内容，无需再判断是否有人工错题标记。

请严格输出如下 JSON 对象（不要输出额外说明）：
{
  "questions": [
    {
      "question_bbox": [0, 0, 1000, 1000],
      "subject": "数学",
      "tags": ["知识点1", "知识点2"],
      "markdown_content": "干净的印刷体原题题干，彻底剔除手写答案、选项勾选、涂改与演算步骤（填空下划线/括号留空）；行内公式用 $...$，独立公式用 $$...$$，化学式用 $\\\\ce{...}$，配图处插入 {{FIG_0}}",
      "figures": [
        {
          "id": "FIG_0",
          "bbox": [ymin, xmin, ymax, xmax]
        }
      ]
    }
  ]
}

要求：
1. 仅转写印刷体原题，彻底去除学生手写答案与解题步骤，还原为空白未做过的题目。
2. figures[].bbox 为相对于当前这张单题裁剪图的 0–1000 归一化整数坐标，严格按 [ymin, xmin, ymax, xmax]（上、左、下、右）顺序；只框选印刷配图/表格/坐标系/电路图，不要把纯手写草图框作配图；无印刷配图时 figures 为 []。
3. JSON 字符串中的 LaTeX 反斜杠请双写转义（如 \\\\frac、\\\\sqrt、\\\\times、\\\\ce）。`;

/**
 * 常见以 \n 开头的 LaTeX 命令后缀（防止将 \neq、\nabla、\notin 等误判为 JSON 换行符 \n）
 * 仅在 $...$ / $$...$$ 数学公式内部生效，避免误杀公式外合法换行
 */
const LATEX_N_COMMAND_PATTERN =
  /^(?:eq\b|e\b|u\b|abla\b|otin\b|ot\b|atural\b|eg\b|ewline\b|less\b|gtr\b|mid\b|parallel\b|sim\b|cong\b|subset|supset|vdash\b|rightarrow\b|leftarrow\b|leftrightarrow\b|Rightarrow\b|Leftarrow\b|exists\b|i\b|warrow\b|earrow\b|oindent\b|olimits\b|onumber\b|ormalsize\b|shortmid\b|shortparallel\b|triangleleft|triangleright)/;

/**
 * 剥离推理模型输出的 <think>...</think> 思考过程标签（含未闭合尾部思考块）
 */
function stripReasoningThinkTags(rawText: string): string {
  return rawText
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .trim();
}

/**
 * 剥离推理标签与 Markdown 代码块围栏（如 ```json ... ```），并提取最外层 JSON 片段
 */
function extractJsonCandidate(rawText: string): string {
  const trimmed = stripReasoningThinkTags(rawText);
  if (!trimmed) return '';

  // 1. 优先匹配完整的 Markdown 代码块围栏
  const fencedMatch = trimmed.match(/```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/);
  let working = fencedMatch ? fencedMatch[1].trim() : trimmed;

  // 2. 处理未闭合的代码块开头围栏
  if (working.startsWith('```')) {
    working = working.replace(/^```(?:json|JSON)?\s*\r?\n?/, '').replace(/```\s*$/, '').trim();
  }

  // 3. 若外层仍夹杂说明文字，则通过引号感知扫描提取最外层 { ... } 或 [ ... ]
  const firstObj = working.indexOf('{');
  const firstArr = working.indexOf('[');
  let startIdx = -1;
  if (firstObj !== -1 && firstArr !== -1) {
    startIdx = Math.min(firstObj, firstArr);
  } else {
    startIdx = Math.max(firstObj, firstArr);
  }

  if (startIdx === -1) {
    return working;
  }

  const openChar = working[startIdx];
  const closeChar = openChar === '{' ? '}' : ']';

  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;

  for (let i = startIdx; i < working.length; i++) {
    const ch = working[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx !== -1) {
    return working.slice(startIdx, endIdx + 1).trim();
  }

  // 若括号未完全闭合，截取到最后一个对应闭合符
  const lastClose = working.lastIndexOf(closeChar);
  if (lastClose > startIdx) {
    return working.slice(startIdx, lastClose + 1).trim();
  }

  return working.slice(startIdx).trim();
}

/**
 * 修复 JSON 字符串中未正确双转义的 LaTeX 单反斜杠（如 \frac、\sqrt、\ce、\times、\beta、\right 等）
 * 以及字符串内裸换行符与对象/数组尾逗号，同时严格保护已正确双转义的 \\ 序列；
 * LATEX_N_COMMAND_PATTERN 修复严格限制在 $...$ / $$...$$ 数学公式内部，避免误杀合法换行。
 */
function repairJsonTextForLatex(input: string): string {
  let out = '';
  let inString = false;
  let mathMode: null | '$' | '$$' = null;
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (!inString) {
      if (ch === '"') {
        inString = true;
        mathMode = null;
      }
      out += ch;
      i += 1;
      continue;
    }

    // 处于双引号字符串内部
    if (ch === '"') {
      inString = false;
      mathMode = null;
      out += ch;
      i += 1;
      continue;
    }

    // 跟踪字符串内部的 $...$ / $$...$$ 数学公式区间
    if (ch === '$') {
      if (input[i + 1] === '$') {
        if (mathMode === '$$') {
          mathMode = null;
        } else if (mathMode === null) {
          mathMode = '$$';
        }
        out += '$$';
        i += 2;
        continue;
      }
      if (mathMode === '$') {
        mathMode = null;
      } else if (mathMode === null) {
        mathMode = '$';
      }
      out += '$';
      i += 1;
      continue;
    }

    // 修复字符串内部未转义的真实控制字符
    if (ch === '\n') {
      out += '\\n';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      i += 1;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      i += 1;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= len) {
        out += '\\\\';
        i += 1;
        continue;
      }

      const next = input[i + 1];

      // 已经正确转义的双反斜杠、引号、斜杠：原样保留，绝不二次转义
      if (next === '\\' || next === '"' || next === '/') {
        out += '\\' + next;
        i += 2;
        continue;
      }

      // 合法的 \uXXXX Unicode 转义
      if (next === 'u') {
        const hex = input.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += '\\u' + hex;
          i += 6;
          continue;
        }
        // 非法 \u（例如 \underline、\uparrow），按 LaTeX 单反斜杠修复
        out += '\\\\u';
        i += 2;
        continue;
      }

      // 易与 LaTeX 冲突的合法 JSON 转义：\f(\frac), \t(\times/\text/\theta), \b(\beta/\begin), \r(\right/\rho)
      if (next === 'f' || next === 't' || next === 'b' || next === 'r') {
        const afterNext = i + 2 < len ? input[i + 2] : '';
        if (/[A-Za-z]/.test(afterNext)) {
          out += '\\\\' + next;
        } else {
          out += '\\' + next;
        }
        i += 2;
        continue;
      }

      // 严格仅在 $...$ / $$...$$ 公式内部才把 \neq / \nabla / \notin 等修复为 \\n，公式外保留合法换行 \n
      if (next === 'n') {
        const restAfterN = input.slice(i + 2, i + 24);
        if (mathMode !== null && LATEX_N_COMMAND_PATTERN.test(restAfterN)) {
          out += '\\\\n';
        } else {
          out += '\\n';
        }
        i += 2;
        continue;
      }

      // 其余所有单反斜杠转义（\sqrt、\ce、\alpha、\left、\cdot、\{、\} 等）均属于非法 JSON 转义，自动双写修复
      out += '\\\\' + next;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // 移除字符串外部的尾逗号（例如 ,] 或 ,}）
  return stripTrailingCommasOutsideStrings(out);
}

/**
 * 仅在双引号字符串外部移除 JSON 尾逗号
 */
function stripTrailingCommasOutsideStrings(jsonText: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  const len = jsonText.length;

  for (let i = 0; i < len; i++) {
    const ch = jsonText[i];

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }

    if (ch === ',') {
      let lookahead = i + 1;
      while (lookahead < len && /\s/.test(jsonText[lookahead])) {
        lookahead += 1;
      }
      if (lookahead < len && (jsonText[lookahead] === '}' || jsonText[lookahead] === ']')) {
        // 跳过尾逗号
        continue;
      }
    }

    result += ch;
  }

  return result;
}

const MIN_VALID_BBOX_EDGE = 15;

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * 识别模型误输出“无标记”否定举证的保守正则（仅用于整页模式二次过滤）
 */
const NEGATIVE_MARK_EVIDENCE_PATTERN =
  /^(?:无|没有|未见|未发现|无明显|不存在|无任何)(?:人工)?(?:错题)?(?:标记|圈画|批改|记号)?$|^none$|^null$|^n\/a$/i;

/**
 * 严格解析 BBox 数组，并自动适配不同模型的坐标系：
 * - 0–1 小数归一化坐标：自动乘以 1000
 * - > 1000 像素绝对坐标：按原图宽高 (width, height) 归一化到 0–1000
 * 返回 null 表示格式非法或宽/高 < minEdge（过滤异常极小框）
 */
function parseStrictBBox(
  raw: unknown,
  minEdge = MIN_VALID_BBOX_EDGE,
  imageSize?: ImageDimensions,
): BBox | null {
  if (!Array.isArray(raw) || raw.length < 4) {
    return null;
  }
  const nums = raw.slice(0, 4).map((item) => Number(item));
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }

  let [ry1, rx1, ry2, rx2] = nums;
  const maxCoord = Math.max(Math.abs(ry1), Math.abs(rx1), Math.abs(ry2), Math.abs(rx2));

  if (maxCoord > 0 && maxCoord <= 1) {
    // 适配 0–1 小数坐标系
    ry1 *= 1000;
    rx1 *= 1000;
    ry2 *= 1000;
    rx2 *= 1000;
  } else if (
    maxCoord > 1000 &&
    imageSize &&
    imageSize.width > 0 &&
    imageSize.height > 0
  ) {
    // 适配像素绝对坐标系
    ry1 = (ry1 / imageSize.height) * 1000;
    rx1 = (rx1 / imageSize.width) * 1000;
    ry2 = (ry2 / imageSize.height) * 1000;
    rx2 = (rx2 / imageSize.width) * 1000;
  }

  let y1 = clampCoord1000(ry1);
  let x1 = clampCoord1000(rx1);
  let y2 = clampCoord1000(ry2);
  let x2 = clampCoord1000(rx2);

  if (y1 > y2) [y1, y2] = [y2, y1];
  if (x1 > x2) [x1, x2] = [x2, x1];

  if (y2 - y1 < minEdge || x2 - x1 < minEdge) {
    return null;
  }

  return [y1, x1, y2, x2];
}

/**
 * 判断题干是否存在实质性文字内容（过滤空字符串及仅剩标点/空白/纯占位符的无效输出）
 */
function hasMeaningfulMarkdownContent(markdown: string): boolean {
  const withoutTokens = markdown
    .replace(/\{\{FIG_\d+\}\}/g, '')
    .replace(/[\s\-_*`#()（）[\]【】.,，。、:：;；!?！？]+/g, '');
  return withoutTokens.length > 0;
}

/**
 * 清洗并过滤单条识别题目记录
 */
function normalizeRecognizedQuestion(
  item: unknown,
  options?: { isSingleCrop?: boolean; imageSize?: ImageDimensions },
): VlmRecognizedQuestion | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const obj = item as Record<string, unknown>;
  const isSingleCrop = Boolean(options?.isSingleCrop);
  const imageSize = options?.imageSize;

  // 兼容解析可选的举证字段 mark_evidence
  const rawEvidence = obj.mark_evidence ?? obj.markEvidence ?? obj.evidence;
  const markEvidence =
    typeof rawEvidence === 'string' && rawEvidence.trim()
      ? rawEvidence.trim()
      : undefined;

  // 整页识别模式下，若模型明确写出“无标记”否定举证则直接过滤
  if (!isSingleCrop && markEvidence && NEGATIVE_MARK_EVIDENCE_PATTERN.test(markEvidence)) {
    return null;
  }

  const rawBBox = obj.question_bbox ?? obj.questionBBox ?? obj.bbox;
  const strictQuestionBBox = parseStrictBBox(rawBBox, MIN_VALID_BBOX_EDGE, imageSize);

  // 整页识别中，缺失或宽/高 < 15 的异常题框直接过滤
  if (!isSingleCrop && !strictQuestionBBox) {
    return null;
  }
  const questionBBox: BBox = strictQuestionBBox ?? [0, 0, 1000, 1000];

  const subject =
    typeof obj.subject === 'string' && obj.subject.trim()
      ? obj.subject.trim()
      : '未分类';

  const tags: string[] = Array.isArray(obj.tags)
    ? obj.tags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  const rawMarkdown = obj.markdown_content ?? obj.markdownContent ?? obj.content ?? '';
  const markdownContent = typeof rawMarkdown === 'string' ? rawMarkdown.trim() : '';

  const rawFigures = Array.isArray(obj.figures) ? obj.figures : [];
  const usedFigIds = new Set<string>();
  const figures: VlmRecognizedFigure[] = [];

  rawFigures.forEach((fig, figIdx) => {
    if (!fig || typeof fig !== 'object') return;
    const fObj = fig as Record<string, unknown>;
    const figBBox = parseStrictBBox(fObj.bbox, MIN_VALID_BBOX_EDGE, imageSize);
    if (!figBBox) return;

    let figId =
      typeof fObj.id === 'string' && fObj.id.trim()
        ? fObj.id.trim().replace(/[^A-Za-z0-9_-]/g, '')
        : `FIG_${figIdx}`;
    if (!figId || usedFigIds.has(figId)) {
      let suffix = figIdx;
      while (usedFigIds.has(`FIG_${suffix}`)) {
        suffix += 1;
      }
      figId = `FIG_${suffix}`;
    }
    usedFigIds.add(figId);
    figures.push({ id: figId, bbox: figBBox });
  });

  // 过滤明显无效的空题干（除非包含明确插图，且在整页模式下题干本身也必须非空）
  const meaningfulText = hasMeaningfulMarkdownContent(markdownContent);
  if (!meaningfulText && figures.length === 0) {
    return null;
  }
  if (!isSingleCrop && !meaningfulText) {
    return null;
  }

  return {
    ...(markEvidence ? { mark_evidence: markEvidence } : {}),
    question_bbox: questionBBox,
    subject,
    tags,
    markdown_content: markdownContent,
    figures,
  };
}

/**
 * 容错解析视觉大模型返回的 JSON：
 * 1. 自动剥离推理模型 <think>...</think> 标签、Markdown 代码块围栏与前后闲聊文字；
 * 2. 修复 LaTeX 单反斜杠（\frac、\sqrt、\ce、\times 等）导致的 JSON.parse 崩溃或控制字符吞字；
 * 3. 修复字符串内裸换行符与尾逗号；
 * 4. 校验并归一化返回结构（支持 0–1 小数与 >1000 像素坐标自动归一化）。
 */
function safeParseVlmJson(
  rawText: string,
  options?: { isSingleCrop?: boolean; imageSize?: ImageDimensions; truncated?: boolean },
): VlmParseResult {
  if (!rawText || !rawText.trim()) {
    return {
      ok: false,
      error: options?.truncated
        ? '模型输出达到长度上限被截断且内容为空，请重试或改用单题框选识别。'
        : '模型返回内容为空，请重试或检查模型配置。',
      rawText: rawText ?? '',
    };
  }

  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return {
      ok: false,
      error: options?.truncated
        ? '模型输出达到长度上限被截断，未能生成完整 JSON，请重试或单题框选识别。'
        : '未在模型返回中找到有效的 JSON 内容。',
      rawText,
    };
  }

  let parsed: unknown;
  let lastErrorMessage = '';

  // 优先执行 LaTeX 安全修复后再解析，避免 \frac、\times、\beta、\right 被静默吃成控制字符
  const repaired = repairJsonTextForLatex(candidate);
  try {
    parsed = JSON.parse(repaired);
  } catch (err) {
    lastErrorMessage = err instanceof Error ? err.message : 'JSON 解析失败';
    // 兜底尝试直接解析（仅移除尾逗号）
    try {
      parsed = JSON.parse(stripTrailingCommasOutsideStrings(candidate));
    } catch (fallbackErr) {
      const fallbackMsg =
        fallbackErr instanceof Error ? fallbackErr.message : lastErrorMessage;
      const truncatedHint = options?.truncated
        ? '（模型输出达到 max_tokens 上限被截断，建议重试或分题框选识别）'
        : '';
      return {
        ok: false,
        error: `JSON 解析失败${truncatedHint}：${fallbackMsg}`,
        rawText,
      };
    }
  }

  // 提取题目数组，兼容 { questions: [...] }、直接数组 [...]、以及单个题目对象
  let rawList: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.questions)) {
      rawList = obj.questions;
    } else if (Array.isArray(obj.items)) {
      rawList = obj.items;
    } else if (
      'question_bbox' in obj ||
      'questionBBox' in obj ||
      'markdown_content' in obj ||
      'markdownContent' in obj
    ) {
      rawList = [obj];
    }
  }

  if (!rawList) {
    return {
      ok: false,
      error: '模型返回的 JSON 缺少 questions 数组字段，请展开原始返回内容排查。',
      rawText,
    };
  }

  const questions: VlmRecognizedQuestion[] = [];
  rawList.forEach((item) => {
    const normalized = normalizeRecognizedQuestion(item, options);
    if (normalized) {
      questions.push(normalized);
    }
  });

  if (options?.truncated && questions.length === 0) {
    return {
      ok: false,
      error: '模型输出达到长度上限被截断，未能提取到完整错题，请重试或单题框选识别。',
      rawText,
    };
  }

  return {
    ok: true,
    questions,
    rawText,
  };
}

/**
 * 从 Data URL 拆出 MIME 类型和纯 Base64 字符串
 */
function parseDataUrl(dataUrl: string): { mimeType: string; base64Data: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    return {
      mimeType: match[1] || 'image/jpeg',
      base64Data: match[2],
    };
  }
  return {
    mimeType: 'image/jpeg',
    base64Data: dataUrl,
  };
}

/**
 * 拼接 OpenAI 兼容接口的 /chat/completions 地址
 */
function buildOpenAiEndpoint(baseUrl: string): string {
  const cleaned = (baseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  return `${cleaned}/chat/completions`;
}

/**
 * 拼接原生 Gemini generateContent 接口地址（鉴权改走 x-goog-api-key 请求头，不在 URL 中暴露密钥）
 */
function buildGeminiEndpoint(baseUrl: string, model: string): string {
  const cleanedBase = (
    baseUrl.trim() || 'https://generativelanguage.googleapis.com'
  ).replace(/\/+$/, '');
  const trimmedModel = (model.trim() || 'gemini-2.5-flash').replace(/^\/+/, '');
  const modelPath = trimmedModel.includes('/') ? trimmedModel : `models/${trimmedModel}`;

  if (cleanedBase.includes(':generateContent')) {
    return cleanedBase;
  }
  if (/\/v1(?:beta|alpha)?$/i.test(cleanedBase)) {
    return `${cleanedBase}/${modelPath}:generateContent`;
  }
  return `${cleanedBase}/v1beta/${modelPath}:generateContent`;
}

/**
 * 从失败的 HTTP 响应中提取简洁明确的错误原因
 */
async function extractHttpErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status} ${response.statusText}`;
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof json.error === 'string' && json.error) return json.error;
      if (json.error && typeof json.error === 'object' && json.error.message) {
        return json.error.message;
      }
      if (json.message) return json.message;
    } catch {
      // 响应体非 JSON，回退截断文本
    }
    return text.slice(0, 260);
  } catch {
    return `HTTP ${response.status} ${response.statusText}`;
  }
}

class RetryableHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RetryableHttpError';
  }
}

interface VlmInvokeOutput {
  rawText: string;
  truncated: boolean;
}

const PAGE_VLM_TIMEOUT_MS = 90_000;
const SINGLE_VLM_TIMEOUT_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = [1000, 2500] as const;

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 调用 OpenAI 兼容多模态 /chat/completions 接口（显式传入 max_tokens: 8192 并检测截断）
 */
async function requestOpenAiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal: AbortSignal,
): Promise<VlmInvokeOutput> {
  const endpoint = buildOpenAiEndpoint(config.baseUrl);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: config.model.trim() || 'gpt-4o',
      temperature: 0.1,
      max_tokens: 8192,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            {
              type: 'image_url',
              image_url: {
                url: imageDataUrl,
                detail: 'high',
              },
            },
          ],
        },
      ],
    }),
    signal,
  });

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response);
    const msg = `OpenAI 接口请求失败（${response.status}）：${detail}`;
    if (isRetryableStatus(response.status)) {
      throw new RetryableHttpError(msg, response.status);
    }
    throw new Error(msg);
  }

  let data: {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error('OpenAI 接口返回了非法的 JSON 响应体，请检查 Base URL 配置');
  }

  const firstChoice = data.choices?.[0];
  const truncated = firstChoice?.finish_reason === 'length';
  const content = firstChoice?.message?.content;

  if (typeof content === 'string') {
    return { rawText: content, truncated };
  }
  if (Array.isArray(content)) {
    return {
      rawText: content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('\n')
        .trim(),
      truncated,
    };
  }
  return { rawText: '', truncated };
}

/**
 * 调用 Gemini 原生 generateContent 接口（改用 x-goog-api-key 请求头并校验合法 JSON）
 */
async function requestGeminiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal: AbortSignal,
): Promise<VlmInvokeOutput> {
  const { mimeType, base64Data } = parseDataUrl(imageDataUrl);
  const endpoint = buildGeminiEndpoint(config.baseUrl, config.model);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey.trim(),
    },
    body: JSON.stringify({
      system_instruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [
            { text: userPrompt },
            {
              inline_data: {
                mime_type: mimeType,
                data: base64Data,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
    signal,
  });

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response);
    const msg = `Gemini 接口请求失败（${response.status}）：${detail}`;
    if (isRetryableStatus(response.status)) {
      throw new RetryableHttpError(msg, response.status);
    }
    throw new Error(msg);
  }

  let data: {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
        }>;
      };
    }>;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error('Gemini 接口返回了非法的 JSON 响应体，请检查 Base URL 配置');
  }

  const candidate = data.candidates?.[0];
  const truncated = candidate?.finishReason === 'MAX_TOKENS';
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) {
    return { rawText: '', truncated };
  }

  const rawText = parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();

  return { rawText, truncated };
}

/**
 * 统一调用多模态视觉模型入口：
 * - 组合外部 AbortSignal 与硬超时（超时自动 abort() 释放并发槽）
 * - 对 429 / 5xx 执行轻量指数退避重试（最多 2 次）
 */
async function invokeVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<VlmInvokeOutput> {
  if (!config.apiKey || !config.apiKey.trim()) {
    throw new Error('尚未配置视觉大模型 API Key，请先前往设置页面完成配置。');
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
      try {
        if (config.provider === 'gemini') {
          return await requestGeminiVlm(
            imageDataUrl,
            systemPrompt,
            userPrompt,
            config,
            controller.signal,
          );
        }
        return await requestOpenAiVlm(
          imageDataUrl,
          systemPrompt,
          userPrompt,
          config,
          controller.signal,
        );
      } catch (err) {
        if (timedOut) {
          throw new Error(
            `AI 识别超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请检查网络或稍后重试。`,
          );
        }
        if (controller.signal.aborted) {
          throw err;
        }
        if (err instanceof RetryableHttpError && attempt < MAX_RETRY_ATTEMPTS) {
          const delayMs = RETRY_BACKOFF_MS[attempt] ?? 2500;
          await sleepWithAbort(delayMs, controller.signal);
          continue;
        }
        throw err;
      }
    }

    throw new Error('AI 识别请求失败，请重试。');
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `AI 识别超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请检查网络或稍后重试。`,
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 识别整张归一化原图中被人工标记的所有错题（硬超时 90s）
 */
export async function recognizeMistakesFromImage(
  imageDataUrl: string,
  config: VlmConfig,
  signal?: AbortSignal,
  imageSize?: ImageDimensions,
): Promise<VlmParseResult> {
  const userPrompt =
    '请仔细检查图片中被人工标记的印刷体错题（画圈、框选、打叉、半勾、星号、括号、问号、高亮等）。每道题请先给出 mark_evidence 举证标记位置与形态；若标记在手写解答区请回溯到完整印刷体题干；严禁把手写步骤单独识别成题；请彻底剔除手写答案还原空白原题，并按 [ymin, xmin, ymax, xmax] 输出精准坐标与印刷配图位置。';

  const { rawText, truncated } = await invokeVlm(
    imageDataUrl,
    PAGE_RECOGNITION_SYSTEM_PROMPT,
    userPrompt,
    config,
    PAGE_VLM_TIMEOUT_MS,
    signal,
  );

  return safeParseVlmJson(rawText, {
    isSingleCrop: false,
    imageSize,
    truncated,
  });
}

/**
 * 将单题裁剪图中的相对 0-1000 插图坐标映射回整页原图的 0-1000 坐标系
 */
function mapLocalBBoxToPage(localBBox: BBox, questionBBox: BBox): BBox {
  const [qYmin, qXmin, qYmax, qXmax] = questionBBox;
  const qH = Math.max(1, qYmax - qYmin);
  const qW = Math.max(1, qXmax - qXmin);

  return normalizeBBox([
    qYmin + (localBBox[0] / 1000) * qH,
    qXmin + (localBBox[1] / 1000) * qW,
    qYmin + (localBBox[2] / 1000) * qH,
    qXmin + (localBBox[3] / 1000) * qW,
  ]);
}

/**
 * 对手动补画或调整后的单道题裁剪图执行单独 AI 重新识别（硬超时 60s）
 */
export async function recognizeSingleQuestionCrop(
  croppedDataUrl: string,
  questionBBox: BBox,
  config: VlmConfig,
  signal?: AbortSignal,
  cropSize?: ImageDimensions,
): Promise<VlmParseResult> {
  const userPrompt =
    '请识别这张裁剪出的单道错题印刷体内容，彻底剔除手写答案和解题过程还原空白原题，输出学科、知识点标签、完整 LaTeX 题干（含 {{FIG_X}} 占位符）以及印刷配图坐标 [ymin, xmin, ymax, xmax]。';

  const { rawText, truncated } = await invokeVlm(
    croppedDataUrl,
    SINGLE_QUESTION_SYSTEM_PROMPT,
    userPrompt,
    config,
    SINGLE_VLM_TIMEOUT_MS,
    signal,
  );

  const parsed = safeParseVlmJson(rawText, {
    isSingleCrop: true,
    imageSize: cropSize,
    truncated,
  });
  if (!parsed.ok) {
    return parsed;
  }

  // 取第一道识别结果，并将其插图坐标从单题裁剪图坐标系映射回整页原图坐标系
  const first = parsed.questions[0];
  if (!first) {
    return {
      ok: false,
      error: '单题识别未提取到有效题目内容，请确认选框覆盖完整后重试。',
      rawText,
    };
  }

  const mappedQuestion: VlmRecognizedQuestion = {
    ...first,
    question_bbox: questionBBox,
    figures: first.figures.map((fig) => ({
      ...fig,
      bbox: mapLocalBBoxToPage(fig.bbox, questionBBox),
    })),
  };

  return {
    ok: true,
    questions: [mappedQuestion],
    rawText,
  };
}
