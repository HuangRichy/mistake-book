import type { PluginListenerHandle } from '@capacitor/core';

export type NativePdfPaperSize = 'a4' | 'b5' | 'thermal80' | 'thermal58';
export type NativeGlassStyle = 'clear' | 'regular';
export type NativeBarItemRole = 'default' | 'primary' | 'destructive';
export type NativeFloatingActionBarMode = 'save' | 'actions';
export type NativeAlertActionStyle = 'default' | 'cancel' | 'destructive';

export interface SystemGlassPreferences {
  reduceTransparency: boolean;
  increaseContrast: boolean;
}

export interface ResetAllOverlaysOptions {
  preserveTabBar?: boolean;
}

export interface OverlaysResetEvent {
  preserveTabBar: boolean;
  reason: string;
}

export interface ShowTabBarOptions {
  activeIndex: number;
  glassStyle?: NativeGlassStyle;
}

export interface SetActiveTabOptions {
  index: number;
}

export interface SetGlassStyleOptions {
  style: NativeGlassStyle;
}

export interface TabSelectedEvent {
  index: number;
}

export interface NativePdfPageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExportPdfOptions {
  filename: string;
  paperSize: NativePdfPaperSize;
  contentHeightMm?: number;
  pageRects?: NativePdfPageRect[];
  expectedPageCount?: number;
}

export interface ExportPdfResult {
  fileName: string;
  pageCount: number;
  sizeBytes: number;
}

export interface PrintPdfResult {
  printed: boolean;
  fileName: string;
  pageCount: number;
}

export interface NativeTopBarMenuOption {
  id: string;
  title: string;
  icon?: string;
  checked?: boolean;
  destructive?: boolean;
  dividerBefore?: boolean;
}

export interface NativeTopBarItem {
  id: string;
  title?: string;
  icon?: string;
  role?: NativeBarItemRole;
  disabled?: boolean;
  loading?: boolean;
  menu?: NativeTopBarMenuOption[];
}

export interface SetTopBarOptions {
  leftItems?: NativeTopBarItem[];
  centerTitle?: string;
  centerBadge?: string;
  rightItems?: NativeTopBarItem[];
  /**
   * 若指定主 Tab 索引（0/1/2），原生侧会同步缓存该 Tab 的顶栏配置，
   * 以便下次切回该 Tab 时在同一主线程周期内零延迟直切展示。
   */
  tabIndex?: number;
  /**
   * 显式控制本次显隐/替换是否执行过渡动画（切 Tab 同步时传 false 避免重影）
   */
  animated?: boolean;
  /**
   * 仅静默写入/更新指定 `tabIndex` 的原生顶栏缓存并标记该 Tab 已完成首帧渲染，不修改当前屏幕可见的顶栏
   */
  cacheOnly?: boolean;
}

export interface HideTopBarOptions {
  /**
   * 若指定主 Tab 索引（0/1/2），同步清空该 Tab 的原生顶栏缓存
   */
  clearTabIndex?: number;
  animated?: boolean;
}

export interface HideFloatingActionBarOptions {
  animated?: boolean;
}

export interface SetSwipeBackProgressOptions {
  progress: number;
  active: boolean;
  committed?: boolean;
}

export interface NativeLiveActivityLocaleStrings {
  defaultSingleTitle?: string;
  defaultBatchTitle?: string;
  runningSingleSummary?: string;
  runningBatchSummary?: string;
  progressSummary?: string;
  completedSummary?: string;
  failedSummary?: string;
  endedSummary?: string;
  badgeCompleted?: string;
  badgeFailed?: string;
  badgePages?: string;
  compactCount?: string;
  lockScreenCount?: string;
  expandedCount?: string;
}

export interface NativeExpiryReminderLocaleStrings {
  title48h?: string;
  body48h?: string;
  title12h?: string;
  body12h?: string;
}

export interface NativeLocaleConfigOptions {
  locale: string;
  tabTitles?: string[];
  defaultAlertOkTitle?: string;
  defaultSaveButtonTitle?: string;
  liveActivity?: NativeLiveActivityLocaleStrings;
  expiryReminders?: NativeExpiryReminderLocaleStrings;
  /**
   * 按主 Tab 索引（"0" / "1" / "2"）预置或清理原生顶栏基础缓存，null 表示该 Tab 无原生顶栏
   */
  tabTopBarCaches?: Record<string, SetTopBarOptions | null>;
}

export interface TopBarItemPressedEvent {
  itemId: string;
}

export interface TopBarMenuSelectedEvent {
  itemId: string;
  optionId: string;
}

export interface NativeFloatingBarAction {
  id: string;
  title: string;
  icon?: string;
  role?: NativeBarItemRole;
  disabled?: boolean;
  loading?: boolean;
}

export interface ShowFloatingActionBarOptions {
  mode?: NativeFloatingActionBarMode;
  title: string;
  subtitle?: string;
  subtitleMenu?: NativeTopBarMenuOption[];
  buttonTitle?: string;
  disabled?: boolean;
  loading?: boolean;
  actions?: NativeFloatingBarAction[];
}

export interface FloatingActionBarActionPressedEvent {
  actionId: string;
}

export interface FloatingActionBarMenuSelectedEvent {
  optionId: string;
}

export interface NativeAlertAction {
  id: string;
  title: string;
  style?: NativeAlertActionStyle;
}

export interface PresentAlertOptions {
  title: string;
  message?: string;
  actions: NativeAlertAction[];
}

export interface PresentAlertResult {
  actionId: string | null;
}

export interface PreparedPackageInfo {
  version: string;
  bundleId: string;
  teamId: string;
  teamName: string;
  preparedAt: number;
  expiresAt?: number | null;
  sourceSha256: string;
  appDirName?: string;
  bundleDigest?: string;
  removedExtensions?: boolean;
}

export interface SigningStatusResult {
  appVersion: string;
  buildNumber: string;
  bundleId: string;
  isProvisioned: boolean;
  teamName: string | null;
  teamId: string | null;
  expiresAtIso: string | null;
  expiresAtUnix: number | null;
  remainingSeconds: number | null;
  hasPairingFile: boolean;
  pairingFilePath: string | null;
  signedIn: boolean;
  appleId: string | null;
  hasSavedCredentials: boolean;
  paidTeam: boolean;
  hasPreparedPackage: boolean;
  preparedPackage: PreparedPackageInfo | null;
  rustSignerLinked: boolean;
}

export interface LoopbackCheckOptions {
  loopbackIp?: string;
}

export interface LoopbackCheckResult {
  pairingPresent: boolean;
  pairingValid: boolean;
  loopbackIp: string;
  loopbackReachable: boolean;
  lockdownSessionOk: boolean;
  misagentReachable: boolean;
  installationProxyReachable: boolean;
  deviceUdid: string | null;
  deviceName: string | null;
  iosVersion: string | null;
  message: string;
}

export interface AppleSignInOptions {
  appleId: string;
  password: string;
  anisetteUrl?: string;
  saveCredentials?: boolean;
}

export interface AppleAccountResult {
  signedIn: boolean;
  appleId: string | null;
  teamName?: string | null;
  paidTeam?: boolean;
}

export interface SelfSigningTrustedNumber {
  numberWithDialCode: string;
  lastTwoDigits: string;
  pushMode: string;
  id: number;
}

export interface SelfSigningTwoFactorEvent {
  nonce: number;
  sms: boolean;
  unknown: boolean;
  hint: string;
  lastError?: string | null;
  numbers?: SelfSigningTrustedNumber[];
}

export interface Submit2FAOptions {
  nonce: number;
  action: 'submit' | 'resend' | 'devices' | 'sms' | 'cancel';
  code?: string;
  numberId?: number;
}

export interface PrepareRenewalOrUpdateOptions {
  ipaUrl?: string;
  expectedSha256?: string;
  targetVersion?: string;
  mirrorUrl?: string;
  anisetteUrl?: string;
  loopbackIp?: string;
  removeExtensions?: boolean;
  silent?: boolean;
}

export interface InstallPreparedPackageOptions {
  loopbackIp?: string;
}

export interface ImportPairingFileOptions {
  pendingToken?: string;
  discard?: boolean;
  url?: string;
  contentBase64?: string;
  contentUtf8?: string;
}

export interface ImportPairingFileResult {
  imported: boolean;
  cancelled?: boolean;
  path?: string | null;
  udid?: string | null;
}

export interface ScheduleExpiryReminderOptions {
  expiresAtUnix?: number;
}

export interface ScheduleExpiryReminderResult {
  authorized: boolean;
  scheduledCount: number;
  reminders: Array<{ id: string; fireAtUnix: number }>;
}

export interface SelfSigningProgressEvent {
  phase: 'prepare' | 'install' | 'local_install' | 'local_renew';
  stage: string;
  message: string;
  percent: number;
  targetVersion?: string | null;
}

export interface SelfSigningPairingImportedEvent {
  imported: boolean;
  requiresConfirmation?: boolean;
  hasExistingPairing?: boolean;
  pendingToken?: string;
  source: string;
  path?: string | null;
  udid?: string | null;
  error?: string;
}

export interface LocalIpaInspectionInfo {
  appName: string;
  bundleId: string;
  version: string;
  buildNumber: string;
  minOsVersion: string;
  extensions: string[];
  fileSizeBytes: number;
  isSelfUpdate: boolean;
}

export type PickLocalIpaResult =
  | { cancelled: true }
  | ({
      cancelled: false;
      stagedPath: string;
    } & LocalIpaInspectionInfo);

export interface DiscardStagedIpaOptions {
  stagedPath: string;
}

export interface InstallLocalIpaOptions {
  stagedPath: string;
  removeExtensions?: boolean;
  cacheForRenewal?: boolean;
  anisetteUrl?: string;
  loopbackIp?: string;
}

export interface ThirdPartyInstalledOutcome {
  mode: 'third_party_installed';
  appName: string;
  originalBundleId: string;
  signedBundleId: string;
  version: string;
  buildNumber: string;
  teamId?: string;
  teamName?: string;
  removedExtensions: boolean;
  installedAt: number;
  expiresAt: number | null;
  cachedIpaPath: string | null;
  cachedSizeBytes: number;
}

export interface SelfPreparedLocalOutcome {
  mode: 'self_prepared';
  preparedInfo: PreparedPackageInfo;
  inspection: LocalIpaInspectionInfo;
}

export type InstallLocalIpaResult = SelfPreparedLocalOutcome | ThirdPartyInstalledOutcome;

export interface RenewCachedThirdPartyAppOptions {
  cachedIpaPath: string;
  removeExtensions?: boolean;
  anisetteUrl?: string;
  loopbackIp?: string;
}

export interface DeleteCachedThirdPartyIpaOptions {
  cachedIpaPath: string;
}

export type CaptureLiveActivityStatus = 'running' | 'completed' | 'failed';
export type CaptureLiveActivityMode = 'live_activity' | 'notification_fallback' | 'none';

export interface BackgroundKeepAliveOptions {
  reason?: string;
  maxDurationSec?: number;
}

export interface BackgroundKeepAliveResult {
  active: boolean;
  maxDurationSec: number;
}

export interface StartCaptureLiveActivityOptions {
  totalPages?: number;
  title?: string;
}

export interface StartCaptureLiveActivityResult {
  started: boolean;
  mode: CaptureLiveActivityMode;
  activityId?: string;
}

export interface UpdateCaptureLiveActivityOptions {
  completedPages: number;
  totalPages: number;
  recognizedCount: number;
  status: CaptureLiveActivityStatus;
  summaryText?: string;
}

export interface EndCaptureLiveActivityOptions {
  completedPages?: number;
  totalPages?: number;
  recognizedCount?: number;
  status?: CaptureLiveActivityStatus;
  alertTitle?: string;
  alertBody?: string;
}

export interface EndCaptureLiveActivityResult {
  ended: boolean;
  mode: CaptureLiveActivityMode;
  alertTriggered: boolean;
}

export interface CaptureDeepLinkEvent {
  url: string;
  source: string;
}

export interface RecognizeTextLayoutOptions {
  dataUrl?: string;
  base64?: string;
  filePath?: string;
}

export interface NativeOcrTokenResult {
  text: string;
  bbox: [number, number, number, number];
}

export interface NativeOcrLineResult {
  text: string;
  bbox: [number, number, number, number];
  confidence?: number;
  tokens?: NativeOcrTokenResult[];
}

export interface RecognizeTextLayoutResult {
  supported: boolean;
  engine: 'apple-vision' | 'android-mlkit' | 'harmony-corevision' | 'none';
  elapsedMs: number;
  lines: NativeOcrLineResult[];
}

export interface PickPhotosOptions {
  multiple?: boolean;
  maxCount?: number;
}

export interface PickedPhotoItem {
  filePath: string;
  mimeType: string;
  fileName: string;
}

export interface PickPhotosResult {
  cancelled: boolean;
  images: PickedPhotoItem[];
}

export interface SetSecureSecretOptions {
  key: string;
  value: string;
}

export interface SecureSecretKeyOptions {
  key: string;
}

export interface SecureSecretResult {
  supported: boolean;
  ok: boolean;
  value?: string;
  osStatus: number;
  error?: string;
}

export type NativeVerticalBarEdge = 'none' | 'left' | 'right';

export interface VerticalBarEdgeEvent {
  verticalBarEdge: NativeVerticalBarEdge;
  insetPt: number;
}

export interface WriteAutoBackupOptions {
  zipBase64: string;
  meta: Record<string, unknown> | string;
}

export interface WriteAutoBackupResult {
  ok: boolean;
  path?: string;
  sizeBytes?: number;
  writtenAt?: string;
  error?: string;
}

export interface ReadAutoBackupMetaResult {
  exists: boolean;
  meta: Record<string, unknown> | null;
  sizeBytes?: number;
  updatedAt?: string;
}

export interface CheckPendingRestoreResult {
  exists: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface ReadPendingRestoreResult {
  ok: boolean;
  exists: boolean;
  zipBase64?: string;
  sizeBytes?: number;
  error?: string;
}

export interface ConsumePendingRestoreResult {
  ok: boolean;
  removed: boolean;
  error?: string;
}

export interface NativeIOSKitPlugin {
  showTabBar(options: ShowTabBarOptions): Promise<void>;
  hideTabBar(): Promise<void>;
  setActiveTab(options: SetActiveTabOptions): Promise<void>;
  setSwipeBackProgress(options: SetSwipeBackProgressOptions): Promise<void>;
  commitSwipeBackPop(): Promise<void>;
  setGlassStyle(options: SetGlassStyleOptions): Promise<void>;
  getSystemGlassPreferences(): Promise<SystemGlassPreferences>;
  resetAllOverlays(options?: ResetAllOverlaysOptions): Promise<void>;
  getVerticalBarEdge(): Promise<VerticalBarEdgeEvent>;
  setSecureSecret(options: SetSecureSecretOptions): Promise<SecureSecretResult>;
  getSecureSecret(options: SecureSecretKeyOptions): Promise<SecureSecretResult>;
  deleteSecureSecret(options: SecureSecretKeyOptions): Promise<SecureSecretResult>;
  writeAutoBackup(options: WriteAutoBackupOptions): Promise<WriteAutoBackupResult>;
  readAutoBackupMeta(): Promise<ReadAutoBackupMetaResult>;
  checkPendingRestore(): Promise<CheckPendingRestoreResult>;
  readPendingRestore(): Promise<ReadPendingRestoreResult>;
  consumePendingRestore(): Promise<ConsumePendingRestoreResult>;
  exportPdf(options: ExportPdfOptions): Promise<ExportPdfResult>;
  printPdf(options: ExportPdfOptions): Promise<PrintPdfResult>;
  setTopBar(options: SetTopBarOptions): Promise<void>;
  hideTopBar(options?: HideTopBarOptions): Promise<void>;
  showFloatingActionBar(options: ShowFloatingActionBarOptions): Promise<void>;
  hideFloatingActionBar(options?: HideFloatingActionBarOptions): Promise<void>;
  setLocaleConfig(options: NativeLocaleConfigOptions): Promise<void>;
  presentAlert(options: PresentAlertOptions): Promise<PresentAlertResult>;
  presentActionSheet(options: PresentAlertOptions): Promise<PresentAlertResult>;
  getSigningStatus(): Promise<SigningStatusResult>;
  checkLoopbackAndPairing(options?: LoopbackCheckOptions): Promise<LoopbackCheckResult>;
  appleSignIn(options: AppleSignInOptions): Promise<AppleAccountResult>;
  submit2FA(options: Submit2FAOptions): Promise<{ submitted: boolean }>;
  appleSignOut(): Promise<{ signedOut: boolean }>;
  resetAnisetteCache(): Promise<{ cleared: boolean; removedCount?: number }>;
  prepareRenewalOrUpdate(options?: PrepareRenewalOrUpdateOptions): Promise<PreparedPackageInfo>;
  installPreparedPackage(options?: InstallPreparedPackageOptions): Promise<PreparedPackageInfo>;
  clearPreparedPackage(): Promise<{ cleared: boolean }>;
  importPairingFile(options?: ImportPairingFileOptions): Promise<ImportPairingFileResult>;
  scheduleExpiryReminder(options?: ScheduleExpiryReminderOptions): Promise<ScheduleExpiryReminderResult>;
  pickLocalIpa(): Promise<PickLocalIpaResult>;
  discardStagedIpa(options: DiscardStagedIpaOptions): Promise<{ discarded: boolean }>;
  installLocalIpa(options: InstallLocalIpaOptions): Promise<InstallLocalIpaResult>;
  renewCachedThirdPartyApp(options: RenewCachedThirdPartyAppOptions): Promise<ThirdPartyInstalledOutcome>;
  deleteCachedThirdPartyIpa(options: DeleteCachedThirdPartyIpaOptions): Promise<{ deleted: boolean }>;
  startBackgroundKeepAlive(options?: BackgroundKeepAliveOptions): Promise<BackgroundKeepAliveResult>;
  stopBackgroundKeepAlive(): Promise<{ active: boolean }>;
  startCaptureLiveActivity(options?: StartCaptureLiveActivityOptions): Promise<StartCaptureLiveActivityResult>;
  updateCaptureLiveActivity(options: UpdateCaptureLiveActivityOptions): Promise<{ updated: boolean }>;
  endCaptureLiveActivity(options?: EndCaptureLiveActivityOptions): Promise<EndCaptureLiveActivityResult>;
  recognizeTextLayout(options: RecognizeTextLayoutOptions): Promise<RecognizeTextLayoutResult>;
  pickPhotos(options?: PickPhotosOptions): Promise<PickPhotosResult>;
  addListener(
    eventName: 'tabSelected',
    listenerFunc: (event: TabSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'overlaysReset',
    listenerFunc: (event: OverlaysResetEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'systemGlassPreferencesChanged',
    listenerFunc: (event: SystemGlassPreferences) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'verticalBarEdgeChanged',
    listenerFunc: (event: VerticalBarEdgeEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'topBarItemPressed',
    listenerFunc: (event: TopBarItemPressedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'topBarMenuSelected',
    listenerFunc: (event: TopBarMenuSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarPressed',
    listenerFunc: () => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarActionPressed',
    listenerFunc: (event: FloatingActionBarActionPressedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'floatingActionBarMenuSelected',
    listenerFunc: (event: FloatingActionBarMenuSelectedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'selfSigningProgress',
    listenerFunc: (event: SelfSigningProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'selfSigningTwoFactorRequired',
    listenerFunc: (event: SelfSigningTwoFactorEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'selfSigningPairingImported',
    listenerFunc: (event: SelfSigningPairingImportedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'captureDeepLinkOpened',
    listenerFunc: (event: CaptureDeepLinkEvent) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}
