/**
 * 安全随机 ID 工具
 *
 * 背景：`crypto.randomUUID` 仅在安全上下文（HTTPS / localhost / capacitor://）中可用，
 * 通过局域网 IP（http://192.168.x.x）调试或在 iOS 15.4 以下 WebView 中访问时为 undefined，
 * 部分低权限 / 受限环境下调用甚至会直接抛错。本模块统一做三级降级：
 *   1. crypto.randomUUID（安全上下文）
 *   2. crypto.getRandomValues（非安全上下文同样可用）
 *   3. Math.random + 时间戳（最终兜底）
 * 业务代码禁止直接调用 crypto.randomUUID，一律走这里。
 */

const HEX_CHARS = '0123456789abcdef';

/**
 * 生成指定长度的十六进制随机串（任何环境下都不会抛错）
 */
export function safeRandomHex(length = 32): string {
  const targetLength = Math.max(1, Math.floor(length));

  // 1) 优先使用 randomUUID（需安全上下文）
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      let out = '';
      while (out.length < targetLength) {
        out += crypto.randomUUID().replace(/-/g, '');
      }
      return out.slice(0, targetLength);
    }
  } catch {
    // 非安全上下文或受限环境，继续降级
  }

  // 2) 降级使用 getRandomValues（不要求安全上下文）
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(Math.ceil(targetLength / 2));
      crypto.getRandomValues(bytes);
      let out = '';
      for (const b of bytes) {
        out += HEX_CHARS[b >> 4] + HEX_CHARS[b & 0x0f];
      }
      return out.slice(0, targetLength);
    }
  } catch {
    // 继续降级
  }

  // 3) 最终兜底：Math.random（非密码学安全，仅用于本地唯一标识）
  let out = '';
  while (out.length < targetLength) {
    out += HEX_CHARS[Math.floor(Math.random() * 16)];
  }
  return out;
}

/**
 * 生成 RFC 4122 v4 格式 UUID（randomUUID 的安全替代品）
 */
export function safeRandomUUID(): string {
  const hex = safeRandomHex(32).split('');
  // 写入版本号 4 与变体位 10xx
  hex[12] = '4';
  hex[16] = HEX_CHARS[(parseInt(hex[16], 16) & 0x3) | 0x8];
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * 生成带前缀的本地唯一 ID，例如 q_1a2b3c4d5e6f
 */
export function generateLocalId(prefix: string): string {
  return `${prefix}_${safeRandomHex(12)}`;
}

/**
 * 生成带时间戳 + 随机后缀的版本化 blobKey。
 * 图片内容每次变化都必须使用全新 key：同步引擎依据「远端是否已存在该 key」决定是否跳过上传，
 * 若原地覆盖旧 key，修改后的图片将永远不会被推送到云端。
 */
export function createVersionedBlobKey(base: string): string {
  return `${base}_${Date.now().toString(36)}_${safeRandomHex(6)}`;
}

const BLOB_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * 全局统一校验 blobKey 合法性：
 * 仅允许字母、数字、点、下划线、连字符，严禁 ../、斜杠或空字符串，防止路径穿越
 */
export function isValidBlobKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key) {
    return false;
  }
  if (key === '.' || key === '..' || key.includes('..')) {
    return false;
  }
  return BLOB_KEY_PATTERN.test(key);
}
