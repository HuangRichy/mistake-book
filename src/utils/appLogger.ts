import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import type { AdvancedCaptureConfig, VlmConfig } from '../types/schema';

export type AppLogLevel = 'info' | 'warn' | 'error';
export type AppLogCategory = 'vlm' | 'analysis' | 'sync' | 'print' | 'system';

export interface AppLogEntry {
  ts: number;
  level: AppLogLevel;
  category: AppLogCategory;
  message: string;
  data?: Record<string, unknown>;
}

export interface DiagnosticEnvSummary {
  vlmConfig?: Pick<VlmConfig, 'provider' | 'baseUrl' | 'model'> | null;
  advancedConfig?: AdvancedCaptureConfig | null;
  dialectLabel?: string;
}

const LOG_STORAGE_KEY = 'mistake_book_diagnostic_logs_v1';
const ADVANCED_CONFIG_MIRROR_KEY = 'mistake_book_advanced_capture_config_v1';
const MAX_LOG_ENTRIES = 150;
const MAX_PERSISTED_CHARS = 60_000;
const MAX_STRING_LEN = 420;
const MAX_SANITIZE_DEPTH = 4;

// 敏感键名匹配：命中任意键即彻底脱敏，绝不落盘或导出明文凭证
const SENSITIVE_KEY_PATTERN =
  /api[_-]?key|secret|token|password|passwd|authorization|cookie|anon[_-]?key|access[_-]?key|private[_-]?key|bearer|credential/i;

/**
 * 对任意文本执行强制敏感信息脱敏（Bearer / sk- / AIza / GitHub PAT / Basic / URL 查询参数密钥）
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let out = input;
  // Bearer / Basic 授权头值
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***REDACTED***');
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1***REDACTED***');
  // 常见 API Key 前缀（OpenAI / DashScope / DeepSeek / Anthropic / Gemini / GitHub）
  out = out.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '***REDACTED***');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '***REDACTED_JWT***');
  // URL 查询参数中的敏感字段（key/api_key/token/password/secret/auth 等）
  out = out.replace(
    /([?&](?:api[_-]?key|apikey|key|token|access_token|secret|password|passwd|auth|anon_key)=)[^&\s"'`]+/gi,
    '$1***REDACTED***',
  );
  // x-goog-api-key / Authorization 键值对文本形式
  out = out.replace(
    /((?:x-goog-api-key|authorization)\s*[:=]\s*["']?)[^\s"',}]+/gi,
    '$1***REDACTED***',
  );
  return out;
}

/**
 * 递归清洗结构化日志载荷：移除/脱敏敏感字段并裁剪过长字符串
 */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isNaN(value) ? 'NaN' : value;
  }
  if (typeof value === 'string') {
    const redacted = redactSensitiveText(value);
    return redacted.length > MAX_STRING_LEN
      ? `${redacted.slice(0, MAX_STRING_LEN)}…`
      : redacted;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogValue(value.message, depth + 1),
    };
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[MaxDepth]';
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 32);
    for (const [k, v] of entries) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '***REDACTED***';
      } else if (v !== undefined) {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value));
}

function sanitizeUrlHost(rawUrl?: string): string {
  if (!rawUrl || !rawUrl.trim()) return '(未配置)';
  const trimmed = rawUrl.trim();
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${cleanPath || ''}`;
  } catch {
    return redactSensitiveText(trimmed.split('?')[0] || trimmed);
  }
}

function isVerboseLogEnabled(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(ADVANCED_CONFIG_MIRROR_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as Partial<AdvancedCaptureConfig>;
    return typeof parsed.enableVerboseLog === 'boolean' ? parsed.enableVerboseLog : true;
  } catch {
    return true;
  }
}

function loadInitialLogs(): AppLogEntry[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is AppLogEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as AppLogEntry).ts === 'number' &&
          typeof (item as AppLogEntry).message === 'string',
      )
      .slice(-MAX_LOG_ENTRIES);
  } catch {
    return [];
  }
}

let logs: AppLogEntry[] = loadInitialLogs();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // 忽略订阅者异常
    }
  });
}

function persistLogs(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    let slice = logs.slice(-MAX_LOG_ENTRIES);
    let serialized = JSON.stringify(slice);
    while (serialized.length > MAX_PERSISTED_CHARS && slice.length > 10) {
      slice = slice.slice(Math.ceil(slice.length * 0.25));
      serialized = JSON.stringify(slice);
    }
    window.localStorage.setItem(LOG_STORAGE_KEY, serialized);
  } catch {
    // 忽略隐私模式或配额超限
  }
}

function appendEntry(
  level: AppLogLevel,
  category: AppLogCategory,
  message: string,
  data?: Record<string, unknown>,
  options?: { alwaysRecord?: boolean },
): void {
  // 关闭详细日志时，仍强制记录 warn / error 与关键摘要事件，避免故障无迹可查
  if (level === 'info' && !options?.alwaysRecord && !isVerboseLogEnabled()) {
    return;
  }

  const sanitizedData =
    data && Object.keys(data).length > 0
      ? (sanitizeLogValue(data) as Record<string, unknown>)
      : undefined;

  const entry: AppLogEntry = {
    ts: Date.now(),
    level,
    category,
    message: redactSensitiveText(message).slice(0, MAX_STRING_LEN),
    ...(sanitizedData ? { data: sanitizedData } : {}),
  };

  logs = [...logs.slice(-(MAX_LOG_ENTRIES - 1)), entry];
  persistLogs();
  notifyListeners();
}

function formatIsoLocal(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function buildLogFileName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `mistake-book-logs-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
}

/**
 * 导出完整脱敏纯文本诊断日志（含运行环境、当前模型/流水线配置、以及最近 150 条环形日志）
 */
export function exportDiagnosticLogText(env?: DiagnosticEnvSummary): string {
  const platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : 'N/A';

  const headerLines = [
    '================ 错题本诊断日志（已自动脱敏） ================',
    `ExportTime: ${formatIsoLocal(Date.now())}`,
    `Platform: ${platform}`,
    `UserAgent: ${redactSensitiveText(ua)}`,
  ];

  if (env?.vlmConfig) {
    headerLines.push(
      `VLMProvider: ${env.vlmConfig.provider}`,
      `VLMModel: ${env.vlmConfig.model || '(未填写)'}`,
      `VLMBaseUrl: ${sanitizeUrlHost(env.vlmConfig.baseUrl)}`,
    );
  }
  if (env?.dialectLabel) {
    headerLines.push(`ThinkingDialect: ${env.dialectLabel}`);
  }
  if (env?.advancedConfig) {
    headerLines.push(
      `ThinkingMode: ${env.advancedConfig.vlmThinkingMode}`,
      `PipelineMode: ${env.advancedConfig.capturePipelineMode}`,
      `VlmImageQuality: ${env.advancedConfig.vlmImageQuality}`,
      `VerboseLog: ${env.advancedConfig.enableVerboseLog ? 'on' : 'off'}`,
    );
  }

  headerLines.push(`Entries: ${logs.length} / ${MAX_LOG_ENTRIES}`);
  headerLines.push('==============================================================', '');

  if (logs.length === 0) {
    headerLines.push('(暂无日志记录)');
    return headerLines.join('\n');
  }

  const bodyLines = logs.map((entry) => {
    const levelTag = entry.level.toUpperCase().padEnd(5, ' ');
    const catTag = entry.category.padEnd(8, ' ');
    const dataText = entry.data ? ` | ${JSON.stringify(entry.data)}` : '';
    return `[${formatIsoLocal(entry.ts)}] [${levelTag}] [${catTag}] ${entry.message}${dataText}`;
  });

  // 导出前再执行一遍全量字符串脱敏作为双重安全兜底
  return redactSensitiveText([...headerLines, ...bodyLines].join('\n'));
}

/**
 * 导出并分享/下载诊断日志 .txt 文件（原生 iOS/Android 走 Cache + Share 并在 finally 安全清理）
 */
export async function shareOrDownloadDiagnosticLogs(
  env?: DiagnosticEnvSummary,
): Promise<{ fileName: string; entryCount: number }> {
  const fileName = buildLogFileName();
  const content = exportDiagnosticLogText(env);

  if (Capacitor.isNativePlatform()) {
    try {
      const written = await Filesystem.writeFile({
        path: fileName,
        data: content,
        directory: Directory.Cache,
        encoding: Encoding.UTF8,
      });

      await Share.share({
        title: fileName,
        files: [written.uri],
        dialogTitle: '分享错题本诊断日志',
      });
    } finally {
      const cleanup = () => {
        void Filesystem.deleteFile({
          path: fileName,
          directory: Directory.Cache,
        }).catch(() => undefined);
      };
      if (Capacitor.getPlatform() === 'android') {
        window.setTimeout(cleanup, 30_000);
      } else {
        await Filesystem.deleteFile({
          path: fileName,
          directory: Directory.Cache,
        }).catch(() => undefined);
      }
    }
  } else {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return { fileName, entryCount: logs.length };
}

/**
 * 一键复制脱敏诊断日志到剪贴板（带 execCommand 回退）
 */
export async function copyDiagnosticLogs(env?: DiagnosticEnvSummary): Promise<boolean> {
  const text = exportDiagnosticLogText(env);
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退至 textarea 复制
  }

  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  return false;
}

export const appLogger = {
  log: appendEntry,
  info(
    category: AppLogCategory,
    message: string,
    data?: Record<string, unknown>,
    options?: { alwaysRecord?: boolean },
  ): void {
    appendEntry('info', category, message, data, options);
  },
  warn(category: AppLogCategory, message: string, data?: Record<string, unknown>): void {
    appendEntry('warn', category, message, data);
  },
  error(category: AppLogCategory, message: string, data?: Record<string, unknown>): void {
    appendEntry('error', category, message, data);
  },
  getLogs(): AppLogEntry[] {
    return logs;
  },
  clearLogs(): void {
    logs = [];
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(LOG_STORAGE_KEY);
      }
    } catch {
      // 忽略
    }
    notifyListeners();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
