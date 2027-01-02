import { useSyncExternalStore } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { isNativeIOSPlatform } from 'native-ios-kit';
import {
  getAutoUpdateSettings,
  getSelfSigningConfig,
  getUpdateChannel,
  saveAutoUpdateSettings,
} from '../../db';
import { appLogger } from '../../utils/appLogger';
import { getRuntimePlatform } from '../../utils/harmonyBridge';
import {
  evaluateUpdateNotification,
  shouldRunSilentCheck,
  type CheckTrigger,
} from './autoUpdatePolicy';
import {
  fetchLatestAppRelease,
  getCurrentAppVersion,
  isOfficialGitHubReleasePageUrl,
  type AppReleaseInfo,
  type UpdatePlatform,
} from './selfSigningService';

export interface AutoUpdateSnapshot {
  availableRelease: AppReleaseInfo | null;
  bannerDismissed: boolean;
  hasDot: boolean;
  checking: boolean;
  autoCheckOnLaunch: boolean;
}

const LAUNCH_DELAY_MS = 2000;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 15 * 60 * 1000;
const FAILURE_BACKOFF_KEY = 'mb_auto_update_last_failure_at';

function readLastFailureAt(): number | null {
  try {
    const raw = window.localStorage.getItem(FAILURE_BACKOFF_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function writeLastFailureAt(ts: number | null): void {
  try {
    if (ts === null) {
      window.localStorage.removeItem(FAILURE_BACKOFF_KEY);
    } else {
      window.localStorage.setItem(FAILURE_BACKOFF_KEY, String(ts));
    }
  } catch {
    // ignore storage failures
  }
}

let snapshot: AutoUpdateSnapshot = {
  availableRelease: null,
  bannerDismissed: false,
  hasDot: false,
  checking: false,
  autoCheckOnLaunch: true,
};

const listeners = new Set<() => void>();
let inFlightCheck: {
  promise: Promise<AppReleaseInfo | null>;
  trigger: CheckTrigger;
  generation: number;
} | null = null;
let checkGeneration = 0;
let initializedFromDb = false;

function emit(next: Partial<AutoUpdateSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AutoUpdateSnapshot {
  return snapshot;
}

export function useAutoUpdateState(): AutoUpdateSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function resolveUpdatePlatform(): UpdatePlatform {
  const runtime = getRuntimePlatform();
  if (runtime === 'android' || runtime === 'harmonyos' || runtime === 'ios') {
    return runtime;
  }
  return 'web';
}

export async function refreshAutoUpdatePreference(): Promise<boolean> {
  const settings = await getAutoUpdateSettings();
  initializedFromDb = true;
  if (snapshot.autoCheckOnLaunch !== settings.autoCheckOnLaunch) {
    emit({ autoCheckOnLaunch: settings.autoCheckOnLaunch });
  }
  return settings.autoCheckOnLaunch;
}

export async function setAutoCheckOnLaunch(enabled: boolean): Promise<void> {
  const saved = await saveAutoUpdateSettings({ autoCheckOnLaunch: enabled });
  initializedFromDb = true;
  emit({ autoCheckOnLaunch: saved.autoCheckOnLaunch });
}

export function dismissUpdateBanner(): void {
  if (!snapshot.bannerDismissed) {
    emit({ bannerDismissed: true });
  }
}

export async function ignoreAvailableUpdate(): Promise<void> {
  const target = snapshot.availableRelease;
  if (!target) {
    emit({ bannerDismissed: true, hasDot: false });
    return;
  }
  await saveAutoUpdateSettings({ ignoredUpdateVersion: target.tag });
  emit({
    availableRelease: null,
    bannerDismissed: true,
    hasDot: false,
  });
}

export async function resetAutoUpdateOnChannelChange(): Promise<void> {
  checkGeneration += 1;
  inFlightCheck = null;
  writeLastFailureAt(null);
  emit({
    availableRelease: null,
    bannerDismissed: false,
    hasDot: false,
    checking: false,
  });
  try {
    await saveAutoUpdateSettings({ lastSuccessCheckAt: null });
  } catch {
    // ignore persistence errors during channel reset
  }
}

export function runSilentUpdateCheck(
  trigger: CheckTrigger,
): Promise<AppReleaseInfo | null> {
  if (inFlightCheck) {
    // 手动检查不复用静默检查或旧通道任务；静默检查则复用当前进行中任务
    if (trigger !== 'manual' || inFlightCheck.trigger === 'manual') {
      return inFlightCheck.promise;
    }
    checkGeneration += 1;
    inFlightCheck = null;
  }

  const generation = checkGeneration;
  const task = (async (): Promise<AppReleaseInfo | null> => {
    let emittedChecking = false;
    try {
      const settings = await getAutoUpdateSettings();
      if (generation !== checkGeneration) return null;
      initializedFromDb = true;
      if (snapshot.autoCheckOnLaunch !== settings.autoCheckOnLaunch) {
        emit({ autoCheckOnLaunch: settings.autoCheckOnLaunch });
      }

      const now = Date.now();
      if (trigger !== 'manual') {
        const lastFailureAt = readLastFailureAt();
        if (lastFailureAt !== null && now >= lastFailureAt && now - lastFailureAt < FAILURE_BACKOFF_MS) {
          return null;
        }
      }

      const shouldCheck = shouldRunSilentCheck({
        enabled: settings.autoCheckOnLaunch,
        trigger,
        lastSuccessCheckAt: settings.lastSuccessCheckAt,
        now,
        cooldownMs: COOLDOWN_MS,
      });
      if (!shouldCheck) {
        return null;
      }

      emit({ checking: true });
      emittedChecking = true;

      const channel = await getUpdateChannel();
      const platform = resolveUpdatePlatform();
      let mirror = '';
      if (isNativeIOSPlatform()) {
        const cfg = await getSelfSigningConfig();
        mirror = cfg.githubMirror;
      }

      const release = await fetchLatestAppRelease(mirror, trigger === 'manual', {
        channel,
        platform,
      });

      if (generation !== checkGeneration) {
        return null;
      }

      if (!isOfficialGitHubReleasePageUrl(release.releaseUrl)) {
        appLogger.warn('system', '静默更新检测跳过非官方发布页链接', {
          releaseUrl: release.releaseUrl,
        });
        writeLastFailureAt(Date.now());
        return null;
      }

      writeLastFailureAt(null);
      await saveAutoUpdateSettings({ lastSuccessCheckAt: Date.now() });
      if (generation !== checkGeneration) {
        return null;
      }

      const decision = evaluateUpdateNotification({
        currentVersion: getCurrentAppVersion(),
        remoteVersion: release.tag,
        ignoredVersion: settings.ignoredUpdateVersion,
        isManual: trigger === 'manual',
        channel,
      });

      if (decision.shouldPrompt) {
        emit({
          availableRelease: release,
          bannerDismissed: false,
          hasDot: true,
        });
        return release;
      }

      emit({
        availableRelease: null,
        bannerDismissed: false,
        hasDot: false,
      });
      return null;
    } catch (err) {
      if (generation === checkGeneration) {
        writeLastFailureAt(Date.now());
      }
      // 静默不打扰原则：无网络、超时、限流或解析失败时绝不弹窗、不弹错误 Toast
      appLogger.info('system', '静默更新检测已跳过', {
        trigger,
        reason: err instanceof Error ? err.message : String(err),
      });
      return null;
    } finally {
      if (generation === checkGeneration) {
        if (emittedChecking) {
          emit({ checking: false });
        }
        inFlightCheck = null;
      }
    }
  })();

  inFlightCheck = { promise: task, trigger, generation };
  return task;
}

export function startAutoUpdateWatcher(): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let disposed = false;
  if (!initializedFromDb) {
    void refreshAutoUpdatePreference().catch(() => {});
  }

  const launchTimer = window.setTimeout(() => {
    if (!disposed) {
      void runSilentUpdateCheck('launch');
    }
  }, LAUNCH_DELAY_MS);

  const handleVisibilityChange = () => {
    if (!disposed && document.visibilityState === 'visible') {
      void runSilentUpdateCheck('resume');
    }
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);

  let removeAppListener: (() => Promise<void>) | null = null;
  if (Capacitor.isNativePlatform()) {
    void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (!disposed && isActive) {
        void runSilentUpdateCheck('resume');
      }
    })
      .then((handle) => {
        if (disposed) {
          void handle.remove();
        } else {
          removeAppListener = () => handle.remove();
        }
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    window.clearTimeout(launchTimer);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    if (removeAppListener) {
      void removeAppListener().catch(() => {});
    }
  };
}
