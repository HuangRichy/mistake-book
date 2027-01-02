import type { BBox, FileSliceOptions, ThinkingPreference, VlmConfig } from '../../types/schema';
import {
  buildThinkingPatchCandidates,
  extractGeminiUsage,
  extractOpenAiMessageText,
  extractOpenAiUsage,
  isMaxTokensOrTempRejectedError,
  isNonParamHttp400Error,
  isOpenAiReasoningTokenParamModel,
  type VlmUsageSummary,
} from '../../services/ai/thinkingDialect';
import { isAllowedSyncUrl } from '../../services/sync/webdavAdapter';
import { appLogger } from '../../utils/appLogger';
import { redactSensitiveErrorText } from '../../utils/friendlyError';
import {
  isSuspiciousStage2NewFigure,
  type NativeOcrLine,
} from '../../services/layout/nativeOcrUtils';
import { clampCoord1000, generateLocalId, normalizeBBox } from './types';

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
  /** 可选：阶段二识别确认实质上是学生手写在填空横线上的假图 ID（仅受控校验通过时允许剔除） */
  drop_figure_ids?: string[];
  /** 可选：仅限单个独立有机分子结构式的规范 SMILES 映射（键为 FIG_i） */
  figure_smiles?: Record<string, string>;
}

/**
 * 阶段一极速全页版面定位返回的单题结构（不含题干文字转写，极大压缩输出 Token）
 */
export interface VlmLayoutQuestion {
  /** 流式单题推送时分配的稳定草稿 ID，供流结束去重校对时保持引用稳定 */
  tempId?: string;
  label?: string;
  bbox: BBox;
  figureBBoxes: BBox[];
  isMarked: boolean;
  markReason?: string;
}

/**
 * VLM JSON 容错解析结果
 */
export type VlmParseResult =
  | {
      ok: true;
      questions: VlmRecognizedQuestion[];
      rawText: string;
      durationMs?: number;
    }
  | {
      ok: false;
      error: string;
      rawText: string;
      durationMs?: number;
    };

/**
 * 阶段一极速全页定位结果
 */
export type VlmLayoutParseResult =
  | {
      ok: true;
      items: VlmLayoutQuestion[];
      rawText: string;
      durationMs: number;
    }
  | {
      ok: false;
      error: string;
      rawText: string;
      durationMs: number;
    };

export interface VlmCallOptions {
  thinkingMode?: ThinkingPreference;
  imageSizeKb?: number;
  /** 阶段一已预先定位的插图坐标（整页 0–1000 内部 [ymin, xmin, ymax, xmax]），供阶段二准确写入 {{FIG_X}} 占位符 */
  existingFigures?: Array<{ id: string; bbox: BBox }>;
  /** 多页 PDF / 长文档切片请求参数 */
  fileSlice?: FileSliceOptions;
}

function appendFileSlicePromptHint(prompt: string, fileSlice?: FileSliceOptions): string {
  if (!fileSlice) return prompt;
  const parts: string[] = [];
  if (typeof fileSlice.startPage === 'number' && Number.isFinite(fileSlice.startPage)) {
    parts.push(`startPage=${Math.max(1, Math.floor(fileSlice.startPage))}`);
  }
  if (typeof fileSlice.endPage === 'number' && Number.isFinite(fileSlice.endPage)) {
    parts.push(`endPage=${Math.max(1, Math.floor(fileSlice.endPage))}`);
  }
  if (typeof fileSlice.chunkIndex === 'number' && Number.isFinite(fileSlice.chunkIndex)) {
    parts.push(`chunkIndex=${Math.max(0, Math.floor(fileSlice.chunkIndex))}`);
  }
  if (parts.length === 0) return prompt;
  return `${prompt}\n[FileSlice: ${parts.join(', ')}]`;
}

/**
 * 阶段一：极速全页版面定位与圈画检测提示词（紧凑 JSON 协议，只输出坐标与手写微线索，严禁转写题干）
 */
const PAGE_LAYOUT_SYSTEM_PROMPT = `你是试卷版面定位专家。按阅读顺序（先左栏后右栏、从上到下）框出图中所有完整印刷体题目，输出极简紧凑 JSON（无换行、无多余空格、无解释文字）。

规则：
1. 绝不转写题干、公式或答案；严禁把纯手写草稿/答案区当题；忽略翻页左右边缘露出的邻页半截文字残片。
2. 【选择题与多小问综合大题完整合框防拆题】
   - 单选/多选题的题干与其全部选项（A. B. C. D. 无论横排两列还是纵排四行，即使夹杂大量手写演算、划掉或圈画）必须合并为**同一个完整题框**，严禁在选项 A 提前截断，严禁把每个选项或小段拆成多道碎片题！
   - 多小问综合大题（含 例 X、【变式训练 X】、大题号、已知：I./II.、回答下列问题： 及其下属连续 (1)(2)(3)(4) / ①②）必须合并框选为**唯一一个完整大题框**，严禁将 (1)(2)(3)(4) 或 已知 单独拆分成多道独立题目，也严禁输出头尾重叠的滑窗重复框！
   - 位于页顶、无大题头但承接上一页的连续小问群（例如直接从 已知：I. 或 (1) 开始直到下一道大题头之前），也应合并为一个整体续接大题框。
3. 【严禁误框教辅总结框】彻底排除教辅知识点总结框、方法框与提示栏（如【感悟进阶】【判断途径】【方法点拨】【解题模板】【规律方法】【思维方法】【知识梳理】【考点】【名师点睛】【易错警示】【注意】等），严禁将其输出为题目或 f 插图框。
4. 逐题细查标记（高召回）：仔细检查每题题号/标签（如 例1/例2/变式/训练/1./(1)）周围及题干，识别任意颜色（黑/蓝/铅/红/荧光笔）的小圆圈、椭圆、打勾、打叉×、星号★、三角△、括号、下划线或手写演算——有则填2–4字极简短语（如"黑圈"/"蓝圈"/"红叉"/"星号"/"演算"），宁可略保守也勿漏黑笔圈题号；完全干净无标记填""。
5. 坐标必须为0–1000整数[xmin,ymin,xmax,ymax]（左、上、右、下），严禁像素坐标。
6. f为真实印刷插图框数组（几何图/坐标系/函数图/化学有机结构式/反应机理图/电路力学实验图/图表）；位于题干与选项 A. 之间的化学结构式 f，底边必须严格停在结构式最下方化学键/原子与选项 A. 之间的空白处，绝不能框进 A. 选项文字；左右两端必须完整包全末端的 H₂、HO、CH₃、-COOH、H2C—CH2 等原子符号、下标与电荷，宁留少量白边绝不紧贴骨架裁切；**严禁将学生手写在填空横线（______）上的化学结构简式/反应式标注为 f；若题目为纯文字无配图，严禁将学生在空白处用黑/蓝/红笔手绘的歪斜几何草图（如手画平行四边形、辅助三角形及手写字母）标注为印刷插图 f**；无插图可省略或填[]。

仅输出单行紧凑JSON：
{"q":[{"l":"例2","b":[xmin,ymin,xmax,ymax],"f":[[xmin,ymin,xmax,ymax]],"m":"黑圈"}]}`;

/**
 * 整页试卷/作业全题识别与标记检测系统提示词
 */
const PAGE_RECOGNITION_SYSTEM_PROMPT = `你是一位极其严谨的中小学理科与全科试卷 OCR 与版面分析专家。你的任务是从用户拍摄的试卷、作业或练习册图片中，**按阅读顺序识别并框出页面上所有完整的印刷体题目**（不要跳过未画圈的题），同时准确判断每道题是否存在人工错题/重点标记。

【一、全页识别与边界规则（严禁误抓手写区、总结框与拆碎选择题/综合大题）】
1. **识别页面上所有完整印刷体题目**：按从上到下、从左到右（双栏先左栏后右栏）的阅读顺序，提取每一道完整的印刷体题目（题号、题干、全部选项、各小问及印刷配图），不要遗漏未标记的干净题目。
2. **选择题与多小问综合大题完整合框（硬规则）**：
   - 单选题与多选题的题干及全部选项（\`A.\` \`B.\` \`C.\` \`D.\` 无论横排两列还是纵排四行，即使选项间夹杂大量手写演算、圈画或划掉）必须合并为**同一道完整题目与同一个 question_bbox**，严禁在选项 A 提前截断，严禁将各个选项拆分成多道独立题目。
   - 多小问综合大题（含 \`例 X\`、\`【变式训练 X】\`、大题号、\`已知：I./II.\`、\`回答下列问题：\` 及其下属连续 \`(1)(2)(3)(4)\` / \`①②\`）必须合并框选为**唯一一个完整大题框**，严禁将 \`(1)(2)(3)(4)\` 或 \`已知\` 单独拆分成多道独立题目，也严禁输出头尾重叠的滑窗重复框。
   - 位于页顶、无大题头但承接上一页的连续小问群（例如直接从 \`已知：I.\` 或 \`(1)\` 开始直到下一道大题头之前），也应合并为一个整体续接大题框。
3. **彻底排除教辅知识点总结框与手写区**：绝对禁止将教辅总结框/提示栏（如 \`【感悟进阶】\`、\`判断途径\`、\`方法点拨\`、\`解题模板\`、\`【规律方法】\`、\`【思维方法】\`、\`【知识梳理】\`、\`【考点】\`、\`【名师点睛】\`、\`注意\`、\`易错警示\` 等）或学生手写草稿/答案区/老师评语栏识别为题目或 \`figures\`。
4. **忽略翻页边缘残片**：翻开书页或练习册时，图像最左或最右边缘露出的相邻页/下层纸张残缺文字碎片一律忽略，仅提取当前主页面上完整可见的印刷题目。
5. 若整张图中没有任何印刷体题目，返回 {"questions": []}。

【二、逐题人工错题/画圈标记判定（is_marked & mark_reason，高召回）】
1. 对**每一道识别出的题目**，必须逐一仔细检查其**题号与题型标签区域**（如 \`例1\`、\`例2\`、\`变式\`、\`训练\`、\`1.\`、\`2.\`、\`(1)\` 周围）及题干边缘，识别**任意颜色笔迹（黑笔、蓝笔、铅笔、红笔、荧光笔）**的手写标记。
2. **必须判定为 \`"is_marked": true\` 的情形**：用细黑笔或蓝笔紧紧画在印刷 \`例1\`、\`例2\` 或题号外侧的小圆圈/椭圆、矩形框选、打勾、打叉（×）、半对、星号（★/*）、三角（△）、括号括起、问号（?）、荧光笔高亮、重点下划线、红笔批注，或某道题下方存在大量手写演算且题号被圈画；宁可略微保守也不要漏掉明显的黑笔圈题号。
3. **标记回溯原则**：若标记画在题号外侧、选项旁、填空处或该题下方的手写解答区，应将该题判定为 \`"is_marked": true\`，且 \`question_bbox\` 仍框选完整的印刷体题干。
4. 仅当题目及题号周围完全干净无手写标记时，输出 \`"is_marked": false\` 且 \`"mark_reason": ""\`。
5. 若 \`"is_marked": true\`，在 \`"mark_reason"\` 中用简短中文描述看到的标记形态与位置（例如："黑笔圈题号例2"、"题号12外侧有红笔圆圈"、"第(2)问下方手写区有打叉×"）。

【三、纯净转写空白原题与化学方程式防漏产物（禁止生成长篇解析）】
- \`markdown_content\` 必须**彻底剔除**学生手写答案、手写勾选选项、涂改痕迹、演算步骤与老师批注，还原为**空白未做过的原始印刷体题干**（填空横线写作 \`______\`，选择括号留空）。
- **化学方程式硬规则**：每个反应箭头上下方条件（如 \`催化剂\`、\`Δ\`、\`通电\`、试剂）以及**箭头右侧的全部最终产物**（哪怕只有 1–2 个字母，如 \`Ag\`、\`H2\`、\`O2\`、\`CO2\`）必须完整输出，严禁省略或遗漏！复杂环状/支链有机结构式在对应位置放置 \`{{FIG_0}}\` / \`{{FIG_1}}\` 占位符，切勿覆盖相邻文字。
- **切勿在录题阶段生成解答、答案或长篇解析**，保持题干与公式精简准确，防止触发输出长度截断。
- 行内数学公式使用 \`$...$\`，独立公式块使用 \`$$...$$\`，化学式与方程式使用 \`$\\ce{...}$\`；JSON 字符串中的反斜杠请务必双写转义（例如 \`\\\\frac\`、\`\\\\sqrt\`、\`\\\\times\`、\`\\\\ce\`）。

【四、统一坐标规范（务必严格遵守 0–1000 归一化 [xmin, ymin, xmax, ymax]）】
1. **坐标范围与顺序**：所有 \`question_bbox\` 与 \`figures[].bbox\` 必须严格使用 **\`0\` 到 \`1000\` 的整数归一化坐标**，顺序严格为 **\`[xmin, ymin, xmax, ymax]\`（左、上、右、下）**：
   - 图像左上角为 \`(0, 0)\`，右下角为 \`(1000, 1000)\`；
   - \`xmin\` 与 \`xmax\` 为水平方向（横向）坐标，满足 \`0 <= xmin < xmax <= 1000\`；
   - \`ymin\` 与 \`ymax\` 为垂直方向（纵向）坐标，满足 \`0 <= ymin < ymax <= 1000\`；
   - **禁止**输出绝对像素坐标，**禁止**颠倒 X/Y 顺序。
2. \`question_bbox\` 应紧贴并完整包住该题的印刷体题号、题干、全部选项/小问及配套印刷图，尽量不要包进下方大段手写草稿，也不要切掉题号与边缘文字。
3. **印刷配图与化学结构式包全规则**：\`figures\` 仅框选真正的印刷几何图形、函数图像/坐标系、化学有机结构式/键线式/反应机理图、电路/力学/实验装置图或数据图表，并在 \`markdown_content\` 对应位置插入 \`{{FIG_0}}\`（多图依次 \`{{FIG_1}}\`）；**位于题干与选项 \`A.\` 之间的化学结构式 \`figures[].bbox\`，底边必须严格停在结构式最下方化学键/原子与选项 \`A.\` 之间的空白处，绝不能框进 \`A.\` 选项文字；左右两端必须完整包含末端的 \`H₂\`、\`HO\`、\`CH₃\`、\`H2C—CH2\`、\`-COOH\` 等原子符号及下标，宁留少量白边也不紧贴骨架裁切**；**严禁将纯文字总结框、学生手写在填空横线 \`______\` 上的化学结构简式/反应式标注为 \`figures\`；若题目本身为纯文字无配图，严禁将学生在空白处用黑/蓝/红笔手绘的歪斜几何草图（手画平行四边形、辅助三角形、手写字母）标注为印刷 \`figures\`**；无真实配图时返回 \`[]\`。

【输出 JSON 协议（仅输出纯 JSON，禁止输出 JSON 以外的解释文字）】
{
  "questions": [
    {
      "is_marked": true,
      "mark_reason": "黑笔圈题号例2",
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
const SINGLE_QUESTION_SYSTEM_PROMPT = `你是一位严谨的错题 OCR 专家。用户已框选并裁剪出单独一道错题的局部图像，请直接识别这张图中的印刷体原题内容。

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
      ],
      "drop_figure_ids": [],
      "figure_smiles": {}
    }
  ]
}

要求：
1. 仅转写印刷体原题，彻底去除学生手写答案、圈画与解题步骤，还原为空白未做过的题目，不要编造解析；选择题务必完整输出题干与全部选项（A/B/C/D）。
2. 【化学方程式与有机结构式硬规则】化学方程式每个反应箭头上下条件（如 催化剂、Δ、通电、试剂）以及**箭头右侧的全部最终产物**（哪怕只有 1–2 个字母如 Ag、H2、O2、CO2）必须完整输出，严禁省略；复杂环状/支链有机结构式在对应位置准确插入 {{FIG_0}} / {{FIG_1}} 占位符，绝不覆盖相邻文字。
3. figures[].bbox 为相对于当前单题裁剪图的 0–1000 整数归一化坐标，严格按 [xmin, ymin, xmax, ymax]（左、上、右、下）顺序，禁止使用绝对像素坐标；位于题干与选项 A. 之间的化学结构式，底边必须严格停在结构式最下方化学键/原子与选项 A. 之间的空白处，绝不能框进 A. 选项文字；结构式左右两端必须完整包含末端的 H₂、HO、CH₃、H2C—CH2、-COOH 等原子符号及下标，宁留少量白边绝不紧贴骨架裁切；**严禁将知识点总结框、学生手写在填空横线 ______ 上的答案，以及纯文字题空白处手绘的歪斜几何草图（手画平行四边形、辅助三角形及手写字母）标注为 figures**，无印刷配图时 figures 为 []。
4. 【drop_figure_ids 严格受限】仅当一阶段预定位的某个 FIG_i 实质上是**学生手写在空白填空横线 ______ 上的答案或手绘几何草图**（而非印刷题图或印刷结构式）时，才将其 ID 填入 drop_figure_ids（例如 ["FIG_2"]）；凡印刷有机结构式（如环氧乙烷、青蒿琥酯、苯环键线式、合成路线图）或印刷几何/物理图**绝不可**放入 drop_figure_ids，无误标则保持 []。
5. 【figure_smiles 严格受限】**仅当**某个 FIG_i 是**单个独立的有机分子结构式**（如环氧乙烷、青蒿琥酯、题干括号内单分子）时，才在 figure_smiles 中输出对应标准规范 SMILES（例如 {"FIG_0": "C1CO1"}）；对于多步合成路线图、反应方程式、几何图形、物理电路图或图表，**严禁**输出 SMILES，保持 {}。
6. 【图文型“已知 i./ii.”防重复】当 {{FIG_i}} 截图区域内已经完整包含了「合成路线图 + 紧邻的图文型 已知：i./ii. 反应机理图」时，**不要**把图里的苯环/重排结构式强行翻译改写成冗长的文字描述，也不要在 {{FIG_i}} 下方重复照抄图内已完整呈现的“已知”反应式；仅保留图外未包含的纯文字已知条件与 (1)(2)(3)... 小问列表。
7. JSON 字符串中的 LaTeX 反斜杠请双写转义（如 \\\\frac、\\\\sqrt、\\\\times、\\\\ce）。`;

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
  /^(?:无|没有|未见|未发现|无明显|不存在|无任何|干净|未标记)(?:人工)?(?:错题|手写|圈画)?(?:标记|圈画|批改|记号)?$|^none$|^null$|^n\/a$|^false$|^no$|^0$|^-+$/i;

/**
 * 识别模型把布尔真值误写成字符串（如 m: "true" / "yes" / "1"）的正则：用于置 isMarked=true，但绝不作为 UI 角标文案展示
 */
const BOOLEAN_TRUE_LITERAL_PATTERN = /^(?:true|yes|1)$/i;

/**
 * 统一解析 isMarked / markReason（同时兼容紧凑短键 m 与旧长键 isMarked/is_marked/markReason/mark_reason）：
 * 兼容布尔 true/false、字符串 "true"/"false"（空字符串视同未填）、数字 1/0，
 * 以及未填 isMarked 但给出有效正向 markReason / m（非空且非“无/none/false/未标记”等否定词）的情况。
 */
function resolveMarkedFields(
  obj: Record<string, unknown>,
  defaultWhenMissing = false,
): { isMarked: boolean; markReason?: string } {
  const rawReason =
    obj.markReason ??
    obj.mark_reason ??
    obj.markEvidence ??
    obj.mark_evidence ??
    obj.evidence ??
    (typeof obj.m === 'string' ? obj.m : undefined);
  const trimmedReason =
    typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : '';
  const cleanedReasonForCheck = trimmedReason.replace(/[。.,，!！?？；;：:\s]+$/g, '');
  const isBooleanTrueReason = BOOLEAN_TRUE_LITERAL_PATTERN.test(cleanedReasonForCheck);
  const hasPositiveReason =
    Boolean(cleanedReasonForCheck) &&
    !isBooleanTrueReason &&
    !NEGATIVE_MARK_REASON_PATTERN.test(cleanedReasonForCheck);

  const rawIsMarked =
    obj.isMarked ??
    obj.is_marked ??
    (typeof obj.m === 'boolean' || typeof obj.m === 'number' ? obj.m : undefined);
  let isMarked: boolean;
  if (typeof rawIsMarked === 'boolean') {
    isMarked = rawIsMarked;
  } else if (typeof rawIsMarked === 'string' && rawIsMarked.trim().length > 0) {
    const normalizedBool = rawIsMarked.trim().toLowerCase();
    if (normalizedBool === 'true' || normalizedBool === '1' || normalizedBool === 'yes') {
      isMarked = true;
    } else if (normalizedBool === 'false' || normalizedBool === '0' || normalizedBool === 'no') {
      isMarked = false;
    } else {
      isMarked = defaultWhenMissing || hasPositiveReason || isBooleanTrueReason;
    }
  } else if (typeof rawIsMarked === 'number' && Number.isFinite(rawIsMarked)) {
    isMarked = rawIsMarked !== 0;
  } else {
    isMarked = defaultWhenMissing || hasPositiveReason || isBooleanTrueReason;
  }

  return {
    isMarked,
    ...(isMarked && hasPositiveReason ? { markReason: trimmedReason } : {}),
  };
}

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
  requireMultiBoxPixel = false,
): BBoxCoordMode {
  let globalMax = -1;
  let validBoxCount = 0;
  let strongPixelCoordCount = 0;
  let strongPixelBoxCount = 0;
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

    let boxHasStrongPixel = false;
    for (const n of nums) {
      const abs = Math.abs(n);
      if (abs > globalMax) {
        globalMax = abs;
      }
      if (abs > 1050) {
        strongPixelCoordCount += 1;
        boxHasStrongPixel = true;
      }
    }
    if (boxHasStrongPixel) {
      strongPixelBoxCount += 1;
    }
  };

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (!isSingleCrop) {
      inspectRawBBox(obj.question_bbox ?? obj.questionBBox ?? obj.bbox ?? obj.b);
    }
    if (Array.isArray(obj.figures)) {
      for (const fig of obj.figures) {
        if (fig && typeof fig === 'object') {
          const figObj = fig as Record<string, unknown>;
          inspectRawBBox(figObj.bbox ?? figObj.b);
        }
      }
    }
    const rawFigBoxes = obj.figureBBoxes ?? obj.figure_bboxes ?? obj.f;
    if (Array.isArray(rawFigBoxes)) {
      if (
        rawFigBoxes.length === 4 &&
        rawFigBoxes.every((v) => typeof v === 'number' || typeof v === 'string')
      ) {
        inspectRawBBox(rawFigBoxes);
      } else {
        for (const fb of rawFigBoxes) {
          if (fb && typeof fb === 'object' && !Array.isArray(fb)) {
            const fbObj = fb as Record<string, unknown>;
            inspectRawBBox(fbObj.bbox ?? fbObj.b);
          } else {
            inspectRawBBox(fb);
          }
        }
      }
    }
  }

  if (globalMax > 0 && globalMax <= 1) {
    return 'unit';
  }

  // 严格像素坐标判定：
  // 1) 发给 VLM 的图像最大边 > 1150；
  // 2) 最大坐标显著超出 1000（> 1150），流式累计模式下要求至少出现 2 个强像素框才升级像素坐标系（防单题误判引发流尾跳框）；
  // 3) 所有坐标均处于发给 VLM 的图像物理边界内。
  const meetsPixelCountRule = requireMultiBoxPixel
    ? strongPixelBoxCount >= 2
    : validBoxCount <= 1 || strongPixelCoordCount >= 2;
  if (
    hasValidImageSize &&
    Math.max(imageSize!.width, imageSize!.height) > PIXEL_COORD_STRICT_THRESHOLD &&
    globalMax > PIXEL_COORD_STRICT_THRESHOLD &&
    allWithinImageBounds &&
    meetsPixelCountRule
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

const EDGE_FRAGMENT_MARGIN = 20;
const EDGE_FRAGMENT_MIN_WIDTH = 180;

/**
 * 统一几何过滤函数：判定翻开书页时图像最左或最右边缘露出的窄残片题框
 * 满足 (xmin <= 20 || xmax >= 980) && (xmax - xmin < 180)（不足画面宽度 18%）即判定为残片
 */
function isEdgeFragmentBBox(bbox: BBox): boolean {
  const [, xmin, , xmax] = bbox;
  const width = xmax - xmin;
  const touchesSideEdge = xmin <= EDGE_FRAGMENT_MARGIN || xmax >= 1000 - EDGE_FRAGMENT_MARGIN;
  return touchesSideEdge && width < EDGE_FRAGMENT_MIN_WIDTH;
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
  options?: {
    isSingleCrop?: boolean;
    imageSize?: ImageDimensions;
    coordMode?: BBoxCoordMode;
    onEdgeFiltered?: (bbox: BBox) => void;
  },
): VlmRecognizedQuestion | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const obj = item as Record<string, unknown>;
  const isSingleCrop = Boolean(options?.isSingleCrop);
  const imageSize = options?.imageSize;
  const coordMode = options?.coordMode ?? 'norm1000';

  // 解析标记依据文案与是否含人工错题标记（兼容布尔/字符串/数字及缺失时按正向 markReason 推导）
  const { isMarked, markReason } = resolveMarkedFields(obj, isSingleCrop);

  const rawBBox = obj.question_bbox ?? obj.questionBBox ?? obj.bbox;
  const strictQuestionBBox = parseStrictBBox(rawBBox, MIN_VALID_BBOX_EDGE, imageSize, coordMode);

  // 整页识别中，缺失或宽/高 < 15 的异常题框直接过滤；紧贴左右边缘且过窄的翻页残片仅在未标错题时剔除（豁免人工圈画的边缘短题）
  if (!isSingleCrop && !strictQuestionBBox) {
    return null;
  }
  if (!isSingleCrop && !isMarked && strictQuestionBBox && isEdgeFragmentBBox(strictQuestionBBox)) {
    options?.onEdgeFiltered?.(strictQuestionBBox);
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
  let markdownContent = typeof rawMarkdown === 'string' ? rawMarkdown.trim() : '';

  const isUnsafePrototypeKey = (key: string): boolean =>
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype' ||
    Object.prototype.hasOwnProperty.call(Object.prototype, key);

  const rawFigures = Array.isArray(obj.figures) ? obj.figures : [];
  const usedFigIds = new Set<string>();
  const remappedFigIds = new Map<string, string>();
  const figures: VlmRecognizedFigure[] = [];

  rawFigures.forEach((fig, figIdx) => {
    if (!fig || typeof fig !== 'object') return;
    const fObj = fig as Record<string, unknown>;
    const figBBox = parseStrictBBox(fObj.bbox, MIN_VALID_BBOX_EDGE, imageSize, coordMode);
    if (!figBBox) return;

    const rawCleanedId =
      typeof fObj.id === 'string' && fObj.id.trim()
        ? fObj.id.trim().replace(/[^A-Za-z0-9_-]/g, '')
        : '';
    let figId = rawCleanedId || `FIG_${figIdx}`;
    if (!figId || isUnsafePrototypeKey(figId) || usedFigIds.has(figId)) {
      let suffix = figIdx;
      while (usedFigIds.has(`FIG_${suffix}`) || isUnsafePrototypeKey(`FIG_${suffix}`)) {
        suffix += 1;
      }
      figId = `FIG_${suffix}`;
      if (rawCleanedId && isUnsafePrototypeKey(rawCleanedId)) {
        remappedFigIds.set(rawCleanedId, figId);
      }
    }
    usedFigIds.add(figId);
    figures.push({ id: figId, bbox: figBBox });
  });

  if (remappedFigIds.size > 0 && markdownContent) {
    markdownContent = markdownContent.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (match, id: string) => {
      const mapped = remappedFigIds.get(id);
      return mapped ? `{{${mapped}}}` : match;
    });
  }

  const rawDropIds = obj.drop_figure_ids ?? obj.dropFigureIds;
  const dropFigureIds: string[] = [];
  if (Array.isArray(rawDropIds)) {
    const seenDrop = new Set<string>();
    for (const rawId of rawDropIds) {
      if (typeof rawId !== 'string') continue;
      const cleanId = rawId.trim().replace(/[^A-Za-z0-9_-]/g, '');
      const mappedId = remappedFigIds.get(cleanId) ?? cleanId;
      if (mappedId && !isUnsafePrototypeKey(mappedId) && !seenDrop.has(mappedId)) {
        seenDrop.add(mappedId);
        dropFigureIds.push(mappedId);
      }
    }
  }

  const rawFigureSmiles = obj.figure_smiles ?? obj.figureSmiles;
  let figureSmiles: Record<string, string> | undefined;
  if (rawFigureSmiles && typeof rawFigureSmiles === 'object' && !Array.isArray(rawFigureSmiles)) {
    const parsedMap = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(rawFigureSmiles as Record<string, unknown>)) {
      const cleanKey = k.trim().replace(/[^A-Za-z0-9_-]/g, '');
      const mappedKey = remappedFigIds.get(cleanKey) ?? cleanKey;
      if (mappedKey && !isUnsafePrototypeKey(mappedKey) && typeof v === 'string' && v.trim()) {
        parsedMap[mappedKey] = v.trim();
      }
    }
    if (Object.keys(parsedMap).length > 0) {
      figureSmiles = parsedMap;
    }
  }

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
    ...(dropFigureIds.length > 0 ? { drop_figure_ids: dropFigureIds } : {}),
    ...(figureSmiles ? { figure_smiles: figureSmiles } : {}),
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
  const filteredEdgeBoxes: BBox[] = [];
  const normalizeOpts = {
    ...options,
    coordMode,
    onEdgeFiltered: (bbox: BBox) => filteredEdgeBoxes.push(bbox),
  };

  const questions: VlmRecognizedQuestion[] = [];
  rawList.forEach((item) => {
    const normalized = normalizeRecognizedQuestion(item, normalizeOpts);
    if (normalized) {
      questions.push(normalized);
    }
  });

  const processedQuestions = options?.isSingleCrop
    ? questions
    : postProcessSinglePassQuestions(questions);

  if (filteredEdgeBoxes.length > 0) {
    appLogger.info('vlm', `已过滤 ${filteredEdgeBoxes.length} 个翻页边缘残片题框`, {
      stage: 'single_pass',
      filteredCount: filteredEdgeBoxes.length,
      boxes: filteredEdgeBoxes.slice(0, 4),
    });
  }

  if (options?.truncated && processedQuestions.length === 0) {
    return {
      ok: false,
      error: '模型输出达到长度上限被截断，未能提取到完整错题，请重试或单题框选识别。',
      rawText,
    };
  }

  return {
    ok: true,
    questions: processedQuestions,
    rawText,
  };
}

/**
 * 归一化单道阶段一版面定位题框（同时服务流式增量提取与非流式全量解析，统一执行边缘残片过滤）
 */
function normalizeLayoutQuestionItem(
  item: unknown,
  options?: {
    imageSize?: ImageDimensions;
    coordMode?: BBoxCoordMode;
    onEdgeFiltered?: (bbox: BBox) => void;
  },
): VlmLayoutQuestion | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  const coordMode = options?.coordMode ?? 'norm1000';
  const rawBBox = obj.bbox ?? obj.question_bbox ?? obj.questionBBox ?? obj.b;
  const bbox = parseStrictBBox(rawBBox, MIN_VALID_BBOX_EDGE, options?.imageSize, coordMode);
  if (!bbox) return null;

  const { isMarked, markReason } = resolveMarkedFields(obj, false);

  // 豁免已人工标记的边缘短题，仅过滤未标记的翻页残片
  if (!isMarked && isEdgeFragmentBBox(bbox)) {
    options?.onEdgeFiltered?.(bbox);
    return null;
  }

  const figureBBoxes: BBox[] = [];
  const rawFigBoxes = obj.figureBBoxes ?? obj.figure_bboxes ?? obj.f;
  if (Array.isArray(rawFigBoxes)) {
    const isFlatSingleBox =
      rawFigBoxes.length === 4 &&
      rawFigBoxes.every((v) => typeof v === 'number' || typeof v === 'string');
    const figEntries = isFlatSingleBox ? [rawFigBoxes] : rawFigBoxes;
    for (const fb of figEntries) {
      const candidateRaw =
        fb && typeof fb === 'object' && !Array.isArray(fb)
          ? ((fb as Record<string, unknown>).bbox ?? (fb as Record<string, unknown>).b)
          : fb;
      const parsedFig = parseStrictBBox(
        candidateRaw,
        MIN_VALID_BBOX_EDGE,
        options?.imageSize,
        coordMode,
      );
      if (parsedFig) {
        figureBBoxes.push(parsedFig);
      }
    }
  } else if (Array.isArray(obj.figures)) {
    for (const fig of obj.figures) {
      if (!fig || typeof fig !== 'object') continue;
      const figObj = fig as Record<string, unknown>;
      const parsedFig = parseStrictBBox(
        figObj.bbox ?? figObj.b,
        MIN_VALID_BBOX_EDGE,
        options?.imageSize,
        coordMode,
      );
      if (parsedFig) {
        figureBBoxes.push(parsedFig);
      }
    }
  }

  const rawLabelVal = obj.label ?? obj.l;
  const rawLabel =
    typeof rawLabelVal === 'string'
      ? rawLabelVal.trim()
      : typeof rawLabelVal === 'number' && Number.isFinite(rawLabelVal)
        ? String(rawLabelVal)
        : '';
  return {
    ...(rawLabel ? { label: rawLabel.slice(0, 24) } : {}),
    bbox,
    figureBBoxes,
    isMarked,
    ...(markReason ? { markReason: markReason.slice(0, 48) } : {}),
  };
}

const SUMMARY_BOX_LABEL_RE =
  /^[【[\s]*(?:感悟进阶|规律方法|思维方法|知识梳理|方法点拨|解题模板|判断途径|名师点睛|易错警示|易错点拨|考点突破|核心素养|知识拓展|规律总结|注意|温馨提示|方法总结)[】\]\s：:]*$/;

const CHOICE_OPTION_FRAGMENT_LABEL_RE = /^\(?[A-D]\)?[.)、．:]?$/i;

/**
 * 轻量判定题框标签是否属于教辅知识点总结框/方法点拨栏（供流式派发门控与几何后处理共用）
 */
export function isSummaryBoxLabel(label?: string | null): boolean {
  const trimmed = (label ?? '').trim();
  return trimmed.length > 0 && SUMMARY_BOX_LABEL_RE.test(trimmed);
}

/**
 * 单轮整页模式几何后处理：与两段式阶段一对齐，过滤明显教辅总结框误检并收敛高 IoU / 嵌套重复题框
 */
function postProcessSinglePassQuestions(
  rawQuestions: VlmRecognizedQuestion[],
): VlmRecognizedQuestion[] {
  if (rawQuestions.length === 0) return [];

  const filtered = rawQuestions.filter((q) => {
    const firstLine = (q.markdown_content ?? '').trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (firstLine && isSummaryBoxLabel(firstLine) && (q.markdown_content ?? '').trim().length < 60) {
      return false;
    }
    return true;
  });

  if (filtered.length <= 1) return filtered;

  const sorted = [...filtered].sort((a, b) => {
    const dy = a.question_bbox[0] - b.question_bbox[0];
    if (Math.abs(dy) > 15) return dy;
    return a.question_bbox[1] - b.question_bbox[1];
  });

  const merged: VlmRecognizedQuestion[] = [];
  for (const item of sorted) {
    let absorbed = false;
    for (let i = 0; i < merged.length; i += 1) {
      const existing = merged[i];
      const { iou, containment } = computeBoxIoUAndContainment(
        existing.question_bbox,
        item.question_bbox,
      );
      if (iou >= 0.60 || containment >= 0.85) {
        const keepNewText =
          (item.markdown_content?.length ?? 0) > (existing.markdown_content?.length ?? 0);
        const primary = keepNewText ? item : existing;
        const secondary = keepNewText ? existing : item;
        merged[i] = {
          ...primary,
          question_bbox: unionBBox(existing.question_bbox, item.question_bbox),
          is_marked: Boolean(existing.is_marked || item.is_marked),
          mark_reason: primary.mark_reason || secondary.mark_reason,
          figures: primary.figures.length >= secondary.figures.length ? primary.figures : secondary.figures,
        };
        absorbed = true;
        break;
      }
    }
    if (!absorbed) {
      merged.push(item);
    }
  }

  return merged;
}

function computeBoxIoUAndContainment(a: BBox, b: BBox): {
  iou: number;
  containment: number;
  horizOverlapRatio: number;
  vertOverlapRatio: number;
} {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  const minArea = Math.min(areaA, areaB);
  const iou = inter > 0 ? inter / (areaA + areaB - inter) : 0;
  const containment = inter > 0 ? inter / minArea : 0;
  const minW = Math.max(1, Math.min(a[3] - a[1], b[3] - b[1]));
  const minH = Math.max(1, Math.min(a[2] - a[0], b[2] - b[0]));
  const horizOverlapRatio = interW / minW;
  const vertOverlapRatio = interH / minH;
  return { iou, containment, horizOverlapRatio, vertOverlapRatio };
}

function unionBBox(a: BBox, b: BBox): BBox {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

function mergeFigureBBoxes(a: BBox[], b: BBox[]): BBox[] {
  const merged = [...a];
  for (const cand of b) {
    const dup = merged.some((existing) => {
      const { iou, containment } = computeBoxIoUAndContainment(existing, cand);
      return iou >= 0.55 || containment >= 0.85;
    });
    if (!dup) {
      merged.push(cand);
    }
  }
  return merged;
}

const SUB_QUESTION_LABEL_RE = /^[（(]?\s*\d+\s*[)）]|[①②③④⑤⑥⑦⑧⑨⑩]/;

function pickPreferredMergedLabel(a: VlmLayoutQuestion, b: VlmLayoutQuestion): string | undefined {
  const la = (a.label ?? '').trim();
  const lb = (b.label ?? '').trim();
  if (!la) return lb || undefined;
  if (!lb) return la;
  const aIsSub = SUB_QUESTION_LABEL_RE.test(la);
  const bIsSub = SUB_QUESTION_LABEL_RE.test(lb);
  if (!aIsSub && bIsSub) return la;
  if (aIsSub && !bIsSub) return lb;
  return la;
}

function dedupeOverlappingQuestions(list: VlmLayoutQuestion[]): VlmLayoutQuestion[] {
  let working: VlmLayoutQuestion[] = list
    .map((item) => ({ ...item, figureBBoxes: [...item.figureBBoxes] }))
    .sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);

  // 迭代不动点归并：确保多段头尾重叠的滑窗碎框（如有机大题被拆为 3–4 个重叠小问框）一次融合为唯一联合框，
  // 同时严格保证同栏内纵向无重叠（vertOverlapRatio < 0.22）的常规选择题绝不被误合并。
  let changed = true;
  while (changed) {
    changed = false;
    working.sort((a, b) => a.bbox[0] - b.bbox[0] || a.bbox[1] - b.bbox[1]);
    const next: VlmLayoutQuestion[] = [];

    for (const item of working) {
      let mergedIntoIdx = -1;
      for (let i = 0; i < next.length; i += 1) {
        const { iou, containment, horizOverlapRatio, vertOverlapRatio } =
          computeBoxIoUAndContainment(next[i].bbox, item.bbox);
        const isHighOverlapOrContained = iou >= 0.60 || containment >= 0.82;
        const isSameColVerticalOverlapFragment =
          horizOverlapRatio >= 0.65 && vertOverlapRatio >= 0.22;
        if (isHighOverlapOrContained || isSameColVerticalOverlapFragment) {
          mergedIntoIdx = i;
          break;
        }
      }

      if (mergedIntoIdx !== -1) {
        const target = next[mergedIntoIdx];
        const preferredLabel = pickPreferredMergedLabel(target, item);
        next[mergedIntoIdx] = {
          ...target,
          tempId: target.tempId ?? item.tempId,
          ...(preferredLabel ? { label: preferredLabel } : {}),
          bbox: unionBBox(target.bbox, item.bbox),
          figureBBoxes: mergeFigureBBoxes(target.figureBBoxes, item.figureBBoxes),
          isMarked: target.isMarked || item.isMarked,
          markReason: target.markReason || item.markReason,
        };
        changed = true;
      } else {
        next.push(item);
      }
    }
    working = next;
  }

  return working;
}

/**
 * 阶段一检测框几何后处理：
 * 1. 过滤明显属于教辅总结框/提示栏标签的误检；
 * 2. 合并高 IoU（>= 0.60）或高度嵌套（>= 0.82）的重复框；
 * 3. 将孤立选择题选项碎片（如单独框出的 A./B./C./D. 行或紧贴上题底部的扁平残片）自动归并至上方相邻题框，
 *    从算法层面杜绝纵排多选题被拆成多道碎片题；
 * 4. 归并后再做一次嵌套/高 IoU 收敛并过滤孤立极扁无编号标题残片。
 */
export function postProcessLayoutQuestions(
  rawItems: VlmLayoutQuestion[],
): VlmLayoutQuestion[] {
  if (rawItems.length === 0) return [];

  // 第一步：剔除标签明确属于教辅知识点总结框的误检
  const filtered = rawItems.filter((item) => {
    const label = (item.label ?? '').trim();
    if (label && SUMMARY_BOX_LABEL_RE.test(label)) {
      return false;
    }
    return true;
  });

  // 第二步：初始高 IoU / 嵌套框去重
  const deduped = dedupeOverlappingQuestions(filtered);

  // 第三步：孤立选项碎片归并至紧邻上方题框（解决纵排多选题被拆成 A/B/C/D 多个碎片框的问题）
  const mergedFragments: VlmLayoutQuestion[] = [];
  for (const item of deduped) {
    const label = (item.label ?? '').trim();
    const h = item.bbox[2] - item.bbox[0];
    const w = item.bbox[3] - item.bbox[1];
    const isChoiceOptionFragment = Boolean(label && CHOICE_OPTION_FRAGMENT_LABEL_RE.test(label));
    const isUnlabeledThinFragment = !label && h <= 68 && w >= 80;

    if ((isChoiceOptionFragment || isUnlabeledThinFragment) && mergedFragments.length > 0) {
      let bestPrevIdx = -1;
      let bestGap = Number.POSITIVE_INFINITY;
      for (let i = mergedFragments.length - 1; i >= 0; i -= 1) {
        const prev = mergedFragments[i];
        const prevH = prev.bbox[2] - prev.bbox[0];
        if (prevH > 520) continue;
        const gapY = item.bbox[0] - prev.bbox[2];
        if (gapY < -24 || gapY > 45) continue;
        const { horizOverlapRatio } = computeBoxIoUAndContainment(prev.bbox, item.bbox);
        if (horizOverlapRatio >= 0.50 && gapY < bestGap) {
          bestGap = gapY;
          bestPrevIdx = i;
        }
      }
      if (bestPrevIdx !== -1) {
        const prev = mergedFragments[bestPrevIdx];
        mergedFragments[bestPrevIdx] = {
          ...prev,
          bbox: unionBBox(prev.bbox, item.bbox),
          figureBBoxes: mergeFigureBBoxes(prev.figureBBoxes, item.figureBBoxes),
          isMarked: prev.isMarked || item.isMarked,
          markReason: prev.markReason || item.markReason,
        };
        continue;
      }
    }

    // 过滤孤立无编号、无插图且高度极扁（< 24‰）的单行标题残片
    if (!label && item.figureBBoxes.length === 0 && h < 24 && w > 120) {
      continue;
    }

    mergedFragments.push(item);
  }

  // 第四步：归并碎片后再收敛一次嵌套/高 IoU 重叠框，保证与输入顺序无关
  return dedupeOverlappingQuestions(mergedFragments);
}

/**
 * 容错解析阶段一全页定位 JSON（复用统一坐标系判定与严格 BBox 校验，不要求题干文本）
 */
function safeParseLayoutJson(
  rawText: string,
  durationMs: number,
  options?: { imageSize?: ImageDimensions; truncated?: boolean; suppressEdgeLog?: boolean },
): VlmLayoutParseResult {
  if (!rawText || !rawText.trim()) {
    return {
      ok: false,
      error: options?.truncated
        ? '版面定位输出被截断且内容为空，请重试。'
        : '模型未返回任何版面定位内容，请重试或检查模型配置。',
      rawText: rawText ?? '',
      durationMs,
    };
  }

  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return {
      ok: false,
      error: '未在模型返回中找到有效的版面定位 JSON。',
      rawText,
      durationMs,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripTrailingCommasOutsideStrings(candidate));
  } catch {
    try {
      parsed = JSON.parse(repairJsonTextForLatex(candidate));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'JSON 解析失败';
      return {
        ok: false,
        error: `版面定位 JSON 解析失败：${msg}`,
        rawText,
        durationMs,
      };
    }
  }

  let rawList: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.q)) {
      rawList = obj.q;
    } else if (Array.isArray(obj.questions)) {
      rawList = obj.questions;
    } else if (Array.isArray(obj.items)) {
      rawList = obj.items;
    } else if (
      'b' in obj ||
      'bbox' in obj ||
      'question_bbox' in obj ||
      'questionBBox' in obj
    ) {
      rawList = [obj];
    }
  }

  if (!rawList) {
    return {
      ok: false,
      error: '版面定位 JSON 缺少 q/questions 数组，请展开原始返回内容排查。',
      rawText,
      durationMs,
    };
  }

  const coordMode = detectResponseCoordMode(rawList, options?.imageSize, false);
  const filteredEdgeBoxes: BBox[] = [];
  const items: VlmLayoutQuestion[] = [];

  for (const item of rawList) {
    const normalized = normalizeLayoutQuestionItem(item, {
      imageSize: options?.imageSize,
      coordMode,
      onEdgeFiltered: (bbox) => filteredEdgeBoxes.push(bbox),
    });
    if (normalized) {
      items.push(normalized);
    }
  }

  const processedItems = postProcessLayoutQuestions(items);

  if (filteredEdgeBoxes.length > 0 && !options?.suppressEdgeLog) {
    appLogger.info('vlm', `已过滤 ${filteredEdgeBoxes.length} 个翻页边缘残片题框`, {
      stage: 'layout_fast',
      filteredCount: filteredEdgeBoxes.length,
      boxes: filteredEdgeBoxes.slice(0, 4),
    });
  }

  if (options?.truncated && processedItems.length === 0) {
    return {
      ok: false,
      error: '版面定位输出达到长度上限被截断，未能提取到完整题框，请重试或切换单次整页模式。',
      rawText,
      durationMs,
    };
  }

  return {
    ok: true,
    items: processedItems,
    rawText,
    durationMs,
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
const MAX_RETRY_AFTER_MS = 30_000;

export function assertAllowedVlmBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      '为保护 API 密钥安全，模型接口地址仅允许使用 https://（本地调试支持 localhost / 127.0.0.1 / 局域网地址）。',
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('模型接口地址不能包含内嵌用户名或密码。');
  }
  if (!isAllowedSyncUrl(rawUrl)) {
    throw new Error(
      '为保护 API 密钥安全，模型接口地址仅允许使用 https://（本地调试支持 localhost / 127.0.0.1 / 局域网地址）。',
    );
  }
  return rawUrl;
}

function stripGeminiKeyQueryParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.delete('key');
    parsed.searchParams.delete('api_key');
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return rawUrl;
  }
}

function sanitizeAndEncodeGeminiModelPath(model: string): string {
  const trimmedModel = (model.trim() || 'gemini-helium')
    .replace(/^\/+/, '')
    .replace(/[^A-Za-z0-9._:/-]/g, '');
  if (!trimmedModel) {
    throw new Error('模型名称无效');
  }
  const rawModelPath = trimmedModel.includes('/') ? trimmedModel : `models/${trimmedModel}`;
  return rawModelPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * 解析 HTTP Retry-After 响应头（支持数字秒数与 HTTP-date），并钳制在 [0, 30s] 范围内
 */
export function parseRetryAfterHeaderMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDateMs - nowMs));
}

function buildOpenAiEndpoint(baseUrl: string): string {
  const cleaned = assertAllowedVlmBaseUrl(
    (baseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  );
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  return `${cleaned}/chat/completions`;
}

/**
 * 拼接原生 Gemini generateContent 接口地址（鉴权改走 x-goog-api-key 请求头，不在 URL 中暴露密钥）
 */
function buildGeminiEndpoint(baseUrl: string, model: string): string {
  const cleanedBase = stripGeminiKeyQueryParams(
    assertAllowedVlmBaseUrl(
      (baseUrl.trim() || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
    ),
  );
  const modelPath = sanitizeAndEncodeGeminiModelPath(model);

  if (cleanedBase.includes(':generateContent')) {
    return cleanedBase;
  }
  if (/\/v1(?:beta|alpha)?$/i.test(cleanedBase)) {
    return `${cleanedBase}/${modelPath}:generateContent`;
  }
  return `${cleanedBase}/v1beta/${modelPath}:generateContent`;
}

/**
 * 拼接原生 Gemini SSE 流式接口地址（鉴权保留 x-goog-api-key 请求头）
 */
function buildGeminiStreamEndpoint(baseUrl: string, model: string): string {
  const cleanedBase = stripGeminiKeyQueryParams(
    assertAllowedVlmBaseUrl(
      (baseUrl.trim() || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
    ),
  );
  const modelPath = sanitizeAndEncodeGeminiModelPath(model);

  const appendAltSse = (url: string): string => {
    if (/[?&]alt=sse(?:&|$)/i.test(url)) return url;
    return url.includes('?') ? `${url}&alt=sse` : `${url}?alt=sse`;
  };

  if (cleanedBase.includes(':streamGenerateContent')) {
    return appendAltSse(cleanedBase);
  }
  if (cleanedBase.includes(':generateContent')) {
    return appendAltSse(cleanedBase.replace(':generateContent', ':streamGenerateContent'));
  }
  if (/\/v1(?:beta|alpha)?$/i.test(cleanedBase)) {
    return `${cleanedBase}/${modelPath}:streamGenerateContent?alt=sse`;
  }
  return `${cleanedBase}/v1beta/${modelPath}:streamGenerateContent?alt=sse`;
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
        error?: { message?: unknown } | string;
        message?: unknown;
      } | null;
      if (json && typeof json === 'object') {
        if (typeof json.error === 'string' && json.error) {
          return redactSensitiveErrorText(json.error).slice(0, 260);
        }
        if (
          json.error &&
          typeof json.error === 'object' &&
          typeof json.error.message === 'string' &&
          json.error.message
        ) {
          return redactSensitiveErrorText(json.error.message).slice(0, 260);
        }
        if (typeof json.message === 'string' && json.message) {
          return redactSensitiveErrorText(json.message).slice(0, 260);
        }
      }
    } catch {
      // 响应体非 JSON，回退截断文本
    }
    return redactSensitiveErrorText(text).slice(0, 260);
  } catch {
    return `HTTP ${response.status} ${response.statusText}`;
  }
}

class RetryableHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'RetryableHttpError';
  }
}

class ThinkingPatchRejectedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ThinkingPatchRejectedError';
  }
}

class MaxTokensOrTempRejectedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'MaxTokensOrTempRejectedError';
  }
}

interface VlmInvokeOutput {
  rawText: string;
  truncated: boolean;
  durationMs: number;
  usage?: VlmUsageSummary;
}

const PAGE_LAYOUT_TIMEOUT_MS = 45_000;
const PAGE_VLM_TIMEOUT_MS = 90_000;
const SINGLE_VLM_TIMEOUT_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = [1000, 2500] as const;

// 内存缓存已验证可用的思考候选索引（key = provider|baseUrl|model|thinkingMode|stream|sync），避免流式与非流式互相污染及阶段二反复踩 400
const verifiedThinkingCandidateCache = new Map<string, number>();
// 内存缓存要求 max_completion_tokens 且拒收 temperature 的 OpenAI 兼容模型（key = baseUrl|model）
const maxCompletionTokensModelCache = new Map<string, boolean>();

function buildThinkingCacheKey(
  config: VlmConfig,
  thinkingMode: ThinkingPreference,
  isStream: boolean,
): string {
  const modeTag = isStream ? 'stream' : 'sync';
  return `${config.provider}|${config.baseUrl.trim().toLowerCase()}|${config.model.trim().toLowerCase()}|${thinkingMode}|${modeTag}`;
}

/**
 * Gemini 2.5 等模型中 thinkingBudget 会计入 maxOutputTokens，携带正预算时自动加和防止 JSON 被截断
 */
function resolveGeminiMaxOutputTokens(
  baseMaxTokens: number,
  thinkingPatch: Record<string, unknown>,
): number {
  const tc = thinkingPatch.thinkingConfig;
  if (tc && typeof tc === 'object') {
    const budget = (tc as Record<string, unknown>).thinkingBudget;
    if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) {
      return baseMaxTokens + Math.round(budget);
    }
  }
  return baseMaxTokens;
}

function buildModelParamCacheKey(config: VlmConfig): string {
  return `${config.baseUrl.trim().toLowerCase()}|${config.model.trim().toLowerCase()}`;
}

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
 * 调用 OpenAI 兼容多模态 /chat/completions 接口（支持思考参数补丁、o1/o3/gpt-5 max_completion_tokens 适配、自动跳过 reasoning_content 并提取 Token 统计）
 */
async function requestOpenAiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal: AbortSignal,
  thinkingPatch: Record<string, unknown>,
  maxTokens: number,
  useMaxCompletionTokens: boolean,
): Promise<{ rawText: string; truncated: boolean; usage?: VlmUsageSummary }> {
  const endpoint = buildOpenAiEndpoint(config.baseUrl);
  const hasPatch = Object.keys(thinkingPatch).length > 0;
  const tokenAndTempFields: Record<string, unknown> = useMaxCompletionTokens
    ? { max_completion_tokens: maxTokens }
    : { temperature: 0.1, max_tokens: maxTokens };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: config.model.trim() || 'gpt-4o',
      ...tokenAndTempFields,
      ...thinkingPatch,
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
    if (response.status === 400 || response.status === 422) {
      // 欠费 / 模型不存在 / 上下文超限 / 内容审核等非参数型 400 立即失败，禁止做无效降级重试
      if (isNonParamHttp400Error(detail)) {
        throw new Error(msg);
      }
      if (!useMaxCompletionTokens && isMaxTokensOrTempRejectedError(detail)) {
        throw new MaxTokensOrTempRejectedError(msg, response.status);
      }
      if (hasPatch) {
        throw new ThinkingPatchRejectedError(msg, response.status);
      }
    }
    if (isRetryableStatus(response.status)) {
      throw new RetryableHttpError(
        msg,
        response.status,
        parseRetryAfterHeaderMs(response.headers.get('retry-after')),
      );
    }
    throw new Error(msg);
  }

  let data: {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
        reasoning_content?: string;
        reasoning?: string;
      };
    }>;
    usage?: Record<string, unknown>;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error('OpenAI 接口返回了非法的 JSON 响应体，请检查 Base URL 配置');
  }

  const firstChoice = data && typeof data === 'object' ? data.choices?.[0] : undefined;
  const truncated = firstChoice?.finish_reason === 'length';
  const rawText = extractOpenAiMessageText(firstChoice?.message);
  const usage = data && typeof data === 'object' ? extractOpenAiUsage(data) : undefined;

  return { rawText, truncated, usage };
}

/**
 * 调用 Gemini 原生 generateContent 接口（支持 thinkingConfig 补丁并提取 thoughtsTokenCount）
 */
async function requestGeminiVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal: AbortSignal,
  thinkingPatch: Record<string, unknown>,
  maxTokens: number,
): Promise<{ rawText: string; truncated: boolean; usage?: VlmUsageSummary }> {
  const { mimeType, base64Data } = parseDataUrl(imageDataUrl);
  const endpoint = buildGeminiEndpoint(config.baseUrl, config.model);
  const hasPatch = Object.keys(thinkingPatch).length > 0;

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
        maxOutputTokens: resolveGeminiMaxOutputTokens(maxTokens, thinkingPatch),
        responseMimeType: 'application/json',
        ...thinkingPatch,
      },
    }),
    signal,
  });

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response);
    const msg = `Gemini 接口请求失败（${response.status}）：${detail}`;
    if (response.status === 400 || response.status === 422) {
      if (isNonParamHttp400Error(detail)) {
        throw new Error(msg);
      }
      if (hasPatch) {
        throw new ThinkingPatchRejectedError(msg, response.status);
      }
    }
    if (isRetryableStatus(response.status)) {
      throw new RetryableHttpError(
        msg,
        response.status,
        parseRetryAfterHeaderMs(response.headers.get('retry-after')),
      );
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
    usageMetadata?: Record<string, unknown>;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error('Gemini 接口返回了非法的 JSON 响应体，请检查 Base URL 配置');
  }

  const candidate = data && typeof data === 'object' ? data.candidates?.[0] : undefined;
  const truncated = candidate?.finishReason === 'MAX_TOKENS';
  const parts = candidate?.content?.parts;
  const usage = data && typeof data === 'object' ? extractGeminiUsage(data) : undefined;

  if (!Array.isArray(parts)) {
    return { rawText: '', truncated, usage };
  }

  const rawText = parts
    .filter((part) => part && !part.thought && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();

  return { rawText, truncated, usage };
}

interface InvokeVlmOptions {
  stage: 'layout_fast' | 'single_pass' | 'single_crop';
  thinkingMode?: ThinkingPreference;
  maxTokens?: number;
  imageSize?: ImageDimensions;
  imageSizeKb?: number;
}

/**
 * 统一调用多模态视觉模型入口：
 * - 组合外部 AbortSignal 与硬超时（超时自动 abort() 释放并发槽）
 * - 按厂商方言注入思考控制参数并缓存已验证可用的候选索引，遇参数型 HTTP 400 / 422 自动降级，非参数型 400 立即中止
 * - 自动兼容 OpenAI 推理模型拒收 max_tokens / temperature 的 400 报错（切 max_completion_tokens 并省略 temperature）
 * - 对 429 / 5xx 执行轻量指数退避重试（最多 2 次）
 */
async function invokeVlm(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  options: InvokeVlmOptions,
): Promise<VlmInvokeOutput> {
  if (!config.apiKey || !config.apiKey.trim()) {
    throw new Error('尚未配置视觉大模型 API Key，请先前往设置页面完成配置。');
  }

  const thinkingMode: ThinkingPreference = options.thinkingMode ?? 'off';
  const maxTokens = options.maxTokens ?? 8192;
  const plan = buildThinkingPatchCandidates(
    config.provider,
    config.baseUrl,
    config.model,
    thinkingMode,
    { stream: false },
  );
  const thinkingCacheKey = buildThinkingCacheKey(config, thinkingMode, false);
  const modelParamCacheKey = buildModelParamCacheKey(config);
  const cachedCandIdx = verifiedThinkingCandidateCache.get(thinkingCacheKey);
  const startCandIdx =
    cachedCandIdx !== undefined && cachedCandIdx >= 0 && cachedCandIdx < plan.candidates.length
      ? cachedCandIdx
      : 0;
  let useMaxCompletionTokens =
    maxCompletionTokensModelCache.get(modelParamCacheKey) ??
    isOpenAiReasoningTokenParamModel(config.model);

  const startedAt = performance.now();
  const resolution =
    options.imageSize && options.imageSize.width > 0 && options.imageSize.height > 0
      ? `${options.imageSize.width}x${options.imageSize.height}`
      : 'unknown';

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

  let downgraded = startCandIdx > 0;

  try {
    for (let candIdx = startCandIdx; candIdx < plan.candidates.length; candIdx += 1) {
      const candidate = plan.candidates[candIdx];
      let shouldMoveToNextCandidate = false;
      let switchedTokenParamThisCandidate = false;

      for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
        try {
          const result =
            config.provider === 'gemini'
              ? await requestGeminiVlm(
                  imageDataUrl,
                  systemPrompt,
                  userPrompt,
                  config,
                  controller.signal,
                  candidate.patch,
                  maxTokens,
                )
              : await requestOpenAiVlm(
                  imageDataUrl,
                  systemPrompt,
                  userPrompt,
                  config,
                  controller.signal,
                  candidate.patch,
                  maxTokens,
                  useMaxCompletionTokens,
                );

          // 缓存已验证成功的思考参数候选索引，供后续阶段二并发小图直接命中
          verifiedThinkingCandidateCache.set(thinkingCacheKey, candIdx);

          const durationMs = Math.round(performance.now() - startedAt);
          appLogger.info(
            'vlm',
            `VLM ${options.stage} 成功 (${(durationMs / 1000).toFixed(2)}s)`,
            {
              stage: options.stage,
              provider: config.provider,
              dialect: plan.dialectId,
              model: config.model,
              thinkingMode,
              appliedPatch: candidate.label,
              cachedCandidate: startCandIdx > 0 && candIdx === startCandIdx,
              useMaxCompletionTokens: config.provider === 'openai' ? useMaxCompletionTokens : undefined,
              downgraded,
              resolution,
              ...(options.imageSizeKb ? { imageKb: options.imageSizeKb } : {}),
              durationMs,
              truncated: result.truncated,
              ...(result.usage ? { usage: result.usage } : {}),
            },
            { alwaysRecord: true },
          );

          return {
            rawText: result.rawText,
            truncated: result.truncated,
            durationMs,
            usage: result.usage,
          };
        } catch (err) {
          if (timedOut) {
            throw new Error(
              `AI 识别超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请检查网络或稍后重试。`,
            );
          }
          if (controller.signal.aborted) {
            throw err;
          }
          if (
            err instanceof MaxTokensOrTempRejectedError &&
            !useMaxCompletionTokens &&
            !switchedTokenParamThisCandidate
          ) {
            useMaxCompletionTokens = true;
            switchedTokenParamThisCandidate = true;
            maxCompletionTokensModelCache.set(modelParamCacheKey, true);
            appLogger.warn('vlm', '模型拒收 max_tokens/temperature，自动切换 max_completion_tokens 重试', {
              stage: options.stage,
              dialect: plan.dialectId,
              model: config.model,
              status: err.status,
              detail: err.message,
            });
            attempt -= 1;
            continue;
          }
          if (
            err instanceof ThinkingPatchRejectedError &&
            candIdx < plan.candidates.length - 1
          ) {
            const nextCandidate = plan.candidates[candIdx + 1];
            downgraded = true;
            // 若当前命中的是旧缓存候选，顺延记录降级后的目标索引
            verifiedThinkingCandidateCache.set(thinkingCacheKey, candIdx + 1);
            appLogger.warn('vlm', '思考控制参数不被当前接口支持，自动降级重试', {
              stage: options.stage,
              dialect: plan.dialectId,
              model: config.model,
              rejectedPatch: candidate.label,
              nextPatch: nextCandidate.label,
              status: err.status,
              detail: err.message,
            });
            shouldMoveToNextCandidate = true;
            break;
          }
          if (err instanceof RetryableHttpError && attempt < MAX_RETRY_ATTEMPTS) {
            const delayMs = err.retryAfterMs ?? RETRY_BACKOFF_MS[attempt] ?? 2500;
            appLogger.warn('vlm', `VLM 请求遇 HTTP ${err.status}，${delayMs}ms 后退避重试`, {
              stage: options.stage,
              model: config.model,
              attempt: attempt + 1,
              status: err.status,
              retryAfterMs: err.retryAfterMs ?? undefined,
            });
            await sleepWithAbort(delayMs, controller.signal);
            continue;
          }
          throw err;
        }
      }

      if (shouldMoveToNextCandidate) {
        continue;
      }
    }

    throw new Error('AI 识别请求失败，请重试。');
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    if (timedOut) {
      const timeoutErr = new Error(
        `AI 识别超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请检查网络或稍后重试。`,
      );
      appLogger.error('vlm', `VLM ${options.stage} 超时`, {
        stage: options.stage,
        dialect: plan.dialectId,
        model: config.model,
        thinkingMode,
        resolution,
        durationMs,
      });
      throw timeoutErr;
    }
    if (!controller.signal.aborted) {
      appLogger.error('vlm', `VLM ${options.stage} 请求失败`, {
        stage: options.stage,
        dialect: plan.dialectId,
        model: config.model,
        thinkingMode,
        downgraded,
        resolution,
        durationMs,
        error: err instanceof Error ? err.message : String(err),
      });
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
 * 阶段一：极速全页版面定位与圈画检测（仅输出题框/插图框与标记状态，不转写题干文字，硬超时 45s）
 */
export async function detectPageLayoutFast(
  imageDataUrl: string,
  config: VlmConfig,
  signal?: AbortSignal,
  imageSize?: ImageDimensions,
  options?: VlmCallOptions,
): Promise<VlmLayoutParseResult> {
  const userPrompt = appendFileSlicePromptHint(
    '按阅读顺序框出所有完整印刷体题目并逐题检查题号（例1/例2/变式/1.等）及题干是否有任意颜色圈画/打叉×/星号/下划线/手写演算，忽略翻页边缘残片。严格输出单行紧凑JSON：{"q":[{"l":"例2","b":[xmin,ymin,xmax,ymax],"f":[[...]],"m":"黑圈"}]}，无标记m填""，无插图f省略或[]，绝不转写题干。',
    options?.fileSlice,
  );

  const { rawText, truncated, durationMs } = await invokeVlm(
    imageDataUrl,
    PAGE_LAYOUT_SYSTEM_PROMPT,
    userPrompt,
    config,
    PAGE_LAYOUT_TIMEOUT_MS,
    signal,
    {
      stage: 'layout_fast',
      thinkingMode: options?.thinkingMode ?? 'off',
      maxTokens: 2048,
      imageSize,
      imageSizeKb: options?.imageSizeKb,
    },
  );

  return safeParseLayoutJson(rawText, durationMs, {
    imageSize,
    truncated,
  });
}

// ==================== SSE 真流式全页逐框定位 ====================

// 内存级缓存：记录当前会话中因 CORS / 网络 TypeError 导致原生 iframe 流式 fetch 失败的接口 origin，
// 后续同源请求直接跳过无效 iframe 探测，省去二次重传延迟
const corsFailedOrigins = new Set<string>();

function extractEndpointOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

interface NativeStreamFetchHandle {
  response: Response;
  cleanup: () => void;
}

class StreamFallbackError extends Error {
  constructor(
    message: string,
    readonly isCorsOrNetworkFailure = false,
  ) {
    super(message);
    this.name = 'StreamFallbackError';
  }
}

/**
 * 通过隐藏同源 about:blank iframe 绕过 CapacitorHttp 对全局 window.fetch 的整包缓冲，获取真实 ReadableStream。
 * - 跨 Realm 安全取消：在 iframe 内实例化 AbortController 并转发外部 AbortSignal，彻底规避 WKWebView 跨窗口 TypeError；
 * - 严格生命周期：cleanup() 仅在流 reader 读完/报错/取消的 finally 中执行，严禁在响应头到达时提前销毁 iframe。
 */
async function openNativeStreamFetch(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  externalSignal: AbortSignal,
): Promise<NativeStreamFetchHandle> {
  if (typeof document === 'undefined' || !document.body) {
    throw new StreamFallbackError('当前运行环境缺少 DOM，无法建立原生流式通道');
  }

  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.src = 'about:blank';
  document.body.appendChild(iframe);

  const iframeWin = iframe.contentWindow as (Window & typeof globalThis) | null;
  if (
    !iframeWin ||
    typeof iframeWin.fetch !== 'function' ||
    typeof iframeWin.AbortController !== 'function'
  ) {
    iframe.remove();
    throw new StreamFallbackError('无法获取未补丁的原生 fetch 通道');
  }

  const innerController = new iframeWin.AbortController();
  let cleaned = false;

  const onExternalAbort = () => {
    try {
      innerController.abort();
    } catch {
      // 忽略已卸载 iframe 的中止异常
    }
  };

  if (externalSignal.aborted) {
    onExternalAbort();
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    externalSignal.removeEventListener('abort', onExternalAbort);
    try {
      if (!innerController.signal.aborted) {
        innerController.abort();
      }
    } catch {
      // 忽略已回收上下文
    }
    iframe.remove();
  };

  try {
    const response = await iframeWin.fetch(url, {
      ...init,
      signal: innerController.signal,
    });
    return { response, cleanup };
  } catch (err) {
    cleanup();
    if (externalSignal.aborted) {
      throw err;
    }
    // 兼容跨 iframe Realm 的 TypeError 实例识别（iframeWin.TypeError !== window.TypeError）
    const errName =
      err && typeof err === 'object' && 'name' in err
        ? String((err as { name?: unknown }).name)
        : '';
    const errMsg =
      err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message)
        : '';
    const isCorsOrNetworkTypeError =
      err instanceof TypeError ||
      errName === 'TypeError' ||
      /failed to fetch|load failed|networkerror|network request failed|cors/i.test(errMsg);
    if (isCorsOrNetworkTypeError) {
      const origin = extractEndpointOrigin(url);
      if (origin) {
        corsFailedOrigins.add(origin);
      }
    }
    throw new StreamFallbackError(
      errMsg || '原生流式 fetch 建立失败（可能受 CORS 或网络限制）',
      isCorsOrNetworkTypeError,
    );
  }
}

/**
 * 抗干扰增量 JSON 题框提取器：
 * - 自动跳过开头的 <think>...</think> 思考块与 Markdown ```json 围栏；
 * - 兼容 {"q": [...]} / {"questions": [...]} / {"items": [...]} 与顶层数组 [...]；
 * - 引号与转义感知地按数组内相对大括号深度（0 -> 1 -> ... -> 0）逐个切出闭合单题对象并即时推送。
 */
class IncrementalQuestionExtractor {
  private buffer = '';
  private phase: 'seek_array' | 'in_array' | 'done' = 'seek_array';
  private cursor = 0;
  private inString = false;
  private escaped = false;
  private objDepth = 0;
  private objStart = -1;
  private readonly emitted: VlmLayoutQuestion[] = [];
  private readonly parsedRawObjects: unknown[] = [];
  private filteredEdgeCount = 0;

  constructor(private readonly imageSize?: ImageDimensions) {}

  getEmittedItems(): VlmLayoutQuestion[] {
    return this.emitted.slice();
  }

  getFilteredEdgeCount(): number {
    return this.filteredEdgeCount;
  }

  push(delta: string): VlmLayoutQuestion[] {
    if (!delta || this.phase === 'done') return [];
    this.buffer += delta;

    if (this.phase === 'seek_array') {
      if (!this.tryLocateQuestionsArray()) {
        return [];
      }
    }

    return this.scanArrayObjects();
  }

  private tryLocateQuestionsArray(): boolean {
    let idx = this.cursor;
    const buf = this.buffer;
    const len = buf.length;

    // 若尚未定位到数组且缓冲区内出现任意孤立 </think>，直接跳过至最后一个 </think> 之后
    const lowerBuf = buf.toLowerCase();
    const lastCloseThinkIdx = lowerBuf.lastIndexOf('</think>');
    if (lastCloseThinkIdx >= idx) {
      idx = lastCloseThinkIdx + '</think>'.length;
    }

    while (idx < len) {
      // 跳过空白
      while (idx < len && /\s/.test(buf[idx])) {
        idx += 1;
      }
      if (idx >= len) {
        this.cursor = idx;
        return false;
      }

      // 跳过开头 <think>...</think> 块（未闭合时暂停等待后续分片）
      if (buf[idx] === '<') {
        const restLower = lowerBuf.slice(idx);
        if (restLower.startsWith('<think')) {
          const closeIdx = restLower.indexOf('</think>');
          if (closeIdx === -1) {
            this.cursor = idx;
            return false;
          }
          idx += closeIdx + '</think>'.length;
          continue;
        }
        // 可能是截断到一半的 "<th" 开头标签，且尚未遇到 JSON 符号，等待更多数据
        if ('<think'.startsWith(restLower)) {
          this.cursor = idx;
          return false;
        }
      }

      // 跳过 Markdown 代码围栏（```json / ```）
      if (buf.startsWith('```', idx)) {
        const nl = buf.indexOf('\n', idx + 3);
        if (nl === -1) {
          this.cursor = idx;
          return false;
        }
        idx = nl + 1;
        continue;
      }
      if (buf[idx] === '`' && buf.length - idx < 3) {
        this.cursor = idx;
        return false;
      }

      // 顶层直接是数组 [...]：前瞻跳过空白，仅当紧跟 '{' 或 ']' 才判定为题目数组，避免闲聊前缀中的 [xmin, ymin] 误触发
      if (buf[idx] === '[') {
        let peek = idx + 1;
        while (peek < len && /\s/.test(buf[peek])) {
          peek += 1;
        }
        if (peek >= len) {
          this.cursor = idx;
          return false;
        }
        if (buf[peek] === '{' || buf[peek] === ']') {
          this.phase = 'in_array';
          this.cursor = idx + 1;
          return true;
        }
        idx += 1;
        continue;
      }

      // 顶层是对象 {"q": [...]}、{"questions": [...]} 或 {"items": [...]}
      if (buf[idx] === '{') {
        const tail = buf.slice(idx);
        const match = /(?:"q"|"questions"|"items")\s*:\s*\[/.exec(tail);
        if (match) {
          this.phase = 'in_array';
          this.cursor = idx + match.index + match[0].length;
          return true;
        }
        this.cursor = idx;
        return false;
      }

      // 忽略外层闲聊前缀，向前寻找到下一个可能的标签/围栏/JSON 起点
      const nextSpecial = buf.slice(idx + 1).search(/[<`{\[]/);
      if (nextSpecial === -1) {
        this.cursor = len;
        return false;
      }
      idx += 1 + nextSpecial;
    }

    this.cursor = idx;
    return false;
  }

  private scanArrayObjects(): VlmLayoutQuestion[] {
    const newlyEmitted: VlmLayoutQuestion[] = [];
    const buf = this.buffer;
    const len = buf.length;

    for (let i = this.cursor; i < len; i += 1) {
      const ch = buf[i];

      if (this.objDepth === 0) {
        if (ch === '{') {
          this.objDepth = 1;
          this.objStart = i;
          this.inString = false;
          this.escaped = false;
        } else if (ch === ']') {
          this.phase = 'done';
          this.cursor = i + 1;
          return newlyEmitted;
        }
        continue;
      }

      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === '\\') {
          this.escaped = true;
        } else if (ch === '"') {
          this.inString = false;
        }
        continue;
      }

      if (ch === '"') {
        this.inString = true;
      } else if (ch === '{') {
        this.objDepth += 1;
      } else if (ch === '}') {
        this.objDepth -= 1;
        if (this.objDepth === 0 && this.objStart !== -1) {
          const rawObj = buf.slice(this.objStart, i + 1);
          this.objStart = -1;
          const parsedItem = this.parseSingleObject(rawObj);
          if (parsedItem) {
            this.emitted.push(parsedItem);
            newlyEmitted.push(parsedItem);
          }
        }
      }
    }

    this.cursor = len;
    return newlyEmitted;
  }

  private parseSingleObject(rawObj: string): VlmLayoutQuestion | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripTrailingCommasOutsideStrings(rawObj));
    } catch {
      try {
        parsed = JSON.parse(repairJsonTextForLatex(rawObj));
      } catch {
        return null;
      }
    }

    // 对累计已解析对象统一判定坐标系，且流式阶段要求 >=2 个强像素框才升级像素坐标，防首框单点越界引发跳框
    this.parsedRawObjects.push(parsed);
    const coordMode = detectResponseCoordMode(
      this.parsedRawObjects,
      this.imageSize,
      false,
      true,
    );
    const normalized = normalizeLayoutQuestionItem(parsed, {
      imageSize: this.imageSize,
      coordMode,
      onEdgeFiltered: () => {
        this.filteredEdgeCount += 1;
      },
    });
    if (!normalized) return null;

    return {
      ...normalized,
      tempId: generateLocalId('draft'),
    };
  }
}

function computeBBoxIoU(a: BBox, b: BBox): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

/**
 * 将流结束后全量解析结果与已流式推送的题框做去重校对，保留已推送题目的稳定 tempId
 */
function reconcileStreamedLayoutItems(
  streamed: VlmLayoutQuestion[],
  fullParsed: VlmLayoutQuestion[],
): VlmLayoutQuestion[] {
  const usedStreamed = new Set<number>();
  return fullParsed.map((item) => {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < streamed.length; i += 1) {
      if (usedStreamed.has(i)) continue;
      const score = computeBBoxIoU(item.bbox, streamed[i].bbox);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1 && bestScore >= 0.65 && streamed[bestIdx].tempId) {
      usedStreamed.add(bestIdx);
      return {
        ...item,
        tempId: streamed[bestIdx].tempId,
      };
    }
    return {
      ...item,
      tempId: item.tempId ?? generateLocalId('draft'),
    };
  });
}

function extractOpenAiDeltaText(delta: unknown): { text: string; sawReasoning: boolean } {
  if (!delta || typeof delta !== 'object') {
    return { text: '', sawReasoning: false };
  }
  const d = delta as {
    content?: string | Array<{ type?: string; text?: string }>;
    reasoning_content?: string;
    reasoning?: string;
  };
  const sawReasoning = Boolean(
    (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0) ||
      (typeof d.reasoning === 'string' && d.reasoning.length > 0),
  );
  if (typeof d.content === 'string') {
    return { text: d.content, sawReasoning };
  }
  if (Array.isArray(d.content)) {
    const text = d.content
      .filter((part) => {
        const type = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
        return type !== 'reasoning' && type !== 'thinking' && type !== 'thought';
      })
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('');
    return { text, sawReasoning };
  }
  return { text: '', sawReasoning };
}

interface StreamLayoutAttemptResult {
  rawText: string;
  truncated: boolean;
  usage?: VlmUsageSummary;
  streamedItems: VlmLayoutQuestion[];
  filteredEdgeCount: number;
  firstBoxMs?: number;
  sawReasoning: boolean;
  wasNonStreamJson: boolean;
}

/**
 * 同步清理 SSE 流生命周期资源（移除监听、中止请求、销毁隐藏 iframe），
 * 再非阻塞取消并释放 reader，避免 reader.cancel() 挂起阻断 cleanup()。
 */
export function finalizeStreamReader(
  cleanup: () => void,
  reader: ReadableStreamDefaultReader<Uint8Array> | null,
): void {
  cleanup();
  if (reader) {
    void reader.cancel().catch(() => {
      // 忽略已结束或中止流的取消异常
    });
    try {
      reader.releaseLock();
    } catch {
      // 忽略仍处于取消中的锁释放异常
    }
  }
}

async function requestLayoutStreamOnce(
  imageDataUrl: string,
  systemPrompt: string,
  userPrompt: string,
  config: VlmConfig,
  signal: AbortSignal,
  thinkingPatch: Record<string, unknown>,
  maxTokens: number,
  useMaxCompletionTokens: boolean,
  imageSize: ImageDimensions | undefined,
  startedAt: number,
  onItem: (item: VlmLayoutQuestion) => void,
): Promise<StreamLayoutAttemptResult> {
  const isGemini = config.provider === 'gemini';
  const hasPatch = Object.keys(thinkingPatch).length > 0;
  let endpoint: string;
  let headers: Record<string, string>;
  let body: string;

  if (isGemini) {
    const { mimeType, base64Data } = parseDataUrl(imageDataUrl);
    endpoint = buildGeminiStreamEndpoint(config.baseUrl, config.model);
    headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey.trim(),
    };
    body = JSON.stringify({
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
        maxOutputTokens: resolveGeminiMaxOutputTokens(maxTokens, thinkingPatch),
        responseMimeType: 'application/json',
        ...thinkingPatch,
      },
    });
  } else {
    endpoint = buildOpenAiEndpoint(config.baseUrl);
    const tokenAndTempFields: Record<string, unknown> = useMaxCompletionTokens
      ? { max_completion_tokens: maxTokens }
      : { temperature: 0.1, max_tokens: maxTokens };
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey.trim()}`,
    };
    body = JSON.stringify({
      model: config.model.trim() || 'gpt-4o',
      stream: true,
      ...tokenAndTempFields,
      ...thinkingPatch,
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
    });
  }

  const { response, cleanup } = await openNativeStreamFetch(
    endpoint,
    { method: 'POST', headers, body },
    signal,
  );

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    if (!response.ok) {
      const detail = await extractHttpErrorDetail(response);
      const prefix = isGemini ? 'Gemini' : 'OpenAI';
      const msg = `${prefix} 接口请求失败（${response.status}）：${detail}`;
      // 服务端不支持流式端点或显式拒收 stream 参数时，无感降级至非流式接口
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status === 501 ||
        ((response.status === 400 || response.status === 422) &&
          /\bstream(?:ing|GenerateContent)?\b/i.test(detail))
      ) {
        throw new StreamFallbackError(msg);
      }
      if (response.status === 400 || response.status === 422) {
        if (isNonParamHttp400Error(detail)) {
          throw new Error(msg);
        }
        if (!isGemini && !useMaxCompletionTokens && isMaxTokensOrTempRejectedError(detail)) {
          throw new MaxTokensOrTempRejectedError(msg, response.status);
        }
        if (hasPatch) {
          throw new ThinkingPatchRejectedError(msg, response.status);
        }
      }
      if (isRetryableStatus(response.status)) {
        throw new RetryableHttpError(
          msg,
          response.status,
          parseRetryAfterHeaderMs(response.headers.get('retry-after')),
        );
      }
      throw new Error(msg);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // 若服务端忽略 stream: true 直接返回 application/json，直接按非流式 JSON 解析
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      let data: Record<string, unknown> | null = null;
      try {
        data = (await response.json()) as Record<string, unknown> | null;
      } catch {
        throw new Error('模型接口返回了非法的 JSON 响应体，请检查 Base URL 配置');
      }
      if (!data || typeof data !== 'object') {
        throw new Error('模型接口返回了空的 JSON 响应体，请检查 Base URL 配置');
      }
      if (isGemini) {
        const candidates = data.candidates as
          | Array<{
              finishReason?: string;
              content?: { parts?: Array<{ text?: string; thought?: boolean }> };
            }>
          | undefined;
        const cand = candidates?.[0];
        const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
        const rawText = parts
          .filter((p) => p && !p.thought && typeof p.text === 'string')
          .map((p) => p.text ?? '')
          .join('\n')
          .trim();
        return {
          rawText,
          truncated: cand?.finishReason === 'MAX_TOKENS',
          usage: extractGeminiUsage(data),
          streamedItems: [],
          filteredEdgeCount: 0,
          sawReasoning: parts.some((p) => Boolean(p?.thought)),
          wasNonStreamJson: true,
        };
      } else {
        const choices = data.choices as
          | Array<{ finish_reason?: string | null; message?: unknown }>
          | undefined;
        const firstChoice = choices?.[0];
        return {
          rawText: extractOpenAiMessageText(firstChoice?.message),
          truncated: firstChoice?.finish_reason === 'length',
          usage: extractOpenAiUsage(data),
          streamedItems: [],
          filteredEdgeCount: 0,
          sawReasoning: false,
          wasNonStreamJson: true,
        };
      }
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new StreamFallbackError('响应未提供 ReadableStream body');
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const extractor = new IncrementalQuestionExtractor(imageSize);

    let lineBuffer = '';
    let eventDataLines: string[] = [];
    let fullContent = '';
    let truncated = false;
    let usage: VlmUsageSummary | undefined;
    let firstBoxMs: number | undefined;
    let sawReasoning = false;
    let streamDone = false;

    const handleSseDataLine = (payloadText: string) => {
      const trimmed = payloadText.trim();
      if (!trimmed) return;
      if (trimmed === '[DONE]') {
        streamDone = true;
        return;
      }

      let chunkJson: unknown;
      try {
        chunkJson = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!chunkJson || typeof chunkJson !== 'object') return;

      let textDelta = '';
      if (isGemini) {
        const g = chunkJson as {
          candidates?: Array<{
            finishReason?: string;
            content?: { parts?: Array<{ text?: string; thought?: boolean }> };
          }>;
          usageMetadata?: Record<string, unknown>;
        };
        const cand = g.candidates?.[0];
        if (cand?.finishReason === 'MAX_TOKENS') {
          truncated = true;
        }
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part?.thought === true) {
              sawReasoning = true;
              continue;
            }
            if (typeof part?.text === 'string' && part.text) {
              textDelta += part.text;
            }
          }
        }
        const u = extractGeminiUsage(g);
        if (u) usage = u;
      } else {
        const o = chunkJson as {
          choices?: Array<{
            finish_reason?: string | null;
            delta?: unknown;
            message?: unknown;
          }>;
          usage?: Record<string, unknown>;
        };
        const first = o.choices?.[0];
        if (first?.finish_reason === 'length') {
          truncated = true;
        }
        if (first?.delta) {
          const extracted = extractOpenAiDeltaText(first.delta);
          if (extracted.sawReasoning) sawReasoning = true;
          textDelta = extracted.text;
        } else if (first?.message) {
          textDelta = extractOpenAiMessageText(first.message);
        }
        const u = extractOpenAiUsage(o);
        if (u) usage = u;
      }

      if (textDelta) {
        fullContent += textDelta;
        const emittedNow = extractor.push(textDelta);
        for (const item of emittedNow) {
          if (firstBoxMs === undefined) {
            firstBoxMs = Math.round(performance.now() - startedAt);
          }
          onItem(item);
        }
      }
    };

    const flushSseEvent = () => {
      if (eventDataLines.length === 0) return;
      const payload = eventDataLines.join('\n');
      eventDataLines = [];
      handleSseDataLine(payload);
    };

    const pushSseLine = (rawLine: string) => {
      const line = rawLine.replace(/\r$/, '');
      if (line === '') {
        flushSseEvent();
        return;
      }
      if (line.startsWith('data:')) {
        const val = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
        eventDataLines.push(val);
      }
    };

    const drainLines = (flushRemainder: boolean) => {
      let nlIdx = lineBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = lineBuffer.slice(0, nlIdx);
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        pushSseLine(line);
        if (streamDone) return;
        nlIdx = lineBuffer.indexOf('\n');
      }
      if (flushRemainder) {
        if (lineBuffer.length > 0) {
          const rem = lineBuffer;
          lineBuffer = '';
          pushSseLine(rem);
        }
        flushSseEvent();
      }
    };

    while (!streamDone) {
      const { value, done } = await reader.read();
      if (done) {
        const trailing = decoder.decode();
        if (trailing) {
          lineBuffer += trailing;
        }
        drainLines(true);
        break;
      }
      if (value && value.byteLength > 0) {
        lineBuffer += decoder.decode(value, { stream: true });
        drainLines(false);
      }
    }

    return {
      rawText: fullContent,
      truncated,
      usage,
      streamedItems: extractor.getEmittedItems(),
      filteredEdgeCount: extractor.getFilteredEdgeCount(),
      firstBoxMs,
      sawReasoning,
      wasNonStreamJson: false,
    };
  } finally {
    finalizeStreamReader(cleanup, reader);
  }
}

/**
 * 阶段一 SSE 真流式全页版面定位：
 * - 通过同源隐藏 iframe 原生 fetch 绕过 CapacitorHttp 缓冲，逐框即时回调 onItem(item)；
 * - 流结束后执行全量 safeParseLayoutJson 校对去重并保持已推送题目的稳定 tempId；
 * - 遇 CORS/无 body/流式未提取到合法题框（非主动取消、非确定性鉴权/欠费 4xx）时自动无感回退至非流式 detectPageLayoutFast。
 */
export async function detectPageLayoutFastStream(
  imageDataUrl: string,
  config: VlmConfig,
  signal: AbortSignal | undefined,
  imageSize: ImageDimensions | undefined,
  options: VlmCallOptions | undefined,
  onItem: (item: VlmLayoutQuestion) => void,
): Promise<VlmLayoutParseResult> {
  if (!config.apiKey || !config.apiKey.trim()) {
    throw new Error('尚未配置视觉大模型 API Key，请先前往设置页面完成配置。');
  }

  const userPrompt = appendFileSlicePromptHint(
    '按阅读顺序框出所有完整印刷体题目并逐题检查题号（例1/例2/变式/1.等）及题干是否有任意颜色圈画/打叉×/星号/下划线/手写演算，忽略翻页边缘残片。严格输出单行紧凑JSON：{"q":[{"l":"例2","b":[xmin,ymin,xmax,ymax],"f":[[...]],"m":"黑圈"}]}，无标记m填""，无插图f省略或[]，绝不转写题干。',
    options?.fileSlice,
  );

  const thinkingMode: ThinkingPreference = options?.thinkingMode ?? 'off';
  const maxTokens = 2048;
  const plan = buildThinkingPatchCandidates(
    config.provider,
    config.baseUrl,
    config.model,
    thinkingMode,
    { stream: true },
  );
  const streamEndpoint =
    config.provider === 'gemini'
      ? buildGeminiStreamEndpoint(config.baseUrl, config.model)
      : buildOpenAiEndpoint(config.baseUrl);
  const endpointOrigin = extractEndpointOrigin(streamEndpoint);

  // 会话内若该 origin 曾因 CORS / 网络 TypeError 触发非流式兜底，直接跳过无效 iframe 探测，省去二次重传延迟
  if (endpointOrigin && corsFailedOrigins.has(endpointOrigin)) {
    appLogger.info(
      'vlm',
      `命中会话级流式 CORS 回退缓存（${endpointOrigin}），跳过 iframe 探测直走非流式通道`,
      {
        stage: 'layout_stream',
        provider: config.provider,
        dialect: plan.dialectId,
        model: config.model,
        thinkingMode,
        origin: endpointOrigin,
        cachedCorsFallback: true,
      },
      { alwaysRecord: true },
    );
    return detectPageLayoutFast(imageDataUrl, config, signal, imageSize, options);
  }

  const thinkingCacheKey = buildThinkingCacheKey(config, thinkingMode, true);
  const modelParamCacheKey = buildModelParamCacheKey(config);
  const cachedCandIdx = verifiedThinkingCandidateCache.get(thinkingCacheKey);
  const startCandIdx =
    cachedCandIdx !== undefined && cachedCandIdx >= 0 && cachedCandIdx < plan.candidates.length
      ? cachedCandIdx
      : 0;
  let useMaxCompletionTokens =
    maxCompletionTokensModelCache.get(modelParamCacheKey) ??
    isOpenAiReasoningTokenParamModel(config.model);

  const startedAt = performance.now();
  const resolution =
    imageSize && imageSize.width > 0 && imageSize.height > 0
      ? `${imageSize.width}x${imageSize.height}`
      : 'unknown';

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PAGE_LAYOUT_TIMEOUT_MS);

  let downgraded = startCandIdx > 0;
  let fallbackReason: string | null = null;
  let fallbackWasCorsOrNetwork = false;
  let streamResult: StreamLayoutAttemptResult | null = null;
  let appliedPatchLabel = plan.candidates[startCandIdx]?.label ?? 'default';

  try {
    for (let candIdx = startCandIdx; candIdx < plan.candidates.length; candIdx += 1) {
      const candidate = plan.candidates[candIdx];
      appliedPatchLabel = candidate.label;
      let shouldMoveToNextCandidate = false;
      let switchedTokenParamThisCandidate = false;

      for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
        try {
          streamResult = await requestLayoutStreamOnce(
            imageDataUrl,
            PAGE_LAYOUT_SYSTEM_PROMPT,
            userPrompt,
            config,
            controller.signal,
            candidate.patch,
            maxTokens,
            useMaxCompletionTokens,
            imageSize,
            startedAt,
            onItem,
          );
          verifiedThinkingCandidateCache.set(thinkingCacheKey, candIdx);
          break;
        } catch (err) {
          if (timedOut) {
            throw new Error(
              `AI 识别超时（超过 ${Math.round(PAGE_LAYOUT_TIMEOUT_MS / 1000)} 秒），请检查网络或稍后重试。`,
            );
          }
          if (controller.signal.aborted) {
            throw err;
          }
          if (err instanceof StreamFallbackError) {
            fallbackReason = err.message;
            fallbackWasCorsOrNetwork = err.isCorsOrNetworkFailure;
            break;
          }
          if (
            err instanceof MaxTokensOrTempRejectedError &&
            !useMaxCompletionTokens &&
            !switchedTokenParamThisCandidate
          ) {
            useMaxCompletionTokens = true;
            switchedTokenParamThisCandidate = true;
            maxCompletionTokensModelCache.set(modelParamCacheKey, true);
            attempt -= 1;
            continue;
          }
          if (
            err instanceof ThinkingPatchRejectedError &&
            candIdx < plan.candidates.length - 1
          ) {
            downgraded = true;
            verifiedThinkingCandidateCache.set(thinkingCacheKey, candIdx + 1);
            appLogger.warn('vlm', '流式定位思考参数不被支持，自动降级重试', {
              stage: 'layout_stream',
              dialect: plan.dialectId,
              model: config.model,
              rejectedPatch: candidate.label,
              nextPatch: plan.candidates[candIdx + 1].label,
              status: err.status,
            });
            shouldMoveToNextCandidate = true;
            break;
          }
          if (err instanceof RetryableHttpError && attempt < MAX_RETRY_ATTEMPTS) {
            const delayMs = err.retryAfterMs ?? RETRY_BACKOFF_MS[attempt] ?? 2500;
            await sleepWithAbort(delayMs, controller.signal);
            continue;
          }
          throw err;
        }
      }

      if (streamResult || fallbackReason) {
        break;
      }
      if (shouldMoveToNextCandidate) {
        continue;
      }
    }
  } catch (outerErr) {
    if (timedOut) {
      throw new Error(
        `AI 识别超时（超过 ${Math.round(PAGE_LAYOUT_TIMEOUT_MS / 1000)} 秒），请检查网络或稍后重试。`,
      );
    }
    throw outerErr;
  } finally {
    window.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  // 流式通道失败（CORS/无 body/TypeError）时无感回退至非流式 CapacitorHttp detectPageLayoutFast
  if (fallbackReason || !streamResult) {
    appLogger.warn('vlm', 'SSE 流式定位不可用，自动无感回退非流式接口', {
      stage: 'layout_stream',
      provider: config.provider,
      dialect: plan.dialectId,
      model: config.model,
      ...(endpointOrigin ? { origin: endpointOrigin } : {}),
      ...(fallbackWasCorsOrNetwork && endpointOrigin ? { cachedCorsOrigin: endpointOrigin } : {}),
      reason: fallbackReason ?? '未获得流式响应',
    });
    return detectPageLayoutFast(imageDataUrl, config, signal, imageSize, options);
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const fullParsed = safeParseLayoutJson(streamResult.rawText, durationMs, {
    imageSize,
    truncated: streamResult.truncated,
    suppressEdgeLog: streamResult.filteredEdgeCount > 0,
  });

  if (streamResult.filteredEdgeCount > 0) {
    appLogger.info('vlm', `流式定位已过滤 ${streamResult.filteredEdgeCount} 个翻页边缘残片题框`, {
      stage: 'layout_stream',
      filteredCount: streamResult.filteredEdgeCount,
    });
  }

  // 流结束但既无流式题框也无全量合法题框（非主动取消），再无感回退一次非流式接口兜底
  const hasFullItems = fullParsed.ok && fullParsed.items.length > 0;
  const hasStreamedItems = streamResult.streamedItems.length > 0;
  if (!hasFullItems && !hasStreamedItems) {
    // 若服务端明确返回了合法的空数组 {"questions": []}，直接信任空结果，不再重复请求
    if (fullParsed.ok && fullParsed.items.length === 0) {
      appLogger.info(
        'vlm',
        `VLM layout_stream 完成（0 题，${(durationMs / 1000).toFixed(2)}s）`,
        {
          stage: 'layout_stream',
          provider: config.provider,
          dialect: plan.dialectId,
          model: config.model,
          appliedPatch: appliedPatchLabel,
          durationMs,
          sawReasoning: streamResult.sawReasoning,
          ...(streamResult.usage ? { usage: streamResult.usage } : {}),
        },
        { alwaysRecord: true },
      );
      return fullParsed;
    }

    appLogger.warn('vlm', 'SSE 流式定位未提取到合法题框，自动回退非流式接口重试', {
      stage: 'layout_stream',
      provider: config.provider,
      dialect: plan.dialectId,
      model: config.model,
      durationMs,
      parseError: fullParsed.ok ? 'empty' : fullParsed.error,
    });
    return detectPageLayoutFast(imageDataUrl, config, signal, imageSize, options);
  }

  // 若服务端以非流式 JSON 返回，一次性把解析到的题框补发给画布
  if (streamResult.wasNonStreamJson && fullParsed.ok) {
    const withIds = fullParsed.items.map((item) => ({
      ...item,
      tempId: item.tempId ?? generateLocalId('draft'),
    }));
    for (const item of withIds) {
      onItem(item);
    }
    appLogger.info(
      'vlm',
      `VLM layout_stream（服务端返回整包 JSON，${withIds.length} 题，${(durationMs / 1000).toFixed(2)}s）`,
      {
        stage: 'layout_stream',
        provider: config.provider,
        dialect: plan.dialectId,
        model: config.model,
        appliedPatch: appliedPatchLabel,
        resolution,
        durationMs,
        ...(streamResult.usage ? { usage: streamResult.usage } : {}),
      },
      { alwaysRecord: true },
    );
    return {
      ok: true,
      items: withIds,
      rawText: streamResult.rawText,
      durationMs,
    };
  }

  // 正常流式完成：以全量解析为准并与已推送题框校对去重，保留稳定 tempId；若全量 JSON 末尾被截断但流式已切出有效题框，同样走几何后处理门控
  const finalItems = fullParsed.ok
    ? reconcileStreamedLayoutItems(streamResult.streamedItems, fullParsed.items)
    : postProcessLayoutQuestions(streamResult.streamedItems);

  appLogger.info(
    'vlm',
    `VLM layout_stream 成功 (${finalItems.length} 题，首框 ${streamResult.firstBoxMs !== undefined ? `${(streamResult.firstBoxMs / 1000).toFixed(2)}s` : 'N/A'}，总计 ${(durationMs / 1000).toFixed(2)}s)`,
    {
      stage: 'layout_stream',
      provider: config.provider,
      dialect: plan.dialectId,
      model: config.model,
      thinkingMode,
      appliedPatch: appliedPatchLabel,
      downgraded,
      resolution,
      ...(options?.imageSizeKb ? { imageKb: options.imageSizeKb } : {}),
      streamedCount: streamResult.streamedItems.length,
      finalCount: finalItems.length,
      ...(streamResult.firstBoxMs !== undefined ? { firstBoxMs: streamResult.firstBoxMs } : {}),
      durationMs,
      sawReasoning: streamResult.sawReasoning,
      truncated: streamResult.truncated,
      ...(streamResult.usage ? { usage: streamResult.usage } : {}),
    },
    { alwaysRecord: true },
  );

  return {
    ok: true,
    items: finalItems,
    rawText: streamResult.rawText,
    durationMs,
  };
}

/**
 * 单次整页模式：一次识别整张归一化原图中的所有完整印刷体题目并标注每题是否含人工错题标记（硬超时 90s）
 */
export async function recognizeMistakesFromImage(
  imageDataUrl: string,
  config: VlmConfig,
  signal?: AbortSignal,
  imageSize?: ImageDimensions,
  options?: VlmCallOptions,
): Promise<VlmParseResult> {
  const userPrompt = appendFileSlicePromptHint(
    '请按阅读顺序识别并框出图片中所有完整的印刷体题目（不要跳过未画圈的题，严禁把手写步骤单独识别成题）。为每道题准确填写 is_marked（是否有画圈/打叉/星号/红笔批注/荧光笔等手写错题标记）及简短 mark_reason，彻底剔除手写答案还原空白原题且不要生成解析；所有坐标必须使用 0 到 1000 的整数归一化坐标 [xmin, ymin, xmax, ymax]（左、上、右、下）。',
    options?.fileSlice,
  );

  const { rawText, truncated, durationMs } = await invokeVlm(
    imageDataUrl,
    PAGE_RECOGNITION_SYSTEM_PROMPT,
    userPrompt,
    config,
    PAGE_VLM_TIMEOUT_MS,
    signal,
    {
      stage: 'single_pass',
      thinkingMode: options?.thinkingMode ?? 'off',
      maxTokens: 8192,
      imageSize,
      imageSizeKb: options?.imageSizeKb,
    },
  );

  const parsed = safeParseVlmJson(rawText, {
    isSingleCrop: false,
    imageSize,
    truncated,
  });
  return { ...parsed, durationMs };
}

/**
 * 将单题裁剪图中的相对 0-1000 插图坐标（内部 [ymin, xmin, ymax, xmax]）映射回整页原图的 0-1000 坐标系
 */
export function mapLocalBBoxToPage(localBBox: BBox, questionBBox: BBox): BBox {
  const safeQ = normalizeBBox(questionBBox);
  const safeLocal = normalizeBBox(localBBox);
  const [qYmin, qXmin, qYmax, qXmax] = safeQ;
  const qH = Math.max(1, qYmax - qYmin);
  const qW = Math.max(1, qXmax - qXmin);

  const mapped = normalizeBBox([
    qYmin + (safeLocal[0] / 1000) * qH,
    qXmin + (safeLocal[1] / 1000) * qW,
    qYmin + (safeLocal[2] / 1000) * qH,
    qXmin + (safeLocal[3] / 1000) * qW,
  ]);
  return [
    clampCoord1000(mapped[0]),
    clampCoord1000(mapped[1]),
    clampCoord1000(mapped[2]),
    clampCoord1000(mapped[3]),
  ];
}

/**
 * 将整页 0-1000 内部坐标 [ymin, xmin, ymax, xmax] 换算为相对单题裁剪图的 VLM 提示词顺序 [xmin, ymin, xmax, ymax]
 */
export function mapPageBBoxToLocal(
  pageBBox: BBox,
  questionBBox: BBox,
): [number, number, number, number] {
  const safeQ = normalizeBBox(questionBBox);
  const safeFig = normalizeBBox(pageBBox);
  const [qYmin, qXmin, qYmax, qXmax] = safeQ;
  const qH = Math.max(1, qYmax - qYmin);
  const qW = Math.max(1, qXmax - qXmin);

  const x1 = Math.round(clampCoord1000(((safeFig[1] - qXmin) / qW) * 1000));
  const y1 = Math.round(clampCoord1000(((safeFig[0] - qYmin) / qH) * 1000));
  const x2 = Math.round(clampCoord1000(((safeFig[3] - qXmin) / qW) * 1000));
  const y2 = Math.round(clampCoord1000(((safeFig[2] - qYmin) / qH) * 1000));

  const xmin = Math.min(x1, x2);
  const xmax = Math.max(xmin + 1, Math.max(x1, x2));
  const ymin = Math.min(y1, y2);
  const ymax = Math.max(ymin + 1, Math.max(y1, y2));
  return [
    Math.min(999, xmin),
    Math.min(999, ymin),
    Math.min(1000, xmax),
    Math.min(1000, ymax),
  ];
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidNonDegenerateBBox(bbox: BBox | undefined | null): bbox is BBox {
  if (!Array.isArray(bbox) || bbox.length < 4) return false;
  const [y1, x1, y2, x2] = bbox;
  if (
    !Number.isFinite(y1) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y2) ||
    !Number.isFinite(x2)
  ) {
    return false;
  }
  return Math.abs(y2 - y1) >= 4 && Math.abs(x2 - x1) >= 4;
}

/**
 * 兜底确保所有已保留插图 ID 的 `{{FIG_X}}` 占位符都存在于 Markdown 正文中：
 * - 先将误写的方括号形式 `[FIG_X]` 自动规范化为 `{{FIG_X}}`；
 * - 若正文仍遗漏占位符，则在题末反应箭头后（如 `→` / `\xrightarrow{...}$`）或正文末尾安全补回，防止图片丢失。
 */
export function ensureFigurePlaceholdersInMarkdown(
  markdownContent: string,
  figureIds: readonly string[],
): { markdownContent: string; restoredPlaceholders: string[] } {
  let text = typeof markdownContent === 'string' ? markdownContent : '';
  const restoredPlaceholders: string[] = [];

  for (const figId of figureIds) {
    const cleanId = figId.trim();
    if (!cleanId) continue;
    const escaped = escapeRegExpLiteral(cleanId);
    const mustacheRe = new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`);
    if (mustacheRe.test(text)) continue;

    // 兼容模型偶发写成 [FIG_0] 的情况，原地规范化为 {{FIG_0}}
    const bracketRe = new RegExp(`\\[\\s*${escaped}\\s*\\]`);
    if (bracketRe.test(text)) {
      text = text.replace(bracketRe, `{{${cleanId}}}`);
      continue;
    }

    restoredPlaceholders.push(cleanId);
    const trimmed = text.trimEnd();
    if (!trimmed) {
      text = `{{${cleanId}}}`;
      continue;
    }

    // 若题末紧接化学反应箭头（如 `→`、`->`、`\rightarrow$`、`\xrightarrow{...}$`），紧跟箭头后补回占位符
    const endsWithReactionArrow =
      /(?:→|->|⟶|\\(?:x?right|longright)arrow(?:\[[^\]]*\])?(?:\{[^}]*\})*)\s*\${0,2}\s*$/.test(
        trimmed,
      );
    text = endsWithReactionArrow
      ? `${trimmed} {{${cleanId}}}`
      : `${trimmed}\n\n{{${cleanId}}}`;
  }

  return { markdownContent: text, restoredPlaceholders };
}

export interface Stage2MergeGuardOptions {
  /** 阶段二显式标记为学生填空横线手写假图的 FIG ID 列表 */
  dropFigureIds?: readonly string[];
  /** 所属题框（0–1000 归一化坐标），用于计算假图面积占比与边沿薄残片判定 */
  questionBBox?: BBox | null;
  /** 端侧 ONNX 版面 figure 块列表（高置信 figure 块受硬保护禁止剔除） */
  onnxFigureBlocks?: readonly { bbox: BBox; score: number; category?: string }[] | null;
  /** 原生高分 OCR 文本行（用于拦截与常规中文小问行重合 >= 0.40 的二阶段新造假图） */
  nativeOcrLines?: readonly NativeOcrLine[] | null;
  /** 是否对二阶段新造的插图启用边沿薄残片与正文重合拦截（提供 questionBBox 时默认 true） */
  filterSuspiciousStage2NewFigures?: boolean;
  /** 允许剔除的最大面积占比（相对 questionBBox，默认 0.12） */
  maxDropAreaRatio?: number;
  /** 触发 ONNX 保护的最低置信度（默认 0.55） */
  onnxProtectMinScore?: number;
}

export interface Stage2MergeResult<T extends { id: string; bbox: BBox }> {
  figures: T[];
  markdownContent: string;
  restoredPlaceholders: string[];
  droppedFigureIds: string[];
}

function computeFigureOverlapStats(a: BBox, b: BBox): {
  interArea: number;
  iou: number;
  minOverlapRatio: number;
} {
  const ay1 = Math.min(a[0], a[2]);
  const ax1 = Math.min(a[1], a[3]);
  const ay2 = Math.max(a[0], a[2]);
  const ax2 = Math.max(a[1], a[3]);
  const by1 = Math.min(b[0], b[2]);
  const bx1 = Math.min(b[1], b[3]);
  const by2 = Math.max(b[0], b[2]);
  const bx2 = Math.max(b[1], b[3]);

  const interW = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const interH = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  const interArea = interW * interH;
  if (interArea <= 0) return { interArea: 0, iou: 0, minOverlapRatio: 0 };

  const areaA = Math.max(1, (ay2 - ay1) * (ax2 - ax1));
  const areaB = Math.max(1, (by2 - by1) * (bx2 - bx1));
  const iou = interArea / (areaA + areaB - interArea);
  const minOverlapRatio = interArea / Math.min(areaA, areaB);
  return { interArea, iou, minOverlapRatio };
}

function areFiguresOverlapping(a: BBox, b: BBox): boolean {
  const { iou, minOverlapRatio } = computeFigureOverlapStats(a, b);
  return iou >= 0.2 || minOverlapRatio >= 0.45;
}

function stripDroppedFigurePlaceholders(markdown: string, droppedIds: readonly string[]): string {
  if (!markdown || droppedIds.length === 0) return markdown;
  let next = markdown;
  for (const rawId of droppedIds) {
    const cleanId = rawId.trim();
    if (!cleanId) continue;
    const escaped = cleanId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    next = next.replace(new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g'), '');
  }
  return next.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 阶段一与阶段二 `figures` 与 Markdown 占位符安全合并规则：
 * 1. 将阶段一已有合法 `figures` 作为坐标主真相源：
 *    - 阶段二返回空数组或遗漏 `{{FIG_X}}` 时绝不删除阶段一插图，并自动补回缺失占位符；
 *    - 仅当某张 `FIG_i` 被阶段二显式列入 `dropFigureIds`，且满足双重守卫（面积占比 < 12% 且无高置信 ONNX figure 块覆盖）时才允许受控剔除；
 *    - 阶段二返回与阶段一重叠的拉宽/漂移新框时继续复用阶段一紧致坐标，绝不允许把紧致框拉歪或放大；
 *    - 若阶段二额外新检出与阶段一不重叠的插图（如阶段一漏检的 `FIG_1`），先过滤顶/底边薄残片与正文小问重合假图，再纳入最终插图列表防止正文 `{{FIG_1}}` 悬空；
 * 2. 仅当阶段一完全未检出 `figures`（或手动重识别传空数组）时，采纳阶段二全部通过假图过滤的合法插图坐标。
 */
export function mergeStage2OcrFiguresAndMarkdown<T extends { id: string; bbox: BBox }>(
  stage1Figures: readonly T[],
  stage2Figures: readonly VlmRecognizedFigure[],
  stage2Markdown: string,
  createStage2Figure: (fig: VlmRecognizedFigure) => T,
  guardOptions?: Stage2MergeGuardOptions,
): Stage2MergeResult<T> {
  const validStage1 = stage1Figures.filter((fig) => isValidNonDegenerateBBox(fig.bbox));
  const validStage2 = stage2Figures
    .filter((fig) => isValidNonDegenerateBBox(fig.bbox))
    .map((fig) => ({
      id: fig.id,
      bbox: normalizeBBox(fig.bbox),
    }));

  const dropSet = new Set(
    (guardOptions?.dropFigureIds ?? [])
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean),
  );
  const maxDropAreaRatio = guardOptions?.maxDropAreaRatio ?? 0.12;
  const onnxProtectMinScore = guardOptions?.onnxProtectMinScore ?? 0.55;
  const qBox =
    guardOptions?.questionBBox && isValidNonDegenerateBBox(guardOptions.questionBBox)
      ? normalizeBBox(guardOptions.questionBBox)
      : null;
  const filterNewFakes =
    qBox !== null && guardOptions?.filterSuspiciousStage2NewFigures !== false;
  const refArea = qBox ? Math.max(1, (qBox[2] - qBox[0]) * (qBox[3] - qBox[1])) : 1_000_000;
  const protectedOnnxFigures = (guardOptions?.onnxFigureBlocks ?? []).filter(
    (blk) =>
      blk &&
      isValidNonDegenerateBBox(blk.bbox) &&
      (blk.category === undefined || blk.category === 'figure') &&
      blk.score >= onnxProtectMinScore,
  );

  const canDropStage1Figure = (figId: string, figBBox: BBox): boolean => {
    if (!dropSet.has(figId)) return false;
    const norm = normalizeBBox(figBBox);
    const figArea = Math.max(1, (norm[2] - norm[0]) * (norm[3] - norm[1]));
    if (figArea / refArea >= maxDropAreaRatio) {
      return false;
    }
    const backedByOnnxFigure = protectedOnnxFigures.some((blk) => {
      const { iou, minOverlapRatio } = computeFigureOverlapStats(norm, blk.bbox);
      return iou >= 0.35 || minOverlapRatio >= 0.6;
    });
    return !backedByOnnxFigure;
  };

  const isRejectedNewStage2Fake = (figBBox: BBox): boolean => {
    if (!filterNewFakes || !qBox) return false;
    // 若该框与高置信 ONNX figure 块高度吻合，则信任为真实印刷配图
    const backedByOnnxFigure = protectedOnnxFigures.some((blk) => {
      const { iou, minOverlapRatio } = computeFigureOverlapStats(figBBox, blk.bbox);
      return iou >= 0.35 || minOverlapRatio >= 0.6;
    });
    if (backedByOnnxFigure) return false;
    return isSuspiciousStage2NewFigure(figBBox, qBox, guardOptions?.nativeOcrLines);
  };

  const droppedFigureIds: string[] = [];
  const droppedRawBBoxes: BBox[] = [];
  const rejectedNewIds: string[] = [];
  const renamedStage2Ids: Array<{ oldId: string; newId: string }> = [];
  const keptStage1Ids = new Set<string>();
  let finalFigures: T[];

  if (validStage1.length > 0) {
    // 阶段一已有合法插图：先执行受控 dropFigureIds 剔除，再保留其余紧致坐标并追加非重叠新图
    const usedIds = new Set<string>();
    finalFigures = [];
    validStage1.forEach((fig, idx) => {
      const rawId = fig.id.trim() || `FIG_${idx}`;
      const normBBox = normalizeBBox(fig.bbox);
      if (canDropStage1Figure(rawId, normBBox)) {
        droppedFigureIds.push(rawId);
        droppedRawBBoxes.push(normBBox);
        return;
      }
      let id = rawId;
      if (usedIds.has(id)) {
        let suffix = idx;
        while (usedIds.has(`FIG_${suffix}`)) suffix += 1;
        id = `FIG_${suffix}`;
      }
      usedIds.add(id);
      keptStage1Ids.add(id);
      finalFigures.push({
        ...fig,
        id,
        bbox: normBBox,
      });
    });

    for (const s2 of validStage2) {
      const overlapsKept = finalFigures.some((kept) =>
        areFiguresOverlapping(kept.bbox, s2.bbox),
      );
      if (overlapsKept) continue;
      // 防止已被受控剔除的同一处手写填空假图又被 stage2Figures 放回
      const overlapsDropped = droppedRawBBoxes.some((dropped) =>
        areFiguresOverlapping(dropped, s2.bbox),
      );
      if (overlapsDropped) continue;
      // 拦截二阶段新造的顶/底边薄残片假图或常规中文小问行重合假图
      if (isRejectedNewStage2Fake(s2.bbox)) {
        rejectedNewIds.push(s2.id.trim());
        continue;
      }

      const rawId = s2.id.trim();
      let id = rawId;
      if (!id || usedIds.has(id)) {
        let suffix = finalFigures.length;
        while (usedIds.has(`FIG_${suffix}`)) suffix += 1;
        id = `FIG_${suffix}`;
        if (rawId && rawId !== id) {
          renamedStage2Ids.push({ oldId: rawId, newId: id });
        }
      }
      usedIds.add(id);
      finalFigures.push(createStage2Figure({ id, bbox: s2.bbox }));
    }
  } else if (validStage2.length > 0) {
    // 阶段一未检出插图：采纳阶段二新发现的合法插图（过滤边沿薄残片与正文重合假图，并保证 ID 唯一）
    const usedIds = new Set<string>();
    finalFigures = [];
    validStage2.forEach((fig, idx) => {
      if (isRejectedNewStage2Fake(fig.bbox)) {
        rejectedNewIds.push(fig.id.trim());
        return;
      }
      const rawId = fig.id.trim();
      let id = rawId || `FIG_${idx}`;
      if (usedIds.has(id)) {
        let suffix = idx;
        while (usedIds.has(`FIG_${suffix}`)) suffix += 1;
        id = `FIG_${suffix}`;
        if (rawId && rawId !== id) {
          renamedStage2Ids.push({ oldId: rawId, newId: id });
        }
      }
      usedIds.add(id);
      finalFigures.push(createStage2Figure({ id, bbox: fig.bbox }));
    });
  } else {
    finalFigures = [];
  }

  const allStrippedIds = [...droppedFigureIds, ...rejectedNewIds.filter(Boolean)];
  let sanitizedMarkdown =
    allStrippedIds.length > 0
      ? stripDroppedFigurePlaceholders(stage2Markdown, allStrippedIds)
      : stage2Markdown;

  // 若 Stage-2 新增非重叠插图与 Stage-1 发生 ID 冲突而重命名，用两阶段哨兵同步改写正文占位符
  if (renamedStage2Ids.length > 0 && sanitizedMarkdown) {
    const sentinelEntries: Array<{ sentinel: string; newId: string }> = [];
    // Phase 1: 将需要改写的 {{oldId}} 替换为唯一哨兵
    renamedStage2Ids.forEach((entry, idx) => {
      const sentinel = `__MB_STAGE2_FIG_RENAME_${idx}__`;
      const escaped = entry.oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const placeholderRe = new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, 'g');
      if (keptStage1Ids.has(entry.oldId)) {
        let matchIndex = 0;
        let replaced = false;
        sanitizedMarkdown = sanitizedMarkdown.replace(placeholderRe, (match) => {
          matchIndex += 1;
          // 保留首次出现的占位符归属 Stage-1，后续冲突占位符改写为重命名后的 Stage-2 ID
          if (matchIndex === 1) {
            return match;
          }
          if (!replaced) {
            replaced = true;
            return sentinel;
          }
          return match;
        });
        if (replaced) {
          sentinelEntries.push({ sentinel, newId: entry.newId });
        }
      } else {
        let replaced = false;
        sanitizedMarkdown = sanitizedMarkdown.replace(placeholderRe, (match) => {
          if (!replaced) {
            replaced = true;
            return sentinel;
          }
          return match;
        });
        if (replaced) {
          sentinelEntries.push({ sentinel, newId: entry.newId });
        }
      }
    });
    // Phase 2: 将唯一哨兵替换为最终无冲突 {{newId}}
    for (const item of sentinelEntries) {
      sanitizedMarkdown = sanitizedMarkdown.split(item.sentinel).join(`{{${item.newId}}}`);
    }
  }

  const { markdownContent, restoredPlaceholders } = ensureFigurePlaceholdersInMarkdown(
    sanitizedMarkdown,
    finalFigures.map((fig) => fig.id),
  );

  return {
    figures: finalFigures,
    markdownContent,
    restoredPlaceholders,
    droppedFigureIds: allStrippedIds,
  };
}

/**
 * 阶段二 / 手动单题：对裁剪出的单道错题图执行高精度 OCR 识别（硬超时 60s）
 */
export async function recognizeSingleQuestionCrop(
  croppedDataUrl: string,
  questionBBox: BBox,
  config: VlmConfig,
  signal?: AbortSignal,
  cropSize?: ImageDimensions,
  options?: VlmCallOptions,
): Promise<VlmParseResult> {
  const existingFigures = (options?.existingFigures ?? []).filter((fig) =>
    isValidNonDegenerateBBox(fig.bbox),
  );
  const existingFiguresHint =
    existingFigures.length > 0
      ? `\n\n【已预定位插图（严禁随意遗漏或删除）】本题已在一阶段预先定位 ${existingFigures.length} 张候选插图：${existingFigures
          .map((fig) => {
            const [lx1, ly1, lx2, ly2] = mapPageBBoxToLocal(fig.bbox, questionBBox);
            return `{{${fig.id}}}（相对当前单题图位置 [${lx1}, ${ly1}, ${lx2}, ${ly2}]）`;
          })
          .join('、')}。请务必在 markdown_content 正文对应位置准确写入这些占位符（${existingFigures
          .map((fig) => `{{${fig.id}}}`)
          .join('、')}），不要遗漏、不要自行改名。仅当其中某个 FIG_i 实质上是学生手写在空白填空横线 ______ 上的答案（而非印刷题图、印刷有机结构式或合成路线图）时，才可将其 ID 填入 drop_figure_ids。`
      : '';

  const userPrompt =
    '请识别这张裁剪出的单道错题印刷体内容，彻底剔除手写答案和解题过程还原空白原题，不要生成解析；选择题须完整输出题干与全部选项，化学方程式须完整输出每个反应箭头上下条件与箭头右侧全部产物（哪怕只有 1–2 个字母如 Ag、H2、O2），有机结构式及配图框必须包全所有末端原子与官能团并留少量白边；输出学科、知识点标签、完整 LaTeX 题干（含 {{FIG_X}} 占位符）以及印刷配图 0–1000 归一化坐标 [xmin, ymin, xmax, ymax]。' +
    existingFiguresHint;

  const { rawText, truncated, durationMs } = await invokeVlm(
    croppedDataUrl,
    SINGLE_QUESTION_SYSTEM_PROMPT,
    userPrompt,
    config,
    SINGLE_VLM_TIMEOUT_MS,
    signal,
    {
      stage: 'single_crop',
      thinkingMode: options?.thinkingMode ?? 'off',
      maxTokens: 4096,
      imageSize: cropSize,
      imageSizeKb: options?.imageSizeKb,
    },
  );

  const parsed = safeParseVlmJson(rawText, {
    isSingleCrop: true,
    imageSize: cropSize,
    truncated,
  });
  if (!parsed.ok) {
    return { ...parsed, durationMs };
  }

  // 取第一道识别结果，并将其插图坐标从单题裁剪图坐标系映射回整页原图坐标系
  const first = parsed.questions[0];
  if (!first) {
    return {
      ok: false,
      error: '单题识别未提取到有效题目内容，请确认选框覆盖完整后重试。',
      rawText,
      durationMs,
    };
  }

  const mappedQuestion: VlmRecognizedQuestion = {
    ...first,
    question_bbox: normalizeBBox(questionBBox),
    figures: first.figures.map((fig) => ({
      ...fig,
      bbox: mapLocalBBoxToPage(fig.bbox, questionBBox),
    })),
  };

  return {
    ok: true,
    questions: [mappedQuestion],
    rawText,
    durationMs,
  };
}
