import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  getRuntimePlatform,
  harmonyCleanupCacheFiles,
  harmonyShareCacheFile,
  harmonyWriteCacheTextFile,
  isNativeHarmonyPlatform,
} from './harmonyBridge';
import type {
  AdvancedCaptureConfig,
  AnalysisModelConfig,
  VlmConfig,
} from '../types/schema';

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
  analysisConfig?: Pick<
    AnalysisModelConfig,
    'mode' | 'provider' | 'baseUrl' | 'model' | 'includeImages'
  > | null;
  advancedConfig?: AdvancedCaptureConfig | null;
  dialectLabel?: string;
}

const LOG_STORAGE_KEY = 'mistake_book_diagnostic_logs_v1';
const ADVANCED_CONFIG_MIRROR_KEY = 'mistake_book_advanced_capture_config_v1';
const LOG_CACHE_PREFIX = 'mistake-book-logs-';
const CACHE_EXPIRE_MS = 24 * 60 * 60 * 1000;
const MAX_LOG_ENTRIES = 150;
const MAX_PERSISTED_CHARS = 60_000;
const PERSIST_DEBOUNCE_MS = 300;
const MAX_STRING_LEN = 420;
const MAX_SANITIZE_DEPTH = 4;

// 敏感键名匹配：命中任意键即彻底脱敏，绝不落盘或导出明文凭证
const SENSITIVE_KEY_PATTERN =
  /api[_-]?key|secret|token|password|passwd|authorization|cookie|anon[_-]?key|access[_-]?key|private[_-]?key|bearer|credential|dsid|x-apple-[a-z0-9-]+|x-goog-api-key|email/i;

/**
 * 对任意文本执行强制敏感信息脱敏：
 * - URL 内嵌账密（https://user:pass@host）
 * - Bearer / Basic 授权头与扩展敏感请求头 / JSON 键值对（cookie、x-api-key、apikey、secret 等）
 * - OpenAI / Gemini / GitHub / AWS / JWT 与常见非 sk- 前缀国产模型密钥（如智谱 32hex.suffix、ms-/ak-/api- 等）
 * - URL 查询参数中的敏感字段
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let out = input;

  // 0. Base64 data URL 载荷
  out = out.replace(/data:[^\s,"'<>]*;base64,[A-Za-z0-9+/=_-]+/gi, '[REDACTED_BASE64]');

  // 1. URL 内嵌账密（如 https://user:pass@dav.jianguoyun.com/...）
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1***REDACTED***@');

  // 2. Bearer / Basic 授权头值
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***REDACTED***');
  out = out.replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1***REDACTED***');

  // 3. 常见 API Key / Token 前缀与国产模型密钥模式
  out = out.replace(/\b(?:sk|rk|pk|ms|ak)-[A-Za-z0-9_-]{8,}\b/g, '***REDACTED***');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '***REDACTED***');
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '***REDACTED***');
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g,
    '***REDACTED_JWT***',
  );
  // 智谱 GLM 等 32 位十六进制 + 点号随机串格式（如 0123456789abcdef0123456789abcdef.AbCdEf123456）
  out = out.replace(/\b[0-9a-f]{32}\.[A-Za-z0-9_-]{10,}\b/gi, '***REDACTED***');
  // 火山方舟 / 通用 UUID 密钥在紧跟密钥语义标识时脱敏（不误伤普通题目 ID）
  out = out.replace(
    /((?:api[_-]?key|apikey|token|secret|password|passwd|auth)\s*[:=]\s*["']?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    '$1***REDACTED***',
  );

  // 4. URL 查询参数中的敏感字段
  out = out.replace(
    /([?&](?:api[_-]?key|apikey|key|token|access_token|refresh_token|secret|password|passwd|auth|anon[_-]?key|signature|sig)=)[^&\s"'`]+/gi,
    '$1***REDACTED***',
  );

  // 5. JSON 字符串键值对形式的敏感字段（"apiKey":"..."、"secret":"..."、"cookie":"..." 等）
  out = out.replace(
    /("(?:x-goog-api-key|x-api-key|x-apple-[a-z0-9-]+|dsid|api[_-]?key|apikey|authorization|proxy-authorization|cookie|set-cookie|secret|password|passwd|token|access_token|refresh_token|anon[_-]?key)"\s*:\s*")[^"]+(")/gi,
    '$1***REDACTED***$2',
  );

  // 6. 多段 Cookie / Set-Cookie 与 Apple 认证头值（覆盖整段以防分号后键值对泄漏）
  out = out.replace(
    /(\b(?:set-cookie|cookie|x-apple-[a-z0-9-]+|dsid)\s*[:=]\s*)[^\r\n"'}]+/gi,
    '$1***REDACTED***',
  );

  // 7. 请求头或普通键值对文本形式（x-api-key: xxx, token=xxx, secret=xxx 等）
  out = out.replace(
    /(\b(?:x-goog-api-key|x-api-key|api[_-]?key|apikey|authorization|proxy-authorization|set-cookie|cookie|secret|password|passwd|token|access_token|refresh_token|anon[_-]?key)\s*[:=]\s*["']?)[^\s"',;}]+/gi,
    '$1***REDACTED***',
  );

  // 8. 邮箱地址脱敏（保护 Apple ID / WebDAV 账号）
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '***@***');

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
    return redactSensitiveText(`${u.protocol}//${u.host}${cleanPath || ''}`);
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
    const cleaned = parsed
      .filter(
        (item): item is AppLogEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as AppLogEntry).ts === 'number' &&
          typeof (item as AppLogEntry).message === 'string',
      )
      .slice(-MAX_LOG_ENTRIES)
      .map((item) => {
        const sanitizedData =
          item.data && typeof item.data === 'object' && Object.keys(item.data).length > 0
            ? (sanitizeLogValue(item.data) as Record<string, unknown>)
            : undefined;
        return {
          ts: item.ts,
          level: item.level,
          category: item.category,
          message: redactSensitiveText(item.message).slice(0, MAX_STRING_LEN),
          ...(sanitizedData ? { data: sanitizedData } : {}),
        };
      });
    // 若历史持久化日志中存在待清洗内容，立即回写脱敏后的版本
    const nextRaw = JSON.stringify(cleaned);
    if (nextRaw !== raw) {
      try {
        window.localStorage.setItem(LOG_STORAGE_KEY, nextRaw);
      } catch {
        // 忽略存储配额限制
      }
    }
    return cleaned;
  } catch {
    return [];
  }
}

let logs: AppLogEntry[] = loadInitialLogs();
const listeners = new Set<() => void>();
let persistTimer: number | null = null;

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // 忽略订阅者异常
    }
  });
}

function persistLogsNow(): void {
  if (persistTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (logs.length === 0) {
      window.localStorage.removeItem(LOG_STORAGE_KEY);
      return;
    }

    let slice = logs.slice(-MAX_LOG_ENTRIES);
    let serialized = JSON.stringify(slice);
    while (serialized.length > MAX_PERSISTED_CHARS && slice.length > 1) {
      slice = slice.slice(Math.max(1, Math.ceil(slice.length * 0.25)));
      serialized = JSON.stringify(slice);
    }

    // 尝试落盘，若遇 QuotaExceededError 则继续折半裁剪直至最小 1 条
    while (slice.length >= 1) {
      try {
        window.localStorage.setItem(LOG_STORAGE_KEY, serialized);
        return;
      } catch {
        if (slice.length === 1) {
          window.localStorage.removeItem(LOG_STORAGE_KEY);
          return;
        }
        slice = slice.slice(Math.ceil(slice.length / 2));
        serialized = JSON.stringify(slice);
      }
    }
  } catch {
    // 忽略隐私模式或配额受限
  }
}

function schedulePersistLogs(): void {
  if (typeof window === 'undefined') return;
  if (persistTimer !== null) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    persistLogsNow();
  }, PERSIST_DEBOUNCE_MS);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', persistLogsNow);
}

function appendEntry(
  level: AppLogLevel,
  category: AppLogCategory,
  message: string,
  data?: Record<string, unknown>,
  options?: { alwaysRecord?: boolean },
): void {
  try {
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
      message: redactSensitiveText(String(message ?? '')).slice(0, MAX_STRING_LEN),
      ...(sanitizedData ? { data: sanitizedData } : {}),
    };

    logs = [...logs.slice(-(MAX_LOG_ENTRIES - 1)), entry];
    schedulePersistLogs();
    notifyListeners();
  } catch {
    // 日志系统绝不允许反噬业务主链路
  }
}

function formatIsoLocal(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function buildLogFileName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${LOG_CACHE_PREFIX}${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
}

function parseTimestampFromFileName(name: string, prefix: string): number | null {
  if (!name.startsWith(prefix)) return null;
  const match = name.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const ts = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  ).getTime();
  return Number.isFinite(ts) ? ts : null;
}

/**
 * 清理原生缓存目录中超过 24 小时的过期临时文件（替代 Android 30s 定时删除，防止目标分享 App 慢读取读空）
 */
export async function cleanupExpiredCacheFiles(
  prefix: string,
  maxAgeMs = CACHE_EXPIRE_MS,
): Promise<void> {
  if (isNativeHarmonyPlatform()) {
    await harmonyCleanupCacheFiles(prefix, maxAgeMs);
    return;
  }
  if (!Capacitor.isNativePlatform()) return;
  try {
    const dirResult = await Filesystem.readdir({
      path: '',
      directory: Directory.Cache,
    });
    const now = Date.now();
    for (const file of dirResult.files) {
      const name = typeof file === 'string' ? file : file.name;
      if (!name || !name.startsWith(prefix)) continue;

      let fileTs: number | null = null;
      if (typeof file !== 'string' && typeof file.mtime === 'number' && file.mtime > 0) {
        fileTs = file.mtime;
      } else {
        fileTs = parseTimestampFromFileName(name, prefix);
      }

      if (fileTs !== null && now - fileTs >= maxAgeMs) {
        await Filesystem.deleteFile({
          path: name,
          directory: Directory.Cache,
        }).catch(() => undefined);
      }
    }
  } catch {
    // 缓存清理失败静默忽略，不阻断主流程
  }
}

export function cleanupExpiredLogCacheFiles(): Promise<void> {
  return cleanupExpiredCacheFiles(LOG_CACHE_PREFIX);
}

/**
 * 导出完整脱敏纯文本诊断日志（含运行环境、当前模型/流水线配置、以及最近 150 条环形日志）
 * 无论日志是否为空，统一经过末尾全量脱敏兜底
 */
export function exportDiagnosticLogText(env?: DiagnosticEnvSummary): string {
  const platform = getRuntimePlatform();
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
  if (env?.analysisConfig) {
    headerLines.push(
      `AnalysisMode: ${env.analysisConfig.mode}`,
      `AnalysisIncludeImages: ${env.analysisConfig.includeImages ? 'on' : 'off'}`,
    );
    if (env.analysisConfig.mode === 'custom') {
      headerLines.push(
        `AnalysisProvider: ${env.analysisConfig.provider}`,
        `AnalysisModel: ${env.analysisConfig.model || '(未填写)'}`,
        `AnalysisBaseUrl: ${sanitizeUrlHost(env.analysisConfig.baseUrl)}`,
      );
    }
  }
  if (env?.dialectLabel) {
    headerLines.push(`ThinkingDialect: ${env.dialectLabel}`);
  }
  if (env?.advancedConfig) {
    headerLines.push(
      `ThinkingMode: ${env.advancedConfig.vlmThinkingMode}`,
      `PipelineMode: ${env.advancedConfig.capturePipelineMode}`,
      `VlmImageQuality: ${env.advancedConfig.vlmImageQuality}`,
      `DualPageSplit: ${env.advancedConfig.dualPageSplitMode ?? 'auto'}`,
      `VerboseLog: ${env.advancedConfig.enableVerboseLog ? 'on' : 'off'}`,
    );
  }

  headerLines.push(`Entries: ${logs.length} / ${MAX_LOG_ENTRIES}`);
  headerLines.push('==============================================================', '');

  const bodyLines =
    logs.length === 0
      ? ['(暂无日志记录)']
      : logs.map((entry) => {
          const levelTag = entry.level.toUpperCase().padEnd(5, ' ');
          const catTag = entry.category.padEnd(8, ' ');
          const dataText = entry.data ? ` | ${JSON.stringify(entry.data)}` : '';
          return `[${formatIsoLocal(entry.ts)}] [${levelTag}] [${catTag}] ${entry.message}${dataText}`;
        });

  // 无论是否为空日志，导出前均执行全量字符串脱敏作为双重安全兜底
  return redactSensitiveText([...headerLines, ...bodyLines].join('\n'));
}

/**
 * 导出并分享/下载诊断日志 .txt 文件：
 * - 原生 iOS：分享后在 finally 立即清理临时缓存；
 * - 原生 Android：导出前清理超 24 小时旧缓存，不在分享后用 30s 定时器误删正在被目标 App 读取的文件；
 * - Web 端：Blob 触发 .txt 下载。
 */
export async function shareOrDownloadDiagnosticLogs(
  env?: DiagnosticEnvSummary,
): Promise<{ fileName: string; entryCount: number }> {
  const fileName = buildLogFileName();
  const content = exportDiagnosticLogText(env);

  if (isNativeHarmonyPlatform()) {
    await cleanupExpiredLogCacheFiles();
    await harmonyWriteCacheTextFile(fileName, content);
    await harmonyShareCacheFile(fileName, 'text/plain', fileName);
  } else if (Capacitor.isNativePlatform()) {
    await cleanupExpiredLogCacheFiles();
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
      if (Capacitor.getPlatform() !== 'android') {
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
    return logs.slice();
  },
  clearLogs(): void {
    logs = [];
    persistLogsNow();
    notifyListeners();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
