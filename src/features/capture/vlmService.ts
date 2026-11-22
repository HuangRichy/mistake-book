import type { BBox, VlmConfig } from '../../types/schema';
import { clampCoord1000, normalizeBBox } from './types';

/**
 * VLM 返回的单张插图结构
 */
export interface VlmRecognizedFigure {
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
 */
const LATEX_N_COMMAND_PATTERN =
  /^(?:eq\b|e\b|u\b|abla\b|otin\b|ot\b|atural\b|eg\b|ewline\b|less\b|gtr\b|mid\b|parallel\b|sim\b|cong\b|subset|supset|vdash\b|rightarrow\b|leftarrow\b|leftrightarrow\b|Rightarrow\b|Leftarrow\b|exists\b|i\b|warrow\b|earrow\b|oindent\b|olimits\b|onumber\b|ormalsize\b|shortmid\b|shortparallel\b|triangleleft|triangleright)/;

/**
 * 剥离 Markdown 代码块围栏（如 ```json ... ```），并提取最外层 JSON 片段
 */
function extractJsonCandidate(rawText: string): string {
  const trimmed = rawText.trim();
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
 * 以及字符串内裸换行符与对象/数组尾逗号，同时严格保护已正确双转义的 \\ 序列
 */
function repairJsonTextForLatex(input: string): string {
  let out = '';
  let inString = false;
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (!inString) {
      if (ch === '"') {
        inString = true;
      }
      out += ch;
      i += 1;
      continue;
    }

    // 处于双引号字符串内部
    if (ch === '"') {
      inString = false;
      out += ch;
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

      // 区分正常 JSON 换行 \n 与 LaTeX 的 \neq、\nabla、\notin 等命令
      if (next === 'n') {
        const restAfterN = input.slice(i + 2, i + 24);
        if (LATEX_N_COMMAND_PATTERN.test(restAfterN)) {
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

/**
 * 识别模型误输出“无标记”否定举证的保守正则（仅用于整页模式二次过滤）
 */
const NEGATIVE_MARK_EVIDENCE_PATTERN =
  /^(?:无|没有|未见|未发现|无明显|不存在|无任何)(?:人工)?(?:错题)?(?:标记|圈画|批改|记号)?$|^none$|^null$|^n\/a$/i;

/**
 * 严格解析 BBox 数组：返回 null 表示格式非法或宽/高 < minEdge（过滤异常极小框）
 */
function parseStrictBBox(raw: unknown, minEdge = MIN_VALID_BBOX_EDGE): BBox | null {
  if (!Array.isArray(raw) || raw.length < 4) {
    return null;
  }
  const nums = raw.slice(0, 4).map((item) => Number(item));
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }

  let y1 = clampCoord1000(nums[0]);
  let x1 = clampCoord1000(nums[1]);
  let y2 = clampCoord1000(nums[2]);
  let x2 = clampCoord1000(nums[3]);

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
  options?: { isSingleCrop?: boolean },
): VlmRecognizedQuestion | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const obj = item as Record<string, unknown>;
  const isSingleCrop = Boolean(options?.isSingleCrop);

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
  const strictQuestionBBox = parseStrictBBox(rawBBox, MIN_VALID_BBOX_EDGE);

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
    const figBBox = parseStrictBBox(fObj.bbox, MIN_VALID_BBOX_EDGE);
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
 * 1. 自动剥离 Markdown 代码块围栏与前后闲聊文字；
 * 2. 修复 LaTeX 单反斜杠（\frac、\sqrt、\ce、\times 等）导致的 JSON.parse 崩溃或控制字符吞字；
 * 3. 修复字符串内裸换行符与尾逗号；
 * 4. 校验并归一化返回结构，过滤空题干与宽/高 < 15 的异常极小框。
 */
export function safeParseVlmJson(
  rawText: string,
  options?: { isSingleCrop?: boolean },
): VlmParseResult {
  if (!rawText || !rawText.trim()) {
    return {
      ok: false,
      error: '模型返回内容为空，请重试或检查模型配置。',
      rawText: rawText ?? '',
    };
  }

  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return {
      ok: false,
      error: '未在模型返回中找到有效的 JSON 内容。',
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
      return {
        ok: false,
        error: `JSON 解析失败：${fallbackMsg}`,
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
 * 拼接原生 Gemini generateContent 接口地址
 */
function buildGeminiEndpoint(baseUrl: string, model: string, apiKey: string): string {
  const cleanedBase = (
    baseUrl.trim() || 'https://generativelanguage.googleapis.com'
  ).replace(/\/+$/, '');
  const trimmedModel = (model.trim() || 'gemini-2.5-flash').replace(/^\/+/, '');
  const modelPath = trimmedModel.includes('/') ? trimmedModel : `models/${trimmedModel}`;

  let endpoint: string;
  if (cleanedBase.includes(':generateContent')) {
    endpoint = cleanedBase;
  } else if (/\/v1(?:beta|alpha)?$/i.test(cleanedBase)) {
    endpoint = `${cleanedBase}/${modelPath}:generateContent`;
  } else {
    endpoint = `${cleanedBase}/v1beta/${modelPath}:generateContent`;
  }

  if (!/[?&]key=/.test(endpoint)) {
    const sep = endpoint.includes('?') ? '&' : '?';
    endpoint = `${endpoint}${sep}key=${encodeURIComponent(apiKey.trim())}`;
  }
  return endpoint;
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

/**
 * 调用 OpenAI 兼容多模态 /chat/completions 接口
 */
async function requestOpenAiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal?: AbortSignal,
): Promise<string> {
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
    throw new Error(`OpenAI 接口请求失败（${response.status}）：${detail}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
      .trim();
  }
  return '';
}

/**
 * 调用 Gemini 原生 generateContent 接口（使用 inline_data）
 */
async function requestGeminiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal?: AbortSignal,
): Promise<string> {
  const { mimeType, base64Data } = parseDataUrl(imageDataUrl);
  const endpoint = buildGeminiEndpoint(config.baseUrl, config.model, config.apiKey);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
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
    throw new Error(`Gemini 接口请求失败（${response.status}）：${detail}`);
  }

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
        }>;
      };
    }>;
  };

  const parts = data.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return '';
  }

  return parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();
}

/**
 * 统一调用多模态视觉模型入口
 */
async function invokeVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal?: AbortSignal,
): Promise<string> {
  if (!config.apiKey || !config.apiKey.trim()) {
    throw new Error('尚未配置视觉大模型 API Key，请先前往设置页面完成配置。');
  }

  if (config.provider === 'gemini') {
    return requestGeminiVlm(imageDataUrl, systemPrompt, userPrompt, config, signal);
  }
  return requestOpenAiVlm(imageDataUrl, systemPrompt, userPrompt, config, signal);
}

/**
 * 识别整张归一化原图中被人工标记的所有错题
 */
export async function recognizeMistakesFromImage(
  imageDataUrl: string,
  config: VlmConfig,
  signal?: AbortSignal,
): Promise<VlmParseResult> {
  const userPrompt =
    '请仔细检查图片中被人工标记的印刷体错题（画圈、框选、打叉、半勾、星号、括号、问号、高亮等）。每道题请先给出 mark_evidence 举证标记位置与形态；若标记在手写解答区请回溯到完整印刷体题干；严禁把手写步骤单独识别成题；请彻底剔除手写答案还原空白原题，并按 [ymin, xmin, ymax, xmax] 输出精准坐标与印刷配图位置。';

  const rawText = await invokeVlm(
    imageDataUrl,
    PAGE_RECOGNITION_SYSTEM_PROMPT,
    userPrompt,
    config,
    signal,
  );

  return safeParseVlmJson(rawText, { isSingleCrop: false });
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
 * 对手动补画或调整后的单道题裁剪图执行单独 AI 重新识别
 */
export async function recognizeSingleQuestionCrop(
  croppedDataUrl: string,
  questionBBox: BBox,
  config: VlmConfig,
  signal?: AbortSignal,
): Promise<VlmParseResult> {
  const userPrompt =
    '请识别这张裁剪出的单道错题印刷体内容，彻底剔除手写答案和解题过程还原空白原题，输出学科、知识点标签、完整 LaTeX 题干（含 {{FIG_X}} 占位符）以及印刷配图坐标 [ymin, xmin, ymax, xmax]。';

  const rawText = await invokeVlm(
    croppedDataUrl,
    SINGLE_QUESTION_SYSTEM_PROMPT,
    userPrompt,
    config,
    signal,
  );

  const parsed = safeParseVlmJson(rawText, { isSingleCrop: true });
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
