import { Capacitor, WebPlugin, registerPlugin } from '@capacitor/core';
import type {
  AppleAccountResult,
  AppleSignInOptions,
  BackgroundKeepAliveOptions,
  BackgroundKeepAliveResult,
  CheckPendingRestoreResult,
  ConsumePendingRestoreResult,
  DeleteCachedThirdPartyIpaOptions,
  DiscardStagedIpaOptions,
  EndCaptureLiveActivityOptions,
  EndCaptureLiveActivityResult,
  ExportPdfOptions,
  ExportPdfResult,
  HideFloatingActionBarOptions,
  HideTopBarOptions,
  ImportPairingFileOptions,
  ImportPairingFileResult,
  InstallLocalIpaOptions,
  InstallLocalIpaResult,
  InstallPreparedPackageOptions,
  LoopbackCheckOptions,
  LoopbackCheckResult,
  NativeIOSKitPlugin,
  NativeLocaleConfigOptions,
  PickLocalIpaResult,
  PickPhotosOptions,
  PickPhotosResult,
  PreparedPackageInfo,
  PrepareRenewalOrUpdateOptions,
  PresentAlertOptions,
  PresentAlertResult,
  PrintPdfResult,
  ReadAutoBackupMetaResult,
  ReadPendingRestoreResult,
  RecognizeTextLayoutOptions,
  RecognizeTextLayoutResult,
  RenewCachedThirdPartyAppOptions,
  ResetAllOverlaysOptions,
  ScheduleExpiryReminderOptions,
  ScheduleExpiryReminderResult,
  SecureSecretKeyOptions,
  SecureSecretResult,
  SetActiveTabOptions,
  SetGlassStyleOptions,
  SetSecureSecretOptions,
  SetSwipeBackProgressOptions,
  SetTopBarOptions,
  ShowFloatingActionBarOptions,
  ShowTabBarOptions,
  SigningStatusResult,
  StartCaptureLiveActivityOptions,
  StartCaptureLiveActivityResult,
  Submit2FAOptions,
  SystemGlassPreferences,
  ThirdPartyInstalledOutcome,
  UpdateCaptureLiveActivityOptions,
  VerticalBarEdgeEvent,
  WriteAutoBackupOptions,
  WriteAutoBackupResult,
} from './definitions';

export * from './definitions';

class NativeIOSKitWeb extends WebPlugin implements NativeIOSKitPlugin {
  async showTabBar(_options: ShowTabBarOptions): Promise<void> {
    // Web / 非 iOS 平台安全静默降级，由前端 HTML 胶囊栏接管导航
  }

  async hideTabBar(): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async setActiveTab(_options: SetActiveTabOptions): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async setSwipeBackProgress(_options: SetSwipeBackProgressOptions): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async commitSwipeBackPop(): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async setGlassStyle(_options: SetGlassStyleOptions): Promise<void> {
    // Web / 非 iOS 平台由 CSS data-glass-style 接管
  }

  async getSystemGlassPreferences(): Promise<SystemGlassPreferences> {
    const hasMatchMedia =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function';
    return {
      reduceTransparency: hasMatchMedia
        ? window.matchMedia('(prefers-reduced-transparency: reduce)').matches
        : false,
      increaseContrast: hasMatchMedia
        ? window.matchMedia('(prefers-contrast: more)').matches
        : false,
    };
  }

  async resetAllOverlays(_options?: ResetAllOverlaysOptions): Promise<void> {
    // Web / 非 iOS 平台静默降级
  }

  async getVerticalBarEdge(): Promise<VerticalBarEdgeEvent> {
    return { verticalBarEdge: 'none', insetPt: 0 };
  }

  async setSecureSecret(_options: SetSecureSecretOptions): Promise<SecureSecretResult> {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }

  async getSecureSecret(_options: SecureSecretKeyOptions): Promise<SecureSecretResult> {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }

  async deleteSecureSecret(_options: SecureSecretKeyOptions): Promise<SecureSecretResult> {
    return { supported: false, ok: false, osStatus: -4, error: 'keychain_unavailable_on_web' };
  }

  async writeAutoBackup(_options: WriteAutoBackupOptions): Promise<WriteAutoBackupResult> {
    return { ok: false, error: 'auto_backup_unavailable_on_web' };
  }

  async readAutoBackupMeta(): Promise<ReadAutoBackupMetaResult> {
    return { exists: false, meta: null };
  }

  async checkPendingRestore(): Promise<CheckPendingRestoreResult> {
    return { exists: false };
  }

  async readPendingRestore(): Promise<ReadPendingRestoreResult> {
    return { ok: false, exists: false, error: 'auto_backup_unavailable_on_web' };
  }

  async consumePendingRestore(): Promise<ConsumePendingRestoreResult> {
    return { ok: false, removed: false, error: 'auto_backup_unavailable_on_web' };
  }

  async exportPdf(_options: ExportPdfOptions): Promise<ExportPdfResult> {
    throw this.unavailable('原生矢量 PDF 导出仅在 iOS App 内可用');
  }

  async printPdf(_options: ExportPdfOptions): Promise<PrintPdfResult> {
    throw this.unavailable('原生矢量 PDF 直连打印仅在 iOS App 内可用');
  }

  async setTopBar(_options: SetTopBarOptions): Promise<void> {
    // Web / Android 平台静默降级，由页面内 HTML 顶栏接管
  }

  async hideTopBar(_options?: HideTopBarOptions): Promise<void> {
    // Web / Android 平台静默降级
  }

  async showFloatingActionBar(_options: ShowFloatingActionBarOptions): Promise<void> {
    // Web / Android 平台静默降级，由前端 HTML 悬浮条接管展示
  }

  async hideFloatingActionBar(_options?: HideFloatingActionBarOptions): Promise<void> {
    // Web / Android 平台静默降级
  }

  async setLocaleConfig(_options: NativeLocaleConfigOptions): Promise<void> {
    // Web / Android 平台静默降级
  }

  async presentAlert(_options: PresentAlertOptions): Promise<PresentAlertResult> {
    return { actionId: null };
  }

  async presentActionSheet(_options: PresentAlertOptions): Promise<PresentAlertResult> {
    return { actionId: null };
  }

  async getSigningStatus(): Promise<SigningStatusResult> {
    return {
      appVersion: 'web',
      buildNumber: '0',
      bundleId: 'com.local.mistakebook',
      isProvisioned: false,
      teamName: null,
      teamId: null,
      expiresAtIso: null,
      expiresAtUnix: null,
      remainingSeconds: null,
      hasPairingFile: false,
      pairingFilePath: null,
      signedIn: false,
      appleId: null,
      hasSavedCredentials: false,
      paidTeam: false,
      hasPreparedPackage: false,
      preparedPackage: null,
      rustSignerLinked: false,
    };
  }

  async checkLoopbackAndPairing(options?: LoopbackCheckOptions): Promise<LoopbackCheckResult> {
    return {
      pairingPresent: false,
      pairingValid: false,
      loopbackIp: options?.loopbackIp?.trim() || '10.7.0.1',
      loopbackReachable: false,
      lockdownSessionOk: false,
      misagentReachable: false,
      installationProxyReachable: false,
      deviceUdid: null,
      deviceName: null,
      iosVersion: null,
      message: '端内自签名与 10.7.0.1 回环检测仅在 iOS App 内可用。',
    };
  }

  async appleSignIn(_options: AppleSignInOptions): Promise<AppleAccountResult> {
    throw this.unavailable('端内 Apple 账号签名仅在 iOS App 内可用');
  }

  async submit2FA(_options: Submit2FAOptions): Promise<{ submitted: boolean }> {
    throw this.unavailable('端内双重认证仅在 iOS App 内可用');
  }

  async appleSignOut(): Promise<{ signedOut: boolean }> {
    return { signedOut: true };
  }

  async resetAnisetteCache(): Promise<{ cleared: boolean; removedCount?: number }> {
    return { cleared: true, removedCount: 0 };
  }

  async prepareRenewalOrUpdate(_options?: PrepareRenewalOrUpdateOptions): Promise<PreparedPackageInfo> {
    throw this.unavailable('离线重签名准备仅在 iOS App 内可用');
  }

  async installPreparedPackage(_options?: InstallPreparedPackageOptions): Promise<PreparedPackageInfo> {
    throw this.unavailable('本机覆盖安装仅在 iOS App 内可用');
  }

  async clearPreparedPackage(): Promise<{ cleared: boolean }> {
    return { cleared: true };
  }

  async importPairingFile(_options?: ImportPairingFileOptions): Promise<ImportPairingFileResult> {
    throw this.unavailable('导入设备配对文件仅在 iOS App 内可用');
  }

  async scheduleExpiryReminder(
    _options?: ScheduleExpiryReminderOptions,
  ): Promise<ScheduleExpiryReminderResult> {
    return { authorized: false, scheduledCount: 0, reminders: [] };
  }

  async pickLocalIpa(): Promise<PickLocalIpaResult> {
    throw this.unavailable('从「文件」选择本地 IPA 仅在 iOS App 内可用');
  }

  async discardStagedIpa(_options: DiscardStagedIpaOptions): Promise<{ discarded: boolean }> {
    return { discarded: true };
  }

  async installLocalIpa(_options: InstallLocalIpaOptions): Promise<InstallLocalIpaResult> {
    throw this.unavailable('本地 IPA 重签与安装仅在 iOS App 内可用');
  }

  async renewCachedThirdPartyApp(
    _options: RenewCachedThirdPartyAppOptions,
  ): Promise<ThirdPartyInstalledOutcome> {
    throw this.unavailable('第三方应用原地续签仅在 iOS App 内可用');
  }

  async deleteCachedThirdPartyIpa(
    _options: DeleteCachedThirdPartyIpaOptions,
  ): Promise<{ deleted: boolean }> {
    return { deleted: true };
  }

  async startBackgroundKeepAlive(
    options?: BackgroundKeepAliveOptions,
  ): Promise<BackgroundKeepAliveResult> {
    const requested = typeof options?.maxDurationSec === 'number' ? options.maxDurationSec : 600;
    return { active: false, maxDurationSec: Math.min(600, Math.max(10, Math.round(requested))) };
  }

  async stopBackgroundKeepAlive(): Promise<{ active: boolean }> {
    return { active: false };
  }

  async startCaptureLiveActivity(
    _options?: StartCaptureLiveActivityOptions,
  ): Promise<StartCaptureLiveActivityResult> {
    return { started: false, mode: 'none' };
  }

  async updateCaptureLiveActivity(
    _options: UpdateCaptureLiveActivityOptions,
  ): Promise<{ updated: boolean }> {
    return { updated: false };
  }

  async endCaptureLiveActivity(
    _options?: EndCaptureLiveActivityOptions,
  ): Promise<EndCaptureLiveActivityResult> {
    return { ended: true, mode: 'none', alertTriggered: false };
  }

  async recognizeTextLayout(
    _options: RecognizeTextLayoutOptions,
  ): Promise<RecognizeTextLayoutResult> {
    return { supported: false, engine: 'none', elapsedMs: 0, lines: [] };
  }

  async pickPhotos(_options?: PickPhotosOptions): Promise<PickPhotosResult> {
    throw this.unavailable('原生半屏相册选择器仅在 iOS App 内可用');
  }
}

export const NativeIOSKit = registerPlugin<NativeIOSKitPlugin>('NativeIOSKit', {
  web: () => new NativeIOSKitWeb(),
});

export function isNativeIOSPlatform(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
  } catch {
    return false;
  }
}
