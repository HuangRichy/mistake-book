import {
  AbilityConstant,
  Configuration,
  ConfigurationConstant,
  UIAbility,
  Want,
} from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { display, KeyboardAvoidMode, window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { systemShare } from '@kit.ShareKit';
import {
  applySystemBarStyle,
  cancelAllActiveSuspendDelays,
  copyImageUriToSandboxSubdir,
  inferImageMimeType,
  PENDING_SYSTEM_BAR_DARK_KEY,
  readCurrentFoldCreaseInfo,
  sweepStaleCacheSubdirs,
} from '../bridge/NativeHarmonyBridge';
import {
  APP_STORAGE_FOLD_CREASE_JSON,
  APP_STORAGE_PENDING_SHARED_JSON,
  APP_STORAGE_PENDING_SHARED_SEQ,
  HarmonySharedImageItem,
  resolveWidthBreakpoint,
  SHARED_INCOMING_SUBDIR,
} from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'MistakeBookAbility';
const MAX_SHARED_IMAGES_PER_WANT = 20;
const MAX_PENDING_SHARED_QUEUE = 40;

function isAllowedExternalShareUri(rawUri: string): boolean {
  if (!rawUri || /[\u0000-\u001f\u007f]/.test(rawUri)) {
    return false;
  }
  const trimmed = rawUri.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('file://') && !lower.startsWith('datashare://')) {
    return false;
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch (_e) {
    return false;
  }
  const decodedLower = decoded.toLowerCase();
  if (
    decoded.includes('..') ||
    decoded.includes('\\') ||
    decoded.includes('\u0000') ||
    decodedLower.includes('com.local.mistakebook') ||
    decodedLower.includes('/data/storage/') ||
    decodedLower.includes('/data/app/')
  ) {
    return false;
  }
  return true;
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private foldListenerBound: boolean = false;
  private readonly foldStatusChangeHandler = (_status: display.FoldStatus): void => {
    this.syncFoldCreaseInfo();
  };

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      this.context.getApplicationContext().setColorMode(
        ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET,
      );
      webview.WebviewController.initializeWebEngine();
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Init web engine failed: %{public}s', e.message ?? String(err));
    }
    sweepStaleCacheSubdirs(this.context);
    AppStorage.setOrCreate('abilityContext', this.context);
    AppStorage.setOrCreate('isAppForeground', true);
    AppStorage.setOrCreate(APP_STORAGE_PENDING_SHARED_JSON, '[]');
    AppStorage.setOrCreate(APP_STORAGE_PENDING_SHARED_SEQ, 0);
    const isDarkMode =
      this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate('isSystemDark', isDarkMode);
    this.syncFoldCreaseInfo();
    this.bindFoldStatusListener();
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onCreate: %{public}s', want.abilityName ?? '');
    void this.handleIncomingWant(want);
    void launchParam;
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onNewWant: %{public}s', want.action ?? '');
    void this.handleIncomingWant(want);
    void launchParam;
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    if (newConfig.colorMode !== undefined) {
      const isDarkMode =
        newConfig.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
      AppStorage.setOrCreate('isSystemDark', isDarkMode);
    }
  }

  onForeground(): void {
    AppStorage.setOrCreate('isAppForeground', true);
    this.syncFoldCreaseInfo();
  }

  onBackground(): void {
    AppStorage.setOrCreate('isAppForeground', false);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onWindowStageCreate');
    AppStorage.setOrCreate('isKeyboardVisible', false);

    const loadIndexContent = (): void => {
      windowStage.loadContent('pages/Index', (loadErr: BusinessError) => {
        if (loadErr.code) {
          hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to load pages/Index: %{public}s', loadErr.message);
          return;
        }
        try {
          const uiContext = this.mainWindow?.getUIContext();
          if (uiContext) {
            uiContext.setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
          }
        } catch (e) {
          const errObj = e as BusinessError;
          hilog.warn(
            LOG_DOMAIN,
            LOG_TAG,
            'setKeyboardAvoidMode failed: %{public}s',
            errObj.message ?? String(e),
          );
        }
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Succeeded in loading pages/Index');
      });
    };

    windowStage.getMainWindow((err: BusinessError, win: window.Window) => {
      if (err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'getMainWindow failed: %{public}s', err.message);
        loadIndexContent();
        return;
      }

      this.mainWindow = win;
      AppStorage.setOrCreate('mainWindow', win);

      const pendingDark = AppStorage.get<boolean>(PENDING_SYSTEM_BAR_DARK_KEY);
      if (typeof pendingDark === 'boolean') {
        applySystemBarStyle(win, pendingDark);
        AppStorage.delete(PENDING_SYSTEM_BAR_DARK_KEY);
      } else {
        const systemDark = AppStorage.get<boolean>('isSystemDark') ?? false;
        applySystemBarStyle(win, systemDark);
      }

      win.setWindowLayoutFullScreen(true).catch((e: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowLayoutFullScreen failed: %{public}s', e.message);
      });

      this.syncAvoidArea(win);
      this.syncWindowMetricsFromWindow(win);
      this.syncFoldCreaseInfo();

      win.on('avoidAreaChange', (data: window.AvoidAreaOptions) => {
        if (data.type === window.AvoidAreaType.TYPE_KEYBOARD) {
          const kbHeight = data.area?.bottomRect?.height ?? 0;
          AppStorage.setOrCreate('isKeyboardVisible', kbHeight > 0);
          return;
        }
        if (
          data.type === window.AvoidAreaType.TYPE_SYSTEM ||
          data.type === window.AvoidAreaType.TYPE_CUTOUT ||
          data.type === window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR
        ) {
          this.syncAvoidArea(win);
        }
      });

      win.on('windowSizeChange', (size: window.Size) => {
        this.syncWindowMetrics(size.width, size.height);
        this.syncAvoidArea(win);
        this.syncFoldCreaseInfo();
      });

      loadIndexContent();
    });
  }

  private bindFoldStatusListener(): void {
    if (this.foldListenerBound) {
      return;
    }
    if (!canIUse('SystemCapability.WindowManager.WindowManager.Core')) {
      return;
    }
    try {
      if (display.isFoldable()) {
        display.on('foldStatusChange', this.foldStatusChangeHandler);
        this.foldListenerBound = true;
      }
    } catch (err) {
      const e = err as BusinessError;
      hilog.debug(
        LOG_DOMAIN,
        LOG_TAG,
        'bindFoldStatusListener skipped: %{public}s',
        e.message ?? String(err),
      );
    }
  }

  private unbindFoldStatusListener(): void {
    if (!this.foldListenerBound) {
      return;
    }
    try {
      display.off('foldStatusChange', this.foldStatusChangeHandler);
    } catch (_e) {
      // 忽略销毁阶段解绑异常
    }
    this.foldListenerBound = false;
  }

  private syncFoldCreaseInfo(): void {
    const info = readCurrentFoldCreaseInfo();
    const json = JSON.stringify(info);
    const prev = AppStorage.get<string>(APP_STORAGE_FOLD_CREASE_JSON);
    if (prev !== json) {
      AppStorage.setOrCreate(APP_STORAGE_FOLD_CREASE_JSON, json);
    }
  }

  private isImageUtdOrUri(utdStr: string | undefined, uriStr: string): boolean {
    const normalizedUtd = (utdStr ?? '').toLowerCase();
    if (
      normalizedUtd.startsWith('general.image') ||
      normalizedUtd === 'general.jpeg' ||
      normalizedUtd === 'general.png' ||
      normalizedUtd === 'general.webp' ||
      normalizedUtd === 'general.heic' ||
      normalizedUtd === 'general.heif' ||
      normalizedUtd === 'general.gif' ||
      normalizedUtd === 'general.bmp'
    ) {
      return true;
    }
    return /\.(jpe?g|png|webp|heic|heif|gif|bmp)(\?.*|#.*)?$/i.test(uriStr);
  }

  private async handleIncomingWant(want: Want): Promise<void> {
    try {
      if (!want) {
        return;
      }
      const action = want.action ?? '';
      if (action !== 'ohos.want.action.sendData') {
        return;
      }
      const hasUri = typeof want.uri === 'string' && want.uri.trim().length > 0;

      const collectedUris: string[] = [];
      try {
        const sharedData: systemShare.SharedData = await systemShare.getSharedData(want);
        const records: systemShare.SharedRecord[] = sharedData.getRecords();
        for (const rec of records) {
          if (collectedUris.length >= MAX_SHARED_IMAGES_PER_WANT) {
            break;
          }
          const recUri = rec.uri ?? '';
          if (!recUri || !isAllowedExternalShareUri(recUri) || !this.isImageUtdOrUri(rec.utd, recUri)) {
            continue;
          }
          collectedUris.push(recUri.trim());
        }
      } catch (_shareErr) {
        // 非 ShareKit 封装的普通 sendData Want，回退读取 want.uri
      }

      if (collectedUris.length === 0 && hasUri && want.uri) {
        const directUri = want.uri.trim();
        const wantType = (want.type ?? '').toLowerCase();
        if (
          isAllowedExternalShareUri(directUri) &&
          (wantType.startsWith('image/') || this.isImageUtdOrUri(undefined, directUri))
        ) {
          collectedUris.push(directUri);
        }
      }

      if (collectedUris.length === 0) {
        return;
      }

      let batchId = `share-${Date.now()}`;
      try {
        const uuid = util.generateRandomUUID(true).replace(/[^a-zA-Z0-9-]/g, '');
        if (uuid.length >= 8) {
          batchId = uuid;
        }
      } catch (_uuidErr) {
        // 保留时间戳批次 ID
      }

      const nowMs = Date.now();
      const added: HarmonySharedImageItem[] = [];
      for (let i = 0; i < collectedUris.length; i += 1) {
        const uri = collectedUris[i];
        const copied = copyImageUriToSandboxSubdir(
          this.context,
          SHARED_INCOMING_SUBDIR,
          batchId,
          uri,
          i,
          inferImageMimeType(uri),
        );
        if (copied !== null) {
          const sharedItem: HarmonySharedImageItem = {
            filePath: copied.filePath,
            mimeType: copied.mimeType,
            fileName: copied.fileName,
            receivedAt: nowMs,
          };
          added.push(sharedItem);
        }
      }

      if (added.length === 0) {
        return;
      }

      let existing: HarmonySharedImageItem[] = [];
      const prevRaw = AppStorage.get<string>(APP_STORAGE_PENDING_SHARED_JSON) ?? '[]';
      try {
        const parsed: Object | null = JSON.parse(prevRaw) as Object | null;
        if (Array.isArray(parsed)) {
          existing = parsed as HarmonySharedImageItem[];
        }
      } catch (_parseErr) {
        existing = [];
      }

      const merged: HarmonySharedImageItem[] = [];
      for (const oldItem of existing) {
        merged.push(oldItem);
      }
      for (const newItem of added) {
        merged.push(newItem);
      }
      const trimmed =
        merged.length > MAX_PENDING_SHARED_QUEUE
          ? merged.slice(merged.length - MAX_PENDING_SHARED_QUEUE)
          : merged;
      AppStorage.setOrCreate(APP_STORAGE_PENDING_SHARED_JSON, JSON.stringify(trimmed));
      const prevSeq = AppStorage.get<number>(APP_STORAGE_PENDING_SHARED_SEQ) ?? 0;
      AppStorage.setOrCreate(APP_STORAGE_PENDING_SHARED_SEQ, prevSeq + 1);
      hilog.info(LOG_DOMAIN, LOG_TAG, 'Queued %{public}d incoming shared image(s)', added.length);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'handleIncomingWant failed: %{public}s', e.message ?? String(err));
    }
  }

  private syncAvoidArea(win: window.Window): void {
    try {
      const systemArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const cutoutArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      const navArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const systemTop = Math.max(0, Math.round(px2vp(systemArea.topRect.height)));
      const cutoutTop = Math.max(0, Math.round(px2vp(cutoutArea.topRect.height)));
      const topVp = Math.max(systemTop, cutoutTop);
      const bottomVp = Math.max(0, Math.round(px2vp(navArea.bottomRect.height)));
      AppStorage.setOrCreate('safeTopVp', topVp);
      AppStorage.setOrCreate('safeBottomVp', bottomVp);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'syncAvoidArea failed: %{public}s', e.message ?? String(err));
    }
  }

  private syncWindowMetricsFromWindow(win: window.Window): void {
    try {
      const props = win.getWindowProperties();
      this.syncWindowMetrics(props.windowRect.width, props.windowRect.height);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'syncWindowMetricsFromWindow failed: %{public}s',
        e.message ?? String(err),
      );
    }
  }

  private syncWindowMetrics(widthPx: number, heightPx: number): void {
    try {
      const widthVp = Math.max(0, Math.round(px2vp(widthPx)));
      const heightVp = Math.max(0, Math.round(px2vp(heightPx)));
      const bp = resolveWidthBreakpoint(widthVp);
      AppStorage.setOrCreate('windowWidthVp', widthVp);
      AppStorage.setOrCreate('windowHeightVp', heightVp);
      AppStorage.setOrCreate('windowBreakpoint', bp);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'syncWindowMetrics failed: %{public}s',
        e.message ?? String(err),
      );
    }
  }

  onWindowStageDestroy(): void {
    if (this.mainWindow) {
      try {
        this.mainWindow.off('avoidAreaChange');
      } catch (_e) {
        // 忽略窗口已销毁时的解绑异常
      }
      try {
        this.mainWindow.off('windowSizeChange');
      } catch (_e) {
        // 忽略窗口已销毁时的解绑异常
      }
      this.mainWindow = null;
    }
    AppStorage.delete('mainWindow');
  }

  onDestroy(): void {
    cancelAllActiveSuspendDelays();
    this.unbindFoldStatusListener();
    AppStorage.setOrCreate('isAppForeground', false);
    AppStorage.delete('abilityContext');
  }
}
