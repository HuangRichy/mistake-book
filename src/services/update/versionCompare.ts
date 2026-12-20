import type { UpdateChannel } from '../../types/schema';

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

export interface ReleaseCandidateLike {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
}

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

/**
 * 规范化版本号字符串：去除首尾空白及前导 `v` / `V`。
 */
export function normalizeVersionTag(raw: string | undefined | null): string {
  return (raw ?? '').trim().replace(/^[vV]+/, '');
}

/**
 * 按 SemVer 2.0 规范解析版本号（支持 `0.3.5`、`v0.4.0-snapshot.1`、`0.4.0-rc.1+build.5`）。
 * 无法解析时返回 null。
 */
export function parseSemVer(raw: string | undefined | null): ParsedSemVer | null {
  const normalized = normalizeVersionTag(raw);
  if (!normalized) return null;

  // 去除 SemVer 2.0 build metadata（+... 不参与优先级排序）
  const [withoutBuild] = normalized.split('+', 1);
  if (!withoutBuild) return null;

  const dashIdx = withoutBuild.indexOf('-');
  const corePart = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const prePart = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';

  const coreSegments = corePart.split('.');
  if (coreSegments.length < 1 || coreSegments.length > 3) {
    return null;
  }
  const nums: number[] = [0, 0, 0];
  for (let i = 0; i < coreSegments.length; i += 1) {
    const seg = coreSegments[i];
    if (!NUMERIC_IDENT_RE.test(seg)) return null;
    nums[i] = Number.parseInt(seg, 10);
    if (!Number.isSafeInteger(nums[i]) || nums[i] < 0) return null;
  }

  let prerelease: string[] = [];
  if (dashIdx >= 0) {
    if (!prePart) return null;
    prerelease = prePart.split('.');
    if (prerelease.some((id) => !id || !/^[0-9A-Za-z-]+$/.test(id))) {
      return null;
    }
  }

  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease,
    raw: normalized,
  };
}

/**
 * 判断版本号是否为预发布 / 快照版本（含 `-snapshot.1`、`-beta.2`、`-rc.1` 等）。
 */
export function isPrereleaseVersion(raw: string | undefined | null): boolean {
  const parsed = parseSemVer(raw);
  if (parsed) {
    return parsed.prerelease.length > 0;
  }
  const normalized = normalizeVersionTag(raw);
  return /^[0-9]+(?:\.[0-9]+){0,2}-[0-9A-Za-z.-]+$/.test(normalized);
}

/**
 * 严格按 SemVer 2.0 规则比较两个版本号：
 * - 返回正数表示 a > b，负数表示 a < b，0 表示相等；
 * - 同主次修订号下，正式版高于任意预发布版（`0.4.0 > 0.4.0-rc.1 > 0.4.0-beta.1 > 0.4.0-alpha.1 > 0.4.0-snapshot.2 > 0.4.0-snapshot.1 > 0.3.5`）；
 * - 预发布标识符中纯数字段按数值比较（`snapshot.10 > snapshot.2`），数字段优先级低于非数字段。
 */
export function compareSemVer(
  a: string | undefined | null,
  b: string | undefined | null,
): number {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);

  if (!pa && !pb) return 0;
  if (pa && !pb) return 1;
  if (!pa && pb) return -1;

  if (pa!.major !== pb!.major) return pa!.major - pb!.major;
  if (pa!.minor !== pb!.minor) return pa!.minor - pb!.minor;
  if (pa!.patch !== pb!.patch) return pa!.patch - pb!.patch;

  const preA = pa!.prerelease;
  const preB = pb!.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1; // 正式版 > 预发布版
  if (preB.length === 0) return -1;

  const maxLen = Math.max(preA.length, preB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return -1; // 字段更少者优先级更低
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = NUMERIC_IDENT_RE.test(idA);
    const numB = NUMERIC_IDENT_RE.test(idB);
    if (numA && numB) {
      const diff = Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
      if (diff !== 0) return diff;
    } else if (numA !== numB) {
      // SemVer 2.0 §11.4.3：数字标识符优先级始终低于非数字标识符
      return numA ? -1 : 1;
    } else {
      const rankA = PRERELEASE_STAGE_RANK[idA.toLowerCase()];
      const rankB = PRERELEASE_STAGE_RANK[idB.toLowerCase()];
      if (rankA !== undefined && rankB !== undefined && rankA !== rankB) {
        return rankA - rankB;
      }
      return idA < idB ? -1 : 1;
    }
  }

  return 0;
}

export function isNewerVersion(
  current: string | undefined | null,
  candidate: string | undefined | null,
): boolean {
  return compareSemVer(candidate, current) > 0;
}

/**
 * 读取由 Vite 从根目录 package.json 注入的完整应用版本号（含 `-snapshot.1` 等预发布后缀）。
 */
export function getCurrentAppVersion(): string {
  if (typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()) {
    return normalizeVersionTag(__APP_VERSION__);
  }
  return '0.0.0';
}

/**
 * 对齐本机当前版本号真相源：
 * 优先使用 Vite 注入的完整 `__APP_VERSION__`（如 `0.4.0-snapshot.1`），
 * 防止 iOS 原生 `CFBundleShortVersionString` 仅存纯数字 `0.4.0` 时把快照版误判为正式版 `0.4.0`。
 */
export function resolveEffectiveInstalledVersion(
  nativeVersion?: string | null,
  injectedVersion: string = getCurrentAppVersion(),
): string {
  const normInjected = normalizeVersionTag(injectedVersion);
  const parsedInjected = parseSemVer(normInjected);
  if (
    parsedInjected &&
    (parsedInjected.major > 0 ||
      parsedInjected.minor > 0 ||
      parsedInjected.patch > 0 ||
      parsedInjected.prerelease.length > 0)
  ) {
    return normInjected;
  }
  const normNative = normalizeVersionTag(nativeVersion);
  if (parseSemVer(normNative)) {
    return normNative;
  }
  return normInjected || normNative || '0.0.0';
}

/**
 * 默认更新通道规则：
 * 若用户从未手动配置过通道，且当前安装的是预发布/快照版，自动初始化为 `snapshot`；否则默认 `stable`。
 */
export function getDefaultUpdateChannel(
  currentVersion: string = getCurrentAppVersion(),
): UpdateChannel {
  return isPrereleaseVersion(currentVersion) ? 'snapshot' : 'stable';
}

/**
 * 按指定更新通道从 GitHub Releases 列表中选出版本号最高的可用版本：
 * - 始终跳过 `draft === true` 及无法解析为合法 SemVer 的标签；
 * - `stable` 通道严格跳过 `prerelease === true` 与含预发布后缀的标签；
 * - `snapshot` 通道同时评估正式版与预发布版，按 SemVer 2.0 选出最高版本
 *   （当更高正式版如 `v0.4.0` 发布时，快照版设备可平滑升级回正式版）。
 */
export function selectBestReleaseForChannel<T extends ReleaseCandidateLike>(
  releases: readonly T[],
  channel: UpdateChannel,
  hasValidAsset?: (release: T) => boolean,
): T | null {
  let best: T | null = null;
  let bestTag = '';
  let bestPublishedMs = -1;

  for (const rel of releases) {
    if (!rel || rel.draft === true) continue;
    const tag = normalizeVersionTag(rel.tag_name);
    if (!parseSemVer(tag)) continue;

    const isPre = rel.prerelease === true || isPrereleaseVersion(tag);
    if (channel === 'stable' && isPre) continue;
    if (hasValidAsset && !hasValidAsset(rel)) continue;

    if (!best) {
      best = rel;
      bestTag = tag;
      bestPublishedMs = rel.published_at ? Date.parse(rel.published_at) || 0 : 0;
      continue;
    }

    const cmp = compareSemVer(tag, bestTag);
    if (cmp > 0) {
      best = rel;
      bestTag = tag;
      bestPublishedMs = rel.published_at ? Date.parse(rel.published_at) || 0 : 0;
    } else if (cmp === 0) {
      const pubMs = rel.published_at ? Date.parse(rel.published_at) || 0 : 0;
      if (pubMs > bestPublishedMs) {
        best = rel;
        bestTag = tag;
        bestPublishedMs = pubMs;
      }
    }
  }

  return best;
}
