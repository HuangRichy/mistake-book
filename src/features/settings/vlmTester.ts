import type { VlmConfig } from '../../types/schema';
import {
  detectThinkingDialect,
  isMaxTokensOrTempRejectedError,
  isOpenAiReasoningTokenParamModel,
} from '../../services/ai/thinkingDialect';
import { appLogger } from '../../utils/appLogger';

export interface VlmTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

/**
 * 尝试从错误响应体中提取可读的接口错误信息
 */
async function extractErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) {
      return `HTTP ${response.status}`;
    }
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof json.error === 'string' && json.error) {
        return json.error;
      }
      if (json.error && typeof json.error === 'object' && json.error.message) {
        return json.error.message;
      }
      if (json.message) {
        return json.message;
      }
    } catch {
      // 非 JSON 文本直接截断返回
    }
    return text.length > 160 ? `${text.slice(0, 160)}...` : text;
  } catch {
    return `HTTP ${response.status}`;
  }
}

/**
 * 构建 OpenAI 兼容接口的 chat/completions 请求地址
 */
function buildOpenAiChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

/**
 * 构建 Gemini Native 的 generateContent 请求地址（密钥改走 x-goog-api-key 请求头）
 */
function buildGeminiGenerateUrl(baseUrl: string, model: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    trimmed = 'https://generativelanguage.googleapis.com';
  }
  const hasVersionSegment = /\/v1(?:beta|alpha)?$/i.test(trimmed);
  const apiBase = hasVersionSegment ? trimmed : `${trimmed}/v1beta`;
  const cleanModel = model.trim().replace(/^models\//, '');
  return `${apiBase}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

/**
 * 测试当前 VLM 配置的接口连通性与鉴权有效性
 */
export async function testVlmConnection(
  config: VlmConfig,
): Promise<VlmTestResult> {
  const baseUrl = config.baseUrl.trim();
  const apiKey = config.apiKey.trim();
  const model = config.model.trim();

  if (!baseUrl) {
    return { ok: false, message: '请先填写 Base URL' };
  }
  if (!apiKey) {
    return { ok: false, message: '请先填写 API Key' };
  }
  if (!model) {
    return { ok: false, message: '请先填写 Model Name' };
  }

  const dialect = detectThinkingDialect(config.provider, baseUrl, model);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  const startedAt = performance.now();

  try {
    let response: Response;

    if (config.provider === 'gemini') {
      const endpoint = buildGeminiGenerateUrl(baseUrl, model);
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: 'Reply OK' }],
            },
          ],
          generationConfig: {
            maxOutputTokens: 128,
          },
        }),
        signal: controller.signal,
      });
    } else {
      const endpoint = buildOpenAiChatUrl(baseUrl);
      const sendOpenAiPing = (useMaxCompletionTokens: boolean) =>
        fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Reply OK' }],
            ...(useMaxCompletionTokens
              ? { max_completion_tokens: 256 }
              : { max_tokens: 128 }),
          }),
          signal: controller.signal,
        });

      const preferCompletionTokens = isOpenAiReasoningTokenParamModel(model);
      response = await sendOpenAiPing(preferCompletionTokens);

      // 兼容 o1/o3/gpt-5 及部分代理模型拒收 max_tokens 时自动切为 max_completion_tokens 重试
      if (!response.ok && response.status === 400 && !preferCompletionTokens) {
        const firstDetail = await extractErrorDetail(response);
        if (isMaxTokensOrTempRejectedError(firstDetail)) {
          appLogger.warn('vlm', '连通性测试遇 max_tokens 不支持，自动改用 max_completion_tokens 重试', {
            provider: config.provider,
            dialect: dialect.dialectId,
            model,
          });
          response = await sendOpenAiPing(true);
        } else {
          const latencyMs = Math.round(performance.now() - startedAt);
          appLogger.error('vlm', '连通性测试失败', {
            provider: config.provider,
            dialect: dialect.dialectId,
            model,
            status: response.status,
            latencyMs,
            detail: firstDetail,
          });
          return {
            ok: false,
            message: `接口请求失败（HTTP ${response.status}）：${firstDetail}`,
            latencyMs,
          };
        }
      }
    }

    const latencyMs = Math.round(performance.now() - startedAt);

    if (!response.ok) {
      const detail = await extractErrorDetail(response);
      appLogger.error('vlm', '连通性测试失败', {
        provider: config.provider,
        dialect: dialect.dialectId,
        model,
        status: response.status,
        latencyMs,
        detail,
      });
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          message: `鉴权失败（HTTP ${response.status}）：${detail}`,
          latencyMs,
        };
      }
      return {
        ok: false,
        message: `接口请求失败（HTTP ${response.status}）：${detail}`,
        latencyMs,
      };
    }

    // 严格校验响应体为合法 JSON 对象，避免代理错误页/HTML 200 误报连通成功
    const rawBody = (await response.text()).trim();
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        appLogger.warn('vlm', '连通性测试返回非 JSON 对象', {
          provider: config.provider,
          model,
          latencyMs,
        });
        return {
          ok: false,
          message: '接口返回了非 JSON 对象响应，请检查 Base URL 是否指向正确的 API 地址',
          latencyMs,
        };
      }
      const record = parsed as { error?: { message?: string } | string | null };
      if (record.error) {
        const errText =
          typeof record.error === 'string'
            ? record.error
            : typeof record.error === 'object' && record.error.message
              ? record.error.message
              : JSON.stringify(record.error).slice(0, 160);
        appLogger.error('vlm', '连通性测试收到 HTTP 200 业务错误载荷', {
          provider: config.provider,
          dialect: dialect.dialectId,
          model,
          latencyMs,
          detail: errText,
        });
        return {
          ok: false,
          message: `模型接口返回错误：${errText}`,
          latencyMs,
        };
      }
    } catch {
      appLogger.warn('vlm', '连通性测试返回非 JSON 文本', {
        provider: config.provider,
        model,
        latencyMs,
      });
      return {
        ok: false,
        message: '接口返回了非 JSON 内容（可能为网页或反代错误页），请检查 Base URL 配置',
        latencyMs,
      };
    }

    appLogger.info(
      'vlm',
      `连通性测试成功 (${latencyMs}ms)`,
      {
        provider: config.provider,
        dialect: dialect.dialectId,
        model,
        latencyMs,
      },
      { alwaysRecord: true },
    );

    return {
      ok: true,
      message: `连接成功！模型「${model}」响应正常（耗时 ${latencyMs} ms）`,
      latencyMs,
    };
  } catch (err) {
    const isAborted =
      controller.signal.aborted ||
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError');
    if (isAborted) {
      appLogger.error('vlm', '连通性测试超时 (15s)', {
        provider: config.provider,
        dialect: dialect.dialectId,
        model,
      });
      return {
        ok: false,
        message: '连接超时（超过 15 秒），请检查网络或 Base URL 地址',
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    appLogger.error('vlm', '连通性测试网络异常', {
      provider: config.provider,
      dialect: dialect.dialectId,
      model,
      error: msg,
    });
    return {
      ok: false,
      message: `无法连接到模型接口：${msg}`,
    };
  } finally {
    window.clearTimeout(timer);
  }
}
