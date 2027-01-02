import { api } from '../api';

export const OFFICIAL_RELEASES_URL = 'https://github.com/HuangRichy/mistake-book/releases/latest';
const OFFICIAL_RELEASES_PATH = '/HuangRichy/mistake-book/releases';

export type OpenReleaseLinkResult = {
  status: 'opened' | 'copied' | 'failed';
  url: string;
};

export function resolveOfficialReleaseUrl(rawUrl?: string | null): string {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) {
    return OFFICIAL_RELEASES_URL;
  }
  const lowerRaw = trimmed.toLowerCase();
  if (
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    lowerRaw.includes('%2e') ||
    lowerRaw.includes('%2f') ||
    lowerRaw.includes('%5c')
  ) {
    return OFFICIAL_RELEASES_URL;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'github.com' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return OFFICIAL_RELEASES_URL;
    }
    if (
      parsed.pathname === OFFICIAL_RELEASES_PATH ||
      parsed.pathname.startsWith(`${OFFICIAL_RELEASES_PATH}/`)
    ) {
      return parsed.toString();
    }
  } catch {
    return OFFICIAL_RELEASES_URL;
  }
  return OFFICIAL_RELEASES_URL;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand('copy') when Clipboard API is unavailable or denied.
  }

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (textarea?.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

export async function openOfficialReleaseUrl(
  rawUrl?: string | null
): Promise<OpenReleaseLinkResult> {
  const url = resolveOfficialReleaseUrl(rawUrl);
  try {
    await api.openExternal(url);
    return { status: 'opened', url };
  } catch {
    const copied = await copyTextToClipboard(url);
    return { status: copied ? 'copied' : 'failed', url };
  }
}
