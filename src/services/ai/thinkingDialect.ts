import type { ThinkingPreference, VlmConfig } from '../../types/schema';

export type ThinkingDialectId =
  | 'dashscope'
  | 'deepseek'
  | 'zhipu_kimi_ark'
  | 'minimax'
  | 'openrouter'
  | 'openai_generic'
  | 'gemini_25'
  | 'gemini_4'
  | 'gemini_3_other';

export interface ThinkingDialectInfo {
  dialectId: ThinkingDialectId;
  label: string;
}

export interface ThinkingPatchCandidate {
  /** 便于日志记录的简短标识，如 "enable_thinking:false" 或 "fallback_none" */
  label: string;
  /** 合并到 OpenAI 请求体顶层，或合并到 Gemini generationConfig */
  patch: Record<string, unknown>;
}

export interface ThinkingPatchPlan extends ThinkingDialectInfo {
  candidates: ThinkingPatchCandidate[];
}

export interface VlmUsageSummary {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
}

/**
 * 识别当前模型所属厂商的思考控制方言
 */
export function detectThinkingDialect(
  provider: VlmConfig['provider'],
  baseUrl: string,
  model: string,
): ThinkingDialectInfo {
  const urlLower = (baseUrl || '').trim().toLowerCase();
  const modelLower = (model || '').trim().toLowerCase();

  if (provider === 'gemini') {
    if (/gemini[-_ ]?2\.5/.test(modelLower)) {
      return { dialectId: 'gemini_25', label: 'Gemini 2.5' };
    }
    if (/gemini[-_ ]?4(?:\b|[.-])/.test(modelLower)) {
      return { dialectId: 'gemini_4', label: 'Gemini 4' };
    }
    return { dialectId: 'gemini_3_other', label: 'Gemini 3 / 通用' };
  }

  // OpenAI 兼容协议多厂商匹配
  if (
    urlLower.includes('dashscope') ||
    urlLower.includes('aliyuncs') ||
    /(?:^|\/)qwen|qwq/.test(modelLower)
  ) {
    return { dialectId: 'dashscope', label: '阿里云百炼 / Qwen' };
  }

  if (urlLower.includes('deepseek') || modelLower.includes('deepseek')) {
    return { dialectId: 'deepseek', label: 'DeepSeek' };
  }

  if (
    urlLower.includes('bigmodel') ||
    urlLower.includes('zhipu') ||
    urlLower.includes('moonshot') ||
    urlLower.includes('kimi') ||
    urlLower.includes('volces') ||
    urlLower.includes('ark.') ||
    /(?:^|\/)(?:glm|kimi|doubao|ep-)/.test(modelLower)
  ) {
    return { dialectId: 'zhipu_kimi_ark', label: '智谱 GLM / Kimi / 火山方舟' };
  }

  if (
    urlLower.includes('minimax') ||
    urlLower.includes('minimaxi') ||
    modelLower.includes('minimax')
  ) {
    return { dialectId: 'minimax', label: 'MiniMax' };
  }

  if (urlLower.includes('openrouter.ai')) {
    return { dialectId: 'openrouter', label: 'OpenRouter' };
  }

  return { dialectId: 'openai_generic', label: 'OpenAI 兼容通用' };
}

/**
 * 按厂商方言与思考偏好生成有序请求参数补丁候选链（末尾始终附带空补丁用于 400/422 自动无感降级）
 */
export function buildThinkingPatchCandidates(
  provider: VlmConfig['provider'],
  baseUrl: string,
  model: string,
  preference: ThinkingPreference,
): ThinkingPatchPlan {
  const info = detectThinkingDialect(provider, baseUrl, model);

  if (preference === 'default') {
    return {
      ...info,
      candidates: [{ label: 'default', patch: {} }],
    };
  }

  const isOff = preference === 'off';

  switch (info.dialectId) {
    case 'dashscope':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'enable_thinking:false', patch: { enable_thinking: false } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'enable_thinking:true', patch: { enable_thinking: true } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'deepseek':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'reasoning_effort:none', patch: { reasoning_effort: 'none' } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'thinking:enabled', patch: { thinking: { type: 'enabled' } } },
              { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'zhipu_kimi_ark':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'thinking:enabled', patch: { thinking: { type: 'enabled' } } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'minimax':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'reasoning_split:true', patch: { reasoning_split: true } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              {
                label: 'thinking:enabled+reasoning_split',
                patch: { thinking: { type: 'enabled' }, reasoning_split: true },
              },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'openrouter':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'reasoning.effort:none', patch: { reasoning: { effort: 'none' } } },
              { label: 'reasoning.effort:low', patch: { reasoning: { effort: 'low' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'reasoning.effort:high', patch: { reasoning: { effort: 'high' } } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'openai_generic':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'reasoning_effort:none', patch: { reasoning_effort: 'none' } },
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'gemini_25':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinkingBudget:0', patch: { thinkingConfig: { thinkingBudget: 0 } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'thinkingBudget:8192', patch: { thinkingConfig: { thinkingBudget: 8192 } } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'gemini_4':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinkingLevel:LOW', patch: { thinkingConfig: { thinkingLevel: 'LOW' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'thinkingLevel:HIGH', patch: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
              { label: 'fallback_none', patch: {} },
            ],
      };

    case 'gemini_3_other':
    default:
      return {
        ...info,
        candidates: isOff
          ? [
              {
                label: 'thinkingLevel:MINIMAL',
                patch: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
              },
              { label: 'thinkingLevel:LOW', patch: { thinkingConfig: { thinkingLevel: 'LOW' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'thinkingLevel:HIGH', patch: { thinkingConfig: { thinkingLevel: 'HIGH' } } },
              { label: 'fallback_none', patch: {} },
            ],
      };
  }
}

/**
 * 从 OpenAI 兼容响应的 message 中仅提取最终答案正文，自动跳过 reasoning_content / reasoning / reasoning_details 及思考分片
 */
export function extractOpenAiMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const msg = message as {
    content?: string | Array<{ type?: string; text?: string }>;
  };
  const content = msg.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => {
        const type = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
        return type !== 'reasoning' && type !== 'thinking' && type !== 'thought';
      })
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
      .trim();
  }
  return '';
}

/**
 * 提取 OpenAI 兼容响应中的 Token 消耗统计（含 reasoning_tokens）
 */
export function extractOpenAiUsage(data: unknown): VlmUsageSummary | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const usage = (data as Record<string, unknown>).usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const details =
    u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
      ? (u.completion_tokens_details as Record<string, unknown>)
      : undefined;

  const promptTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined;
  const completionTokens =
    typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined;
  const reasoningTokens =
    typeof details?.reasoning_tokens === 'number'
      ? details.reasoning_tokens
      : typeof u.reasoning_tokens === 'number'
        ? u.reasoning_tokens
        : undefined;

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

/**
 * 提取 Gemini 响应中的 Token 消耗统计（含 thoughtsTokenCount）
 */
export function extractGeminiUsage(data: unknown): VlmUsageSummary | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const meta = (data as Record<string, unknown>).usageMetadata;
  if (!meta || typeof meta !== 'object') return undefined;
  const m = meta as Record<string, unknown>;

  const promptTokens = typeof m.promptTokenCount === 'number' ? m.promptTokenCount : undefined;
  const completionTokens =
    typeof m.candidatesTokenCount === 'number' ? m.candidatesTokenCount : undefined;
  const reasoningTokens =
    typeof m.thoughtsTokenCount === 'number' ? m.thoughtsTokenCount : undefined;

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}
