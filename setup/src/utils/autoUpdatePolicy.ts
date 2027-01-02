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

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const SEMVER_RE =
  /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const NUMERIC_IDENT_RE = /^\d+$/;

const PRERELEASE_STAGE_RANK: Readonly<Record<string, number>> = {
  snapshot: 0,
  dev: 1,
  nightly: 2,
  canary: 3,
  alpha: 4,
  beta: 5,
  rc: 6,
};

function parseSemver(version: string): ParsedSemver | null {
  if (typeof version !== 'string') return null;
  const normalized = version.trim().replace(/^setup-/i, '');
  const match = SEMVER_RE.exec(normalized);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

export function isValidSemver(v: string): boolean {
  return parseSemver(v) !== null;
}

function compareNumbers(a: number, b: number): -1 | 0 | 1 {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function comparePrereleaseSegment(a: string, b: string): -1 | 0 | 1 {
  const aIsNum = NUMERIC_IDENT_RE.test(a);
  const bIsNum = NUMERIC_IDENT_RE.test(b);

  if (aIsNum && bIsNum) {
    return compareNumbers(Number(a), Number(b));
  }
  if (aIsNum && !bIsNum) return -1;
  if (!aIsNum && bIsNum) return 1;

  const rankA = PRERELEASE_STAGE_RANK[a.toLowerCase()];
  const rankB = PRERELEASE_STAGE_RANK[b.toLowerCase()];
  if (rankA !== undefined && rankB !== undefined && rankA !== rankB) {
    return compareNumbers(rankA, rankB);
  }

  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parsedA = parseSemver(a);
  if (!parsedA) {
    throw new TypeError(`Invalid semver string: "${String(a)}"`);
  }
  const parsedB = parseSemver(b);
  if (!parsedB) {
    throw new TypeError(`Invalid semver string: "${String(b)}"`);
  }

  const majorCmp = compareNumbers(parsedA.major, parsedB.major);
  if (majorCmp !== 0) return majorCmp;

  const minorCmp = compareNumbers(parsedA.minor, parsedB.minor);
  if (minorCmp !== 0) return minorCmp;

  const patchCmp = compareNumbers(parsedA.patch, parsedB.patch);
  if (patchCmp !== 0) return patchCmp;

  const preA = parsedA.prerelease;
  const preB = parsedB.prerelease;

  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const minLen = Math.min(preA.length, preB.length);
  for (let i = 0; i < minLen; i += 1) {
    const segCmp = comparePrereleaseSegment(preA[i], preB[i]);
    if (segCmp !== 0) return segCmp;
  }

  return compareNumbers(preA.length, preB.length);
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

  const parsedRemote = parseSemver(remoteVersion);
  if (!parsedRemote) {
    return { ...INVALID_RESULT };
  }

  if (channel === 'stable' && parsedRemote.prerelease.length > 0) {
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
