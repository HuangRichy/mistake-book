import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { NativeHarmonyBridge, sliceUint8ArrayBuffer } from '../bridge/NativeHarmonyBridge';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'MistakeBookWeb';

const VIRTUAL_ORIGIN = 'https://mistakebook.local';
const ENTRY_URL = `${VIRTUAL_ORIGIN}/index.html`;

interface UrlPermissionItem {
  scheme: string;
  host: string;
  port: string;
  path: string;
}

interface JavascriptProxyPermissionConfig {
  urlPermissionList: UrlPermissionItem[];
}

interface JsBridgePermissionPayload {
  javascriptProxyPermission: JavascriptProxyPermissionConfig;
}

const JS_BRIDGE_PERMISSION_CONFIG: JsBridgePermissionPayload = {
  javascriptProxyPermission: {
    urlPermissionList: [
      {
        scheme: 'https',
        host: 'mistakebook.local',
        port: '',
        path: '',
      },
    ],
  },
};

const JS_BRIDGE_PERMISSION = JSON.stringify(JS_BRIDGE_PERMISSION_CONFIG);

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

function guessMimeType(path: string): string {
  const lower = path.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) {
    return 'application/octet-stream';
  }
  const ext = lower.slice(dotIdx);
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

function isTextMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/json' ||
    mimeType === 'image/svg+xml'
  );
}

function isVirtualOriginUrl(url: string): boolean {
  return url === VIRTUAL_ORIGIN || url.startsWith(`${VIRTUAL_ORIGIN}/`);
}

function resolveRawfileSubPath(requestUrl: string): string | null {
  if (!isVirtualOriginUrl(requestUrl)) {
    return null;
  }
  let rawPath = requestUrl.slice(VIRTUAL_ORIGIN.length);
  const queryIdx = rawPath.indexOf('?');
  if (queryIdx >= 0) {
    rawPath = rawPath.slice(0, queryIdx);
  }
  const hashIdx = rawPath.indexOf('#');
  if (hashIdx >= 0) {
    rawPath = rawPath.slice(0, hashIdx);
  }
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch (_e) {
    return null;
  }
  if (decoded.includes('..') || decoded.includes('\\')) {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/, '');
  return trimmed.length > 0 ? trimmed : 'index.html';
}

@Entry
@Component
struct Index {
  private readonly controller: webview.WebviewController = new webview.WebviewController();
  private readonly bridge: NativeHarmonyBridge = new NativeHarmonyBridge(this.controller);

  @StorageProp('safeTopVp') @Watch('onSafeAreaChanged') safeTopVp: number = 0;
  @StorageProp('safeBottomVp') @Watch('onSafeAreaChanged') safeBottomVp: number = 0;

  private isPageReady: boolean = false;

  aboutToDisappear(): void {
    try {
      this.controller.deleteJavaScriptRegister('NativeHarmonyKit');
    } catch (_e) {
      // 忽略页面退出时的清理异常
    }
  }

  onSafeAreaChanged(): void {
    if (this.isPageReady) {
      this.injectSafeAreaCss();
    }
  }

  onBackPress(): boolean {
    if (!this.isPageReady) {
      return false;
    }
    let currentUrl = '';
    try {
      currentUrl = this.controller.getUrl() ?? '';
    } catch (_e) {
      return false;
    }
    if (!isVirtualOriginUrl(currentUrl)) {
      return false;
    }
    this.controller.runJavaScript(
      'typeof window.__MISTAKE_BOOK_HARMONY_BACK__ === "function" ? String(Boolean(window.__MISTAKE_BOOK_HARMONY_BACK__())) : "false"',
    ).then((res: string) => {
      const normalized = (res ?? '').replace(/^"|"$/g, '').trim().toLowerCase();
      if (normalized !== 'true') {
        this.bridge.exitApp();
      }
    }).catch(() => {
      this.bridge.exitApp();
    });
    return true;
  }

  private injectSafeAreaCss(): void {
    const js = `
      (function () {
        var root = document.documentElement;
        if (!root) return;
        root.style.setProperty('--harmony-safe-top', '${this.safeTopVp}px');
        root.style.setProperty('--harmony-safe-bottom', '${this.safeBottomVp}px');
      })();
    `;
    this.controller.runJavaScript(js).catch(() => undefined);
  }

  private handleInterceptRequest(requestUrl: string): WebResourceResponse | null {
    const subPath = resolveRawfileSubPath(requestUrl);
    if (!subPath) {
      return null;
    }

    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    if (!ctx) {
      return null;
    }

    const rawfilePath = `web/${subPath}`;
    try {
      const content: Uint8Array = ctx.resourceManager.getRawFileContentSync(rawfilePath);
      const mimeType = guessMimeType(subPath);
      const response = new WebResourceResponse();
      response.setResponseData(sliceUint8ArrayBuffer(content));
      if (isTextMimeType(mimeType)) {
        response.setResponseEncoding('utf-8');
      }
      response.setResponseMimeType(mimeType);
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseIsReady(true);
      return response;
    } catch (_e) {
      if (!subPath.includes('.')) {
        try {
          const fallback: Uint8Array = ctx.resourceManager.getRawFileContentSync('web/index.html');
          const response = new WebResourceResponse();
          response.setResponseData(sliceUint8ArrayBuffer(fallback));
          response.setResponseEncoding('utf-8');
          response.setResponseMimeType('text/html');
          response.setResponseCode(200);
          response.setReasonMessage('OK');
          response.setResponseIsReady(true);
          return response;
        } catch (_fallbackErr) {
          return null;
        }
      }
      return null;
    }
  }

  private async handleFileSelector(
    result: FileSelectorResult,
    fileSelector: FileSelectorParam,
  ): Promise<void> {
    const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
    const acceptTypes: string[] = fileSelector.getAcceptType() ?? [];
    const acceptJoined = acceptTypes.join(',').toLowerCase();
    const isCapture = fileSelector.isCapture();
    const isMulti = fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode;

    try {
      if (isCapture && ctx) {
        const pickerProfile: cameraPicker.PickerProfile = {
          cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
        };
        const pickerResult = await cameraPicker.pick(
          ctx,
          [cameraPicker.PickerMediaType.PHOTO],
          pickerProfile,
        );
        if (pickerResult.resultCode === 0 && pickerResult.resultUri) {
          result.handleFileList([pickerResult.resultUri]);
          return;
        }
        result.handleFileList([]);
        return;
      }

      if (
        acceptJoined.includes('image') ||
        acceptJoined.includes('.heic') ||
        acceptJoined.includes('.heif')
      ) {
        const photoOptions = new photoAccessHelper.PhotoSelectOptions();
        photoOptions.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
        photoOptions.maxSelectNumber = isMulti ? 12 : 1;
        const photoPicker = new photoAccessHelper.PhotoViewPicker();
        const photoResult = await photoPicker.select(photoOptions);
        result.handleFileList(photoResult.photoUris ?? []);
        return;
      }

      const docOptions = new picker.DocumentSelectOptions();
      docOptions.maxSelectNumber = isMulti ? 5 : 1;
      if (acceptJoined.includes('zip')) {
        docOptions.fileSuffixFilters = ['.zip'];
      }
      const docPicker = new picker.DocumentViewPicker();
      const uris = await docPicker.select(docOptions);
      result.handleFileList(uris ?? []);
    } catch (err) {
      const e = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'handleFileSelector failed: %{public}s', e.message ?? String(err));
      result.handleFileList([]);
    }
  }

  build() {
    Column() {
      Web({ src: ENTRY_URL, controller: this.controller })
        .width('100%')
        .height('100%')
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        .mixedMode(MixedMode.None)
        .geolocationAccess(false)
        .multiWindowAccess(false)
        .darkMode(WebDarkMode.Auto)
        .overviewModeAccess(true)
        .zoomAccess(false)
        .javaScriptProxy({
          object: this.bridge,
          name: 'NativeHarmonyKit',
          methodList: [
            'getPlatformInfo',
            'setLocale',
            'vibrate',
            'setSystemBarStyle',
            'exitApp',
          ],
          asyncMethodList: [
            'exportPdf',
            'writeCacheFileChunk',
            'writeCacheTextFile',
            'shareCacheFile',
            'cleanupCacheFiles',
            'httpRequest',
          ],
          controller: this.controller,
          permission: JS_BRIDGE_PERMISSION,
        })
        .onLoadIntercept((event) => {
          if (!event) {
            return false;
          }
          const url = event.data.getRequestUrl();
          if (!url) {
            return true;
          }
          if (isVirtualOriginUrl(url)) {
            return false;
          }
          const lower = url.toLowerCase();
          if (
            lower.startsWith('file://') ||
            lower.startsWith('javascript:') ||
            lower.startsWith('data:')
          ) {
            return true;
          }
          if (lower.startsWith('https://') || lower.startsWith('http://')) {
            const ctx = AppStorage.get<common.UIAbilityContext>('abilityContext');
            if (ctx && event.data.isMainFrame()) {
              ctx.openLink(url, { appLinkingOnly: false }).catch((err: BusinessError) => {
                hilog.warn(LOG_DOMAIN, LOG_TAG, 'openLink failed: %{public}s', err.message ?? String(err));
              });
            }
            return true;
          }
          return true;
        })
        .onInterceptRequest((event) => {
          if (!event) {
            return null;
          }
          return this.handleInterceptRequest(event.request.getRequestUrl());
        })
        .onShowFileSelector((event) => {
          if (!event) {
            return false;
          }
          void this.handleFileSelector(event.result, event.fileSelector);
          return true;
        })
        .onPageEnd(() => {
          this.isPageReady = true;
          this.injectSafeAreaCss();
        })
    }
    .width('100%')
    .height('100%')
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
