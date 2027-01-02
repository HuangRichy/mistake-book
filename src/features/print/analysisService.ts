import { db, getBlob, type EffectiveAnalysisConfig } from '../../db';
import {
  extractGeminiUsage,
  extractOpenAiMessageText,
  extractOpenAiUsage,
  isMaxTokensOrTempRejectedError,
  isOpenAiReasoningTokenParamModel,
  type VlmUsageSummary,
} from '../../services/ai/thinkingDialect';
import type { MistakeQuestion } from '../../types/schema';
import {
  assertAllowedVlmBaseUrl,
  parseRetryAfterHeaderMs,
} from '../capture/vlmService';
import { appLogger } from '../../utils/appLogger';
import { redactSensitiveErrorText } from '../../utils/friendlyError';

const ANALYSIS_TIMEOUT_MS = 60_000;
const ANALYSIS_MAX_OUTPUT_TOKENS = 8192;
const MAX_RETRY_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = [1000, 2500] as const;
const MAX_ATTACHED_IMAGES = 4;
const MAX_IMAGE_EDGE_PX = 1800;

/**
 * 面向中国高中生的结构化错题详解系统提示词（专为双栏错题作业本排版优化）
 */
const ANALYSIS_SYSTEM_PROMPT = `你是一位经验丰富的中国高中全科金牌教师，擅长为高中生撰写精准、精炼、结构清晰的错题详解。

请严格按以下三个小节输出 Markdown 格式的详解，**禁止**输出任何开场白、客套话或多余结束语：

**【思路点拨】**
用 1–2 句话直击本题核心考点、关键突破口与解题思路。

**【详细解答】**
分步写出严谨、完整的推导与计算过程，关键步骤与最终答案清晰醒目；多小问请按 (1)、(2) 对应作答，避免冗长重复的废话。

**【易错提醒】**
提炼 1–2 条高中生最容易丢分的审题陷阱、边界条件或可复用的解题技巧。

排版与公式要求（务必严格遵守）：
1. 行内数学公式统一使用 \`$...$\`，独立公式块使用 \`$$...$$\`，化学式与化学方程式使用 \`$\\ce{...}$\`；
2. 禁止使用 \`\\(...\\)\`、\`\\[...\\]\` 作为公式定界符，不要用 \`\`\`markdown 代码块包裹整篇解答；
3. 语言凝练紧凑、层次分明，适合 A4 / B5 双栏纸质作业本直接印刷阅读。`;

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

interface AttachedImage {
  label: string;
  dataUrl: string;
}

/**
 * 剥离推理模型输出的 <think>...</think> 思考过程（含省略起始标签的孤立 </think> 及未闭合尾部思考块）
 */
function stripReasoningThinkTags(rawText: string): string {
  let cleaned = rawText.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  const lastCloseIdx = cleaned.toLowerCase().lastIndexOf('</think>');
  if (lastCloseIdx !== -1) {
    cleaned = cleaned.slice(lastCloseIdx + '</think>'.length);
  }
  return cleaned.replace(/<think\b[^>]*>[\s\S]*$/gi, '').trim();
}

/**
 * 清理偶发包裹整篇回复的 Markdown 代码围栏，并统一规范化常见误用定界符
 */
function sanitizeAnalysisMarkdown(rawText: string): string {
  let text = stripReasoningThinkTags(rawText);
  const fenced = text.match(/^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fenced) {
    text = fenced[1].trim();
  }
  return text.trim();
}

/**
 * 判断题干是否存在实质性文字内容
 */
function hasSubstantialText(markdown: string): boolean {
  const cleaned = markdown
    .replace(/\{\{[A-Za-z0-9_-]+\}\}/g, '')
    .replace(/\s+/g, '');
  return cleaned.length > 0;
}

/**
 * 清洗并规范化发送给模型的题干文本
 */
function cleanQuestionMarkdown(
  markdown: string,
  attachedFigIds: Set<string>,
): string {
  return markdown
    .replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (_match, figId: string) =>
      attachedFigIds.has(figId)
        ? `[见附图 ${figId}]`
        : `[原题此处含插图 ${figId}，当前未附图片]`,
    )
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function createAbortError(): Error {
  return new DOMException('Aborted', 'AbortError');
}

function readBlobAsDataUrl(blob: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const reader = new FileReader();
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      try {
        reader.abort();
      } catch {
        // 忽略已结束的 FileReader 取消异常
      }
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.onload = () => {
      cleanup();
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('图片编码失败'));
      }
    };
    reader.onerror = () => {
      cleanup();
      reject(new Error('读取本地图片失败'));
    };
    reader.onabort = () => {
      cleanup();
      reject(createAbortError());
    };
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const el = new Image();
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      el.onload = null;
      el.onerror = null;
    };
    const onAbort = () => {
      cleanup();
      el.src = '';
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    el.onload = () => {
      cleanup();
      resolve(el);
    };
    el.onerror = () => {
      cleanup();
      reject(new Error('图片解码失败'));
    };
    el.src = src;
  });
}

/**
 * 将 Blob 转为 Base64 Data URL（始终经 ObjectURL 检查真实像素尺寸并在超限时等比缩放，避免长条黑白 PNG 绕过缩放并及时释放 Canvas 显存）
 */
async function blobToDataUrl(blob: Blob, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return readBlobAsDataUrl(blob, signal);
  }

  const objectUrl = URL.createObjectURL(blob);
  let canvas: HTMLCanvasElement | null = null;
  try {
    const img = await loadImageElement(objectUrl, signal);
    if (signal?.aborted) {
      throw createAbortError();
    }

    const maxEdge = Math.max(img.naturalWidth, img.naturalHeight);
    if (maxEdge <= MAX_IMAGE_EDGE_PX) {
      return await readBlobAsDataUrl(blob, signal);
    }

    const ratio = MAX_IMAGE_EDGE_PX / maxEdge;
    const targetW = Math.max(1, Math.round(img.naturalWidth * ratio));
    const targetH = Math.max(1, Math.round(img.naturalHeight * ratio));

    canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return await readBlobAsDataUrl(blob, signal);
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    if (signal?.aborted) {
      throw createAbortError();
    }
    return canvas.toDataURL('image/jpeg', 0.88);
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      throw err;
    }
    return readBlobAsDataUrl(blob, signal);
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * 从 Data URL 拆出 MIME 类型和纯 Base64 内容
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

/**
 * 拼接 OpenAI 兼容接口地址
 */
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
 * 拼接 Gemini Native generateContent 接口地址（密钥走 x-goog-api-key 请求头）
 */
function buildGeminiEndpoint(baseUrl: string, model: string): string {
  const cleanedBase = stripGeminiKeyQueryParams(
    assertAllowedVlmBaseUrl(
      (baseUrl.trim() || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
    ),
  );
  const trimmedModel = (model.trim() || 'gemini-helium')
    .replace(/^\/+/, '')
    .replace(/[^A-Za-z0-9._:/-]/g, '');
  if (!trimmedModel) {
    throw new Error('模型名称无效');
  }
  const rawModelPath = trimmedModel.includes('/') ? trimmedModel : `models/${trimmedModel}`;
  const modelPath = rawModelPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  if (cleanedBase.includes(':generateContent')) {
    return cleanedBase;
  }
  if (/\/v1(?:beta|alpha)?$/i.test(cleanedBase)) {
    return `${cleanedBase}/${modelPath}:generateContent`;
  }
  return `${cleanedBase}/v1beta/${modelPath}:generateContent`;
}

/**
 * 从失败的 HTTP 响应提取可读错误信息
 */
async function extractHttpErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return `HTTP ${response.status} ${response.statusText}`;
    try {
      const json = JSON.parse(text) as {
        error?: { message?: unknown } | string;
        message?: unknown;
      } | null;
      if (json && typeof json === 'object') {
        if (typeof json.error === 'string' && json.error) {
          const redacted = redactSensitiveErrorText(json.error).trim();
          return redacted.length > 220 ? `${redacted.slice(0, 220)}...` : redacted;
        }
        if (
          json.error &&
          typeof json.error === 'object' &&
          typeof json.error.message === 'string' &&
          json.error.message
        ) {
          const redacted = redactSensitiveErrorText(json.error.message).trim();
          return redacted.length > 220 ? `${redacted.slice(0, 220)}...` : redacted;
        }
        if (typeof json.message === 'string' && json.message) {
          const redacted = redactSensitiveErrorText(json.message).trim();
          return redacted.length > 220 ? `${redacted.slice(0, 220)}...` : redacted;
        }
      }
    } catch {
      // 非 JSON 文本直接截断返回
    }
    const redacted = redactSensitiveErrorText(text).trim();
    return redacted.length > 220 ? `${redacted.slice(0, 220)}...` : redacted;
  } catch {
    return `HTTP ${response.status} ${response.statusText}`;
  }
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

// 内存缓存：记录已知需要 max_completion_tokens 的 endpoint + model，避免批量生成时每题重复触发 400/422 降级
const maxCompletionTokensModelCache = new Set<string>();

/**
 * 调用 OpenAI 兼容接口生成详解（输出上限 8192；推理模型自动使用 max_completion_tokens 且遇 400/422 自动降级缓存重试，并严格检测 finish_reason 截断）
 */
async function requestOpenAiAnalysis(
  userPrompt: string,
  images: AttachedImage[],
  config: EffectiveAnalysisConfig,
  signal: AbortSignal,
): Promise<{ text: string; usage?: VlmUsageSummary }> {
  const endpoint = buildOpenAiEndpoint(config.baseUrl);
  const userContent =
    images.length === 0
      ? userPrompt
      : [
          { type: 'text', text: userPrompt },
          ...images.map((img) => ({
            type: 'image_url',
            image_url: {
              url: img.dataUrl,
              detail: 'high',
            },
          })),
        ];

  const trimmedModel = config.model.trim();
  const cacheKey = `${endpoint}::${trimmedModel.toLowerCase()}`;
  const buildBody = (useMaxCompletionTokens: boolean) =>
    JSON.stringify({
      model: trimmedModel,
      ...(useMaxCompletionTokens
        ? { max_completion_tokens: ANALYSIS_MAX_OUTPUT_TOKENS }
        : { max_tokens: ANALYSIS_MAX_OUTPUT_TOKENS }),
      messages: [
        { role: 'system', content: ANALYSIS_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
    });

  let useMaxCompletionTokens =
    isOpenAiReasoningTokenParamModel(trimmedModel) ||
    maxCompletionTokensModelCache.has(cacheKey);
  const sendRequest = (useCompletionParam: boolean) =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: buildBody(useCompletionParam),
      signal,
    });

  let response = await sendRequest(useMaxCompletionTokens);

  if (!response.ok) {
    let detail = await extractHttpErrorDetail(response);
    // 若非预设推理模型名却被接口以 400/422 拒收 max_tokens，自动降级改用 max_completion_tokens 重试并写入内存缓存
    if (
      (response.status === 400 || response.status === 422) &&
      !useMaxCompletionTokens &&
      isMaxTokensOrTempRejectedError(detail)
    ) {
      useMaxCompletionTokens = true;
      maxCompletionTokensModelCache.add(cacheKey);
      appLogger.info(
        'analysis',
        `OpenAI 兼容接口（HTTP ${response.status}）拒收 max_tokens，自动降级并缓存 max_completion_tokens 重试`,
        {
          model: trimmedModel,
          status: response.status,
        },
      );
      response = await sendRequest(true);
      if (!response.ok) {
        detail = await extractHttpErrorDetail(response);
      }
    }

    if (!response.ok) {
      const msg = `模型接口请求失败（HTTP ${response.status}）：${detail}`;
      if (isRetryableStatus(response.status)) {
        throw new RetryableHttpError(
          msg,
          response.status,
          parseRetryAfterHeaderMs(response.headers.get('retry-after')),
        );
      }
      throw new Error(msg);
    }
  }

  let data: {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
    usage?: Record<string, unknown>;
  };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error('模型接口返回了非法的 JSON 响应，请检查 Base URL 配置');
  }

  const firstChoice = data.choices?.[0];
  if (firstChoice?.finish_reason === 'length') {
    throw new Error(
      '模型输出达到长度上限被截断，已放弃写入残缺解析，请重试或更换输出上限更高的模型。',
    );
  }

  return {
    text: extractOpenAiMessageText(firstChoice?.message),
    usage: extractOpenAiUsage(data),
  };
}

/**
 * 调用 Gemini Native generateContent 接口生成详解（输出上限 8192，密钥走 x-goog-api-key 请求头，严格检测 MAX_TOKENS 截断）
 */
async function requestGeminiAnalysis(
  userPrompt: string,
  images: AttachedImage[],
  config: EffectiveAnalysisConfig,
  signal: AbortSignal,
): Promise<{ text: string; usage?: VlmUsageSummary }> {
  const endpoint = buildGeminiEndpoint(config.baseUrl, config.model);
  const parts: Array<
    | { text: string }
    | { inline_data: { mime_type: string; data: string } }
  > = [{ text: userPrompt }];

  for (const img of images) {
    const { mimeType, base64Data } = parseDataUrl(img.dataUrl);
    parts.push({
      inline_data: {
        mime_type: mimeType,
        data: base64Data,
      },
    });
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': config.apiKey.trim(),
    },
    body: JSON.stringify({
      system_instruction: {
        parts: [{ text: ANALYSIS_SYSTEM_PROMPT }],
      },
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: ANALYSIS_MAX_OUTPUT_TOKENS,
      },
    }),
    signal,
  });

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response);
    const msg = `Gemini 接口请求失败（HTTP ${response.status}）：${detail}`;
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
    throw new Error('Gemini 接口返回了非法的 JSON 响应，请检查 Base URL 配置');
  }

  const usage = extractGeminiUsage(data);
  const firstCandidate = data.candidates?.[0];
  if (firstCandidate?.finishReason === 'MAX_TOKENS') {
    throw new Error(
      'Gemini 输出达到长度上限被截断，已放弃写入残缺解析，请重试或更换输出上限更高的模型。',
    );
  }

  const responseParts = firstCandidate?.content?.parts;
  if (!Array.isArray(responseParts)) {
    return { text: '', usage };
  }

  const text = responseParts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();

  return { text, usage };
}

/**
 * 组装单道错题的提示词与所需附带图片（自动适配文字题、插图题与仅裁剪原图题，支持中途取消）
 */
async function buildQuestionPayload(
  question: MistakeQuestion,
  includeImages: boolean,
  signal?: AbortSignal,
): Promise<{ userPrompt: string; images: AttachedImage[] }> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const images: AttachedImage[] = [];
  const attachedFigIds = new Set<string>();
  const hasText = hasSubstantialText(question.markdownContent || '');

  if (question.renderMode === 'crop_only') {
    if (!includeImages) {
      throw new Error(
        '该题为「仅裁剪原图」模式（无文字题干），但当前详解模型已关闭「附带图片」。请前往设置页开启「附带图片」或切换为多模态模型后重试。',
      );
    }
    const cropKey = question.croppedQuestionBlobKey || question.sourceBlobKey;
    const blob = cropKey ? await getBlob(cropKey) : undefined;
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (!blob) {
      throw new Error('本地未找到该题的原题图片，请先完成同步或检查本地缓存后重试。');
    }
    images.push({
      label: '原题裁剪图',
      dataUrl: await blobToDataUrl(blob, signal),
    });
  } else {
    if (includeImages) {
      for (const fig of (question.figures ?? []).slice(0, MAX_ATTACHED_IMAGES)) {
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (!fig?.blobKey) continue;
        const blob = await getBlob(fig.blobKey);
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (!blob) continue;
        images.push({
          label: `插图 ${fig.id}`,
          dataUrl: await blobToDataUrl(blob, signal),
        });
        attachedFigIds.add(fig.id);
      }

      // 若文字题干缺失但开启了附带图片，兜底发送原题裁剪图
      if (!hasText && images.length === 0) {
        const fallbackKey = question.croppedQuestionBlobKey || question.sourceBlobKey;
        const blob = fallbackKey ? await getBlob(fallbackKey) : undefined;
        if (signal?.aborted) {
          throw createAbortError();
        }
        if (blob) {
          images.push({
            label: '原题图片',
            dataUrl: await blobToDataUrl(blob, signal),
          });
        }
      }
    }

    if (!hasText && images.length === 0) {
      throw new Error(
        includeImages
          ? '该题既缺少文字题干也未找到关联图片，无法生成 AI 详解。'
          : '该题暂无文字题干且当前已关闭「附带图片」，无法生成 AI 详解。',
      );
    }
  }

  const metaLines: string[] = [];
  if (question.subject?.trim()) {
    metaLines.push(`学科：${question.subject.trim()}`);
  }
  if (Array.isArray(question.tags) && question.tags.length > 0) {
    const cleanTags = question.tags.map((t) => t.trim()).filter(Boolean);
    if (cleanTags.length > 0) {
      metaLines.push(`知识点标签：${cleanTags.join('、')}`);
    }
  }

  const cleanedStem = hasText
    ? cleanQuestionMarkdown(question.markdownContent, attachedFigIds)
    : '';

  const sections: string[] = [];
  if (metaLines.length > 0) {
    sections.push(metaLines.join('\n'));
  }

  if (question.renderMode === 'crop_only') {
    sections.push(
      '题目内容见所附原题图片，请先准确读取图中印刷体题干与条件（忽略学生手写痕迹），再给出完整清晰的结构化详解。',
    );
    if (cleanedStem) {
      sections.push(`补充文字参考：\n${cleanedStem}`);
    }
  } else {
    if (cleanedStem) {
      sections.push(`题目内容：\n${cleanedStem}`);
    }
    if (images.length > 0) {
      sections.push(
        `已附带 ${images.length} 张题目配图（按顺序为：${images.map((i) => i.label).join('、')}），请结合图文作答。`,
      );
    }
  }

  return {
    userPrompt: sections.join('\n\n'),
    images,
  };
}

/**
 * 为单道错题调用配置好的 AI 模型生成结构化详解，并在事务保护下安全写入本地 Dexie 永久缓存
 */
export async function generateQuestionAnalysis(
  question: MistakeQuestion,
  config: EffectiveAnalysisConfig,
  signal?: AbortSignal,
): Promise<string> {
  if (!config.apiKey?.trim()) {
    throw new Error(
      config.mode === 'custom'
        ? '尚未配置专用 AI 详解模型的 API Key，请前往设置页完成配置。'
        : '尚未配置 AI 视觉模型的 API Key，请前往设置页完成配置。',
    );
  }
  if (!config.model?.trim()) {
    throw new Error(
      config.mode === 'custom'
        ? '尚未填写专用 AI 详解模型的 Model Name，请前往设置页补充。'
        : '尚未填写 AI 视觉模型的 Model Name，请前往设置页补充。',
    );
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  const startedAt = performance.now();
  const { userPrompt, images } = await buildQuestionPayload(
    question,
    config.includeImages,
    signal,
  );

  if (signal?.aborted) {
    throw createAbortError();
  }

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
  }, ANALYSIS_TIMEOUT_MS);

  try {
    let rawOutput = '';
    let usage: VlmUsageSummary | undefined;

    for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const res =
          config.provider === 'gemini'
            ? await requestGeminiAnalysis(userPrompt, images, config, controller.signal)
            : await requestOpenAiAnalysis(userPrompt, images, config, controller.signal);
        rawOutput = res.text;
        usage = res.usage;
        break;
      } catch (err) {
        if (timedOut) {
          throw new Error(
            `AI 详解生成超时（超过 ${Math.round(ANALYSIS_TIMEOUT_MS / 1000)} 秒），请检查网络或稍后重试。`,
          );
        }
        if (controller.signal.aborted) {
          throw err;
        }
        if (err instanceof RetryableHttpError && attempt < MAX_RETRY_ATTEMPTS) {
          const delayMs = err.retryAfterMs ?? RETRY_BACKOFF_MS[attempt] ?? 2500;
          await sleepWithAbort(delayMs, controller.signal);
          continue;
        }
        throw err;
      }
    }

    if (controller.signal.aborted || signal?.aborted) {
      throw createAbortError();
    }

    const aiAnalysis = sanitizeAnalysisMarkdown(rawOutput);
    if (!aiAnalysis) {
      throw new Error('模型返回的详解内容为空，请重试或检查模型配置。');
    }

    // 在读写事务内校验题目未被软删除且请求未被取消，严格单调推进 updatedAt 后落盘
    let written = false;
    await db.transaction('rw', db.questions, async () => {
      if (controller.signal.aborted || signal?.aborted) return;
      const latest = await db.questions.get(question.id);
      if (!latest || latest.deleted === true) return;
      const nextTs = Math.max(Date.now(), (Number(latest.updatedAt) || 0) + 1);
      await db.questions.update(question.id, {
        aiAnalysis,
        updatedAt: nextTs,
      });
      written = true;
    });

    if (controller.signal.aborted || signal?.aborted) {
      throw createAbortError();
    }

    const durationMs = Math.round(performance.now() - startedAt);
    appLogger.info(
      'analysis',
      written
        ? `错题详解生成成功 (${(durationMs / 1000).toFixed(2)}s)`
        : `错题详解生成完成但题目已被删除，已跳过落盘 (${(durationMs / 1000).toFixed(2)}s)`,
      {
        provider: config.provider,
        mode: config.mode,
        model: config.model,
        imagesCount: images.length,
        durationMs,
        written,
        ...(usage ? { usage } : {}),
      },
      { alwaysRecord: true },
    );

    return aiAnalysis;
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    if (timedOut) {
      appLogger.error('analysis', '错题详解生成超时', {
        provider: config.provider,
        model: config.model,
        durationMs,
      });
      throw new Error(
        `AI 详解生成超时（超过 ${Math.round(ANALYSIS_TIMEOUT_MS / 1000)} 秒），请检查网络或稍后重试。`,
      );
    }
    if (!controller.signal.aborted) {
      appLogger.error('analysis', '错题详解生成失败', {
        provider: config.provider,
        model: config.model,
        durationMs,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
