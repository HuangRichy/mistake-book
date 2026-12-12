import {
  AbilityConstant,
  Configuration,
  ConfigurationConstant,
  UIAbility,
  Want,
} from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { KeyboardAvoidMode, window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { applySystemBarStyle, PENDING_SYSTEM_BAR_DARK_KEY } from '../bridge/NativeHarmonyBridge';
import { resolveWidthBreakpoint } from '../shell/HarmonyShellTypes';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'MistakeBookAbility';

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;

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
    AppStorage.setOrCreate('abilityContext', this.context);
    AppStorage.setOrCreate('isAppForeground', true);
    const isDarkMode =
      this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate('isSystemDark', isDarkMode);
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onCreate: %{public}s', want.abilityName ?? '');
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
      });

      loadIndexContent();
    });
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
    AppStorage.setOrCreate('isAppForeground', false);
    AppStorage.delete('abilityContext');
  }
}
