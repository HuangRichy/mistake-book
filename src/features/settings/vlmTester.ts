import { t } from '../../i18n';
import type { VlmConfig } from '../../types/schema';
import {
  detectThinkingDialect,
  isMaxTokensOrTempRejectedError,
  isOpenAiReasoningTokenParamModel,
} from '../../services/ai/thinkingDialect';
import { appLogger } from '../../utils/appLogger';
import { redactSensitiveErrorText } from '../../utils/friendlyError';
import { assertAllowedVlmBaseUrl } from '../capture/vlmService';

export interface VlmTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

function sanitizeErrorDetail(text: string, maxLen = 160): string {
  const redacted = redactSensitiveErrorText(text).trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}...` : redacted;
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
        error?: { message?: unknown } | string;
        message?: unknown;
      } | null;
      if (json && typeof json === 'object') {
        if (typeof json.error === 'string' && json.error) {
          return sanitizeErrorDetail(json.error);
        }
        if (
          json.error &&
          typeof json.error === 'object' &&
          typeof json.error.message === 'string' &&
          json.error.message
        ) {
          return sanitizeErrorDetail(json.error.message);
        }
        if (typeof json.message === 'string' && json.message) {
          return sanitizeErrorDetail(json.message);
        }
      }
    } catch {
      // 非 JSON 文本直接截断返回
    }
    return sanitizeErrorDetail(text);
  } catch {
    return `HTTP ${response.status}`;
  }
}

/**
 * 构建 OpenAI 兼容接口的 chat/completions 请求地址
 */
function buildOpenAiChatUrl(baseUrl: string): string {
  const trimmed = assertAllowedVlmBaseUrl(baseUrl.trim().replace(/\/+$/, ''));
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
  trimmed = stripGeminiKeyQueryParams(assertAllowedVlmBaseUrl(trimmed));
  const hasVersionSegment = /\/v1(?:beta|alpha)?$/i.test(trimmed);
  const apiBase = hasVersionSegment ? trimmed : `${trimmed}/v1beta`;
  const cleanModel = model.trim().replace(/^models\//, '').replace(/[^A-Za-z0-9._:/-]/g, '');
  if (!cleanModel) {
    throw new Error('模型名称无效');
  }
  const encodedModel = cleanModel
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${apiBase}/models/${encodedModel}:generateContent`;
}

/**
 * 测试当前 VLM 配置的接口连通性与鉴权有效性
 */
export async function testVlmConnection(
  config: VlmConfig,
  externalSignal?: AbortSignal,
): Promise<VlmTestResult> {
  const baseUrl = config.baseUrl.trim();
  const apiKey = config.apiKey.trim();
  const model = config.model.trim();

  if (!baseUrl) {
    return { ok: false, message: t('vlmTester.missingBaseUrl') };
  }
  if (!apiKey) {
    return { ok: false, message: t('vlmTester.missingApiKey') };
  }
  if (!model) {
    return { ok: false, message: t('vlmTester.missingModelName') };
  }
  try {
    assertAllowedVlmBaseUrl(baseUrl);
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const dialect = detectThinkingDialect(config.provider, baseUrl, model);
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
  }, 15_000);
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

      // 兼容 o1/o3/gpt-5 及部分代理模型拒收 max_tokens（400/422）时自动切为 max_completion_tokens 重试
      if (
        !response.ok &&
        (response.status === 400 || response.status === 422) &&
        !preferCompletionTokens
      ) {
        const firstDetail = await extractErrorDetail(response);
        if (isMaxTokensOrTempRejectedError(firstDetail)) {
          appLogger.warn('vlm', '连通性测试遇 max_tokens 不支持，自动改用 max_completion_tokens 重试', {
            provider: config.provider,
            dialect: dialect.dialectId,
            model,
            status: response.status,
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
            message: t('vlmTester.requestFailed', {
              status: response.status,
              detail: firstDetail,
            }),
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
          message: t('vlmTester.authFailed', {
            status: response.status,
            detail,
          }),
          latencyMs,
        };
      }
      return {
        ok: false,
        message: t('vlmTester.requestFailed', {
          status: response.status,
          detail,
        }),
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
          message: t('vlmTester.nonJsonObject'),
          latencyMs,
        };
      }
      const record = parsed as { error?: { message?: string } | string | null };
      if (record.error) {
        const rawErrText =
          typeof record.error === 'string'
            ? record.error
            : typeof record.error === 'object' &&
                typeof record.error.message === 'string' &&
                record.error.message
              ? record.error.message
              : JSON.stringify(record.error);
        const errText = sanitizeErrorDetail(rawErrText);
        appLogger.error('vlm', '连通性测试收到 HTTP 200 业务错误载荷', {
          provider: config.provider,
          dialect: dialect.dialectId,
          model,
          latencyMs,
          detail: errText,
        });
        return {
          ok: false,
          message: t('vlmTester.apiErrorPayload', { detail: errText }),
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
        message: t('vlmTester.nonJsonText'),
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
      message: t('vlmTester.connectSuccess', { model, latencyMs }),
      latencyMs,
    };
  } catch (err) {
    const isAborted =
      controller.signal.aborted ||
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError');
    if (isAborted) {
      if (externalSignal?.aborted && !timedOut) {
        return {
          ok: false,
          message: t('vlmTester.testCancelled'),
        };
      }
      appLogger.error('vlm', '连通性测试超时 (15s)', {
        provider: config.provider,
        dialect: dialect.dialectId,
        model,
      });
      return {
        ok: false,
        message: t('vlmTester.connectTimeout'),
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
      message: t('vlmTester.connectNetworkError', { error: msg }),
    };
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models: string[];
  message: string;
}

function buildOpenAiModelsUrl(baseUrl: string): string {
  const trimmed = assertAllowedVlmBaseUrl(baseUrl.trim().replace(/\/+$/, ''));
  const withoutChat = trimmed.replace(/\/chat\/completions$/i, '');
  if (withoutChat.endsWith('/models')) {
    return withoutChat;
  }
  return `${withoutChat}/models`;
}

function buildGeminiModelsUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    trimmed = 'https://generativelanguage.googleapis.com';
  }
  trimmed = stripGeminiKeyQueryParams(assertAllowedVlmBaseUrl(trimmed));
  const hasVersionSegment = /\/v1(?:beta|alpha)?$/i.test(trimmed);
  const apiBase = hasVersionSegment ? trimmed : `${trimmed}/v1beta`;
  return `${apiBase}/models`;
}

/**
 * 可选能力：从供应商接口拉取可用模型 ID 列表，供用户勾选添加
 */
export async function fetchProviderModels(
  protocol: 'openai' | 'gemini',
  baseUrl: string,
  apiKey: string,
  externalSignal?: AbortSignal,
): Promise<FetchProviderModelsResult> {
  const cleanUrl = baseUrl.trim();
  const cleanKey = apiKey.trim();
  if (!cleanUrl) {
    return { ok: false, models: [], message: t('vlmTester.missingBaseUrl') };
  }
  if (!cleanKey) {
    return { ok: false, models: [], message: t('vlmTester.missingApiKey') };
  }
  try {
    assertAllowedVlmBaseUrl(cleanUrl);
  } catch (err) {
    return {
      ok: false,
      models: [],
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = window.setTimeout(() => controller.abort(), 12_000);

  try {
    const endpoint =
      protocol === 'gemini'
        ? buildGeminiModelsUrl(cleanUrl)
        : buildOpenAiModelsUrl(cleanUrl);
    const headers: Record<string, string> =
      protocol === 'gemini'
        ? { 'x-goog-api-key': cleanKey }
        : { Authorization: `Bearer ${cleanKey}` };

    const response = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await extractErrorDetail(response);
      return {
        ok: false,
        models: [],
        message: t('vlmTester.fetchModelsHttpFailed', {
          status: response.status,
          detail,
        }),
      };
    }

    const rawText = (await response.text()).trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        models: [],
        message: t('vlmTester.fetchModelsNonJson'),
      };
    }

    const found = new Set<string>();
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as {
        data?: Array<{ id?: unknown }>;
        models?: Array<{ name?: unknown; supportedGenerationMethods?: unknown }>;
      };
      if (protocol === 'gemini' && Array.isArray(obj.models)) {
        for (const item of obj.models) {
          if (!item || typeof item.name !== 'string') continue;
          const id = item.name.replace(/^models\//, '').trim();
          if (!id) continue;
          if (/embedding|aqa|imagen|veo/i.test(id)) continue;
          if (
            Array.isArray(item.supportedGenerationMethods) &&
            item.supportedGenerationMethods.length > 0 &&
            !item.supportedGenerationMethods.includes('generateContent')
          ) {
            continue;
          }
          found.add(id);
        }
      } else if (Array.isArray(obj.data)) {
        for (const item of obj.data) {
          if (!item || typeof item.id !== 'string') continue;
          const id = item.id.trim();
          if (!id) continue;
          if (/embedding|whisper|tts-|dall-e|moderation|rerank/i.test(id)) continue;
          found.add(id);
        }
      }
    }

    const models = Array.from(found).sort((a, b) => a.localeCompare(b));
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        message: t('vlmTester.fetchModelsEmpty'),
      };
    }

    return {
      ok: true,
      models,
      message: t('vlmTester.fetchModelsSuccess', { count: models.length }),
    };
  } catch (err) {
    const isAborted =
      controller.signal.aborted ||
      (err instanceof DOMException && err.name === 'AbortError') ||
      (err instanceof Error && err.name === 'AbortError');
    if (isAborted) {
      return {
        ok: false,
        models: [],
        message: externalSignal?.aborted
          ? t('vlmTester.fetchModelsCancelled')
          : t('vlmTester.fetchModelsTimeout'),
      };
    }
    return {
      ok: false,
      models: [],
      message: t('vlmTester.fetchModelsFailed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    };
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
