import { NativeIOSKit } from 'native-ios-kit';
import {
  harmonyDeleteSecureSecret,
  harmonyGetSecureSecret,
  harmonySetSecureSecret,
  isNativeHarmonyPlatform,
} from '../../utils/harmonyBridge';

export interface VaultResult {
  supported: boolean;
  ok: boolean;
  value?: string;
  osStatus?: number;
  error?: string;
}

interface NativeVaultAdapter {
  readonly backend: 'ios-keychain' | 'harmony-huks' | 'android-keystore';
  setSecureSecret(options: { key: string; value: string }): Promise<VaultResult>;
  getSecureSecret(options: { key: string }): Promise<VaultResult>;
  deleteSecureSecret(options: { key: string }): Promise<VaultResult>;
}

export const SECRET_KEY_REGEX = /^[a-zA-Z0-9._:-]{1,128}$/;

export const SECRET_KEYS = {
  legacyVlmApiKey: 'ai:legacy:vlm',
  legacyAnalysisApiKey: 'ai:legacy:analysis',
  webdavPassword: 'sync:webdav:password',
  supabaseAnonKey: 'sync:supabase:anon_key',
  providerApiKey: (providerId: string): string =>
    `ai:provider:${sanitizeSecretKeySegment(providerId)}`,
} as const;

// 仅在内存保存只读热缓存，绝不写入 localStorage、绝不打印至日志
const secretHotCache = new Map<string, string>();

let customAdapterForTesting: NativeVaultAdapter | null | undefined;
let vaultSupportProbeCache: boolean | null = null;

function sanitizeSecretKeySegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, '_');
  return cleaned.slice(0, 100) || 'default';
}

export function isValidSecretKey(key: string): boolean {
  return SECRET_KEY_REGEX.test(key);
}

function asOptionalVaultMethod(
  target: unknown,
  methodName: 'setSecureSecret' | 'getSecureSecret' | 'deleteSecureSecret',
): ((options: { key: string; value?: string }) => Promise<VaultResult>) | null {
  if (!target || typeof target !== 'object') return null;
  const fn = (target as Record<string, unknown>)[methodName];
  if (typeof fn !== 'function') return null;
  return fn.bind(target) as (options: { key: string; value?: string }) => Promise<VaultResult>;
}

function resolveNativeVaultAdapter(): NativeVaultAdapter | null {
  if (customAdapterForTesting !== undefined) {
    return customAdapterForTesting;
  }

  // 1. iOS Keychain (via NativeIOSKit dynamic lookup so concurrent plugin edits never break TS)
  const iosSet = asOptionalVaultMethod(NativeIOSKit, 'setSecureSecret');
  const iosGet = asOptionalVaultMethod(NativeIOSKit, 'getSecureSecret');
  const iosDel = asOptionalVaultMethod(NativeIOSKit, 'deleteSecureSecret');
  if (iosSet && iosGet && iosDel) {
    return {
      backend: 'ios-keychain',
      setSecureSecret: (opts) => iosSet(opts),
      getSecureSecret: (opts) => iosGet(opts),
      deleteSecureSecret: (opts) => iosDel(opts),
    };
  }

  // 2. HarmonyOS AssetStoreKit via harmonyBridge (v0.4.2 native bridge)
  if (isNativeHarmonyPlatform()) {
    return {
      backend: 'harmony-huks',
      setSecureSecret: (opts) => harmonySetSecureSecret(opts.key, opts.value),
      getSecureSecret: (opts) => harmonyGetSecureSecret(opts.key),
      deleteSecureSecret: (opts) => harmonyDeleteSecureSecret(opts.key),
    };
  }

  if (typeof window !== 'undefined') {
    const win = window as unknown as Record<string, unknown>;

    // 2b. HarmonyOS custom window bridge fallback
    const harmonyBridge = win.__mistakeBookHarmonyBridge;
    const hmSet = asOptionalVaultMethod(harmonyBridge, 'setSecureSecret');
    const hmGet = asOptionalVaultMethod(harmonyBridge, 'getSecureSecret');
    const hmDel = asOptionalVaultMethod(harmonyBridge, 'deleteSecureSecret');
    if (hmSet && hmGet && hmDel) {
      return {
        backend: 'harmony-huks',
        setSecureSecret: (opts) => hmSet(opts),
        getSecureSecret: (opts) => hmGet(opts),
        deleteSecureSecret: (opts) => hmDel(opts),
      };
    }

    // 3. Android KeyStore bridge (if registered)
    const androidBridge =
      win.__mistakeBookAndroidVault ??
      (win.Capacitor as { Plugins?: Record<string, unknown> } | undefined)?.Plugins
        ?.AndroidKeyStore;
    const adSet = asOptionalVaultMethod(androidBridge, 'setSecureSecret');
    const adGet = asOptionalVaultMethod(androidBridge, 'getSecureSecret');
    const adDel = asOptionalVaultMethod(androidBridge, 'deleteSecureSecret');
    if (adSet && adGet && adDel) {
      return {
        backend: 'android-keystore',
        setSecureSecret: (opts) => adSet(opts),
        getSecureSecret: (opts) => adGet(opts),
        deleteSecureSecret: (opts) => adDel(opts),
      };
    }
  }

  return null;
}

/**
 * 仅用于 Node 回归测试注入模拟原生保险箱适配器
 */
export function __setVaultAdapterForTesting(
  adapter: NativeVaultAdapter | null | undefined,
): void {
  customAdapterForTesting = adapter;
  vaultSupportProbeCache = null;
  secretHotCache.clear();
}

/**
 * 同步判断当前运行时是否存在原生安全密钥库接口
 */
export function hasNativeSecretVault(): boolean {
  if (vaultSupportProbeCache !== null) {
    return vaultSupportProbeCache;
  }
  const hasAdapter = resolveNativeVaultAdapter() !== null;
  vaultSupportProbeCache = hasAdapter;
  return hasAdapter;
}

/**
 * 从内存只读热缓存读取密钥（不触发异步原生调用、不落盘）
 */
export function getCachedSecret(key: string): string | undefined {
  if (!isValidSecretKey(key)) return undefined;
  return secretHotCache.get(key);
}

/**
 * 获取当前活跃的原生安全存储后端标识（仅用于 UI 文案展示与诊断）
 */
export function getActiveVaultBackend(): NativeVaultAdapter['backend'] | 'web-memory' {
  return resolveNativeVaultAdapter()?.backend ?? 'web-memory';
}

const VAULT_ERROR_CODES = {
  unavailable: 'VAULT_UNAVAILABLE',
  readFailed: 'VAULT_READ_FAILED',
  writeFailed: 'VAULT_WRITE_FAILED',
  deleteFailed: 'VAULT_DELETE_FAILED',
} as const;

type VaultErrorCode = (typeof VAULT_ERROR_CODES)[keyof typeof VAULT_ERROR_CODES];

function normalizeVaultResult(
  res: VaultResult | null | undefined,
  fallbackError: VaultErrorCode,
): VaultResult {
  if (!res) {
    return { supported: false, ok: false, error: VAULT_ERROR_CODES.unavailable };
  }
  if (!res.supported) {
    return {
      supported: false,
      ok: false,
      ...(typeof res.osStatus === 'number' ? { osStatus: res.osStatus } : {}),
      error: VAULT_ERROR_CODES.unavailable,
    };
  }
  if (!res.ok) {
    return {
      supported: true,
      ok: false,
      ...(typeof res.osStatus === 'number' ? { osStatus: res.osStatus } : {}),
      error: fallbackError,
    };
  }
  return res;
}

/**
 * 写入密钥到原生安全保险箱并同步更新内存热缓存。
 * 若当前环境无原生保险箱或写入失败，返回 { supported: false/true, ok: false }。
 */
export async function setSecureSecret(key: string, value: string): Promise<VaultResult> {
  if (!isValidSecretKey(key)) {
    return { supported: false, ok: false, error: 'invalid_secret_key' };
  }

  const adapter = resolveNativeVaultAdapter();
  if (!adapter) {
    secretHotCache.set(key, value);
    return { supported: false, ok: false, error: VAULT_ERROR_CODES.unavailable };
  }

  try {
    const res = await adapter.setSecureSecret({ key, value });
    if (res && res.supported && res.ok) {
      secretHotCache.set(key, value);
    }
    return normalizeVaultResult(res, VAULT_ERROR_CODES.writeFailed);
  } catch {
    return {
      supported: true,
      ok: false,
      error: VAULT_ERROR_CODES.writeFailed,
    };
  }
}

/**
 * 从原生安全保险箱读取密钥（优先检查内存热缓存，除非 bypassCache=true）
 */
export async function getSecureSecret(
  key: string,
  options?: { bypassCache?: boolean },
): Promise<VaultResult> {
  if (!isValidSecretKey(key)) {
    return { supported: false, ok: false, error: 'invalid_secret_key' };
  }

  if (!options?.bypassCache && secretHotCache.has(key)) {
    return {
      supported: resolveNativeVaultAdapter() !== null,
      ok: true,
      value: secretHotCache.get(key) ?? '',
    };
  }

  const adapter = resolveNativeVaultAdapter();
  if (!adapter) {
    return { supported: false, ok: false, error: VAULT_ERROR_CODES.unavailable };
  }

  try {
    const res = await adapter.getSecureSecret({ key });
    if (res && res.supported && res.ok && typeof res.value === 'string') {
      secretHotCache.set(key, res.value);
    }
    return normalizeVaultResult(res, VAULT_ERROR_CODES.readFailed);
  } catch {
    return {
      supported: true,
      ok: false,
      error: VAULT_ERROR_CODES.readFailed,
    };
  }
}

/**
 * 从原生安全保险箱及内存热缓存中删除指定密钥
 */
export async function deleteSecureSecret(key: string): Promise<VaultResult> {
  if (!isValidSecretKey(key)) {
    return { supported: false, ok: false, error: 'invalid_secret_key' };
  }

  secretHotCache.delete(key);
  const adapter = resolveNativeVaultAdapter();
  if (!adapter) {
    return { supported: false, ok: true };
  }

  try {
    const res = await adapter.deleteSecureSecret({ key });
    return normalizeVaultResult(res, VAULT_ERROR_CODES.deleteFailed);
  } catch {
    return {
      supported: true,
      ok: false,
      error: VAULT_ERROR_CODES.deleteFailed,
    };
  }
}

export interface MigrationVerifyResult {
  migrated: boolean;
  storedInVault: boolean;
  reason?:
    | 'empty_secret'
    | 'invalid_key'
    | 'native_vault_unavailable'
    | 'write_failed'
    | 'readback_failed'
    | 'readback_mismatch'
    | 'verified';
}

/**
 * Verify-Before-Wipe 无损密钥迁移：
 * 1. 写入系统安全保险箱
 * 2. 立即绕过缓存回读
 * 3. 严格逐字符核验 `readBack === original`
 * 仅在 100% 相等时返回 `migrated: true` 允许调用方清空 IndexedDB 明文；
 * 任何失败或不一致都必须保留原 IndexedDB 明文不动，并尽力清理保险箱中损坏/半写入的条目。
 */
export async function migrateSecretVerifyBeforeWipe(
  key: string,
  originalPlaintext: string,
): Promise<MigrationVerifyResult> {
  if (!isValidSecretKey(key)) {
    return { migrated: false, storedInVault: false, reason: 'invalid_key' };
  }
  if (!originalPlaintext) {
    return { migrated: false, storedInVault: false, reason: 'empty_secret' };
  }

  const adapter = resolveNativeVaultAdapter();
  if (!adapter) {
    secretHotCache.set(key, originalPlaintext);
    return { migrated: false, storedInVault: false, reason: 'native_vault_unavailable' };
  }

  const writeRes = await setSecureSecret(key, originalPlaintext);
  if (!writeRes.supported) {
    return { migrated: false, storedInVault: false, reason: 'native_vault_unavailable' };
  }
  if (!writeRes.ok) {
    return { migrated: false, storedInVault: false, reason: 'write_failed' };
  }

  // 严格绕过热缓存，直接从系统保险箱回读核验
  let readBackRes: VaultResult;
  try {
    readBackRes = await adapter.getSecureSecret({ key });
  } catch {
    secretHotCache.delete(key);
    try {
      await deleteSecureSecret(key);
    } catch {
      // 尽力清理异常条目，原 IndexedDB 明文保持不动
    }
    return { migrated: false, storedInVault: false, reason: 'readback_failed' };
  }

  if (!readBackRes?.supported || !readBackRes.ok || typeof readBackRes.value !== 'string') {
    secretHotCache.delete(key);
    try {
      await deleteSecureSecret(key);
    } catch {
      // 尽力清理异常条目，原 IndexedDB 明文保持不动
    }
    return { migrated: false, storedInVault: false, reason: 'readback_failed' };
  }

  if (readBackRes.value !== originalPlaintext) {
    secretHotCache.delete(key);
    try {
      await deleteSecureSecret(key);
    } catch {
      // 尽力清理不一致条目，原 IndexedDB 明文保持不动
    }
    return { migrated: false, storedInVault: false, reason: 'readback_mismatch' };
  }

  secretHotCache.set(key, originalPlaintext);
  return { migrated: true, storedInVault: true, reason: 'verified' };
}

/**
 * 解析密钥真实值：若已标记存入系统保险箱且传入值已清空，则回查热缓存/保险箱
 */
export async function resolveSecretValue(
  key: string,
  plaintextFallback: string,
  secretStoredInVault?: boolean,
): Promise<string> {
  if (plaintextFallback) {
    secretHotCache.set(key, plaintextFallback);
    return plaintextFallback;
  }
  if (!secretStoredInVault) {
    return '';
  }
  const cached = secretHotCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const res = await getSecureSecret(key, { bypassCache: true });
  return res.supported && res.ok && typeof res.value === 'string' ? res.value : '';
}
