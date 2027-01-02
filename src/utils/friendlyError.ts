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

interface ErrorRule {
  id: string;
  category: ErrorCategory;
  contextTags: readonly string[];
  match: (text: string, normalizedContext: string) => boolean;
  title: string;
  message: string;
  i18nKey?: string;
}

const DATA_URL_BASE64_RE = /data:[^\s,"'<>]*;base64,[A-Za-z0-9+/=_-]+/gi;
const LONG_BASE64_RE =
  /(?<![A-Za-z0-9+/_.-])[A-Za-z0-9+/]{121,}={0,2}(?![A-Za-z0-9+/_.-])/g;
const URL_CRED_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]*@)/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]+/gi;
const GEMINI_KEY_RE = /\bAIza[0-9A-Za-z_-]{10,}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/gi;
const BASIC_RE = /\b(Basic)\s+(?!\[REDACTED\])[A-Za-z0-9+/=]+/gi;
const AUTH_HEADER_RE =
  /(\bauthorization\s*[=:]\s*)(?!\[REDACTED\]|Bearer\s+\[REDACTED\]|Basic\s+\[REDACTED\])([^\r\n;]+)/gi;
const GOOG_API_KEY_HEADER_RE =
  /(\bx-goog-api-key\s*[=:]\s*)(?!\[REDACTED\])([^\r\n;\s"',}\]]+)/gi;
const QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|key|token|access_token|auth|sig)=)(?!\[REDACTED\])([^&#\s"'<>]+)/gi;
const COOKIE_HEADER_RE =
  /(\b(?:set-cookie|cookie)\s*[=:]\s*)(?!\[REDACTED\])([^\r\n]+)/gi;
const X_APPLE_HEADER_RE =
  /(\b(?:x-apple-[a-z0-9-]+|dsid)\s*[=:]\s*)(?!\[REDACTED\])([^\r\n;]+)/gi;
const JSON_SECRET_RE =
  /("(?:[A-Za-z0-9_-]*(?:api[_-]?key|anon[_-]?key|password|token|secret|cookie|dsid|authorization|x-goog-api-key|x-apple-[A-Za-z0-9-]+))"\s*:\s*")((?!\[REDACTED\])[^"]*)(")/gi;
const KV_SECRET_QUOTED_RE =
  /(\b(?:[A-Za-z0-9_-]*(?:api[_-]?key|anon[_-]?key|password|token|secret|cookie|dsid|x-goog-api-key))\s*[=:]\s*)(["'])(?!\[REDACTED\])([^\r\n"']*)(\2)/gi;
const KV_SECRET_UNQUOTED_PASSWORD_RE =
  /(\b(?:[A-Za-z0-9_-]*password)\s*[=:]\s*)(?!\[REDACTED\]|["'])([^\r\n,;&"'\}\]]+)/gi;
const KV_SECRET_RE =
  /(\b(?:[A-Za-z0-9_-]*(?:api[_-]?key|anon[_-]?key|password|token|secret|cookie|dsid|x-goog-api-key))\s*[=:]\s*)(?!\[REDACTED\]|["']\[REDACTED\]["'])(["']?)([^\s&"',;}\]]+)(\2)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_DIR_POSIX_RE = /\/(Users|home)\/[^/\s"'`<>()]+/g;
const HOME_DIR_WIN_RE = /([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))[^\\/\s"'`<>()]+/gi;
const BUILD_PATH_RE =
  /(?:[A-Za-z]:(?:\\{1,2}|\/)(?:Users(?:\\{1,2}|\/)runneradmin|a)(?:\\{1,2}|\/)[^\s"'`<>()]*|\/(?:home|Users)\/runner\/[^\s"'`<>()]*|(?:~\/)?\.cargo[\\/]registry[\\/][^\s"'`<>()]*)/gi;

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
  text = text.replace(QUERY_SECRET_RE, '$1[REDACTED]');
  text = text.replace(LONG_BASE64_RE, (segment) => {
    if (/^\/(?:home|Users|usr|var|tmp|opt|root)\//.test(segment)) {
      return segment;
    }
    return '[REDACTED_BASE64]';
  });

  text = text.replace(SK_KEY_RE, '[REDACTED]');
  text = text.replace(GEMINI_KEY_RE, '[REDACTED]');
  text = text.replace(JWT_RE, '[REDACTED_JWT]');
  text = text.replace(BEARER_RE, '$1 [REDACTED]');
  text = text.replace(BASIC_RE, '$1 [REDACTED]');
  text = text.replace(AUTH_HEADER_RE, '$1[REDACTED]');
  text = text.replace(GOOG_API_KEY_HEADER_RE, '$1[REDACTED]');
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

function normalizeErrorToText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const parts: string[] = [];
    const namePart = error.name ? `${error.name}: ` : '';
    parts.push(`${namePart}${error.message}`);
    const extra = error as Error & {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    if (extra.status !== undefined) parts.push(`status=${String(extra.status)}`);
    if (extra.statusCode !== undefined) {
      parts.push(`statusCode=${String(extra.statusCode)}`);
    }
    if (extra.code !== undefined) parts.push(`code=${String(extra.code)}`);
    if (extra.cause !== undefined) {
      parts.push(`cause=${normalizeErrorToText(extra.cause)}`);
    }
    if (error.stack && !error.stack.includes(error.message)) {
      parts.push(error.stack);
    } else if (error.stack) {
      return parts.length > 1 ? `${parts.join(' | ')}\n${error.stack}` : error.stack;
    }
    return parts.join(' | ');
  }
  if (error !== null && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const segments: string[] = [];
    for (const key of ['name', 'code', 'status', 'statusCode', 'message', 'error', 'detail']) {
      const value = record[key];
      if (value !== undefined && value !== null && value !== '') {
        segments.push(
          `${key}=${typeof value === 'string' ? value : safeStringify(value)}`,
        );
      }
    }
    return segments.length > 0 ? segments.join(' | ') : safeStringify(error);
  }
  if (error === null) return 'null';
  if (error === undefined) return 'undefined';
  return String(error);
}

const CONTEXT_LABELS: Readonly<Record<string, string>> = {
  anisette: '签名验证',
  signing: '应用签名',
  auth: '账号认证',
  ocr: 'AI 识图',
  sync: '数据同步',
  backup: '数据备份',
  storage: '本地存储',
  onnx: '本地版面检测',
  print: 'PDF 打印与导出',
  network: '网络请求',
};

const RULES: readonly ErrorRule[] = [
  {
    id: 'anisette-busy',
    category: 'anisette',
    contextTags: ['anisette', 'signing'],
    i18nKey: 'friendlyError.errors.anisetteBusy',
    match: (text, ctx) => {
      if (
        /\banisette\b/i.test(text) ||
        /\bclient_info\b/i.test(text) ||
        hasStatusCode(text, 524)
      ) {
        return true;
      }
      const isGatewayOrTimeout =
        hasStatusCode(text, 502) ||
        hasStatusCode(text, 503) ||
        hasStatusCode(text, 504) ||
        /\b(?:timeout|timed?\s*out|etimedout)\b|超时/i.test(text);
      return isGatewayOrTimeout && (ctx === 'anisette' || ctx === 'signing');
    },
    title: '签名验证服务暂时繁忙',
    message:
      '签名验证服务器暂时繁忙或超时，请稍后重试，或在设置中更换其他 Anisette 服务器地址。',
  },
  {
    id: 'apple-password',
    category: 'auth',
    contextTags: ['signing', 'auth'],
    i18nKey: 'friendlyError.errors.appleLoginFailed',
    match: (text) =>
      /(?:invalid\s+(?:apple\s*id|credentials)|wrong\s+password|bad\s+password|incorrect\s+apple\s*id|-20101|apple\s*id.*(?:密码错误|登录失败))/i.test(
        text,
      ),
    title: 'Apple ID 账号或密码错误',
    message:
      '无法使用当前 Apple ID 登录，请核对账号与密码是否正确后重新输入。',
  },
  {
    id: 'apple-2fa',
    category: 'auth',
    contextTags: ['signing', 'auth'],
    i18nKey: 'friendlyError.errors.appleTwoFactor',
    match: (text) =>
      /(?:\b2fa\b|two[\s-]?factor|verification\s+code|trusted\s+device|双重认证|二次验证|两步验证)/i.test(
        text,
      ),
    title: '需要完成 Apple ID 双重认证',
    message:
      '请在受信任的 Apple 设备上查看 6 位验证码并完成输入，再继续签名流程。',
  },
  {
    id: 'apple-3-app-limit',
    category: 'signing',
    contextTags: ['signing'],
    i18nKey: 'friendlyError.errors.freeAccountLimit',
    match: (text) =>
      /(?:maximum\s+number\s+of\s+installed\s+apps|limit\s+of\s+3\s+apps|free\s+(?:developer\s+)?account.*3\s*app|3\s*个(?:应用|app)\s*上限|已达.*3\s*个应用)/i.test(
        text,
      ),
    title: '已达到免费账号 3 个应用上限',
    message:
      '免费 Apple ID 同一设备最多同时激活 3 个自签应用，请先停用或卸载其他自签应用后再试。',
  },
  {
    id: 'apple-10-appid-limit',
    category: 'signing',
    contextTags: ['signing'],
    i18nKey: 'friendlyError.errors.freeAccountLimit',
    match: (text) =>
      /(?:maximum\s+number\s+of\s+app\s*ids|10\s*app\s*ids?|7460|7\s*天.*10\s*个\s*app\s*id|app\s*id\s*上限)/i.test(
        text,
      ),
    title: '已达到 7 天 10 个 App ID 上限',
    message:
      '免费 Apple ID 每 7 天最多注册 10 个 App ID，请等待已有记录过期后再试，或更换其他 Apple ID。',
  },
  {
    id: 'apple-loopback-vpn',
    category: 'signing',
    contextTags: ['signing'],
    match: (text) =>
      /(?:localdevvpn|loopback|local\s+vpn|vpn\s+not\s+(?:running|connected|active)|stikdebug|本地回路|回路\s*vpn)/i.test(
        text,
      ),
    title: '本地回路 VPN 未开启',
    message:
      '设备端自签或续签需要开启本地回路 VPN，请先打开对应开关并确认状态栏显示 VPN 图标后重试。',
  },
  {
    id: 'apple-pairing-expired',
    category: 'signing',
    contextTags: ['signing'],
    match: (text) =>
      /(?:pairing\s+file|mobiledevicepairing|pairing\s+expired|invalid\s+pairing|escrow|配对文件)/i.test(
        text,
      ),
    title: '设备配对文件已过期或无效',
    message:
      '当前配对文件已失效，请重新连接电脑并生成新的配对文件导入后再试。',
  },
  {
    id: 'apple-keychain-locked',
    category: 'signing',
    contextTags: ['signing', 'auth'],
    match: (text) =>
      /(?:keychain_locked|errsecinteractionnotallowed|(?<!\d)-25308(?!\d)|keychain.*locked|钥匙串.*锁定)/i.test(
        text,
      ),
    title: '设备钥匙串处于锁定状态',
    message:
      '请在解锁 iPhone 屏幕且应用位于前台时重新发起签名或续签操作，锁屏状态下系统安全策略不允许读取签名凭据。',
  },
  {
    id: 'sync-auth-explicit',
    category: 'sync',
    contextTags: ['sync', 'backup'],
    match: (text, ctx) =>
      (/(?:webdav|supabase|\bdav\b)/i.test(text) ||
        ctx === 'sync' ||
        ctx === 'backup') &&
      (hasStatusCode(text, 401) ||
        hasStatusCode(text, 403) ||
        /(?:unauthorized|forbidden|auth|jwt|invalid\s+key|credential|鉴权|认证失败)/i.test(
          text,
        )),
    title: '云同步鉴权失败',
    message:
      'WebDAV 或 Supabase 登录凭证无效或已过期，请前往同步设置重新核对账号、密钥与服务地址。',
  },
  {
    id: 'sync-conflict-412',
    category: 'sync',
    contextTags: ['sync'],
    i18nKey: 'friendlyError.errors.syncConflict',
    match: (text) =>
      hasStatusCode(text, 412) ||
      /(?:precondition\s+failed|etag\s+mismatch|sync\s+conflict|并发冲突|版本冲突)/i.test(
        text,
      ),
    title: '同步发生并发冲突',
    message:
      '云端数据在另一台设备上已被更新，请先拉取最新数据合并后再重新同步。',
  },
  {
    id: 'sync-partial-images',
    category: 'sync',
    contextTags: ['sync'],
    i18nKey: 'friendlyError.errors.syncPartialImages',
    match: (text) =>
      /(?:partial\s+image|some\s+images?\s+failed|image\s+upload\s+failed|部分图片.*失败|图片上传失败)/i.test(
        text,
      ),
    title: '部分图片未能完成上传',
    message:
      '错题文本已保存，但有部分图片上传失败，请在网络稳定后再次点击同步以补传缺失图片。',
  },
  {
    id: 'sync-corrupt-zip',
    category: 'sync',
    contextTags: ['sync', 'backup'],
    match: (text) =>
      /(?:corrupt(?:ed)?\s+zip|invalid\s+zip|bad\s+zip|end\s+of\s+central\s+directory|zip\s*损坏|备份(?:文件)?损坏)/i.test(
        text,
      ),
    title: '备份 ZIP 文件已损坏',
    message:
      '无法读取该备份压缩包，文件可能下载不完整或已损坏，请重新导出或更换其他备份文件。',
  },
  {
    id: 'ocr-auth',
    category: 'auth',
    contextTags: ['ocr'],
    i18nKey: 'friendlyError.errors.aiKeyInvalid',
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      (hasStatusCode(text, 401) ||
        hasStatusCode(text, 403) ||
        /(?:invalid_api_key|invalid\s+api\s*key|unauthorized|forbidden|permission\s+denied|api\s*key.*无效)/i.test(
          text,
        )),
    title: 'AI 接口密钥无效或无权限',
    message:
      'API Key 校验未通过或无权访问当前模型，请前往设置检查密钥是否填写正确且处于可用状态。',
  },
  {
    id: 'ocr-quota-402',
    category: 'quota',
    contextTags: ['ocr'],
    i18nKey: 'friendlyError.errors.aiQuotaExceeded',
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      (hasStatusCode(text, 402) ||
        /(?:insufficient_quota|insufficient\s+balance|payment\s+required|credit\s+balance|余额不足|欠费)/i.test(
          text,
        )),
    title: 'AI 服务余额不足',
    message:
      '当前接口账户余额或额度已耗尽，请前往服务商后台充值或切换其他可用接口后再试。',
  },
  {
    id: 'ocr-rate-limit-429',
    category: 'quota',
    contextTags: ['ocr'],
    i18nKey: 'friendlyError.errors.aiRateLimited',
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      (hasStatusCode(text, 429) ||
        /(?:rate[\s_-]?limit|too\s+many\s+requests|resource_exhausted|限流|请求过于频繁)/i.test(
          text,
        )),
    title: 'AI 请求过于频繁（触发限流）',
    message:
      '当前模型接口触发频率限制，请等待十几秒后重试，或降低并发识图数量。',
  },
  {
    id: 'ocr-not-found-404',
    category: 'ocr',
    contextTags: ['ocr'],
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      (hasStatusCode(text, 404) ||
        /(?:model_not_found|model\s+not\s+found|endpoint\s+not\s+found|模型不存在|接口地址有误)/i.test(
          text,
        )),
    title: '模型 ID 不存在或接口地址有误',
    message:
      '未能找到对应的模型或接口路径（404），请检查设置中的 Base URL 与模型名称是否拼写准确。',
  },
  {
    id: 'ocr-server-5xx',
    category: 'ocr',
    contextTags: ['ocr'],
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      (hasStatusCode(text, 500) ||
        hasStatusCode(text, 502) ||
        hasStatusCode(text, 503) ||
        hasStatusCode(text, 504) ||
        /(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable)/i.test(
          text,
        )),
    title: 'AI 识图服务暂时异常',
    message:
      '模型服务端返回临时错误（5xx），请稍等片刻后重试，或临时切换其他备用模型。',
  },
  {
    id: 'ocr-timeout',
    category: 'ocr',
    contextTags: ['ocr'],
    i18nKey: 'friendlyError.errors.aiTimeout',
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      /(?:aborterror|signal\s+is\s+aborted|the\s+operation\s+was\s+aborted|\btimeout\b|timed?\s*out|etimedout|请求超时|识图超时)/i.test(
        text,
      ) &&
      !/\bworker\b/i.test(text),
    title: 'AI 识图请求超时',
    message:
      '识图等待时间过长已自动中断，请检查网络连接、适当压缩图片或稍后重试。',
  },
  {
    id: 'ocr-cors-offline',
    category: 'network',
    contextTags: ['ocr', 'network'],
    match: (text) =>
      /(?:\bcors\b|cross-origin|access-control-allow-origin)/i.test(text),
    title: '接口被跨域（CORS）拦截',
    message:
      '当前接口地址不允许浏览器直接跨域访问，请确认服务商支持 CORS 或改用已配置代理的地址。',
  },
  {
    id: 'ocr-json-parse',
    category: 'ocr',
    contextTags: ['ocr'],
    match: (text, ctx) =>
      (ctx === '' || ctx === 'ocr') &&
      /(?:syntaxerror|unexpected\s+token|unexpected\s+end\s+of\s+json|invalid\s+json|json\s*解析失败|parse\s+json)/i.test(
        text,
      ),
    title: 'AI 返回结果格式解析失败',
    message:
      '模型返回的内容不符合预期 JSON 格式，请重新识别一次，或更换支持结构化输出的视觉模型。',
  },
  {
    id: 'storage-quota',
    category: 'storage',
    contextTags: ['storage', 'onnx'],
    i18nKey: 'friendlyError.errors.storageFull',
    match: (text) =>
      /(?:quotaexceedederror|quota\s+exceeded|storage\s+full|disk\s+full|存储空间不足|空间已满)/i.test(
        text,
      ),
    title: '本地存储空间不足',
    message:
      '浏览器或设备的可用存储空间已满，请清理历史缓存、删除不再需要的原图或释放设备空间后重试。',
  },
  {
    id: 'onnx-sha256',
    category: 'storage',
    contextTags: ['storage', 'onnx'],
    match: (text) =>
      /(?:sha-?256|checksum\s*(?:mismatch|failed)|integrity\s*check|hash\s*mismatch|校验失败)/i.test(
        text,
      ),
    title: '模型文件完整性校验失败',
    message:
      '本地 ONNX 模型文件下载不完整或校验值（SHA-256）不匹配，请清除缓存后重新下载模型。',
  },
  {
    id: 'onnx-worker-timeout',
    category: 'storage',
    contextTags: ['storage', 'onnx'],
    match: (text) =>
      /(?:worker\s*(?:timeout|timed?\s*out)|onnx.*timeout|inference\s+timeout|worker\s*超时)/i.test(
        text,
      ),
    title: '本地版面检测执行超时',
    message:
      '后台推理 Worker 响应超时，请稍后重试；若设备内存较紧张，建议在设置中切换为更轻量的检测档位。',
  },
  {
    id: 'print-image-load',
    category: 'print',
    contextTags: ['print'],
    match: (text) =>
      /(?:failed\s+to\s+load\s+image|image\s+load\s*(?:error|failed)|broken\s+image|图片加载失败)/i.test(
        text,
      ),
    title: '打印排版时图片加载失败',
    message:
      '部分错题配图未能成功载入，请确认图片已同步到本地后再重新生成打印文档。',
  },
  {
    id: 'print-cancelled',
    category: 'print',
    contextTags: ['print'],
    match: (text) =>
      /(?:export\s+cancel(?:led|ed)|print\s+cancel(?:led|ed)|user\s+cancel(?:led|ed)|导出(?:已|被)取消|打印(?:已|被)取消)/i.test(
        text,
      ),
    title: 'PDF 导出已取消',
    message: '本次 PDF 导出或打印操作已取消，如需继续可随时重新发起导出。',
  },
  {
    id: 'generic-server-5xx',
    category: 'network',
    contextTags: ['network', 'sync', 'backup'],
    match: (text) =>
      hasStatusCode(text, 500) ||
      hasStatusCode(text, 502) ||
      hasStatusCode(text, 503) ||
      hasStatusCode(text, 504) ||
      /(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable)/i.test(
        text,
      ),
    title: '远端服务器暂时异常',
    message: '目标服务返回临时错误（5xx），请稍等片刻后重试。',
  },
  {
    id: 'generic-timeout',
    category: 'network',
    contextTags: ['network', 'sync', 'backup'],
    match: (text) =>
      /(?:aborterror|signal\s+is\s+aborted|\btimeout\b|timed?\s*out|etimedout|超时)/i.test(
        text,
      ),
    title: '网络请求超时',
    message: '连接目标服务器超时，请检查当前网络环境后重试。',
  },
  {
    id: 'network-generic',
    category: 'network',
    contextTags: ['network', 'ocr', 'sync', 'anisette'],
    match: (text) =>
      /(?:failed\s+to\s+fetch|networkerror|err_network|err_internet_disconnected|err_connection|econnrefused|econnreset|enotfound|dns|socket\s+hang\s+up|offline|网络(?:异常|断开|不可用))/i.test(
        text,
      ),
    title: '网络连接异常',
    message: '当前无法连接到目标服务器，请检查网络与代理设置后重试。',
  },
];

export function formatFriendlyError(
  error: unknown,
  context?: string,
): FriendlyErrorResult {
  try {
    const rawText = normalizeErrorToText(error);
    const technicalDetail = redactSensitiveErrorText(rawText);
    const normalizedContext = (context ?? '').trim().toLowerCase();

    const matchedRules = RULES.filter((rule) =>
      rule.match(rawText, normalizedContext),
    );

    if (matchedRules.length > 0) {
      let chosen = matchedRules[0];
      if (normalizedContext) {
        const contextMatched = matchedRules.find(
          (rule) =>
            rule.category === normalizedContext ||
            rule.contextTags.includes(normalizedContext),
        );
        if (contextMatched) {
          chosen = contextMatched;
        }
      }
      return {
        title: chosen.title,
        message: chosen.message,
        category: chosen.category,
        technicalDetail,
        ...(chosen.i18nKey ? { i18nKey: chosen.i18nKey } : {}),
      };
    }

    const contextLabel = normalizedContext
      ? CONTEXT_LABELS[normalizedContext] ?? normalizedContext
      : '';
    const message = contextLabel
      ? `执行「${contextLabel}」时发生未知错误，请稍后重试；如问题持续出现，可复制诊断信息反馈排查。`
      : '操作未能完成，请稍后重试；如问题持续出现，可复制诊断信息反馈排查。';

    return {
      title: '操作暂时失败',
      message,
      category: 'unknown',
      technicalDetail,
    };
  } catch {
    return {
      title: '操作暂时失败',
      message: '发生未知异常，请重试。',
      category: 'unknown',
      technicalDetail: '',
    };
  }
}
