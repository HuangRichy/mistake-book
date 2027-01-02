export const GITHUB_REPO = 'HuangRichy/mistake-book';

export function isSafePathSegment(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || trimmed === '.' || trimmed === '..') return false;
  const lower = trimmed.toLowerCase();
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    lower.includes('%2e') ||
    lower.includes('%2f') ||
    lower.includes('%5c')
  ) {
    return false;
  }
  return /^[A-Za-z0-9._+-]+$/.test(trimmed);
}

export function isOfficialGitHubUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port !== '') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname !== 'github.com') return false;
    if (parsed.search || parsed.hash) return false;
    const expectedPrefix = `/${GITHUB_REPO}/releases/download/`;
    if (!parsed.pathname.startsWith(expectedPrefix)) return false;
    const lowerRaw = raw.toLowerCase();
    if (
      parsed.pathname.includes('..') ||
      parsed.pathname.includes('\\') ||
      lowerRaw.includes('%2e') ||
      lowerRaw.includes('%2f') ||
      lowerRaw.includes('%5c')
    ) {
      return false;
    }
    const rest = parsed.pathname.slice(expectedPrefix.length);
    const segments = rest.split('/');
    if (segments.length !== 2) return false;
    return segments.every((seg) => {
      if (!seg) return false;
      try {
        return isSafePathSegment(decodeURIComponent(seg));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function isOfficialGitHubReleasePageUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port !== '') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname !== 'github.com') return false;
    if (parsed.search || parsed.hash) return false;
    const expectedPrefix = `/${GITHUB_REPO}/releases/tag/`;
    if (!parsed.pathname.startsWith(expectedPrefix)) return false;
    const rawSegment = parsed.pathname.slice(expectedPrefix.length);
    if (!rawSegment || rawSegment.includes('/')) return false;
    const decoded = decodeURIComponent(rawSegment);
    return isSafePathSegment(decoded);
  } catch {
    return false;
  }
}
