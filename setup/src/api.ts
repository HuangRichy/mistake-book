import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';

export interface AppInfo {
  version: string;
  os: string;
  data_dir: string;
  repo: string;
  bundle_id: string;
  default_anisette_url: string;
}

export interface PhoneView {
  udid: string;
  name: string;
  ios: string;
  connection: string;
  paired: boolean;
  locked: boolean;
}

export interface AccountView {
  signed_in: boolean;
  apple_id: string | null;
}

export interface TrustedNumber {
  numberWithDialCode: string;
  lastTwoDigits: string;
  pushMode: string;
  id: number;
}

export interface TwoFactorEvent {
  nonce: number;
  sms: boolean;
  unknown: boolean;
  hint: string;
  last_error?: string | null;
  numbers?: TrustedNumber[];
}

export interface CertItemView {
  serial_number: string;
  name: string;
  machine_name: string;
  expiration_date: string;
}

export interface CertRevokeEvent {
  nonce: number;
  certs: CertItemView[];
}

export interface ReleaseInfo {
  tag: string;
  name: string;
  asset_name: string;
  download_url: string;
  size: number;
  published_at: string;
  sha256?: string | null;
  sha256_official?: boolean;
}

export interface AppSettings {
  github_mirror: string;
  anisette_url: string;
  update_channel: 'stable' | 'snapshot';
  auto_check_updates: boolean;
  minimize_to_tray: boolean;
  ignored_setup_version?: string | null;
}

export interface DualUpdateTarget {
  tag: string;
  is_prerelease: boolean;
  asset_name: string;
  download_url: string;
  release_url: string;
  size: number;
}

export interface DualUpdateCheckResult {
  channel: 'stable' | 'snapshot';
  setup?: DualUpdateTarget | null;
  mobile?: DualUpdateTarget | null;
}

export interface DeviceRecord {
  udid: string;
  phone_name: string;
  ios: string;
  apple_id: string;
  release_tag: string;
  signed_at: number;
  expires_at: number;
  paid_team?: boolean;
  pairing_injected?: boolean;
  installed_bundle_id?: string | null;
  pairing_error?: string | null;
}

export interface PairingInjectResult {
  udid: string;
  bundle_id: string;
  sandbox_path: string;
}

export interface PairingExportResult {
  udid: string;
  path: string;
  size: number;
}

export interface PairingClipboardResult {
  udid: string;
  clear_after_secs: number;
}

export interface PairingClipboardClearedEvent {
  udid: string;
  cleared: boolean;
}

export interface ProgressEvent {
  source?: 'setup' | 'devices' | string;
  text: string;
  pct: number;
}

export interface ApiError {
  kind: string;
  message: string;
}

export function parseError(err: unknown): ApiError {
  if (err && typeof err === 'object' && 'message' in err) {
    const e = err as Partial<ApiError>;
    return { kind: e.kind ?? 'message', message: String(e.message) };
  }
  return { kind: 'message', message: String(err) };
}

export const api = {
  appInfo: () => invoke<AppInfo>('app_info'),
  phones: () => invoke<PhoneView[]>('phones'),
  pairPhone: (udid: string) => invoke<void>('pair_phone', { udid }),
  account: () => invoke<AccountView>('account'),
  signIn: (appleId: string, password: string) =>
    invoke<AccountView>('sign_in', { appleId, password }),
  submit2fa: (
    nonce: number,
    action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel',
    code?: string,
    numberId?: number
  ) =>
    invoke<void>('submit_2fa', {
      nonce,
      action,
      code: code ?? null,
      numberId: numberId ?? null,
    }),
  submitCertRevoke: (nonce: number, serials: string[] | null) =>
    invoke<void>('submit_cert_revoke', { nonce, serials }),
  signOut: () => invoke<void>('sign_out'),
  resetAnisetteCache: () => invoke<boolean>('reset_anisette_cache'),
  latestRelease: () => invoke<ReleaseInfo>('latest_release'),
  checkUpdates: (channel?: 'stable' | 'snapshot', timeoutMs?: number) =>
    invoke<DualUpdateCheckResult>('check_updates', {
      channel: channel ?? null,
      timeoutMs: timeoutMs ?? null,
    }),
  getSettings: () => invoke<AppSettings>('get_settings'),
  updateSettings: (settings: AppSettings) => invoke<void>('update_settings', { settings }),
  records: () => invoke<DeviceRecord[]>('records'),
  forgetPhone: (udid: string) => invoke<void>('forget_phone', { udid }),
  install: (
    udid: string | null,
    localIpa: string | null,
    source: 'setup' | 'devices' = 'setup',
    targetTag: string | null = null
  ) => invoke<DeviceRecord>('install', { udid, localIpa, source, targetTag }),
  injectPairingFile: (udid: string) => invoke<PairingInjectResult>('inject_pairing_file', { udid }),
  exportPairingFile: (udid: string, savePath: string) =>
    invoke<PairingExportResult>('export_pairing_file', { udid, savePath }),
  copyPairingSchemeUrl: (udid: string) =>
    invoke<PairingClipboardResult>('copy_pairing_scheme_url', { udid }),

  pickIpaFile: async (): Promise<string | null> => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: 'iOS App (.ipa)', extensions: ['ipa'] }],
    });
    return typeof selected === 'string' ? selected : null;
  },

  pickPairingSavePath: async (): Promise<string | null> => {
    const selected = await saveDialog({
      defaultPath: 'pairingFile.plist',
      filters: [{ name: 'Pairing File (.plist)', extensions: ['plist', 'mobiledevicepairing'] }],
    });
    return typeof selected === 'string' ? selected : null;
  },

  openExternal: (url: string) => openUrl(url),

  onProgress: (cb: (event: ProgressEvent) => void): Promise<UnlistenFn> =>
    listen<ProgressEvent>('progress', (e) => cb(e.payload)),

  onTwoFactor: (cb: (event: TwoFactorEvent) => void): Promise<UnlistenFn> =>
    listen<TwoFactorEvent>('twofa-required', (e) => cb(e.payload)),

  onCertRevoke: (cb: (event: CertRevokeEvent) => void): Promise<UnlistenFn> =>
    listen<CertRevokeEvent>('cert-revoke-required', (e) => cb(e.payload)),

  onOpenDevices: (cb: () => void): Promise<UnlistenFn> =>
    listen('open-devices', () => cb()),

  onPairingClipboardCleared: (
    cb: (event: PairingClipboardClearedEvent) => void
  ): Promise<UnlistenFn> =>
    listen<PairingClipboardClearedEvent>('pairing-clipboard-cleared', (e) => cb(e.payload)),
};
