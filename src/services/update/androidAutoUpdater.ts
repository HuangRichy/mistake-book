import { useSyncExternalStore } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { t } from '../../i18n';
import { appLogger } from '../../utils/appLogger';
import { isOfficialGitHubUrl } from './githubUrlGuards';
import {
  isCapacitorAndroidApkAssetName,
  type AppReleaseInfo,
} from './selfSigningService';

export type AndroidUpdatePhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'permission_required'
  | 'installing'
  | 'error'
  | 'cancelled';

export interface AndroidUpdateState {
  phase: AndroidUpdatePhase;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  errorMessage: string | null;
  downloadedFilePath: string | null;
  targetRelease: AppReleaseInfo | null;
}

interface AndroidDownloadProgressEvent {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  status: 'downloading' | 'verifying' | 'error' | 'cancelled';
}

interface NativeAndroidUpdaterPluginInterface {
  downloadAndVerifyApk(options: {
    downloadUrl: string;
    expectedSha256: string;
    fileName: string;
  }): Promise<{
    filePath: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
  }>;
  cancelDownload(): Promise<{ cancelled: boolean }>;
  canRequestPackageInstalls(): Promise<{ granted: boolean }>;
  openUnknownSourcesSettings(): Promise<{ granted: boolean }>;
  installApk(options: { filePath: string }): Promise<{ launched: boolean }>;
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: AndroidDownloadProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
}

const NativeAndroidUpdater =
  registerPlugin<NativeAndroidUpdaterPluginInterface>('NativeAndroidUpdater');

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const INITIAL_STATE: AndroidUpdateState = {
  phase: 'idle',
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  errorMessage: null,
  downloadedFilePath: null,
  targetRelease: null,
};

let state: AndroidUpdateState = { ...INITIAL_STATE };
const listeners = new Set<() => void>();
let activeProgressListener: PluginListenerHandle | null = null;
let appStateListenerPromise: Promise<PluginListenerHandle | null> | null = null;
let runGeneration = 0;
let activeDownloadGeneration: number | null = null;
let userCancelled = false;

function emit(patch: Partial<AndroidUpdateState>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAndroidUpdateState(): AndroidUpdateState {
  return state;
}

export function useAndroidUpdateState(): AndroidUpdateState {
  return useSyncExternalStore(subscribe, getAndroidUpdateState, getAndroidUpdateState);
}

export function isNativeAndroidUpdaterAvailable(): boolean {
  try {
    return (
      Capacitor.isNativePlatform() &&
      Capacitor.getPlatform() === 'android' &&
      Capacitor.isPluginAvailable('NativeAndroidUpdater')
    );
  } catch {
    return false;
  }
}

/**
 * 强校验 Release 是否满足 Android 应用内安全下载条件（Fail-Closed）：
 * - 官方 GitHub Releases HTTPS 链接
 * - 非 native 变体的 Capacitor Android APK 资产名
 * - 具备来自官方源的 64 位十六进制 SHA-256 校验值
 */
export function hasValidOfficialSha256(
  release: Pick<AppReleaseInfo, 'sha256' | 'sha256Official'> | null | undefined,
): boolean {
  return Boolean(
    release &&
      release.sha256Official &&
      typeof release.sha256 === 'string' &&
      SHA256_HEX_RE.test(release.sha256.trim()),
  );
}

export function isReleaseReadyForAndroidInAppUpdate(
  release: AppReleaseInfo | null | undefined,
): boolean {
  if (!release) return false;
  if (!hasValidOfficialSha256(release)) return false;
  if (!isOfficialGitHubUrl(release.downloadUrl)) return false;
  if (!isCapacitorAndroidApkAssetName(release.assetName)) return false;
  return true;
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code.toUpperCase();
  }
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/CANCELLED/i.test(msg)) return 'CANCELLED';
  if (/SHA-?256/i.test(msg)) return 'SHA256_MISMATCH';
  if (/PERMISSION_REQUIRED/i.test(msg)) return 'PERMISSION_REQUIRED';
  return '';
}

function ensureAppStateListener(): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroidUpdaterAvailable()) {
    return Promise.resolve(null);
  }
  if (!appStateListenerPromise) {
    appStateListenerPromise = CapacitorApp.addListener(
      'appStateChange',
      ({ isActive }) => {
        if (isActive && state.phase === 'installing') {
          resetAndroidUpdateState();
        }
      },
    ).catch((err) => {
      appLogger.warn('system', '注册 Android 更新前后台监听失败', {
        error: err instanceof Error ? err.message : String(err),
      });
      appStateListenerPromise = null;
      return null;
    });
  }
  return appStateListenerPromise;
}

async function detachProgressListener(): Promise<void> {
  const handle = activeProgressListener;
  activeProgressListener = null;
  if (handle) {
    await handle.remove().catch(() => undefined);
  }
}

async function ensureProgressListener(gen: number): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroidUpdaterAvailable()) {
    return null;
  }
  await detachProgressListener();
  if (gen !== runGeneration || activeDownloadGeneration !== gen) {
    return null;
  }
  try {
    const handle = await NativeAndroidUpdater.addListener(
      'downloadProgress',
      (ev) => {
        if (
          gen !== runGeneration ||
          activeDownloadGeneration !== gen ||
          userCancelled
        ) {
          return;
        }
        if (state.phase !== 'downloading' && state.phase !== 'verifying') {
          return;
        }
        const safePercent = Number.isFinite(ev.percent)
          ? Math.max(0, Math.min(100, Math.round(ev.percent)))
          : state.percent;
        const safeDownloaded = Number.isFinite(ev.downloadedBytes)
          ? Math.max(0, ev.downloadedBytes)
          : state.downloadedBytes;
        const safeTotal = Number.isFinite(ev.totalBytes)
          ? Math.max(0, ev.totalBytes)
          : state.totalBytes;

        if (ev.status === 'verifying') {
          emit({
            phase: 'verifying',
            percent: 100,
            downloadedBytes: safeDownloaded,
            totalBytes: safeTotal || safeDownloaded,
          });
        } else if (ev.status === 'downloading') {
          emit({
            phase: 'downloading',
            percent: safePercent,
            downloadedBytes: safeDownloaded,
            totalBytes: safeTotal,
          });
        }
      },
    );
    if (gen !== runGeneration || activeDownloadGeneration !== gen) {
      await handle.remove().catch(() => undefined);
      return null;
    }
    activeProgressListener = handle;
    return handle;
  } catch (err) {
    appLogger.warn('system', '注册 Android 更新进度监听失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function launchInstaller(filePath: string, gen: number): Promise<void> {
  void ensureAppStateListener();
  emit({ phase: 'installing', errorMessage: null });
  try {
    await NativeAndroidUpdater.installApk({ filePath });
    if (gen !== runGeneration) return;
    emit({ phase: 'installing', errorMessage: null });
  } catch (err) {
    if (gen !== runGeneration) return;
    const code = extractErrorCode(err);
    if (code === 'PERMISSION_REQUIRED') {
      emit({
        phase: 'permission_required',
        errorMessage: t('androidUpdate.permissionDenied'),
      });
      return;
    }
    appLogger.warn('system', 'Android 调起系统安装器失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    emit({
      phase: 'error',
      errorMessage: t('androidUpdate.installFailed'),
    });
  }
}

export async function startAndroidInAppUpdate(release: AppReleaseInfo): Promise<void> {
  if (
    state.phase === 'downloading' ||
    state.phase === 'verifying'
  ) {
    return;
  }

  // Fail-Closed：拒绝在缺乏官方 SHA-256 或非法链接时发起任何下载
  if (!hasValidOfficialSha256(release)) {
    emit({
      phase: 'error',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: release.size || 0,
      errorMessage: t('androidUpdate.missingChecksum'),
      downloadedFilePath: null,
      targetRelease: release,
    });
    return;
  }

  if (
    !isOfficialGitHubUrl(release.downloadUrl) ||
    !isCapacitorAndroidApkAssetName(release.assetName)
  ) {
    emit({
      phase: 'error',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: release.size || 0,
      errorMessage: t('androidUpdate.downloadFailed'),
      downloadedFilePath: null,
      targetRelease: release,
    });
    return;
  }

  if (!isNativeAndroidUpdaterAvailable()) {
    emit({
      phase: 'error',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: release.size || 0,
      errorMessage: t('androidUpdate.unsupportedPlatform'),
      downloadedFilePath: null,
      targetRelease: release,
    });
    return;
  }

  const gen = ++runGeneration;
  activeDownloadGeneration = gen;
  userCancelled = false;
  void ensureAppStateListener();
  emit({
    phase: 'downloading',
    percent: 0,
    downloadedBytes: 0,
    totalBytes: release.size || 0,
    errorMessage: null,
    downloadedFilePath: null,
    targetRelease: release,
  });

  await ensureProgressListener(gen);
  if (gen !== runGeneration || userCancelled) {
    return;
  }

  try {
    const result = await NativeAndroidUpdater.downloadAndVerifyApk({
      downloadUrl: release.downloadUrl,
      expectedSha256: release.sha256!.trim().toLowerCase(),
      fileName: release.assetName,
    });
    if (gen !== runGeneration || userCancelled) {
      return;
    }

    if (activeDownloadGeneration === gen) {
      activeDownloadGeneration = null;
    }
    void detachProgressListener();

    emit({
      phase: 'verifying',
      percent: 100,
      downloadedBytes: result.sizeBytes,
      totalBytes: result.sizeBytes,
      downloadedFilePath: result.filePath,
      errorMessage: null,
    });

    const perm = await NativeAndroidUpdater.canRequestPackageInstalls();
    if (gen !== runGeneration || userCancelled) {
      return;
    }

    if (!perm.granted) {
      emit({
        phase: 'permission_required',
        percent: 100,
        downloadedBytes: result.sizeBytes,
        totalBytes: result.sizeBytes,
        downloadedFilePath: result.filePath,
        errorMessage: null,
      });
      return;
    }

    await launchInstaller(result.filePath, gen);
  } catch (err) {
    if (gen !== runGeneration) {
      return;
    }
    if (activeDownloadGeneration === gen) {
      activeDownloadGeneration = null;
    }
    void detachProgressListener();
    const code = extractErrorCode(err);
    if (userCancelled || code === 'CANCELLED') {
      emit({
        phase: 'cancelled',
        errorMessage: null,
      });
      return;
    }
    if (code === 'SHA256_MISMATCH') {
      appLogger.error('system', 'Android 更新包 SHA-256 校验失败，已删除损坏文件', {
        tag: release.tag,
        assetName: release.assetName,
      });
      emit({
        phase: 'error',
        percent: 0,
        downloadedFilePath: null,
        errorMessage: t('androidUpdate.checksumMismatch'),
      });
      return;
    }
    appLogger.warn('system', 'Android 应用内更新下载失败', {
      tag: release.tag,
      error: err instanceof Error ? err.message : String(err),
    });
    emit({
      phase: 'error',
      downloadedFilePath: null,
      errorMessage: t('androidUpdate.downloadFailed'),
    });
  }
}

export async function cancelAndroidUpdate(): Promise<void> {
  userCancelled = true;
  runGeneration += 1;
  activeDownloadGeneration = null;
  void detachProgressListener();
  if (state.phase === 'downloading' || state.phase === 'verifying') {
    emit({
      phase: 'cancelled',
      errorMessage: null,
    });
  }
  if (!isNativeAndroidUpdaterAvailable()) {
    return;
  }
  try {
    await NativeAndroidUpdater.cancelDownload();
  } catch {
    // 忽略取消指令异常，UI 已安全退出下载态
  }
}

export async function retryAndroidUpdate(): Promise<void> {
  const target = state.targetRelease;
  if (!target) {
    resetAndroidUpdateState();
    return;
  }
  await startAndroidInAppUpdate(target);
}

export async function requestUnknownSourcesAndInstall(): Promise<void> {
  const filePath = state.downloadedFilePath;
  if (!filePath) {
    if (state.targetRelease) {
      await startAndroidInAppUpdate(state.targetRelease);
    }
    return;
  }
  if (!isNativeAndroidUpdaterAvailable()) {
    emit({
      phase: 'error',
      errorMessage: t('androidUpdate.unsupportedPlatform'),
    });
    return;
  }

  const gen = ++runGeneration;
  try {
    const res = await NativeAndroidUpdater.openUnknownSourcesSettings();
    if (gen !== runGeneration) return;
    if (!res.granted) {
      emit({
        phase: 'permission_required',
        errorMessage: t('androidUpdate.permissionDenied'),
      });
      return;
    }
    await launchInstaller(filePath, gen);
  } catch (err) {
    if (gen !== runGeneration) return;
    appLogger.warn('system', 'Android 打开安装未知应用授权页失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    emit({
      phase: 'permission_required',
      errorMessage: t('androidUpdate.permissionDenied'),
    });
  }
}

export function resetAndroidUpdateState(): void {
  userCancelled = false;
  runGeneration += 1;
  activeDownloadGeneration = null;
  void detachProgressListener();
  emit({ ...INITIAL_STATE });
}
