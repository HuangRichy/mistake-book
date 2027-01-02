import type { ThinkingPreference, VlmConfig } from '../../types/schema';

export type ThinkingDialectId =
  | 'dashscope'
  | 'deepseek'
  | 'zhipu_kimi'
  | 'volcengine_ark'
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

export interface ThinkingPatchBuildOptions {
  /** 当前请求是否为 SSE 流式（默认 true）；用于避免在非流式调用中首试 DashScope 仅流式可用的参数组合 */
  stream?: boolean;
}

export interface VlmUsageSummary {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
}

/**
 * 识别当前模型所属厂商的思考控制方言：
 * - 官方与聚合网关域名（OpenRouter / 百炼 / DeepSeek / 智谱 / Kimi / 火山方舟 / MiniMax）严格优先于模型名启发式正则，
 *   防止通过 OpenRouter 等聚合网关中转国产模型时误发原生厂商私有字段。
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

  // 一、优先按明确的聚合网关 / 官方域名判定（绝对优先于模型名）
  if (urlLower.includes('openrouter.ai')) {
    return { dialectId: 'openrouter', label: 'OpenRouter' };
  }
  if (urlLower.includes('dashscope') || urlLower.includes('aliyuncs')) {
    return { dialectId: 'dashscope', label: '阿里云百炼 / Qwen' };
  }
  if (urlLower.includes('deepseek')) {
    return { dialectId: 'deepseek', label: 'DeepSeek' };
  }
  if (urlLower.includes('volces') || urlLower.includes('ark.')) {
    return { dialectId: 'volcengine_ark', label: '火山方舟 / 豆包' };
  }
  if (
    urlLower.includes('bigmodel') ||
    urlLower.includes('zhipu') ||
    urlLower.includes('moonshot') ||
    urlLower.includes('kimi')
  ) {
    return { dialectId: 'zhipu_kimi', label: '智谱 GLM / Kimi' };
  }
  if (urlLower.includes('minimax') || urlLower.includes('minimaxi')) {
    return { dialectId: 'minimax', label: 'MiniMax' };
  }

  // 二、自定义中转站未命中已知域名时，回退至模型名启发式识别
  if (/(?:^|\/)(?:qwen|qwq)/.test(modelLower)) {
    return { dialectId: 'dashscope', label: '阿里云百炼 / Qwen' };
  }
  if (modelLower.includes('deepseek')) {
    return { dialectId: 'deepseek', label: 'DeepSeek' };
  }
  if (/(?:^|\/)(?:doubao|ep-)/.test(modelLower)) {
    return { dialectId: 'volcengine_ark', label: '火山方舟 / 豆包' };
  }
  if (/(?:^|\/)(?:glm|kimi)/.test(modelLower)) {
    return { dialectId: 'zhipu_kimi', label: '智谱 GLM / Kimi' };
  }
  if (modelLower.includes('minimax')) {
    return { dialectId: 'minimax', label: 'MiniMax' };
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
  options?: ThinkingPatchBuildOptions,
): ThinkingPatchPlan {
  const info = detectThinkingDialect(provider, baseUrl, model);

  if (preference === 'default') {
    return {
      ...info,
      candidates: [{ label: 'default', patch: {} }],
    };
  }

  const isOff = preference === 'off';
  const isLow = preference === 'low';
  const isNonStream = options?.stream === false;

  switch (info.dialectId) {
    case 'dashscope': {
      const modelLower = (model || '').trim().toLowerCase();
      const isOmni = modelLower.includes('omni');
      const isQwen38Or4 = /qwen[-_ ]?(?:3\.8|4)(?:\b|[.-])/.test(modelLower);

      const offCandidates: ThinkingPatchCandidate[] = isOmni
        ? [
            { label: 'reasoning_effort:none', patch: { reasoning_effort: 'none' } },
            { label: 'enable_thinking:false', patch: { enable_thinking: false } },
            { label: 'fallback_none', patch: {} },
          ]
        : isQwen38Or4
          ? [
              { label: 'enable_thinking:false', patch: { enable_thinking: false } },
              { label: 'reasoning_effort:none', patch: { reasoning_effort: 'none' } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'enable_thinking:false', patch: { enable_thinking: false } },
              { label: 'fallback_none', patch: {} },
            ];

      // 非流式调用（如阶段二单题 OCR）避免首试 DashScope 仅流式可用的 enable_thinking:true 组合，减少 400 往返
      const lowCandidates: ThinkingPatchCandidate[] =
        isOmni || isNonStream
          ? [
              { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              {
                label: 'enable_thinking:true+budget:256',
                patch: { enable_thinking: true, thinking_budget: 256 },
              },
              { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
              { label: 'fallback_none', patch: {} },
            ];

      const onCandidates: ThinkingPatchCandidate[] = isOmni
        ? [
            { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
            { label: 'enable_thinking:true', patch: { enable_thinking: true } },
            { label: 'fallback_none', patch: {} },
          ]
        : isQwen38Or4
          ? [
              { label: 'enable_thinking:true', patch: { enable_thinking: true } },
              { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
              { label: 'fallback_none', patch: {} },
            ]
          : [
              { label: 'enable_thinking:true', patch: { enable_thinking: true } },
              { label: 'fallback_none', patch: {} },
            ];

      return {
        ...info,
        candidates: isOff ? offCandidates : isLow ? lowCandidates : onCandidates,
      };
    }

    case 'deepseek':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'reasoning_effort:none', patch: { reasoning_effort: 'none' } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [
                { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
                { label: 'fallback_none', patch: {} },
              ]
            : [
                { label: 'thinking:enabled', patch: { thinking: { type: 'enabled' } } },
                { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
                { label: 'fallback_none', patch: {} },
              ],
      };

    case 'volcengine_ark':
      return {
        ...info,
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'reasoning_effort:minimal', patch: { reasoning_effort: 'minimal' } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [
                { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
                { label: 'fallback_none', patch: {} },
              ]
            : [
                { label: 'thinking:enabled', patch: { thinking: { type: 'enabled' } } },
                { label: 'reasoning_effort:high', patch: { reasoning_effort: 'high' } },
                { label: 'fallback_none', patch: {} },
              ],
      };

    case 'zhipu_kimi':
      return {
        ...info,
        // 仅支持二元开关的模型在 low 模式下干净回退至服务端默认，绝不暗中强开深度思考
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [{ label: 'fallback_none', patch: {} }]
            : [
                { label: 'thinking:enabled', patch: { thinking: { type: 'enabled' } } },
                { label: 'fallback_none', patch: {} },
              ],
      };

    case 'minimax':
      return {
        ...info,
        // off 模式不误传 reasoning_split: true；low 模式在二元思考模型上干净回退服务端默认
        candidates: isOff
          ? [
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [{ label: 'fallback_none', patch: {} }]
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
          : isLow
            ? [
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
              { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
              { label: 'thinking:disabled', patch: { thinking: { type: 'disabled' } } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [
                { label: 'reasoning_effort:low', patch: { reasoning_effort: 'low' } },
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
        // 兼容 gemini-2.5-pro 拒收 thinkingBudget: 0 的情况，自动降级至最低思考预算 128 再回退默认
        candidates: isOff
          ? [
              { label: 'thinkingBudget:0', patch: { thinkingConfig: { thinkingBudget: 0 } } },
              { label: 'thinkingBudget:128', patch: { thinkingConfig: { thinkingBudget: 128 } } },
              { label: 'fallback_none', patch: {} },
            ]
          : isLow
            ? [
                { label: 'thinkingBudget:256', patch: { thinkingConfig: { thinkingBudget: 256 } } },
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
        candidates: isOff || isLow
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
          : isLow
            ? [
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
 * 判断 OpenAI 推理模型系列（o1 / o3 / o4 / gpt-5）：此类模型通常要求使用 max_completion_tokens 且拒收非默认 temperature
 */
export function isOpenAiReasoningTokenParamModel(model: string): boolean {
  const m = (model || '').trim().toLowerCase();
  return /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:$|[.-])/.test(m);
}

/**
 * 判断 HTTP 400 报错是否源于 max_tokens / temperature 参数不被推理模型支持
 */
export function isMaxTokensOrTempRejectedError(detail: string): boolean {
  const lower = (typeof detail === 'string' ? detail : '').toLowerCase();
  return (
    (lower.includes('max_tokens') &&
      (lower.includes('max_completion_tokens') ||
        lower.includes('unsupported') ||
        lower.includes('not supported') ||
        lower.includes('unknown'))) ||
    (lower.includes('temperature') &&
      (lower.includes('unsupported') ||
        lower.includes('not supported') ||
        lower.includes('only the default') ||
        lower.includes('does not support')))
  );
}

/**
 * 判断 HTTP 400 / 422 报错是否属于非思考参数类的确定性错误（欠费、模型不存在、上下文超限、内容审查、鉴权/图片损坏），
 * 命中时应立即终止，绝不重复传大图做无意义的思考参数降级。
 */
export function isNonParamHttp400Error(detail: string): boolean {
  const lower = (typeof detail === 'string' ? detail : '').toLowerCase();
  return (
    /insufficient[_\s-]?(?:quota|balance|credit|funds)|billing|arrears|overdue|余额不足|欠费|配额/.test(
      lower,
    ) ||
    /model[_\s-]?not[_\s-]?found|does not exist|no such model|invalid model|unknown model|模型不存在|未开通/.test(
      lower,
    ) ||
    /context[_\s-]?length|maximum context|too many tokens|prompt is too long|输入过长|超出最大长度/.test(
      lower,
    ) ||
    /content[_\s-]?(?:policy|filter|moderation)|safety|unsafe|敏感内容|违规/.test(lower) ||
    /invalid[_\s-]?api[_\s-]?key|unauthorized|permission denied|access denied/.test(lower)
  );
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
