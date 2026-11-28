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
 * VLM 返回的单道题目结构（与提示词 JSON 协议对齐；坐标经解析后统一映射为内部 BBox [ymin, xmin, ymax, xmax]）
 */
export interface VlmRecognizedQuestion {
  is_marked: boolean;
  mark_reason?: string;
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
 * 整页试卷/作业全题识别与标记检测系统提示词
 */
const PAGE_RECOGNITION_SYSTEM_PROMPT = `你是一位极其严谨的中小学理科与全科试卷 OCR 与版面分析专家。你的任务是从用户拍摄的试卷、作业或练习册图片中，**按阅读顺序识别并框出页面上所有完整的印刷体题目**（不要跳过未画圈的题），同时准确判断每道题是否存在人工错题标记。

【一、全页识别与边界规则（严禁误抓手写区）】
1. **识别页面上所有完整印刷体题目**：按从上到下、从左到右（双栏先左栏后右栏）的阅读顺序，提取每一道完整的印刷体题目（题号、题干、选项、各小问及印刷配图），不要遗漏未标记的干净题目。
2. **严禁把手写区域单独当成一道题**：绝对禁止将学生手写的解题步骤、计算草稿、验算过程、答案填写区、老师批改评语/扣分栏单独输出为一道题。
3. 若整张图中没有任何印刷体题目，返回 {"questions": []}。

【二、逐题人工错题标记判定（is_marked & mark_reason）】
1. 有效的人工错题标记包括但不限于：画圈、矩形框选、打叉（×）、红笔/蓝笔批改错号、半勾/半对、星号（★/*）、括号括起、问号（?）、题号旁重点记号、荧光笔高亮、重点下划线或红笔批注等。
2. **标记回溯原则**：若标记画在题号外侧、选项旁、填空处或该题下方的手写解答区，应将该题判定为 \`"is_marked": true\`，且 \`question_bbox\` 仍框选完整的印刷体题干。
3. 若某道题干净无任何错题标记（或仅做了完整对勾 ✓），输出 \`"is_marked": false\` 且 \`"mark_reason": ""\`。
4. 若 \`"is_marked": true\`，在 \`"mark_reason"\` 中用一句简短中文描述看到的标记形态与位置（例如："题号12外侧有红笔圆圈"、"第(2)问下方手写区有红笔打叉×"）。

【三、纯净转写空白原题（禁止生成长篇解析）】
- \`markdown_content\` 必须**彻底剔除**学生手写答案、手写勾选选项、涂改痕迹、演算步骤与老师批注，还原为**空白未做过的原始印刷体题干**（填空横线写作 \`______\`，选择括号留空）。
- **切勿在录题阶段生成解答、答案或长篇解析**，保持题干与公式精简准确，防止触发输出长度截断。
- 行内数学公式使用 \`$...$\`，独立公式块使用 \`$$...$$\`，化学式与方程式使用 \`$\\ce{...}$\`；JSON 字符串中的反斜杠请务必双写转义（例如 \`\\\\frac\`、\`\\\\sqrt\`、\`\\\\times\`、\`\\\\ce\`）。

【四、统一坐标规范（务必严格遵守 0–1000 归一化 [xmin, ymin, xmax, ymax]）】
1. **坐标范围与顺序**：所有 \`question_bbox\` 与 \`figures[].bbox\` 必须严格使用 **\`0\` 到 \`1000\` 的整数归一化坐标**，顺序严格为 **\`[xmin, ymin, xmax, ymax]\`（左、上、右、下）**：
   - 图像左上角为 \`(0, 0)\`，右下角为 \`(1000, 1000)\`；
   - \`xmin\` 与 \`xmax\` 为水平方向（横向）坐标，满足 \`0 <= xmin < xmax <= 1000\`；
   - \`ymin\` 与 \`ymax\` 为垂直方向（纵向）坐标，满足 \`0 <= ymin < ymax <= 1000\`；
   - **禁止**输出绝对像素坐标，**禁止**颠倒 X/Y 顺序。
2. \`question_bbox\` 应紧贴并完整包住该题的印刷体题号、题干、全部选项/小问及配套印刷图，尽量不要包进下方大段手写草稿，也不要切掉题号与边缘文字。
3. **印刷配图**：\`figures\` 仅框选印刷的几何图、函数图像、坐标系、电路图、实验装置图、统计表格等，并在 \`markdown_content\` 对应位置单独一行插入 \`{{FIG_0}}\`（多图依次 \`{{FIG_1}}\`）；严禁把纯手写草图框作配图；无印刷配图时返回 \`[]\`。

【输出 JSON 协议（仅输出纯 JSON，禁止输出 JSON 以外的解释文字）】
{
  "questions": [
    {
      "is_marked": true,
      "mark_reason": "题号12外侧有红笔圆圈",
      "question_bbox": [xmin, ymin, xmax, ymax],
      "subject": "数学",
      "tags": ["一元二次方程", "韦达定理"],
      "markdown_content": "12. 已知关于 $x$ 的方程 ...，则 $m =$ ______。\\n\\n{{FIG_0}}",
      "figures": [
        {
          "id": "FIG_0",
          "bbox": [xmin, ymin, xmax, ymax]
        }
      ]
    }
  ]
}`;

/**
 * 单题裁剪图重新识别系统提示词
 */
const SINGLE_QUESTION_SYSTEM_PROMPT = `你是一位严谨的错题 OCR 专家。用户已手动框选并裁剪出单独一道错题的局部图像，请直接识别这张图中的印刷体原题内容。

请严格输出如下 JSON 对象（不要输出额外说明，不要生成解题解析）：
{
  "questions": [
    {
      "is_marked": true,
      "mark_reason": "",
      "question_bbox": [0, 0, 1000, 1000],
      "subject": "数学",
      "tags": ["知识点1", "知识点2"],
      "markdown_content": "干净的印刷体原题题干，彻底剔除手写答案、选项勾选、涂改与演算步骤（填空下划线/括号留空）；行内公式用 $...$，独立公式用 $$...$$，化学式用 $\\\\ce{...}$，配图处插入 {{FIG_0}}",
      "figures": [
        {
          "id": "FIG_0",
          "bbox": [xmin, ymin, xmax, ymax]
        }
      ]
    }
  ]
}

要求：
1. 仅转写印刷体原题，彻底去除学生手写答案与解题步骤，还原为空白未做过的题目，不要编造解析。
2. figures[].bbox 为相对于当前单题裁剪图的 0–1000 整数归一化坐标，严格按 [xmin, ymin, xmax, ymax]（左、上、右、下）顺序，禁止使用绝对像素坐标；只框选印刷配图/表格/坐标系/电路图，无印刷配图时 figures 为 []。
3. JSON 字符串中的 LaTeX 反斜杠请双写转义（如 \\\\frac、\\\\sqrt、\\\\times、\\\\ce）。`;

/**
 * 常见以 \n 开头的 LaTeX 命令后缀（防止将 \neq、\nabla、\notin 等误判为 JSON 换行符 \n）
 * 仅在 $...$ / $$...$$ 数学公式内部生效，避免误杀公式外合法换行
 */
const LATEX_N_COMMAND_PATTERN =
  /^(?:eq\b|e\b|u\b|abla\b|otin\b|ot\b|atural\b|eg\b|ewline\b|less\b|gtr\b|mid\b|parallel\b|sim\b|cong\b|subset|supset|vdash\b|rightarrow\b|leftarrow\b|leftrightarrow\b|Rightarrow\b|Leftarrow\b|exists\b|i\b|warrow\b|earrow\b|oindent\b|olimits\b|onumber\b|ormalsize\b|shortmid\b|shortparallel\b|triangleleft|triangleright)/;

/**
 * 紧跟在 $$ 后的单字母 \n 短命令（如 $$\ne / $$\nu / $$\ni 极易与「独立公式块开头的换行 + 变量 e/u/i」冲突）
 */
const LATEX_N_SHORT_COMMAND_PATTERN = /^(?:e\b|u\b|i\b)/;

/**
 * \f / \t / \b / \r 显式 LaTeX 命令白名单（数学区外仅对明确命令修复，避免误伤普通文本中的制表符或回车）
 */
const LATEX_F_COMMAND_PATTERN = /^(?:rac\b|orall\b|lat\b|rown\b|box\b)/;
const LATEX_T_COMMAND_PATTERN =
  /^(?:imes\b|ext(?:bf|it|rm|tt|sf|sc|normal)?\b|heta\b|an(?:h)?\b|o\b|au\b|riangle(?:down|left|right)?\b|op\b|ilde\b|frac\b|herefore\b|hick(?:approx|sim)\b|iny\b|binom\b)/;
const LATEX_B_COMMAND_PATTERN =
  /^(?:eta\b|egin\b|ar\b|inom\b|mod\b|ot\b|ullet\b|oldsymbol\b|ig(?:g|l|r|m|gl|gr|gm|circ|cup|cap|oplus|otimes|vee|wedge|sqcup|uplus)?\b|oxed\b|acksim\b|ecause\b|owtie\b|f\b|m\b)/;
const LATEX_R_COMMAND_PATTERN =
  /^(?:ight(?:arrow|leftharpoons|harpoon(?:up|down)|rightarrows|squigarrow)?\b|ho\b|angle\b|ceil\b|floor\b|m\b|ef\b|oot\b|hd\b|brace\b|brack\b|estriction\b)/;

/**
 * 剥离推理模型输出的 <think>...</think> 思考过程标签（含孤立 </think> 截断与未闭合尾部思考块）
 */
function stripReasoningThinkTags(rawText: string): string {
  let cleaned = rawText.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  // 若模型省略开头 <think> 仅输出了孤立 </think>，截取最后一个 </think> 之后的正文
  const lastCloseTagIdx = cleaned.toLowerCase().lastIndexOf('</think>');
  if (lastCloseTagIdx !== -1) {
    cleaned = cleaned.slice(lastCloseTagIdx + '</think>'.length);
  }
  return cleaned.replace(/<think\b[^>]*>[\s\S]*$/gi, '').trim();
}

/**
 * 剥离推理标签后，优先执行引号感知的配对花括号/方括号扫描提取最外层 JSON 片段，
 * 避免题干 markdown_content 内部包含 ``` 代码块时被非贪婪正则提前截断。
 */
function extractJsonCandidate(rawText: string): string {
  const trimmed = stripReasoningThinkTags(rawText);
  if (!trimmed) return '';

  let startIdx = -1;
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    startIdx = 0;
  } else {
    // 若外层由 ```json 围栏包裹且围栏前没有 JSON 对象起点，则直接定位到围栏后的首个 { 或 [
    const fenceOpenMatch = /```(?:json|JSON)?\s*(?=[\[{])/.exec(trimmed);
    const firstObj = trimmed.indexOf('{');
    if (fenceOpenMatch && (firstObj === -1 || fenceOpenMatch.index < firstObj)) {
      startIdx = fenceOpenMatch.index + fenceOpenMatch[0].length;
    } else {
      const firstArr = trimmed.indexOf('[');
      if (firstObj !== -1 && firstArr !== -1) {
        startIdx = Math.min(firstObj, firstArr);
      } else {
        startIdx = Math.max(firstObj, firstArr);
      }
    }
  }

  if (startIdx === -1) {
    return trimmed
      .replace(/^```(?:json|JSON)?\s*\r?\n?/, '')
      .replace(/\s*```\s*$/, '')
      .trim();
  }

  const openChar = trimmed[startIdx];
  const closeChar = openChar === '{' ? '}' : ']';

  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;

  for (let i = startIdx; i < trimmed.length; i++) {
    const ch = trimmed[i];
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
    return trimmed.slice(startIdx, endIdx + 1).trim();
  }

  // 若括号未完全闭合，截取到最后一个对应闭合符
  const lastClose = trimmed.lastIndexOf(closeChar);
  if (lastClose > startIdx) {
    return trimmed.slice(startIdx, lastClose + 1).trim();
  }

  return trimmed.slice(startIdx).replace(/\s*```\s*$/, '').trim();
}

/**
 * 修复 JSON 字符串中未正确双转义的 LaTeX 单反斜杠（如 \frac、\sqrt、\ce、\times、\beta、\right 等）
 * 以及字符串内裸换行符与对象/数组尾逗号，同时严格保护已正确双转义的 \\ / \\$ 序列：
 * - 遇到 \$ 或 \\$（奇数个实际反斜杠修饰的转义美元符）不翻转数学区状态；
 * - 对 $$ 紧跟 \n 免修单字母短命令（如 \ne/\nu/\ni），避免误伤独立公式块换行；
 * - \t / \b / \f / \r 仅在数学区内部或命中明确 LaTeX 命令白名单时才双写修复。
 */
function repairJsonTextForLatex(input: string): string {
  let out = '';
  let inString = false;
  let mathMode: null | '$' | '$$' = null;
  let justOpenedDisplayMath = false;
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    if (!inString) {
      if (ch === '"') {
        inString = true;
        mathMode = null;
        justOpenedDisplayMath = false;
      }
      out += ch;
      i += 1;
      continue;
    }

    // 处于双引号字符串内部
    if (ch === '"') {
      inString = false;
      mathMode = null;
      justOpenedDisplayMath = false;
      out += ch;
      i += 1;
      continue;
    }

    // 跟踪字符串内部的 $...$ / $$...$$ 数学公式区间
    if (ch === '$') {
      if (input[i + 1] === '$') {
        if (mathMode === '$$') {
          mathMode = null;
          justOpenedDisplayMath = false;
        } else if (mathMode === null) {
          mathMode = '$$';
          justOpenedDisplayMath = true;
        } else {
          justOpenedDisplayMath = false;
        }
        out += '$$';
        i += 2;
        continue;
      }
      justOpenedDisplayMath = false;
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
      justOpenedDisplayMath = false;
      out += '\\n';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      justOpenedDisplayMath = false;
      out += '\\r';
      i += 1;
      continue;
    }
    if (ch === '\t') {
      justOpenedDisplayMath = false;
      out += '\\t';
      i += 1;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= len) {
        justOpenedDisplayMath = false;
        out += '\\\\';
        i += 1;
        continue;
      }

      const next = input[i + 1];

      // 连续反斜杠紧跟 $：按反斜杠奇偶性区分转义美元符（\\$ -> \$，不翻转数学区）与 LaTeX 换行后的真 $（\\\\$）
      if (next === '\\') {
        let bsCount = 0;
        while (i + bsCount < len && input[i + bsCount] === '\\') {
          bsCount += 1;
        }
        if (bsCount % 2 === 0 && input[i + bsCount] === '$') {
          justOpenedDisplayMath = false;
          if ((bsCount / 2) % 2 === 1) {
            // 解析后为奇数个反斜杠修饰 $（如 \\$ -> \$），原样透传且绝不翻转 mathMode
            out += input.slice(i, i + bsCount) + '$';
            i += bsCount + 1;
          } else {
            // 解析后为偶数个反斜杠（如 \\\\$ -> \\$），透传反斜杠并交由下一轮处理 $
            out += input.slice(i, i + bsCount);
            i += bsCount;
          }
          continue;
        }
        justOpenedDisplayMath = false;
        out += '\\\\';
        i += 2;
        continue;
      }

      // 单反斜杠转义美元符 \$：属于非法 JSON 转义，修为 \\$ 且不翻转 mathMode
      if (next === '$') {
        justOpenedDisplayMath = false;
        out += '\\\\$';
        i += 2;
        continue;
      }

      // 已经正确转义的引号、斜杠：原样保留，绝不二次转义
      if (next === '"' || next === '/') {
        justOpenedDisplayMath = false;
        out += '\\' + next;
        i += 2;
        continue;
      }

      // 合法的 \uXXXX Unicode 转义
      if (next === 'u') {
        justOpenedDisplayMath = false;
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

      // 易与 LaTeX 冲突的合法 JSON 转义：\f/\t/\b/\r 仅限定在数学区或明确白名单命令内修复
      if (next === 'f' || next === 't' || next === 'b' || next === 'r') {
        justOpenedDisplayMath = false;
        const restAfter = input.slice(i + 2, i + 28);
        const isWhitelisted =
          (next === 'f' && LATEX_F_COMMAND_PATTERN.test(restAfter)) ||
          (next === 't' && LATEX_T_COMMAND_PATTERN.test(restAfter)) ||
          (next === 'b' && LATEX_B_COMMAND_PATTERN.test(restAfter)) ||
          (next === 'r' && LATEX_R_COMMAND_PATTERN.test(restAfter));
        if ((mathMode !== null && /[A-Za-z]/.test(restAfter[0] ?? '')) || isWhitelisted) {
          out += '\\\\' + next;
        } else {
          out += '\\' + next;
        }
        i += 2;
        continue;
      }

      // 仅在 $...$ / $$...$$ 公式内部修复 \neq / \nabla / \notin 等，且对 $$ 紧跟 \n 免修单字母短命令
      if (next === 'n') {
        const restAfterN = input.slice(i + 2, i + 24);
        const exemptAfterDisplayOpen =
          justOpenedDisplayMath && LATEX_N_SHORT_COMMAND_PATTERN.test(restAfterN);
        justOpenedDisplayMath = false;
        if (
          mathMode !== null &&
          !exemptAfterDisplayOpen &&
          LATEX_N_COMMAND_PATTERN.test(restAfterN)
        ) {
          out += '\\\\n';
        } else {
          out += '\\n';
        }
        i += 2;
        continue;
      }

      // 其余所有单反斜杠转义（\sqrt、\ce、\alpha、\left、\cdot、\{、\} 等）均属于非法 JSON 转义，自动双写修复
      justOpenedDisplayMath = false;
      out += '\\\\' + next;
      i += 2;
      continue;
    }

    justOpenedDisplayMath = false;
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
// 只有显著超过 1000（> 1150）且与发给 VLM 的图像物理尺寸相符时，才认定为绝对像素坐标，
// 彻底防止 0–1000 归一化坐标因单点轻微越界（如 1005–1120）触发全局除以图像宽高而向左上角缩水偏移。
const PIXEL_COORD_STRICT_THRESHOLD = 1150;

type BBoxCoordMode = 'unit' | 'norm1000' | 'pixel';

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * 识别模型输出“无标记”否定文案的正则（仅用于清理无效 mark_reason，不再丢弃题目）
 */
const NEGATIVE_MARK_REASON_PATTERN =
  /^(?:无|没有|未见|未发现|无明显|不存在|无任何|干净|未标记)(?:人工)?(?:错题)?(?:标记|圈画|批改|记号)?$|^none$|^null$|^n\/a$/i;

/**
 * 对整份响应的所有原始 bbox（按 Prompt 约定的 [xmin, ymin, xmax, ymax] 顺序）统一判定坐标系：
 * - 'unit': 全部落在 (0, 1] 小数区间
 * - 'pixel': 仅当发给 VLM 的图片尺寸显著大于 1150、且存在多个或显著 > 1150 的像素值、且所有坐标均落在送图物理尺寸范围内时才启用
 * - 'norm1000': 默认 0–1000 整数归一化坐标（轻微越界直接 clamp 至 0–1000，绝不误除以图片宽高）
 */
function detectResponseCoordMode(
  rawList: unknown[],
  imageSize?: ImageDimensions,
  isSingleCrop = false,
): BBoxCoordMode {
  let globalMax = -1;
  let validBoxCount = 0;
  let strongPixelCoordCount = 0;
  let allWithinImageBounds = true;

  const hasValidImageSize = Boolean(
    imageSize && imageSize.width > 0 && imageSize.height > 0,
  );
  const maxImgW = hasValidImageSize ? imageSize!.width * 1.06 : 0;
  const maxImgH = hasValidImageSize ? imageSize!.height * 1.06 : 0;

  const inspectRawBBox = (raw: unknown) => {
    if (!Array.isArray(raw) || raw.length < 4) return;
    const nums = raw.slice(0, 4).map((item) => Number(item));
    if (nums.some((n) => !Number.isFinite(n))) return;
    validBoxCount += 1;

    const [rx1, ry1, rx2, ry2] = nums;
    if (hasValidImageSize) {
      if (rx1 < -20 || rx2 < -20 || ry1 < -20 || ry2 < -20) {
        allWithinImageBounds = false;
      }
      if (rx1 > maxImgW || rx2 > maxImgW || ry1 > maxImgH || ry2 > maxImgH) {
        allWithinImageBounds = false;
      }
    }

    for (const n of nums) {
      const abs = Math.abs(n);
      if (abs > globalMax) {
        globalMax = abs;
      }
      if (abs > 1050) {
        strongPixelCoordCount += 1;
      }
    }
  };

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (!isSingleCrop) {
      inspectRawBBox(obj.question_bbox ?? obj.questionBBox ?? obj.bbox);
    }
    if (Array.isArray(obj.figures)) {
      for (const fig of obj.figures) {
        if (fig && typeof fig === 'object') {
          inspectRawBBox((fig as Record<string, unknown>).bbox);
        }
      }
    }
  }

  if (globalMax > 0 && globalMax <= 1) {
    return 'unit';
  }

  // 严格像素坐标判定：
  // 1) 发给 VLM 的图像最大边 > 1150；
  // 2) 最大坐标显著超出 1000（> 1150），且多框场景至少有 2 个超 1050 的坐标（杜绝单点越界连坐整页）；
  // 3) 所有坐标均处于发给 VLM 的图像物理边界内。
  if (
    hasValidImageSize &&
    Math.max(imageSize!.width, imageSize!.height) > PIXEL_COORD_STRICT_THRESHOLD &&
    globalMax > PIXEL_COORD_STRICT_THRESHOLD &&
    allWithinImageBounds &&
    (validBoxCount <= 1 || strongPixelCoordCount >= 2)
  ) {
    return 'pixel';
  }

  return 'norm1000';
}

/**
 * 严格解析 VLM 返回的 BBox（Prompt 约定输入顺序为 [xmin, ymin, xmax, ymax]），
 * 按统一判定的坐标系归一化至 0–1000，并显式转换为应用内部标准 BBox [ymin, xmin, ymax, xmax]。
 * 返回 null 表示格式非法或宽/高 < minEdge（过滤异常极小框）。
 */
function parseStrictBBox(
  raw: unknown,
  minEdge = MIN_VALID_BBOX_EDGE,
  imageSize?: ImageDimensions,
  coordMode: BBoxCoordMode = 'norm1000',
): BBox | null {
  if (!Array.isArray(raw) || raw.length < 4) {
    return null;
  }
  const nums = raw.slice(0, 4).map((item) => Number(item));
  if (nums.some((n) => !Number.isFinite(n))) {
    return null;
  }

  // Prompt 明确要求模型按 [xmin, ymin, xmax, ymax] 输出
  let [rx1, ry1, rx2, ry2] = nums;

  if (coordMode === 'unit') {
    // 适配 0–1 小数坐标系
    rx1 *= 1000;
    ry1 *= 1000;
    rx2 *= 1000;
    ry2 *= 1000;
  } else if (
    coordMode === 'pixel' &&
    imageSize &&
    imageSize.width > 0 &&
    imageSize.height > 0
  ) {
    // 仅在严格确认像素坐标时，按实际发给 VLM 的图像宽高归一化
    rx1 = (rx1 / imageSize.width) * 1000;
    ry1 = (ry1 / imageSize.height) * 1000;
    rx2 = (rx2 / imageSize.width) * 1000;
    ry2 = (ry2 / imageSize.height) * 1000;
  }

  let x1 = clampCoord1000(rx1);
  let y1 = clampCoord1000(ry1);
  let x2 = clampCoord1000(rx2);
  let y2 = clampCoord1000(ry2);

  if (y1 > y2) [y1, y2] = [y2, y1];
  if (x1 > x2) [x1, x2] = [x2, x1];

  if (y2 - y1 < minEdge || x2 - x1 < minEdge) {
    return null;
  }

  // 转换为仓库统一的内部 BBox 格式：[ymin, xmin, ymax, xmax]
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
 * 清洗并保留全页所有有效识别题目记录（同步提取 is_marked 与 mark_reason）
 */
function normalizeRecognizedQuestion(
  item: unknown,
  options?: { isSingleCrop?: boolean; imageSize?: ImageDimensions; coordMode?: BBoxCoordMode },
): VlmRecognizedQuestion | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const obj = item as Record<string, unknown>;
  const isSingleCrop = Boolean(options?.isSingleCrop);
  const imageSize = options?.imageSize;
  const coordMode = options?.coordMode ?? 'norm1000';

  // 解析标记依据文案（兼容 mark_reason / markReason / mark_evidence / markEvidence）
  const rawReason =
    obj.mark_reason ?? obj.markReason ?? obj.mark_evidence ?? obj.markEvidence ?? obj.evidence;
  const trimmedReason =
    typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : '';
  const hasPositiveReason =
    Boolean(trimmedReason) && !NEGATIVE_MARK_REASON_PATTERN.test(trimmedReason);

  // 解析是否含人工错题标记（优先读取布尔字段 is_marked / isMarked，缺失时按标记依据推导）
  const rawIsMarked = obj.is_marked ?? obj.isMarked;
  let isMarked: boolean;
  if (typeof rawIsMarked === 'boolean') {
    isMarked = rawIsMarked;
  } else if (typeof rawIsMarked === 'string') {
    isMarked = rawIsMarked.trim().toLowerCase() === 'true';
  } else {
    isMarked = isSingleCrop ? true : hasPositiveReason;
  }

  const markReason = isMarked && hasPositiveReason ? trimmedReason : undefined;

  const rawBBox = obj.question_bbox ?? obj.questionBBox ?? obj.bbox;
  const strictQuestionBBox = parseStrictBBox(rawBBox, MIN_VALID_BBOX_EDGE, imageSize, coordMode);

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
    const figBBox = parseStrictBBox(fObj.bbox, MIN_VALID_BBOX_EDGE, imageSize, coordMode);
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
    is_marked: isMarked,
    ...(markReason ? { mark_reason: markReason, mark_evidence: markReason } : {}),
    question_bbox: questionBBox,
    subject,
    tags,
    markdown_content: markdownContent,
    figures,
  };
}

/**
 * 容错解析视觉大模型返回的 JSON：
 * 1. 自动剥离推理模型 <think>...</think>（含孤立 </think>）标签与前后闲聊文字，并引号感知提取最外层 JSON；
 * 2. 修复 LaTeX 单反斜杠（\frac、\sqrt、\ce、\times 等）导致的 JSON.parse 崩溃或控制字符吞字；
 * 3. 修复字符串内裸换行符与尾逗号；
 * 4. 整份响应统一判定坐标系（0–1 小数 / 0–1000 / >1050 像素坐标）并归一化返回结构。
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

  const coordMode = detectResponseCoordMode(rawList, options?.imageSize, Boolean(options?.isSingleCrop));
  const normalizeOpts = { ...options, coordMode };

  const questions: VlmRecognizedQuestion[] = [];
  rawList.forEach((item) => {
    const normalized = normalizeRecognizedQuestion(item, normalizeOpts);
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
 * 识别整张归一化原图中的所有完整印刷体题目并标注每题是否含人工错题标记（硬超时 90s）
 */
export async function recognizeMistakesFromImage(
  imageDataUrl: string,
  config: VlmConfig,
  signal?: AbortSignal,
  imageSize?: ImageDimensions,
): Promise<VlmParseResult> {
  const userPrompt =
    '请按阅读顺序识别并框出图片中所有完整的印刷体题目（不要跳过未画圈的题，严禁把手写步骤单独识别成题）。为每道题准确填写 is_marked（是否有画圈/打叉/星号/红笔批注/荧光笔等手写错题标记）及简短 mark_reason，彻底剔除手写答案还原空白原题且不要生成解析；所有坐标必须使用 0 到 1000 的整数归一化坐标 [xmin, ymin, xmax, ymax]（左、上、右、下）。';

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
    '请识别这张裁剪出的单道错题印刷体内容，彻底剔除手写答案和解题过程还原空白原题，不要生成解析；输出学科、知识点标签、完整 LaTeX 题干（含 {{FIG_X}} 占位符）以及印刷配图 0–1000 归一化坐标 [xmin, ymin, xmax, ymax]。';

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
