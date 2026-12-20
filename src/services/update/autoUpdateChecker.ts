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

let snapshot: AutoUpdateSnapshot = {
  availableRelease: null,
  bannerDismissed: false,
  hasDot: false,
  checking: false,
  autoCheckOnLaunch: true,
};

const listeners = new Set<() => void>();
let inFlightCheck: Promise<AppReleaseInfo | null> | null = null;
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

export function runSilentUpdateCheck(
  trigger: CheckTrigger,
): Promise<AppReleaseInfo | null> {
  if (inFlightCheck) {
    return inFlightCheck;
  }

  const task = (async (): Promise<AppReleaseInfo | null> => {
    const settings = await getAutoUpdateSettings();
    initializedFromDb = true;
    if (snapshot.autoCheckOnLaunch !== settings.autoCheckOnLaunch) {
      emit({ autoCheckOnLaunch: settings.autoCheckOnLaunch });
    }

    const shouldCheck = shouldRunSilentCheck({
      enabled: settings.autoCheckOnLaunch,
      trigger,
      lastSuccessCheckAt: settings.lastSuccessCheckAt,
      now: Date.now(),
      cooldownMs: COOLDOWN_MS,
    });
    if (!shouldCheck) {
      return null;
    }

    emit({ checking: true });
    try {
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

      if (!isOfficialGitHubReleasePageUrl(release.releaseUrl)) {
        appLogger.warn('system', '静默更新检测跳过非官方发布页链接', {
          releaseUrl: release.releaseUrl,
        });
        return null;
      }

      await saveAutoUpdateSettings({ lastSuccessCheckAt: Date.now() });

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
      // 静默不打扰原则：无网络、超时、限流或解析失败时绝不弹窗、不弹错误 Toast
      appLogger.info('system', '静默更新检测已跳过', {
        trigger,
        reason: err instanceof Error ? err.message : String(err),
      });
      return null;
    } finally {
      emit({ checking: false });
      inFlightCheck = null;
    }
  })();

  inFlightCheck = task;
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
