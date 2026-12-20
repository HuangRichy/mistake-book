import { compareSemVer, isPrereleaseVersion, parseSemVer } from './versionCompare';

export type CheckTrigger = 'launch' | 'resume' | 'manual';
export type UpdateChannel = 'stable' | 'snapshot';
export type UpdateDecisionReason = 'up-to-date' | 'ignored' | 'notify' | 'invalid';

export interface SilentCheckInput {
  enabled: boolean;
  trigger: CheckTrigger;
  lastSuccessCheckAt: number | null;
  now: number;
  cooldownMs?: number;
}

export interface UpdateNotificationInput {
  currentVersion: string;
  remoteVersion: string | null;
  ignoredVersion: string | null;
  isManual?: boolean;
  channel?: UpdateChannel;
}

export interface UpdateNotificationResult {
  hasUpdate: boolean;
  shouldPrompt: boolean;
  reason: UpdateDecisionReason;
}

export interface SetupDualUpdateInput {
  currentSetupVersion: string;
  remoteSetupVersion: string | null;
  ignoredSetupVersion: string | null;
  deviceOrCachedMobileVersion: string | null;
  remoteMobileVersion: string | null;
  ignoredMobileVersion?: string | null;
  isManual?: boolean;
  channel?: UpdateChannel;
}

export interface SetupDualUpdateResult {
  setupUpdate: UpdateNotificationResult;
  mobileUpdate: UpdateNotificationResult;
}

const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function isValidSemver(v: string): boolean {
  return typeof v === 'string' && parseSemVer(v) !== null;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  if (!isValidSemver(a)) {
    throw new TypeError(`Invalid semver string: "${String(a)}"`);
  }
  if (!isValidSemver(b)) {
    throw new TypeError(`Invalid semver string: "${String(b)}"`);
  }
  const diff = compareSemVer(a, b);
  if (diff < 0) return -1;
  if (diff > 0) return 1;
  return 0;
}

export function shouldRunSilentCheck(input: SilentCheckInput): boolean {
  if (input.trigger === 'manual') {
    return true;
  }
  if (input.enabled === false) {
    return false;
  }
  if (input.lastSuccessCheckAt === null) {
    return true;
  }
  if (input.now < input.lastSuccessCheckAt) {
    return true;
  }
  const cooldownMs = input.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  return input.now - input.lastSuccessCheckAt >= cooldownMs;
}

const INVALID_RESULT: UpdateNotificationResult = {
  hasUpdate: false,
  shouldPrompt: false,
  reason: 'invalid',
};

export function evaluateUpdateNotification(
  input: UpdateNotificationInput,
): UpdateNotificationResult {
  const { currentVersion, remoteVersion, ignoredVersion } = input;
  const isManual = input.isManual === true;
  const channel: UpdateChannel = input.channel ?? 'snapshot';

  if (
    remoteVersion === null ||
    !isValidSemver(currentVersion) ||
    !isValidSemver(remoteVersion)
  ) {
    return { ...INVALID_RESULT };
  }

  if (channel === 'stable' && isPrereleaseVersion(remoteVersion)) {
    return {
      hasUpdate: false,
      shouldPrompt: false,
      reason: 'up-to-date',
    };
  }

  if (compareSemver(remoteVersion, currentVersion) <= 0) {
    return {
      hasUpdate: false,
      shouldPrompt: false,
      reason: 'up-to-date',
    };
  }

  if (isManual) {
    return {
      hasUpdate: true,
      shouldPrompt: true,
      reason: 'notify',
    };
  }

  if (
    ignoredVersion !== null &&
    isValidSemver(ignoredVersion) &&
    compareSemver(remoteVersion, ignoredVersion) <= 0
  ) {
    return {
      hasUpdate: true,
      shouldPrompt: false,
      reason: 'ignored',
    };
  }

  return {
    hasUpdate: true,
    shouldPrompt: true,
    reason: 'notify',
  };
}

export function evaluateSetupDualUpdate(
  input: SetupDualUpdateInput,
): SetupDualUpdateResult {
  const setupUpdate = evaluateUpdateNotification({
    currentVersion: input.currentSetupVersion,
    remoteVersion: input.remoteSetupVersion,
    ignoredVersion: input.ignoredSetupVersion,
    isManual: input.isManual,
    channel: input.channel,
  });

  const mobileUpdate: UpdateNotificationResult =
    input.deviceOrCachedMobileVersion === null
      ? { ...INVALID_RESULT }
      : evaluateUpdateNotification({
          currentVersion: input.deviceOrCachedMobileVersion,
          remoteVersion: input.remoteMobileVersion,
          ignoredVersion: input.ignoredMobileVersion ?? null,
          isManual: input.isManual,
          channel: input.channel,
        });

  return { setupUpdate, mobileUpdate };
}
