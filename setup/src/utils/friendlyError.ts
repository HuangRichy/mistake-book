export type ErrorCategory =
  | 'network'
  | 'auth'
  | 'quota'
  | 'signing'
  | 'anisette'
  | 'storage'
  | 'ocr'
  | 'print'
  | 'sync'
  | 'unknown';

export interface FriendlyErrorResult {
  title: string;
  message: string;
  category: ErrorCategory;
  technicalDetail: string;
  i18nKey?: string;
}

interface SetupErrorRule {
  category: ErrorCategory;
  match: (text: string) => boolean;
  title: string;
  message: string;
  i18nKey?: string;
}

const DATA_URL_BASE64_RE = /data:[^\s,"'<>]*;base64,[A-Za-z0-9+/=_-]+/gi;
const LONG_BASE64_RE =
  /(?<![A-Za-z0-9+/_.-])[A-Za-z0-9+/]{121,}={0,2}(?![A-Za-z0-9+/_.-])/g;
const URL_CRED_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]*@)/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]+/gi;
const BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/gi;
const BASIC_RE = /\b(Basic)\s+(?!\[REDACTED\])[A-Za-z0-9+/=]+/gi;
const X_APPLE_HEADER_RE =
  /(\b(?:x-apple-[a-z0-9-]+|dsid)\s*[=:]\s*)(?!\[REDACTED\])([^\r\n;]+)/gi;
const COOKIE_HEADER_RE =
  /(\b(?:set-cookie|cookie)\s*[=:]\s*)(?!\[REDACTED\])([^\r\n]+)/gi;
const JSON_SECRET_RE =
  /("(?:[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid|x-apple-[A-Za-z0-9-]+))"\s*:\s*")((?!\[REDACTED\])[^"]*)(")/gi;
const KV_SECRET_QUOTED_RE =
  /(\b(?:[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid))\s*[=:]\s*)(["'])(?!\[REDACTED\])([^\r\n"']*)(\2)/gi;
const KV_SECRET_UNQUOTED_PASSWORD_RE =
  /(\b(?:[A-Za-z0-9_-]*password)\s*[=:]\s*)(?!\[REDACTED\]|["'])([^\r\n,;&"'\}\]]+)/gi;
const KV_SECRET_RE =
  /(\b(?:[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid))\s*[=:]\s*)(?!\[REDACTED\]|["']\[REDACTED\]["'])(["']?)([^\s&"',;}\]]+)(\2)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_DIR_POSIX_RE = /\/(Users|home)\/[^/\s"'`<>()]+/g;
const HOME_DIR_WIN_RE =
  /([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))[^\\/\s"'`<>()]+/gi;
const BUILD_PATH_RE =
  /(?:[A-Za-z]:\\(?:Users\\runneradmin|a)\\[^\s"'`<>()]*|\/(?:home|Users)\/runner\/[^\s"'`<>()]*|(?:~\/)?\.cargo[\\/]registry[\\/][^\s"'`<>()]*)/gi;

function foldBuildPath(match: string): string {
  const segments = match.split(/[\\/]/).filter((part) => part.length > 0);
  const last = segments[segments.length - 1];
  if (last && /\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?$/.test(last)) {
    return `[BUILD_PATH]/${last}`;
  }
  return '[BUILD_PATH]';
}

export function redactSensitiveErrorText(raw: string): string {
  if (!raw) return '';
  let text = raw;

  text = text.replace(DATA_URL_BASE64_RE, '[REDACTED_BASE64]');
  text = text.replace(URL_CRED_RE, '$1***@');
  text = text.replace(LONG_BASE64_RE, (segment) => {
    if (/^\/(?:home|Users|usr|var|tmp|opt|root)\//.test(segment)) {
      return segment;
    }
    return '[REDACTED_BASE64]';
  });

  text = text.replace(SK_KEY_RE, '[REDACTED]');
  text = text.replace(BEARER_RE, '$1 [REDACTED]');
  text = text.replace(BASIC_RE, '$1 [REDACTED]');
  text = text.replace(JSON_SECRET_RE, '$1[REDACTED]$3');
  text = text.replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  text = text.replace(X_APPLE_HEADER_RE, '$1[REDACTED]');
  text = text.replace(KV_SECRET_QUOTED_RE, '$1$2[REDACTED]$4');
  text = text.replace(KV_SECRET_UNQUOTED_PASSWORD_RE, '$1[REDACTED]');
  text = text.replace(KV_SECRET_RE, '$1$2[REDACTED]$4');
  text = text.replace(EMAIL_RE, '***@***');
  text = text.replace(BUILD_PATH_RE, foldBuildPath);
  text = text.replace(HOME_DIR_POSIX_RE, '/$1/***');
  text = text.replace(HOME_DIR_WIN_RE, '$1***');

  return text;
}

function hasStatusCode(text: string, code: number): boolean {
  const pattern = new RegExp(`(?<!\\d)${code}(?!\\d)`);
  return pattern.test(text);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function normalizeSetupErrorToText(rawError: unknown): string {
  if (typeof rawError === 'string') return rawError;
  if (rawError instanceof Error) {
    const base = rawError.name
      ? `${rawError.name}: ${rawError.message}`
      : rawError.message;
    return rawError.stack ? `${base}\n${rawError.stack}` : base;
  }
  if (rawError !== null && typeof rawError === 'object') {
    const record = rawError as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['code', 'status', 'name', 'message', 'error', 'stderr']) {
      const value = record[key];
      if (value !== undefined && value !== null && value !== '') {
        parts.push(
          `${key}=${typeof value === 'string' ? value : safeStringify(value)}`,
        );
      }
    }
    return parts.length > 0 ? parts.join(' | ') : safeStringify(rawError);
  }
  if (rawError === null) return 'null';
  if (rawError === undefined) return 'undefined';
  return String(rawError);
}

const SETUP_RULES: readonly SetupErrorRule[] = [
  {
    category: 'anisette',
    i18nKey: 'friendlyError.errors.anisetteBusy',
    match: (text) =>
      /\banisette\b/i.test(text) ||
      /\bclient_info\b/i.test(text) ||
      hasStatusCode(text, 524) ||
      ((hasStatusCode(text, 502) ||
        hasStatusCode(text, 503) ||
        hasStatusCode(text, 504)) &&
        !/github/i.test(text)),
    title: '签名验证服务暂时繁忙',
    message:
      '签名验证服务器暂时繁忙或超时，请稍后重试，或在设置中更换其他 Anisette 服务器地址。',
  },
  {
    category: 'auth',
    i18nKey: 'friendlyError.errors.appleLoginFailed',
    match: (text) =>
      /(?:invalid\s+(?:apple\s*id|credentials)|wrong\s+password|bad\s+password|incorrect\s+apple\s*id|-20101|密码错误|账号或密码)/i.test(
        text,
      ),
    title: 'Apple ID 账号或密码错误',
    message:
      '无法验证您的 Apple ID，请检查账号与密码是否输入正确后重新登录。',
  },
  {
    category: 'auth',
    i18nKey: 'friendlyError.errors.appleTwoFactor',
    match: (text) =>
      /(?:\b2fa\b|two[\s-]?factor|verification\s+code|trusted\s+device|双重认证|验证码)/i.test(
        text,
      ),
    title: '需要完成 Apple ID 双重认证',
    message:
      '请在受信任的 Apple 设备上允许登录并输入 6 位验证码后继续安装。',
  },
  {
    category: 'signing',
    i18nKey: 'friendlyError.errors.freeAccountLimit',
    match: (text) =>
      /(?:maximum\s+number\s+of\s+installed\s+apps|limit\s+of\s+3\s+apps|3\s*个(?:应用|app)\s*上限)/i.test(
        text,
      ),
    title: '已达到免费账号 3 个应用上限',
    message:
      '免费 Apple ID 在同一台设备上最多同时安装 3 个自签应用，请先卸载其他自签应用后再重试。',
  },
  {
    category: 'signing',
    i18nKey: 'friendlyError.errors.freeAccountLimit',
    match: (text) =>
      /(?:maximum\s+number\s+of\s+app\s*ids|10\s*app\s*ids?|7460|10\s*个\s*app\s*id|app\s*id\s*上限)/i.test(
        text,
      ),
    title: '已达到 7 天 10 个 App ID 上限',
    message:
      '免费 Apple ID 每 7 天最多创建 10 个 App ID，请等待已有记录过期后再试，或更换其他 Apple ID。',
  },
  {
    category: 'signing',
    i18nKey: 'friendlyError.errors.deviceNotTrusted',
    match: (text) =>
      /(?:not\s+trusted|untrusted|trust\s+this\s+computer|pairing\s+(?:rejected|denied|failed)|invalidhostid|device\s+is\s+locked|passcode|未解锁|信任此电脑)/i.test(
        text,
      ),
    title: '请解锁 iPhone 并点击「信任此电脑」',
    message:
      '电脑暂时无法与设备建立信任连接，请先解锁 iPhone 屏幕并在弹窗中点击「信任」后重试。',
  },
  {
    category: 'signing',
    match: (text) =>
      /(?:usbmuxd|apple\s+mobile\s+device|itunes|bonjour|mobiledevice\.dll|apple\s*驱动|缺少.*驱动)/i.test(
        text,
      ),
    title: '缺少 Apple 设备驱动组件',
    message:
      '未能连接到本地 USB 通信服务，请确认已安装官网版 iTunes（非微软商店版）或 Apple 设备驱动并重启安装助手。',
  },
  {
    category: 'signing',
    match: (text) =>
      /(?:usb\s*disconnect|device\s+disconnected|broken\s+pipe|econnreset|no\s+device\s+(?:connected|found)|device\s+not\s+found|数据线|连接断开)/i.test(
        text,
      ),
    title: '设备 USB 连接已断开',
    message:
      '安装过程中与 iPhone 的连接中断，请检查数据线是否松动、更换电脑后置 USB 接口后重新连接。',
  },
  {
    category: 'network',
    match: (text) =>
      /(?:github\.com|githubusercontent\.com|github\s*下载|release\s*download)/i.test(
        text,
      ) &&
      /(?:timeout|timed?\s*out|etimedout|connection\s+reset|failed\s+to\s+download|超时|下载失败)/i.test(
        text,
      ),
    title: 'GitHub 安装包下载超时',
    message:
      '从 GitHub 拉取安装包耗时过长，请检查网络或代理设置后重试，也可先手动下载 IPA 再选择本地安装。',
  },
  {
    category: 'storage',
    match: (text) =>
      /(?:invalid\s+ipa|corrupt(?:ed)?\s+ipa|bad\s+zip|end\s+of\s+central\s+directory|missing\s+info\.plist|ipa\s*损坏|安装包损坏)/i.test(
        text,
      ),
    title: '本地 IPA 安装包已损坏',
    message:
      '无法解析所选 IPA 文件，安装包可能未下载完整，请重新下载后再进行安装。',
  },
];

export function formatSetupFriendlyError(
  rawError: unknown,
): FriendlyErrorResult {
  try {
    const rawText = normalizeSetupErrorToText(rawError);
    const technicalDetail = redactSensitiveErrorText(rawText);

    for (const rule of SETUP_RULES) {
      if (rule.match(rawText)) {
        return {
          title: rule.title,
          message: rule.message,
          category: rule.category,
          technicalDetail,
          ...(rule.i18nKey ? { i18nKey: rule.i18nKey } : {}),
        };
      }
    }

    return {
      title: '安装过程遇到未知错误',
      message:
        '请确认网络连接正常、设备已解锁并保持数据线连接后重试；若仍失败，可复制诊断信息反馈排查。',
      category: 'unknown',
      technicalDetail,
    };
  } catch {
    return {
      title: '安装过程遇到未知错误',
      message: '发生未知异常，请重试或复制诊断信息反馈排查。',
      category: 'unknown',
      technicalDetail: '',
    };
  }
}
