import { NativeIOSKit, isNativeIOSPlatform } from 'native-ios-kit';
import { db } from '../../db';
import { appLogger } from '../../utils/appLogger';
import {
  buildBackupZipArchive,
  createDexieZipBackupStore,
  importBackupZipWithStore,
  MAX_ZIP_ARCHIVE_BYTES,
  type ImportBackupResult,
} from './zipBackup';

const AUTO_BACKUP_DEBOUNCE_MS = 5000;

interface NativeAutoBackupBridge {
  writeAutoBackup?: (options: {
    zipBase64: string;
    meta: Record<string, unknown> | string;
  }) => Promise<{ ok: boolean; path?: string; sizeBytes?: number; writtenAt?: string; error?: string }>;
  readAutoBackupMeta?: () => Promise<{
    exists: boolean;
    meta: Record<string, unknown> | null;
    sizeBytes?: number;
    updatedAt?: string;
  }>;
  checkPendingRestore?: () => Promise<{
    exists: boolean;
    sizeBytes?: number;
    modifiedAt?: string;
  }>;
  readPendingRestore?: () => Promise<{
    ok: boolean;
    exists: boolean;
    zipBase64?: string;
    sizeBytes?: number;
    error?: string;
  }>;
  consumePendingRestore?: () => Promise<{ ok: boolean; removed: boolean; error?: string }>;
}

function getIosAutoBackupBridge(): NativeAutoBackupBridge | null {
  if (!isNativeIOSPlatform()) return null;
  const plugin = NativeIOSKit as unknown as NativeAutoBackupBridge;
  if (!plugin || typeof plugin !== 'object') return null;
  return plugin;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let binary = '';
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) {
    return new Uint8Array(0);
  }
  if (clean.length % 4 === 1) {
    throw new Error('Invalid base64 archive payload');
  }
  const estimatedBytes = Math.floor((clean.length * 3) / 4);
  if (estimatedBytes > MAX_ZIP_ARCHIVE_BYTES) {
    throw new Error('Backup archive exceeds maximum allowed size');
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let backupInFlight = false;
let pendingReschedule = false;
let initialized = false;

/**
 * 立即执行一次 iOS 本地自动备份（导出不含任何密钥的 ZIP，并由原生原子写入 Documents/AutoBackup/）
 */
export async function runAutoLocalBackupNow(): Promise<{
  ok: boolean;
  skipped?: boolean;
  sizeBytes?: number;
}> {
  const bridge = getIosAutoBackupBridge();
  if (!bridge || typeof bridge.writeAutoBackup !== 'function') {
    return { ok: false, skipped: true };
  }
  if (backupInFlight) {
    pendingReschedule = true;
    return { ok: false, skipped: true };
  }
  backupInFlight = true;
  try {
    const archive = await buildBackupZipArchive();
    const zipBytes = archive.zipBytes;
    const zipBase64 = uint8ArrayToBase64(zipBytes);
    const res = await bridge.writeAutoBackup({
      zipBase64,
      meta: {
        updatedAt: Date.now(),
        activeQuestions: archive.activeQuestions,
        totalQuestions: archive.totalQuestions,
        blobCount: archive.blobCount,
        sizeBytes: archive.sizeBytes,
      },
    });
    if (res?.ok) {
      appLogger.info(
        'sync',
        'iOS 本地自动备份已更新',
        {
          activeQuestions: archive.activeQuestions,
          blobCount: archive.blobCount,
          sizeKb: Math.round(archive.sizeBytes / 1024),
        },
        { alwaysRecord: true },
      );
      return { ok: true, sizeBytes: zipBytes.byteLength };
    }
    return { ok: false };
  } catch (err) {
    appLogger.warn('sync', 'iOS 本地自动备份失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false };
  } finally {
    backupInFlight = false;
    if (pendingReschedule) {
      pendingReschedule = false;
      scheduleAutoLocalBackup();
    }
  }
}

/**
 * 在数据库变更后防抖 5 秒触发一次 iOS 本地自动备份
 */
export function scheduleAutoLocalBackup(): void {
  const bridge = getIosAutoBackupBridge();
  if (!bridge || typeof bridge.writeAutoBackup !== 'function') {
    return;
  }
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runAutoLocalBackupNow();
  }, AUTO_BACKUP_DEBOUNCE_MS);
}

/**
 * 取消尚未触发的防抖自动备份定时器
 */
export function cancelScheduledAutoLocalBackup(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

/**
 * 初始化 iOS 自动本地备份调度器（供 App 启动时挂载，支持切后台立即检查防抖队列）
 */
export function initAutoLocalBackupScheduler(): () => void {
  if (initialized) {
    return () => undefined;
  }
  const bridge = getIosAutoBackupBridge();
  if (!bridge || typeof bridge.writeAutoBackup !== 'function') {
    return () => undefined;
  }
  initialized = true;

  const scheduleFromHook = () => {
    scheduleAutoLocalBackup();
  };

  db.questions.hook('creating', scheduleFromHook);
  db.questions.hook('updating', scheduleFromHook);
  db.questions.hook('deleting', scheduleFromHook);
  db.folders.hook('creating', scheduleFromHook);
  db.folders.hook('updating', scheduleFromHook);
  db.folders.hook('deleting', scheduleFromHook);

  const handleVisibilityChange = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden' &&
      debounceTimer !== null
    ) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      void runAutoLocalBackupNow();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return () => {
    initialized = false;
    cancelScheduledAutoLocalBackup();
    db.questions.hook('creating').unsubscribe(scheduleFromHook);
    db.questions.hook('updating').unsubscribe(scheduleFromHook);
    db.questions.hook('deleting').unsubscribe(scheduleFromHook);
    db.folders.hook('creating').unsubscribe(scheduleFromHook);
    db.folders.hook('updating').unsubscribe(scheduleFromHook);
    db.folders.hook('deleting').unsubscribe(scheduleFromHook);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}

export interface PendingRestoreCheckResult {
  hasPending: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
}

/**
 * 检查是否存在启动待恢复的 `Documents/AutoBackup/pending-restore.zip`
 */
export async function checkPendingAutoRestore(): Promise<PendingRestoreCheckResult> {
  const bridge = getIosAutoBackupBridge();
  if (!bridge || typeof bridge.checkPendingRestore !== 'function') {
    return { hasPending: false };
  }
  try {
    const res = await bridge.checkPendingRestore();
    if (!res?.exists) {
      return { hasPending: false };
    }
    return {
      hasPending: true,
      sizeBytes: res.sizeBytes,
      modifiedAt: res.modifiedAt,
    };
  } catch {
    return { hasPending: false };
  }
}

export interface PendingRestorePromptCallbacks {
  confirmRestore: (info: PendingRestoreCheckResult) => Promise<boolean>;
  onRestored?: (result: ImportBackupResult) => void;
  onError?: (err: unknown) => void;
}

/**
 * 启动检测 `pending-restore.zip` 并按用户确认执行安全恢复与清理
 */
export async function checkAndPromptPendingRestore(
  callbacks: PendingRestorePromptCallbacks,
): Promise<{ checked: boolean; restored: boolean; result?: ImportBackupResult }> {
  const bridge = getIosAutoBackupBridge();
  if (
    !bridge ||
    typeof bridge.checkPendingRestore !== 'function' ||
    typeof bridge.readPendingRestore !== 'function'
  ) {
    return { checked: false, restored: false };
  }

  const info = await checkPendingAutoRestore();
  if (!info.hasPending) {
    return { checked: true, restored: false };
  }

  const shouldRestore = await callbacks.confirmRestore(info);
  if (!shouldRestore) {
    return { checked: true, restored: false };
  }

  try {
    const readRes = await bridge.readPendingRestore();
    if (!readRes?.ok || !readRes.exists || !readRes.zipBase64) {
      throw new Error(readRes?.error || 'Failed to read pending restore archive');
    }
    const zipBytes = base64ToUint8Array(readRes.zipBase64);
    const result = await importBackupZipWithStore(
      zipBytes,
      createDexieZipBackupStore(),
      { allowPartialMissingBlobs: false },
    );
    if (result.status === 'completed') {
      if (typeof bridge.consumePendingRestore === 'function') {
        await bridge.consumePendingRestore().catch(() => undefined);
      }
      callbacks.onRestored?.(result);
      return { checked: true, restored: true, result };
    }
    callbacks.onError?.(
      new Error('Pending backup archive is missing referenced image assets'),
    );
    return { checked: true, restored: false, result };
  } catch (err) {
    callbacks.onError?.(err);
    return { checked: true, restored: false };
  }
}
